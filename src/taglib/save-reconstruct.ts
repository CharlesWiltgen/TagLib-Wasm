/**
 * Full-file reconstruct used by `saveToFile` for the two cases where the
 * editing handle does not itself hold the complete file bytes: an Emscripten
 * partial load, and the WASI path-mode "save as". Both must produce a complete
 * file at the target without mutating the editing handle's source in place.
 */
import type { FileHandle, TagLibModule, WasmFileHandle } from "../wasm.ts";
import type { EditedFieldValues } from "../types/mp4-atom-edits.ts";
import { FileOperationError, InvalidFormatError } from "../errors.ts";
import { readFileData } from "../utils/file.ts";
import { writeFileData } from "../utils/write.ts";
import { type EmbindFileHandle, wrapEmbindHandle } from "./embind-adapter.ts";
import { copyExtraState } from "./extra-state-registry.ts";
import { mp4FreeformAtomNames, toTagLibKey } from "../constants/properties.ts";
import { canonicalField } from "./mp4-atom-edits.ts";
import { atomDerivedField, atomFields } from "./mp4-atom-fields.ts";
import { MP4_ITEM_NAMES_KEY } from "./mp4-item-names.ts";
import type { SaveOptions } from "../types/save-options.ts";

/** Canonical fields a pending atom edit owns (the log replays them LAST). */
function pendingEditFields(source: FileHandle): ReadonlySet<string> {
  const owned = new Set<string>();
  for (const [key, type] of source.getMp4AtomEdits?.() ?? []) {
    for (const field of atomFields(key, type)) owned.add(field);
    const derived = atomDerivedField(key);
    if (derived !== undefined) owned.add(derived);
  }
  return owned;
}

/**
 * The MP4 rebuild (ADR-010 decision 10): copy the WRITTEN property values, not
 * the overlaid read. Every written value replays through `setProperties` in
 * live call order — there is no separate typed-setter step. Both backends
 * apply those values field by field (taglib-6ubi.22): a write never re-encodes
 * an untouched atom, so an unrelated property write cannot canonicalize a twin
 * or materialize a data-less standard atom. The exact-atom log carries the
 * freeform effects and overrides the atoms a write changed, in the same order
 * the live calls left them. An item edit's derived field must not become the
 * field's canonical atom, and an equal-valued write must still apply. The
 * fresh handle already holds every untouched atom from the full file.
 */
function copyMp4EditedState(
  target: FileHandle,
  source: FileHandle,
  edited: EditedFieldValues,
  deletedKeys: ReadonlySet<string>,
): void {
  const owned = pendingEditFields(source);

  // Property changes: written values only, applied even when equal to the
  // fresh handle's read (an unchanged skip would keep a twin the write drops).
  // Lyrics are the one exception: they replay through setLyrics below, whose
  // MP4 semantics differ from a generic text property.
  const changes: Record<string, string[]> = {};
  for (const [field, values] of Object.entries(edited)) {
    if (field === "lyrics") continue;
    changes[toTagLibKey(field)] = values === null ? [] : [...values];
  }
  // A partial source's explicitly deleted keys: skip the ones a written value
  // or the exact-atom log already owns.
  for (const key of deletedKeys) {
    const field = canonicalField(key);
    if (Object.hasOwn(edited, field) || owned.has(field)) continue;
    changes[key] = [];
  }
  // Atom names are a write-time directive derived at each write site, not state
  // carried on the handle, so neither getEditedFields() nor the log supplies
  // them. Recompute here or the reconstruct writes MP4 freeform atoms under
  // TagLib's upper-cased name — the casing fix would hold for save() and
  // silently revert for saveToFile() (taglib-bnhl).
  const atomNames = mp4FreeformAtomNames(Object.keys(changes));
  if (atomNames.length > 0) changes[MP4_ITEM_NAMES_KEY] = atomNames;
  // An empty update would re-plan nothing and apply nothing; skip the handle
  // call so a rebuild with no written properties stays a no-op.
  if (Object.keys(changes).length > 0) target.setProperties(changes);

  // Lyrics ride their own channel; an empty written value IS a clear, so a
  // partial-load clear is not skipped as "unread" (ADR-010 decision 10).
  if (Object.hasOwn(edited, "lyrics")) {
    target.setLyrics(
      (edited.lyrics ?? []).map((text) => ({
        text,
        description: "",
        language: "",
      })),
    );
  }
}

