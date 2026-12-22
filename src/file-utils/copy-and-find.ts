import type { Picture } from "../types.ts";
import { coverOf, readPictures } from "../simple/picture-operations.ts";
import {
  withAudioFileSave,
  withAudioFileWithIdentity,
} from "../simple/with-audio-file.ts";
import {
  readFileData,
  requireFileIdentity,
  resolveAbsolutePath,
} from "../utils/file.ts";
import { joinDisplayPath, joinHostPath, splitHostPath } from "../utils/path.ts";
import {
  captureExistingDestinationExpectation,
  publishExistingFile,
} from "../utils/publish.ts";

/**
 * Copy cover art from one audio file to another
 *
 * @param sourcePath - Path to source audio file
 * @param targetPath - Path to target audio file (modified in place)
 * @param options - Copy options
 * @returns How many pictures the target now holds from the copy. With `0` there was
 *   nothing to copy, or the target cannot hold it, and the target is as it was
 *
 * @example
 * ```typescript
 * // Copy cover art from one file to another
 * await copyCoverArt("album/track01.mp3", "album/track02.mp3");
 *
 * // Copy all pictures
 * await copyCoverArt("source.mp3", "target.mp3", { copyAll: true });
 * ```
 */
export async function copyCoverArt(
  sourcePath: string,
  targetPath: string,
  options: {
    copyAll?: boolean;
  } = {},
): Promise<number> {
  // Bind both paths and capture BOTH generations before the first await so a
  // source retarget while TagLib initializes cannot supply another file's art.
  const boundSource = resolveAbsolutePath(sourcePath);
  const boundTarget = resolveAbsolutePath(targetPath);
  const sourceIdentity = requireFileIdentity(boundSource);
  const identity = requireFileIdentity(boundTarget);
  const destinationExpectation = captureExistingDestinationExpectation(
    boundTarget,
    identity,
  );
  // Open the source by path (filename hint preserved) while verifying its
  // descriptor against the generation captured above; anonymous buffer bytes
  // would lose extension-assisted parsing and materialize the source on WASI.
  const pictures = await withAudioFileWithIdentity(
    boundSource,
    sourceIdentity,
    (audioFile) => audioFile.getPictures(),
    { partial: false },
  );
  const copied = options.copyAll ? pictures : asFrontCover(coverOf(pictures));
  if (copied.length === 0) return 0;
  const bytes = await withAudioFileSave(
    boundTarget,
    (audioFile) => audioFile.setPictures(copied),
    identity,
  );
  const held = (await readPictures({ name: targetPath, data: bytes })).length;
  if (held > 0) {
    await publishExistingFile(boundTarget, bytes, destinationExpectation);
  }
  return held;
}

function asFrontCover(cover: Picture | undefined): Picture[] {
  if (cover === undefined) return [];
  const { mimeType, data } = cover;
  return [{ mimeType, data, type: "FrontCover", description: "Front Cover" }];
}

async function fileExists(path: string): Promise<boolean> {
  try {
    const data = await readFileData(path);
    return data.length > 0;
  } catch {
    return false;
  }
}

async function findCoverFile(
  displayDir: string,
  boundDir: string,
  names: string[],
  extensions: string[],
): Promise<string | undefined> {
  for (const name of names) {
    for (const ext of extensions) {
      const filename = `${name}.${ext}`;
      if (await fileExists(joinHostPath(boundDir, filename))) {
        // The returned path keeps the caller's "/"-style spelling (display
        // path), independent of the platform separator used for I/O.
        return joinDisplayPath(displayDir, filename);
      }
    }
  }
  return undefined;
}

/**
 * Check if cover art files exist for an audio file
 *
 * Looks for common cover art filenames in the same directory as the audio file.
 *
 * @param audioPath - Path to the audio file
 * @returns Object with found cover art paths
 *
 * @example
 * ```typescript
 * const covers = await findCoverArtFiles("music/album/track01.mp3");
 * if (covers.front) {
 *   await importCoverArt("music/album/track01.mp3", covers.front);
 * }
 * ```
 */
export async function findCoverArtFiles(audioPath: string): Promise<{
  front?: string;
  back?: string;
  folder?: string;
  [key: string]: string | undefined;
}> {
  const bound = resolveAbsolutePath(audioPath);
  const displayDir = splitHostPath(audioPath).parent;
  const boundDir = splitHostPath(bound).parent;
  const extensions = ["jpg", "jpeg", "png", "gif", "webp"];
  const found: Record<string, string> = {};

  const frontPath = await findCoverFile(
    displayDir,
    boundDir,
    ["cover", "front", "Cover", "Front"],
    extensions,
  );
  if (frontPath) found.front = frontPath;

  const folderPath = await findCoverFile(
    displayDir,
    boundDir,
    ["folder", "Folder"],
    extensions,
  );
  if (folderPath) found.folder = folderPath;

  const otherNames = ["album", "artwork", "Album", "Artwork"];
  for (const name of otherNames) {
    const path = await findCoverFile(displayDir, boundDir, [name], extensions);
    if (path) found[name.toLowerCase()] = path;
  }

  const backPath = await findCoverFile(
    displayDir,
    boundDir,
    ["back", "Back", "back-cover", "Back-Cover"],
    extensions,
  );
  if (backPath) found.back = backPath;

  return found;
}
