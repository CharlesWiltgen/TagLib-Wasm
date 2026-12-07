/**
 * Enumerate the package's public exports without the TypeScript compiler API.
 *
 * TypeScript 7's package has no stable JS compiler API: its entry point is
 * `lib/version.cjs`, and the compiler itself is a native binary behind `tsc`.
 * The previous implementation (`ts.createProgram` + TypeChecker) therefore
 * cannot survive the compiler bump (taglib-zwfy). Instead, emit declarations
 * with the project's `tsc` into a temp directory and walk the emitted `.d.ts`
 * module graph. Those declarations are the shipped surface, and they are
 * identical under TS 6 and TS 7.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";

const REPO = process.cwd();
const TSC = join(REPO, "node_modules", "typescript", "lib", "tsc.js");

/**
 * Declaration kinds, matching what the old TypeChecker walk reported.
 * `type` is a type alias (category Types, like interfaces), not the
 * `export type {…}` modifier.
 */
type ExportKind =
  | "function"
  | "class"
  | "interface"
  | "type"
  | "const"
  | "enum"
  | "namespace"
  | "unknown";

// Top-level declarations only: namespace members are indented.
const DECLARATION =
  /^(export\s+)?(declare\s+)?(?:abstract\s+)?(function|class|interface|type|const|enum|namespace)\s+([A-Za-z_$][\w$]*)\b/;
const IMPORT_NAMED = /^import\s+(?:type\s+)?\{([^}]*)\}\s+from\s+"([^"]+)"/;
const STAR_AS = /^export\s+\*\s+as\s+([A-Za-z_$][\w$]*)\s+from\s+"([^"]+)"/;
const STAR = /^export\s+\*\s+from\s+"([^"]+)"/;
const EXPORT_LIST = /^export(?:\s+type)?\s+\{([^}]*)\}(?:\s+from\s+"([^"]+)")?/;

interface ModuleInfo {
  /** Top-level declarations, exported or not (local export aliases need them). */
  readonly declarations: Map<string, ExportKind>;
  /** Declarations carrying an `export` modifier. */
  readonly direct: Map<string, ExportKind>;
  /** `export { local as exported }` items; `from` is set for re-exports. */
  readonly localExports: readonly {
    readonly exported: string;
    readonly local: string;
    readonly from?: string;
  }[];
  /** Named imports, so a local re-export of an imported name still resolves. */
  readonly imported: Map<
    string,
    { readonly name: string; readonly from: string }
  >;
  /** Specifiers of `export * from "…"` statements. */
  readonly stars: readonly string[];
}

/** Split an import/export list item (`type A as B`) into original and alias. */
function parseItem(item: string): [original: string, alias: string] {
  const cleaned = item.trim().replace(/^type\s+/, "");
  if (cleaned === "") return ["", ""];
  const [original, alias] = cleaned.split(/\s+as\s+/);
  return [original.trim(), (alias ?? original).trim()];
}

function parseModule(file: string): ModuleInfo {
  const declarations = new Map<string, ExportKind>();
  const direct = new Map<string, ExportKind>();
  const localExports: ModuleInfo["localExports"][number][] = [];
  const imported = new Map<
    string,
    { readonly name: string; readonly from: string }
  >();
  const stars: string[] = [];
  for (const raw of readFileSync(file, "utf8").split(/\r?\n/)) {
    const line = raw.trimEnd();
    const declaration = line.match(DECLARATION);
    if (declaration !== null) {
      const kind = declaration[3] as ExportKind;
      declarations.set(declaration[4], kind);
      if (declaration[1] !== undefined) direct.set(declaration[4], kind);
      continue;
    }
    const importMatch = line.match(IMPORT_NAMED);
    if (importMatch !== null) {
      for (const item of importMatch[1].split(",")) {
        const [name, local] = parseItem(item);
        if (name !== "") imported.set(local, { name, from: importMatch[2] });
      }
      continue;
    }
    const starAs = line.match(STAR_AS);
    if (starAs !== null) {
      direct.set(starAs[1], "namespace");
      continue;
    }
    const star = line.match(STAR);
    if (star !== null) {
      stars.push(star[1]);
      continue;
    }
    const list = line.match(EXPORT_LIST);
    if (list === null) continue;
    for (const item of list[1].split(",")) {
      const [local, exported] = parseItem(item);
      if (local === "") continue;
      localExports.push({
        exported,
        local,
        ...(list[2] !== undefined ? { from: list[2] } : {}),
      });
    }
  }
  return { declarations, direct, localExports, imported, stars };
}

/** Resolve a relative d.ts specifier (`.ts`, `.js`, extensionless, index). */
function resolveSpecifier(
  fromDir: string,
  specifier: string,
): string | undefined {
  if (!specifier.startsWith(".")) return undefined;
  const base = resolve(fromDir, specifier);
  const candidates = base.endsWith(".d.ts")
    ? [base]
    : [
        base.replace(/\.(?:[cm]?[jt]s)$/, ".d.ts"),
        `${base}.d.ts`,
        join(base, "index.d.ts"),
      ];
  return candidates.find((candidate) => existsSync(candidate));
}

