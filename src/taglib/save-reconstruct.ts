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
import { isDeno } from "../runtime/detector.ts";
import { getNodeFsSync } from "../utils/node-fs.ts";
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

/** The BasicTagData keys a typed `tag()` setter can have written. */
const WRITTEN_BASIC_FIELDS: Readonly<Record<string, true>> = {
  title: true,
  artist: true,
  album: true,
  comment: true,
  genre: true,
  year: true,
  track: true,
};

/** The edited-field key each typed basic write is recorded under. */
const EDITED_FIELD_OF_BASIC: Readonly<Record<string, string>> = {
  title: "title",
  artist: "artist",
  album: "album",
  comment: "comment",
  genre: "genre",
  year: "date",
  track: "trackNumber",
};

/**
 * Replay a non-MP4 source's WRITTEN state onto the fresh target.
 *
 * The fresh handle already holds every untouched field from the full file, so
 * the only input may be what the caller wrote: replaying the read projection
 * (`source.getTagData()` + `source.getProperties()`) wrote every basic field
 * through the tag union, and an edited title clobbered an untouched APEv2/ID3v1
 * artist. Typed setters replay from getWrittenBasicFields(); property writes
 * replay from getEditedFields() (a later property write of the same basic field
 * supersedes the typed record on the handle). `deletedKeys` are the partial
 * source's explicit deletions.
 */
function copyNonMp4EditedState(
  target: FileHandle,
  source: FileHandle,
  edited: EditedFieldValues,
  deletedKeys: ReadonlySet<string>,
): void {
  const basic = source.getWrittenBasicFields?.() ?? {};
  const replay: Partial<BasicTagData> = {};
  const owned = new Set<string>();
  for (const key of Object.keys(basic)) {
    if (WRITTEN_BASIC_FIELDS[key] !== true) continue;
    const value = basic[key as keyof BasicTagData];
    if (value === undefined) continue;
    Object.assign(replay, { [key]: value });
    owned.add(EDITED_FIELD_OF_BASIC[key] ?? key);
  }
  if (Object.keys(replay).length > 0) target.setTagData(replay);
  const changes: Record<string, string[]> = {};
  for (const [field, values] of Object.entries(edited)) {
    if (owned.has(field)) continue;
    changes[toTagLibKey(field)] = values === null ? [] : [...values];
  }
  for (const key of deletedKeys) {
    if (owned.has(canonicalField(key))) continue;
    changes[key] = [];
  }
  if (Object.keys(changes).length > 0) target.setProperties(changes);
}

/**
 * Copy editable in-memory state from one handle onto another (e.g. a freshly
 * reloaded full-file handle). All structured metadata goes through the single
 * {@link copyExtraState} registry so a field can't be silently forgotten.
 *
 * Both formats are rebuilt from the WRITTEN state, never the read projection:
 * MP4 from its written values plus the exact-atom log (ADR-010 decision 10),
 * every other container from its written fields and explicit deletions. The
 * overlaid read cannot represent an item edit, an equal-valued write, a typed
 * setter's twin-preserving clear, or "unchanged" at all — and writing it back
 * rewrites fields the caller never touched.
 */
function copyEditedState(
  target: FileHandle,
  source: FileHandle,
  sourceComplete: boolean,
  deletedKeys: ReadonlySet<string>,
): void {
  const edited = source.getEditedFields?.() ?? {};
  if (target.isMP4()) {
    copyMp4EditedState(target, source, edited, deletedKeys);
  } else {
    copyNonMp4EditedState(target, source, edited, deletedKeys);
  }
  copyExtraState(target, source, sourceComplete);
}

/**
 * Whether two path strings name the same file on disk.
 *
 * A string compare is not identity: `"./x"`, a symlink alias, and a hard link
 * all reach the same bytes. The device+inode pair identifies the file wherever
 * the platform reports one (ino 0 means it does not, e.g. some Windows
 * filesystems). Callers use this before deciding that a save-as "target" is a
 * different file; treating the source itself as a target used to write new
 * bytes over the source while the live handle kept its OLD parsed offsets.
 */
export function resolvesToSameFile(a: string, b: string): boolean {
  if (a === b) return true;
  try {
    const left = isDeno()
      ? (Deno.statSync(a) as unknown as FileIdentity)
      : (getNodeFsSync()?.statSync(a) as FileIdentity | undefined);
    const right = isDeno()
      ? (Deno.statSync(b) as unknown as FileIdentity)
      : (getNodeFsSync()?.statSync(b) as FileIdentity | undefined);
    if (left === undefined || right === undefined) return false;
    const inode = left.ino;
    if (typeof inode !== "number" || inode === 0) return false;
    return inode === right.ino && (left.dev ?? 0) === (right.dev ?? 0);
  } catch {
    return false;
  }
}

type FileIdentity = { dev?: number | null; ino?: number | null };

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
