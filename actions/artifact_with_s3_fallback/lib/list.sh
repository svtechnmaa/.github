#!/usr/bin/env bash
set -euo pipefail

source "${BASH_SOURCE[0]%/*}/s3.sh"

temp_dir=
trap cleanup_s3 EXIT
# curl 8.3.0 added SigV4 query canonicalization for signed listings.
init_s3 8 3 >&2
case "$1" in
  attempts) prefix="$run_key/attempts/" ;;
  legacy) prefix="$GITHUB_REPOSITORY/$GITHUB_RUN_ID/" ;;
  *) exit 1 ;;
esac

# Percent-encode spaces before curl signs the query. A literal + is a different byte.
query="encoding-type=url&list-type=2&max-keys=250&prefix=$(urlencode "$prefix")"
if [[ -n "$2" ]]; then
  query="continuation-token=$(urlencode "$2")&$query"
fi
status=$(curl "${curl_options[@]}" --output "$archive" --write-out '%{http_code}' \
  "${ARTIFACT_S3_ENDPOINT%/}/$ARTIFACT_S3_BUCKET?$query")
if [[ "$status" != 200 ]]; then
  echo "::error::Unable to list SeaweedFS artifacts (HTTP $status)." >&2
  exit 1
fi
cat -- "$archive"
