/**
 * Recorded edits for a partially loaded handle.
 *
 * A partial handle holds only the head and tail of its source, so its live
 * object cannot be saved directly. Every mutating call the physical owner
 * accepts is recorded here; a call that returns false (rejected) is not.
 * Saving re-reads the complete source, opens a fresh full handle, replays
 * these calls in order, and asks TagLib to save.
 *
 * A recorded edit is the caller's own operation (method name + argument
 * snapshot) — not a metadata snapshot and not derived from a read.
 */

import { taglibError } from "../errors/base.ts";
import type { FileHandle, WasmFileHandle } from "../wasm.ts";

/**
 * Every handle method that mutates live metadata, with its exact argument
 * types. The recorded-edit union and the runtime method inventory are both
 * derived from this interface, so adding or changing a mutator is explicit.
 */
export interface HandleMutations {
  setProperties: WasmFileHandle["setProperties"];
  setProperty: WasmFileHandle["setProperty"];
  setMP4Item: WasmFileHandle["setMP4Item"];
  removeMP4Item: WasmFileHandle["removeMP4Item"];
  setMP4FreeformItems: NonNullable<WasmFileHandle["setMP4FreeformItems"]>;
  setPictures: WasmFileHandle["setPictures"];
  addPicture: WasmFileHandle["addPicture"];
  replacePictureByType: WasmFileHandle["replacePictureByType"];
  removePictures: WasmFileHandle["removePictures"];
  setChapters: WasmFileHandle["setChapters"];
  setSynchronizedLyrics: WasmFileHandle["setSynchronizedLyrics"];
  setEventTimingCodes: WasmFileHandle["setEventTimingCodes"];
  setBextData: WasmFileHandle["setBextData"];
  setIxml: WasmFileHandle["setIxml"];
  removeOtherComments: WasmFileHandle["removeOtherComments"];
  setRatings: WasmFileHandle["setRatings"];
  setLyrics: WasmFileHandle["setLyrics"];
  setId3v2Frames: WasmFileHandle["setId3v2Frames"];
  removeId3v2Frames: WasmFileHandle["removeId3v2Frames"];
  stripId3Tags: WasmFileHandle["stripId3Tags"];
}

type MutationMethod = keyof HandleMutations;

export type RecordedEdit = {
  readonly [K in MutationMethod]: readonly [
    K,
    Readonly<Parameters<HandleMutations[K]>>,
  ];
}[MutationMethod];

/** Handle methods that are not metadata edits (reads, lifecycle, save). */
type NonEditHandleMethod =
  | "loadFromBuffer"
  | "loadFromBufferLike"
  | "loadPartialLike"
  | "nativeClass"
  | "loadFromPath"
  | "pathContent"
  | "settleSource"
  | "loadPartial"
  | "isValid"
  | "save"
  | "isEdited"
  | "getFormat"
  | "getProperties"
  | "getProperty"
  | "isMP4"
  | "getMP4Item"
  | "getMP4FreeformItems"
  | "getAudioProperties"
  | "getBuffer"
  | "getBufferSize"
  | "getPictures"
  | "getChapters"
  | "getSynchronizedLyrics"
  | "getEventTimingCodes"
  | "getBextData"
  | "getIxml"
  | "getRatings"
  | "getLyrics"
  | "getId3v2Frames"
  | "hasId3Tags"
  | "holds"
  | "destroy"
  | "invalidate";

// Exhaustiveness guard: a new FileHandle method must be classified as either a
// recorded mutation or a non-edit method here.
const _allHandleMethodsClassified: Exclude<
  keyof FileHandle,
  MutationMethod | NonEditHandleMethod
> extends never
  ? true
  : Exclude<keyof FileHandle, MutationMethod | NonEditHandleMethod> = true;
void _allHandleMethodsClassified;

/**
 * Handle methods that mutate the live metadata, each with the argument that a file can
 * refuse, by its public name. Order matters.
 */
const MUTATORS = {
  setProperties: "properties",
  setProperty: "value",
  setMP4Item: "value",
  removeMP4Item: "key",
  setMP4FreeformItems: "items",
  setPictures: "pictures",
  addPicture: "picture",
  replacePictureByType: "picture",
  removePictures: "pictures",
  setChapters: "chapters",
  setSynchronizedLyrics: "lyrics",
  setEventTimingCodes: "codes",
  setBextData: "data",
  setIxml: "data",
  removeOtherComments: "comments",
  setRatings: "ratings",
  setLyrics: "lyrics",
  setId3v2Frames: "data",
  removeId3v2Frames: "id",
  stripId3Tags: "options",
} as const satisfies { readonly [K in MutationMethod]: string };

export function isMutationMethod(method: string): method is MutationMethod {
  return Object.hasOwn(MUTATORS, method);
}

/** The argument of `method` that a file can refuse. */
export function refusableArgument(method: MutationMethod): string {
  return MUTATORS[method];
}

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
      Object.defineProperty(copy, key, {
        value: cloneValue(item),
        enumerable: true,
        configurable: true,
        writable: true,
      });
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
      if (typeof prop !== "string" || !isMutationMethod(prop)) {
        return fn.bind(target);
      }
      const method = prop;
      return (...args: unknown[]) => {
        if (!state.active) return fn.apply(target, args);
        const snapshot = args.map(cloneValue) as unknown as Readonly<
          Parameters<HandleMutations[typeof method]>
        >;
        const result = fn.apply(target, args);
        // A false return means the operation was rejected; replaying it on a
        // fresh generation would wrongly apply it.
        if (result !== false) {
          state.edits.push([method, snapshot] as RecordedEdit);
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
      throw taglibError(
        "INTERNAL",
        `The edit ${method} cannot be made again on the whole file`,
        {},
        { operation: "save" },
      );
    }
    const replayArgs = [...args] as unknown[];
    const result = (fn as (...a: unknown[]) => unknown).apply(
      handle,
      replayArgs,
    );
    if (result === false) {
      throw taglibError(
        "INTERNAL",
        `The whole file did not take the edit ${method}`,
        {},
        { operation: "save" },
      );
    }
  }
}
