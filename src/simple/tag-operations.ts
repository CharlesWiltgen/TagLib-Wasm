import { editInTurn } from "../utils/save-destinations.ts";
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
import { GENERAL_EXTENDED_PROPERTIES } from "../constants/general-extended-properties.ts";
import { canonicalPropertyKey } from "../constants/properties.ts";
import { invalidArgument } from "../errors/argument-error.ts";
import { isTagLibError, taglibError } from "../errors/base.ts";

import { BaseAudioFileImpl } from "../taglib/audio-file-base.ts";
import type { AudioFile } from "../taglib/audio-file-interface.ts";
import { carriesId3v2 } from "../taglib/id3v2-frames.ts";
import { mergeTagUpdates, readExtendedTag } from "../utils/tag-mapping.ts";
import { INTRINSIC_PROPERTIES } from "../utils/tag-mapping-shared.ts";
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
 * @throws {TagLibError} `INITIALIZATION` if the Wasm module cannot be started
 * @throws {TagLibError} `INVALID_FORMAT` if the file is damaged or no audio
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
  bytes: Uint8Array<ArrayBuffer>;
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
 * @returns The modified file, the fields it cannot store, and those left out
 * @throws {TagLibError} `PROPERTY_NOT_STORED`, in strict mode
 * @throws {TagLibError} `INITIALIZATION` if the Wasm module cannot be started
 * @throws {TagLibError} `INVALID_FORMAT` if the file is damaged or no audio
 * @throws {TagLibError} A code of the category `file` or `save` if the file cannot be read or saved
 */
export async function applyTags(
  file: AudioFileInput,
  tags: Partial<TagInput>,
  options?: PropertyWriteOptions,
): Promise<AppliedTags> {
  let result: TagWriteResult = { notStored: [], leftOut: [] };
  const bytes = await withAudioFileSave(bindPath(file), (audioFile) => {
    result = mergeTagUpdates(audioFile, tags, options);
  });
  return { bytes, ...result };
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
 * @returns The fields that the file cannot store, and those left out, once it is written
 * @throws {TagLibError} `PROPERTY_NOT_STORED`, in strict mode
 * @throws {TagLibError} A code of the category `file` or `save` if the file cannot be read or saved
 * @throws {TagLibError} `INITIALIZATION` if the Wasm module cannot be started
 * @throws {TagLibError} `INVALID_FORMAT` if the file is damaged or no audio
 * @throws {TagLibError} `ENVIRONMENT` if there is no file system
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

  let result: TagWriteResult = { notStored: [], leftOut: [] };
  const bound = resolveAbsolutePath(file);
  await editInTurn([bound], (destination) =>
    withAudioFileSaveToFile(
      bound,
      (audioFile) => {
        result = mergeTagUpdates(audioFile, tags, options);
      },
      destination,
    ),
  );
  return result;
}

/**
 * Reads audio properties (duration, bitrate, sample rate, channels) from an audio file.
 *
 * @param file - File path, Uint8Array, ArrayBuffer, or File object
 * @returns Audio codec properties for the file
 * @throws {TagLibError} `INITIALIZATION` if the Wasm module cannot be started
 * @throws {TagLibError} `INVALID_FORMAT` if the file is damaged or no audio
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
 * Checks whether the given input is an audio file that TagLib can read.
 *
 * @param file - File path, Uint8Array, ArrayBuffer, or File object
 * @returns `false` if the content is no audio, is damaged, or fits several formats
 * @throws {TagLibError} `INITIALIZATION` if the Wasm module cannot be started
 * @throws {TagLibError} A code of the category `file` if the file cannot be read
 */
export async function isValidAudioFile(file: AudioFileInput): Promise<boolean> {
  return (await readFormat(file)) !== undefined;
}

/**
 * Detects the audio format of a file.
 *
 * @param file - File path, Uint8Array, ArrayBuffer, or File object
 * @returns The detected `FileType`, or `undefined` if the content is no audio, is damaged,
 *   or fits several formats
 * @throws {TagLibError} `INITIALIZATION` if the Wasm module cannot be started
 * @throws {TagLibError} A code of the category `file` if the file cannot be read
 */
