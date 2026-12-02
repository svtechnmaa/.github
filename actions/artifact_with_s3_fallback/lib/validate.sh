#!/usr/bin/env bash

validate_retry_count() {
  if [[ ! "$1" =~ ^(0|[1-9][0-9]*)$ ]]; then
    echo '::error::s3-retry-count must be a nonnegative integer'
    return 1
  fi
}

validate_artifact_name() {
  local LC_ALL=C name="$1" forbidden='[\\/":<>|*?[:cntrl:]]'
  if [[ "$name" != *[![:space:]]* || "$name" == . || "$name" == .. || "$name" =~ $forbidden ]]; then
    echo '::error::Invalid artifact name'
    return 1
  fi
}

export_artifact_name() {
  local name="$1"
  validate_artifact_name "$name" || return 1
  # Use the same name for the GitHub action and the S3 fallback.
  name=${name#"${name%%[![:space:]]*}"}
  name=${name%"${name##*[![:space:]]}"}
  validate_artifact_name "$name" || return 1
  printf 'name=%s\n' "$name" >> "$GITHUB_OUTPUT"
}

resolve_artifact_path() {
  # Match the native action's input trimming, workspace default and path resolution.
  ARTIFACT_PATH=${ARTIFACT_PATH#"${ARTIFACT_PATH%%[![:space:]]*}"}
  ARTIFACT_PATH=${ARTIFACT_PATH%"${ARTIFACT_PATH##*[![:space:]]}"}
  ARTIFACT_PATH=${ARTIFACT_PATH:-${GITHUB_WORKSPACE:-$PWD}}
  IFS= read -r -d '' ARTIFACT_PATH < <(realpath -msz -- "${ARTIFACT_PATH/#\~/$HOME}")
}

# Copy each entry so the destination keeps its own permissions.
copy_artifact_contents() {
  mkdir -p -- "$2"
  find "$1" -mindepth 1 -maxdepth 1 -exec cp -a -t "$2" -- {} +
}

export_download_path() {
  local delimiter
  delimiter=$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')
  printf 'download-path<<%s\n%s\n%s\n' "$delimiter" "$ARTIFACT_PATH" "$delimiter" >> "$GITHUB_OUTPUT"
}
