const { execFileSync } = require('node:child_process');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { generateReport } = require('./generate-report');

function run(scans, runAttempt = '1', trackIssues = false, sourceCommit = '', workspace = process.cwd()) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trivy-report-test-'));
  const reportDir = path.join(root, 'reports');
  fs.mkdirSync(reportDir);
  for (const [index, scan] of scans.entries()) {
    const dir = path.join(reportDir, `scan-${index}`);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(scan.meta));
    if (scan.report) fs.writeFileSync(path.join(dir, 'report.json'), JSON.stringify(scan.report));
  }
  const output = path.join(root, 'output');
  const summary = path.join(root, 'summary');
  generateReport({
      ...process.env,
      REPORT_DIR: reportDir,
      RUNNER_TEMP: root,
      TRACK_IGNORED_VUL: String(trackIssues),
      TRIVY_ISSUE_SOURCE_SHA: sourceCommit,
      GITHUB_OUTPUT: output,
      GITHUB_STEP_SUMMARY: summary,
      GITHUB_WORKSPACE: workspace,
      GITHUB_RUN_ID: '123',
      GITHUB_RUN_ATTEMPT: runAttempt,
      GITHUB_REPOSITORY: 'svtechnmaa/svtech_report',
      GITHUB_SERVER_URL: 'https://github.com',
    }, root);
  const values = Object.fromEntries(fs.readFileSync(output, 'utf8').trim().split('\n').map((line) => {
    const index = line.indexOf('=');
    return [line.slice(0, index), line.slice(index + 1)];
  }));
  const data = {
    values,
    summary: fs.readFileSync(summary, 'utf8'),
    mail: fs.readFileSync(path.join(root, 'trivy-mail.txt'), 'utf8'),
    htmlMail: fs.readFileSync(path.join(root, 'trivy-mail.html'), 'utf8'),
    mailMetadata: JSON.parse(fs.readFileSync(path.join(root, 'trivy-mail-details.json'), 'utf8')),
    issueCandidates: values.trivy_issue_data_path
      ? JSON.parse(fs.readFileSync(values.trivy_issue_data_path, 'utf8'))
      : [],
  };
  fs.rmSync(root, { recursive: true, force: true });
  return data;
}

