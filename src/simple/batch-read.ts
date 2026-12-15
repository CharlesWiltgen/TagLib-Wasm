/**
 * Batch read operations (taglib-hjkn split): tags, properties, and complete
 * metadata, with the shared concurrency/error/progress driver.
 */

import type { AudioFile, TagLib } from "../taglib.ts";
import type { AudioDynamics } from "../folder-api/types.ts";
import type { AudioFileInput, AudioProperties, ExtendedTag } from "../types.ts";
import { isNamedAudioInput } from "../types/audio-formats.ts";
import { InvalidFormatError } from "../errors.ts";
import { bindPath, bindPathSafely } from "../utils/file.ts";
import { readExtendedTag } from "../utils/tag-mapping.ts";
import { getTagLib } from "./config.ts";
import type { BatchItem, BatchOptions, BatchResult } from "./batch-types.ts";

/** The display path for a batch item: path, File name, or buffer-N. */
function fileNameFor(file: AudioFileInput, index: number): string {
  if (typeof file === "string") return file;
  if (file instanceof File) return file.name;
  if (isNamedAudioInput(file)) return file.name;
  return `buffer-${index}`;
}

type BoundBatchFile =
  | { readonly fileName: string; readonly file: AudioFileInput }
  | { readonly fileName: string; readonly error: Error };

/** Open, validate, and process one file; the error item is the catch result. */
async function processBatchFile<T>(
  bound: BoundBatchFile,
  taglib: TagLib,
  processor: (audioFile: AudioFile) => T,
  continueOnError: boolean,
): Promise<BatchItem<T>> {
  const { fileName } = bound;
  try {
    if ("error" in bound) throw bound.error;
    const audioFile = await taglib.open(bound.file);
    try {
      if (!audioFile.isValid()) {
        throw new InvalidFormatError(
          "File may be corrupted or in an unsupported format",
        );
      }
      return { status: "ok", path: fileName, data: processor(audioFile) };
    } finally {
      audioFile.dispose();
    }
  } catch (error) {
    const err = error instanceof Error ? error : new Error(String(error));
    if (!continueOnError) throw err;
    return { status: "error", path: fileName, error: err };
  }
}

async function executeBatch<T>(
  files: AudioFileInput[],
  options: BatchOptions,
  processor: (audioFile: AudioFile) => T,
): Promise<BatchResult<T>> {
  if (files.length === 0) return { items: [], duration: 0 };
  const startTime = Date.now();
  const {
    concurrency = 4,
    continueOnError = true,
    onProgress,
    signal,
  } = options;
  const items: BatchItem<T>[] = [];
  // Bind every string path before initialization (the first await), keeping
  // each file's original display spelling for results and progress. A binding
  // failure becomes that input's error, never a whole-batch rejection.
  const bound: BoundBatchFile[] = files.map((file, index) => {
    const fileName = fileNameFor(file, index);
    const binding = bindPathSafely(file);
    return "error" in binding
      ? { fileName, error: binding.error }
      : { fileName, file: binding.bound };
  });
  const taglib = await getTagLib();
  let processed = 0;
  const total = bound.length;

  for (let i = 0; i < bound.length; i += concurrency) {
    signal?.throwIfAborted();
    const chunk = bound.slice(i, i + concurrency);
    await Promise.all(
      chunk.map(async (entry, idx) => {
        const item = await processBatchFile(
          entry,
          taglib,
          processor,
          continueOnError,
        );
        items[i + idx] = item;
        processed++;
        onProgress?.(processed, total, item.path);
      }),
    );
  }
  return { items, duration: Date.now() - startTime };
}

/**
 * Read tags from multiple files with configurable concurrency.
 *
 * @param files - Array of file paths, Uint8Arrays, ArrayBuffers, File objects, or NamedAudioInputs.
 * @param options - Batch processing options (concurrency, error handling, progress).
 * @returns Batch result containing a `BatchItem` per file and total duration in ms.
 * @throws If `continueOnError` is `false` and any file fails to process.
 */
export async function readTagsBatch(
  files: AudioFileInput[],
  options: BatchOptions = {},
): Promise<BatchResult<ExtendedTag>> {
  return executeBatch(files, options, (audioFile) =>
    readExtendedTag(audioFile, options.includeProperties),
  );
}

