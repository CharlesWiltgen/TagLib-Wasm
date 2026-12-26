/**
 * Low-level marshalling for the live handle (`tl_live_*`) of both backends.
 *
 * A handle is a number; scalar verbs cross as C strings and complex values as
 * MessagePack arguments. Nothing here stores metadata: each call reaches the
 * parsed TagLib file the handle owns.
 */

import { encodeMessagePack } from "../../msgpack/encoder.ts";
import { decodeMessagePack } from "../../msgpack/decoder.ts";
import type { RawId3v2Frame } from "../../wasm.ts";
import type { SaveOptions } from "../../types/save-options.ts";
import { ID3V1_SAVE_MODES, ID3V1_UPDATE } from "../../types/save-options.ts";
import { fileError } from "../../errors/file-error.ts";
import { type NativeCall, nativeError } from "../native-error.ts";
import { takeRoom, WasmArena } from "../wasi-memory.ts";
import type { FileContent } from "../../utils/publish.ts";
import type { WasiModule } from "./types.ts";
import { disposable, dispose } from "../../utils/dispose.ts";

/** The native last-error message (a NUL-terminated string in Wasm memory). */
function lastErrorMessage(wasi: WasiModule): string {
  const ptr = wasi.tl_get_last_error();
  if (ptr === 0) return "";
  const view = new Uint8Array(wasi.memory.buffer);
  let end = ptr;
  while (end < view.length && view[end] !== 0) end++;
  return new TextDecoder().decode(view.subarray(ptr, end));
}

/**
 * What the native call `run` gives. Where the host met an error of the system in it, that
 * is what happened, also after a success: TagLib takes a read that fails for the end of
 * the file, and can so go on without part of its tags. `discard` gives back such a success.
 */
function nativeResult(
  wasi: WasiModule,
  call: NativeCall,
  run: () => number,
  isFailure: (result: number) => boolean,
  discard?: (result: number) => void,
): number {
  wasi.takeSystemError();
  const result = run();
  const system = wasi.takeSystemError();
  if (isFailure(result)) {
    throw system === undefined
      ? nativeError(wasi.tl_get_last_error_code(), lastErrorMessage(wasi), call)
      : fileError(system, { operation: call.operation });
  }
  if (system === undefined) return result;
  discard?.(result);
  throw fileError(system, { operation: call.operation });
}

/** The handle that an open gives; 0 is its failure. */
const openedHandle = (
  wasi: WasiModule,
  input: Pick<NativeCall, "bufferSize" | "isUnnamed">,
  run: () => number,
): number =>
  nativeResult(
    wasi,
    { operation: "open", ...input },
    run,
    (handle) => handle === 0,
    (handle) => wasi.tl_live_dispose(handle),
  );

/** The status that a call gives; a negative one is its failure. */
const nativeStatus = (
  wasi: WasiModule,
  call: NativeCall,
  run: () => number,
): number => nativeResult(wasi, call, run, (status) => status < 0);

/** The bytes that a call gives, which writes their size to `outSizePtr`; 0 is its failure. */
function nativeBytes(
  wasi: WasiModule,
  call: NativeCall,
  run: (outSizePtr: number) => number,
): Uint8Array<ArrayBuffer> {
  using arena = new WasmArena(wasi);
  const outSize = arena.allocUint32();
  const ptr = nativeResult(
    wasi,
    call,
    () => run(outSize.ptr),
    (result) => result === 0,
    (result) => wasi.free(result),
  );
  try {
    const view = new Uint8Array(wasi.memory.buffer);
    return new Uint8Array(view.subarray(ptr, ptr + outSize.readUint32()));
  } finally {
    wasi.free(ptr);
  }
}

/** Hand the bytes of a file to the C++ code, which keeps them where they are put. */
function giveInput(wasi: WasiModule, buffer: Uint8Array): number {
  if (buffer.length === 0) return 0;
  const ptr = takeRoom(buffer.length, (size) => wasi.tl_live_input(size));
  new Uint8Array(wasi.memory.buffer).set(buffer, ptr);
  return ptr;
}

export function openLiveBuffer(
  wasi: WasiModule,
  buffer: Uint8Array,
  filenameHint?: string,
): number {
  using arena = new WasmArena(wasi);
  const name = filenameHint ? arena.allocString(filenameHint) : undefined;
  const input = giveInput(wasi, buffer);
  const isUnnamed = name === undefined;
  return openedHandle(wasi, { bufferSize: buffer.length, isUnnamed }, () =>
    wasi.tl_live_open_buffer(input, buffer.length, name?.ptr ?? 0),
  );
}

