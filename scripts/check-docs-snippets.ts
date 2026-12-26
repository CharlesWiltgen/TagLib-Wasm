#!/usr/bin/env -S pnpm exec tsx
/**
 * Docs snippets gate (taglib-d8dy).
 *
 * Documentation is a primary API surface: README, AGENTS.md and docs/ carry hundreds of
 * TypeScript fences, and before this gate nothing type-checked them —
 * `docs:coverage` only checks that a public NAME appears somewhere. A snippet
 * could call a signature that no longer exists and every gate stayed green.
 *
 * What is checked: every TypeScript fence that imports `taglib-wasm` (including
 * the `jsr:`, `npm:` and esm.sh spellings). Those are the self-contained
 * examples. A snippet's context variables are supplied by a generated preamble:
 * `file`/`audioFile`/`tag`/`taglib`/`tags` get their real public types, and any
 * other undeclared identifier is declared `any` so a fragment from a prose
 * sequence still compiles. Calls on the imported API (and on the typed context)
 * are therefore checked against the source entry points.
 *
 * Not checked: fences without a package import are context fragments or API
 * signature blocks, not standalone programs; they are counted and reported, not
 * compiled. `scripts/docs-snippet-allowlist.ts` records the rare checked
 * snippet that genuinely cannot compile as written; the gate fails on a stale
 * entry too.
 *
 * A built-in self-test compiles one known-good and one known-bad snippet and
 * fails the gate if the bad call is not detected — so a broken harness cannot
 * silently bless everything.
 *
 * Usage:   pnpm run docs:snippets [path of another tsc.js]
 * Exit:    0 when every checked snippet compiles (or is allowlisted); 1 otherwise.
 */

import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { ALLOWLIST } from "./docs-snippet-allowlist.ts";

const REPO = process.cwd();
// Spawned through Node: pnpm's .cmd shim cannot be spawned without a shell on
// Windows (Node >=18.20.2 refuses .cmd without shell: true).
const TSC =
  process.argv[2] ?? join(REPO, "node_modules", "typescript", "lib", "tsc.js");
const DOC_ROOTS = ["README.md", "AGENTS.md", "docs"];
const SKIP_DIRS = new Set(["node_modules", ".vitepress", "dist", "cache"]);

interface Snippet {
  /** Stable id: `<doc path>#<1-based ordinal among that file's TS fences>`. */
  readonly id: string;
  readonly docPath: string;
  readonly line: number;
  readonly code: string;
  /** A self-contained example: imports the package. */
  readonly checked: boolean;
}

interface ManifestEntry extends Snippet {
  readonly file: string;
}

interface Diagnostic {
  readonly file: string;
  readonly line: number;
  readonly code: string;
  readonly message: string;
}

/** Markdown files under a path, recursively. */
function markdownFiles(path: string): string[] {
  const stat = statSync(path);
  if (stat.isFile()) return path.endsWith(".md") ? [path] : [];
  return readdirSync(path)
    .filter((name) => !SKIP_DIRS.has(name))
    .flatMap((name) => markdownFiles(join(path, name)));
}

/**
 * Pull TypeScript fences out of one document. The ordinal counts TS fences in
 * the file (not all fences), so ids stay stable when a shell/JSON block moves.
 */
function extractSnippets(docPath: string): Snippet[] {
  const lines = readFileSync(docPath, "utf8").split("\n");
  const snippets: Snippet[] = [];
  let ordinal = 0;
  for (let i = 0; i < lines.length; i++) {
    if (!/^```(?:ts|typescript)(?:\s.*)?$/.test(lines[i])) continue;
    const startLine = i + 2; // 1-based line of the first body line
    const body: string[] = [];
    for (i++; i < lines.length && !lines[i].startsWith("```"); i++) {
      body.push(lines[i]);
    }
    ordinal++;
    const code = body.join("\n");
    snippets.push({
      id: `${relative(REPO, docPath)}#${ordinal}`,
      docPath: relative(REPO, docPath),
      line: startLine,
      code,
      checked: /\bimport\b/.test(code) && code.includes("taglib-wasm"),
    });
  }
  return snippets;
}

/** Type declarations for context variables the docs use without declaring. */
const CONTEXT: Record<
  string,
  { type: string; kind: "type" | "value" | "expression" }
