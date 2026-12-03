#!/usr/bin/env bash
set -euo pipefail

# Report the public API delta between the last release tag and the working tree.
#
# The reports are committed, so this is a reviewable surface diff; the release
# operator uses it to classify the version bump. The release workflow creates
# the tag only after every registry has the version, so the latest tag is the
# latest published release. The npm probe is advisory: a tag that is not on npm
# (an interrupted release) is called out rather than silently trusted.

prev=$(git describe --tags --abbrev=0 --match 'v[0-9]*' 2>/dev/null || true)
if [ -z "$prev" ]; then
    echo "No release tag found; no API delta to report."
    exit 0
fi

version=${prev#v}
if npm view "taglib-wasm@$version" version >/dev/null 2>&1; then
    echo "API delta since published $version ($prev):"
else
    echo "API delta since $prev (not verified as published on npm):"
fi

if ! git cat-file -e "$prev:api-report" 2>/dev/null; then
    echo "No API reports exist at $prev; this is the first release that ships reports."
    echo "The current reports are the baseline."
    exit 0
fi

if [ -z "$(git diff --name-only "$prev" -- api-report/)" ]; then
    echo "No public API changes."
    exit 0
fi

echo
git diff --stat "$prev" -- api-report/
echo
git diff "$prev" -- api-report/ | sed -n '1,240p'
echo
echo "Classify the surface change for the version: removed or renamed exports"
echo "or signatures = major; additions = minor; no API report changes = patch."
