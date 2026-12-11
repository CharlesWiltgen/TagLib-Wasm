/**
 * Single registry of "extra" editable state (everything beyond basic tags and
 * the text PropertyMap) that must survive a file reconstruct in
 * {@link saveViaFreshHandle}. Adding a new metadata kind is ONE entry here; the
 * `extra-state-registry.test.ts` coverage check fails CI if a passthrough field
 * is added without a registry entry, so a field can no longer be silently
 * dropped on save (the taglib-upg class of bug).
 */
import type { FileHandle, RawChapter } from "../wasm.ts";
import type { RawMP4FreeformItem } from "../types/tags.ts";

type ExtraField = {
  /** Stable name, used by the test-net coverage check. */
  readonly name: string;
  /**
   * Copy this field from `source` onto `target`. `sourceComplete` is true when
   * `source` holds the file's full state (WASI save-as): empty/absent means
   * "explicitly cleared" and is propagated. It is false for partial loads,
   * where empty may just mean "not read from the truncated middle" — those are
   * skipped so the freshly-reloaded full handle keeps its originals.
   */
  copy(target: FileHandle, source: FileHandle, sourceComplete: boolean): void;
};

function chapterStyle(chapters: readonly RawChapter[]): string {
  // `source` is stamped from the chosen MP4 style by AudioFileImpl.setChapters
  // and read back from the container by getChapters, so it carries the style
  // for both user-set and read chapters. "id3"/undefined → the (ignored for
  // MP3) MP4 default.
  const s = chapters[0]?.source;
  return s === "nero" || s === "both" ? s : "quicktime";
}

/** Order-independent signature of a raw freeform list (byte-exact). */
function freeformSignature(items: readonly RawMP4FreeformItem[]): string {
  return items
    .map(
      (item) =>
        `${item.mean}\u0000${item.name}\u0000${item.type}\u0000` +
        Array.from(item.value).join(","),
    )
    .sort((a, b) => a.localeCompare(b))
    .join("\n");
}