function mailCardColor(htmlMail, label) {
  const cards = htmlMail.slice(htmlMail.indexOf('<table'), htmlMail.indexOf('</table>'));
  const cell = (cards.match(/<td\b[^>]*>[\s\S]*?<\/td>/g) || []).find((entry) => entry.includes(`>${label}</div>`));
  assert.ok(cell, `Missing ${label} mail card`);
  const color = cell.match(/font-size:22px;font-weight:700;color:(#[0-9a-f]{6})/i);
  assert.ok(color, `Missing ${label} count color`);
  return color[1];
}

const vulnerability = { VulnerabilityID: 'CVE-2026-1', PrimaryURL: 'https://example.com/CVE-2026-1', Severity: 'HIGH', PkgName: 'pkg', FixedVersion: '2.0' };
const secret = { RuleID: 'secret-rule', Severity: 'HIGH', Title: 'Credential', StartLine: 4 };

test('exports only successful scans with active vulnerability exceptions for issue creation', () => {
  const report = { SchemaVersion: 2, Results: [{
    Target: './.trivy-scope/package-lock.json',
    Type: 'npm',
    Vulnerabilities: [{ ...vulnerability, PkgID: 'pkg@1.0' }],
    Packages: [{
      ID: 'pkg@1.0',
      Identifier: { PURL: 'pkg:npm/pkg@1.0' },
      Locations: [{ StartLine: 4, EndLine: 6 }],
    }],
  }] };
  const meta = {
    kind: 'filesystem',
    commit_id: 'a'.repeat(40),
    scan_ok: true,
    allow_vulnerabilities: true,
    exception_details: {
      vulnerabilities: { status: 'active', description: 'Upgrade pending', expires_at: '2027-03-31' },
    },
  };
  const expired = { vulnerabilities: { ...meta.exception_details.vulnerabilities, status: 'expired' } };
  const allowed = { meta, report };
  const scannedCommit = 'b'.repeat(40);
  const data = run([allowed], '1', true, scannedCommit);
  assert.equal(data.values.gate_failed, 'false');
  assert.equal(path.basename(data.values.trivy_issue_data_path), 'trivy-issue-data.json');
  assert.match(data.values.trivy_issue_artifact, /^trivy-issue-data-123-1-/);
  assert.equal(data.issueCandidates.length, 1);
  assert.equal(data.issueCandidates[0].expires, undefined);
  assert.equal(data.issueCandidates[0].packageKey, 'npm/pkg');
  assert.equal(data.issueCandidates[0].scanType, 'filesystem');
  assert.equal(data.issueCandidates[0].commit, meta.commit_id);
  assert.equal(data.issueCandidates[0].sourceCommit, scannedCommit);
  assert.deepEqual(data.issueCandidates[0].locations, [{ file: 'package-lock.json', start: 4, end: 6 }]);

  for (const blocked of [
    { meta: { ...meta, scan_ok: false }, report },
    { meta: { ...meta, exception_details: expired, allow_vulnerabilities: false }, report },
    { meta, report: { SchemaVersion: 2, Results: [{ Secrets: [secret] }] } },
  ]) {
    const mixed = run([allowed, blocked], '1', true);
    assert.equal(mixed.values.gate_failed, 'true');
    assert.equal(mixed.values.trivy_issue_artifact, undefined);
  }
  const missing = run([], '1', true);
  assert.equal(missing.values.trivy_issue_artifact, undefined);
});

test('combines repeated scans and records secret count for downstream mail', () => {
  const data = run([
    { meta: { kind: 'dockerfile', target: './Dockerfile', commit_id: '123456789abcdef', commit_author: 'Author', allow_vulnerabilities: true, scan_ok: true }, report: { SchemaVersion: 2, Results: [{ Target: 'Dockerfile', Vulnerabilities: [vulnerability] }] } },
    { meta: { kind: 'image', target: 'app:first', commit_id: '123456789abcdef', commit_author: 'Author', allow_vulnerabilities: true, scan_ok: true }, report: { SchemaVersion: 2, Results: [{ Target: 'app:first', Secrets: [secret] }] } },
    { meta: { kind: 'image', target: 'app:second', allow_vulnerabilities: true, scan_ok: true }, report: { SchemaVersion: 2, Results: [] } },
  ], '2');
  assert.equal(data.values.scan_count, '3');
  assert.equal(data.values.finding_count, '2');
  assert.equal(data.values.gate_failed, 'true');
  assert.equal(data.values.send_mail, 'true');
  assert.deepEqual(data.mailMetadata, {
    subject: '[TRIVY][ACTION REQUIRED] svtechnmaa/svtech_report · 1 secret, 1 vulnerability',
    secret_count: 1,
  });
  assert.match(data.summary, /> \[!CAUTION\]/);
  assert.match(data.summary, /1 secret · 1 vulnerability · 0 misconfigurations · 0 scan errors/);
  assert.match(data.summary, /Commit:\*\* \[`1234567`\]\(https:\/\/github\.com\/%73vtechnmaa\/svtech_report\/commit\/123456789abcdef\)/);
  assert.match(data.summary, /<details>\n<summary><strong>Scanned targets \(3\)<\/strong><\/summary>/);
  assert.match(data.summary, /\[CVE-2026-1\]\(https:\/\/example\.com\/CVE-2026-1\)/);
  assert.match(data.summary, /1 unique CVE\/advisory ID · 1 finding/);
  assert.match(data.summary, /Fixed in/);
  assert.match(data.summary, /Secrets: \*\*Always blocks\*\*/);
  assert.match(data.summary, /\| image: app:first \| 1 secret \| Secrets: \*\*Always blocks\*\*/);
  assert.doesNotMatch(data.summary, /allow_vulnerabilities/);
  assert.doesNotMatch(data.summary, /\*\*Run:\*\*|actions\/runs\/123\/attempts\/2/);
  assert.match(data.mail, /OPEN FULL GITHUB SUMMARY: https:\/\/github\.com\/svtechnmaa\/svtech_report\/actions\/runs\/123\/attempts\/2/);
  assert.match(data.htmlMail, /href="https:\/\/github\.com\/svtechnmaa\/svtech_report\/actions\/runs\/123\/attempts\/2"/);
  assert.equal(data.htmlMail.split('https://github.com/svtechnmaa/svtech_report/actions/runs/123/attempts/2').length - 1, 1);
  assert.match(data.htmlMail, /Run #123 · attempt 2/);
  assert.match(data.summary, /app:second/);
  assert.doesNotMatch(data.mail, /secret-rule/);
  assert.doesNotMatch(data.htmlMail, /Scan targets:|Targets with findings:/);
  assert.doesNotMatch(data.mail, /Scan targets:|Targets with findings:/);
  assert.match(data.mailMetadata.subject, /\[TRIVY\]\[ACTION REQUIRED\]/);
  assert.match(data.mail, /Vulnerabilities allowed by exception/);
  assert.match(data.htmlMail, /SCANNED TARGETS/);
  assert.match(data.htmlMail, /Dockerfile <span[^>]*>·<\/span> \.\/Dockerfile/);
  assert.match(data.htmlMail, /Image <span[^>]*>·<\/span> app:first/);
  assert.doesNotMatch(data.htmlMail, /app:second/);
  assert.equal(data.htmlMail.split('SCANNED TARGETS').length - 1, 1);
  assert.match(data.summary, /BLOCKED · secrets/);
  assert.match(data.mail, /Blocked by secrets/);
  assert.match(data.htmlMail, /Blocked by secrets/);
  assert.doesNotMatch(data.htmlMail, /IGNORE_FINDING/);
  assert.match(data.htmlMail, /OPEN FULL GITHUB SUMMARY/);
  assert.doesNotMatch(data.mail, /Secret values are never included/);
  assert.doesNotMatch(data.htmlMail, /Secret values are never included/);
  assert.doesNotMatch(data.htmlMail, /secret-rule/);
});

test('vulnerabilities block scans without allow_vulnerabilities', () => {
  const data = run([
    { meta: { kind: 'dockerfile', target: './Dockerfile', allow_vulnerabilities: true, scan_ok: true }, report: { SchemaVersion: 2, Results: [{ Vulnerabilities: [vulnerability] }] } },
    { meta: { kind: 'image', target: 'app:latest', allow_vulnerabilities: false, scan_ok: true }, report: { SchemaVersion: 2, Results: [{ Vulnerabilities: [vulnerability] }] } },
  ]);
  assert.equal(data.values.gate_failed, 'true');
  assert.equal(data.values.finding_count, '2');
});

test('scan errors remain blocking even when allow_vulnerabilities is true', () => {
  const data = run([
    { meta: { kind: 'image', target: 'app:latest', allow_vulnerabilities: true, scan_ok: false } },
  ]);
  assert.equal(data.values.gate_failed, 'true');
  assert.equal(data.values.send_mail, 'true');
  assert.match(data.summary, /Scan failed/);
  assert.match(data.htmlMail, /SCAN FAILED/);
  assert.match(data.mail, /Finding counts may be incomplete/);
  assert.match(data.htmlMail, /Finding counts may be incomplete/);
  assert.equal(mailCardColor(data.htmlMail, 'SCAN ERRORS'), '#c2410c');
});

test('allowed vulnerabilities do not block the scan gate', () => {
  const data = run([
    { meta: { kind: 'filesystem', target: 'changed files', allow_vulnerabilities: true, scan_ok: true }, report: { SchemaVersion: 2, Results: [{ Vulnerabilities: [vulnerability] }] } },
  ]);
  assert.equal(data.values.gate_failed, 'false');
  assert.equal(data.values.send_mail, 'true');
  assert.match(data.mailMetadata.subject, /\[FINDINGS FOUND · CHECK PASSED\]/);
  assert.match(data.summary, /PASSED WITH EXCEPTION/);
  assert.match(data.summary, /ALLOWED BY EXCEPTION/);
  assert.match(data.htmlMail, /FINDINGS FOUND · CHECK PASSED/);
});

test('allowed misconfigurations remain visible without blocking the scan gate', () => {
  const misconfiguration = { ID: 'AVD-DS-0002', Severity: 'HIGH', Title: 'Running as root' };
  const data = run([{
    meta: { kind: 'dockerfile', target: 'Dockerfile', allow_misconfigurations: true, scan_ok: true },
    report: { SchemaVersion: 2, Results: [{ Misconfigurations: [misconfiguration] }] },
  }]);
  assert.equal(data.values.gate_failed, 'false');
  assert.equal(mailCardColor(data.htmlMail, 'MISCONFIGURATIONS'), '#9a6700');
  assert.match(data.htmlMail, /SCANNED TARGET<\/div><div style="font-size:15px;font-weight:700/);
  assert.match(data.htmlMail, /Dockerfile <span[^>]*>·<\/span> Dockerfile/);
  assert.equal(data.values.send_mail, 'true');
  assert.match(data.mailMetadata.subject, /\[FINDINGS FOUND · CHECK PASSED\]/);
  assert.match(data.summary, /Misconfigurations: \*\*Bypassed by exception\*\*/);
  assert.match(data.summary, /AVD-DS-0002/);
  assert.match(data.summary, /ALLOWED BY EXCEPTION/);
  assert.match(data.mail, /Misconfigurations allowed by exception/);
  assert.match(data.htmlMail, /Misconfigurations allowed by exception/);
});

test('expired exceptions explain why formerly allowed findings now block', () => {
  const data = run([{
    meta: {
      kind: 'dockerfile', target: 'Dockerfile', scan_ok: true,
      allow_vulnerabilities: false, allow_misconfigurations: false,
      exception_details: {
        vulnerabilities: { status: 'expired', expires_at: '2027-01-31', description: 'Dependency upgrade pending' },
        misconfigurations: { status: 'expired', expires_at: '2027-02-28', description: 'Dockerfile hardening <pending>' },
      },
    },
    report: { SchemaVersion: 2, Results: [{ Vulnerabilities: [vulnerability], Misconfigurations: [{ ID: 'AVD-DS-0002', Severity: 'HIGH' }] }] },
  }]);
  assert.equal(data.values.gate_failed, 'true');
  assert.match(data.summary, /exception expired after 31\/01\/2027/);
  assert.match(data.summary, /exception expired after 28\/02\/2027/);
  assert.match(data.summary, /Vulnerabilities: \*\*Blocks \(exception expired after 31\/01\/2027\)\*\*/);
  assert.match(data.summary, /Dockerfile hardening &lt;pending&gt;/);
  assert.match(data.mail, /Misconfiguration exception expired after 28\/02\/2027/);
  assert.match(data.htmlMail, /Dockerfile hardening &lt;pending&gt;/);
  assert.doesNotMatch(data.htmlMail, /Dockerfile hardening <pending>/);
});

test('active exception reports its expiration and reason without hiding findings', () => {
  const data = run([{
    meta: {
      kind: 'dockerfile', target: 'Dockerfile', scan_ok: true, allow_misconfigurations: true,
      exception_details: { misconfigurations: { status: 'active', expires_at: '2099-12-31', description: 'Pending hardening' } },
    },
    report: { SchemaVersion: 2, Results: [{ Misconfigurations: [{ ID: 'AVD-DS-0002', Severity: 'HIGH' }] }] },
  }]);
  assert.equal(data.values.gate_failed, 'false');
  assert.match(data.summary, /Misconfigurations allowed through 31\/12\/2099.*\*\*Reason\*\* · Pending hardening/);
  assert.match(data.htmlMail, /Misconfigurations allowed through 31\/12\/2099/);
  assert.match(data.htmlMail, /Reason: Pending hardening/);
  assert.match(data.summary, /ALLOWED BY EXCEPTION/);
});

test('allowed misconfigurations never bypass secrets, disallowed vulnerabilities, or scan errors', () => {
  const misconfiguration = { ID: 'AVD-DS-0002', Severity: 'HIGH' };
  for (const item of [
    { findings: { Misconfigurations: [misconfiguration], Secrets: [secret] } },
    { findings: { Misconfigurations: [misconfiguration], Vulnerabilities: [vulnerability] } },
    { findings: { Misconfigurations: [misconfiguration] }, scan_ok: false },
  ]) {
    const data = run([{
      meta: { kind: 'dockerfile', allow_misconfigurations: true, scan_ok: item.scan_ok !== false },
      report: { SchemaVersion: 2, Results: [item.findings] },
    }]);
    assert.equal(data.values.gate_failed, 'true');
    assert.match(data.mailMetadata.subject, /\[(ACTION REQUIRED|SCAN FAILED)\]/);
  }
});

test('misconfiguration permission applies only to the scan with that policy', () => {
  const misconfiguration = { ID: 'AVD-DS-0002', Severity: 'HIGH' };
  const data = run([
    { meta: { kind: 'dockerfile', target: 'backend/Dockerfile', allow_misconfigurations: true, scan_ok: true }, report: { SchemaVersion: 2, Results: [{ Misconfigurations: [misconfiguration] }] } },
    { meta: { kind: 'dockerfile', target: 'frontend/Dockerfile', scan_ok: true }, report: { SchemaVersion: 2, Results: [{ Misconfigurations: [misconfiguration] }] } },
  ]);
  assert.equal(data.values.gate_failed, 'true');
  assert.match(data.summary, /0 secrets · 0 vulnerabilities · 2 misconfigurations · 0 scan errors/);
  assert.match(data.summary, /Misconfigurations: \*\*Bypassed by exception\*\*/);
  assert.match(data.summary, /Misconfigurations: \*\*Blocks \(no exception\)\*\*/);
  assert.match(data.mail, /Misconfigurations allowed by exception/);
  assert.match(data.mail, /Blocked by misconfigurations/);
});

for (const kind of ['filesystem', 'dockerfile', 'image']) {
  for (const allowVulnerabilities of [false, true]) {
    for (let combination = 0; combination < 8; combination++) {
      const hasVulnerability = Boolean(combination & 1);
      const hasMisconfiguration = Boolean(combination & 2);
      const hasSecret = Boolean(combination & 4);
      test(`${kind}: ignore=${allowVulnerabilities}, vuln=${hasVulnerability}, misconfig=${hasMisconfiguration}, secret=${hasSecret}`, () => {
        const data = run([{
          meta: { kind, target: 'target', allow_vulnerabilities: allowVulnerabilities, scan_ok: true },
          report: { SchemaVersion: 2, Results: [{
            Vulnerabilities: hasVulnerability ? [vulnerability] : [],
            Misconfigurations: hasMisconfiguration ? [{ ID: 'AVD-TEST', Severity: 'HIGH' }] : [],
            Secrets: hasSecret ? [secret] : [],
          }] },
        }]);
        const blocking = hasSecret || hasMisconfiguration || (hasVulnerability && !allowVulnerabilities);
        const hasFindings = hasVulnerability || hasMisconfiguration || hasSecret;
        assert.equal(data.values.gate_failed, String(blocking));
        assert.equal(data.values.send_mail, String(hasFindings));
        assert.equal(data.values.finding_count, String(Number(hasVulnerability) + Number(hasMisconfiguration) + Number(hasSecret)));
        if (blocking) {
          assert.match(data.mailMetadata.subject, /\[ACTION REQUIRED\]/);
          assert.match(data.summary, /BLOCKED ·/);
          assert.match(data.summary, /> \[!CAUTION\]/);
        } else if (hasFindings) {
          assert.match(data.mailMetadata.subject, /\[FINDINGS FOUND · CHECK PASSED\]/);
          assert.match(data.summary, /PASSED WITH EXCEPTION/);
          assert.match(data.summary, /> \[!WARNING\]/);
        } else {
          assert.match(data.summary, /PASSED · No findings/);
          assert.match(data.summary, /> \[!TIP\]/);
        }
      });
    }
  }
}

test('secrets always block even in an allowed scan, with or without other findings', () => {
  for (const extra of [{}, { Vulnerabilities: [vulnerability], Misconfigurations: [{ ID: 'AVD-TEST', Severity: 'HIGH' }] }]) {
    const data = run([
      { meta: { kind: 'filesystem', target: 'changed files', allow_vulnerabilities: true, scan_ok: true }, report: { SchemaVersion: 2, Results: [{ Secrets: [{ ...secret, Match: 'PRIVATE_SECRET_VALUE' }], ...extra }] } },
    ]);
    assert.equal(data.values.gate_failed, 'true');
    assert.equal(data.values.send_mail, 'true');
    assert.equal(data.mailMetadata.secret_count, 1);
    assert.match(data.mailMetadata.subject, /\[ACTION REQUIRED\]/);
    assert.match(data.summary, /BLOCKED · secrets/);
    assert.match(data.mail, /Blocked by secrets/);
    assert.match(data.htmlMail, /Blocked by secrets/);
    assert.match(data.summary, /\| Severity \| Title \| Rule ID \| File and lines \|/);
    assert.match(data.summary, /<details open>\n<summary><strong>🔑 Secret Details \(1\)<\/strong><\/summary>/);
    for (const output of [data.summary, data.mail, data.htmlMail]) assert.doesNotMatch(output, /PRIVATE_SECRET_VALUE/);
  }
});

test('allowed vulnerabilities in one scan cannot bypass misconfigurations in another', () => {
  const data = run([
    { meta: { kind: 'image', target: 'app:sha', allow_vulnerabilities: true, scan_ok: true }, report: { SchemaVersion: 2, Results: [{ Vulnerabilities: [vulnerability] }] } },
    { meta: { kind: 'dockerfile', target: 'Dockerfile', allow_vulnerabilities: true, scan_ok: true }, report: { SchemaVersion: 2, Results: [{ Misconfigurations: [{ ID: 'AVD-TEST', Severity: 'HIGH' }] }] } },
  ]);
  assert.equal(data.values.gate_failed, 'true');
  assert.equal(data.values.send_mail, 'true');
  assert.match(data.mailMetadata.subject, /\[ACTION REQUIRED\]/);
  assert.match(data.summary, /Blocked by misconfigurations/);
  assert.match(data.mail, /Blocked by misconfigurations/);
  assert.match(data.htmlMail, /ACTION REQUIRED/);
});

test('invalid reports remain blocking even when scan metadata permits vulnerabilities', () => {
  for (const report of [{}, { SchemaVersion: 2, Results: 'invalid' }, { SchemaVersion: 2, Results: [null] }, { SchemaVersion: 2, Results: [{ Secrets: {} }] }]) {
    const data = run([{ meta: { kind: 'image', target: 'app:sha', allow_vulnerabilities: true, scan_ok: true }, report }]);
    assert.equal(data.values.gate_failed, 'true');
    assert.equal(data.values.send_mail, 'true');
    assert.match(data.mailMetadata.subject, /\[SCAN FAILED\]/);
  }
});

test('mixed scan reports distinguish allowed vulnerabilities from blocking misconfigurations', () => {
  const data = run([
    { meta: { kind: 'filesystem', target: 'backend', allow_vulnerabilities: true, scan_ok: true }, report: { SchemaVersion: 2, Results: [{ Vulnerabilities: [vulnerability], Misconfigurations: [{ ID: 'AVD-TEST', Severity: 'HIGH' }] }] } },
    { meta: { kind: 'image', target: 'frontend', allow_vulnerabilities: false, scan_ok: true }, report: { SchemaVersion: 2, Results: [{ Vulnerabilities: [vulnerability] }] } },
  ]);
  assert.equal(data.values.gate_failed, 'true');
  assert.match(data.summary, /BLOCKED · misconfigurations and vulnerabilities/);
  assert.match(data.summary, /0 secrets · 2 vulnerabilities · 1 misconfiguration · 0 scan errors/);
  assert.match(data.summary, /\| filesystem: backend \| 1 vulnerability · 1 misconfiguration \| Vulnerabilities: \*\*Bypassed by exception\*\*<br>Misconfigurations: \*\*Blocks \(no exception\)\*\* \| 🔴 \*\*BLOCKED\*\*<br>Blocked by misconfigurations \|/);
  assert.match(data.summary, /\| image: frontend \| 1 vulnerability \| Vulnerabilities: \*\*Blocks \(no exception\)\*\* \| 🔴 \*\*BLOCKED\*\*<br>Blocked by vulnerabilities \|/);
  assert.match(data.mail, /Vulnerabilities allowed by exception/);
  assert.match(data.mail, /Blocked by misconfigurations and vulnerabilities/);
  assert.match(data.htmlMail, /Blocked by misconfigurations and vulnerabilities/);
  assert.match(data.mailMetadata.subject, /1 misconfiguration/);
  assert.equal(mailCardColor(data.htmlMail, 'VULNERABILITIES'), '#c2410c');
  assert.equal(mailCardColor(data.htmlMail, 'MISCONFIGURATIONS'), '#c2410c');
});

test('scan failures cannot present their vulnerability results as allowed', () => {
  const data = run([
    { meta: { kind: 'image', target: 'backend', allow_vulnerabilities: true, scan_ok: false }, report: { SchemaVersion: 2, Results: [{ Vulnerabilities: [vulnerability] }] } },
  ]);
  assert.match(data.mail, /SCAN FAILED · Results incomplete/);
  assert.match(data.summary, /Not evaluated · scan failed/);
  assert.doesNotMatch(data.summary, /ALLOWED BY EXCEPTION/);
  assert.doesNotMatch(data.mail, /Vulnerabilities allowed/);
});

test('missing results do not produce a clean report', () => {
  const data = run([]);
  assert.equal(data.values.gate_failed, 'true');
  assert.equal(data.values.send_mail, 'true');
  assert.match(data.summary, /SCAN FAILED · No results received/);
  assert.match(data.mail, /No scan results received/);
  assert.match(data.htmlMail, /SCAN FAILED · No results received/);
  assert.doesNotMatch(data.htmlMail, /SCANNED TARGET/);
});

test('successful Trivy reports may omit Results or contain null', () => {
  for (const report of [{ SchemaVersion: 2 }, { SchemaVersion: 2, Results: null }, { SchemaVersion: 2, Results: [] }]) {
    const data = run([{ meta: { kind: 'filesystem', allow_vulnerabilities: true, scan_succeeded: true }, report }]);
    assert.equal(data.values.gate_failed, 'false');
    assert.equal(data.values.finding_count, '0');
    assert.equal(data.values.notification_required, 'false');
    assert.match(data.mail, /No findings in scanned targets/);
    assert.doesNotMatch(data.mail, /No scan results received/);
  }
});

test('failed scans never become clean when Results is omitted', () => {
  const data = run([{ meta: { kind: 'filesystem', allow_vulnerabilities: true, scan_succeeded: false }, report: { SchemaVersion: 2 } }]);
  assert.equal(data.values.gate_failed, 'true');
  assert.equal(data.values.notification_required, 'true');
});

test('a failed filesystem preparation remains blocking alongside a successful image scan', () => {
  const data = run([
    { meta: { kind: 'filesystem', target: 'changed files', scan_succeeded: false, allow_vulnerabilities: true }, report: { SchemaVersion: 2, Results: [] } },
    { meta: { kind: 'image', target: 'app:sha', scan_succeeded: true, allow_vulnerabilities: true }, report: { SchemaVersion: 2, Results: [] } },
  ]);
  assert.equal(data.values.scan_count, '2');
  assert.equal(data.values.gate_failed, 'true');
  assert.equal(data.values.notification_required, 'true');
  assert.match(data.summary, /Scan failed/);
});


test('groups repeated CVEs into table rows and preserves affected packages and versions', () => {
  const item = { ...vulnerability, InstalledVersion: '1.1.0', FixedVersion: '1.1.2', PkgPath: 'backend/package-lock.json' };
  const data = run([
    { meta: { scan_ok: true, target: 'backend' }, report: { SchemaVersion: 2, Results: [
      { Type: 'npm', Vulnerabilities: [item, item, { ...item, VulnerabilityID: 'CVE-2026-2' }, { ...item, PkgName: 'other', InstalledVersion: '2.0.0', FixedVersion: '2.1.0', PkgPath: 'backend/other-lock.json' }] },
    ] } },
    { meta: { scan_ok: true, target: 'frontend' }, report: { SchemaVersion: 2, Results: [{ Vulnerabilities: [{ ...item, PkgPath: 'frontend/package-lock.json' }] }] } },
  ]);
  assert.equal(data.values.finding_count, '5');
  assert.match(data.summary, /2 unique CVE\/advisory IDs · 5 findings/);
  assert.equal(data.summary.split('<summary><strong>🛡️ Vulnerability Details')[1].split('[CVE-2026-1]').length - 1, 1);
  assert.match(data.summary, /pkg<br>other<br>pkg/);
  assert.match(data.summary, /1.1.0<br>2.0.0<br>1.1.0/);
  assert.match(data.summary, /1.1.2<br>2.1.0<br>1.1.2/);
  assert.match(data.summary, /backend\/package-lock.json<br>backend\/other-lock.json<br>frontend\/package-lock.json/);
  assert.match(data.summary, /\| CVE \/ advisory \| Severity \| Affected package \| Installed \| Fixed in \| Location \|/);
});

test('mail overview cards contain uppercase categories and counts only', () => {
  const data = run([{ meta: { scan_ok: true, allow_vulnerabilities: true, exception_details: {
    vulnerabilities: { status: 'active', expires_at: '2027-03-25', description: 'Pending upgrade' },
  } }, report: { SchemaVersion: 2, Results: [{ Vulnerabilities: [vulnerability] }] } }]);
  const cards = data.htmlMail.slice(data.htmlMail.indexOf('<table'), data.htmlMail.indexOf('</table>'));
  assert.match(cards, /VULNERABILITIES/);
  assert.match(cards, /SECRETS/);
  assert.match(cards, /MISCONFIGURATIONS/);
  assert.match(cards, /SCAN ERRORS/);
  assert.ok(cards.indexOf('SECRETS') < cards.indexOf('VULNERABILITIES'));
  assert.equal((cards.match(/<td /g) || []).length, 4);
  assert.ok(data.mail.indexOf('SECRETS:') < data.mail.indexOf('VULNERABILITIES:'));
  assert.doesNotMatch(cards, /Allowed|Always block|Pending upgrade|2027-03-25/);
  assert.equal(mailCardColor(data.htmlMail, 'VULNERABILITIES'), '#9a6700');
  assert.equal(mailCardColor(data.htmlMail, 'SECRETS'), '#24292f');
  assert.equal(mailCardColor(data.htmlMail, 'MISCONFIGURATIONS'), '#24292f');
  assert.equal(mailCardColor(data.htmlMail, 'SCAN ERRORS'), '#24292f');
});

test('mail and Summary use day/month/year dates without a timezone suffix', () => {
  const data = run([{ meta: { scan_ok: true, exception_details: {
    vulnerabilities: { status: 'expired', expires_at: '2026-12-14', description: 'Pending upgrade' },
  } }, report: { SchemaVersion: 2, Results: [{ Vulnerabilities: [vulnerability] }] } }]);
  for (const output of [data.summary, data.mail, data.htmlMail]) {
    assert.ok(output.includes('14/12/2026'));
    assert.doesNotMatch(output, /Vietnam time|2026-12-14/);
  }
  assert.match(data.htmlMail, /Vulnerability exception expired after 14\/12\/2026/);
  assert.doesNotMatch(data.htmlMail, /SCANS NEEDING ATTENTION|REASON FOR TEMPORARY BYPASS/);
});

test('compact mail shows one gate notice with actions and no repeated section headings', () => {
  const data = run([{ meta: { kind: 'image', target: 'app:1', scan_ok: true, allow_vulnerabilities: true, exception_details: {
    vulnerabilities: { status: 'active', expires_at: '2027-03-25', description: 'Pending upgrade' },
  } }, report: { SchemaVersion: 2, Results: [{ Vulnerabilities: [vulnerability], Secrets: [secret] }] } }]);
  assert.equal(data.htmlMail.split('ACTION REQUIRED · Blocked by secrets').length - 1, 1);
  assert.match(data.htmlMail, /Rotate or revoke the credential/);
  assert.match(data.htmlMail, /Vulnerabilities allowed through 25\/03\/2027/);
  assert.match(data.htmlMail, /Reason: Pending upgrade/);
  assert.match(data.htmlMail, /Image <span[^>]*>·<\/span> app:1/);
  assert.match(data.summary, /\| Target \| Findings \| Finding policy \| Result \|/);
  assert.match(data.summary, /\| image: app:1 \| 1 secret · 1 vulnerability \| Secrets: \*\*Always blocks\*\*<br>Vulnerabilities: \*\*Bypassed until 25\/03\/2027\*\* \| 🔴 \*\*BLOCKED\*\*<br>Blocked by secrets \|/);
  assert.doesNotMatch(data.htmlMail, /NEXT ACTION|AFFECTED TARGETS|REASON FOR TEMPORARY BYPASS|Secrets always block|SCAN GATE/);
  assert.equal(mailCardColor(data.htmlMail, 'VULNERABILITIES'), '#9a6700');
  assert.equal(mailCardColor(data.htmlMail, 'SECRETS'), '#c2410c');
});

test('Debian version tildes display literally in grouped Summary rows', () => {
  const item = { ...vulnerability, InstalledVersion: '3.0.18-1~deb12u2', FixedVersion: '3.0.19-1~deb12u2' };
  const data = run([{ meta: { scan_ok: true, kind: 'image', target: 'app:1' }, report: { SchemaVersion: 2, Results: [{
    Type: 'debian', Vulnerabilities: [{ ...item, PkgName: 'libssl3' }, { ...item, PkgName: 'openssl' }],
  }] } }]);
  assert.ok(data.summary.includes('3.0.18-1&#126;deb12u2<br>3.0.18-1&#126;deb12u2'));
  assert.ok(data.summary.includes('3.0.19-1&#126;deb12u2<br>3.0.19-1&#126;deb12u2'));
  assert.ok(!data.summary.includes('~deb12u2'));
  assert.equal(data.values.finding_count, '2');
});

test('Summary commit URL survives masking of a public repository owner without a self-link', () => {
  const data = run([{ meta: { scan_ok: true, kind: 'image', target: 'app:1', commit_id: '123456789abcdef' },
    report: { SchemaVersion: 2, Results: [{ Secrets: [secret] }] } }]);
  assert.match(data.summary, /BLOCKED · secrets/);
  assert.doesNotMatch(data.summary, /Scan gate:|Scan targets:|Targets with findings:/);
  assert.doesNotMatch(data.summary, /\*\*Run:\*\*|actions\/runs\/123\/attempts\/1/);
  const masked = data.summary.replaceAll('svtechnmaa', '***');
  const commitLink = masked.match(/https:\/\/github.com\/[^ )]+\/commit\/123456789abcdef/)[0];
  assert.equal(decodeURI(commitLink), 'https://github.com/svtechnmaa/svtech_report/commit/123456789abcdef');
});

test('single blocked image shows Caution, remediation, and opens secret details first', () => {
  const data = run([{
    meta: { kind: 'image', target: 'web-api:8f2a6c1', scan_ok: true },
    report: { SchemaVersion: 2, Results: [{
      Target: 'app/config/settings.yml',
      Secrets: [{ ...secret, EndLine: 5, Match: 'PRIVATE_SECRET_VALUE' }],
    }, {
      Target: 'image configuration',
      Misconfigurations: [{ ID: 'AVD-DS-0002', Title: 'Container runs as root', Severity: 'HIGH', Resolution: 'Set a non-root user' }],
      Vulnerabilities: [vulnerability],
    }] },
  }]);
  const { summary, values } = data;
  assert.equal(values.gate_failed, 'true');
  assert.match(summary, /> \[!CAUTION\]\n> 🔴 \*\*BLOCKED · secrets, misconfigurations and vulnerabilities/);
  const caution = summary.split('\n\n').find(section => section.startsWith('> [!CAUTION]'));
  assert.match(caution, /Rotate or revoke exposed credentials/);
  assert.match(caution, /Fix the blocking findings below, then rerun the scan/);
  assert.doesNotMatch(caution, /settings\.yml|AVD-DS-0002|CVE-2026-1/);
  assert.match(summary, /\*\*Image\*\* <code>web-api:8f2a6c1<\/code>/);
  assert.match(summary, /<details>\n<summary><strong>Scanned targets \(1\)<\/strong><\/summary>/);
  assert.match(summary, /<details open>\n<summary><strong>🔑 Secret Details/);
  assert.match(summary, /<details>\n<summary><strong>⚙️ Misconfiguration Details[\s\S]*<details>\n<summary><strong>🛡️ Vulnerability Details/);
  assert.equal((summary.match(/\| Severity \| Title \| Rule ID \| File and lines/g) || []).length, 2);
  assert.match(summary, /<strong>🟠&nbsp;HIGH<\/strong> \| Credential/);
  assert.match(summary, /secret-rule \| app\/config\/settings\.yml:4–5/);
  assert.match(summary, /AVD-DS-0002 \| image configuration \| Set a non-root user/);
  assert.doesNotMatch(summary, /PRIVATE_SECRET_VALUE|\| Scan target \|/);
});

test('single allowed image shows one Warning with the exception reason and expiry', () => {
  const data = run([{
    meta: {
      kind: 'image', target: 'web-api:8f2a6c1', scan_ok: true, allow_vulnerabilities: true,
      exception_details: { vulnerabilities: { status: 'active', expires_at: '2027-03-25', description: 'Waiting for a patched upstream base image.' } },
    },
    report: { SchemaVersion: 2, Results: [{ Target: 'web-api:8f2a6c1', Vulnerabilities: [vulnerability] }] },
  }]);
  const { summary, values } = data;
  assert.equal(values.gate_failed, 'false');
  assert.match(summary, /> \[!WARNING\]\n> 🟡 \*\*PASSED WITH EXCEPTION/);
  assert.equal((summary.match(/\[!WARNING\]/g) || []).length, 1);
  assert.match(summary, /> \*\*Vulnerabilities allowed through 25\/03\/2027\*\* · \*\*Reason\*\* · Waiting for a patched upstream base image\./);
  assert.match(summary, /<details>\n<summary><strong>Scanned targets \(1\)<\/strong><\/summary>/);
  assert.match(summary, /<details>\n<summary><strong>🔑 Secret Details \(0\)<\/strong><\/summary>/);
  assert.match(summary, /<details>\n<summary><strong>⚙️ Misconfiguration Details \(0\)<\/strong><\/summary>/);
  assert.match(summary, /<details open>\n<summary><strong>🛡️ Vulnerability Details/);
  assert.doesNotMatch(summary, /\[!CAUTION\]/);
});

test('links filesystem secrets and vulnerability locations to their scanned commits', () => {
  const firstSha = '123456789abcdef';
  const secondSha = 'abcdef123456789';
  const data = run([
    { meta: { kind: 'filesystem', commit_id: firstSha, scan_ok: true }, report: { SchemaVersion: 2, Results: [{
      Target: './.trivy-scope/config dir/settings.yml',
      Secrets: [{ ...secret, EndLine: 7 }],
    }, {
      Target: '.trivy-scope/package-lock.json',
      Packages: [{ ID: 'pkg@1.0', Locations: [{ StartLine: 11, EndLine: 13 }, { StartLine: 20 }, { StartLine: 0 }] }],
      Vulnerabilities: [{ ...vulnerability, PkgID: 'pkg@1.0' }],
    }] } },
    { meta: { kind: 'filesystem', commit_id: secondSha, scan_ok: true }, report: { SchemaVersion: 2, Results: [{
      Target: 'services/api/package-lock.json',
      Vulnerabilities: [{ ...vulnerability }],
    }] } },
  ]);
  const root = 'https://github.com/%73vtechnmaa/svtech_report/blob/';
  assert.ok(data.summary.includes(root + firstSha + '/config%20dir/settings.yml#L4-L7'));
  assert.ok(data.summary.includes(root + firstSha + '/package-lock.json#L11-L13'));
  assert.ok(data.summary.includes(root + firstSha + '/package-lock.json#L20"'));
  assert.ok(data.summary.includes(root + secondSha + '/services/api/package-lock.json"'));
  assert.doesNotMatch(data.summary, /blob\/[^"\n]*\.trivy-scope|#L0/);
});

test('keeps image-only or unresolved paths as text and links a known Dockerfile', () => {
  const sha = '123456789abcdef';
  const data = run([
    { meta: { kind: 'image', target: 'app:image', commit_id: sha, scan_ok: true }, report: { SchemaVersion: 2, Results: [{
      Target: 'app/config/settings.yml',
      Secrets: [secret], Vulnerabilities: [{ ...vulnerability, PkgPath: 'app/package-lock.json' }],
    }] } },
    { meta: { kind: 'filesystem', commit_id: sha, scan_ok: true }, report: { SchemaVersion: 2, Results: [{
      Target: '.trivy-scope/../outside.yml', Secrets: [secret],
    }, { Target: '/etc/passwd', Secrets: [secret] }] } },
    { meta: { kind: 'dockerfile', target: './backend/Dockerfile', commit_id: sha, scan_ok: true }, report: { SchemaVersion: 2, Results: [{
      Target: 'Dockerfile',
      Misconfigurations: [{ ID: 'AVD-DS-0002', CauseMetadata: { StartLine: 18 } }],
    }] } },
  ]);
  assert.match(data.summary, /app\/config\/settings\.yml:4/);
  assert.match(data.summary, /app\/package-lock\.json/);
  assert.doesNotMatch(data.summary, /blob\/[^"\n]*(?:app\/|outside\.yml|passwd)/);
  assert.ok(data.summary.includes('/blob/' + sha + '/backend/Dockerfile#L18'));
});

test('detail tables omit redundant target columns and keep image identities in vulnerability locations', () => {
  const report = target => ({ SchemaVersion: 2, Results: [{
    Target: target,
    Secrets: [secret],
    Misconfigurations: [{ ID: 'AVD-DS-0002', Severity: 'HIGH' }],
    Vulnerabilities: [{ ...vulnerability, VulnerabilityID: 'CVE-2026-12345', PrimaryURL: '', PkgPath: 'app/package-lock.json' }],
  }] });
  const data = run(['backend:abc', 'frontend:abc'].map(target => ({
    meta: { kind: 'image', target, scan_ok: true }, report: report(target),
  })));
  assert.doesNotMatch(data.summary, /\| Scan target \||\| Fixed in \| Target \|/);
  assert.match(data.summary, /\| Target \| Findings \| Finding policy \| Result \|/);
  assert.match(data.summary, /<code>backend:abc<\/code> · app\/package-lock\.json<br><code>frontend:abc<\/code> · app\/package-lock\.json/);
  assert.match(data.summary, /\[CVE-2026-12345\]\(https:\/\/nvd\.nist\.gov\/vuln\/detail\/CVE-2026-12345\)/);
  assert.doesNotMatch(data.summary, /\/blob\//);
});

test('resolves a Dockerfile context lockfile against the scanned Git tree and keeps image paths unlinked', () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'trivy-summary-git-'));
  const git = (...args) => execFileSync('git', args, { cwd: workspace, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  try {
    git('init');
    fs.mkdirSync(path.join(workspace, 'frontend'));
    fs.writeFileSync(path.join(workspace, 'frontend', 'Dockerfile'), 'FROM scratch\n');
    fs.writeFileSync(path.join(workspace, 'frontend', 'package-lock.json'), '{}\n');
    fs.writeFileSync(path.join(workspace, 'package-lock.json'), '{}\n');
    git('add', '.');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false',
      '-c', 'core.hooksPath=' + path.join(workspace, 'no-hooks'), 'commit', '-m', 'fixture');
    const sha = git('rev-parse', 'HEAD');
    fs.writeFileSync(path.join(workspace, 'frontend', 'newer-lock.json'), '{}\n');
    const report = { SchemaVersion: 2, Results: [{
      Target: 'package-lock.json',
      Packages: [{ ID: 'pkg@1.0', Locations: [{ StartLine: 3, EndLine: 5 }] }],
      Vulnerabilities: [{ ...vulnerability, PkgID: 'pkg@1.0', Severity: 'CRITICAL' }],
    }, { Target: 'newer-lock.json', Vulnerabilities: [vulnerability] }] };
    const { summary } = run([
      { meta: { kind: 'dockerfile', target: './frontend/Dockerfile', scan_ok: true, commit_id: sha }, report },
      { meta: { kind: 'image', target: 'frontend:abc', scan_ok: true, commit_id: sha }, report },
    ], '1', false, '', workspace);
    assert.ok(summary.includes('/blob/' + sha + '/frontend/package-lock.json#L3-L5'));
    assert.doesNotMatch(summary, /\/blob\/[^"\n]*(?:\/newer-lock\.json|\/[a-f0-9]{40}\/package-lock\.json)/);
    assert.match(summary, /<code>frontend:abc<\/code> · package-lock\.json/);
    assert.match(summary, /<strong>🔴&nbsp;CRITICAL<\/strong>/);
    assert.match(summary, /<details open>\n<summary><strong>🛡️ Vulnerability Details/);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});