/**
 * Resolve a relative export edge. Bare specifiers are external (kind unknown);
 * a missing relative target means the declaration graph is incomplete, and
 * continuing would silently under-report public exports.
 */
function resolveModule(
  fromDir: string,
  specifier: string,
  importer: string,
): string | undefined {
  if (!specifier.startsWith(".")) return undefined;
  const target = resolveSpecifier(fromDir, specifier);
  if (target === undefined) {
    throw new Error(
      `Unresolved relative declaration "${specifier}" imported by ${importer}`,
    );
  }
  return target;
}

const cache = new Map<string, Map<string, ExportKind>>();

/** Exports of one d.ts module, with re-exports followed and stars merged. */
function moduleExports(
  file: string,
  visiting: ReadonlySet<string> = new Set(),
): Map<string, ExportKind> {
  const cached = cache.get(file);
  if (cached !== undefined) return cached;
  // Export-star cycles are legal; stop rather than recurse forever. The
  // current graph has none — `docs-coverage --list-exports` is diffed against
  // the TypeChecker baseline as part of the port.
  if (visiting.has(file)) return new Map();
  const next = new Set(visiting).add(file);
  const info = parseModule(file);
  const exports = new Map(info.direct);
  for (const { exported, local, from } of info.localExports) {
    if (exports.has(exported)) continue;
    exports.set(exported, resolveExport(file, info, local, from, next));
  }
  for (const specifier of info.stars) {
    const target = resolveModule(dirname(file), specifier, file);
    if (target === undefined) continue;
    for (const [name, kind] of moduleExports(target, next)) {
      if (!exports.has(name)) exports.set(name, kind);
    }
  }
  cache.set(file, exports);
  return exports;
}

function resolveExport(
  file: string,
  info: ModuleInfo,
  local: string,
  from: string | undefined,
  visiting: ReadonlySet<string>,
): ExportKind {
  const dir = dirname(file);
  if (from !== undefined) {
    const target = resolveModule(dir, from, file);
    return target === undefined
      ? "unknown"
      : (moduleExports(target, visiting).get(local) ?? "unknown");
  }
  const imported = info.imported.get(local);
  if (imported !== undefined) {
    const target = resolveModule(dir, imported.from, file);
    return target === undefined
      ? "unknown"
      : (moduleExports(target, visiting).get(imported.name) ?? "unknown");
  }
  return info.declarations.get(local) ?? "unknown";
}

/**
 * Emit declarations to a temp directory with the project tsconfig.
 *
 * Runs the installed compiler through Node rather than the `pnpm` shim: on
 * Windows the shim is a `.cmd`, which Node refuses to spawn without a shell.
 * `tsc` still writes declarations when the tree has unrelated semantic errors
 * (e.g. a fresh checkout without the gitignored dist glue), so a non-zero exit
 * is not fatal by itself — the diagnostics only surface if an entry file is
 * actually missing.
 */
function emitDeclarations(): {
  readonly outDir: string;
  readonly diagnostics: string;
} {
  const outDir = mkdtempSync(join(tmpdir(), "taglib-docs-exports-"));
  const result = spawnSync(
    process.execPath,
    [
      TSC,
      "-p",
      "tsconfig.json",
      "--outDir",
      outDir,
      "--declarationMap",
      "false",
      "--sourceMap",
      "false",
    ],
    { cwd: REPO, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
  );
  const diagnostics =
    result.error === undefined && result.status === 0
      ? ""
      : `${result.error?.message ?? ""}exit ${result.status ?? "none"}` +
        `${result.signal === null ? "" : ` (${result.signal})`}` +
        `\n${result.stdout ?? ""}${result.stderr ?? ""}`;
  return { outDir, diagnostics };
}

/**
 * Map every public export name to its declaration kind, unioned across the
 * package entry points (first entry wins, matching the old TypeChecker walk).
 */
export function collectPublicExports(
  entries: readonly string[],
): Map<string, ExportKind> {
  const { outDir, diagnostics } = emitDeclarations();
  try {
    const all = new Map<string, ExportKind>();
    const srcDir = resolve(REPO, "src");
    for (const entry of entries) {
      const relativeEntry = relative(srcDir, resolve(REPO, entry));
      const declaration = join(outDir, relativeEntry.replace(/\.ts$/, ".d.ts"));
      if (!existsSync(declaration)) {
        throw new Error(
          `Missing emitted declaration for ${entry}` +
            (diagnostics === "" ? "" : `:\n${diagnostics}`),
        );
      }
      for (const [name, kind] of moduleExports(declaration)) {
        if (!all.has(name)) all.set(name, kind);
      }
    }
    return all;
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
}
