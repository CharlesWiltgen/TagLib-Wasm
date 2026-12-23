/**
 * Synchronous node:fs acquisition that works in every module context
 * (ESM and CJS), including Electron main processes. See taglib-0b5 / GH #24.
 */

/** Node's JS realpathSync plus the native (realpath(3)) implementation. */
type NodeRealpathSync = ((path: string) => string) & {
  native?: (path: string) => string;
};

/** Structural subset of node:fs used by taglib-wasm's sync call sites. */
export type NodeFsLike = {
  statSync: (path: string, options?: unknown) => unknown;
  readFileSync: (path: string) => Uint8Array;
  realpathSync?: NodeRealpathSync;
  /** Present on every real node:fs; optional so shape checks stay minimal. */
  writeFileSync?: (path: string, data: Uint8Array) => void;
  renameSync?: (oldPath: string, newPath: string) => void;
  linkSync?: (existingPath: string, newPath: string) => void;
  unlinkSync?: (path: string) => void;
};

/**
 * Resolve a path with the filesystem's own traversal, never Node's lexical JS
 * implementation (which collapses `..` before walking symlinks on some
 * versions and on Bun).
 */
export function nodeRealpathSync(
  fs: NodeFsLike,
  path: string,
): string | undefined {
  const realpath = fs.realpathSync;
  if (typeof realpath !== "function") return undefined;
  return typeof realpath.native === "function"
    ? realpath.native(path)
    : realpath(path);
}

type NodeFsOpening = {
  openSync(path: string, flags: string): number;
  fstatSync(fd: number): { isDirectory(): boolean };
  closeSync(fd: number): void;
};

/** Open a file. Windows opens a folder like one, so that is refused here as elsewhere. */
export function openNodeFd(
  fs: NodeFsOpening,
  path: string,
  flags: string,
): number {
  const fd = fs.openSync(path, flags);
  try {
    if (fs.fstatSync(fd).isDirectory()) {
      throw Object.assign(new Error(`EISDIR: is a directory, open '${path}'`), {
        code: "EISDIR",
      });
    }
    return fd;
  } catch (error) {
    try {
      fs.closeSync(fd);
    } catch {
      // The first error is the one to tell.
    }
    throw error;
  }
}

type ProcessLike = {
  getBuiltinModule?: (id: string) => unknown;
};

function hasFsShape(fs: unknown): fs is NodeFsLike {
  const candidate = fs as NodeFsLike | null | undefined;
  return (
    typeof candidate?.statSync === "function" &&
    typeof candidate?.readFileSync === "function"
  );
}

/**
 * Acquire node:fs synchronously without tripping bundlers.
 *
 * `process.getBuiltinModule("node:fs")` is the primary strategy: it is
 * synchronous, works in both ESM and CJS, and exists on every supported
 * runtime (added in Node 22.3.0, backported to 20.16.0; the package's
 * `engines` floor of node >= 24.23.0 gates installs, while Electron's
 * embedded Node has shipped it since Electron 32). The legacy fallback
 * reads `globalThis.require` directly — equivalent to evaluating
 * `require(...)` in the global scope, which never resolves in standard
 * module files — kept only for contexts that expose `require` globally
 * (Electron renderers with nodeIntegration, node -e, the REPL) on runtimes
 * predating getBuiltinModule. Results are shape-checked so a polyfilled
 * `process` serving junk modules escalates to the next strategy instead of
 * leaking a non-fs object to callers.
 */
export function getNodeFsSync(): NodeFsLike | null {
  const proc = (globalThis as Record<string, unknown>).process as
    | ProcessLike
    | undefined;
  try {
    const fs = proc?.getBuiltinModule?.("node:fs");
    if (hasFsShape(fs)) return fs;
  } catch {
    // getBuiltinModule missing or hostile — fall through to legacy strategy
  }
  try {
    const g = globalThis as { require?: (id: string) => unknown };
    const fs =
      typeof g.require === "function" ? g.require("node:fs") : undefined;
    if (hasFsShape(fs)) return fs;
  } catch {
    // no global require either — caller handles null
  }
  return null;
}
