# GitHub artifacts with SeaweedFS fallback

Shared Linux composite actions in `svtechnmaa/.github/actions/artifact_with_s3_fallback`.
The actions use GitHub's artifact service first and restore from SeaweedFS when
needed. Named downloads, uploads, and GitHub-only downloads delegate to
`actions/upload-artifact@v7` and `actions/download-artifact@v8`. Same-run
pattern and all-artifact downloads with S3 credentials use the GitHub artifact
client plus a paginated SeaweedFS listing. A failed transfer fails the caller
step unless the caller sets `continue-on-error: true`.

## Inputs

Upload inputs follow [upload-artifact@v7](https://github.com/actions/upload-artifact/tree/v7).

| Input | Default | GitHub | SeaweedFS fallback |
| --- | --- | --- | --- |
| `name` | `artifact` | Artifact name | Same; with `archive: false`, upload uses the file basename |
| `path` | Required for upload; workspace for download | File, directory, wildcard, multiline paths and `!exclude` for upload; destination for download | Same upload matching/root layout using `@actions/glob`; same download destination |
| `if-no-files-found` | `warn` | `warn`, `error`, `ignore` | If GitHub upload has failed, zero matches always fail the fallback |
| `retention-days` | `0` | Repository default at 0; otherwise requested retention | Bucket/server TTL remains 60 days; requested value is metadata, not expiration enforcement |
| `compression-level` | `6` | ZIP level 0–9 | tar without compression at 0; gzip level 1–9 otherwise; ignored for raw uploads |
| `overwrite` | `false` | Replace an existing artifact if true | Replace the same S3 artifact in the current attempt; false sends `If-None-Match: *` and an existing object fails with HTTP 412 |
| `include-hidden-files` | `false` | Include dotfiles and hidden directories if true | Same matching policy |
| `archive` | `true` | ZIP if true; exactly one file uploaded unchanged if false, named after its basename | tar/tar.gz if true; exactly one file uploaded unchanged if false, named after its basename |
| `s3-access-key` | Empty | Unused | Access key; required on transfer |
| `s3-secret-key` | Empty | Unused | Secret key; required on transfer |
| `s3-endpoint` | `https://s3.svtechdev.org` | Unused | HTTPS endpoint |
| `s3-bucket` | `github-artifacts` | Unused | Artifact bucket |
| `s3-region` | `us-east-1` | Unused | Signature V4 region |
| `s3-retry-count` | `3` | Unused | Retries per S3 request after the initial attempt; nonnegative integer; `0` disables retries |

The download action accepts the inputs from
[download-artifact@v8](https://github.com/actions/download-artifact/tree/v8).

| Download input | Behavior |
| --- | --- |
| `name` | Downloads one named artifact. For raw uploads use the file basename. When no name, IDs or pattern is supplied, downloads the artifact named `artifact` directly into `path`. |
| `path` | Restores files to the given directory. Defaults to the workspace and supports tilde expansion. |
| `pattern` | Matches artifact names with Minimatch. Only used when neither `name` nor `artifact-ids` is set. Use `'{*,.*}'` to match all artifact names, including names starting with a dot. |
| `merge-multiple` | Defaults to `false`. Multiple matches get individual named directories with `false`, or one shared directory with `true`. A single match is restored directly into `path`. |
| `artifact-ids` | Comma-separated GitHub artifact IDs. GitHub only because SeaweedFS objects have no GitHub IDs. |
| `github-token`, `repository`, `run-id` | Use the token to select the GitHub source. A different repo or run is GitHub only. |
| `skip-decompress` | Defaults to `false`. With `true`, saves the downloaded archive unchanged. S3 archives use `.tar` or `.tar.gz`; raw files retain the original name either way. |
| `digest-mismatch` | Defaults to `error`. Also accepts `ignore`, `info` and `warn` for both GitHub and S3 digest mismatches. Malformed S3 digest metadata always fails. |

For same-run pattern or all-artifact downloads with S3 credentials, results from
both backends are combined by name. SeaweedFS selection starts with the latest
attempt that has the artifact. When both backends contain the same name, the
action compares GitHub's creation time with the selected S3 object's last
modified time. The newer copy is used. Equal timestamps prefer GitHub, with S3
available if that GitHub transfer fails. Missing or invalid timestamps prevent
selection, and a failed download of a newer copy does not restore an older one.
With `merge-multiple: true`, publish order is alphabetical by artifact name.
Both listings must succeed before any bulk download starts.

Upload exposes GitHub's `artifact-id`, `artifact-url` and `artifact-digest`
when GitHub stores the artifact. These are empty for S3 uploads. Download
exposes the resolved destination as `download-path`.

`overwrite` applies independently in each backend: a duplicate GitHub upload can
fail and trigger S3 fallback. S3 prevents replacement only within the same attempt;
earlier attempts remain separate. SeaweedFS must support conditional S3 PUTs for
the no-overwrite guarantee. This is not a global cross-backend artifact registry.

## Usage

```yaml
- uses: svtechnmaa/.github/actions/artifact_with_s3_fallback/upload@<sha>
  if: always()
  continue-on-error: true # Optional for informational Robot reports
  with:
    name: robot-nmaa-result-#${{ github.run_number }}
    path: |
      ${{ github.workspace }}/test_result/**
      !${{ github.workspace }}/test_result/**/*.tmp
    s3-retry-count: 3 # Optional; retries after the initial request
    s3-access-key: ${{ secrets.S3_ARTIFACT_ACCESS_KEY }}
    s3-secret-key: ${{ secrets.S3_ARTIFACT_SECRET_KEY }}

- uses: svtechnmaa/.github/actions/artifact_with_s3_fallback/download@<sha>
  with:
    name: robot-nmaa-result-#${{ github.run_number }}
    path: ${{ github.workspace }}/restored-results
    s3-access-key: ${{ secrets.S3_ARTIFACT_ACCESS_KEY }}
    s3-secret-key: ${{ secrets.S3_ARTIFACT_SECRET_KEY }}
```

Download a set of artifacts into one directory:

```yaml
- uses: svtechnmaa/.github/actions/artifact_with_s3_fallback/download@<sha>
  with:
    pattern: trivy-scan-results-*
    merge-multiple: true
    path: ${{ runner.temp }}/trivy-collect
    s3-access-key: ${{ secrets.S3_ARTIFACT_ACCESS_KEY }}
    s3-secret-key: ${{ secrets.S3_ARTIFACT_SECRET_KEY }}
```

Raw upload example:

```yaml
- uses: svtechnmaa/.github/actions/artifact_with_s3_fallback/upload@<sha>
  with:
    path: dist/release.tar.gz
    archive: false # Effective artifact name: release.tar.gz
    s3-access-key: ${{ secrets.S3_ARTIFACT_ACCESS_KEY }}
    s3-secret-key: ${{ secrets.S3_ARTIFACT_SECRET_KEY }}
```

Replace `<sha>` with the shared repository's full commit SHA. To migrate from
the combined action, append `/upload` or `/download` to the action path and remove
the `operation` input.

## Runner and repository setup

Use Actions Runner **2.327.1+** for the Node 24 actions. Linux runners also need
Bash, GNU tar, GNU find, gzip, awk, sha256sum and coreutils. Named S3 downloads and
uploads require curl 7.87.0+ with `--aws-sigv4`. Pattern and all-artifact S3
downloads require curl 8.3.0+ for SigV4 query canonicalization. The action checks
the required version before sending an S3 request.
Only failed GitHub uploads invoke `actions/github-script@v8` to resolve files with
its built-in `@actions/glob`. This handles wildcard patterns, exclusions, tilde
expansion, hidden-file filtering and the least common ancestor of search paths.
Because github-script bundles `@actions/glob` 0.4.0, `lib/prepare.cjs` filters hidden
path segments itself. Unless `include-hidden-files: true`, a hidden search root
and hidden entries below a search root are excluded. Ancestors above the search
root are not checked, matching GitHub's traversal: `.output/public/**` includes
visible files below `public`, while `.output/**` excludes the hidden root.
An explicitly selected visible file inside a hidden parent can also be included.
If GitHub upload fails and the fallback resolves no files, the action fails even
with `if-no-files-found: warn` or `ignore`, so an empty fallback cannot hide the
original upload failure. Normal GitHub no-file handling remains unchanged.
Same-run pattern and all-artifact downloads with S3 credentials need npm on
the runner and access to the npm registry. They install lockfile-pinned download
dependencies into a temporary directory. Named downloads and uploads do not
install those dependencies. S3 transfers use Bash with curl.

Create organization secrets `S3_ARTIFACT_ACCESS_KEY` and
`S3_ARTIFACT_SECRET_KEY`, granting caller repositories access. Fork PRs normally
do not receive these secrets. Transfers use Signature V4 and path-style bucket
addressing and retry transport failures (including DNS, connection resets and
partial transfers) as well as transient HTTP statuses.
Permanent HTTP statuses are handled separately from transport failures, so they
do not trigger `--retry-all-errors`. `s3-retry-count` applies to every S3 PUT, GET
and verification HEAD,
including lookups in earlier attempts and legacy paths. Its default of `3` means
one initial request plus up to three retries (four attempts total); `0` disables
retries. Retry delay is 2 seconds, and each attempt is limited to 10 minutes.
HTTP 403, 404 and 412 are not retried; download 404 proceeds to the next lookup candidate.
Transport failures after retries never fall back to an older attempt, even when
the interrupted response had HTTP status 404.
Upload uses a single S3 PUT, subject to the endpoint's request-size
limit. Access to the GitHub actions and the S3 endpoint is required.

PUT retries run at script level with curl's internal PUT retries disabled. After
a transport error, transient HTTP response or HTTP 412, a HEAD request checks
the object's upload ID, SHA-256 metadata and Content-Length against this upload.
A match confirms success even if the PUT response was lost. Each invocation
generates a fresh random upload ID; an existing object from another invocation
is never accepted as proof of success even if its bytes match. A HEAD 404 allows
a new PUT retry after an uncertain result. With `overwrite: true`, a different
or missing upload ID also allows a retry because the previous object may still
be present. With `overwrite: false`, that object fails verification. A matching
upload ID with incorrect checksum or size, or a HEAD request error, fails without
another PUT. All PUT retries remain bounded by `s3-retry-count`. With `s3-retry-count: 0`, verification still
runs but no second PUT is sent. PUT retries cover HTTP 408, 429, 500, 502, 503,
504, 522 and 524. The S3 credentials need `s3:GetObject` for HEAD and permission
to distinguish a missing object (on AWS S3, `s3:ListBucket`); otherwise verification
can fail with HTTP 403. For pattern and all-artifact downloads, the credentials
also need `s3:ListBucket` for both the workflow run's `attempts/` prefix and the
legacy `<owner>/<repo>/<run-id>/` prefix.

Call the shared actions directly, without checking out their repository. For a
private action repository, enable caller access under **Settings → Actions →
General → Access**.

To run the focused bulk tests, use Node.js 24 and run `npm ci` followed by
`npm test` in the `download` directory. The tests simulate GitHub and SeaweedFS
responses and exercise the real S3 listing and download scripts using Bash.

## S3 layout and reruns

```text
github-artifacts/
└── svtechnmaa/charts/
    └── workflows/main.yml/
        └── runs/123-987654321/
            └── attempts/
                ├── 1/artifacts/
                │   ├── vm_vars/content
                │   └── robot-nmaa-result-#123/content
                └── 2/artifacts/
                    └── release.tar.gz/content
```

Key format:
`<owner>/<repo>/workflows/<workflow-file>/runs/<run-number>-<run-id>/attempts/<attempt>/artifacts/<artifact-name>/content`.

Owner/repository refer to the caller, not the shared action repository. The
workflow filename comes from `GITHUB_WORKFLOW_REF`, so duplicate display names
do not collide. Run folders combine the visible run number and unique run ID.
Each attempt remains separate. Artifact names are URL-encoded in HTTP requests
and remain readable in S3 browsers.

The stable `content` key prevents collisions between raw files and archives,
including artifacts whose names already end in `.tar.gz`. Object metadata records
format (`tar`, `tar+gzip` or `raw`), payload SHA-256, requested retention, GitHub run/attempt URL,
workflow display name, producing job and commit SHA. Workflow/job values are
URL-encoded. S3 archives use tar rather than GitHub ZIP; download restores their
contents automatically, while raw downloads preserve the file bytes.
Compressed uploads pipe tar directly into gzip to avoid storing an intermediate
uncompressed tar file. Downloads verify SHA-256 before restoring files when the
metadata is present; older objects without checksum metadata remain readable.
Only the final HTTP response's metadata is used after retries/proxy negotiation.

Named S3 downloads check the current attempt, then previous attempts in the same workflow
run. Within each attempt it also checks the old `<artifact-name>.tar.gz` key.
As a final migration fallback it checks the original
`<owner>/<repo>/<run-id>/<artifact-name>.tar.gz` key. Only HTTP 404 advances to the
next candidate; access/network/server errors or corrupt archives fail the step.
Existing objects are not moved or deleted. This supports rerunning failed
consumers without rerunning successful producers.

## Retention and fallback limits

`retention-days` is forwarded to GitHub. It does not change S3 expiration or bucket
policy. SeaweedFS still uses the configured **60-day TTL**; an explicit different
retention value produces a fallback warning. An S3 `Expires` header would only
control HTTP caching, not automatic object deletion. See [SeaweedFS lifecycle
documentation](https://github.com/seaweedfs/seaweedfs/wiki/S3-Lifecycle).

A successful GitHub upload does **not** create an S3 copy. A later failed GitHub
download can recover only data already uploaded to S3. Mirroring every upload is
required for guaranteed copies in both backends. If rerun producers change upload
backend, the backends can contain different versions of an artifact.

The [caller run](https://github.com/svtechnmaa/stacked_charts/actions/runs/39928656906)
verifies normal SeaweedFS upload/download. Before relying
on `overwrite: false` with a deployed SeaweedFS version, use a unique scratch key
to perform two signed PUTs with `If-None-Match: *`. The second must return HTTP
412, and a subsequent GET must still return the first payload. Record the tested
SeaweedFS version alongside the deployment configuration. This conditional-PUT
check requires endpoint credentials and remains pending against the deployed server.
