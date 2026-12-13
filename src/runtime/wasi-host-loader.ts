/**
 * @fileoverview WASI host loader for in-process filesystem access
 *
 * Loads the taglib-wasi.wasm binary with real WASI filesystem
 * implementations, enabling efficient seek-based file I/O.
 */

import {
  createWasiImports,
  type WasiHostConfig,
  type WasiImportDisposable,
} from "./wasi-host.ts";
import type { FileSystemProvider } from "./wasi-fs-provider.ts";
import type { WasiModule } from "./wasi-adapter/types.ts";
import { TagLibError } from "../errors/base.ts";
import { fileUrlToPath, hostPathForPreopens } from "../utils/path.ts";
import { isDeno } from "./detector.ts";

export interface WasiHostLoaderConfig {
  wasmPath?: string;
  preopens?: Record<string, string>;
  fs?: FileSystemProvider;
}

export class WasiHostLoadError extends TagLibError {
  constructor(message: string, cause?: unknown) {
    super("WASI_HOST", message, cause ? { cause } : undefined);
    this.name = "WasiHostLoadError";
    if (cause) this.cause = cause;
  }
}

async function resolveFs(
  provided?: FileSystemProvider,
): Promise<FileSystemProvider> {
  if (provided) return provided;
  if (isDeno()) {
    const { createDenoFsProvider } = await import("./wasi-fs-deno.ts");
    return createDenoFsProvider();
  }
  const { createNodeFsProvider } = await import("./wasi-fs-node.ts");
  return createNodeFsProvider();
}

function defaultWasiPath(): string {
  const url = new URL("../../build/taglib-wasi.wasm", import.meta.url);
  return url.protocol === "file:" ? fileUrlToPath(url) : url.href;
}

function createHostConfig(
  preopens: Record<string, string>,
  fs: FileSystemProvider,
): WasiHostConfig {
  return {
    preopens,
    fs,
    stderr: (data) => {
      const text = new TextDecoder().decode(data);
      if (text.trim()) console.error(`[wasi-host] ${text}`);
    },
  };
}

function createImportObject(
  wasiImports: WasiImportDisposable,
): WebAssembly.Imports {
  // The "./"-prefixed aliases tolerate Deno's wasm import-specifier unfurling
  // (`deno publish` >= 2.8.2 rewrites the wasm's import module names to relative
  // specifiers, e.g. "wasi_snapshot_preview1" -> "./wasi_snapshot_preview1").
  // Harmless off-JSR; required for the JSR-published wasm. See jsr-io/jsr#1466.
  return {
    wasi_snapshot_preview1: wasiImports,
    "./wasi_snapshot_preview1": wasiImports,
    env: {},
    "./env": {},
  };
}

/**
 * The delta write protocol this library requires from taglib-wasi.wasm.
 * Protocol 4 is the Model A read/write model: `properties()` is the primary
 * tag's own map, the scalar surface is a per-tag projection (including its
 * multiplicity provenance), and writes expand over each format's physical
 * owners. Protocol 3 has the typed pair wire but the old primary-map scalar
 * reads, so a save on it can silently drop or misdirect writes; it must be
 * refused at load (plan §B1).
 */
export const REQUIRED_WRITE_PROTOCOL = 4;

/**
 * Refuse a WASI binary that predates the delta write protocol.
 *
 * A `wasmUrl` may point at any taglib-wasi.wasm, including one built before
 * write-intent. On such a build every save would send the `_delta` control key,
 * which the old C++ decoder skips as an unknown directive — a save reporting
 * success while writing nothing. The capability is the exported function
 * itself: `tl_types.ts` cannot see the binary, only the instantiated exports
 * can, so the check runs at load.
 */
export function assertWriteProtocol(exports: WebAssembly.Exports): void {
  const probe = exports.tl_write_protocol;
  if (typeof probe !== "function") {
    throw new WasiHostLoadError(
      "The WASI binary predates the delta write protocol (no " +
        "tl_write_protocol export). Rebuild taglib-wasi.wasm or pass a " +
        "current wasmUrl",
    );
  }
  const version = (probe as () => number)();
  if (!(version >= REQUIRED_WRITE_PROTOCOL)) {
    throw new WasiHostLoadError(
      `The WASI binary implements write protocol ${version}; this library ` +
        `requires ${REQUIRED_WRITE_PROTOCOL} or newer`,
    );
  }
}

/** Instantiate, point the proxy at real memory, and run _initialize. */
async function instantiateWasi(
  wasmModule: WebAssembly.Module,
  importObject: WebAssembly.Imports,
  memoryProxy: { buffer: ArrayBuffer },
): Promise<{ instance: WebAssembly.Instance; memory: WebAssembly.Memory }> {
  const instance = await WebAssembly.instantiate(wasmModule, importObject);
  const memory = instance.exports.memory as WebAssembly.Memory;
  Object.defineProperty(memoryProxy, "buffer", {
    get: () => memory.buffer,
  });
  if (instance.exports._initialize) {
    (instance.exports._initialize as () => void)();
  }
  return { instance, memory };
}

