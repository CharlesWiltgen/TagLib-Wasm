import type { Picture, PictureType } from "../types.ts";
import { FileOperationError } from "../errors.ts";
import { withAudioFileSave } from "../simple/with-audio-file.ts";
import { replaceAudioFilePictureByType } from "../taglib/audio-file-surface.ts";
import {
  readFileData,
  requireFileIdentity,
  resolveAbsolutePath,
} from "../utils/file.ts";
import {
  FileIdentityChangedError,
  type FileIdentity,
} from "../utils/file-identity.ts";
import {
  captureExistingDestinationExpectation,
  publishExistingFile,
} from "../utils/publish.ts";
import { writeFileData } from "../utils/write.ts";
import { detectMimeType } from "./mime-detection.ts";
import { basename } from "../utils/path.ts";

/** Read the image source bound to the generation captured before the await. */
async function readImageSource(
  path: string,
  identity: FileIdentity,
): Promise<Uint8Array> {
  try {
    return await readFileData(path, identity);
  } catch (error) {
    if (error instanceof FileIdentityChangedError) {
      throw new FileOperationError(
        "read",
        `${path} changed while it was being read`,
        path,
        { cause: error },
      );
    }
    throw error;
  }
}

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
  // Bind both paths and capture BOTH generations before the first await so
  // neither the target nor the image source can be swapped mid-operation.
  const boundAudio = resolveAbsolutePath(audioPath);
  const boundImage = resolveAbsolutePath(imagePath);
  const identity = requireFileIdentity(boundAudio);
  const destinationExpectation = captureExistingDestinationExpectation(
    boundAudio,
    identity,
  );
  const imageIdentity = requireFileIdentity(boundImage);
  const imageData = await readImageSource(boundImage, imageIdentity);
  const mimeType = detectMimeType(boundImage, options.mimeType);

  const modifiedBuffer = await withAudioFileSave(
    boundAudio,
    (audioFile) => {
      audioFile.setPictures([
        {
          mimeType,
          data: imageData,
          type: "FrontCover",
          description: "Front Cover",
        },
      ]);
    },
    identity,
  );
  await publishExistingFile(boundAudio, modifiedBuffer, destinationExpectation);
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
  const boundAudio = resolveAbsolutePath(audioPath);
  const boundImage = resolveAbsolutePath(imagePath);
  const identity = requireFileIdentity(boundAudio);
  const destinationExpectation = captureExistingDestinationExpectation(
    boundAudio,
    identity,
  );
  const imageIdentity = requireFileIdentity(boundImage);
  const imageData = await readImageSource(boundImage, imageIdentity);
  const mimeType = detectMimeType(boundImage, options.mimeType);

  const picture: Picture = {
    mimeType,
    data: imageData,
    type,
    ...(options.description !== undefined
      ? { description: options.description }
      : {}),
  };

  const modifiedBuffer = await withAudioFileSave(
    boundAudio,
    (audioFile) => {
      // Native targeted replace preserves untouched entries' native fields
      // (FLAC/Xiph geometry, depth, palette) instead of rebuilding from the
      // lossy public picture projection.
      replaceAudioFilePictureByType(audioFile, picture);
    },
    identity,
  );
  await publishExistingFile(boundAudio, modifiedBuffer, destinationExpectation);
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
): Promise<Picture> {
  const boundImage = resolveAbsolutePath(imagePath);
  const imageIdentity = requireFileIdentity(boundImage);
  const data = await readImageSource(boundImage, imageIdentity);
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
