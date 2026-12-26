/**
 * Tag-surface methods for AudioFileImpl (taglib-saq6 split): pictures,
 * chapters, BWF, ratings, lyrics and ID3v2 frames. Kept as an intermediate
 * class so AudioFileImpl can focus on save/state.
 */

import {
  unsupportedOperation,
  invalidArgument,
} from "../errors/argument-error.ts";
import type {
  RawChapter,
  RawLyrics,
  RawPicture,
  WasmFileHandle,
} from "../wasm.ts";
import type { Picture, PictureList } from "../types.ts";
import { PICTURE_TYPE_NAMES, PICTURE_TYPE_VALUES } from "../types.ts";
import type { AudioFile } from "./audio-file-interface.ts";
import type { Chapter, SetChaptersOptions } from "../types/chapters.ts";
import type {
  EventTimingCodes,
  SynchronizedLyrics,
} from "../types/synchronized.ts";
import {
  toPublicEventTimingCodes,
  toPublicSynchronizedLyrics,
  toRawEventTimingCodes,
  toRawSynchronizedLyrics,
} from "./synchronized-frames.ts";
import type { BroadcastAudioExtension } from "../types/bwf.ts";
import * as bwf from "./audio-file-bwf.ts";
import type {
  Id3v2Frame,
  Id3v2FrameList,
  Rating,
  UnsyncedLyrics,
} from "../constants/complex-properties.ts";
import {
  assertFrameBodies,
  assertFrameId,
  assertId3v2Format,
  assertMp3,
  toPublicFrame,
} from "./id3v2-frames.ts";
import { SUPPORTED_FORMATS } from "../errors.ts";
import { normalized, type NormalizedRating } from "../utils/rating.ts";
import { isWriteBack } from "../utils/same-value.ts";
import { BaseAudioFileImpl } from "./audio-file-base.ts";
import { givenBytes } from "./byte-input.ts";
import {
  assertStorableString,
  assertWellFormedString,
} from "./string-input.ts";
import {
  chapterTimeMs,
  ID3_TIME_MAX_MS,
  mp4ChapterTimeMaxMs,
} from "./wire-time.ts";

