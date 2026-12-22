import type {
  AudioFileInput,
  AudioProperties,
  ExtendedTag,
  FileType,
  PropertyMap,
  PropertyWriteOptions,
  TagInput,
  TagWriteResult,
} from "../types.ts";
import { BASIC_PROPERTIES } from "../constants/basic-properties.ts";
import { invalidArgument } from "../errors/argument-error.ts";
import { taglibError } from "../errors/base.ts";

import { BaseAudioFileImpl } from "../taglib/audio-file-base.ts";
import { carriesId3v2 } from "../taglib/id3v2-frames.ts";
import { mergeTagUpdates, readExtendedTag } from "../utils/tag-mapping.ts";
import { bindPath, resolveAbsolutePath } from "../utils/file.ts";
import { getTagLib } from "./config.ts";
import {
  withAudioFile,
  withAudioFileSave,
  withAudioFileSaveToFile,
} from "./with-audio-file.ts";

/**
 * Reads all metadata tags from an audio file.
 *
 * @param file - File path, Uint8Array, ArrayBuffer, or File object
 * @param options - Read options; `includeProperties` (wire keys) surfaces raw
 *   values in `extraProperties` (taglib-3s1f)
 * @returns Parsed tag fields including extended metadata from the audio file
 * @throws {TagLibInitializationError} If the Wasm module fails to initialize
 * @throws {InvalidFormatError} If the file is corrupted or in an unsupported format
 */
export async function readTags(
  file: AudioFileInput,
  options: { includeProperties?: string[] } = {},
): Promise<ExtendedTag> {
  return withAudioFile(bindPath(file), (audioFile) =>
    readExtendedTag(audioFile, options.includeProperties),
  );
}

/** The edited file of {@link applyTags}, and what it could not take. */
export interface AppliedTags extends TagWriteResult {
  /** The whole audio file with the updated tags. */
  bytes: Uint8Array;
}

/**
 * Applies metadata tag changes to an audio file and returns the modified content as a buffer.
 *
 * The input is read, never written: a path is only where the bytes come from,
 * so the file on disk is left untouched. Use {@link applyTagsToFile} for an
 * in-place update.
 *
 * The update is a property edit (`setProperties`): only the fields it names
 * change. On MP4 a typed or binary freeform atom (an Apple-mean integer
 * `BARCODE`) survives it; `removeMP4Item()` removes one.
 *
 * @param file - File path, Uint8Array, ArrayBuffer, or File object
 * @param tags - Partial tag fields to merge with existing metadata
 * @param options - `strict`: throw instead when a field cannot be stored
 * @returns The modified file, and the fields it cannot store
 * @throws {TagLibError} `PROPERTY_NOT_STORED`, in strict mode
 * @throws {TagLibInitializationError} If the Wasm module fails to initialize
 * @throws {InvalidFormatError} If the file is corrupted or in an unsupported format
 * @throws {FileOperationError} If saving the modified metadata fails
 */
export async function applyTags(
  file: AudioFileInput,
  tags: Partial<TagInput>,
  options?: PropertyWriteOptions,
): Promise<AppliedTags> {
  let notStored: string[] = [];
  const bytes = await withAudioFileSave(bindPath(file), (audioFile) => {
    notStored = mergeTagUpdates(audioFile, tags, options);
  });
  return { bytes, notStored };
}

/**
 * Writes metadata tag changes directly to an audio file on disk.
 *
 * The update is a property edit (`setProperties`): only the fields it names
 * change, and on MP4 a typed or binary freeform atom survives it.
 *
 * @param file - File path string; the file is updated in place
 * @param tags - Partial tag fields to merge with existing metadata
 * @param options - `strict`: throw instead, and leave the file, when a field
 *   cannot be stored
 * @returns The fields that the file cannot store, once it has been written
 * @throws {TagLibError} `PROPERTY_NOT_STORED`, in strict mode
 * @throws {FileOperationError} If a non-string input is provided, saving fails, or the file write fails
 * @throws {TagLibInitializationError} If the Wasm module fails to initialize
 * @throws {InvalidFormatError} If the file is corrupted or in an unsupported format
 * @throws {EnvironmentError} If the runtime does not support filesystem write access
 */
export async function applyTagsToFile(
  file: string,
  tags: Partial<TagInput>,
  options?: PropertyWriteOptions,
): Promise<TagWriteResult> {
  if (typeof file !== "string") {
    throw invalidArgument(
      "file",
      "applyTagsToFile() takes the path of a file. Use applyTags() for data",
      { operation: "applyTagsToFile" },
    );
  }

  let notStored: string[] = [];
  await withAudioFileSaveToFile(resolveAbsolutePath(file), (audioFile) => {
    notStored = mergeTagUpdates(audioFile, tags, options);
  });
  return { notStored };
}

/**
 * Reads audio properties (duration, bitrate, sample rate, channels) from an audio file.
 *
 * @param file - File path, Uint8Array, ArrayBuffer, or File object
 * @returns Audio codec properties for the file
 * @throws {TagLibInitializationError} If the Wasm module fails to initialize
 * @throws {InvalidFormatError} If the file is corrupted or in an unsupported format
 * @throws {MetadataError} If the file does not contain valid audio property data
 */
