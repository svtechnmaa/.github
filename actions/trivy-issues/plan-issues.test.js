const assert = require('node:assert/strict');
const { test } = require('node:test');
const { planIssues } = require('./plan-issues');

test('groups new packages and preserves existing issues, including closed ones', async () => {
  const issues = [];
  const blamedCommit = 'a'.repeat(40);
  const scannedCommit = 'b'.repeat(40);
  const mergedCommit = 'c'.repeat(40);
  const options = {
    runUrl: 'https://github.com/example/repo/actions/runs/1',
    blame: (sha) => {
      assert.equal(sha, mergedCommit);
      return blamedCommit;
    },
    getCommit: async (sha) => {
      if (sha === blamedCommit) return { author: { login: 'LastEditor' }, committer: { login: 'Integrator' } };
      assert.equal(sha, scannedCommit);
      return { committer: { login: 'Integrator' } };
    },
    canAssign: async (login) => ['lasteditor', 'integrator'].includes(login),
  };
  const finding = (name, locations = []) => ({
    name, advisory: 'CVE-2026-12345', packageKey: `npm/${name}`, severity: 'HIGH', commit: scannedCommit, locations,
  });
  const located = {
    ...finding('A', [{ file: 'lock.json', start: 5, end: 5 }]),
    sourceCommit: mergedCommit,
    scanType: 'filesystem',
    severity: 'CRITICAL',
  };
  const plan = (...findings) => planIssues(findings, [{ data: issues }], options);
  const { newIssues: initial, stillDetected: initialWarnings } = await plan(
    located,
    { ...finding('B'), scanType: 'image' },
    { ...finding('B'), scanType: 'dockerfile' },
    finding('C'),
  );
  assert.equal(initial.length, 1);
  assert.equal(initial[0].severityLabel.name, 'severity: critical');
  assert.deepEqual(initialWarnings, []);
  assert.deepEqual(initial[0].assignees, ['lasteditor', 'integrator']);
  assert.equal((initial[0].body.match(/<!-- trivy-package:/g) || []).length, 3);
  assert.match(initial[0].body, /Filesystem \(fs\) \| lock\.json:5/);
  assert.match(initial[0].body, /\| B \| HIGH \| Container image \|/);
  assert.match(initial[0].body, /\| B \| HIGH \| Dockerfile \|/);
  assert.deepEqual(initial[0].commentRows, [
    'CVE-2026-12345 | CRITICAL | A | Filesystem (fs)',
    'CVE-2026-12345 | HIGH | B | Container image',
    'CVE-2026-12345 | HIGH | B | Dockerfile',
    'CVE-2026-12345 | HIGH | C | —',
  ]);
  assert.doesNotMatch(initial[0].body, /Exception through/);

  const closedIssue = { ...initial[0], number: 1, state: 'closed', html_url: 'https://github.com/example/repo/issues/1' };
  issues.push(closedIssue);
  const repeatedFindings = ['image', 'dockerfile'].map((scanType) => ({ ...finding('C'), scanType }));
  const repeated = await plan(...repeatedFindings);
  assert.deepEqual(repeated.newIssues, []);
  assert.equal(repeated.stillDetected.length, 1);
  assert.match(repeated.stillDetected[0].line, /CVE-2026-12345 in C \(HIGH\).*closed issue #1/);
  assert.match(repeated.stillDetected[0].line, /https:\/\/github\.com\/example\/repo\/issues\/1/);
  assert.match(repeated.stillDetected[0].line, /Container image, Dockerfile/);

  const { newIssues: next, stillDetected } = await plan(...repeatedFindings, finding('D'));
  assert.deepEqual(stillDetected, repeated.stillDetected);
  assert.equal(next.length, 1);
  assert.equal(next[0].severityLabel.name, 'severity: high');
  assert.equal((next[0].body.match(/<!-- trivy-package:/g) || []).length, 1);
  assert.match(next[0].body, /Previously tracked packages for this advisory: #1\./);
  assert.deepEqual(next[0].assignees, ['integrator']);
  issues.push({ ...next[0], number: 2, state: 'open', html_url: 'https://github.com/example/repo/issues/2' });
  assert.deepEqual(await plan(finding('D'), finding('D')), {
    newIssues: [], stillDetected: [], existingIssues: [{ number: 2, url: issues[1].html_url, commentRows: ['CVE-2026-12345 | HIGH | D | —'] }],
  });
  issues.push({ ...closedIssue, number: 3, state: 'open', html_url: 'https://github.com/example/repo/issues/3' });
  assert.deepEqual(await plan(finding('C')), {
    newIssues: [], stillDetected: [], existingIssues: [{ number: 3, url: issues[2].html_url, commentRows: ['CVE-2026-12345 | HIGH | C | —'] }],
  });
});
