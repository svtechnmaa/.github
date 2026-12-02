import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const action = fileURLToPath(new URL('../', import.meta.url));
const mockBackends = fileURLToPath(new URL('./mock-backends.mjs', import.meta.url));
const key = (attempt, name) => 'example/repo/workflows/main.yml/runs/7-123/attempts/'
  + attempt + '/artifacts/' + name + '/content';

async function runDownload(t, fixture, attempt = '1', pattern = 'trivy-scan-results-*') {
  const temp = await mkdtemp(path.join(tmpdir(), 's3-fallback-test-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const dest = path.join(temp, 'output');
  const lib = path.join(temp, 'lib');
  const bashEnv = path.join(temp, 'bash-env');
  const fixturePath = path.join(temp, 'fixture.json');
  const posix = (file) => file.replaceAll('\\', '/');
  await mkdir(lib);
  for (const file of ['download.sh', 'list.sh', 's3.sh', 'validate.sh']) {
    const script = await readFile(path.resolve(action, '../lib', file), 'utf8');
    await writeFile(path.join(lib, file), script.replaceAll('\r\n', '\n'));
  }
  await writeFile(bashEnv, 'curl() {\n'
    + '  if [[ "$1" == --version ]]; then echo "curl 8.3.0"; return; fi\n'
    + '  "$ARTIFACT_TEST_NODE" "$ARTIFACT_TEST_CURL" --curl "$@"\n'
    + '}\n');
  await writeFile(fixturePath, JSON.stringify(fixture));

  const promise = execute(process.execPath, [
    '--experimental-test-module-mocks', '--import', pathToFileURL(mockBackends).href, path.join(action, 'download-many.mjs'),
  ], {
    env: {
      ...process.env,
      BASH_ENV: posix(bashEnv),
      ARTIFACT_TEST_BASH: process.env.ARTIFACT_TEST_BASH || 'C:/Program Files/Git/bin/bash.exe',
      ARTIFACT_TEST_CURL: posix(mockBackends),
      ARTIFACT_TEST_FIXTURE: posix(fixturePath),
      ARTIFACT_TEST_NODE: posix(process.execPath),
      ARTIFACT_ACTION_PATH: path.join(temp, 'download'),
      ARTIFACT_GITHUB_TOKEN: '',
      ARTIFACT_PATH: dest,
      ARTIFACT_PATTERN: pattern,
      ARTIFACT_MERGE_MULTIPLE: 'false',
      ARTIFACT_SKIP_DECOMPRESS: 'false',
      ARTIFACT_DIGEST_MISMATCH: 'error',
      ARTIFACT_S3_ENDPOINT: 'https://example.test',
      ARTIFACT_S3_BUCKET: 'artifacts',
      ARTIFACT_S3_RETRY_COUNT: '0',
      AWS_ACCESS_KEY_ID: 'fixture',
      AWS_SECRET_ACCESS_KEY: 'fixture',
      AWS_DEFAULT_REGION: 'us-east-1',
      GITHUB_REPOSITORY: 'example/repo',
      GITHUB_RUN_ID: '123',
      GITHUB_RUN_NUMBER: '7',
      GITHUB_RUN_ATTEMPT: attempt,
      GITHUB_WORKFLOW_REF: 'example/repo/.github/workflows/main.yml@refs/heads/main',
      RUNNER_TEMP: posix(temp),
      GITHUB_OUTPUT: path.join(temp, 'outputs'),
    },
  });
  return { dest, promise };
}

const job0 = 'trivy-scan-results-0';
const job1 = 'trivy-scan-results-1';
const github = [{ id: 10, name: job0, body: 'job 0 original GitHub report' }];

test('partial rerun prefers newer S3 report over the same GitHub name and keeps other reports', async (t) => {
  const { dest, promise } = await runDownload(t, {
    github: [...github, { id: 11, name: job1, createdAt: '2026-11-26T00:01:30Z', body: 'old GitHub report' }],
    s3: { [key(1, job1)]: 'old S3 report', [key(2, job1)]: 'current S3 report' },
    s3Timestamps: { [key(2, job1)]: '2026-11-26T00:02:00Z' },
  }, '2');
  await promise;
  assert.equal(await readFile(path.join(dest, job0, job0), 'utf8'), github[0].body);
  assert.equal(await readFile(path.join(dest, job1, job1), 'utf8'), 'current S3 report');
});

test('a newer GitHub report takes priority over older SeaweedFS content', async (t) => {
  const { dest, promise } = await runDownload(t, {
    github: [{ id: 11, name: job1, createdAt: '2026-11-26T00:02:00Z', body: 'current GitHub report' }],
    s3: { [key(1, job1)]: 'old S3 report' },
  }, '2');
  await promise;
  assert.equal(await readFile(path.join(dest, job1), 'utf8'), 'current GitHub report');
});

test('an unavailable newer S3 object does not silently download a stale version', async (t) => {
  const latest = key(2, job1);
  const { dest, promise } = await runDownload(t, {
    github: [{ id: 11, name: job1, createdAt: '2026-11-26T00:01:30Z', body: 'old GitHub report' }],
    s3: { [key(1, job1)]: 'old S3 report', [latest]: 'current S3 report' },
    s3Timestamps: { [latest]: '2026-11-26T00:02:00Z' },
    s3Unavailable: [latest],
  }, '2');
  await assert.rejects(promise, { code: 1, stderr: /Selected S3 artifact .* is unavailable/ });
  await assert.rejects(access(dest), { code: 'ENOENT' });
});

test('duplicate name requires timestamps before selecting a version', async (t) => {
  const { dest, promise } = await runDownload(t, {
    github: [{ id: 11, name: job1, body: 'undated GitHub report' }],
    s3: { [key(1, job1)]: 'S3 report' },
  });
  await assert.rejects(promise, { code: 1, stderr: /Missing or invalid timestamps/ });
  await assert.rejects(access(dest), { code: 'ENOENT' });
});

test('failed partial GitHub download is discarded before restoring S3 at the same timestamp', async (t) => {
  const { dest, promise } = await runDownload(t, {
    github: [...github, { id: 11, name: job1, createdAt: '2026-11-26T00:01:00Z', partial: true }],
    s3: { [key(1, job1)]: 'intact S3 report' },
  });
  const { stdout } = await promise;
  assert.match(stdout, /GitHub download failed for trivy-scan-results-1/);
  assert.equal(await readFile(path.join(dest, job0, job0), 'utf8'), github[0].body);
  assert.equal(await readFile(path.join(dest, job1, job1), 'utf8'), 'intact S3 report');
  await assert.rejects(access(path.join(dest, job1, 'github-only.txt')), { code: 'ENOENT' });
});

test('unavailable GitHub listing fails even when S3 has matching artifacts', async (t) => {
  const { dest, promise } = await runDownload(t, {
    githubListError: true,
    s3: { [key(1, job1)]: 'intact S3 report' },
  });
  await assert.rejects(promise, { code: 1, stderr: /Unable to list GitHub artifacts: GitHub listing unavailable/ });
  await assert.rejects(access(dest), { code: 'ENOENT' });
});

test('unavailable GitHub listing fails when S3 has no matching artifact', async (t) => {
  const { promise } = await runDownload(t, { githubListError: true, s3: {} });
  await assert.rejects(promise, { code: 1, stderr: /GitHub listing unavailable/ });
});

test('all-artifact pattern includes names starting with a dot', async (t) => {
  const { dest, promise } = await runDownload(t, {
    github,
    s3: { [key(1, '.dot-report')]: 'hidden report' },
  }, '1', '{*,.*}');
  await promise;
  assert.equal(await readFile(path.join(dest, '.dot-report/.dot-report'), 'utf8'), 'hidden report');
  assert.equal(await readFile(path.join(dest, job0, job0), 'utf8'), github[0].body);
});
