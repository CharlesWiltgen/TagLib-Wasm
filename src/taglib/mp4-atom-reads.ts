/**
 * Native-atom reads over the atom-edit log (ADR-010 decision 8).
 *
 * `tag()` reads the standard atoms themselves, never the property map, so a
 * freeform twin alone does not provision a title. `getMP4Item` needs exact
 * atom existence; `getLyrics` overlays a pending `©lyr` edit.
 *
 * Values come from the property slot; `_mp4Items` decides existence (see
 * `mp4-atom-snapshot.ts` for the Task 3 precondition).
 */

import type { RawLyrics } from "../wasm.ts";
import { fromTagLibKey } from "../constants/properties.ts";
import { parseLeadingInt } from "../utils/mirror-fields.ts";
import { renderItemValue } from "./mp4-item-render.ts";
import {
  decodeText,
  standardAtomExists,
  storedSlot,
} from "./mp4-atom-snapshot.ts";
import type { AtomEditLog } from "./mp4-atom-edits.ts";

/** The native value an atom has after the pending edits, if it exists. */
function liveAtomValue(
  atom: string,
  property: string,
  tagData: Record<string, unknown> | null,
  log: AtomEditLog,
): string | undefined {
  const edit = log.get(atom);
  if (edit !== undefined) {
    return edit.values.length === 0 ? undefined : renderItemValue(atom, edit);
  }
  const field = fromTagLibKey(property);
  if (!standardAtomExists(tagData, log, atom, property, field)) {
    return undefined;
  }
  return storedSlot(tagData, property)[0] ?? "";
}

const BASIC_TEXT_ATOMS = [
  ["title", "©nam", "TITLE"],
  ["artist", "©ART", "ARTIST"],
  ["album", "©alb", "ALBUM"],
  ["comment", "©cmt", "COMMENT"],
  ["genre", "©gen", "GENRE"],
] as const;

/**
 * Keep the union's scalar projection (`_basicSurface`) in step with an atom
 * edit, so `tag()` reads the file as if the edit were applied. MP4 has one
 * tag, so the surface's entry for the field is exactly this atom's value.
 */
function overlaySurfaceField(
  next: Record<string, unknown>,
  field: string,
  value: string | undefined,
): void {
  const surface = next._basicSurface;
  if (typeof surface !== "object" || surface === null) return;
  const updated = { ...(surface as Record<string, unknown>) };
  if (value === undefined || value === "") delete updated[field];
  else updated[field] = value;
  next._basicSurface = updated;
}

/**
 * `tag()` reads the native typed atoms for its basic fields, not the property
 * map (ADR-010 decision 8): a freeform twin alone does not provision a title.
 *
 * Only a field whose own atom the log names or deletes is overlaid. Overlaying
 * every field whenever any edit is pending switched the read source for
 * unrelated fields: a lone freeform `ARTIST` twin read "y" when freshly
 * opened, "" after any other atom's edit, and "y" again after reopening (I2).
 */
function overlayBasicField(
  next: Record<string, unknown>,
  field: string,
  atom: string,
  property: string,
  tagData: Record<string, unknown> | null,
  log: AtomEditLog,
): void {
  const value = liveAtomValue(atom, property, tagData, log);
  if (value === undefined || value === "") delete next[field];
  else next[field] = value;
  overlaySurfaceField(next, field, value);
}

function overlayDate(
  next: Record<string, unknown>,
  tagData: Record<string, unknown> | null,
  log: AtomEditLog,
): void {
  const date = liveAtomValue("©day", "DATE", tagData, log);
  if (date === undefined || date === "") {
    delete next.date;
    delete next.year;
    return;
  }
  next.date = [date];
  const year = parseLeadingInt(date);
  if (year === undefined || year <= 0) delete next.year;
  else next.year = year;
}

function overlayTrack(
  next: Record<string, unknown>,
  tagData: Record<string, unknown> | null,
  log: AtomEditLog,
): void {
  const track = liveAtomValue("trkn", "TRACKNUMBER", tagData, log);
  if (track === undefined || track === "") {
    delete next.trackNumber;
    delete next.track;
    return;
  }
  next.trackNumber = [track];
  const number = parseLeadingInt(track);
  if (number === undefined) delete next.track;
  else next.track = number;
}

export function overlayBasicTagData(
  tagData: Record<string, unknown> | null,
  log: AtomEditLog,
): Record<string, unknown> {
  const next = { ...tagData };
  for (const [field, atom, property] of BASIC_TEXT_ATOMS) {
    if (log.has(atom)) {
      overlayBasicField(next, field, atom, property, tagData, log);
    }
  }
  if (log.has("©day")) overlayDate(next, tagData, log);
  if (log.has("trkn")) overlayTrack(next, tagData, log);
  return next;
}

/** `getLyrics` overlaid with a pending `©lyr` edit (ADR-010 decision 8). */
export function getLyrics(
  tagData: Record<string, unknown> | null,
  log: AtomEditLog,
): RawLyrics[] {
  const edit = log.get("©lyr");
  if (edit !== undefined) {
    return edit.values.length === 0
      ? []
      : [
          {
            text: decodeText(edit.values[0]),
            description: "",
            language: "",
          },
        ];
  }
  const value = tagData?.lyrics;
  if (value === undefined || value === null) return [];
  return (Array.isArray(value) ? value : [value]).map((entry) =>
    typeof entry === "string"
      ? { text: entry, description: "", language: "" }
      : {
          text: (entry as RawLyrics).text ?? "",
          description: (entry as RawLyrics).description ?? "",
          language: (entry as RawLyrics).language ?? "",
        },
  );
}
