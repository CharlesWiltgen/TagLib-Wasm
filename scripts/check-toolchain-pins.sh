#!/bin/bash
# Verify the wasm build toolchain pins agree across every file that declares
# them. The Emscripten check byte-compares a fresh build against the committed
# binary, and every WASI build (ci.yml, sonarcloud.yml and the publish
# workflow) must produce the shipped/ tested binary with the same toolchain, so
# a bump that misses one pin reds a check with a confusing "stale binary" or
# "different bytes" error — this has happened twice
# (6.0.3->6.0.6 and 6.0.6->6.0.7 both left publish-everywhere.yml and/or
# setup-dev-env.sh behind). This guard makes drift fail fast at the pins
# themselves. Runs in CI (lint job) and locally (pnpm run check:all).
#
# Covered pins:
#   emsdk    — .github/actions/build-emscripten/action.yml and
#              .github/workflows/publish-everywhere.yml
#              (mymindstorm/setup-emsdk version:), and build/setup-dev-env.sh
#              (emsdk install/activate). sonarcloud.yml carries no emsdk pin:
#              that job runs the tests against the built WASI binary, not an
#              Emscripten build.
#   wasi-sdk — .github/actions/build-wasi/action.yml (WASI_VERSION),
#              build/setup-dev-env.sh (WASI_VERSION),
#              build/setup-wasi-sdk.sh (WASI_SDK_VERSION_FULL)
#   binaryen — .github/actions/build-wasi/action.yml, build/setup-dev-env.sh
#              (binaryen@), and mise.toml (npm:binaryen) when that local file
#              exists. No workflow may name either version itself: each one
#              gets the WASI tools from that action.
#   deno     — .github/workflows/{ci,publish-everywhere,sonarcloud}.yml
#              (deno-version:); every workflow is scanned, so a new file
#              declaring a second version also fails
#   bun      — .github/workflows/{ci,sonarcloud}.yml (bun-version:), with the
#              same every-workflow scan

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

fail() {
  echo "::error::toolchain pin drift: $1" >&2
  exit 1
}

# A family with several sources must not pass just because ONE source still
# yields a pin: the `printf '%s\n' ... | grep .` filters below drop empty
# sources, so a lookup that stops matching would otherwise vanish silently.
# Every required source is asserted individually; mise.toml stays optional
# (gitignored, absent on CI).
require_pin() {
  local label="$1" value="$2"
  if [ -z "$value" ]; then
    fail "$label — no pin found (file moved, renamed, or format changed?)"
  fi
}

# All declarations of one pin family must reduce to a single distinct value.
check_family() {
  local name="$1" combined="$2"
  local count distinct
  count="$(printf '%s\n' "$combined" | grep -c . || true)"
  if [ "$count" -eq 0 ]; then
    fail "$name — no pin found (file moved, renamed, or format changed?)"
  fi
  distinct="$(printf '%s\n' "$combined" | sort -u | tr '\n' ' ')"
  if [ "$(printf '%s\n' "$combined" | sort -u | wc -l | tr -d ' ')" -ne 1 ]; then
    fail "$name — pins disagree: $distinct"
  fi
  echo "✓ $name: $distinct"
}

WF_FILES=(.github/workflows/ci.yml .github/workflows/sonarcloud.yml .github/workflows/publish-everywhere.yml)

# Every lookup below ends in `|| true`. Under `set -euo pipefail` a pattern
# that stops matching aborts the script mid-flight, which would hide
# check_family's designed "no pin found (file moved, renamed, or format
# changed?)" diagnostic — the exact confusing-failure class this guard exists
# to prevent. Never drop the `|| true`.
emsdk_pin() { # files
  grep -hA2 'mymindstorm/setup-emsdk' "$@" \
    | grep -oE 'version: [0-9]+\.[0-9]+\.[0-9]+' | awk '{print $2}' || true
}
EMSCRIPTEN_ACTION=.github/actions/build-emscripten/action.yml
emsdk_action="$(emsdk_pin "$EMSCRIPTEN_ACTION")"
emsdk_wf="$(emsdk_pin "${WF_FILES[@]}")"
emsdk_dev="$(grep -hoE 'emsdk (install|activate) [0-9]+\.[0-9]+\.[0-9]+' build/setup-dev-env.sh \
  | awk '{print $3}' || true)"
require_pin "emsdk ($EMSCRIPTEN_ACTION)" "$emsdk_action"
require_pin "emsdk (workflows)" "$emsdk_wf"
require_pin "emsdk (build/setup-dev-env.sh)" "$emsdk_dev"
check_family "emsdk" "$emsdk_action
$emsdk_wf
$emsdk_dev"

