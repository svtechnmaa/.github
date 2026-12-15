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

function findings(report, key) {
  return (Array.isArray(report?.Results) ? report.Results : []).flatMap((result) =>
    (result[key] || []).map((finding) => ({ ecosystem: result.Type, target: result.Target || '', ...finding }))
  );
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
  if (reasons.length) return 'BLOCKED: ' + reasons.join(', ');
  return scan.vulnerabilities.length || scan.misconfigurations.length ? 'REVIEW REQUIRED — NOT BLOCKING' : 'Clean';
}

function displayDate(value) {
  return String(value).replace(/^(\d{4})-(\d{2})-(\d{2})$/, '$3/$2/$1');
}

function exceptionLabel(scan, category) {
  const detail = scan.exceptionDetails?.[category];
  if (detail?.status === 'expired') return `Expired after ${displayDate(detail.expires_at)}: ${detail.description}`;
  if (detail?.status === 'active') return `Allowed through ${displayDate(detail.expires_at)}: ${detail.description}`;
  const allowed = category === 'vulnerabilities' ? scan.allowVulnerabilities : scan.allowMisconfigurations;
  return allowed ? 'Allowed' : 'Blocking by default';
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
  return clean(value).replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function findingLink(label, url) {
  const safeUrl = String(url || '');
  if (!/^https?:\/\/[^\s]+$/.test(safeUrl)) return markdown(label);
  return `[${markdown(label)}](${safeUrl.replace(/\)/g, '%29')})`;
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
  const vulnerabilities = validReport ? findings(report, 'Vulnerabilities') : [];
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
const gateLabel = gateFailed ? 'BLOCKED (' + reasons.join(', ') + ')' : 'PASSED';
const status = totals.failures ? '⚠️ Scan failed' : totalFindings ? '❌ Issues found' : '✅ Clean';
const mailStatus = totals.failures ? 'SCAN FAILED' : gateFailed ? 'ACTION REQUIRED' : totalFindings ? 'FINDINGS FOUND' : 'CLEAN';
const highlightedScans = scans.filter((scan) => !scan.scanOk || scan.vulnerabilities.length + scan.secrets.length + scan.misconfigurations.length > 0);
const targetsWithFindings = scans.filter(scan => scan.vulnerabilities.length || scan.secrets.length || scan.misconfigurations.length).length;
const overview = `Scan targets: ${scans.length} · Targets with findings: ${targetsWithFindings} · Scan errors: ${totals.failures}`;
const policy = category => [...new Set(scans.map(scan => exceptionLabel(scan, category)))].join(' / ') || 'Unavailable';
const categories = [
  ['Vulnerabilities', totals.vulnerabilities, policy('vulnerabilities')],
  ['Secrets', totals.secrets, 'Always block'],
  ['Misconfigurations', totals.misconfigurations, policy('misconfigurations')],
  ['Scan errors', totals.failures, 'Always block'],
];
const commitIds = [...new Set(scans.map((scan) => scan.commitId).filter((value) => /^[0-9a-f]{7,40}$/i.test(value)))];
const commitId = commitIds.length === 1 ? commitIds[0] : '';
const commitAuthor = [...new Set(scans.map((scan) => scan.commitAuthor).filter(Boolean))].join(', ');
const commitUrl = `${env.GITHUB_SERVER_URL || 'https://github.com'}/${env.GITHUB_REPOSITORY || ''}/commit/${commitId}`;
const context = [`**Repository:** ${markdown(env.GITHUB_REPOSITORY || '')}`];
if (commitId) context.push(`**Commit:** [\`${commitId.slice(0, 7)}\`](${commitUrl})`);
if (commitAuthor) context.push(`**Author:** ${markdown(commitAuthor)}`);
context.push(`**Run:** [#${runId} · attempt ${runAttempt}](${runUrl})`);

const summary = [
  `# 🔍 Trivy — ${status}`,
  '',
  context.join(' · '),
  '',
  '## 1. Summary',
  '',
  `**Scan gate: ${gateFailed ? '❌' : '✅'} ${gateLabel}**`,
  '',
  overview,
  '',
  markdownTable(['Category', 'Count', 'Repository policy'], categories.map(([name, count, rule]) => [name, count, markdown(rule)])),
  '',
  '## 2. Scanned targets',
  '',
  markdownTable(['Type', 'Target', 'Vulnerability policy', 'Misconfiguration policy', 'Vulnerabilities', 'Secrets (blocking)', 'Misconfigurations', 'Result'], scans.map((scan) => {
    const result = scanResult(scan);
    return [markdown(scan.kind), markdown(scan.target), markdown(exceptionLabel(scan, 'vulnerabilities')), markdown(exceptionLabel(scan, 'misconfigurations')), scan.vulnerabilities.length, scan.secrets.length, scan.misconfigurations.length, result];
  })),
];
if (!scans.length) summary.push('No scan results were collected. Check the scan steps.', '');

if (totalFindings > 0) summary.push('## 3. Findings', '');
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
      const fields = [scan.target, finding.PkgName, finding.InstalledVersion, finding.FixedVersion, finding.PkgPath || finding.target];
      const key = JSON.stringify([finding.ecosystem, ...fields]);
      affected.set(key, fields);
    }
    const entries = [...affected.values()];
    return [
      findingLink(first.VulnerabilityID || 'Unknown', first.PrimaryURL), severity,
      ...[0, 1, 2, 3, 4].map(column => entries.map(fields => markdown(fields[column])).join('<br>')),
    ];
  });
  summary.push(`### 🛡️ Vulnerabilities (${cveGroups.size} unique CVE/advisory IDs · ${totals.vulnerabilities} findings)`, '',
    markdownTable(['CVE / advisory', 'Severity', 'Scan target', 'Package', 'Installed', 'Fixed in', 'File / layer'], rows));
}
const misconfigurationRows = scans.flatMap((scan) => scan.misconfigurations.map((finding) => [
  markdown(scan.target), markdown(finding.Severity), findingLink(finding.ID || 'Unknown', finding.PrimaryURL),
  markdown(finding.Title), markdown(finding.target), markdown(finding.CauseMetadata?.StartLine), markdown(finding.Resolution),
]));
if (misconfigurationRows.length) {
  summary.push(`### ⚙️ Misconfigurations (${misconfigurationRows.length})`, '', `<details><summary>View all ${misconfigurationRows.length} misconfiguration finding(s)</summary>`, '',
    markdownTable(['Scan target', 'Severity', 'Rule', 'Title', 'File', 'Line', 'Resolution'], misconfigurationRows), '</details>', '');
}
const secretRows = scans.flatMap((scan) => scan.secrets.map((finding) => [
  markdown(scan.target), markdown(finding.Severity), markdown(finding.RuleID), markdown(finding.Title),
  markdown(finding.target), markdown(finding.StartLine),
]));
if (secretRows.length) {
  summary.push(`### 🔑 Secrets (${secretRows.length})`, '', `<details><summary>View all ${secretRows.length} secret finding(s)</summary>`, '',
    markdownTable(['Scan target', 'Severity', 'Rule', 'Title', 'File', 'Line'], secretRows), '</details>', '');
}
if (totalFindings > 0 || totals.failures > 0) {
  summary.push(`## ${totalFindings > 0 ? '4' : '3'}. Next actions`, '');
  const actions = [];
  if (totals.failures) actions.push('Fix the failed scan(s) and rerun before relying on this report.');
  if (totals.secrets) actions.push('Rotate or revoke exposed credentials, remove them from source, and move them to a secret store.');
  if (totals.vulnerabilities) actions.push('Update affected packages to the **Fixed in** version or rebuild from a patched base image.');
  if (totals.misconfigurations) actions.push('Apply the reported **Resolution** to the affected file and line.');
  summary.push(...actions.map((action, index) => `${index + 1}. ${action}`), '');

}
if (totals.secrets) summary.push('**Secrets always block the Trivy scan gate.**', '');
fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `${summary.join('\n')}\n`);