export async function readFormat(
  file: AudioFileInput,
): Promise<FileType | undefined> {
  const bound = bindPath(file);
  const taglib = await getTagLib();
  try {
    const audioFile = await taglib.open(bound);
    try {
      return audioFile.isValid() ? audioFile.getFormat() : undefined;
    } finally {
      audioFile.dispose();
    }
  } catch (error) {
    if (isTagLibError(error, "INVALID_FORMAT", "AMBIGUOUS_FORMAT")) {
      return undefined;
    }
    throw error;
  }
}

/**
 * Removes the ID3v2 frames whose content no property names: a TXXX without a
 * description, credits without a role or in text that cannot be decoded, and the
 * PRIV frames that keep an older field after an ID3v2.3 save (taglib_id3v23_text.h).
 */
function clearUnnamedId3v2Frames(audioFile: AudioFile): void {
  const ofTheAudio = audioFile
    .getId3v2Frames("TXXX")
    .map(({ data }) => data)
    .filter((data) =>
      INTRINSIC_PROPERTIES.includes(userTextName(data).toUpperCase()),
    );
  audioFile.setId3v2Frames("TXXX", ofTheAudio);
  for (const id of ["TIPL", "TMCL", "IPLS"]) audioFile.setId3v2Frames(id, []);
  const kept = audioFile.getId3v2Frames("PRIV").map(({ data }) => data);
  const ofOthers = kept.filter(
    (data) => !new TextDecoder().decode(data).startsWith("taglib-wasm:"),
  );
  if (ofOthers.length < kept.length) {
    audioFile.setId3v2Frames("PRIV", ofOthers);
  }
}

/** The name of an ID3v2 TXXX frame: its text up to the first zero, in its encoding. */
function userTextName(data: Uint8Array): string {
  const isBigEndian = data[0] === 2 || (data[0] === 1 && data[1] === 0xfe);
  const wide = isBigEndian ? "utf-16be" : "utf-16le";
  const encoding = ["latin1", wide, wide, "utf-8"][data[0]] ?? "latin1";
  return new TextDecoder(encoding).decode(data.subarray(1)).split("\0")[0];
}

/**
 * Removes the metadata this library handles from an audio file and returns the
 * stripped content. What the file says about its own audio stays, such as Apple's
 * gapless information (`iTunSMPB`), a FLAC's speaker layout and the undo data of mp3gain.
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
 * @throws {TagLibError} `INITIALIZATION` if the Wasm module cannot be started
 * @throws {TagLibError} `INVALID_FORMAT` if the file is damaged or no audio
 * @throws {TagLibError} A code of the category `file` or `save` if the file cannot be read or saved
 */
export async function clearTags(
  file: AudioFileInput,
): Promise<Uint8Array<ArrayBuffer>> {
  return withAudioFileSave(bindPath(file), (audioFile) => {
    // Clear every writable property, one without text included. An empty value
    // list removes the key on both backends, whose setProperties merges
    // (taglib-nc5). The basic fields and the totals are removed even when unnamed: a
    // read cannot name an encrypted title or an ID3v1 year of "0000", nor a total
    // that a number in an earlier tag contradicts.
    const cleared: PropertyMap = {};
    const { totalTracks, totalDiscs } = GENERAL_EXTENDED_PROPERTIES;
    for (const { key } of [
      ...Object.values(BASIC_PROPERTIES),
      totalTracks,
      totalDiscs,
    ]) {
      cleared[key] = [];
    }
    for (const key of BaseAudioFileImpl.storedPropertyKeys(audioFile)) {
      const isOfTheAudio = INTRINSIC_PROPERTIES.includes(
        canonicalPropertyKey(key),
      );
      if (!isOfTheAudio) cleared[key] = [];
    }
    audioFile.setProperties(cleared);
    if (carriesId3v2(audioFile.getFormat())) clearUnnamedId3v2Frames(audioFile);

    // Structured fields each have a dedicated accessor and never ride the text
    // PropertyMap. removePictures/setLyrics/setRatings are safe on any format;
    // setChapters throws on formats that can't hold them, so it is only called
    // when the getter reports something to clear.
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
    BaseAudioFileImpl.removeBlocks(audioFile);
  });
}
