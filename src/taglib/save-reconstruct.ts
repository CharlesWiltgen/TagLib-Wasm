/**
 * Full-file reconstruct used by `saveToFile` for the two cases where the
 * editing handle does not itself hold the complete file bytes: an Emscripten
 * partial load, and the WASI path-mode "save as". Both must produce a complete
 * file at the target without mutating the editing handle's source in place.
 */
import type { FileHandle, TagLibModule, WasmFileHandle } from "../wasm.ts";
import type { BasicTagData } from "../types/tags.ts";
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

/**
 * The field each basic tag value is written as. A typed `tag()` setter records
 * its value under these canonical fields (`setYear` -> DATE, `setTrack` ->
 * TRACKNUMBER), so a rebuild replays it through `setTagData`, not the property
 * map: a typed track clear keeps the pair total, a property `trackNumber` write
 * does not.
 */
const BASIC_WRITTEN_FIELD: Readonly<Record<keyof BasicTagData, string>> = {
  title: "title",
  artist: "artist",
  album: "album",
  comment: "comment",
  genre: "genre",
  year: "date",
  track: "trackNumber",
};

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

/** A written value as the basic-tag type `setTagData` takes. */
function writtenBasicValue(
  field: keyof BasicTagData,
  values: readonly string[] | null,
): string | number {
  const first = values?.[0];
  if (field === "year" || field === "track") {
    const parsed = first === undefined ? 0 : Number.parseInt(first, 10);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return first ?? "";
}

/**
 * The MP4 rebuild (ADR-010 decision 10): copy the WRITTEN property values, not
 * the overlaid read. An item edit's derived field must not become the field's
 * canonical atom, an equal-valued write must still apply, and a typed setter
 * clear must keep its freeform twin. The fresh handle already holds every
 * untouched atom from the full file; only edits need replaying.
 */
function copyMp4EditedState(
  target: FileHandle,
  source: FileHandle,
  edited: EditedFieldValues,
  deletedKeys: ReadonlySet<string>,
): void {
  const typed = new Set(source.getTypedFields?.() ?? []);
  const owned = pendingEditFields(source);

  // A typed `tag()` setter is the only basic-tag channel a rebuild replays.
  // Copying unedited reads is unnecessary (the fresh handle loaded the same
  // file) and actively harmful: a copied empty `comment` runs Emscripten's
  // full-map clear, which re-materializes a freeform TITLE twin as ©nam. A
  // later exact-atom edit is replayed LAST, after these setters, exactly as the
  // live call order left it. Every key comes from BASIC_WRITTEN_FIELD, so the
  // shape is BasicTagData.
  const basic: Record<string, string | number> = {};
  for (const field of Object.keys(
    BASIC_WRITTEN_FIELD,
  ) as (keyof BasicTagData)[]) {
    const writtenField = BASIC_WRITTEN_FIELD[field];
    if (!typed.has(writtenField) || !Object.hasOwn(edited, writtenField)) {
      continue;
    }
    basic[field] = writtenBasicValue(field, edited[writtenField] ?? null);
  }
  if (Object.keys(basic).length > 0) {
    target.setTagData(basic);
  }

  // Property changes: written values only, applied even when equal to the
  // fresh handle's read (an unchanged skip would keep a twin the write drops).
  const changes: Record<string, string[]> = {};
  for (const [field, values] of Object.entries(edited)) {
    if (field === "lyrics" || typed.has(field)) continue;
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
  // An empty update is not a no-op on Emscripten: it rewrites the whole
  // PropertyMap, which re-materializes a freeform TITLE twin as ©nam.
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
 * Copy editable in-memory state from one handle onto another (e.g. a freshly
 * reloaded full-file handle). All structured metadata goes through the single
 * {@link copyExtraState} registry so a field can't be silently forgotten.
 *
 * MP4 edits are copied from the WRITTEN values plus the exact-atom log
 * (ADR-010 decision 10): the fresh handle already holds every untouched atom
 * from the full file, and the overlaid read cannot represent an item edit
 * (it invents the field's canonical atom), an equal-valued write, or a typed
 * setter's twin-preserving clear. `sourceComplete` and `deletedKeys` still
 * matter for the non-MP4 property-map merge below, which every container
 * other than MP4 keeps using.
 */
function copyEditedState(
  target: FileHandle,
  source: FileHandle,
  sourceComplete: boolean,
  deletedKeys: ReadonlySet<string>,
): void {
  const edited = source.getEditedFields?.();
  if (target.isMP4() && edited !== undefined) {
    copyMp4EditedState(target, source, edited, deletedKeys);
    copyExtraState(target, source, sourceComplete);
    return;
  }

  target.setTagData(source.getTagData());
  const merged = sourceComplete
    ? source.getProperties()
    : { ...target.getProperties(), ...source.getProperties() };
  // A partial source can't represent "deleted" as an absent key (absent may just
  // mean unread), so the merge above re-adds it from the full reload. Subtract
  // the keys the editing handle reports as explicitly deleted (taglib-d14).
  for (const key of deletedKeys) delete merged[key];
  // setProperties merges, so send only what differs from the target: an
  // unchanged key re-sent would count as edited and lose its alias spellings
  // (decision taglib-ry0r). Every key the target holds that the result drops is
  // removed explicitly: deletions and, for a complete source, its absences.
  const targetProps = target.getProperties();
  const changes: Record<string, string[]> = {};
  for (const [key, values] of Object.entries(merged)) {
    if (JSON.stringify(values) !== JSON.stringify(targetProps[key])) {
      changes[key] = values;
    }
  }
  for (const key of Object.keys(targetProps)) {
    if (!(key in merged)) changes[key] = [];
  }
  // Atom names are a write-time directive derived at each write site, not state
  // carried on the handle, so neither getEditedFields() nor the log supplies
  // them. Recompute here or the reconstruct writes MP4 freeform atoms under
  // TagLib's upper-cased name — the casing fix would hold for save() and
  // silently revert for saveToFile() (taglib-bnhl).
  const atomNames = mp4FreeformAtomNames(Object.keys(changes));
  if (atomNames.length > 0) changes[MP4_ITEM_NAMES_KEY] = atomNames;
  target.setProperties(changes);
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
