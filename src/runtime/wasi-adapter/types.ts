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

  // Live handle (one parsed TagLib file per open handle). Reads project the
  // live object; writes apply immediately; save calls File::save().
  tl_live_open_buffer(bufPtr: number, len: number): number;
  tl_live_open_path(pathPtr: number): number;
  /**
   * Apply the differences from `from` (baseline) to `to` (edited) directly to
   * `target`. Returns 1 when a change was applied, 0 when none, negative on
   * failure (code via tl_get_last_error_code).
   */
  tl_live_transfer(from: number, to: number, target: number): number;
  tl_live_detach(handle: number): number;
  tl_live_is_valid(handle: number): number;
  tl_live_is_mp4(handle: number): number;
  tl_live_dispose(handle: number): void;
  tl_live_handle_count(): number;
  tl_live_get_scalar(handle: number, fieldPtr: number): number;
  tl_live_set_scalar(
    handle: number,
    fieldPtr: number,
    valuePtr: number,
    valueLen: number,
  ): number;
  tl_live_set_property(
    handle: number,
    keyPtr: number,
    valuePtr: number,
    valueLen: number,
  ): number;
  tl_live_get_state(handle: number, outSizePtr: number): number;
  tl_live_apply_write(handle: number, dataPtr: number, len: number): number;
  tl_live_set_properties(handle: number, dataPtr: number, len: number): number;
  tl_live_set_lyrics(handle: number, dataPtr: number, len: number): number;
  tl_live_get_id3v2_frames(
    handle: number,
    idPtr: number,
    outSizePtr: number,
  ): number;
  tl_live_strip_id3(handle: number, stripV1: number, stripV2: number): number;
  tl_live_save(
    handle: number,
    version: number,
    id3v1Mode: number,
    explicitVersion: number,
    explicitId3v1: number,
  ): number;
  tl_live_save_detached(
    handle: number,
    version: number,
    id3v1Mode: number,
    explicitVersion: number,
    explicitId3v1: number,
  ): number;
  tl_live_get_buffer(handle: number, outSizePtr: number): number;
  tl_live_get_audio_properties(
    handle: number,
    lengthMsPtr: number,
    bitratePtr: number,
    sampleRatePtr: number,
    channelsPtr: number,
  ): number;

  /**
   * The boundary's content detector (`src/capi/taglib_boundary.c`), the one the
   * buffer open runs before it picks a file class: a `tl_format` value, or
   * `TL_FORMAT_AUTO` (0) when the bytes are not a container it knows.
   */
  tl_detect_format(bufPtr: number, len: number): number;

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
