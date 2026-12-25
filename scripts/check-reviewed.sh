#!/bin/bash
# Fails unless every commit since the last release has a record of its review.
# scripts/release-safe.sh asks before it changes anything, and again before it
# publishes. The records are git notes in this clone (refs/notes/reviews),
# written once the review is done:
#
#   git notes --ref=reviews add -m "Reviewed: <who, and what came of it>" <commit>
#   git notes --ref=reviews add -m "No review needed: <why>" <commit>
#
# "No review needed" counts only for a commit that changes nothing but docs,
# tests, examples or the version. A fix of a review's finding is a commit like
# any other: it needs a record of its own. A merge needs "Reviewed", but only
# where it is not just what git makes of it by itself.
set -euo pipefail

NEEDS_NO_REVIEW='^((docs|tests|examples)/.+|[^/"]+\.md)$'
VERSION_FILES='^(package\.json|jsr\.json|src/version\.ts)$'
VERSION_LINE='^[+-]( *"version": "[^"]+",?|export const VERSION = "[^"]+";)$'

changes_of() {
    git -c core.quotePath=false show --format= --remerge-diff --no-renames --no-relative --no-color \
        --no-ext-diff --no-textconv --ignore-submodules=none "$@"
}

only_version_changed() {
    local diff lines
    diff=$(changes_of --text --unified=0 "$1" -- package.json jsr.json src/version.ts)
    # What stands in front of the first @@ of a file is no line of it.
    lines=$(awk '/^diff /{inFile=0} /^(old|new|deleted) (file )?mode /{print} inFile && !/^@@/{print} /^@@/{inFile=1}' <<<"$diff")
    [ -n "$lines" ] && ! grep -qvE "$VERSION_LINE" <<<"$lines"
}

if [ "$(git rev-parse --is-shallow-repository)" != "false" ]; then
    echo "Reviews cannot be checked: this clone lacks part of the history. Run: git fetch --unshallow" >&2
    exit 1
fi
if ! last=$(git describe --tags --abbrev=0 --match 'v[0-9]*.[0-9]*.[0-9]*' 2>/dev/null); then
    echo "Reviews cannot be checked: no release tag is behind HEAD. Run: git fetch --tags" >&2
    exit 1
fi
commits=$(git rev-list --reverse "$last"..HEAD)

missing=()
for commit in $commits; do
    note=$(git notes --ref=reviews show "$commit" 2>/dev/null || true)
    if grep -qE '^Reviewed: *[^ ]' <<<"$note"; then
        continue
    fi
    parents=$(git show --no-patch --format=%P "$commit")
    if [[ "$parents" == *" "* ]]; then
        # Not --name-only, which leaves out a conflict that was settled by taking one side.
        own=$(changes_of "$commit")
        if [ -z "$own" ]; then
            continue
        fi
    elif grep -qE '^No review needed: *[^ ]' <<<"$note"; then
        changed=$(changes_of --name-only "$commit")
        rest=$(grep -vE "$NEEDS_NO_REVIEW" <<<"$changed" || true)
        if [ -z "$rest" ]; then
            continue
        fi
        if ! grep -qvE "$VERSION_FILES" <<<"$rest" && only_version_changed "$commit"; then
            continue
        fi
    fi
    missing+=("$commit")
done

if [ "${#missing[@]}" -gt 0 ]; then
    echo "Commits since $last without a record of a review: ${#missing[@]}" >&2
    for commit in "${missing[@]}"; do
        git log -1 --format='  %h %s' "$commit" >&2
    done
    exit 1
fi
echo "Every commit since $last has a record of its review"
