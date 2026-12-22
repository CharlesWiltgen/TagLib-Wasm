import type { AudioFile } from "../taglib/audio-file-interface.ts";
import type { AudioFileInput, OpenOptions } from "../types.ts";
import { FileOperationError, InvalidFormatError } from "../errors.ts";
import {
  bindPath,
  readFileAcquisition,
  resolveAbsolutePath,
  type FileDataAcquisition,
} from "../utils/file.ts";
import {
  FileIdentityChangedError,
  type FileIdentity,
} from "../utils/file-identity.ts";
import {
  openPrivateBufferWithHint,
  openWithDestinationExpectation,
  openWithExpectedIdentity,
} from "../taglib/taglib-class.ts";
import { saveToFileWithTargetExpectation } from "../taglib/audio-file-impl.ts";
import {
  captureDestinationExpectation,
  type PublishExpectation,
} from "../utils/publish.ts";
import { getTagLib } from "./config.ts";

async function usingAudioFile<T>(
  audioFile: AudioFile,
  fn: (audioFile: AudioFile) => T | Promise<T>,
): Promise<T> {
  try {
    if (!audioFile.isValid()) {
      throw new InvalidFormatError(
        "File may be corrupted or in an unsupported format",
      );
    }
    return await fn(audioFile);
  } finally {
    audioFile.dispose();
  }
}

export async function withAudioFile<T>(
  file: AudioFileInput,
  fn: (audioFile: AudioFile) => T | Promise<T>,
  options?: OpenOptions,
): Promise<T> {
  // Bind before the first await (including initialization): a cwd change while
  // getTagLib() is pending must not redirect the open to another file.
  const bound = bindPath(file);
  const taglib = await getTagLib();
  return usingAudioFile(await taglib.open(bound, options), fn);
}

/**
 * Open a bound path through the normal path-opening route while verifying the
 * opened descriptor against a generation captured before the first await.
 */
export async function withAudioFileWithIdentity<T>(
  boundPath: string,
  expectedIdentity: FileIdentity,
  fn: (audioFile: AudioFile) => T | Promise<T>,
  options?: OpenOptions,
): Promise<T> {
  const taglib = await getTagLib();
  const audioFile = await openWithExpectedIdentity(
    taglib,
    boundPath,
    expectedIdentity,
    options,
  );
  return usingAudioFile(audioFile, fn);
}

export async function withAudioFileSave(
  file: AudioFileInput,
  fn: (audioFile: AudioFile) => void,
  expectedIdentity?: FileIdentity,
): Promise<Uint8Array> {
  // A path is an input here, never a write target (taglib-chrs): these writers
  // promise the modified buffer and nothing else, while a path-mode handle
  // saves in place and rewrites the caller's file. The disk surfaces are
  // applyTagsToFile and the batch writers.
  const bound = bindPath(file);
  if (typeof bound === "string") {
    let acquired: FileDataAcquisition;
    try {
      acquired = await readFileAcquisition(bound, expectedIdentity);
    } catch (error) {
      if (error instanceof FileIdentityChangedError) {
        throw new FileOperationError(
          "read",
          `${bound} changed while it was being read`,
          bound,
          { cause: error },
        );
      }
      throw error;
    }
    const taglib = await getTagLib();
    // Private bytes with the original path hint: extension-assisted parsing
    // works, the acquisition generation is carried, and no in-place save
    // destination is attached.
    const audioFile = openPrivateBufferWithHint(
      taglib,
      acquired.data,
      bound,
      acquired.identity ?? expectedIdentity,
    );
    return usingAudioFile(audioFile, (audioFile) => {
      fn(audioFile);
      if (!audioFile.save()) {
        throw new FileOperationError(
          "save",
          "Failed to save metadata changes. The file may be read-only or corrupted.",
        );
      }
      return audioFile.getFileBuffer();
    });
  }
  return withAudioFile(
    bound,
    (audioFile) => {
      fn(audioFile);
      if (!audioFile.save()) {
        throw new FileOperationError(
          "save",
          "Failed to save metadata changes. The file may be read-only or corrupted.",
        );
      }
      return audioFile.getFileBuffer();
    },
    { partial: false },
  );
}

/** Edits a file in place. Resolves to the identity of the file it left there. */
export async function withAudioFileSaveToFile(
  file: string,
  fn: (audioFile: AudioFile) => void,
  expectation?: PublishExpectation,
): Promise<FileIdentity> {
  const bound = resolveAbsolutePath(file);
  // Bind the destination generation (or absence) before the first await: the
  // open and the publication both verify against this binding.
  const destinationExpectation =
    expectation ?? captureDestinationExpectation(bound);
  const taglib = await getTagLib();
  const audioFile = await openWithDestinationExpectation(
    taglib,
    bound,
    destinationExpectation,
  );
  return usingAudioFile(audioFile, async (audioFile) => {
    fn(audioFile);
    return saveToFileWithTargetExpectation(
      audioFile,
      bound,
      destinationExpectation,
    );
  });
}
