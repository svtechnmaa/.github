const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const path = require('node:path');

const advisoryPattern = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const scanTypeLabels = new Map([
  ['dockerfile', 'Dockerfile'],
  ['image', 'Container image'],
  ['filesystem', 'Filesystem (fs)'],
]);
const severityColors = [
  ['critical', 'B60205'],
  ['high', 'D93F0B'],
  ['medium', 'FBCA04'],
  ['low', '0E8A16'],
  ['unknown', 'BFD4F2'],
];

function blameCommit(commit, { file, start, end }) {
  if (!/^[a-f0-9]{40}$/i.test(commit) || typeof file !== 'string' || !file
      || path.posix.isAbsolute(file) || /[\\\x00-\x1f]/.test(file)
      || file.split('/').includes('..') || !Number.isSafeInteger(start) || start < 1
      || !Number.isSafeInteger(end) || end < start) return undefined;

  try {
    const output = execFileSync('git', [
      '--literal-pathspecs', 'blame', '--incremental', '-L', `${start},${end}`, commit, '--', file,
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    let latest;
    let latestTime = -Infinity;
    let sha;
    for (const line of output.split('\n')) {
      const header = line.match(/^([a-f0-9]{40}) \d+ \d+ \d+$/);
      if (header) sha = header[1];
      const time = line.match(/^committer-time (-?\d+)$/);
      if (sha && time && Number(time[1]) > latestTime) {
        latest = sha;
        latestTime = Number(time[1]);
      }
    }
    return latest;
  } catch {
    // A scan target may not correspond to a tracked file at the scanned commit.
    return undefined;
  }
}

function markdownCell(value) {
  return String(value || '—').replace(/\s+/g, ' ').slice(0, 400)
    .replace(/[&<>@#]/g, (character) => `&#${character.charCodeAt(0)};`)
    .replace(/[\\|`*_\[\]]/g, '\\$&');
}

function scanTypeLabel(scanType) {
  return scanTypeLabels.get(scanType) || scanType;
}

function commentRow(advisory, finding) {
  return [advisory, finding.severity, finding.name, scanTypeLabel(finding.scanType)].map(markdownCell).join(' | ');
}

function renderIssueBody(header, rows, footer, runUrl) {
  const limit = 60_000;
  const fullBody = [header, ...rows, footer].join('\n');
  if (fullBody.length <= limit) return fullBody;

  const end = `\n\nSome affected locations were omitted. See the [workflow run](${runUrl}) for the full report.\n${footer}`;
  let body = header;
  for (const row of rows) {
    if (body.length + row.length + 1 + end.length > limit) break;
    body += `\n${row}`;
  }
  return body + end;
}

async function planIssues(findings, pages, {
  runUrl, getCommit, canAssign, blame = blameCommit,
}) {
  if (!Array.isArray(findings)) throw new Error('Expected a JSON array of Trivy issue candidates from trivy-report.');
  const groups = new Map();
  for (const finding of findings) {
    if (!advisoryPattern.test(finding.advisory || '') || !finding.packageKey) continue;
    const advisory = finding.advisory.toUpperCase();
    const fingerprint = hash([advisory, finding.packageKey]);
    if (!groups.has(advisory)) groups.set(advisory, []);
    groups.get(advisory).push({ ...finding, fingerprint });
  }
  const plan = { newIssues: [], stillDetected: [], existingIssues: [] };
  if (groups.size === 0) return plan;

  const tracked = new Map();
  const related = new Map();
  for await (const { data: issues } of pages) {
    for (const issue of issues) {
      if (issue.pull_request) continue;
      const body = issue.body || '';
      for (const [, fingerprint] of body.matchAll(/^<!-- trivy-package:([a-f0-9]{64}) -->\r?$/gm)) {
        const previous = tracked.get(fingerprint);
        if (!previous || (previous.state === 'closed' && issue.state === 'open')) tracked.set(fingerprint, issue);
      }
      const [, advisory] = body.match(/^<!-- trivy-advisory:([A-Z0-9_.-]+) -->\r?$/m) || [];
      if (advisory) {
        if (!related.has(advisory)) related.set(advisory, []);
        related.get(advisory).push(issue.number);
      }
    }
  }

  const commits = new Map();
  const assignable = new Map();
  const existingIssues = new Map();
  const closedWarnings = new Map();
  for (const [advisory, group] of groups) {
    for (const finding of group) {
      const { fingerprint } = finding;
      const issue = tracked.get(fingerprint);
      if (issue?.state === 'open') {
        if (!existingIssues.has(issue.number)) {
          existingIssues.set(issue.number, { number: issue.number, url: issue.html_url, commentRows: new Set() });
        }
        existingIssues.get(issue.number).commentRows.add(commentRow(advisory, finding));
      }
      if (issue?.state === 'closed') {
        if (!closedWarnings.has(fingerprint)) {
          closedWarnings.set(fingerprint, {
            marker: `<!-- trivy-still-detected:${issue.number}:${fingerprint} -->`,
            line: `- ${advisory} in ${markdownCell(finding.name)} (${markdownCell(finding.severity)}) — [closed issue #${issue.number}](${issue.html_url})`,
            scanTypes: new Set(),
          });
        }
        if (finding.scanType) closedWarnings.get(fingerprint).scanTypes.add(scanTypeLabel(finding.scanType));
      }
    }
    const fresh = group.filter(({ fingerprint }) => !tracked.has(fingerprint));
    if (fresh.length === 0) continue;

    const logins = new Set();
    const rows = new Set();
    for (const finding of fresh) {
      const blameSource = finding.sourceCommit || finding.commit;
      const blamed = (finding.locations || []).map((location) => blame(blameSource, location)).filter(Boolean);
      const sources = blamed.length > 0 ? new Set(blamed) : [finding.commit];
      for (const sha of sources) {
        if (!/^[a-f0-9]{40}$/i.test(sha)) continue;
        if (!commits.has(sha)) commits.set(sha, await getCommit(sha));
        const commit = commits.get(sha);
        const candidates = blamed.length > 0 ? [commit?.author, commit?.committer] : [commit?.committer];
        for (const candidate of candidates) {
          if (candidate?.login) logins.add(candidate.login.toLowerCase());
        }
      }

      for (const location of finding.locations?.length ? finding.locations : [undefined]) {
        const target = location ? `${location.file}:${location.start}` : finding.target;
        const scanType = scanTypeLabel(finding.scanType);
        rows.add(`| ${[finding.name, finding.severity, scanType, target, finding.installed, finding.fixed]
          .map(markdownCell).join(' | ')} |`);
      }
    }

    const assignees = [];
    for (const login of logins) {
      if (!assignable.has(login)) assignable.set(login, await canAssign(login));
      if (assignable.get(login)) assignees.push(login);
    }

    const previous = related.get(advisory) || [];
    const markers = [...new Set(fresh.map(({ fingerprint }) => `<!-- trivy-package:${fingerprint} -->`))];
    const header = [
      `<!-- trivy-advisory:${advisory} -->`, ...markers, '',
      `Trivy reported these packages under an active vulnerability exception on the [workflow run](${runUrl}).`, '',
      `**Exception reason** — ${markdownCell(fresh[0].reason)}`, '',
      ...(previous.length ? [`Previously tracked packages for this advisory: ${previous.map((number) => `#${number}`).join(', ')}.`, ''] : []),
      '| Package | Severity | Scan type | Target | Installed | Fixed in |',
      '| --- | --- | --- | --- | --- | --- |',
    ].join('\n');
    const footer = [
      '',
      ...(assignees.length > 10 ? ['GitHub limits this issue to 10 assignees. See the workflow run for scan details.', ''] : []),
      'Close this issue after verifying the affected packages have been fixed.',
    ].join('\n');
    const body = renderIssueBody(header, rows, footer, runUrl);

    const severities = new Set(fresh.map(({ severity }) => String(severity || '').toLowerCase()));
    const [severity, color] = severityColors.find(([level]) => severities.has(level)) || severityColors.at(-1);
    plan.newIssues.push({
      title: `[Trivy exception] ${advisory}`,
      body,
      assignees: assignees.slice(0, 10),
      severityLabel: { name: `severity: ${severity}`, color, description: `Highest Trivy severity for this issue is ${severity}` },
      commentRows: [...new Set(fresh.map((finding) => commentRow(advisory, finding)))],
    });
  }
  plan.existingIssues = [...existingIssues.values()].map((issue) => ({ ...issue, commentRows: [...issue.commentRows] }));
  plan.stillDetected = [...closedWarnings.values()].map(({ marker, line, scanTypes }) => ({
    marker,
    line: scanTypes.size ? `${line} — ${[...scanTypes].map(markdownCell).join(', ')}` : line,
  }));
  return plan;
}

module.exports = { blameCommit, planIssues };
