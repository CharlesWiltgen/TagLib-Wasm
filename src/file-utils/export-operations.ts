import type { Picture, PictureType } from "../types.ts";
import { coverOf, readPictures } from "../simple/picture-operations.ts";
import { resolveAbsolutePath } from "../utils/file.ts";
import { writeFileData } from "../utils/write.ts";
import { generatePictureFilename } from "./mime-detection.ts";
import { joinPath as join } from "../utils/path.ts";

/** A picture that was written to an image file. */
export interface ExportedPicture {
  /** The image file, as the caller wrote it. */
  path: string;
  mimeType: string;
  type: PictureType;
  /** In bytes. */
  size: number;
}

async function exportPicture(
  audioPath: string,
  imagePath: string,
  choose: (pictures: readonly Picture[]) => Picture | undefined,
): Promise<ExportedPicture | undefined> {
  // Bind both paths before the first await: the working folder may change meanwhile.
  const boundAudio = resolveAbsolutePath(audioPath);
  const boundImage = resolveAbsolutePath(imagePath);
  const picture = choose(await readPictures(boundAudio));
  if (picture === undefined) return undefined;
  await writeFileData(boundImage, picture.data);
  const { mimeType, type, data } = picture;
  return { path: imagePath, mimeType, type, size: data.length };
}

/**
 * Export cover art from an audio file to an image file
 *
 * Extracts the primary cover art (front cover if available, otherwise first picture)
 * and saves it to the specified path.
 *
 * @param audioPath - Path to the audio file
 * @param imagePath - Path where the image should be saved
 * @returns What was written, or `undefined` when the file has no picture: then no image
 *   is written either
 *
 * @example
 * ```typescript
 * // Export cover art as JPEG
 * await exportCoverArt("album/track01.mp3", "album/cover.jpg");
 * ```
 */
export async function exportCoverArt(
  audioPath: string,
  imagePath: string,
): Promise<ExportedPicture | undefined> {
  return exportPicture(audioPath, imagePath, coverOf);
}

/**
 * Export a specific picture type from an audio file
 *
 * @param audioPath - Path to the audio file
 * @param imagePath - Path where the image should be saved
 * @param type - Picture type to export
 * @returns What was written, or `undefined` when the file has no picture of this type: then
 *   no image is written either
 *
 * @example
 * ```typescript
 * // Export back cover
 * await exportPictureByType(
 *   "album/track01.mp3",
 *   "album/back-cover.jpg",
 *   PictureType.BackCover
 * );
 * ```
 */
export async function exportPictureByType(
  audioPath: string,
  imagePath: string,
  type: PictureType,
): Promise<ExportedPicture | undefined> {
  return exportPicture(audioPath, imagePath, (pictures) =>
    pictures.find((picture) => picture.type === type),
  );
}

/**
 * Export all pictures from an audio file
 *
 * Saves each picture with a numbered suffix based on its type and index.
 *
 * @param audioPath - Path to the audio file
 * @param outputDir - Directory where images should be saved
 * @param options - Export options
 * @returns Promise resolving to array of created file paths
 *
 * @example
 * ```typescript
 * // Export all pictures to a directory
 * const files = await exportAllPictures("song.mp3", "./artwork/");
 * console.log(`Exported ${files.length} pictures`);
 * ```
 */
export async function exportAllPictures(
  audioPath: string,
  outputDir: string,
  options: {
    nameFormat?: (picture: Picture, index: number) => string;
  } = {},
): Promise<string[]> {
  const boundAudio = resolveAbsolutePath(audioPath);
  const boundDir = resolveAbsolutePath(outputDir);
  const pictures = await readPictures(boundAudio);
  const exportedPaths: string[] = [];

  for (let i = 0; i < pictures.length; i++) {
    const picture = pictures[i];
    const filename = options.nameFormat
      ? options.nameFormat(picture, i)
      : generatePictureFilename(picture, i);

    await writeFileData(join(boundDir, filename), picture.data);
    exportedPaths.push(join(outputDir, filename));
  }

  return exportedPaths;
}