/**
 * Parse complete bytes with the class of the established live handle `like`
 * instead of running selection (a partial save's replay, slice 1b).
 */
export function openLiveBufferLike(
  wasi: WasiModule,
  buffer: Uint8Array,
  like: number,
): number {
  const input = giveInput(wasi, buffer);
  return openedHandle(wasi, { bufferSize: buffer.length }, () =>
    wasi.tl_live_open_buffer_like(input, buffer.length, like),
  );
}

/** openLiveWindow with the class of the established live handle `like`. */
export function openLiveWindowLike(
  wasi: WasiModule,
  head: Uint8Array,
  tail: Uint8Array,
  totalSize: number,
  like: number,
): number {
  using arena = new WasmArena(wasi);
  const headAlloc = arena.allocBuffer(head);
  const tailAlloc = arena.allocBuffer(tail);
  return openedHandle(wasi, { bufferSize: totalSize }, () =>
    wasi.tl_live_open_window_like(
      headAlloc.ptr,
      headAlloc.size,
      tailAlloc.ptr,
      tailAlloc.size,
      totalSize,
      like,
    ),
  );
}

/** Parse a partial window: head at 0, tail at its real end offsets. */
export function openLiveWindow(
  wasi: WasiModule,
  head: Uint8Array,
  tail: Uint8Array,
  totalSize: number,
  filenameHint?: string,
): number {
  using arena = new WasmArena(wasi);
  const headAlloc = arena.allocBuffer(head);
  const tailAlloc = arena.allocBuffer(tail);
  const name = filenameHint ? arena.allocString(filenameHint) : undefined;
  const isUnnamed = name === undefined;
  return openedHandle(wasi, { bufferSize: totalSize, isUnnamed }, () =>
    wasi.tl_live_open_window(
      headAlloc.ptr,
      headAlloc.size,
      tailAlloc.ptr,
      tailAlloc.size,
      totalSize,
      name?.ptr ?? 0,
    ),
  );
}

export function openLivePath(
  wasi: WasiModule,
  path: string,
  bufferSize: number | undefined,
): number {
  using arena = new WasmArena(wasi);
  const pathAlloc = arena.allocString(path);
  return openedHandle(wasi, { bufferSize }, () =>
    wasi.tl_live_open_path(pathAlloc.ptr),
  );
}

/** The content of a file opened by path: the source with what a save rendered into it. */
export function liveContent(wasi: WasiModule, handle: number): FileContent {
  return {
    size: wasi.tl_live_content_size(handle),
    ranges() {
      const bytes = nativeBytes(wasi, { operation: "save" }, (outSize) =>
        wasi.tl_live_content_ranges(handle, outSize),
      );
      const numbers = new Float64Array(bytes.buffer);
      return Array.from({ length: numbers.length / 3 }, (_, i) => {
        const source = numbers[i * 3 + 2];
        return {
          at: numbers[i * 3],
          length: numbers[i * 3 + 1],
          source: source < 0 ? undefined : source,
        };
      });
    },
    reader(longest) {
      const arena = new WasmArena(wasi);
      const { ptr } = arena.alloc(Math.max(longest, 1));
      return disposable({
        read(at, length) {
          nativeStatus(wasi, { operation: "read" }, () =>
            wasi.tl_live_copy_content(handle, at, ptr, length),
          );
          return new Uint8Array(wasi.memory.buffer, ptr, length);
        },
        [dispose]: () => arena[dispose](),
      });
    },
  };
}

/** The content was written into the source of a file opened by path. */
export function settleLiveSource(wasi: WasiModule, handle: number): void {
  nativeStatus(wasi, { operation: "save" }, () =>
    wasi.tl_live_settle_source(handle),
  );
}

export function readLiveState(wasi: WasiModule, handle: number): Uint8Array {
  return nativeBytes(wasi, { operation: "read" }, (outSize) =>
    wasi.tl_live_get_state(handle, outSize),
  );
}

/**
 * Apply one structured channel or write-directive map to the live handle.
 * Property writes go through `setLiveProperties` (the plain PropertyMap
 * patch); this decoder never interprets property fields.
 */
export function applyLiveStructuredWrite(
  wasi: WasiModule,
  handle: number,
  data: Record<string, unknown>,
  argument: string,
): void {
  using arena = new WasmArena(wasi);
  const payload = arena.allocBuffer(encodeMessagePack(data));
  nativeStatus(wasi, { operation: "write", argument }, () =>
    wasi.tl_live_apply_write(handle, payload.ptr, payload.size),
  );
}

