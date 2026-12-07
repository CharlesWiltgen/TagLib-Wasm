/**
 * Docs export enumeration guard (taglib-wl6y).
 *
 * `docs:coverage` only fails when a public export is missing from the docs, so
 * a regression in scripts/docs-exports.ts that stops *seeing* a real export
 * would make the gate pass more easily, not fail. Compare the enumeration with
 * the committed API Extractor reports — an independent projection of the same
 * public surface, whose freshness `api:check` enforces.
 *
 * The reports are read with or without CRLF line endings (API Extractor emits
 * CRLF) and omit `export * as` namespace aliases, so `bwf` is added explicitly.
 * The kind assertions cover every docs-coverage category.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vite-plus/test";
import { collectPublicExports } from "../scripts/docs-exports.ts";

const ROOT = process.cwd();
const ENTRY_POINTS = [
  "src/index.ts",
  "src/simple.ts",
  "src/folder.ts",
  "src/disc-folder.ts",
  "src/web.ts",
  "src/rating.ts",
];
const REPORTS = [
  "api-report/taglib-wasm.api.md",
  "api-report/simple.api.md",
  "api-report/folder.api.md",
  "api-report/disc-folder.api.md",
  "api-report/web.api.md",
  "api-report/rating.api.md",
];

/** Public names in the committed API reports, across all entry points. */
function reportNames(): Set<string> {
  const names = new Set<string>();
  for (const report of REPORTS) {
    const text = readFileSync(join(ROOT, report), "utf8");
    for (const line of text.split(/\r?\n/)) {
      const declaration = line.match(
        /^export (?:declare )?(?:abstract )?(?:function|class|interface|type|const|enum|namespace) ([A-Za-z_$][\w$]*)/,
      );
      if (declaration !== null) {
        names.add(declaration[1]);
        continue;
      }
      const list = line.match(/^export(?: type)? \{ (.+) \}$/);
      if (list === null) continue;
      for (const item of list[1].split(",")) {
        const [original, alias] = item.trim().split(/\s+as\s+/);
        if (original !== "") names.add((alias ?? original).trim());
      }
    }
  }
  // API Extractor reports a namespace declaration but no export line for
  // `export * as bwf`; it is still public.
  names.add("bwf");
  return names;
}

it("docs export enumeration matches the committed API reports", () => {
  const actual = collectPublicExports(ENTRY_POINTS);
  expect([...actual.keys()].sort()).toStrictEqual([...reportNames()].sort());

  // The tricky forms, covering every docs-coverage category.
  expect(actual.get("bwf")).toStrictEqual("namespace");
  expect(actual.get("PropertyKey")).toStrictEqual("type");
  expect(actual.get("AudioFile")).toStrictEqual("interface");
  expect(actual.get("TagLib")).toStrictEqual("class");
  expect(actual.get("readTags")).toStrictEqual("function");
  expect(actual.get("SUPPORTED_FORMATS")).toStrictEqual("const");
});
