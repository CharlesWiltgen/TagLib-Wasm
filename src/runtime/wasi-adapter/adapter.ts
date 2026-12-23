/**
 * @fileoverview WASI to TagLibModule adapter
 *
 * Adapts a WASI module interface to the TagLibModule interface,
 * providing Emscripten-compatible memory access and string operations.
 */

import type {
  AudioPathOpenResult,
  FileHandle,
  TagLibModule,
} from "../../wasm.ts";
import type { WasiModule } from "./types.ts";
import { taglibError } from "../../errors/base.ts";
import { outOfMemory } from "../wasi-memory.ts";
import { UTF8_DECODER } from "../../utils/utf8.ts";
import type { FileIdentity } from "../../utils/file-identity.ts";
import { WasiFileHandle } from "./file-handle.ts";
import { openAudioPath } from "./path-open.ts";

export class WasiToTagLibAdapter implements TagLibModule {
  private readonly wasi: WasiModule;
  private readonly heap: Uint8Array;

  constructor(wasiModule: WasiModule) {
    this.wasi = wasiModule;
    this.heap = new Uint8Array(wasiModule.memory.buffer);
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

  _realloc(ptr: number, newSize: number): number {
    const newPtr = this.wasi.malloc(newSize);
    if (!newPtr) {
      throw outOfMemory(newSize);
    }
    if (ptr) {
      const oldData = this.heap.slice(ptr, ptr + newSize);
      this.heap.set(oldData, newPtr);
      this.wasi.free(ptr);
    }
    return newPtr;
  }

  UTF8ToString(ptr: number): string {
    if (!ptr) return "";
    let end = ptr;
    while (this.heap[end] !== 0) end++;
    return UTF8_DECODER.decode(this.heap.slice(ptr, end));
  }

  stringToUTF8(str: string, ptr: number, maxBytes: number): number {
    const bytes = new TextEncoder().encode(str);
    const len = Math.min(bytes.length, maxBytes - 1);
    this.heap.set(bytes.slice(0, len), ptr);
    this.heap[ptr + len] = 0;
    return len;
  }

  lengthBytesUTF8(str: string): number {
    return new TextEncoder().encode(str).length;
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

  addFunction(_func: any): number {
    throw taglibError("INTERNAL", "addFunction not supported in WASI mode", {});
  }

  removeFunction(_ptr: number): void {
    throw taglibError(
      "INTERNAL",
      "removeFunction not supported in WASI mode",
      {},
    );
  }

  cwrap(_name: string, _returnType: string | null, _argTypes: string[]): any {
    throw taglibError(
      "INTERNAL",
      "cwrap not supported in WASI mode - use direct exports",
      {},
    );
  }

  ccall(
    _name: string,
    _returnType: string | null,
    _argTypes: string[],
    _args: any[],
  ): any {
    throw taglibError(
      "INTERNAL",
      "ccall not supported in WASI mode - use direct exports",
      {},
    );
  }
}
