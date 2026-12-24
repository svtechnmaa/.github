const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { issueFindings } = require('./issue-findings');

function findMetadata(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const name = path.join(dir, entry.name);
    if (entry.isDirectory()) return findMetadata(name);
    return entry.isFile() && entry.name === 'meta.json' ? [name] : [];
  });
}

function findings(report, key, includePackageLocations = false) {
  return (Array.isArray(report?.Results) ? report.Results : []).flatMap(result => {
    const packageLocations = new Map();
    if (includePackageLocations && Array.isArray(result.Packages)) {
      for (const pkg of result.Packages) {
        if (pkg?.ID && Array.isArray(pkg.Locations)) packageLocations.set(pkg.ID, pkg.Locations);
      }
    }
    return (result[key] || []).map(finding => ({
      ecosystem: result.Type, target: result.Target || '', ...finding,
      ...(packageLocations.has(finding.PkgID) ? { packageLocations: packageLocations.get(finding.PkgID) } : {}),
    }));
  });
}

function blockingReasons(scan) {
  const reasons = [];
  if (!scan.scanOk) reasons.push('scan error');
  if (scan.secrets.length) reasons.push('secrets');
  if (scan.vulnerabilities.length && !scan.allowVulnerabilities) reasons.push('vulnerabilities');
  if (scan.misconfigurations.length && !scan.allowMisconfigurations) reasons.push('misconfigurations');
  return reasons;
}

function scanResult(scan) {
  const reasons = blockingReasons(scan);
  if (!scan.scanOk) return 'Scan failed';
  if (reasons.length) return 'Blocked by ' + reasons.join(', ');
  return scan.vulnerabilities.length || scan.misconfigurations.length ? 'Allowed by exception' : 'Clean';
}

function displayDate(value) {
  return String(value).replace(/^(\d{4})-(\d{2})-(\d{2})$/, '$3/$2/$1');
}

function exceptionLabel(scan, category) {
  const detail = scan.exceptionDetails?.[category];
  if (detail?.status === 'expired') return `Blocks (exception expired after ${displayDate(detail.expires_at)})`;
  if (detail?.status === 'active') return `Bypassed until ${displayDate(detail.expires_at)}`;
  const allowed = category === 'vulnerabilities' ? scan.allowVulnerabilities : scan.allowMisconfigurations;
  return allowed ? 'Bypassed by exception' : 'Blocks (no exception)';
}

function scanPolicy(scan) {
  if (!scan.scanOk) return '**Not evaluated · scan failed**';
  const policies = [];
  if (scan.secrets.length) policies.push('Secrets: **Always blocks**');
  if (scan.vulnerabilities.length) policies.push(`Vulnerabilities: **${markdown(exceptionLabel(scan, 'vulnerabilities'))}**`);
  if (scan.misconfigurations.length) policies.push(`Misconfigurations: **${markdown(exceptionLabel(scan, 'misconfigurations'))}**`);
  return policies.length ? policies.join('<br>') : '—';
}

function findingCounts(scan) {
  const counts = [
    [scan.secrets.length, 'secret', 'secrets'],
    [scan.vulnerabilities.length, 'vulnerability', 'vulnerabilities'],
    [scan.misconfigurations.length, 'misconfiguration', 'misconfigurations'],
    [scan.scanOk ? 0 : 1, 'scan error', 'scan errors'],
  ];
  return counts.filter(([count]) => count).map(([count, singular, plural]) => `${count} ${count === 1 ? singular : plural}`).join(' · ') || '0 findings';
}

function humanList(items) {
  if (items.length < 2) return items.join('');
  return `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;
}

function clean(value) {
  return String(value ?? '-').replace(/[\r\n|]/g, ' ');
}

function html(value) {
  return String(value ?? '').replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]);
}

function markdownTable(headers, rows) {
  return [
    `| ${headers.join(' | ')} |`,
    `| ${headers.map(() => '---').join(' | ')} |`,
    ...rows.map((row) => `| ${row.join(' | ')} |`),
    '',
  ].join('\n');
}

function markdown(value) {
  return clean(value).replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/~/g, '&#126;');
}

function findingLink(label, url) {
  const safeUrl = String(url || '');
  if (!/^https?:\/\/[^\s]+$/.test(safeUrl)) return markdown(label);
  return `[${markdown(label)}](${safeUrl.replace(/\)/g, '%29')})`;
}

function advisoryLink(finding, fallback = '') {
  const id = finding.VulnerabilityID;
  if (!id) return fallback;
  const url = finding.PrimaryURL || (/^CVE-\d{4}-\d{4,}$/i.test(id) ? `https://nvd.nist.gov/vuln/detail/${id}` : '');
  return findingLink(id, url);
}