> = {
  file: { type: "AudioFile", kind: "type" },
  audioFile: { type: "AudioFile", kind: "type" },
  tag: { type: "MutableTag", kind: "type" },
  tags: { type: "ExtendedTag", kind: "type" },
  taglib: { type: "TagLib", kind: "value" },
  files: { type: "string[]", kind: "expression" },
  buffer: { type: "Uint8Array", kind: "expression" },
  audioBuffer: { type: "ArrayBuffer", kind: "expression" },
  path: { type: "string", kind: "expression" },
  song: { type: "string", kind: "expression" },
  filePath: { type: "string", kind: "expression" },
  dir: { type: "string", kind: "expression" },
  url: { type: "string", kind: "expression" },
  outputPath: { type: "string", kind: "expression" },
  destination: { type: "string", kind: "expression" },
};

const TS_PATH_MAP: Record<string, string> = Object.fromEntries(
  [
    ["taglib-wasm", "src/index.ts"],
    ["taglib-wasm/simple", "src/simple.ts"],
    ["taglib-wasm/folder", "src/folder.ts"],
    ["taglib-wasm/web", "src/web.ts"],
    ["taglib-wasm/rating", "src/rating.ts"],
    ["taglib-wasm/disc-folder", "src/disc-folder.ts"],
  ].flatMap(([specifier, entry]) => [
    [specifier, [resolve(REPO, entry)]],
    [`jsr:@charlesw/${specifier}`, [resolve(REPO, entry)]],
    [`npm:${specifier}`, [resolve(REPO, entry)]],
    ...(specifier === "taglib-wasm"
      ? [["https://esm.sh/taglib-wasm", [resolve(REPO, entry)]] as const]
      : []),
  ]),
);

/** Build the preamble that gives a snippet the context its prose omitted. */
function buildPreamble(code: string, missing: ReadonlySet<string>): string {
  const typeImports = new Set<string>();
  let needsTagLib = false;
  const declarations: string[] = [];
  for (const name of [...missing].sort()) {
    const context = CONTEXT[name];
    if (context === undefined) {
      declarations.push(`declare const ${name}: any;`);
      continue;
    }
    if (context.kind === "type") typeImports.add(context.type);
    if (context.kind === "value") needsTagLib = true;
    declarations.push(`declare const ${name}: ${context.type};`);
  }
  const preamble: string[] = [];
  if (needsTagLib) preamble.push('import { TagLib } from "taglib-wasm";');
  if (typeImports.size > 0) {
    preamble.push(
      `import type { ${[...typeImports].sort().join(", ")} } from "taglib-wasm";`,
    );
  }
  preamble.push(...declarations);
  if (preamble.length === 0) return code;
  // A shebang must stay on line 1.
  if (code.startsWith("#!")) {
    const [first, ...rest] = code.split("\n");
    return [first, ...preamble, ...rest].join("\n");
  }
  return `${preamble.join("\n")}\n${code}`;
}

function runTsc(project: string): string {
  const result = spawnSync(process.execPath, [TSC, "-p", project], {
    cwd: REPO,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return `${result.stdout ?? ""}${result.stderr ?? ""}`;
}

function parseDiagnostics(output: string): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const pattern =
    /snippets[/\\]([^()]+\.ts)\((\d+),(\d+)\): error (TS\d+): (.*)$/gm;
  for (const match of output.matchAll(pattern)) {
    diagnostics.push({
      file: match[1],
      line: Number(match[2]),
      code: match[4],
      message: match[5].trim(),
    });
  }
  return diagnostics;
}

function missingNames(output: string): Map<string, Set<string>> {
  const missing = new Map<string, Set<string>>();
  const pattern =
    /snippets[/\\]([^()]+\.ts)\(\d+,\d+\): error TS(?:2304|2552|2580|2868): Cannot find name '([^']+)'/g;
  for (const match of output.matchAll(pattern)) {
    const names = missing.get(match[1]) ?? new Set<string>();
    names.add(match[2]);
    missing.set(match[1], names);
  }
  return missing;
}

const SELF_TEST_GOOD = `import type { MutableTag } from "taglib-wasm";
declare const tag: MutableTag;
tag.setTrack(1, 2);
`;

// Three arguments to a two-argument method: the harness must flag this.
const SELF_TEST_BAD = `import type { MutableTag } from "taglib-wasm";
declare const tag: MutableTag;
tag.setTrack(1, 2, 3);
`;

