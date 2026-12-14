/**
 * Recorded edits for a partially loaded handle.
 *
 * A partial handle holds only the head and tail of its source, so its live
 * object cannot be saved directly. Every mutating call made through the handle
 * is recorded here; saving re-reads the complete source, opens a fresh full
 * handle, replays these calls in order, and asks TagLib to save.
 *
 * A recorded edit is the caller's own operation (method name + argument
 * snapshot) — not a metadata snapshot and not derived from a read.
 */

import type { WasmFileHandle } from "../wasm.ts";

export type RecordedEdit = readonly [method: string, args: readonly unknown[]];

/** Handle methods that mutate the live metadata. Order matters. */
const MUTATORS: ReadonlySet<string> = new Set([
  "setProperties",
  "setProperty",
  "setMP4Item",
  "removeMP4Item",
  "setMP4FreeformItems",
  "applyMP4AtomEdit",
  "setTagData",
  "setPictures",
  "addPicture",
  "removePictures",
  "setChapters",
  "setSynchronizedLyrics",
  "setEventTimingCodes",
  "setBextData",
  "setIxml",
  "setRatings",
  "setLyrics",
  "setId3v2Frames",
  "removeId3v2Frames",
  "stripId3Tags",
]);

const rawHandles = new WeakMap<object, WasmFileHandle>();

/** The unrecorded handle behind an edit-recording proxy (or the handle). */
export function unwrapRecordedHandle(handle: WasmFileHandle): WasmFileHandle {
  return rawHandles.get(handle) ?? handle;
}

function cloneValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(cloneValue);
  if (value instanceof Uint8Array) return new Uint8Array(value);
  if (value instanceof ArrayBuffer) return value.slice(0);
  if (value !== null && typeof value === "object") {
    const copy: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      copy[key] = cloneValue(item);
    }
    return copy;
  }
  return value;
}

/**
 * Wrap a partial handle so every mutating call is recorded for a later save.
 * Calls still run against the handle for immediate read-back.
 */
export function recordEdits(
  handle: WasmFileHandle,
  edits: RecordedEdit[],
): WasmFileHandle {
  const proxy = new Proxy(handle, {
    get(target, prop) {
      // Read through the target, not the proxy: private fields and methods
      // that use `this` on the raw handle must see the real object.
      const value = Reflect.get(target, prop, target) as unknown;
      if (typeof value !== "function") return value;
      const fn = value as (...args: unknown[]) => unknown;
      if (typeof prop !== "string" || !MUTATORS.has(prop)) {
        return fn.bind(target);
      }
      return (...args: unknown[]) => {
        const snapshot = args.map(cloneValue);
        const result = fn.apply(target, args);
        // A false return means the operation was rejected; do not replay it.
        if (result !== false) edits.push([prop, snapshot]);
        return result;
      };
    },
  });
  rawHandles.set(proxy, handle);
  return proxy;
}

/** Replay recorded edits on a fresh full handle. Throws on rejection. */
export function replayEdits(
  handle: WasmFileHandle,
  edits: readonly RecordedEdit[],
): void {
  for (const [method, args] of edits) {
    const fn = (handle as unknown as Record<string, unknown>)[method];
    if (typeof fn !== "function") {
      throw new Error(`this build cannot replay ${method}`);
    }
    const result = (fn as (...a: unknown[]) => unknown).apply(handle, [
      ...args,
    ]);
    if (result === false) {
      throw new Error(`the recorded ${method} edit was rejected`);
    }
  }
}
