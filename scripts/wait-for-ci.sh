#!/bin/bash
set -euo pipefail

# Wait for the Tests workflow (ci.yml) on a commit. The whole run must succeed,
# so a job added to ci.yml counts here without being named.
#
# Usage:
#   wait-for-ci.sh <commit-sha> [max-wait-seconds] [poll-interval-seconds]
#
# Requires: gh CLI authenticated, jq.
#
# Exit codes:
#   0 - The run succeeded
#   1 - The run failed, timed out, or was not found

COMMIT_SHA="${1:?usage: wait-for-ci.sh <commit-sha> [max-wait-seconds] [poll-interval-seconds]}"
MAX_WAIT="${2:-900}"
INTERVAL="${3:-15}"

echo "Waiting for ci.yml run on commit ${COMMIT_SHA} (max ${MAX_WAIT}s, poll ${INTERVAL}s)..."

WAITED=0
RUN_ID=""

while [ "$WAITED" -lt "$MAX_WAIT" ]; do
    RESULT=$(gh run list --workflow=ci.yml --commit="$COMMIT_SHA" \
        --json databaseId,status,conclusion --limit 1 -q '.[0]' 2>/dev/null || echo "")

    if [ -z "$RESULT" ] || [ "$RESULT" = "null" ]; then
        echo "No CI run found yet, waiting ${INTERVAL}s... (${WAITED}s elapsed)"
        sleep "$INTERVAL"
        WAITED=$((WAITED + INTERVAL))
        continue
    fi

    STATUS=$(echo "$RESULT" | jq -r '.status')

    if [ "$STATUS" = "completed" ]; then
        RUN_ID=$(echo "$RESULT" | jq -r '.databaseId')
        CONCLUSION=$(echo "$RESULT" | jq -r '.conclusion')
        echo "CI run ${RUN_ID} completed."
        break
    fi

    echo "CI run status: ${STATUS}, waiting ${INTERVAL}s... (${WAITED}s elapsed)"
    sleep "$INTERVAL"
    WAITED=$((WAITED + INTERVAL))
done

if [ -z "$RUN_ID" ]; then
    echo "❌ Timed out after ${MAX_WAIT}s waiting for CI to complete on ${COMMIT_SHA}"
    exit 1
fi

if [ "$CONCLUSION" != "success" ]; then
    echo "❌ CI ended with '${CONCLUSION}' on ${COMMIT_SHA}:"
    gh run view "$RUN_ID" --json url,jobs \
        -q '.url, (.jobs[] | select(.conclusion != "success") | "  - \(.name) (\(.conclusion))")' || true
    exit 1
fi

echo "✅ CI passed for ${COMMIT_SHA}"