function generateReport(env = process.env, mailDir = '.') {
const mailTextPath = path.join(mailDir, 'trivy-mail.txt');
const mailHtmlPath = path.join(mailDir, 'trivy-mail.html');
const mailDetailsPath = path.join(mailDir, 'trivy-mail-details.json');
const runId = env.GITHUB_RUN_ID || 'local';
const runAttempt = env.GITHUB_RUN_ATTEMPT || '1';
const trackIgnoredVulnerabilities = env.TRACK_IGNORED_VUL === 'true';
const reportDir = env.REPORT_DIR || path.join(env.RUNNER_TEMP || '.', 'trivy-collect', `${runId}-${runAttempt}`);
const runUrl = `${env.GITHUB_SERVER_URL || 'https://github.com'}/${env.GITHUB_REPOSITORY || ''}/actions/runs/${runId}/attempts/${runAttempt}`;
const scans = findMetadata(reportDir).sort().map((metadataPath) => {
  const meta = JSON.parse(fs.readFileSync(metadataPath, 'utf8'));
  const reportPath = path.join(path.dirname(metadataPath), 'report.json');
  let report = null;
  try {
    if (fs.existsSync(reportPath)) report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
  } catch (_) {
    report = null;
  }
  const validReport = report !== null
    && typeof report === 'object'
    && !Array.isArray(report)
    && Number.isInteger(report.SchemaVersion) && report.SchemaVersion > 0
    && (report.Results === undefined || report.Results === null || (Array.isArray(report.Results)
      && report.Results.every((result) => result !== null && typeof result === 'object' && !Array.isArray(result)
        && ['Vulnerabilities', 'Secrets', 'Misconfigurations'].every((key) => result[key] === undefined || Array.isArray(result[key])))));
  const vulnerabilities = validReport ? findings(report, 'Vulnerabilities', ['filesystem', 'dockerfile'].includes(meta.kind)) : [];
  const secrets = validReport ? findings(report, 'Secrets') : [];
  const misconfigurations = validReport ? findings(report, 'Misconfigurations') : [];
  const scanOk = (meta.scan_succeeded ?? meta.scan_ok) === true && validReport;
  return {
    kind: meta.kind || 'unknown',
    target: meta.target || 'unknown',
    commitId: meta.commit_id || '',
    commitAuthor: meta.commit_author || '',
    allowVulnerabilities: meta.allow_vulnerabilities === true,
    allowMisconfigurations: meta.allow_misconfigurations === true,
    exceptionDetails: meta.exception_details && typeof meta.exception_details === 'object' ? meta.exception_details : {},
    scanOk,
    issueSource: trackIgnoredVulnerabilities && scanOk && meta.allow_vulnerabilities === true && vulnerabilities.length
      ? { report, meta } : undefined,
    vulnerabilities, secrets, misconfigurations,
  };
});

const totals = scans.reduce((sum, scan) => ({
  vulnerabilities: sum.vulnerabilities + scan.vulnerabilities.length,
  secrets: sum.secrets + scan.secrets.length,
  misconfigurations: sum.misconfigurations + scan.misconfigurations.length,
  failures: sum.failures + (scan.scanOk ? 0 : 1),
}), { vulnerabilities: 0, secrets: 0, misconfigurations: 0, failures: 0 });
if (scans.length === 0) totals.failures = 1;
const totalFindings = totals.vulnerabilities + totals.secrets + totals.misconfigurations;
const reasons = [...new Set(scans.flatMap(blockingReasons))];
if (!scans.length) reasons.push('missing scan results');
const gateFailed = reasons.length > 0;
const statusLabel = totals.failures ? scans.length ? 'SCAN FAILED · Results incomplete' : 'SCAN FAILED · No results received'
  : gateFailed ? `ACTION REQUIRED · Blocked by ${humanList(reasons)}`
    : totalFindings ? 'PASSED · Findings allowed by a temporary exception' : 'PASSED · No findings';
const mailStatus = totals.failures ? 'SCAN FAILED' : gateFailed ? 'ACTION REQUIRED' : totalFindings ? 'FINDINGS FOUND · CHECK PASSED' : 'CLEAN';
const accent = totals.failures || gateFailed ? '#cf222e' : totalFindings ? '#9a6700' : '#1a7f37';
const alertType = totals.failures || gateFailed ? 'CAUTION' : totalFindings ? 'WARNING' : 'TIP';
const actions = [];
if (!scans.length) actions.push('Check the scan steps and artifact transfer, then rerun the workflow.');
else {
  if (totals.failures) {
    if (reasons.length > 1) actions.push(`Blocked by ${humanList(reasons)}.`);
    actions.push('Check the failed scan logs and rerun. Finding counts may be incomplete.');
  }
  if (totals.secrets) actions.push('Rotate or revoke the credential, remove it from source, then rerun.');
  if (scans.some(scan => scan.vulnerabilities.length && !scan.allowVulnerabilities)) actions.push('Upgrade affected packages or rebuild from a patched base image.');
  if (scans.some(scan => scan.misconfigurations.length && !scan.allowMisconfigurations)) actions.push('Fix the reported configuration issues.');
  if (!gateFailed && totalFindings) actions.push('Review and fix the findings before the exception expires.');
  if (!gateFailed && !totalFindings) actions.push('No action needed. All collected scans completed successfully.');
}
const highlightedScans = scans.filter((scan) => !scan.scanOk || scan.vulnerabilities.length + scan.secrets.length + scan.misconfigurations.length > 0);
const categories = [
  ['Secrets', totals.secrets, true],
  ['Vulnerabilities', totals.vulnerabilities, scans.some(scan => scan.vulnerabilities.length && (!scan.scanOk || !scan.allowVulnerabilities))],
  ['Misconfigurations', totals.misconfigurations, scans.some(scan => scan.misconfigurations.length && (!scan.scanOk || !scan.allowMisconfigurations))],
  ['Scan errors', totals.failures, true],
];
// Only describe exceptions for categories that actually produced findings.
const exceptions = new Map();
for (const scan of scans) {
  if (!scan.scanOk) continue;
  for (const [category, label, singular, allowed] of [
    ['vulnerabilities', 'Vulnerabilities', 'Vulnerability', scan.allowVulnerabilities],
    ['misconfigurations', 'Misconfigurations', 'Misconfiguration', scan.allowMisconfigurations],
  ]) {
    if (!scan[category].length) continue;
    const detail = scan.exceptionDetails?.[category];
    const expired = detail?.status === 'expired';
    if (!expired && !allowed) continue;
    const title = expired
      ? `${singular} exception expired after ${displayDate(detail.expires_at)}`
      : `${label} allowed${detail?.expires_at ? ' through ' + displayDate(detail.expires_at) : ' by exception'}`;
    const reason = detail?.description || '';
    exceptions.set(JSON.stringify([title, reason]), { title, reason, expired });
  }
}
const commitIds = [...new Set(scans.map((scan) => scan.commitId).filter((value) => /^[0-9a-f]{7,40}$/i.test(value)))];
const commitId = commitIds.length === 1 ? commitIds[0] : '';
const commitAuthor = [...new Set(scans.map((scan) => scan.commitAuthor).filter(Boolean))].join(', ');
const commitUrl = `${env.GITHUB_SERVER_URL || 'https://github.com'}/${env.GITHUB_REPOSITORY || ''}/commit/${commitId}`;
// GitHub masks registered secrets in job summaries. A secret overlapping the
// public repository owner can break links, so encode one owner character there.
const repository = env.GITHUB_REPOSITORY || '';
const [owner, ...repositoryParts] = repository.split('/');
const summaryOwner = owner ? '%' + owner.charCodeAt(0).toString(16) + owner.slice(1) : '';
const summaryRepository = [summaryOwner, ...repositoryParts].join('/');
const summaryCommitUrl = `${env.GITHUB_SERVER_URL || 'https://github.com'}/${summaryRepository}/commit/${commitId}`;
const context = [`**Repository:** ${markdown(repository)}`];
if (commitId) context.push(`**Commit:** [\`${commitId.slice(0, 7)}\`](${summaryCommitUrl})`);
if (commitAuthor) context.push(`**Author:** ${markdown(commitAuthor)}`);

const trackedFilesByCommit = new Map();
const activeExceptions = [...exceptions.values()].filter(entry => !entry.expired);
const expiredExceptions = [...exceptions.values()].filter(entry => entry.expired);
const singleImage = scans.length === 1 && scans[0].kind === 'image';
const summaryActions = totals.failures || !totalFindings
  ? actions.map(action => markdown(action))
  : gateFailed ? ['Fix the blocking findings below, then rerun the scan.'] : [];
if (!totals.failures && gateFailed && totals.secrets) {
  summaryActions.unshift('Rotate or revoke exposed credentials and remove them from the source.');
}
const inlineCode = value => value ? '<code>' + html(clean(value)).replace(/~/g, '&#126;') + '</code>' : '';
const example = (label, details, action) =>
  [`**${label}**`, ...details.filter(Boolean), markdown(action)].join(' · ');

const misconfigurationScan = !gateFailed && scans.find(scan => scan.scanOk && scan.allowMisconfigurations && scan.misconfigurations.length);
if (!totals.failures && misconfigurationScan) {
  const finding = misconfigurationScan.misconfigurations[0];
  const location = sourceLocation(misconfigurationScan, finding.target,
    finding.CauseMetadata?.StartLine ?? finding.StartLine, finding.CauseMetadata?.EndLine ?? finding.EndLine);
  const rule = finding.ID ? finding.PrimaryURL ? findingLink(finding.ID, finding.PrimaryURL) : inlineCode(finding.ID) : '';
  summaryActions.push(example('Misconfiguration', [location, rule],
    finding.Resolution ? clean(finding.Resolution).slice(0, 160) : 'Fix the configuration shown in Misconfigurations.'));
}
const vulnerabilityScan = !gateFailed && scans.find(scan => scan.scanOk && scan.allowVulnerabilities && scan.vulnerabilities.length);
if (!totals.failures && vulnerabilityScan) {
  const finding = vulnerabilityScan.vulnerabilities[0];
  const version = finding.FixedVersion
    ? [finding.InstalledVersion, finding.FixedVersion].filter(Boolean).join(' → ')
    : finding.InstalledVersion;
  const advisory = advisoryLink(finding);
  const range = packageLineRanges(finding)[0];
  const file = vulnerabilityScan.kind === 'image' ? finding.PkgPath || finding.target : finding.target || finding.PkgPath;
  const location = sourceLocation(vulnerabilityScan, file, range?.StartLine, range?.EndLine);
  summaryActions.push(example('Vulnerability', [inlineCode([finding.PkgName, version].filter(Boolean).join(' ')), location, advisory],
    finding.FixedVersion ? 'Upgrade the package or rebuild from a patched base image.'
      : 'Review the affected package and check for an available patch.'));
}
const passWithException = !gateFailed && totalFindings > 0;
const summaryReasons = ['secrets', 'misconfigurations', 'vulnerabilities'].filter(reason => reasons.includes(reason));
const summaryStatus = totals.failures ? statusLabel
  : gateFailed ? `BLOCKED · ${humanList(summaryReasons)}`
    : passWithException ? 'PASSED WITH EXCEPTION' : statusLabel;
const summary = [
  '# 🔍 Trivy Security Summary',
  '',
  context.join(' · '),
  '',
  `> [!${alertType}]`,
  `> ${gateFailed ? '🔴' : passWithException ? '🟡' : '🟢'} **${summaryStatus}**`,
  ...(passWithException ? activeExceptions.flatMap(entry => [
    '>',
    `> **${markdown(entry.title)}**${entry.reason ? ' · **Reason** · ' + markdown(entry.reason) : ''}`,
  ]) : []),
  '>',
  ...(summaryActions.length ? summaryActions : ['Review the reported findings.']).map(action => `> - ${action}`),
  '',
];
if (singleImage) summary.push(`**Image** <code>${html(clean(scans[0].target))}</code>`, '');
summary.push(categories.map(([name, count]) => `${count} ${count === 1
  ? { Secrets: 'secret', Vulnerabilities: 'vulnerability', Misconfigurations: 'misconfiguration', 'Scan errors': 'scan error' }[name]
  : name.toLowerCase()}`).join(' · '), '');
for (const [entries, type] of [[gateFailed ? activeExceptions : [], 'WARNING'], [expiredExceptions, 'CAUTION']]) {
  if (!entries.length) continue;
  summary.push(`> [!${type}]`, ...entries.map(entry => `> **${markdown(entry.title)}**${entry.reason ? ` · Reason: ${markdown(entry.reason)}` : ''}`), '');
}

function addSummaryDetails(label, table, open = false) {
  summary.push(`<details${open ? ' open' : ''}>`, `<summary><strong>${html(label)}</strong></summary>`, '', table, '</details>', '');
}

function summaryScanResult(scan) {
  const result = scanResult(scan);
  if (!scan.scanOk) return '🔴 **Scan failed**';
  if (result.startsWith('Blocked by ')) return `🔴 **BLOCKED**<br>${markdown(result)}`;
  if (result === 'Allowed by exception') return '🟡 **ALLOWED BY EXCEPTION**';
  return '🟢 **Clean**';
}

function summarySeverity(value) {
  const marker = { CRITICAL: '🔴', HIGH: '🟠', MEDIUM: '🟡', LOW: '🔵' }[value];
  return typeof marker === 'string' ? `<strong>${marker}&nbsp;${value}</strong>` : markdown(value);
}


function findingLocation(finding, start, end) {
  const file = finding.target || '';
  if (!finding.target || !Number.isInteger(start) || start < 1) return file;
  return `${file}:${start}${Number.isInteger(end) && end > start ? '–' + end : ''}`;
}

function repositoryPath(value) {
  const file = typeof value === 'string' ? value.replace(/^\.\//, '').replace(/^\.trivy-scope\//, '') : '';
  const parts = file.split('/');
  if (parts.some(part => !part || part === '.' || part === '..' || /[:\\\x00-\x1f\x7f]/.test(part))) return '';
  return file;
}

function trackedFilesAt(commit) {
  if (!trackedFilesByCommit.has(commit)) {
    let files = [];
    try {
      files = execFileSync('git', ['ls-tree', '-r', '--full-tree', '--name-only', '-z', commit], {
        cwd: env.GITHUB_WORKSPACE || process.cwd(),
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).split('\0');
    } catch (_) {
      // A standalone report job may have no checkout or not contain this SHA.
    }
    trackedFilesByCommit.set(commit, new Set(files));
  }
  return trackedFilesByCommit.get(commit);
}

function sourceLocation(scan, file, start, end) {
  let pathInRepo = repositoryPath(file);
  if (!pathInRepo || !owner || !repositoryParts.length || !/^[0-9a-f]{7,40}$/i.test(scan.commitId)) return '';
  if (scan.kind === 'dockerfile') {
    const dockerfile = repositoryPath(scan.target);
    if (!dockerfile) return '';
    const context = path.posix.dirname(dockerfile);
    if (pathInRepo === path.posix.basename(dockerfile)) pathInRepo = dockerfile;
    if (pathInRepo !== dockerfile) {
      const candidate = context === '.' || pathInRepo.startsWith(context + '/') ? pathInRepo : context + '/' + pathInRepo;
      // A relative dependency path is only a source link when it exists at the scanned SHA.
      if (!trackedFilesAt(scan.commitId).has(candidate)) return '';
      pathInRepo = candidate;
    }
  } else if (scan.kind !== 'filesystem') {
    return '';
  }
  const label = findingLocation({ target: pathInRepo }, start, end);
  const anchor = Number.isSafeInteger(start) && start > 0
    ? `#L${start}${Number.isSafeInteger(end) && end > start ? '-L' + end : ''}` : '';
  const encodedFile = pathInRepo.split('/').map(part => encodeURIComponent(part)).join('/');
  const url = `${env.GITHUB_SERVER_URL || 'https://github.com'}/${summaryRepository}/blob/${scan.commitId}/${encodedFile}${anchor}`;
  return `<a href="${html(url)}"><code>${html(label).replace(/\|/g, '&#124;')}</code></a>`;
}

function summaryLocation(scan, file, start, end) {
  return sourceLocation(scan, file, start, end) || markdown(findingLocation({ target: file }, start, end) || '—');
}

function packageLineRanges(finding) {
  return Array.isArray(finding.packageLocations)
    ? finding.packageLocations.filter(loc => Number.isSafeInteger(loc?.StartLine) && loc.StartLine > 0) : [];
}

function vulnerabilityLocation(scan, finding) {
  const ranges = packageLineRanges(finding);
  if (scan.kind !== 'image' && finding.target && ranges.length) {
    return [...new Set(ranges.map(loc => summaryLocation(scan, finding.target, loc.StartLine, loc.EndLine)))].join('<br>');
  }
  const file = scan.kind === 'image' ? finding.PkgPath || finding.target : finding.target || finding.PkgPath;
  const location = summaryLocation(scan, file);
  if (scan.kind !== 'image') return location;
  if (!file || file === scan.target) return inlineCode(scan.target);
  if (file.startsWith(scan.target + ' (')) return markdown(file);
  return `${inlineCode(scan.target)} · ${location}`;
}

const targetsTable = scans.length ? markdownTable(['Target', 'Findings', 'Finding policy', 'Result'], scans.map(scan => [
  `${markdown(scan.kind)}: ${markdown(scan.target)}`, findingCounts(scan), scanPolicy(scan), summaryScanResult(scan),
])) : 'No scan results were received.\n';
addSummaryDetails(`Scanned targets (${scans.length})`, targetsTable);

const detailHeaders = ['Severity', 'Title', 'Rule ID', 'File and lines'];
const secretRows = scans.flatMap(scan => scan.secrets.map(finding => [
  summarySeverity(finding.Severity), markdown(finding.Title), markdown(finding.RuleID),
  summaryLocation(scan, finding.target, finding.StartLine, finding.EndLine),
]));
addSummaryDetails(`🔑 Secret Details (${secretRows.length})`, secretRows.length
  ? markdownTable(detailHeaders, secretRows) : 'No secrets reported.\n', secretRows.length > 0);

const misconfigurationRows = scans.flatMap(scan => scan.misconfigurations.map(finding => [
  summarySeverity(finding.Severity), markdown(finding.Title), findingLink(finding.ID || 'Unknown', finding.PrimaryURL),
  summaryLocation(scan, finding.target, finding.CauseMetadata?.StartLine ?? finding.StartLine, finding.CauseMetadata?.EndLine ?? finding.EndLine),
  markdown(finding.Resolution),
]));
addSummaryDetails(`⚙️ Misconfiguration Details (${misconfigurationRows.length})`, misconfigurationRows.length
  ? markdownTable([...detailHeaders, 'Resolution'], misconfigurationRows) : 'No misconfigurations reported.\n',
  !secretRows.length && misconfigurationRows.length > 0);

const cveGroups = new Map();
for (const scan of scans) {
  for (const finding of scan.vulnerabilities) {
    // Preserve unidentified findings separately rather than merging unrelated results.
    const key = finding.VulnerabilityID || Symbol('unknown advisory');
    if (!cveGroups.has(key)) cveGroups.set(key, []);
    cveGroups.get(key).push({ scan, finding });
  }
}
if (cveGroups.size) {
  const rows = [...cveGroups.values()].map(group => {
    const first = group[0].finding;
    const severity = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'].find(level => group.some(({ finding }) => finding.Severity === level)) || 'UNKNOWN';
    const affected = new Map();
    for (const { scan, finding } of group) {
      const fields = [finding.PkgName, finding.InstalledVersion, finding.FixedVersion, vulnerabilityLocation(scan, finding)];
      const key = JSON.stringify([finding.ecosystem, scan.target, ...fields]);
      affected.set(key, fields);
    }
    const entries = [...affected.values()];
    return [
      advisoryLink(first, 'Unknown'), summarySeverity(severity),
      ...[0, 1, 2].map(column => entries.map(fields => markdown(fields[column])).join('<br>')), entries.map(fields => fields[3]).join('<br>'),
    ];
  });
  addSummaryDetails(`🛡️ Vulnerability Details (${cveGroups.size} unique CVE/advisory ${cveGroups.size === 1 ? 'ID' : 'IDs'} · ${totals.vulnerabilities} ${totals.vulnerabilities === 1 ? 'finding' : 'findings'})`,
    markdownTable(['CVE / advisory', 'Severity', 'Affected package', 'Installed', 'Fixed in', 'Location'], rows),
    !secretRows.length && !misconfigurationRows.length);
} else {
  addSummaryDetails('🛡️ Vulnerability Details (0)', 'No vulnerabilities reported.\n');
}
fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `${summary.join('\n')}\n`);

const affectedTargets = [...new Map(highlightedScans.map(scan => {
  const kind = scan.kind === 'image' ? 'Image' : scan.kind === 'filesystem' ? 'Filesystem' : scan.kind === 'dockerfile' ? 'Dockerfile' : scan.kind;
  return [JSON.stringify([kind, scan.target]), { kind, target: scan.target }];
})).values()];
const subjectCounts = categories.filter(([, count]) => count).map(([label, count]) => {
  const singular = { Vulnerabilities: 'vulnerability', Secrets: 'secret', Misconfigurations: 'misconfiguration', 'Scan errors': 'scan error' }[label];
  return `${count} ${count === 1 ? singular : label.toLowerCase()}`;
}).join(', ') || 'no findings';

const body = [
  `TRIVY SCAN · ${mailStatus}`,
  `REPOSITORY: ${env.GITHUB_REPOSITORY || ''}`,
  ...(commitId ? [`COMMIT: ${commitUrl}`] : []),
  `RUN ATTEMPT: ${runAttempt}`,
  '',
  'FINDINGS SUMMARY',
  `SECRETS: ${totals.secrets}`,
  `VULNERABILITIES: ${totals.vulnerabilities}`,
  `MISCONFIGURATIONS: ${totals.misconfigurations}`,
  `SCAN ERRORS: ${totals.failures}`,
  '',
  statusLabel,
  ...actions,
  '',
  ...[...exceptions.values()].flatMap(entry => [entry.title, ...(entry.reason ? ['Reason: ' + entry.reason] : []), '']),
  ...(affectedTargets.length ? affectedTargets.map(({ kind, target }) => `${kind}: ${target}`) : [scans.length ? 'No findings in scanned targets' : 'No scan results received']),
  '',
  `OPEN FULL GITHUB SUMMARY: ${runUrl}`,
];
fs.writeFileSync(mailTextPath, `${body.join('\n')}\n`);

const statusBackground = totals.failures || gateFailed ? '#fff0ef' : totalFindings ? '#fff8dc' : '#eaf8ef';
const cards = categories.map(([label, count, blocking]) => {
  const countColor = !count ? '#24292f' : blocking ? '#c2410c' : '#9a6700';
  return `<td width="25%" style="padding:9px 2px;border:1px solid #d0d7de;text-align:center;vertical-align:top"><div style="font-size:9px;font-weight:700;letter-spacing:-0.6px;white-space:nowrap;color:#57606a">${label.toUpperCase()}</div><div style="font-size:22px;font-weight:700;color:${countColor}">${count}</div></td>`;
}).join('');
const exceptionSections = [...exceptions.values()].map(entry =>
  `<div style="border-left:4px solid ${entry.expired ? '#cf222e' : '#bf8700'};padding:9px 12px;margin:12px 0;background:${entry.expired ? '#fff0ef' : '#fff8dc'}"><strong>${html(entry.title)}</strong>${entry.reason ? `<br>Reason: ${html(entry.reason)}` : ''}</div>`
).join('');
const targetSection = affectedTargets.length
  ? `<div style="border:1px solid #d0d7de;background:#f6f8fa;padding:11px 14px;margin:14px 0 18px"><div style="font-size:11px;font-weight:700;letter-spacing:.3px;color:#57606a">SCANNED TARGET${affectedTargets.length === 1 ? '' : 'S'}</div>${affectedTargets.map(({ kind, target }) => `<div style="font-size:15px;font-weight:700;color:#24292f;overflow-wrap:anywhere">${html(kind)} <span style="color:#57606a">·</span> ${html(target)}</div>`).join('')}</div>`
  : '';
const htmlBody = `<!doctype html><html lang="en"><head><meta charset="utf-8"></head><body style="font-family:Arial,sans-serif;color:#24292f;line-height:1.5;max-width:760px;margin:0 auto;padding:16px">
<div style="border-left:6px solid ${accent};padding:12px 18px;background:#f6f8fa"><div style="font-size:11px;font-weight:700;color:#57606a">TRIVY SECURITY SCAN · ${html(repository)}</div><h1 style="font-size:23px;margin:4px 0;color:#24292f">${html(mailStatus)}</h1><div style="font-size:12px;color:#57606a">Run #${html(runId)} · attempt ${html(runAttempt)}${commitId ? ` · Commit <a href="${html(commitUrl)}">${commitId.slice(0, 7)}</a>` : ''}</div></div>
<h2 style="font-size:14px;margin-top:22px">FINDINGS SUMMARY</h2>
<table style="border-collapse:collapse;table-layout:fixed;width:100%"><tr>${cards}</tr></table>
<div style="border-left:5px solid ${accent};padding:12px;margin:12px 0;background:${statusBackground}"><strong>${html(statusLabel)}</strong>${actions.map(action => `<div>${html(action)}</div>`).join('')}</div>
${exceptionSections}
${targetSection}
<p style="margin-top:24px"><a href="${html(runUrl)}" style="display:inline-block;padding:11px 16px;background:#0969da;color:#fff;text-decoration:none;font-weight:700;border-radius:6px">OPEN FULL GITHUB SUMMARY</a></p>

</body></html>`;
fs.writeFileSync(mailHtmlPath, htmlBody);

const outputs = {
  scan_count: scans.length,
  finding_count: totalFindings,
  gate_failed: gateFailed,
  send_mail: totalFindings > 0 || totals.failures > 0,
  notification_required: totalFindings > 0 || totals.failures > 0,
  artifact_name: `trivy-mail-${runId}-${runAttempt}-${env.GITHUB_JOB || 'job'}`,
  notification_artifact_name: `trivy-mail-${runId}-${runAttempt}-${env.GITHUB_JOB || 'job'}`,
};
fs.writeFileSync(mailDetailsPath, JSON.stringify({
  subject: `[TRIVY][${mailStatus}] ${env.GITHUB_REPOSITORY || 'repository'} · ${subjectCounts}`,
  secret_count: totals.secrets,
}, null, 2));
if (trackIgnoredVulnerabilities && !gateFailed) {
  try {
    const candidates = scans.flatMap(({ issueSource }) => {
      if (!issueSource) return [];
      const { report, meta } = issueSource;
      const sourceSha = meta.kind === 'filesystem' ? env.TRIVY_ISSUE_SOURCE_SHA : undefined;
      return issueFindings(report, meta, sourceSha);
    });
    if (candidates.length > 0) {
      const issueDir = fs.mkdtempSync(path.join(env.RUNNER_TEMP, 'trivy-issue-'));
      const outputPath = path.join(issueDir, 'trivy-issue-data.json');
      fs.writeFileSync(outputPath, JSON.stringify(candidates));
      outputs.trivy_issue_data_path = outputPath;
      outputs.trivy_issue_artifact = `trivy-issue-data-${runId}-${runAttempt}-${env.GITHUB_JOB || 'job'}`;
    }
  } catch {
    console.warn('::warning::Could not prepare the Trivy issue artifact.');
  }
}
for (const [key, value] of Object.entries(outputs)) fs.appendFileSync(env.GITHUB_OUTPUT, `${key}=${value}\n`);
return outputs;
}

if (require.main === module) generateReport();
module.exports = { generateReport };
