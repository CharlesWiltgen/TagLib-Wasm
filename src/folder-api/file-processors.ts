/**
 * File processing helpers for reading audio metadata
 */

import type { AudioFile, TagLib } from "../taglib.ts";
import type {
  AudioDynamics,
  AudioFileMetadata,
  AudioProperties,
} from "./types.ts";
import { mapPropertiesToExtendedTag } from "../utils/tag-mapping.ts";

export async function processBatch<Input, Result>(
  files: readonly Input[],
  processor: (file: Input) => Promise<Result>,
  concurrency: number,
): Promise<Result[]> {
  const results: Result[] = [];

  for (let i = 0; i < files.length; i += concurrency) {
    const chunk = files.slice(i, i + concurrency);
    const chunkResults = await Promise.all(
      chunk.map((file) => processor(file)),
    );
    results.push(...chunkResults);
  }

  return results;
}

/** ReplayGain/Apple Sound Check fields, or undefined when none are present. */
function readDynamics(audioFile: AudioFile): AudioDynamics | undefined {
  const dynamics: AudioDynamics = {};
  for (const field of [
    "replayGainTrackGain",
    "replayGainTrackPeak",
    "replayGainAlbumGain",
    "replayGainAlbumPeak",
  ] as const) {
    const value = audioFile.getProperty(field)?.[0];
    if (value !== undefined) dynamics[field] = value;
  }
  let appleSoundCheck = audioFile.getProperty("appleSoundCheck")?.[0];
  if (!appleSoundCheck && audioFile.isMP4()) {
    appleSoundCheck = audioFile.getMP4Item("----:com.apple.iTunes:iTunNORM");
  }
  if (appleSoundCheck) dynamics.appleSoundCheck = appleSoundCheck;
  return Object.keys(dynamics).length > 0 ? dynamics : undefined;
}

/** Audio properties when requested, else undefined. */
function readProperties(
  audioFile: AudioFile,
  includeProperties: boolean,
): AudioProperties | undefined {
  return includeProperties ? audioFile.audioProperties() : undefined;
}

/** Bump the shared counter and report, when both arguments are supplied. */
function reportProgress(
  processed: { count: number } | undefined,
  totalFound: number | undefined,
  onProgress:
    | ((processed: number, total: number, currentFile: string) => void)
    | undefined,
  filePath: string,
): void {
  if (processed === undefined || totalFound === undefined) return;
  onProgress?.(++processed.count, totalFound, filePath);
}

export async function processFileWithTagLib(
  filePath: string,
  taglib: TagLib,
  includeProperties: boolean,
  onProgress?: (processed: number, total: number, currentFile: string) => void,
  processed?: { count: number },
  totalFound?: number,
): Promise<AudioFileMetadata> {
  const audioFile = await taglib.open(filePath);
  try {
    const tags = mapPropertiesToExtendedTag(audioFile.properties());
    const properties = readProperties(audioFile, includeProperties);
    const dynamics = readDynamics(audioFile);
    const hasCoverArt = audioFile.getPictures().length > 0;
    reportProgress(processed, totalFound, onProgress, filePath);

    return {
      path: filePath,
      tags,
      ...(properties !== undefined ? { properties } : {}),
      hasCoverArt,
      ...(dynamics !== undefined ? { dynamics } : {}),
    };
  } finally {
    audioFile.dispose();
  }
}
