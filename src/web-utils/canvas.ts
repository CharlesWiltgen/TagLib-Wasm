import type { TagLibError } from "../errors/base.ts";
import { invalidArgument } from "../errors/argument-error.ts";
import type { Picture, PictureType } from "../types.ts";
import { applyPictures } from "../simple/index.ts";
import { bindPath, readBlob } from "../utils/file.ts";

const noImage = (reason: string, cause?: unknown): TagLibError =>
  invalidArgument("canvas", reason, { cause });

/**
 * Set cover art from an HTML canvas element
 *
 * @param file - File path, Uint8Array buffer, ArrayBuffer, or File object
 * @param canvas - HTMLCanvasElement containing the image
 * @param options - Options for image format and quality
 * @returns Modified file buffer with cover art from canvas
 *
 * @example
 * ```typescript
 * const canvas = document.getElementById('albumArt') as HTMLCanvasElement;
 * const modifiedBuffer = await setCoverArtFromCanvas("song.mp3", canvas, {
 *   format: 'image/jpeg',
 *   quality: 0.9
 * });
 * ```
 */
export async function setCoverArtFromCanvas(
  file: string | Uint8Array | ArrayBuffer | File,
  canvas: HTMLCanvasElement,
  options: {
    format?: "image/jpeg" | "image/png" | "image/webp";
    quality?: number;
    type?: PictureType;
    description?: string;
  } = {},
): Promise<Uint8Array<ArrayBuffer>> {
  const audio = bindPath(file);
  const picture = await canvasToPicture(canvas, {
    ...options,
    description: options.description ?? "Front Cover",
  });
  return applyPictures(audio, [picture]);
}

/**
 * Convert canvas to Picture object using blob for better performance
 *
 * This is more efficient than toDataURL for large images as it avoids
 * the base64 encoding/decoding step.
 *
 * @param canvas - HTMLCanvasElement containing the image
 * @param options - Options for image format and quality
 * @returns Promise resolving to Picture object
 *
 * @example
 * ```typescript
 * const canvas = document.getElementById('albumArt') as HTMLCanvasElement;
 * const picture = await canvasToPicture(canvas, {
 *   format: 'image/png',
 *   type: PictureType.BackCover
 * });
 * ```
 */
export async function canvasToPicture(
  canvas: HTMLCanvasElement,
  options: {
    format?: "image/jpeg" | "image/png" | "image/webp";
    quality?: number;
    type?: PictureType;
    description?: string;
  } = {},
): Promise<Picture<Uint8Array<ArrayBuffer>>> {
  const {
    format = "image/jpeg",
    quality = 0.92,
    type = "FrontCover",
    description,
  } = options;

  let blob: Blob | null;
  try {
    blob = await new Promise<Blob | null>((resolve) => {
      canvas.toBlob(resolve, format, quality);
    });
  } catch (cause) {
    // A canvas that shows an image of another site does not give its content.
    throw noImage("The browser does not give its content", cause);
  }
  if (!blob) {
    throw noImage(
      "The browser could not make an image of it. It may be empty or too large",
    );
  }
  return {
    // A browser that cannot write the format gives a PNG.
    mimeType: blob.type || format,
    data: await readBlob(blob),
    type,
    ...(description !== undefined ? { description } : {}),
  };
}

/**
 * Load an image file into a Picture object
 *
 * @param file - File object from <input type="file"> or drag-and-drop
 * @param type - Picture type (defaults to FrontCover)
 * @param description - Optional description
 * @returns Promise resolving to Picture object
 *
 * @example
 * ```typescript
 * // From file input
 * const input = document.getElementById('fileInput') as HTMLInputElement;
 * input.addEventListener('change', async (e) => {
 *   const file = e.target.files[0];
 *   const picture = await imageFileToPicture(file);
 *   const modifiedBuffer = await applyPictures("song.mp3", [picture]);
 * });
 * ```
 */
export async function imageFileToPicture(
  file: File,
  type: PictureType = "FrontCover",
  description?: string,
): Promise<Picture<Uint8Array<ArrayBuffer>>> {
  return {
    mimeType: file.type,
    data: await readBlob(file),
    type,
    description: description ?? file.name,
  };
}