// Only describe exceptions for categories that actually produced findings.
const bypassReasons = new Set();
const expiredBypasses = new Set();
for (const scan of scans) {
  for (const [category, label, allowed] of [
    ['vulnerabilities', 'Vulnerabilities', scan.allowVulnerabilities],
    ['misconfigurations', 'Misconfigurations', scan.allowMisconfigurations],
  ]) {
    if (!scan[category].length) continue;
    const detail = scan.exceptionDetails?.[category];
    const message = label + ' policy: ' + exceptionLabel(scan, category);
    if (detail?.status === 'expired') expiredBypasses.add(message);
    else if (allowed) bypassReasons.add(message);
  }
}
const affectedTargets = [...new Set(highlightedScans.map(scan => scan.kind.toUpperCase() + ' · ' + scan.target))];
const nextActions = [];
if (totals.failures) nextActions.push('Check scan logs, fix the error and rerun. Finding counts may be incomplete.');
if (totals.secrets) nextActions.push('Remove exposed secrets and rotate or revoke the credentials.');
if (scans.some(scan => scan.vulnerabilities.length && !scan.allowVulnerabilities)) nextActions.push('Upgrade affected packages or rebuild from a patched base image.');
if (scans.some(scan => scan.misconfigurations.length && !scan.allowMisconfigurations)) nextActions.push('Fix the reported configuration issues.');
if (!gateFailed && totalFindings) nextActions.push('Review and fix findings before the bypass expires.');