function main(): void {
  const docs = DOC_ROOTS.flatMap((root) => markdownFiles(resolve(REPO, root)));
  const all = docs.flatMap((doc) => extractSnippets(doc));
  const checked = all.filter((snippet) => snippet.checked);

  const temp = mkdtempSync(join(tmpdir(), "taglib-docs-snippets-"));
  try {
    const snippetsDir = join(temp, "snippets");
    mkdirSync(snippetsDir);
    const manifest: ManifestEntry[] = [];
    for (const [index, snippet] of checked.entries()) {
      const file = `s${String(index + 1).padStart(3, "0")}.ts`;
      writeFileSync(join(snippetsDir, file), `${snippet.code}\n`);
      manifest.push({ ...snippet, file });
    }
    writeFileSync(join(snippetsDir, "__selftest_good.ts"), SELF_TEST_GOOD);
    writeFileSync(join(snippetsDir, "__selftest_bad.ts"), SELF_TEST_BAD);
    writeFileSync(
      join(temp, "wasm.d.ts"),
      "declare const module: WebAssembly.Module;\nexport default module;\n",
    );
    writeFileSync(
      join(temp, "tsconfig.json"),
      JSON.stringify(
        {
          compilerOptions: {
            target: "ES2022",
            module: "ESNext",
            moduleResolution: "Bundler",
            strict: true,
            noEmit: true,
            skipLibCheck: true,
            exactOptionalPropertyTypes: true,
            allowImportingTsExtensions: true,
            lib: ["ESNext", "DOM", "ESNext.Disposable"],
            types: ["node"],
            typeRoots: [resolve(REPO, "node_modules/@types")],
            paths: {
              ...TS_PATH_MAP,
              "taglib-wasm/taglib-web.wasm": [resolve(temp, "wasm.d.ts")],
            },
          },
          include: ["snippets/**/*.ts"],
        },
        null,
        1,
      ),
    );

    const project = join(temp, "tsconfig.json");
    const firstPass = runTsc(project);
    const missing = missingNames(firstPass);
    for (const entry of manifest) {
      const names = missing.get(entry.file);
      if (names === undefined) continue;
      writeFileSync(
        join(snippetsDir, entry.file),
        buildPreamble(entry.code, names),
      );
    }

    const secondPass = runTsc(project);
    const diagnostics = parseDiagnostics(secondPass);
    const selftestGood = diagnostics.filter(
      (d) => d.file === "__selftest_good.ts",
    );
    const selftestBad = diagnostics.filter(
      (d) => d.file === "__selftest_bad.ts",
    );
    if (selftestGood.length > 0) {
      console.error(
        `docs snippets: SELF-TEST FAILED — the known-good call did not compile:\n` +
          selftestGood.map((d) => `  ${d.code} ${d.message}`).join("\n"),
      );
      process.exit(1);
    }
    if (selftestBad.length === 0) {
      console.error(
        "docs snippets: SELF-TEST FAILED — the harness did not detect a known-bad call (three arguments to setTrack).",
      );
      process.exit(1);
    }

    const byFile = new Map<string, Diagnostic[]>();
    for (const diagnostic of diagnostics) {
      if (diagnostic.file.startsWith("__selftest_")) continue;
      const list = byFile.get(diagnostic.file) ?? [];
      list.push(diagnostic);
      byFile.set(diagnostic.file, list);
    }
    const failures: string[] = [];
    const allowlisted = new Set<string>();
    for (const entry of manifest) {
      const errors = byFile.get(entry.file) ?? [];
      if (errors.length === 0) continue;
      const reason = ALLOWLIST[entry.id];
      if (reason !== undefined) {
        allowlisted.add(entry.id);
        continue;
      }
      for (const error of errors) {
        failures.push(
          `${entry.docPath}:${entry.line} ${error.code} ${error.message}`,
        );
      }
    }
    for (const id of Object.keys(ALLOWLIST)) {
      if (!allowlisted.has(id)) {
        failures.push(
          `stale allowlist entry ${id}: the snippet now compiles — remove it`,
        );
      }
    }

    if (failures.length > 0) {
      console.error(`docs snippets: ${failures.length} failure(s)\n`);
      for (const failure of failures) console.error(`  ${failure}`);
      process.exit(1);
    }

    const skipped = all.length - checked.length;
    console.log(
      `docs snippets: checked ${checked.length} of ${all.length} TypeScript fences ` +
        `(${skipped} context fragments skipped, ${allowlisted.size} allowlisted) — ok`,
    );
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

main();
