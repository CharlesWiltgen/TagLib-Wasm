/**
 * @fileoverview WASI module interface and error types
 */

import { TagLibError } from "../../errors/base.ts";
import type { OpenedFileIdentity } from "../wasi-fs-provider.ts";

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

  // Live handle (one parsed TagLib file per open handle). Reads project the
  // live object; writes apply immediately; save calls File::save().
  tl_live_open_buffer(bufPtr: number, len: number, filenamePtr: number): number;
  tl_live_open_buffer_like(bufPtr: number, len: number, like: number): number;
  tl_live_open_window_like(
    headPtr: number,
    headLen: number,
    tailPtr: number,
    tailLen: number,
    totalSize: number,
    like: number,
  ): number;
  tl_live_open_window(
    headPtr: number,
    headLen: number,
    tailPtr: number,
    tailLen: number,
    totalSize: number,
    filenamePtr: number,
  ): number;
  tl_live_open_path(pathPtr: number): number;
  tl_live_detach(handle: number): number;
  tl_live_is_valid(handle: number): number;
  tl_live_invalidate(handle: number): void;
  tl_live_is_mp4(handle: number): number;
  tl_live_dispose(handle: number): void;
  tl_live_handle_count(): number;
  tl_set_property_spellings(dataPtr: number, len: number): number;
  tl_live_get_state(handle: number, outSizePtr: number): number;
  tl_live_apply_write(handle: number, dataPtr: number, len: number): number;
  tl_live_set_properties(
    handle: number,
    dataPtr: number,
    len: number,
    outSizePtr: number,
  ): number;
  tl_live_set_pictures(handle: number, dataPtr: number, len: number): number;
  tl_live_get_id3v2_frames(
    handle: number,
    idPtr: number,
    outSizePtr: number,
  ): number;
  /** 1 or 0; negative for a bad handle. */
  tl_live_holds(handle: number, whatPtr: number): number;
  tl_live_strip_id3(handle: number, stripV1: number, stripV2: number): number;
  tl_live_save(handle: number, version: number, id3v1Mode: number): number;
  tl_live_buffer_size(handle: number): number;
  /**
   * Borrowed pointer to the resident recording (valid until the handle is
   * mutated, saved, loaded, or disposed; copy before any further native call).
   */
  tl_live_buffer_ptr(handle: number): number;

  /** Reset the host's path_open trace before one logical file open. */
  resetOpenedFileTrace(): void;
  /** Descriptor identities opened since the last reset. */
  takeOpenedFileIdentities(): OpenedFileIdentity[];

  /**
   * The host path behind a WASI path, resolved through the preopens this host
   * was created with, or undefined when no preopen covers it. Host-side code
   * cannot otherwise read a file the guest reads (`utils/path.ts` carries the
   * rule); reachability, empty-file checks and identity diagnostics use it.
   */
  hostPathFor(wasiPath: string): string | undefined;

  // Error handling (returns pointer to error string)
  tl_get_last_error(): number;
  tl_get_last_error_code(): number;
  tl_clear_error(): void;

  // Memory access
  memory: WebAssembly.Memory;
}