const body = [
  `TRIVY SCAN — ${mailStatus}`,
  `REPOSITORY: ${env.GITHUB_REPOSITORY || ''}`,
  ...(commitId ? [`COMMIT: ${commitUrl}`] : []),
  `FULL REPORT (ATTEMPT ${runAttempt}): ${runUrl}`,
  '',
  'FINDINGS SUMMARY',
  `SCAN GATE: ${gateLabel}`,
  `VULNERABILITIES: ${totals.vulnerabilities}`,
  `SECRETS: ${totals.secrets}`,
  `MISCONFIGURATIONS: ${totals.misconfigurations}`,
  `SCAN ERRORS: ${totals.failures}`,
  ...(bypassReasons.size ? ['', 'REASON FOR TEMPORARY BYPASS', ...bypassReasons] : []),
  ...(expiredBypasses.size ? ['', 'EXPIRED BYPASS', ...expiredBypasses] : []),
  ...(nextActions.length ? ['', 'NEXT ACTION', ...nextActions] : []),
  '',
  'AFFECTED TARGETS',
  ...affectedTargets,
  ...(totals.failures ? ['', 'SCAN ERRORS means a scan did not finish or produced no readable report. Results may be incomplete; check the scan logs and rerun.'] : []),
  ...(totals.secrets ? ['', 'Secrets always block the Trivy scan gate.'] : []),
  '',
  'Open the workflow run Summary for CVEs, affected packages, fixed versions, files, and remediation details.',
  'Secret values are never included in this email.',
];
fs.writeFileSync(mailTextPath, `${body.join('\n')}\n`);

const accent = totals.failures ? '#b42318' : gateFailed ? '#c2410c' : totalFindings ? '#9a6700' : '#1a7f37';
const cards = categories.map(([label, count]) => `<td style="padding:12px;border:1px solid #d0d7de;text-align:center"><div style="font-size:12px;font-weight:700;color:#57606a">${label.toUpperCase()}</div><div style="font-size:26px;font-weight:700;color:${count ? accent : '#24292f'}">${count}</div></td>`).join('');
const exceptionSections = [
  ['REASON FOR TEMPORARY BYPASS', bypassReasons, '#fff8c5'],
  ['EXPIRED BYPASS', expiredBypasses, '#ffebe9'],
].filter(([, entries]) => entries.size).map(([title, entries, background]) =>
  `<h2 style="font-size:17px;margin-top:24px">${title}</h2><div style="padding:12px;background:${background}">${[...entries].map(entry => `<p style="margin:6px 0">${html(entry)}</p>`).join('')}</div>`
).join('');
const htmlBody = `<!doctype html><html><body style="font-family:Arial,sans-serif;color:#24292f;line-height:1.5;max-width:760px;margin:0 auto;padding:24px">
<div style="border-left:6px solid ${accent};padding:12px 18px;background:#f6f8fa"><div style="font-size:12px;font-weight:700;color:${accent}">TRIVY SECURITY SCAN</div><h1 style="font-size:24px;margin:4px 0;color:${accent}">${mailStatus}</h1><div><strong>Repository:</strong> ${html(env.GITHUB_REPOSITORY || '')}</div><div><strong>Run attempt:</strong> ${html(runAttempt)}</div>${commitId ? `<div><strong>Commit:</strong> <a href="${html(commitUrl)}">${commitId.slice(0, 7)}</a></div>` : ''}</div>
<h2 style="font-size:17px;margin-top:28px">FINDINGS SUMMARY</h2>
<p><strong>SCAN GATE: ${gateLabel}</strong></p>
<table style="border-collapse:collapse;width:100%"><tr>${cards}</tr></table>
<p style="padding:12px;background:${gateFailed ? '#ffebe9' : '#fff8c5'}"><strong>SCAN GATE: ${html(gateLabel)}${!gateFailed && totalFindings ? ' WITH TEMPORARY BYPASS' : ''}</strong></p>
${exceptionSections}
${nextActions.length ? `<h2 style="font-size:17px;margin-top:24px">NEXT ACTION</h2>${nextActions.map(action => `<p>${html(action)}</p>`).join('')}` : ''}
${totals.failures ? '<p style="padding:12px;background:#ffebe9"><strong>SCAN ERRORS</strong> means a scan did not finish or produced no readable report. Results may be incomplete; check the scan logs and rerun.</p>' : ''}
<h2 style="font-size:17px;margin-top:24px">AFFECTED TARGETS</h2>
${affectedTargets.map(target => `<p>${html(target)}</p>`).join('')}
${totals.secrets ? '<p style="padding:12px;background:#ffebe9"><strong>Secrets always block the Trivy scan gate.</strong></p>' : ''}
<p style="margin-top:28px"><a href="${html(runUrl)}" style="display:inline-block;padding:12px 18px;background:#0969da;color:#fff;text-decoration:none;font-weight:700;border-radius:6px">OPEN FULL GITHUB SUMMARY</a></p>
<p style="font-size:13px;color:#57606a">The Summary includes CVEs, affected packages, fixed versions, files, and remediation details. Secret values are not included in this email.</p>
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
  subject: `[TRIVY][${mailStatus}] ${totals.vulnerabilities} vulns, ${totals.misconfigurations} misconfigs, ${totals.secrets} secrets — ${env.GITHUB_REPOSITORY || 'repository'}`,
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
