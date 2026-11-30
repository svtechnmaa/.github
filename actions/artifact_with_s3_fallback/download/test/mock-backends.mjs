import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { mock } from 'node:test';
import { promisify } from 'node:util';

const fixture = JSON.parse(await readFile(process.env.ARTIFACT_TEST_FIXTURE, 'utf8'));

if (process.argv[2] === '--curl') {
  const args = process.argv.slice(3);
  const url = new URL(args.at(-1));
  const output = args[args.indexOf('--output') + 1];
  if (url.searchParams.has('list-type')) {
    const prefix = url.searchParams.get('prefix');
    const token = url.searchParams.get('continuation-token') || '';
    const [key, next] = Object.keys(fixture.s3)
      .filter((value) => value.startsWith(prefix) && value > token).sort();
    const timestamp = fixture.s3Timestamps?.[key] ?? '2026-11-26T00:01:00Z';
    await writeFile(output, '<ListBucketResult><EncodingType>url</EncodingType>'
      + '<IsTruncated>' + Boolean(next) + '</IsTruncated>'
      + (key ? '<Contents><Key>' + encodeURIComponent(key) + '</Key><LastModified>'
        + timestamp + '</LastModified></Contents>' : '')
      + (next ? '<NextContinuationToken>' + key + '</NextContinuationToken>' : '')
      + '</ListBucketResult>');
    process.stdout.write('200');
  } else {
    const key = decodeURIComponent(url.pathname).replace(/^\/artifacts\//, '');
    const body = fixture.s3Unavailable?.includes(key) ? undefined : fixture.s3[key];
    const status = body === undefined ? 404 : 200;
    const headers = args[args.indexOf('--dump-header') + 1];
    const digest = createHash('sha256').update(body ?? '').digest('hex');
    await writeFile(output, body ?? '');
    await writeFile(headers, 'HTTP/1.1 ' + status + '\n'
      + 'x-amz-meta-artifact-format: raw\nx-amz-meta-artifact-sha256: ' + digest + '\n\n');
    process.stdout.write(String(status));
  }
} else {
  mock.module('@actions/artifact', {
    defaultExport: {
      async listArtifacts() {
        if (fixture.githubListError) throw new Error('GitHub listing unavailable');
        return { artifacts: fixture.github };
      },
      async downloadArtifact(id, { path: destination }) {
        const artifact = fixture.github.find((item) => item.id === id);
        await mkdir(destination, { recursive: true });
        if (artifact.partial) {
          await writeFile(path.join(destination, 'github-only.txt'), 'partial output');
          throw new Error('GitHub connection interrupted');
        }
        await writeFile(path.join(destination, artifact.name), artifact.body);
        return { digestMismatch: false };
      },
    },
  });
  if (process.platform === 'win32') {
    // Adapt the Bash paths for local Git for Windows tests of this Linux action.
    const execute = promisify(execFile);
    const posix = (file) => file?.replaceAll('\\', '/');
    const gitBash = () => {};
    gitBash[promisify.custom] = (_file, [script, ...args], options = {}) =>
      execute(process.env.ARTIFACT_TEST_BASH, [posix(script), ...args], {
        ...options,
        env: { ...process.env, ...options.env, ARTIFACT_PATH: posix(options.env?.ARTIFACT_PATH) || '' },
      });
    mock.module('node:child_process', { namedExports: { execFile: gitBash } });
  }
}
