/**
 * @fileoverview WASI module interface and error types
 */

import { TagLibError } from "../../errors/base.ts";

/**
 * Unsupported or invalid operation against the WASI adapter.
 *
 * Covers the Embind-only calls (`addFunction`, `removeFunction`, `cwrap`,
 * `ccall`), direct construction of a `FileHandle`, and use of a destroyed
 * handle. The public error code stays `WASM_MEMORY` for backward
 * compatibility; these internal paths never mean a memory failure.
 */
export class WasiExecutionError extends TagLibError {
  constructor(message: string, cause?: unknown) {
    super("WASM_MEMORY", message, cause ? { cause } : undefined);
    this.name = "WasiExecutionError";
    if (cause) this.cause = cause;
  }
}

/**
 * WASI module interface matching our C API exports
 */
export interface WasiModule {
  // Core metadata functions
  tl_version(): string;
  tl_api_version(): number;
  /**
   * The write protocol the binary implements (1 = the write-intent delta).
   * The loader refuses a binary without this export: a save would otherwise
   * send `_delta` to a build that skips it and silently write nothing.
   */
  tl_write_protocol(): number;

  // Memory management
  malloc(size: number): number;
  free(ptr: number): void;

  // MessagePack API
  tl_read_tags(
    pathPtr: number,
    bufPtr: number,
    len: number,
    outSizePtr: number,
  ): number;
  tl_read_id3v2_frames(
    pathPtr: number,
    bufPtr: number,
    len: number,
    idPtr: number,
    outSizePtr: number,
  ): number;
  tl_write_tags(
    pathPtr: number,
    bufPtr: number,
    len: number,
    tagsPtr: number,
    tagsSize: number,
    outBufPtr: number,
    outSizePtr: number,
  ): number;

  /**
   * The boundary's content detector (`src/capi/taglib_boundary.c`), the one the
   * buffer open runs before it picks a file class: a `tl_format` value, or
   * `TL_FORMAT_AUTO` (0) when the bytes are not a container it knows.
   */
  tl_detect_format(bufPtr: number, len: number): number;

  /**
   * Intrinsic pair-validation capability of the native owner: 0 separate,
   * 1 MP4, 2 folding ID3v2. Answered by the boundary's own detector.
   */
  tl_pair_validation_kind(pathPtr: number, bufPtr: number, len: number): number;

  /**
   * The host path behind a WASI path, resolved through the preopens this host
   * was created with, or undefined when no preopen covers it. Host-side code
   * cannot otherwise read a file the guest reads (`utils/path.ts` carries the
   * rule); the path content gate is the only caller.
   */
  hostPathFor(wasiPath: string): string | undefined;

  // Error handling (returns pointer to error string)
  tl_get_last_error(): number;
  tl_get_last_error_code(): number;
  tl_clear_error(): void;

  // Memory access
  memory: WebAssembly.Memory;
}