export async function readProperties(
  file: AudioFileInput,
): Promise<AudioProperties> {
  return withAudioFile(bindPath(file), (audioFile) => {
    const props = audioFile.audioProperties();
    if (!props) {
      throw taglibError(
        "INVALID_FORMAT",
        "It has no audio properties, so it may hold no audio",
        {},
        { operation: "readProperties" },
      );
    }
    return props;
  });
}

/**
 * Checks whether the given input is a valid, readable audio file.
 *
 * @param file - File path, Uint8Array, ArrayBuffer, or File object
 * @returns `true` if the file is valid and recognized by TagLib; `false` otherwise
 */
export async function isValidAudioFile(file: AudioFileInput): Promise<boolean> {
  try {
    const bound = bindPath(file);
    const taglib = await getTagLib();
    const audioFile = await taglib.open(bound);
    try {
      return audioFile.isValid();
    } finally {
      audioFile.dispose();
    }
  } catch {
    return false;
  }
}

/**
 * Detects the audio format of a file.
 *
 * @param file - File path, Uint8Array, ArrayBuffer, or File object
 * @returns The detected `FileType`, or `undefined` if the format cannot be determined
 * @throws {TagLibInitializationError} If the Wasm module fails to initialize
 */
export async function readFormat(
  file: AudioFileInput,
): Promise<FileType | undefined> {
  const bound = bindPath(file);
  const taglib = await getTagLib();
  const audioFile = await taglib.open(bound);
  try {
    if (!audioFile.isValid()) {
      return undefined;
    }
    return audioFile.getFormat();
  } finally {
    audioFile.dispose();
  }
}

/**
 * Data that the audio needs to play as it should is a property of the audio, not
 * metadata (owner decision, 2026-12-20): the silence to skip for gapless playback,
 * which Apple stores as text or in an ID3v2 comment, and the speaker layout that the
 * FLAC tools store.
 */
const INTRINSIC_PROPERTIES: readonly string[] = [
  "ITUNSMPB",
  "COMMENT:ITUNSMPB",
  "WAVEFORMATEXTENSIBLE_CHANNEL_MASK",
];

/** A text frame with the name of Apple's gapless information, also in UTF-16. */
const ITUNSMPB = /^.(?:ÿþ|þÿ)?\0?i\0?T\0?u\0?n\0?S\0?M\0?P\0?B/is;

/**
 * Removes the metadata this library handles from an audio file and returns the
 * stripped content. Data that the audio needs to play as it should stays: Apple's
 * gapless information (`iTunSMPB`) and a FLAC's speaker layout.
 *
 * The input is read, never written: a path is only where the bytes come from,
 * so the file on disk is left untouched.
 *
 * Fields that only other programs understand, and what cannot be read, can stay;
 * remove those with `removeId3v2Frames()`, `removeMP4Item()` or
 * `setMP4FreeformItems()`.
 *
 * @param file - File path, Uint8Array, ArrayBuffer, or File object
 * @returns Modified audio file contents with all tags and pictures cleared
 * @throws {TagLibInitializationError} If the Wasm module fails to initialize
 * @throws {InvalidFormatError} If the file is corrupted or in an unsupported format
 * @throws {FileOperationError} If saving the modified metadata fails
 */
export async function clearTags(file: AudioFileInput): Promise<Uint8Array> {
  return withAudioFileSave(bindPath(file), (audioFile) => {
    // Clear every writable property, one without text included. An empty value
    // list removes the key on both backends, whose setProperties merges
    // (taglib-nc5). The basic fields are removed even when unnamed: a read
    // cannot name an encrypted title or an ID3v1 year of "0000".
    const cleared: PropertyMap = {};
    for (const { key } of Object.values(BASIC_PROPERTIES)) cleared[key] = [];
    for (const key of BaseAudioFileImpl.storedPropertyKeys(audioFile)) {
      if (!INTRINSIC_PROPERTIES.includes(key)) cleared[key] = [];
    }
    audioFile.setProperties(cleared);
    // A TXXX without a description states no property, so none names it.
    if (carriesId3v2(audioFile.getFormat())) {
      const gapless = audioFile
        .getId3v2Frames("TXXX")
        .map(({ data }) => data)
        .filter((data) =>
          ITUNSMPB.test(new TextDecoder("latin1").decode(data)),
        );
      audioFile.setId3v2Frames("TXXX", gapless);
    }

    // Structured fields each have a dedicated accessor and never ride the text
    // PropertyMap. removePictures/setLyrics/setRatings are safe on any format;
    // setChapters/setBextData/setIxml throw on formats that can't hold them, so
    // only call those when the getter reports something to clear.
    audioFile.removePictures();
    audioFile.setLyrics([]);
    audioFile.setRatings([]);
    if (audioFile.getChapters().length > 0) audioFile.setChapters([]);
    // SYLT/ETCO are ID3v2-only; their accessors throw on other formats.
    const format = audioFile.getFormat();
    if (format === "MP3" || format === "AAC") {
      if (audioFile.getSynchronizedLyrics().length > 0)
        audioFile.setSynchronizedLyrics([]);
      if (audioFile.getEventTimingCodes() !== null)
        audioFile.setEventTimingCodes(null);
    }
    if (audioFile.getBextData() !== undefined) audioFile.setBextData(null);
    if (audioFile.getIxml() !== undefined) audioFile.setIxml(null);
  });
}
