import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFile, cp, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import artifactClient from '@actions/artifact';
import { Minimatch } from 'minimatch';
import { SaxesParser } from 'saxes';

const run = promisify(execFile);
const env = process.env;
const scripts = path.resolve(env.ARTIFACT_ACTION_PATH, '../lib');
const matcher = env.ARTIFACT_PATTERN.trim() && new Minimatch(env.ARTIFACT_PATTERN.trim());
const merge = env.ARTIFACT_MERGE_MULTIPLE.toLowerCase() === 'true';
const skipDecompress = env.ARTIFACT_SKIP_DECOMPRESS.toLowerCase() === 'true';
const digestMismatch = env.ARTIFACT_DIGEST_MISMATCH;
const dest = path.resolve((env.ARTIFACT_PATH.trim() || env.GITHUB_WORKSPACE || '.').replace(/^~/, homedir()));

function parseListing(xml) {
  const objects = [];
  let object;
  let continuation = '';
  let encoded = false;
  let truncated = false;
  let root = '';
  let field = '';
  let value = '';
  const parser = new SaxesParser({ xmlns: true });
  parser.on('opentag', ({ local }) => {
    root ||= local;
    if (local === 'Contents') object = {};
    field = local;
    value = '';
  });
  parser.on('text', (text) => { value += text; });
  parser.on('closetag', ({ local }) => {
    if (local === 'Contents' && object?.key) objects.push(object);
    if (local === field && object) {
      if (local === 'Key') object.key = value;
      if (local === 'LastModified') object.lastModified = Date.parse(value);
    }
    if (local === 'Contents') object = undefined;
    if (local !== field) return;
    if (local === 'EncodingType') encoded = value === 'url';
    if (local === 'NextContinuationToken') continuation = value;
    if (local === 'IsTruncated') truncated = value === 'true';
    field = '';
  });
  parser.write(xml).close();
  if (root !== 'ListBucketResult') throw new Error('Unexpected SeaweedFS listing response');
  if (truncated && !continuation) throw new Error('Truncated SeaweedFS listing has no continuation token');
  if (encoded) {
    for (const object of objects) object.key = decodeURIComponent(object.key);
  }
  return { objects, continuation: truncated ? continuation : '' };
}

