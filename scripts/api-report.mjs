#!/usr/bin/env node
/**
 * Maintain and check the public API reports.
 *
 * `pnpm run api:report` runs tsc first, then this with --local to update the
 * committed reports. `pnpm run api:check` runs tsc and this without --local:
 * API Extractor writes a fresh report, compares it with the committed one, and
 * fails when the public surface changed without the report being updated.
 *
 * One config per package entry point; API Extractor handles one entry per run.
 */
import { Extractor, ExtractorConfig } from "@microsoft/api-extractor";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const CONFIG_DIR = fileURLToPath(new URL("../api-extractor/", import.meta.url));
const localBuild = process.argv.includes("--local");
const configs = readdirSync(CONFIG_DIR)
  .filter((file) => file.endsWith(".json") && file !== "base.json")
  .sort();

let failed = false;
for (const file of configs) {
  const config = ExtractorConfig.loadFileAndPrepare(join(CONFIG_DIR, file));
  const result = Extractor.invoke(config, {
    localBuild,
    showVerboseMessages: false,
  });
  // `succeeded` also turns false for documentation warnings (TSDoc syntax,
  // unresolved @link), which are not API-contract failures. Gate on real
  // errors and, in check mode, on the committed report actually changing.
  const changed = !localBuild && result.apiReportChanged;
  if (result.errorCount > 0 || changed) {
    failed = true;
    console.error(
      `API report failed: ${file}` +
        (changed ? " (run `pnpm run api:report` and review the diff)" : ""),
    );
  } else {
    console.log(`API report ok: ${file}`);
  }
}

if (failed) process.exit(1);