export const EXTRA_FIELDS: readonly ExtraField[] = [
  {
    name: "pictures",
    copy(target, source, complete) {
      const v = source.getPictures();
      if (complete || v.length > 0) target.setPictures(v);
    },
  },
  {
    name: "ratings",
    copy(target, source, complete) {
      const v = source.getRatings();
      if (complete || v.length > 0) target.setRatings(v);
    },
  },
  {
    name: "lyrics",
    copy(target, source, complete) {
      // MP4 lyrics are copied from the written value by copyMp4EditedState
      // (ADR-010 decision 10). Running this overlaid getLyrics() read on top
      // re-applies a property write: it deletes a ----:LYRICS twin left by a
      // ©lyr removal (WASI save-as) and, on Emscripten, its full-map rewrite
      // re-creates a freeform twin as the standard atom.
      if (target.isMP4() && source.getEditedFields !== undefined) return;
      const v = source.getLyrics();
      if (complete || v.length > 0) target.setLyrics(v);
    },
  },
  {
    name: "chapters",
    copy(target, source, complete) {
      const v = source.getChapters();
      if (complete || v.length > 0) target.setChapters(v, chapterStyle(v));
    },
  },
  {
    name: "synchronizedLyrics",
    copy(target, source, complete) {
      const v = source.getSynchronizedLyrics();
      if (complete || v.length > 0) target.setSynchronizedLyrics(v);
    },
  },
  {
    name: "eventTimingCodes",
    copy(target, source, complete) {
      const v = source.getEventTimingCodes();
      if (v !== undefined) target.setEventTimingCodes(v);
      else if (complete) target.setEventTimingCodes(null);
    },
  },
  {
    name: "bextData",
    copy(target, source, complete) {
      const v = source.getBextData();
      if (v !== undefined) target.setBextData(v);
      else if (complete) target.setBextData(null);
    },
  },
  {
    name: "ixml",
    copy(target, source, complete) {
      const v = source.getIxml();
      if (v !== undefined) target.setIxml(v);
      else if (complete) target.setIxml(null);
    },
  },
  {
    name: "_mp4Freeform",
    copy(target, source, complete) {
      // Typed MP4 freeform items (taglib-gja): editable state carried in the
      // WASI snapshot, applied by the Embind adapter directly. A reconstruct
      // must carry them or a save-as drops every binary atom. The RAW list is
      // the un-overlaid read state (ADR-010 decision 10): the effective read
      // contains pending atom edits, which the log replays LAST, so copying it
      // here would duplicate/canonicalize them (e.g. a UPC item edit becoming
      // the field's BARCODE atom).
      const items =
        source.getRawMp4FreeformItems?.() ?? source.getMP4FreeformItems?.();
      if (items === undefined) return;
      if (!complete && items.length === 0) return;
      // The read snapshot is not a dirty list: a property write may have
      // updated a freeform-backed atom without touching this copy. Copy only
      // when it differs from the fresh handle's own snapshot, or a reconstruct
      // would replace the property write with the stale read state.
      const targetItems =
        target.getRawMp4FreeformItems?.() ??
        target.getMP4FreeformItems?.() ??
        [];
      if (freeformSignature(items) === freeformSignature(targetItems)) return;
      if (target.setRawMp4FreeformItems !== undefined) {
        target.setRawMp4FreeformItems(items);
      } else {
        target.setMP4FreeformItems?.(items);
      }
    },
  },
  {
    name: "_mp4ItemValues",
    copy(target, source, complete) {
      // Exact-name raw item writes (taglib-5y0s): a save-as reconstruct must
      // carry them or the atom the caller named is never written.
      const v = source.getMp4ItemValues?.();
      if (v === undefined) return;
      if (!complete && Object.keys(v).length === 0) return;
      target.setMp4ItemValues?.(v);
    },
  },
  {
    name: "_mp4ItemRemovals",
    copy(target, source, complete) {
      // Foreign-mean freeform atom deletions (taglib-65nm): carried state on
      // the WASI handle (Emscripten applies removals immediately and has no
      // list), so it must ride a reconstruct or a save-as drops the removal.
      const v = source.getMp4ItemRemovals?.();
      if (complete || (v !== undefined && v.length > 0)) {
        target.setMp4ItemRemovals?.(v ?? []);
      }
    },
  },
  {
    name: "id3v2Frames",
    copy(target, source) {
      // Staged-only by design: copying the full raw view would clobber typed
      // edits on the fresh handle and drag cover-art bytes along (see spec).
      const staged = source.getStagedId3v2Frames?.();
      if (!staged) return;
      for (const [id, bodies] of Object.entries(staged)) {
        target.setId3v2Frames(id, bodies);
      }
    },
  },
  {
    name: "_mp4AtomEdits",
    copy(target, source, complete) {
      // The pending atom-edit log (ADR-010 decision 10), pinned LAST: it is
      // replayed after every property and structured channel, so a property
      // write cannot pre-empt an exact atom edit (or vice versa). The source
      // log replaces the target's, including an empty log for a complete
      // source; a partial source's empty log leaves the target's own
      // reconstruct-time entries alone (an empty partial log carries no
      // information about the full file's atoms).
      const edits = source.getMp4AtomEdits?.();
      if (complete || (edits !== undefined && edits.length > 0)) {
        target.setMp4AtomEdits?.(edits ?? []);
      }
    },
  },
];

/** Copy every registered extra-state field from `source` onto `target`. */
export function copyExtraState(
  target: FileHandle,
  source: FileHandle,
  sourceComplete: boolean,
): void {
  for (const field of EXTRA_FIELDS) {
    // A tracked field the caller did not change is skipped: re-applying it
    // from the lossy copy can only damage it. A changed one is copied even
    // when empty, because an empty changed field is a clear, not "unread".
    const changed = source.isFieldDirty?.(field.name);
    if (changed === false) continue;
    field.copy(target, source, sourceComplete || changed === true);
  }
}