/**
 * Replace the live file's pictures. Returns whether that changed anything
 * (taglib-mfmy.80).
 */
export function setLivePictures(
  wasi: WasiModule,
  handle: number,
  pictures: unknown[],
): boolean {
  using arena = new WasmArena(wasi);
  const payload = arena.allocBuffer(encodeMessagePack({ pictures }));
  const status = nativeStatus(
    wasi,
    { operation: "write", argument: "pictures" },
    () => wasi.tl_live_set_pictures(handle, payload.ptr, payload.size),
  );
  return status === 0;
}

/**
 * Apply a property patch to the live file: the bytes runPropertyEdit builds.
 * Canonical keys with values replace the field, empty lists remove it, and the
 * native side applies only these keys, tag by tag
 * (src/capi/taglib_property_patch.h). Returns the encoded outcome.
 */
export function setLiveProperties(
  wasi: WasiModule,
  handle: number,
  bytes: Uint8Array,
): Uint8Array {
  using arena = new WasmArena(wasi);
  const payload = arena.allocBuffer(bytes);
  return nativeBytes(
    wasi,
    { operation: "write", argument: "properties" },
    (outSize) =>
      wasi.tl_live_set_properties(handle, payload.ptr, payload.size, outSize),
  );
}

export function readLiveId3v2Frames(
  wasi: WasiModule,
  handle: number,
  id: string,
): RawId3v2Frame[] {
  using arena = new WasmArena(wasi);
  const idAlloc = arena.allocString(id);
  return decodeMessagePack<RawId3v2Frame[]>(
    nativeBytes(wasi, { operation: "read" }, (outSize) =>
      wasi.tl_live_get_id3v2_frames(handle, idAlloc.ptr, outSize),
    ),
  );
}

export function isLiveMp4(wasi: WasiModule, handle: number): boolean {
  return (
    nativeStatus(wasi, { operation: "read" }, () =>
      wasi.tl_live_is_mp4(handle),
    ) === 1
  );
}

export function liveHolds(
  wasi: WasiModule,
  handle: number,
  what: string,
): boolean {
  using arena = new WasmArena(wasi);
  const name = arena.allocString(what);
  return (
    nativeStatus(wasi, { operation: "read" }, () =>
      wasi.tl_live_holds(handle, name.ptr),
    ) === 1
  );
}

export function stripLiveId3Tags(
  wasi: WasiModule,
  handle: number,
  opts: { v1: boolean; v2: boolean },
): Uint8Array {
  return nativeBytes(wasi, { operation: "write" }, (outSize) =>
    wasi.tl_live_strip_id3(handle, opts.v1 ? 1 : 0, opts.v2 ? 1 : 0, outSize),
  );
}

/** The ID3 save controls as the boundary's argument tuple. */
function saveArgs(
  options: SaveOptions | undefined,
  edited: boolean,
): [number, number] {
  return [
    // 0 leaves the ID3v2 tag as it is.
    options?.id3v2Version ?? (edited ? 4 : 0),
    options?.id3v1 === undefined
      ? ID3V1_UPDATE
      : ID3V1_SAVE_MODES[options.id3v1],
  ];
}

/** Save the live file into its bytes in memory. A SAVE_REFUSED wrote nothing. */
export function saveLiveFile(
  wasi: WasiModule,
  handle: number,
  options: SaveOptions | undefined,
  edited: boolean,
): void {
  nativeStatus(wasi, { operation: "save" }, () =>
    wasi.tl_live_save(handle, ...saveArgs(options, edited)),
  );
}

/** Native buffer size query: no extraction to inspect the rendered bytes. */
export function readLiveBufferSize(wasi: WasiModule, handle: number): number {
  return wasi.tl_live_buffer_size(handle);
}

export function readLiveBuffer(
  wasi: WasiModule,
  handle: number,
): Uint8Array<ArrayBuffer> {
  // A borrowed native view, never a second guest allocation. Copy it directly
  // into JS-owned storage before any mutation of the handle can invalidate it.
  //
  // A buffer-backed handle's view cannot be empty on success: the C side
  // reports a genuine failure (empty vector, bad handle) here. Turning that
  // into an empty array would let a caller publish zero bytes and truncate
  // an existing destination. Path-backed handles never reach this call —
  // their empty sentinel is returned by handle-state's getBuffer.
  const ptr = nativeResult(
    wasi,
    { operation: "read" },
    () => wasi.tl_live_buffer_ptr(handle),
    (result) => result === 0,
  );
  const size = wasi.tl_live_buffer_size(handle);
  return new Uint8Array(new Uint8Array(wasi.memory.buffer, ptr, size));
}
