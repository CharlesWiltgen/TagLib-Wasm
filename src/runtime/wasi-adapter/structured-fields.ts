/**
 * Structured-field readers over the live WASI read projection.
 *
 * The projection is generated from the live TagLib file, so these are plain
 * shape accessors; writes go straight to the live handle's `tl_live_apply_write`
 * verbs.
 */

import type {
  RawChapter,
  RawEventTimingCodes,
  RawLyrics,
  RawPicture,
  RawSynchronizedLyrics,
} from "../../wasm.ts";

/** Clone a projection value so callers never mutate the cached read state. */
function cloneReadValue<T>(value: T): T {
  if (value instanceof Uint8Array) {
    return new Uint8Array(value) as unknown as T;
  }
  if (Array.isArray(value)) return value.map(cloneReadValue) as T;
  if (value !== null && typeof value === "object") {
    const copy: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      copy[key] = cloneReadValue(entry);
    }
    return copy as T;
  }
  return value;
}

export function getPictures(
  tagData: Record<string, unknown> | null,
): RawPicture<Uint8Array<ArrayBuffer>>[] {
  return cloneReadValue(
    (tagData?.pictures as RawPicture<Uint8Array<ArrayBuffer>>[] | undefined) ??
      [],
  );
}

export function getChapters(
  tagData: Record<string, unknown> | null,
): RawChapter[] {
  return cloneReadValue((tagData?.chapters as RawChapter[] | undefined) ?? []);
}

export function getSynchronizedLyrics(
  tagData: Record<string, unknown> | null,
): RawSynchronizedLyrics[] {
  return cloneReadValue(
    (tagData?.synchronizedLyrics as RawSynchronizedLyrics[] | undefined) ?? [],
  );
}

export function getEventTimingCodes(
  tagData: Record<string, unknown> | null,
): RawEventTimingCodes | undefined {
  const value = tagData?.eventTimingCodes;
  return value === null || value === undefined
    ? undefined
    : cloneReadValue(value as RawEventTimingCodes);
}

export function getBextData(
  tagData: Record<string, unknown> | null,
): Uint8Array<ArrayBuffer> | undefined {
  const value = tagData?.bextData;
  return value instanceof Uint8Array ? new Uint8Array(value) : undefined;
}

export function getIxml(
  tagData: Record<string, unknown> | null,
): string | undefined {
  const value = tagData?.ixml;
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function hasId3Tags(tagData: Record<string, unknown> | null): {
  v1: boolean;
  v2: boolean;
} {
  const tags = tagData?.id3Tags as { v1?: boolean; v2?: boolean } | undefined;
  return { v1: tags?.v1 ?? false, v2: tags?.v2 ?? false };
}

export function getRatings(
  tagData: Record<string, unknown> | null,
): { rating: number; email: string; counter: number }[] {
  return cloneReadValue(
    (tagData?.ratings as
      | { rating: number; email: string; counter: number }[]
      | undefined) ?? [],
  );
}

export function getLyrics(
  tagData: Record<string, unknown> | null,
): RawLyrics[] {
  const value = tagData?.lyrics;
  if (value === undefined || value === null) return [];
  // A read surfaces lyrics as the "LYRICS" text property (a string, or a
  // string[] for multi-value); a write stores the same text list. Only the
  // text is representable via the PropertyMap, so description/language read
  // back empty (taglib-gq9).
  const entries = Array.isArray(value) ? value : [value];
  return entries.map((entry) =>
    typeof entry === "string"
      ? { text: entry, description: "", language: "" }
      : {
          text: (entry as RawLyrics)?.text ?? "",
          description: (entry as RawLyrics)?.description ?? "",
          language: (entry as RawLyrics)?.language ?? "",
        },
  );
}
