# Trivy Report

Call this action once after the Trivy scan actions. It reads their collected results, writes one GitHub Summary, applies the finding gate, and uploads email content when findings or scan errors exist. It does not send email or need SMTP credentials.

## Input

| Input | Required | Default | Purpose |
| --- | --- | --- | --- |
| `report_dir` | No | `$RUNNER_TEMP/trivy-collect/$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT` | Directory containing collected scan folders. Set this when results were downloaded from other jobs or stored elsewhere. |
| `track_ignored_vul` | No | `true` | Upload eligible vulnerability findings for issue tracking. |

## Outputs

| Output | Meaning |
| --- | --- |
| `total_scans` | Number of collected scans. |
| `total_findings` | Total vulnerabilities, secrets, and misconfigurations. |
| `gate_failed` | `true` if a scan failed or a non-ignored finding was found. |
| `notification_required` | `true` if findings or scan errors require an email. |
| `notification_artifact_name` | Artifact containing `trivy-mail.html`, `trivy-mail.txt`, and `trivy-mail-details.json`. |
| `trivy_issue_artifact` | Name of the uploaded issue artifact. Empty if there are no eligible vulnerabilities or the upload did not succeed. |
| `trivy_issue_upload_status` | Issue artifact upload outcome: `skipped`, `success`, `failed`, or `cancelled`. A failed upload adds a warning to the Job Summary. |

Vulnerabilities and misconfigurations can be allowed independently by repository policy. Allowed findings remain visible in the Summary and email but do not block the scan gate. Secrets and scan errors always block. Clean scans produce a Summary but no email artifact. Legacy output names remain available during migration.

## Finding policy

The calling workflow passes one organization variable as `finding_policy: ${{ vars.TRIVY_FINDING_POLICY }}` to each scan action. Only configured exceptions are allowed:

```json
{
  "svtech_report": {
    "vulnerabilities": {
      "expires_at": "2027-03-31",
      "description": "Legacy dependencies pending upgrade"
    },
    "misconfigurations": {
      "expires_at": "2027-02-28",
      "description": "Legacy Dockerfile pending hardening"
    }
  }
}
```

The exception applies through the named date in `Asia/Ho_Chi_Minh`; it blocks again from 00:00 on the following day. An absent repository or category blocks by default. The selected repository's entry must contain only the two category names above; each present category requires a real `YYYY-MM-DD` date and a nonempty description. Invalid entries fail policy evaluation. Expired exceptions remain visible in the Summary and email when findings exist. Updating the variable does not rerun existing PR checks.

The Summary and email show the gate result, four category counts, applicable exceptions and the actions to take. The Summary keeps scanned targets in a four-column table and lists one row per CVE/advisory ID; its separate columns preserve the association between affected packages, installed versions, reported fixes, targets and locations. Misconfigurations and secrets use detail tables without exposing secret values. The email keeps the four category counts on one row, groups scanned targets in a compact panel, and links to the specific run attempt. A passing scan with allowed findings says `PASSED · Findings allowed by a temporary exception` in the Summary and `FINDINGS FOUND · CHECK PASSED` in the email.

## Vulnerability exception issues

`scan-secret.yml` and the CI starter workflow use their existing scans.
Issue tracking is enabled by default. Each issue job uses `trivy_issue_artifact`
and requests `issues: write` and `pull-requests: write`. If GitHub denies the issue operation, the issue
job logs a warning with the repository and HTTP status.
New issue URLs and links to matching existing issues are printed in the job log.

The issue artifact requires a passing scan gate and an active vulnerability
exception for the repository. In CI, the issue job also requires the
existing `scan_bypassed` output. A skipped scan, including CI with
`no-scan`, does not produce issue candidates.

The issue and email artifact transfers use the shared
`artifact_with_s3_fallback` actions. The workflows set
`S3_ARTIFACT_ACCESS_KEY` and `S3_ARTIFACT_SECRET_KEY` from secrets in the
step environment for Trivy composites and pass them directly to the issue
artifact download action.
Successful GitHub uploads are stored on GitHub. SeaweedFS stores uploads
that fall back after a GitHub upload failure. Without credentials, artifact
transfers use GitHub only.

| Action input | Default | Purpose |
| --- | --- | --- |
| `trivy_issue_data_file` | Required | Path to the downloaded `trivy-issue-data.json`. |
| `trivy_output_format` | `json` | The action accepts the JSON issue output prepared by `trivy-report`. |
| `repository` | Calling repository | Destination in `owner/repo` format. |
| `issues_token` | `GITHUB_TOKEN` | Supply a secret with Issues write access when targeting another repository. |
| `comment_on_pr` | `true` | Post a comment with Trivy issue links and warnings that have not been posted on the current pull request. |
| `write_job_summary` | `true` | Include issue results in the Job Summary. Use `false` to keep issue results in the log. |

Keep a single caller repository per issue destination. GitHub scopes
concurrency groups to the calling repository.

Each issue groups newly observed packages for one advisory. The workflow
checks open and closed issues labeled `trivy-exception` using the hidden
advisory and package markers in their bodies. Keep the label and markers to
preserve deduplication. Developers close issues manually after verifying the
fixes.
New issues get a `severity: <level>` label based on the highest Trivy
severity among the packages listed in the issue. The body and label reflect
the first detection. Use the latest workflow report for current severity and
versions. Long issue bodies list a subset of the affected locations and link
to the full report.

When the latest report still shows a package tracked by a closed issue, the
job summary lists it under **Still detected** with a link to the closed issue.
On pull request runs, the comment includes newly opened issues, matching
open issues not yet linked, and closed-issue warnings not already posted on
that pull request. Each entry shows the advisory ID, severity, affected
package, and scan type. The comment uses the calling
repository's `GITHUB_TOKEN`. Grant `pull-requests: write` on the issue job if
GitHub refuses access to pull request comments.
The action logs a warning if GitHub refuses the comment.

For filesystem findings with a package location in a tracked file, the issue
workflow assigns the author and committer of the latest change to the
reported line range, provided GitHub can assign their accounts. For findings
without a usable repository location, including image findings, it tries
the committer of the scanned commit.

These are scan decisions, not confirmation that the build was bypassed. When a
workflow uses `trivy-check-scan-status`, its final step appends the actual build
bypass decision to the GitHub Summary after all required build work finishes.

## Same-job scans

When scans and this action run in the same job, no `report_dir` input is needed:

```yaml
- uses: svtechnmaa/.github/actions/trivy-dockerfile-scan@main
  with:
    dockerfile_path: ./Dockerfile
    commit_author_name: ${{ steps.commit_author.outputs.name }}
    commit_id: ${{ github.sha }}

- uses: svtechnmaa/.github/actions/trivy-report@main
  id: trivy_report
  if: always()
```

## Scans in separate jobs

Each scan job must upload `$RUNNER_TEMP/trivy-collect/$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT`. A report job downloads the results into one directory and passes that directory as `report_dir`. See the workflow template for the downstream `trivy-mail` job pattern.
