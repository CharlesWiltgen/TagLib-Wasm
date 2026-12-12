#!/usr/bin/env bash
# Refresh build/taglib-wasi.wasm from a CI/Linux build of the current main.
#
# Why: the WASI SDK's prebuilt libc++ archives embed the builder's paths, so a
# macOS build can never match the committed CI/Linux reference (taglib-yk7j).
# .github/workflows/wasi-reference.yml builds it on ubuntu and uploads the
# binary plus wasi-reference.json (source SHA + sha256); this script verifies
# the artifact belongs to HEAD, then commits it.
#
# Usage:
#   pnpm run refresh:wasi                 # build, verify, commit
#   pnpm run refresh:wasi -- --push       # ... and push to main
#   pnpm run refresh:wasi -- --dry-run    # build, download, verify; do not write
#   pnpm run refresh:wasi -- --run-id ID  # reuse an existing refresh run
#
# The script refuses a dirty tree or a main that is behind origin/main, so the
# artifact it commits is for the commit it names. It also re-fetches after the
# build and aborts if main moved.
set -euo pipefail

usage() {
  awk 'NR > 1 && /^#/ { sub(/^# ?/, ""); print; next } NR > 1 { exit }' "$0"
}

PUSH=0
DRY_RUN=0
RUN_ID=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --push) PUSH=1 ;;
    --dry-run) DRY_RUN=1 ;;
    --run-id)
      RUN_ID="${2:?--run-id needs a value}"
      shift
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    --) ;; # pnpm forwards its `--` separator
    *)
      echo "refresh-wasi: unknown option: $1" >&2
      exit 2
      ;;
  esac
  shift
done

ROOT=$(git rev-parse --show-toplevel)
cd "$ROOT"

for tool in gh git jq; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "refresh-wasi: $tool is required" >&2
    exit 1
  fi
done

sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

BRANCH=$(git rev-parse --abbrev-ref HEAD)
if [[ "$BRANCH" != "main" ]]; then
  echo "refresh-wasi: run this from main (currently $BRANCH)" >&2
  exit 1
fi
if [[ -n "$(git status --porcelain)" ]]; then
  echo "refresh-wasi: working tree is dirty; commit or stash first" >&2
  git status --short >&2
  exit 1
fi

git fetch origin main
HEAD_SHA=$(git rev-parse HEAD)
REMOTE_SHA=$(git rev-parse origin/main)
if [[ "$HEAD_SHA" != "$REMOTE_SHA" ]]; then
  echo "refresh-wasi: local main ($HEAD_SHA) is not origin/main ($REMOTE_SHA)" >&2
  echo "Run 'git pull --ff-only origin main' and retry." >&2
  exit 1
fi

if [[ -z "$RUN_ID" ]]; then
  STARTED_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  echo "Triggering wasi-reference.yml (mode=refresh) for ${HEAD_SHA:0:7}..."
  gh workflow run wasi-reference.yml --ref main -f mode=refresh

  for _ in $(seq 1 60); do
    RUN_ID=$(gh run list --workflow=wasi-reference.yml --limit 20 \
      --json databaseId,headSha,event,createdAt \
      --jq "[.[] | select(.headSha == \"$HEAD_SHA\" and .event == \"workflow_dispatch\" and .createdAt >= \"$STARTED_AT\")][0].databaseId // empty" 2>/dev/null || true)
    [[ -n "$RUN_ID" ]] && break
    sleep 5
  done
  if [[ -z "$RUN_ID" ]]; then
    echo "refresh-wasi: the workflow run did not appear within 5 minutes" >&2
    echo "Check: gh run list --workflow=wasi-reference.yml" >&2
    exit 1
  fi
else
  echo "Using existing wasi-reference run $RUN_ID"
fi

echo "Waiting for run $RUN_ID..."
STATE=""
for _ in $(seq 1 120); do
  STATE=$(gh run view "$RUN_ID" --json status,conclusion \
    --jq '"\(.status) \(.conclusion)"')
  case "$STATE" in
    "completed success") break ;;
    "completed "*)
      echo "refresh-wasi: run concluded '$STATE' — see https://github.com/CharlesWiltgen/TagLib-Wasm/actions/runs/$RUN_ID" >&2
      gh run view "$RUN_ID" --log-failed >&2 || true
      exit 1
      ;;
    *) sleep 10 ;;
  esac
done
if [[ "$STATE" != "completed success" ]]; then
  echo "refresh-wasi: timed out waiting for run $RUN_ID" >&2
  exit 1
fi

RUN_SHA=$(gh run view "$RUN_ID" --json headSha --jq .headSha)
if [[ "$RUN_SHA" != "$HEAD_SHA" ]]; then
  echo "refresh-wasi: run built $RUN_SHA, not current HEAD $HEAD_SHA" >&2
  exit 1
fi

# main may have moved while the build ran; the artifact must belong to the
# commit this script is about to modify.
git fetch origin main
if [[ "$(git rev-parse origin/main)" != "$HEAD_SHA" ]]; then
  echo "refresh-wasi: main moved while the build ran; retry from the new HEAD" >&2
  exit 1
fi

TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
echo "Downloading wasi-reference from run $RUN_ID..."
gh run download "$RUN_ID" -n wasi-reference -D "$TMP"

BIN="$TMP/taglib-wasi.wasm"
META="$TMP/wasi-reference.json"
if [[ ! -f "$BIN" || ! -f "$META" ]]; then
  echo "refresh-wasi: artifact is missing taglib-wasi.wasm or wasi-reference.json" >&2
  ls -la "$TMP" >&2
  exit 1
fi

META_SHA=$(jq -r '.source_sha // empty' "$META")
META_HASH=$(jq -r '.sha256 // empty' "$META")
ACTUAL_HASH=$(sha256_file "$BIN")
if [[ "$META_SHA" != "$HEAD_SHA" ]]; then
  echo "refresh-wasi: artifact is for $META_SHA, not $HEAD_SHA" >&2
  exit 1
fi
if [[ "$META_HASH" != "$ACTUAL_HASH" ]]; then
  echo "refresh-wasi: artifact digest mismatch (metadata $META_HASH, actual $ACTUAL_HASH)" >&2
  exit 1
fi
echo "Verified artifact: source ${META_SHA:0:7}, sha256 $ACTUAL_HASH"

if cmp -s "$BIN" build/taglib-wasi.wasm; then
  echo "build/taglib-wasi.wasm already matches the CI/Linux build; nothing to commit."
  exit 0
fi

if [[ "$DRY_RUN" == "1" ]]; then
  echo "Dry run: would replace build/taglib-wasi.wasm with $ACTUAL_HASH (not written)."
  exit 0
fi

cp "$BIN" build/taglib-wasi.wasm
git add build/taglib-wasi.wasm
git commit -m "chore(wasm): refresh the WASI reference for ${HEAD_SHA:0:7}"
echo "Committed build/taglib-wasi.wasm for ${HEAD_SHA:0:7}."

if [[ "$PUSH" == "1" ]]; then
  if ! git push origin main; then
    echo "main is protected; land this commit through a PR instead of --push." >&2
    exit 1
  fi
  echo "Pushed to origin/main."
else
  echo "Land this commit through a PR (main is protected)."
fi
