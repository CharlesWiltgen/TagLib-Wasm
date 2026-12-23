/**
 * @fileoverview WASI host loader for in-process filesystem access
 *
 * Loads the taglib-wasi.wasm binary with real WASI filesystem
 * implementations, enabling efficient seek-based file I/O.
 */

import { withWasiPropertySpellings } from "./property-spellings.ts";
import {
  createWasiImports,
  type WasiHostConfig,
  type WasiImportDisposable,
} from "./wasi-host.ts";
import type { FileSystemProvider } from "./wasi-fs-provider.ts";
import type { WasiModule } from "./wasi-adapter/types.ts";
import { taglibError } from "../errors/base.ts";
import { startupError, unexpectedError } from "../errors/unexpected-error.ts";
import { fileUrlToPath, hostPathForPreopens } from "../utils/path.ts";
import { isDeno } from "./detector.ts";

export interface WasiHostLoaderConfig {
  wasmPath?: string;
  preopens?: Record<string, string>;
  fs?: FileSystemProvider;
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

/** Load the WASI backend. A failure of any part is an INITIALIZATION error with its cause. */
export async function loadWasiHost(
  config: WasiHostLoaderConfig,
): Promise<WasiModule & Disposable> {
  try {
    return await startWasiHost(config);
  } catch (error) {
    throw startupError(error);
  }
}

async function startWasiHost(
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
  return withWasiPropertySpellings(
    createWasiModuleFromInstance(instance, memory, wasiImports, preopens),
  );
}

async function loadWasmBinary(
  path: string,
  fs: FileSystemProvider,
): Promise<Uint8Array> {
  if (path.startsWith("http://") || path.startsWith("https://")) {
    const response = await fetch(path);
    if (!response.ok) {
      throw startupError(
        `${path} gave status ${response.status} ${response.statusText}`,
      );
    }
    return new Uint8Array(await response.arrayBuffer());
  }
  return fs.readFile(path);
}

/** Read a NUL-terminated string from guest memory at `ptr`. */
function readCString(memory: WebAssembly.Memory, ptr: number): string {
  if (!ptr) return "";
  const u8 = new Uint8Array(memory.buffer);
  let end = ptr;
  while (end < u8.length && u8[end] !== 0) end++;
  return new TextDecoder().decode(u8.slice(ptr, end));
}

/** The functions of the module that the adapter calls by their own name. */
const GUEST_FUNCTIONS = [
  "tl_api_version",
  "tl_get_last_error",
  "tl_get_last_error_code",
  "tl_clear_error",
  "tl_set_property_spellings",
  "tl_live_open_buffer",
  "tl_live_open_buffer_like",
  "tl_live_open_window",
  "tl_live_open_window_like",
  "tl_live_open_path",
  "tl_live_content_size",
  "tl_live_copy_content",
  "tl_live_content_ranges",
  "tl_live_settle_source",
  "tl_live_is_valid",
  "tl_live_invalidate",
  "tl_live_is_mp4",
  "tl_live_dispose",
  "tl_live_handle_count",
  "tl_live_get_state",
  "tl_live_apply_write",
  "tl_live_set_properties",
  "tl_live_set_pictures",
  "tl_live_get_id3v2_frames",
  "tl_live_holds",
  "tl_live_strip_id3",
  "tl_live_save",
  "tl_live_buffer_size",
  "tl_live_buffer_ptr",
] as const satisfies readonly (keyof WasiModule)[];

type GuestFunctions = Pick<WasiModule, (typeof GUEST_FUNCTIONS)[number]>;

/**
 * The function `name` of the module. What it throws is a trap, or an exception that the C++
 * code did not catch: this is the one place that makes our error of it.
 */
function guestFunction(
  exports: WebAssembly.Exports,
  name: string,
): (...args: number[]) => number {
  const call = exports[name];
  if (typeof call !== "function") {
    throw taglibError(
      "INITIALIZATION",
      `The Wasm file has no function ${name}, so it is of another version of TagLib-Wasm`,
      {},
      { operation: "initialize" },
    );
  }
  return (...args) => {
    try {
      return (call as (...args: number[]) => number)(...args);
    } catch (error) {
      throw unexpectedError(error, name);
    }
  };
}

function createWasiModuleFromInstance(
  instance: WebAssembly.Instance,
  memory: WebAssembly.Memory,
  wasiImports: WasiImportDisposable,
  preopens: Record<string, string>,
): WasiModule & Disposable {
  const exports = instance.exports;
  const version = guestFunction(exports, "tl_version");
  const extensions = guestFunction(exports, "tl_file_extensions");
  return {
    ...(Object.fromEntries(
      GUEST_FUNCTIONS.map((name) => [name, guestFunction(exports, name)]),
    ) as unknown as GuestFunctions),
    tl_version: () => readCString(memory, version()),
    tl_file_extensions: () => readCString(memory, extensions()),
    malloc: guestFunction(exports, "tl_malloc"),
    free: guestFunction(exports, "tl_free"),
    resetOpenedFileTrace: () => wasiImports.resetOpenedFileTrace(),
    takeOpenedFileIdentities: () => wasiImports.takeOpenedFileIdentities(),
    takeSystemError: () => wasiImports.takeSystemError(),
    hostPathFor: (wasiPath) => hostPathForPreopens(wasiPath, preopens),
    memory,
    [Symbol.dispose]: () => wasiImports[Symbol.dispose](),
  };
}