export async function loadWasiHost(
  config: WasiHostLoaderConfig,
): Promise<WasiModule & Disposable> {
  const wasmPath = config.wasmPath ?? defaultWasiPath();
  const preopens = config.preopens ?? {};
  const fs = await resolveFs(config.fs);

  const wasmBytes = await loadWasmBinary(wasmPath, fs);
  const wasmModule = await WebAssembly.compile(wasmBytes as BufferSource);

  // We need a Memory object before creating imports, but Wasm defines its own.
  // Create a placeholder that will be updated after instantiation.
  const memoryProxy = { buffer: new ArrayBuffer(0) };
  const hostConfig = createHostConfig(preopens, fs);
  const wasiImports = createWasiImports(memoryProxy, hostConfig);
  const importObject = createImportObject(wasiImports);

  const { instance, memory } = await instantiateWasi(
    wasmModule,
    importObject,
    memoryProxy,
  );
  assertWriteProtocol(instance.exports);
  return createWasiModuleFromInstance(instance, memory, wasiImports, preopens);
}

async function loadWasmBinary(
  path: string,
  fs: FileSystemProvider,
): Promise<Uint8Array> {
  if (path.startsWith("http://") || path.startsWith("https://")) {
    const response = await fetch(path);
    if (!response.ok) {
      throw new WasiHostLoadError(
        `Failed to fetch Wasm binary: ${response.statusText}`,
      );
    }
    return new Uint8Array(await response.arrayBuffer());
  }
  try {
    return await fs.readFile(path);
  } catch (cause) {
    throw new WasiHostLoadError(`Failed to read Wasm binary: ${path}`, cause);
  }
}

/** Read a NUL-terminated string from guest memory at `ptr`. */
function readCString(memory: WebAssembly.Memory, ptr: number): string {
  if (!ptr) return "";
  const u8 = new Uint8Array(memory.buffer);
  let end = ptr;
  while (end < u8.length && u8[end] !== 0) end++;
  return new TextDecoder().decode(u8.slice(ptr, end));
}

type MetadataOps = Pick<
  WasiModule,
  | "tl_version"
  | "tl_api_version"
  | "tl_write_protocol"
  | "malloc"
  | "free"
  | "tl_get_last_error"
  | "tl_get_last_error_code"
  | "tl_clear_error"
>;

function createMetadataOps(
  exports: WebAssembly.Exports,
  readCStringAt: (ptr: number) => string,
): MetadataOps {
  return {
    tl_version: () => readCStringAt((exports.tl_version as () => number)()),
    tl_api_version: () =>
      exports.tl_api_version ? (exports.tl_api_version as () => number)() : 100,
    tl_write_protocol: () => (exports.tl_write_protocol as () => number)(),
    malloc: (size: number) =>
      (exports.tl_malloc as (size: number) => number)(size),
    free: (ptr: number) => (exports.tl_free as (ptr: number) => void)(ptr),
    tl_get_last_error: () => (exports.tl_get_last_error as () => number)(),
    tl_get_last_error_code: () =>
      (exports.tl_get_last_error_code as () => number)(),
    tl_clear_error: () => (exports.tl_clear_error as () => void)(),
  };
}

type IoOps = Pick<
  WasiModule,
  "tl_read_tags" | "tl_read_id3v2_frames" | "tl_write_tags" | "tl_detect_format"
>;

function createIoOps(exports: WebAssembly.Exports): IoOps {
  return {
    tl_read_tags: (pathPtr, bufPtr, len, outSizePtr) =>
      (
        exports.tl_read_tags as (
          p: number,
          b: number,
          l: number,
          o: number,
        ) => number
      )(pathPtr, bufPtr, len, outSizePtr),
    tl_read_id3v2_frames: (pathPtr, bufPtr, len, idPtr, outSizePtr) =>
      (
        exports.tl_read_id3v2_frames as (
          p: number,
          b: number,
          l: number,
          i: number,
          o: number,
        ) => number
      )(pathPtr, bufPtr, len, idPtr, outSizePtr),
    tl_write_tags: (pathPtr, bufPtr, len, tagsPtr, tagsSz, outPtr, outSzPtr) =>
      (
        exports.tl_write_tags as (
          p: number,
          b: number,
          l: number,
          t: number,
          ts: number,
          o: number,
          os: number,
        ) => number
      )(pathPtr, bufPtr, len, tagsPtr, tagsSz, outPtr, outSzPtr),
    tl_detect_format: (bufPtr, len) =>
      (exports.tl_detect_format as (b: number, l: number) => number)(
        bufPtr,
        len,
      ),
  };
}

function createWasiModuleFromInstance(
  instance: WebAssembly.Instance,
  memory: WebAssembly.Memory,
  wasiImports: WasiImportDisposable,
  preopens: Record<string, string>,
): WasiModule & Disposable {
  const exports = instance.exports;
  return {
    ...createMetadataOps(exports, (ptr) => readCString(memory, ptr)),
    ...createIoOps(exports),
    hostPathFor: (wasiPath) => hostPathForPreopens(wasiPath, preopens),
    memory,
    [Symbol.dispose]: () => wasiImports[Symbol.dispose](),
  };
}
