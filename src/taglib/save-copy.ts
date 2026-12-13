/**
 * The editable-state copy a save reconstruction replays onto a fresh handle.
 *
 * Extracted from save-reconstruct.ts so both reconstruction (save-to-file) and
 * the Embind save's working baseline (§B3.4) share one implementation without
 * an import cycle: save-reconstruct imports the wrapper, and the wrapper needs
 * this copy.
 */

import type { FileHandle } from "../wasm.ts";
import type { EditedFieldValues } from "../types/mp4-atom-edits.ts";
import { FileOperationError } from "../errors.ts";
import { copyExtraState, copyStagedRawFrames } from "./extra-state-registry.ts";
import { mp4FreeformAtomNames, toTagLibKey } from "../constants/properties.ts";
import { MP4_ITEM_NAMES_KEY } from "./mp4-item-names.ts";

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
): void {
  // Property changes: written values only, applied even when equal to the
  // fresh handle's read (an unchanged skip would keep a twin the write drops).
  // Lyrics are the one exception: they replay through setLyrics below, whose
  // MP4 semantics differ from a generic text property.
  const changes: Record<string, string[]> = {};
  for (const [field, values] of Object.entries(edited)) {
    if (field === "lyrics") continue;
    changes[toTagLibKey(field)] = values === null ? [] : [...values];
  }
  // Atom names are a write-time directive: replay exactly what the live write
  // applied. Deriving them again here diverged from the live save (it named a
  // freeform atom the live planner never named, creating a duplicate). The
  // derivation remains the fallback for a source that does not carry the
  // directive (taglib-bnhl).
  const recorded = source.getMp4ItemNames?.();
  const atomNames =
    recorded === undefined
      ? mp4FreeformAtomNames(Object.keys(changes))
      : recorded;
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
 *
 * Lyrics replay through the same record: their written value (texts, or an
 * explicit null clear) is exactly what the live save sends under LYRICS. An
 * untouched lyrics field is ABSENT from the record, so the fresh handle's
 * original USLT/description/language survive; the old overlaid read rewrote
 * them as a bare lyric (review #12).
 *
 * There is deliberately no projection-derived deletion: a key missing from the
 * handle's read may be a raw-frame edit or a secondary tag's hidden value, and
 * every typed clear already has an explicit null in this record (review #13).
 */
function copyWrittenProperties(
  target: FileHandle,
  edited: EditedFieldValues,
): void {
  const changes: Record<string, string[]> = {};
  for (const [field, values] of Object.entries(edited)) {
    changes[toTagLibKey(field)] = values === null ? [] : [...values];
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
export function copyEditedState(
  target: FileHandle,
  source: FileHandle,
  sourceComplete: boolean,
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
  // Raw frame edits FIRST: Embind's target applies eagerly, and its
  // grouped-frame preflight must see the pending removal instead of rejecting
  // a typed TIPL/TMCL write against the frame the same save replaces.
  copyStagedRawFrames(target, source);
  // The numeric pair state transfers DIRECTLY (plan §D row 11): slots, their
  // sequences and MP4's exact baseline. Replaying it through setProperties
  // would re-stage it as a fresh operation and lose raw/typed provenance.
  const pairIntent = source.getPairIntent?.();
  if (pairIntent !== undefined) target.setPairIntent?.(pairIntent);
  // Deferred targeted writes (DIIN's last representable value) BEFORE the
  // written record, so the final excluded value cannot erase the chunk on the
  // rebuild while the editing handle kept it.
  for (const write of source.getDeferredTagWrites?.() ?? []) {
    target.setProperties({ [write.key]: write.values });
  }
  if (target.isMP4()) {
    copyMp4EditedState(target, source, edited);
  } else {
    copyWrittenProperties(target, edited);
  }
  copyExtraState(target, source, sourceComplete);
}