WASI_ACTION=.github/actions/build-wasi/action.yml
own_wasi_pins="$(grep -nE 'WASI_VERSION[:=]|binaryen@' .github/workflows/*.yml || true)"
if [ -n "$own_wasi_pins" ]; then
  fail "a workflow names a WASI tool version itself; use $WASI_ACTION: $own_wasi_pins"
fi
wasi_wf="$(grep -oE 'WASI_VERSION=[0-9]+\.[0-9]+' "$WASI_ACTION" \
  | head -1 | grep -oE '[0-9]+\.[0-9]+$' || true)"
require_pin "wasi-sdk ($WASI_ACTION)" "$wasi_wf"
wasi_dev="$(grep -oE 'WASI_VERSION="[0-9]+\.[0-9]+"' build/setup-dev-env.sh \
  | head -1 | sed -E 's/.*"([0-9.]+)"/\1/' || true)"
wasi_local="$(grep -oE 'WASI_SDK_VERSION_FULL="[0-9]+\.[0-9]+"' build/setup-wasi-sdk.sh \
  | head -1 | sed -E 's/.*"([0-9.]+)"/\1/' || true)"
require_pin "wasi-sdk (build/setup-dev-env.sh)" "$wasi_dev"
require_pin "wasi-sdk (build/setup-wasi-sdk.sh)" "$wasi_local"
check_family "wasi-sdk" "$(printf '%s\n' "$wasi_wf" "$wasi_dev" "$wasi_local" | grep .)"

# mise.toml is gitignored (local toolchain manager), so its pins are checked
# only when the file is present — CI checkouts have none. The workflow and
# setup-script pins above/below are the ones CI enforces independently.
if [ -f mise.toml ]; then
  bin_mise="$(grep -oE '"npm:binaryen" = "[0-9]+\.[0-9]+\.[0-9]+"' mise.toml \
    | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' || true)"
  # The file exists, so its pin must be found: without this a renamed or
  # reformatted line would empty the value and the filter below would drop it
  # silently — the vanish-class this guard exists to close.
  require_pin "binaryen (mise.toml)" "$bin_mise"
else
  bin_mise=""
fi

bin_wf="$(grep -oE 'binaryen@[0-9]+\.[0-9]+\.[0-9]+' "$WASI_ACTION" | sed 's/.*@//' || true)"
require_pin "binaryen ($WASI_ACTION)" "$bin_wf"
bin_dev="$(grep -oE 'binaryen@[0-9]+\.[0-9]+\.[0-9]+' build/setup-dev-env.sh | sed 's/.*@//' || true)"
require_pin "binaryen (build/setup-dev-env.sh)" "$bin_dev"
check_family "binaryen" "$(printf '%s\n' "$bin_wf" "$bin_dev" "$bin_mise" | grep .)"

# deno / bun — the runtime pins the test legs depend on. Deno is declared in
# ci.yml, publish-everywhere.yml (four legs) and sonarcloud.yml; Bun in ci.yml
# and sonarcloud.yml. A one-file bump would run the weekly Sonar job on a
# different runtime than main CI, so every workflow is scanned into the family
# (a new file with a second version fails) while each known file is asserted
# individually (a file losing its pin cannot vanish into the family check).
pin_values() { # file, key
  grep -oE "$2:[[:space:]]*\"?[0-9]+\.[0-9]+\.[0-9]+" "$1" 2>/dev/null \
    | sed -E "s/.*:[[:space:]]*\"?//" || true
}

WF_ALL=(.github/workflows/*.yml)
deno_wf_files=(.github/workflows/ci.yml .github/workflows/publish-everywhere.yml .github/workflows/sonarcloud.yml)
bun_wf_files=(.github/workflows/ci.yml .github/workflows/sonarcloud.yml)

deno_all=""
for f in "${WF_ALL[@]}"; do
  deno_all+="$(pin_values "$f" deno-version)"$'\n'
done
for f in "${deno_wf_files[@]}"; do
  require_pin "deno-version ($f)" "$(pin_values "$f" deno-version)"
done
check_family "deno-version" "$(printf '%s\n' "$deno_all" | grep . || true)"

bun_all=""
for f in "${WF_ALL[@]}"; do
  bun_all+="$(pin_values "$f" bun-version)"$'\n'
done
for f in "${bun_wf_files[@]}"; do
  require_pin "bun-version ($f)" "$(pin_values "$f" bun-version)"
done
check_family "bun-version" "$(printf '%s\n' "$bun_all" | grep . || true)"

echo "All toolchain pins agree."
