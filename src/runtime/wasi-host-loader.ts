/**
 * @fileoverview WASI host loader for in-process filesystem access
 *
 * Loads the taglib-wasi.wasm binary with real WASI filesystem
 * implementations, enabling efficient seek-based file I/O.
 */

import { guestFunctions } from "./guest-functions.ts";
import { withPropertySpellings } from "./property-spellings.ts";
import {
  createWasiImports,
  type WasiHostConfig,
  type WasiImportDisposable,
} from "./wasi-host.ts";
import type { FileSystemProvider } from "./wasi-fs-provider.ts";
import type { WasiModule } from "./wasi-adapter/types.ts";
import { startupError } from "../errors/unexpected-error.ts";
import { fileUrlToPath, hostPathForPreopens } from "../utils/path.ts";
import { isDeno } from "./detector.ts";
import { disposable, dispose } from "../utils/dispose.ts";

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
  // Deno's TypeScript needs the type, 7.1 does not.
  // oxlint-disable-next-line typescript/no-unnecessary-type-assertion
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
  return withPropertySpellings(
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

function createWasiModuleFromInstance(
  instance: WebAssembly.Instance,
  memory: WebAssembly.Memory,
  wasiImports: WasiImportDisposable,
  preopens: Record<string, string>,
): WasiModule & Disposable {
  return disposable({
    ...guestFunctions(memory, (name) => instance.exports[name]),
    resetOpenedFileTrace: () => wasiImports.resetOpenedFileTrace(),
    takeOpenedFileIdentities: () => wasiImports.takeOpenedFileIdentities(),
    takeSystemError: () => wasiImports.takeSystemError(),
    hostPathFor: (wasiPath) => hostPathForPreopens(wasiPath, preopens),
    [dispose]: () => wasiImports[dispose](),
  });
}
