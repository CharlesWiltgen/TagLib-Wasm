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

export function getPictures(
  tagData: Record<string, unknown> | null,
): RawPicture[] {
  return (tagData?.pictures as RawPicture[] | undefined) ?? [];
}

export function getChapters(
  tagData: Record<string, unknown> | null,
): RawChapter[] {
  return (tagData?.chapters as RawChapter[] | undefined) ?? [];
}

export function getSynchronizedLyrics(
  tagData: Record<string, unknown> | null,
): RawSynchronizedLyrics[] {
  return (
    (tagData?.synchronizedLyrics as RawSynchronizedLyrics[] | undefined) ?? []
  );
}

export function getEventTimingCodes(
  tagData: Record<string, unknown> | null,
): RawEventTimingCodes | undefined {
  const value = tagData?.eventTimingCodes;
  return value === null || value === undefined
    ? undefined
    : (value as RawEventTimingCodes);
}

export function getBextData(
  tagData: Record<string, unknown> | null,
): Uint8Array | undefined {
  return (tagData?.bextData as Uint8Array | undefined) ?? undefined;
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
  return (
    (tagData?.ratings as
      | { rating: number; email: string; counter: number }[]
      | undefined) ?? []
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
