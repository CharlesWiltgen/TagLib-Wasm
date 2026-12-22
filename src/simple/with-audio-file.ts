import type { AudioFile } from "../taglib/audio-file-interface.ts";
import type { AudioFileInput, OpenOptions } from "../types.ts";
import { bindPath, readFileAcquisition } from "../utils/file.ts";
import type { FileIdentity } from "../utils/file-identity.ts";
import {
  openPrivateBufferWithHint,
  openWithDestinationExpectation,
  openWithExpectedIdentity,
} from "../taglib/taglib-class.ts";
import { saveToDestination } from "../taglib/audio-file-impl.ts";
import { captureDestinationExpectation } from "../utils/publish.ts";
import {
  type FileEdit,
  noteEdit,
  type SaveDestination,
} from "../utils/save-destinations.ts";
import { getTagLib } from "./config.ts";

async function usingAudioFile<T>(
  audioFile: AudioFile,
  fn: (audioFile: AudioFile) => T | Promise<T>,
): Promise<T> {
  try {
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
  fn: (audioFile: AudioFile) => unknown,
  expectedIdentity?: FileIdentity,
): Promise<Uint8Array> {
  // A path is an input here, never a write target (taglib-chrs): these writers
  // promise the modified buffer and nothing else, while a path-mode handle
  // saves in place and rewrites the caller's file. The disk surfaces are
  // applyTagsToFile and the batch writers.
  const bound = bindPath(file);
  if (typeof bound === "string") {
    const acquired = await readFileAcquisition(bound, expectedIdentity);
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
    return usingAudioFile(audioFile, async (audioFile) => {
      await fn(audioFile);
      audioFile.save();
      return audioFile.getFileBuffer();
    });
  }
  return withAudioFile(
    bound,
    async (audioFile) => {
      await fn(audioFile);
      audioFile.save();
      return audioFile.getFileBuffer();
    },
    { partial: false },
  );
}

/** Edits a file in place that was noted before the first await. */
export async function withAudioFileSaveToFile(
  bound: string,
  fn: (audioFile: AudioFile) => unknown,
  destination: SaveDestination,
): Promise<void> {
  const taglib = await getTagLib();
  const audioFile = await openWithDestinationExpectation(
    taglib,
    bound,
    destination.expectation(),
  );
  return usingAudioFile(audioFile, async (audioFile) => {
    await fn(audioFile);
    await saveToDestination(audioFile, bound, destination);
  });
}

/** Edits a file in place, after the edits of it that are under way. `fn` is our own code. */
export function editFileInTurn(
  bound: string,
  fn: (audioFile: AudioFile) => unknown,
  { destination, inTurn }: FileEdit = noteEdit(
    captureDestinationExpectation(bound),
  ),
): Promise<void> {
  return inTurn(() => withAudioFileSaveToFile(bound, fn, destination));
}
