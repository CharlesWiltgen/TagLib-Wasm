/**
 * Recorded edits for a partially loaded handle.
 *
 * A partial handle holds only the head and tail of its source, so its live
 * object cannot be saved directly. Every mutating call the physical owner
 * accepts is recorded here; a call it ignores (for example a typed write
 * blocked by a pending raw ID3v2 frame) is not. Saving re-reads the complete
 * source, opens a fresh full handle, replays these calls in order, and asks
 * TagLib to save.
 *
 * A recorded edit is the caller's own operation (method name + argument
 * snapshot) — not a metadata snapshot and not derived from a read.
 */

import type { WasmFileHandle } from "../wasm.ts";
import { toTagLibKey } from "../constants/properties.ts";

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

type RecordingState = {
  readonly target: WasmFileHandle;
  readonly edits: RecordedEdit[];
  active: boolean;
};

const recordings = new WeakMap<object, RecordingState>();

/** The unrecorded handle behind an edit-recording proxy (or the handle). */
export function unwrapRecordedHandle(handle: WasmFileHandle): WasmFileHandle {
  return recordings.get(handle)?.target ?? handle;
}

/**
 * Retire the recording proxy in place once a partial save promotes the handle
 * to a full backing: every retained facade over the handle then passes through
 * without accumulating snapshots, and the retired journal is released.
 */
export function retireRecording(handle: WasmFileHandle): void {
  const state = recordings.get(handle);
  if (state === undefined) return;
  state.active = false;
  state.edits.length = 0;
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
  const state: RecordingState = { target: handle, edits, active: true };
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
        if (!state.active) return fn.apply(target, args);
        const snapshot = args.map(cloneValue);
        const result = fn.apply(target, args);
        // A false return means the physical owner ignored or rejected the
        // operation; replaying it on a fresh generation would apply it.
        if (result !== false) {
          let recorded = snapshot;
          if (prop === "setProperties" && snapshot.length > 0) {
            const accepted = target.lastAcceptedProperties?.();
            const original = snapshot[0];
            if (
              Array.isArray(accepted) &&
              original !== null &&
              typeof original === "object" &&
              !Array.isArray(original)
            ) {
              const acceptedSet = new Set(accepted);
              const filtered: Record<string, unknown> = {};
              let hadPropertyKey = false;
              for (const [key, value] of Object.entries(
                original as Record<string, unknown>,
              )) {
                if (key.startsWith("_")) {
                  filtered[key] = value;
                  continue;
                }
                hadPropertyKey = true;
                if (acceptedSet.has(key) || acceptedSet.has(toTagLibKey(key))) {
                  filtered[key] = value;
                }
              }
              const hasAccepted = Object.keys(filtered).some(
                (key) => !key.startsWith("_"),
              );
              // A mixed map journals only what the physical owner accepted.
              if (hadPropertyKey && !hasAccepted) return result;
              recorded = [filtered, ...snapshot.slice(1)];
            }
          }
          state.edits.push([prop, recorded]);
        }
        return result;
      };
    },
  });
  recordings.set(proxy, state);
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