/**
 * The non-MP4 rebuild: replay the WRITTEN property values, never the overlaid
 * read (write-intent Task 9). The fresh handle already holds every untouched
 * property from the full file; sending the read instead would rewrite every
 * secondary tag from a merged projection and collapse multi-value fields to
 * the scalar first value. An equal-valued write still applies, and a cleared
 * field replays as a clear, because the record is the caller's write, not a
 * diff against the target.
 */
function copyWrittenProperties(
  target: FileHandle,
  edited: EditedFieldValues,
  deletedKeys: ReadonlySet<string>,
): void {
  const changes: Record<string, string[]> = {};
  for (const [field, values] of Object.entries(edited)) {
    // Lyrics ride their own channel (the registry entry): their MP4 and
    // non-MP4 semantics differ from a generic text property.
    if (field === "lyrics") continue;
    changes[toTagLibKey(field)] = values === null ? [] : [...values];
  }
  // A partial source's explicitly deleted keys: skip the ones a written value
  // already owns. Deletion-only state has no written record of its own
  // (taglib-d14).
  for (const key of deletedKeys) {
    const field = canonicalField(key);
    if (Object.hasOwn(edited, field)) continue;
    changes[key] = [];
  }
  if (Object.keys(changes).length > 0) target.setProperties(changes);
}

/**
 * Copy editable in-memory state from one handle onto another (e.g. a freshly
 * reloaded full-file handle). All structured metadata goes through the single
 * {@link copyExtraState} registry so a field can't be silently forgotten.
 *
 * Both formats replay the WRITTEN values: the fresh handle already holds every
 * untouched property or atom from the full file, and the overlaid read cannot
 * represent an item edit, an equal-valued write, or a typed setter's clear.
 * MP4 additionally replays the exact-atom log (ADR-010 decision 10);
 * non-MP4 rebuilds the property map from the written-value record.
 * `sourceComplete` only governs the structured channels copied below.
 */
function copyEditedState(
  target: FileHandle,
  source: FileHandle,
  sourceComplete: boolean,
  deletedKeys: ReadonlySet<string>,
): void {
  const edited = source.getEditedFields?.();
  if (edited === undefined) {
    // Every library handle records its written values. Without that record a
    // reconstruct could only guess from the lossy read, so refuse rather than
    // destroy metadata the caller never touched.
    throw new FileOperationError(
      "save",
      "The editing handle cannot report its written values",
    );
  }
  if (target.isMP4()) {
    copyMp4EditedState(target, source, edited, deletedKeys);
  } else {
    copyWrittenProperties(target, edited, deletedKeys);
  }
  copyExtraState(target, source, sourceComplete);
}

/**
 * Reload the full file from `source` into a fresh handle, apply the editing
 * handle's state, save, and write the result to `targetPath`.
 */
export async function saveViaFreshHandle(
  module: TagLibModule,
  editing: FileHandle,
  source: string | Uint8Array | ArrayBuffer | File,
  targetPath: string,
  sourceComplete: boolean,
  deletedKeys: ReadonlySet<string> = new Set(),
  options?: SaveOptions,
): Promise<void> {
  const rawFullHandle = module.createFileHandle();
  const fullFileHandle: WasmFileHandle = module.isWasi
    ? (rawFullHandle as WasmFileHandle) // WASI raw == library-owned (taglib-0te)
    : wrapEmbindHandle(rawFullHandle as unknown as EmbindFileHandle);
  try {
    {
      // Scope the source bytes so they can be GC'd after the copy to the Wasm
      // heap, reducing peak memory from 3x to 2x file size.
      const data = await readFileData(source);
      if (!fullFileHandle.loadFromBuffer(data)) {
        throw new InvalidFormatError(
          "Failed to load full audio file for saving",
        );
      }
    }
    copyEditedState(fullFileHandle, editing, sourceComplete, deletedKeys);
    if (!fullFileHandle.save(options)) {
      throw new FileOperationError(
        "save",
        "Failed to save changes to full file",
      );
    }
    await writeFileData(targetPath, fullFileHandle.getBuffer());
  } finally {
    fullFileHandle.destroy();
  }
}
