import type { Picture, PictureType } from "../types.ts";
import { withAudioFileSaveToFile } from "../simple/with-audio-file.ts";
import { editInTurn } from "../utils/save-destinations.ts";
import { replaceAudioFilePictureByType } from "../taglib/audio-file-surface.ts";
import {
  readFileData,
  readPath,
  requireFileIdentity,
  resolveAbsolutePath,
} from "../utils/file.ts";
import { writeFileData } from "../utils/write.ts";
import { detectMimeType } from "./mime-detection.ts";
import { basename } from "../utils/path.ts";
import type { AudioFile } from "../taglib/audio-file-interface.ts";

type PictureImport = {
  type: PictureType;
  mimeType?: string | undefined;
  description?: string | undefined;
};

/**
 * Import cover art from an image file to an audio file
 *
 * Replaces all existing pictures with a single front cover from the image file.
 * The audio file is modified in place.
 *
 * @param audioPath - Path to the audio file to update
 * @param imagePath - Path to the image file to import
 * @param options - Import options
 * @returns Promise that resolves when the audio file is updated
 *
 * @example
 * ```typescript
 * // Replace cover art with a new image
 * await importCoverArt("song.mp3", "new-cover.jpg");
 * ```
 */
export async function importCoverArt(
  audioPath: string,
  imagePath: string,
  options: {
    mimeType?: string;
    description?: string;
  } = {},
): Promise<void> {
  const { mimeType, description = "Front Cover" } = options;
  await importPicture(
    audioPath,
    imagePath,
    { type: "FrontCover", description, mimeType },
    (audioFile, picture) => {
      audioFile.setPictures([picture]);
    },
  );
}

/**
 * Import a picture from file with specific type
 *
 * Adds or replaces a picture of the specified type in the audio file.
 * The audio file is modified in place.
 *
 * @param audioPath - Path to the audio file to update
 * @param imagePath - Path to the image file to import
 * @param type - Picture type to set
 * @param options - Import options
 * @returns Promise that resolves when the audio file is updated
 *
 * @example
 * ```typescript
 * // Add a back cover
 * await importPictureWithType(
 *   "song.mp3",
 *   "back-cover.jpg",
 *   PictureType.BackCover,
 *   { description: "Album back cover" }
 * );
 * ```
 */
export async function importPictureWithType(
  audioPath: string,
  imagePath: string,
  type: PictureType,
  options: {
    mimeType?: string;
    description?: string;
  } = {},
): Promise<void> {
  // Native targeted replace preserves untouched entries' native fields
  // (FLAC/Xiph geometry, depth, palette) instead of rebuilding from the
  // lossy public picture projection.
  await importPicture(
    audioPath,
    imagePath,
    { ...options, type },
    replaceAudioFilePictureByType,
  );
}

async function importPicture(
  audioPath: string,
  imagePath: string,
  { mimeType, type, description }: PictureImport,
  apply: (audioFile: AudioFile, picture: Picture) => void,
): Promise<void> {
  // Both are bound and noted before the first await, so neither can be swapped meanwhile.
  // The audio file may not be there yet: an edit asked for before can be making it.
  const boundAudio = resolveAbsolutePath(audioPath);
  const boundImage = resolveAbsolutePath(imagePath);
  const imageIdentity = requireFileIdentity(boundImage);
  await editInTurn([boundAudio], async (destination) => {
    const picture: Picture = {
      data: await readFileData(boundImage, imageIdentity),
      mimeType: detectMimeType(boundImage, mimeType),
      type,
      ...(description !== undefined ? { description } : {}),
    };
    await withAudioFileSaveToFile(
      boundAudio,
      (audioFile) => {
        apply(audioFile, picture);
      },
      destination,
    );
  });
}

/**
 * Load a picture from an image file
 *
 * @param imagePath - Path to the image file
 * @param type - Picture type (defaults to FrontCover)
 * @param options - Picture options
 * @returns Picture object ready to be applied to audio files
 *
 * @example
 * ```typescript
 * const frontCover = await loadPictureFromFile("cover.jpg");
 * const backCover = await loadPictureFromFile("back.png", PictureType.BackCover);
 *
 * const modifiedBuffer = await applyPictures("song.mp3", [frontCover, backCover]);
 * ```
 */
export async function loadPictureFromFile(
  imagePath: string,
  type: PictureType = "FrontCover",
  options: {
    mimeType?: string;
    description?: string;
  } = {},
): Promise<Picture<Uint8Array<ArrayBuffer>>> {
  const boundImage = resolveAbsolutePath(imagePath);
  const imageIdentity = requireFileIdentity(boundImage);
  const { data } = await readPath(boundImage, imageIdentity);
  const mimeType = detectMimeType(boundImage, options.mimeType);

  return {
    mimeType,
    data,
    type,
    description: options.description ?? basename(imagePath),
  };
}

/**
 * Save a picture to an image file
 *
 * @param picture - Picture object to save
 * @param imagePath - Path where the image should be saved
 * @returns Promise that resolves when the image is saved
 *
 * @example
 * ```typescript
 * const pictures = await readPictures("song.mp3");
 * for (const picture of pictures) {
 *   await savePictureToFile(picture, `export-${picture.type}.jpg`);
 * }
 * ```
 */
export async function savePictureToFile(
  picture: Picture,
  imagePath: string,
): Promise<void> {
  await writeFileData(resolveAbsolutePath(imagePath), picture.data);
}