/** Normalize to the documented 0..1 scale. */
function sanitizeRatingValue(value: number): number {
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

function sortChapters<T extends { startTimeMs: number }>(
  list: readonly T[],
): T[] {
  return [...list].sort((a, b) => a.startTimeMs - b.startTimeMs);
}

/**
 * What a file stores of `chapter`: never `source`, which says where it was read
 * from, and in an MP4 neither an ID nor an end.
 */
function storedChapter(
  { id, startTimeMs, endTimeMs, title = "" }: Chapter,
  isMp4: boolean,
) {
  return isMp4 ? { startTimeMs, title } : { id, startTimeMs, endTimeMs, title };
}

function inferEndTimeMs(
  sorted: readonly { startTimeMs: number; endTimeMs?: number }[],
  index: number,
  trackEndMs: number | undefined,
): number | undefined {
  const own = sorted[index].endTimeMs;
  if (own !== undefined) return own;
  const next = sorted[index + 1];
  return next ? next.startTimeMs : trackEndMs;
}

/**
 * Formats with no picture-capable tag. The public surface rejects a non-empty
 * write before either backend sees it, so Emscripten and WASI throw at the
 * same call and no picture write reaches the backend.
 */
const PICTURE_UNSUPPORTED_FORMATS: Readonly<Record<string, true>> = {
  MOD: true,
  S3M: true,
  IT: true,
  XM: true,
  SHN: true,
};
const PICTURE_FORMATS = SUPPORTED_FORMATS.filter(
  (format) => !Object.hasOwn(PICTURE_UNSUPPORTED_FORMATS, format),
);

function assertPicturesSupported(format: string): void {
  if (!Object.hasOwn(PICTURE_UNSUPPORTED_FORMATS, format)) return;
  throw unsupportedOperation("pictures", format, PICTURE_FORMATS);
}

/** What the backends take for `picture`, once its values are found to be right. */
function rawPicture({
  mimeType,
  data,
  type,
  description = "",
}: Picture): RawPicture {
  assertStorableString(mimeType, "picture mime type");
  assertStorableString(description, "picture description");
  return {
    mimeType,
    data: givenBytes(data, "picture data"),
    type: PICTURE_TYPE_VALUES[type] ?? 0,
    description,
  };
}

/**
 * The same, for `handle`. A download that failed gives a picture without data, which
 * would replace the cover with none, so it is taken only where the file has it already.
 */
function givenPicture(handle: WasmFileHandle, picture: Picture): RawPicture {
  const raw = rawPicture(picture);
  const isHeld = () =>
    handle
      .getPictures()
      .some(({ type, data }) => type === raw.type && data.length === 0);
  if (raw.data.length > 0 || isHeld()) return raw;
  throw invalidArgument("picture data", "The picture has no data", {
    operation: "write",
  });
}

/** The formats in which a file has ratings (src/capi/taglib_rating_core.h). */
const RATING_FORMATS: readonly string[] = [
  "MP3",
  "AAC",
  "MP4",
  "FLAC",
  "OGG",
  "OPUS",
  "WAV",
  "AIFF",
  "DSF",
  "DSDIFF",
  "TTA",
];

const CHAPTER_STYLES: readonly unknown[] = ["quicktime", "nero", "both"];

function assertChapterStyle(style: unknown): void {
  if (style === undefined || CHAPTER_STYLES.includes(style)) return;
  throw invalidArgument(
    "mp4ChapterStyle",
    `mp4ChapterStyle is one of ${CHAPTER_STYLES.join(", ")}`,
    { operation: "write" },
  );
}

/** @internal Intermediate base; use AudioFileImpl. */
export abstract class AudioFileSurface extends BaseAudioFileImpl {
  getPictures(): PictureList {
    const picturesArray = this.handle.getPictures();
    return picturesArray.map((pic) => ({
      mimeType: pic.mimeType,
      data: pic.data,
      type: PICTURE_TYPE_NAMES[pic.type] ?? "Other",
      ...(pic.description !== undefined
        ? { description: pic.description }
        : {}),
    }));
  }

  setPictures(pictures: Picture[]): void {
    // An empty list is a clear, not a storage request: every format accepts it.
    if (pictures.length === 0) return this.removePictures();
    assertPicturesSupported(this.getFormat());
    // The C++ decides whether this is an edit (taglib-mfmy.80).
    this.handle.setPictures(
      pictures.map((picture) => givenPicture(this.handle, picture)),
    );
  }

  addPicture(picture: Picture): void {
    assertPicturesSupported(this.getFormat());
    this.handle.addPicture(givenPicture(this.handle, picture));
  }

  /**
   * Replace only the pictures whose type matches `picture` through the native
   * picture collection, keeping every other native picture entry untouched.
   */
  replacePictureByType(picture: Picture): void {
    assertPicturesSupported(this.getFormat());
    this.handle.replacePictureByType(givenPicture(this.handle, picture));
  }

  removePictures(): void {
    this.handle.removePictures();
  }

  getChapters(): Chapter[] {
    const sorted = sortChapters(this.handle.getChapters());
    const trackEndMs = this.audioProperties()?.durationMs;
    return sorted.map((c, i) => {
      const endTimeMs = inferEndTimeMs(sorted, i, trackEndMs);
      return {
        startTimeMs: c.startTimeMs,
        ...(endTimeMs !== undefined ? { endTimeMs } : {}),
        // An empty title reads back as absent. An empty ID does not: it is
        // what tells setChapters() which chapter this is.
        ...(c.title ? { title: c.title } : {}),
        ...(c.id !== undefined ? { id: c.id } : {}),
        ...(c.source !== undefined
          ? { source: c.source as Exclude<Chapter["source"], undefined> }
          : {}),
      };
    });
  }

  setChapters(chapters: Chapter[], options?: SetChaptersOptions): void {
    const fmt = this.getFormat();
    // ADTS/raw AAC carries ID3v2 CHAP frames too (TagLib parses it through
    // MPEG::File), so "AAC" is admitted alongside "MP3" — the twin of the
    // assertMp3 widening in src/taglib/id3v2-frames.ts (taglib-v4n).
    if (fmt !== "MP3" && fmt !== "AAC" && fmt !== "MP4") {
      throw unsupportedOperation("setChapters", fmt, ["MP3", "AAC", "MP4"]);
    }
    assertChapterStyle(options?.mp4ChapterStyle);
    for (const chapter of chapters) {
      if (chapter.title !== undefined) {
        assertStorableString(chapter.title, "chapter title");
      }
      if (chapter.id !== undefined) {
        assertStorableString(chapter.id, "chapter id");
      }
    }
    // A named style asks for a conversion, also of unchanged chapters.
    const converts = fmt === "MP4" && options?.mp4ChapterStyle !== undefined;
    const stored = (list: readonly Chapter[]) =>
      sortChapters(list).map((c) => storedChapter(c, fmt === "MP4"));
    if (
      !converts &&
      isWriteBack(stored(chapters), () => stored(this.getChapters()))
    ) {
      return;
    }
    const style = options?.mp4ChapterStyle ?? "quicktime";
    const maxTimeMs =
      fmt === "MP4" ? mp4ChapterTimeMaxMs(style) : ID3_TIME_MAX_MS;
    const normalized = chapters.map((chapter) => ({
      ...chapter,
      startTimeMs: chapterTimeMs(chapter.startTimeMs, maxTimeMs, "startTimeMs"),
      ...(chapter.endTimeMs !== undefined
        ? {
            endTimeMs: chapterTimeMs(chapter.endTimeMs, maxTimeMs, "endTimeMs"),
          }
        : {}),
    }));
    const sorted = sortChapters(normalized);
    const rawTrackEndMs = this.audioProperties()?.durationMs;
    const trackEndMs =
      rawTrackEndMs === undefined
        ? undefined
        : chapterTimeMs(rawTrackEndMs, maxTimeMs, "track duration");
    // Stamp the target container on each chapter so the live handle reports
    // the requested chapter source.
    const source = fmt === "MP4" ? style : "id3";
    const raw: RawChapter[] = sorted.map((c, i) => ({
      ...(c.id !== undefined ? { id: c.id } : {}),
      startTimeMs: c.startTimeMs,
      endTimeMs: chapterTimeMs(
        inferEndTimeMs(sorted, i, trackEndMs) ?? c.startTimeMs,
        maxTimeMs,
        "endTimeMs",
      ),
      ...(c.title !== undefined ? { title: c.title } : {}),
      source,
    }));
    this.handle.setChapters(raw, style);
  }

  getSynchronizedLyrics(): SynchronizedLyrics[] {
    assertMp3(this.getFormat(), "getSynchronizedLyrics");
    return this.handle.getSynchronizedLyrics().map(toPublicSynchronizedLyrics);
  }

  setSynchronizedLyrics(lyrics: SynchronizedLyrics[]): void {
    assertMp3(this.getFormat(), "setSynchronizedLyrics");
    if (lyrics.length === 0) return this.removeId3v2Frames("SYLT");
    for (const entry of lyrics) {
      assertWellFormedString(entry.language, "synchronized lyrics language");
      if (entry.description !== undefined) {
        assertStorableString(
          entry.description,
          "synchronized lyrics description",
        );
      }
      for (const line of entry.lines) {
        assertStorableString(line.text, "synchronized lyrics line text");
      }
    }
    if (isWriteBack(lyrics, () => this.getSynchronizedLyrics())) return;
    this.handle.setSynchronizedLyrics(lyrics.map(toRawSynchronizedLyrics));
  }

  getEventTimingCodes(): EventTimingCodes | null {
    assertMp3(this.getFormat(), "getEventTimingCodes");
    const raw = this.handle.getEventTimingCodes();
    return raw === undefined ? null : toPublicEventTimingCodes(raw);
  }

  setEventTimingCodes(codes: EventTimingCodes | null): void {
    assertMp3(this.getFormat(), "setEventTimingCodes");
    if (codes === null) return this.removeId3v2Frames("ETCO");
    if (isWriteBack(codes, () => this.getEventTimingCodes() ?? undefined)) {
      return;
    }
    this.handle.setEventTimingCodes(toRawEventTimingCodes(codes));
  }

  getBext(): BroadcastAudioExtension | undefined {
    return bwf.getBext(this.handle);
  }

  setBext(bext: BroadcastAudioExtension): void {
    if (isWriteBack(bext, () => this.getBext())) return;
    bwf.setBext(this.handle, this.getFormat(), bext);
  }

  getBextData(): Uint8Array<ArrayBuffer> | undefined {
    return bwf.getBextData(this.handle);
  }

  setBextData(data: Uint8Array | null): void {
    bwf.setBextData(this.handle, this.getFormat(), data);
  }

  getIxml(): string | undefined {
    return bwf.getIxml(this.handle);
  }

  setIxml(data: string | null): void {
    bwf.setIxml(this.handle, this.getFormat(), data);
  }

  getRatings(): Rating[] {
    return this.handle
      .getRatings()
      .map((r: { rating: number; email: string; counter: number }) => ({
        rating: r.rating,
        ...(r.email !== undefined && r.email !== "" ? { email: r.email } : {}),
        // 0 must read back as ABSENT (old `r.counter || undefined` contract).
        ...(r.counter !== 0 ? { counter: r.counter } : {}),
      }));
  }

  setRatings(ratings: Rating[]): void {
    const format = this.getFormat();
    if (ratings.length > 0 && !RATING_FORMATS.includes(format)) {
      throw unsupportedOperation("setRatings", format, RATING_FORMATS);
    }
    for (const r of ratings) {
      if (typeof (r.rating as unknown) !== "number" || Number.isNaN(r.rating)) {
        throw invalidArgument("rating", "A rating is a number from 0 to 1", {
          operation: "write",
        });
      }
      if (r.email !== undefined) {
        assertStorableString(r.email, "rating email");
      }
      if (
        r.counter !== undefined &&
        (!Number.isInteger(r.counter) ||
          r.counter < 0 ||
          r.counter > 0xffffffff)
      ) {
        throw invalidArgument(
          "counter",
          `A rating counter is a whole number from 0 to 4294967295, not ${r.counter}`,
          { operation: "write" },
        );
      }
    }
    const unchanged =
      ratings.length === 0
        ? !this.handle.holds("ratings")
        : isWriteBack(ratings, () => this.getRatings());
    if (unchanged) return;
    this.handle.setRatings(
      ratings.map((r) => ({
        rating: sanitizeRatingValue(r.rating),
        email: r.email ?? "",
        counter: r.counter ?? 0,
      })),
    );
  }

  getLyrics(): UnsyncedLyrics[] {
    return this.handle.getLyrics().map((l: RawLyrics) => {
      const out: UnsyncedLyrics = { text: l.text };
      if (l.description) out.description = l.description;
      if (l.language) out.language = l.language;
      return out;
    });
  }

  setLyrics(lyrics: UnsyncedLyrics[]): void {
    const texts = (list: UnsyncedLyrics[]) => list.map(({ text }) => text);
    if (
      lyrics.length > 0 &&
      isWriteBack(texts(lyrics), () => texts(this.getLyrics()))
    ) {
      return;
    }
    for (const lyric of lyrics) {
      assertStorableString(lyric.text, "lyrics text");
      if (lyric.description !== undefined) {
        assertStorableString(lyric.description, "lyrics description");
      }
      if (lyric.language !== undefined) {
        assertStorableString(lyric.language, "lyrics language");
      }
    }
    // Lyrics are a property: the native layer compares them (ADR-012).
    this.handle.setLyrics(
      lyrics.map((l) => ({
        text: l.text,
        description: l.description ?? "",
        language: l.language ?? "",
      })),
    );
  }

  getRating(): NormalizedRating | undefined {
    const ratings = this.getRatings();
    return ratings.length > 0 ? normalized(ratings[0].rating) : undefined;
  }

  setRating(rating: number, email?: string): void {
    // getRating() shows one number of what can be several whole ratings.
    const [shown] = this.getRatings();
    const sameEmail = email === undefined || email === (shown?.email ?? "");
    if (sameEmail && isWriteBack<number>(rating, () => this.getRating()))
      return;
    this.setRatings([
      {
        rating,
        ...(email !== undefined ? { email } : {}),
        counter: 0,
      },
    ]);
  }

  getId3v2Frames(id?: string): Id3v2FrameList {
    assertId3v2Format(this.getFormat());
    if (id !== undefined) assertFrameId(id, "read");
    return this.handle.getId3v2Frames(id ?? "").map(toPublicFrame);
  }

  setId3v2Frames(id: string, data: Uint8Array[]): void {
    assertId3v2Format(this.getFormat());
    assertFrameId(id, "write");
    const bodies = data.map((body) => givenBytes(body, "frame data"));
    assertFrameBodies(id, bodies);
    if (bodies.length === 0) return this.removeId3v2Frames(id);
    const shown = () => this.getId3v2Frames(id).map((frame) => frame.data);
    if (isWriteBack(bodies, shown)) return;
    this.handle.setId3v2Frames(id, bodies);
  }

  removeId3v2Frames(id: string): void {
    assertId3v2Format(this.getFormat());
    assertFrameId(id, "remove");
    if (this.handle.getId3v2Frames(id).length === 0) return;
    this.handle.removeId3v2Frames(id);
  }

  hasId3Tags(): { v1: boolean; v2: boolean } {
    return this.handle.hasId3Tags();
  }

  stripId3Tags(opts?: { v1?: boolean; v2?: boolean }): void {
    const held = this.hasId3Tags();
    const v1 = held.v1 && (opts?.v1 ?? true);
    const v2 = held.v2 && (opts?.v2 ?? true);
    if (v1 || v2) this.handle.stripId3Tags({ v1, v2 });
  }
}

/** @internal Shared native targeted replacement used by picture utilities. */
export function replaceAudioFilePictureByType(
  audioFile: AudioFile,
  picture: Picture,
): void {
  (audioFile as unknown as AudioFileSurface).replacePictureByType(picture);
}