/**
 * Read audio properties from multiple files with configurable concurrency.
 *
 * @param files - Array of file paths, Uint8Arrays, ArrayBuffers, File objects, or NamedAudioInputs.
 * @param options - Batch processing options (concurrency, error handling, progress).
 * @returns Batch result containing a `BatchItem` per file and total duration in ms.
 * @throws If `continueOnError` is `false` and any file fails to process.
 */
export async function readPropertiesBatch(
  files: AudioFileInput[],
  options: BatchOptions = {},
): Promise<BatchResult<AudioProperties | undefined>> {
  return executeBatch(files, options, (audioFile) =>
    audioFile.audioProperties(),
  );
}

/** Complete metadata for a single audio file including tags, properties, cover art presence, and audio dynamics. */
export interface FileMetadata {
  tags: ExtendedTag;
  properties: AudioProperties | undefined;
  hasCoverArt: boolean;
  dynamics?: AudioDynamics;
}

function extractDynamics(audioFile: AudioFile): AudioDynamics | undefined {
  const dynamics: Record<string, string> = {};
  const fields = [
    "replayGainTrackGain",
    "replayGainTrackPeak",
    "replayGainAlbumGain",
    "replayGainAlbumPeak",
  ];
  for (const field of fields) {
    const val = audioFile.getProperty(field)?.[0];
    if (val !== undefined) dynamics[field] = val;
  }
  let appleSoundCheck = audioFile.getProperty("appleSoundCheck")?.[0];
  if (!appleSoundCheck && audioFile.isMP4()) {
    appleSoundCheck = audioFile.getMP4Item("----:com.apple.iTunes:iTunNORM");
  }
  if (appleSoundCheck) dynamics.appleSoundCheck = appleSoundCheck;
  return Object.keys(dynamics).length > 0 ? dynamics : undefined;
}

/**
 * Read complete metadata (tags, properties, cover art, dynamics) from a single file.
 *
 * @param file - A file path, Uint8Array, ArrayBuffer, File object, or NamedAudioInput.
 * @param options - Read options; `includeProperties` (wire keys) surfaces raw
 *   values in `tags.extraProperties` (taglib-3s1f).
 * @returns The file's complete metadata.
 * @throws `InvalidFormatError` if the file is corrupted or in an unsupported format.
 */
export async function readMetadata(
  file: AudioFileInput,
  options: { includeProperties?: string[] } = {},
): Promise<FileMetadata> {
  const bound = bindPath(file);
  const taglib = await getTagLib();
  const audioFile = await taglib.open(bound);
  try {
    if (!audioFile.isValid()) {
      let name: string;
      if (typeof file === "string") {
        name = file;
      } else if (file instanceof File) {
        name = file.name;
      } else if (isNamedAudioInput(file)) {
        name = file.name;
      } else {
        name = `buffer (${file.byteLength} bytes)`;
      }
      throw new InvalidFormatError(
        `File may be corrupted or in an unsupported format. File: ${name}`,
      );
    }
    const dynamics = extractDynamics(audioFile);
    return {
      tags: readExtendedTag(audioFile, options.includeProperties),
      properties: audioFile.audioProperties(),
      hasCoverArt: audioFile.getPictures().length > 0,
      ...(dynamics !== undefined ? { dynamics } : {}),
    };
  } finally {
    audioFile.dispose();
  }
}

/**
 * Read complete metadata from multiple files with configurable concurrency.
 *
 * @param files - Array of file paths, Uint8Arrays, ArrayBuffers, File objects, or NamedAudioInputs.
 * @param options - Batch processing options (concurrency, error handling, progress).
 * @returns Batch result containing a `BatchItem` per file and total duration in ms.
 * @throws If `continueOnError` is `false` and any file fails to process.
 */
export async function readMetadataBatch(
  files: AudioFileInput[],
  options: BatchOptions = {},
): Promise<BatchResult<FileMetadata>> {
  return executeBatch(files, options, (audioFile) => {
    const dynamics = extractDynamics(audioFile);
    return {
      tags: readExtendedTag(audioFile, options.includeProperties),
      properties: audioFile.audioProperties(),
      hasCoverArt: audioFile.getPictures().length > 0,
      ...(dynamics !== undefined ? { dynamics } : {}),
    };
  });
}
