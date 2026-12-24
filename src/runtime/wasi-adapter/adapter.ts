/**
 * @fileoverview The TagLibModule of both backends, over the functions of the C++ code
 * and the memory of the module.
 */

import type {
  AudioPathOpenResult,
  FileHandle,
  TagLibModule,
} from "../../wasm.ts";
import type { WasiModule } from "./types.ts";
import { taglibError } from "../../errors/base.ts";
import type { FileIdentity } from "../../utils/file-identity.ts";
import { WasiFileHandle } from "./file-handle.ts";
import { openAudioPath } from "./path-open.ts";

export class WasiToTagLibAdapter implements TagLibModule {
  private readonly wasi: WasiModule;

  constructor(wasiModule: WasiModule) {
    this.wasi = wasiModule;
  }

  FileHandle = class {
    constructor() {
      throw taglibError(
        "INTERNAL",
        "Use createFileHandle() instead of new FileHandle()",
        {},
      );
    }
  } as unknown as new () => FileHandle;

  get ready(): Promise<this> {
    return Promise.resolve(this);
  }

  get HEAP8(): Int8Array {
    return new Int8Array(this.wasi.memory.buffer);
  }

  get HEAP16(): Int16Array {
    return new Int16Array(this.wasi.memory.buffer);
  }

  get HEAPU8(): Uint8Array {
    return new Uint8Array(this.wasi.memory.buffer);
  }

  get HEAP32(): Int32Array {
    return new Int32Array(this.wasi.memory.buffer);
  }

  get HEAPU16(): Uint16Array {
    return new Uint16Array(this.wasi.memory.buffer);
  }

  get HEAPU32(): Uint32Array {
    return new Uint32Array(this.wasi.memory.buffer);
  }

  get HEAPF32(): Float32Array {
    return new Float32Array(this.wasi.memory.buffer);
  }

  get HEAPF64(): Float64Array {
    return new Float64Array(this.wasi.memory.buffer);
  }

  _malloc(size: number): number {
    return this.wasi.malloc(size);
  }

  _free(ptr: number): void {
    this.wasi.free(ptr);
  }

  createFileHandle(): FileHandle {
    return new WasiFileHandle(this.wasi);
  }

  /**
   * The WASI host module this adapter wraps: path opens need its WASI→host
   * path resolution and the descriptor-identity trace at the host boundary.
   */
  get hostModule(): WasiModule {
    return this.wasi;
  }

  /**
   * The WASI path open: host reachability, empty-file diagnostics, native
   * selection, and descriptor-identity verification (see `path-open.ts`).
   */
  loadAudioPath(
    wasiPath: string,
    displayPath: string,
    expectedIdentity?: FileIdentity,
  ): Promise<AudioPathOpenResult> {
    return openAudioPath(this, wasiPath, displayPath, expectedIdentity);
  }

  fileExtensions(): string {
    return this.wasi.tl_file_extensions();
  }

  version(): string {
    return this.wasi.tl_version();
  }
}
