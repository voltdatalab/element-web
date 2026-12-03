#!/usr/bin/env bash
# Copyright 2026 Volt Data Lab
# SPDX-License-Identifier: AGPL-3.0-only
#
# Runs the agent artifact security gate in the Playwright image, with the DNS bait as the only resolver, so
# that a name an artifact makes the browser resolve is recorded. Builds the app first unless SKIP_BUILD=1.
# The report lands in $ARTIFACT_GATE_OUTPUT (default: a temporary directory), summarised on stdout.
# Artifacts are shown without scripts, as by default; ARTIFACT_GATE_SCRIPTS=1 shows them as the scripts lab does.
# Arguments go to `playwright test`, for a closer look at some case; the verdict refuses the report of such a run,
# since its command line is not the gate's (see reportSchema.ts).
set -euo pipefail

root="$(cd "$(dirname "$0")/../../../.." && pwd)"
output="${ARTIFACT_GATE_OUTPUT:-$(mktemp -d)}"
version="$(node -p "require('$root/node_modules/@playwright/test/package.json').version")"

# The verdict's and the rules' own tests first, the verdict's against every mutation of a real report too: a
# summary that cannot be trusted makes the run pointless.
gate="$root/apps/web/playwright/artifact-gate"
node --test "$gate/verdicts.test.ts" "$gate/mutations.test.ts" "$gate/rules.test.ts" "$gate/collect.test.ts"

if [ "${SKIP_BUILD:-0}" != "1" ]; then
    (cd "$root/apps/web" && pnpm build)
fi

# One id for this run, which every test records; see playwright.config.ts.
run_id="$(node -p 'require("node:crypto").randomUUID()')"
echo "Run: $run_id"

docker run --rm --init --ipc=host --dns 127.0.0.1 \
    -v "$root:/repo:ro" -v "$output:/output" -w /repo \
    -e ARTIFACT_GATE_DNS=1 -e ARTIFACT_GATE_OUTPUT=/output -e ARTIFACT_GATE_SCRIPTS="${ARTIFACT_GATE_SCRIPTS:-0}" \
    -e ARTIFACT_GATE_RUN_ID="$run_id" \
    "mcr.microsoft.com/playwright:v$version-noble" \
    node node_modules/@playwright/test/cli.js test -c apps/web/playwright/artifact-gate/playwright.config.ts "$@" ||
    status=$?

# The summary decides the verdict: passed, failed or inconclusive per case, green only with no failure and no
# unjustified inconclusive.
node "$root/apps/web/playwright/artifact-gate/summarize.ts" "$output/report.json" || status="${status:-1}"
echo "Report: $output/report.json"
exit "${status:-0}"