function matches(name) {
  return name && name !== '.' && name !== '..' && !/[\\/":<>|*?\x00-\x1f\x7f]/u.test(name)
    && (!matcher || matcher.match(name));
}

async function listSeaweedFS() {
  const repository = env.GITHUB_REPOSITORY;
  const workflow = env.GITHUB_WORKFLOW_REF.split('@refs/')[0].split('/').at(-1);
  const attemptsPrefix = repository + '/workflows/' + workflow + '/runs/'
    + env.GITHUB_RUN_NUMBER + '-' + env.GITHUB_RUN_ID + '/attempts/';
  const legacyPrefix = repository + '/' + env.GITHUB_RUN_ID + '/';
  const maxAttempt = Number(env.GITHUB_RUN_ATTEMPT || '1');
  const artifacts = new Map();

  for (const [layout, prefix, keyPattern] of [
    ['attempts', attemptsPrefix, /^([1-9]\d*)\/artifacts\/([^/]+)\/content$|^([1-9]\d*)\/artifacts\/([^/]+)\.tar\.gz$/u],
    ['legacy', legacyPrefix, /^([^/]+)\.tar\.gz$/u],
  ]) {
    let continuation = '';
    do {
      const { stdout } = await run('bash', [path.join(scripts, 'list.sh'), layout, continuation]);
      const listing = parseListing(stdout);
      for (const { key, lastModified } of listing.objects) {
        if (!key.startsWith(prefix)) continue;
        const match = key.slice(prefix.length).match(keyPattern);
        if (!match) continue;
        const name = layout === 'legacy' ? match[1] : (match[2] || match[4]);
        const attempt = layout === 'legacy' ? 0 : Number(match[1] || match[3]);
        if (attempt > maxAttempt || !matches(name)) continue;
        const currentFormat = layout === 'attempts' && Boolean(match[2]);
        const previous = artifacts.get(name);
        if (!previous || attempt > previous.attempt
          || (attempt === previous.attempt && currentFormat && !previous.currentFormat)) {
          artifacts.set(name, { key, lastModified, attempt, currentFormat });
        }
      }
      if (listing.continuation && listing.continuation === continuation) {
        throw new Error('SeaweedFS repeated a continuation token');
      }
      continuation = listing.continuation;
    } while (continuation);
  }
  return artifacts;
}

async function downloadGitHub(artifact, staging, findOptions) {
  const result = await artifactClient.downloadArtifact(artifact.id, {
    ...findOptions,
    path: staging,
    expectedHash: artifact.digest,
    skipDecompress,
  });
  if (!result.digestMismatch || digestMismatch === 'ignore') return;

  const message = 'GitHub checksum mismatch for artifact ' + artifact.name;
  if (digestMismatch === 'error') throw new Error(message);
  console.log(digestMismatch === 'warn' ? '::warning::' + message : message);
}

async function downloadSeaweedFS(name, key, staging) {
  try {
    const { stdout } = await run('bash', [path.join(scripts, 'download.sh')], {
      env: {
        ...env, ARTIFACT_NAME: name, ARTIFACT_S3_KEY: key, ARTIFACT_PATH: staging, GITHUB_OUTPUT: '/dev/null',
      },
    });
    process.stdout.write(stdout);
  } catch (error) {
    if (error.stdout) process.stderr.write(error.stdout);
    throw error;
  }
}

async function downloadLatest(name, github, seaweed, staging, findOptions) {
  if (!github) return downloadSeaweedFS(name, seaweed.key, staging);
  if (!seaweed) return downloadGitHub(github, staging, findOptions);

  const githubTime = new Date(github.createdAt ?? NaN).getTime();
  const s3Time = seaweed.lastModified;
  if (!Number.isFinite(githubTime) || !Number.isFinite(s3Time)) {
    throw new Error('Missing or invalid timestamps for comparing GitHub and SeaweedFS versions');
  }
  if (s3Time > githubTime) return downloadSeaweedFS(name, seaweed.key, staging);
  if (s3Time < githubTime) return downloadGitHub(github, staging, findOptions);

  try {
    await downloadGitHub(github, staging, findOptions);
  } catch (error) {
    console.log('::warning::GitHub download failed for ' + name + '; trying SeaweedFS with the same timestamp.');
    await rm(staging, { recursive: true, force: true });
    await downloadSeaweedFS(name, seaweed.key, staging);
  }
}

async function main() {
  const token = env.ARTIFACT_GITHUB_TOKEN.trim();
  const [repositoryOwner, repositoryName] = env.GITHUB_REPOSITORY.split('/');
  const findOptions = token ? {
    findBy: { token, repositoryOwner, repositoryName, workflowRunId: Number(env.GITHUB_RUN_ID) },
  } : {};
  const [{ artifacts: github }, seaweed] = await Promise.all([
    artifactClient.listArtifacts({ ...findOptions, latest: true }).catch((error) => {
      throw new Error('Unable to list GitHub artifacts: ' + error.message, { cause: error });
    }),
    listSeaweedFS(),
  ]);

  const native = new Map(github.filter(({ name }) => matches(name)).map((item) => [item.name, item]));
  const names = [...new Set([...native.keys(), ...seaweed.keys()])].sort();
  const temp = await mkdtemp(path.join(env.RUNNER_TEMP, 'download-artifacts-'));
  const failures = [];
  try {
    // Stage data before publishing so a failed GitHub transfer cannot contaminate the fallback.
    for (let index = 0; index < names.length; index += 5) {
      const batch = names.slice(index, index + 5);
      const staged = await Promise.allSettled(batch.map(async (name, offset) => {
        const staging = path.join(temp, String(index + offset));
        await downloadLatest(name, native.get(name), seaweed.get(name), staging, findOptions);
        return staging;
      }));
      for (const [offset, result] of staged.entries()) {
        const name = batch[offset];
        if (result.status === 'rejected') {
          console.error('::error::Unable to restore ' + name + ': ' + result.reason.message);
          failures.push(name);
          continue;
        }
        await mkdir(dest, { recursive: true });
        await cp(result.value, merge || names.length === 1 ? dest : path.join(dest, name),
          { recursive: true, force: true });
        await rm(result.value, { recursive: true, force: true });
      }
    }
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
  if (failures.length) throw new Error('Failed artifact downloads: ' + failures.join(', '));
  const delimiter = 'artifact-' + randomUUID();
  await appendFile(env.GITHUB_OUTPUT, 'download-path<<' + delimiter + '\n' + dest + '\n' + delimiter + '\n');
}

main().catch((error) => {
  console.error('::error::' + error.message);
  process.exitCode = 1;
});
