import { FileOperationError, MetadataError } from "../errors/classes.ts";
import { readPictures } from "../simple/index.ts";
import { withAudioFileSave } from "../simple/with-audio-file.ts";
import {
  readFileData,
  requireFileIdentity,
  resolveAbsolutePath,
} from "../utils/file.ts";
import {
  FileIdentityChangedError,
  type FileIdentity,
} from "../utils/file-identity.ts";
import { joinDisplayPath, joinHostPath, splitHostPath } from "../utils/path.ts";
import { publishExistingFile } from "../utils/publish.ts";

async function readSourceAudio(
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
 * Copy cover art from one audio file to another
 *
 * @param sourcePath - Path to source audio file
 * @param targetPath - Path to target audio file (modified in place)
 * @param options - Copy options
 * @returns Promise that resolves when cover art is copied
 * @throws Error if source has no cover art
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
): Promise<void> {
  // Bind both paths and capture BOTH generations before the first await so a
  // source retarget while TagLib initializes cannot supply another file's art.
  const boundSource = resolveAbsolutePath(sourcePath);
  const boundTarget = resolveAbsolutePath(targetPath);
  const sourceIdentity = requireFileIdentity(boundSource);
  const identity = requireFileIdentity(boundTarget);
  const sourceBytes = await readSourceAudio(boundSource, sourceIdentity);
  const pictures = await readPictures(sourceBytes);
  if (options.copyAll) {
    if (pictures.length === 0) {
      throw new MetadataError("read", `No pictures found. Path: ${sourcePath}`);
    }
    const modifiedBuffer = await withAudioFileSave(
      boundTarget,
      (audioFile) => audioFile.setPictures(pictures),
      identity,
    );
    await publishExistingFile(boundTarget, modifiedBuffer, identity);
    return;
  }
  const coverPicture =
    pictures.find((picture) => picture.type === "FrontCover") ?? pictures[0];
  if (!coverPicture) {
    throw new MetadataError("read", `No cover art found. Path: ${sourcePath}`);
  }
  const modifiedBuffer = await withAudioFileSave(
    boundTarget,
    (audioFile) => {
      audioFile.setPictures([
        {
          mimeType: coverPicture.mimeType,
          data: coverPicture.data,
          type: "FrontCover",
          description: "Front Cover",
        },
      ]);
    },
    identity,
  );
  await publishExistingFile(boundTarget, modifiedBuffer, identity);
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
