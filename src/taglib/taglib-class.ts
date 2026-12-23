import { atPath, taglibError } from "../errors/base.ts";
import type { TagLibModule } from "../wasm.ts";
import type {
  AudioFileInput,
  OpenOptions,
  PropertyWriteOptions,
  TagInput,
  TagWriteResult,
} from "../types.ts";
import type { LoadTagLibOptions } from "../runtime/loader-types.ts";
import {
  isNamedAudioInput,
  type NamedAudioInput,
} from "../types/audio-formats.ts";
import { fileChanged } from "../errors/file-error.ts";
import type { AudioFile } from "./audio-file-interface.ts";
import { mergeTagUpdates } from "../utils/tag-mapping.ts";
import { resolveAbsolutePath, resolveFileIdentity } from "../utils/file.ts";
import {
  openFromBuffer,
  openPrivateBuffer,
  openWasiPath,
} from "./open-audio-file.ts";
import type { FileIdentity } from "../utils/file-identity.ts";
import { editInTurn, noteDestination } from "../utils/save-destinations.ts";
import {
  captureDestinationExpectation,
  type PublishExpectation,
} from "../utils/publish.ts";
import { saveToDestination } from "./audio-file-impl.ts";
import { VERSION } from "../version.ts";

const tagLibModules = new WeakMap<TagLib, TagLibModule>();

function moduleOf(taglib: TagLib): TagLibModule {
  const module = tagLibModules.get(taglib);
  if (module !== undefined) return module;
  throw taglibError("INTERNAL", "This TagLib object has no Wasm module", {});
}

async function openWithModule(
  module: TagLibModule,
  input: AudioFileInput,
  options: OpenOptions | undefined,
  expectedIdentity?: FileIdentity,
): Promise<AudioFile> {
  try {
    return await openInput(module, input, options, expectedIdentity);
  } catch (error) {
    throw typeof input === "string" ? atPath(error, input) : error;
  }
}

async function openInput(
  module: TagLibModule,
  input: AudioFileInput,
  options: OpenOptions | undefined,
  expectedIdentity: FileIdentity | undefined,
): Promise<AudioFile> {
  const createHandle = () => module.createFileHandle();
  const actualInput = isNamedAudioInput(input) ? input.data : input;
  const filenameHint = isNamedAudioInput(input)
    ? input.name
    : typeof File !== "undefined" && actualInput instanceof File
      ? actualInput.name
      : undefined;
  // Bind a string path once, before the first await, so a cwd change while
  // open is in flight cannot redirect either route.
  const sourcePath =
    typeof actualInput === "string"
      ? resolveAbsolutePath(actualInput)
      : undefined;

  if (
    typeof actualInput === "string" &&
    sourcePath !== undefined &&
    module.isWasi
  ) {
    const opened = await openWasiPath(
      module,
      actualInput,
      sourcePath,
      expectedIdentity,
    );
    if (opened) return opened;
  }

  return openFromBuffer(
    module,
    actualInput,
    options,
    sourcePath,
    createHandle,
    expectedIdentity,
    filenameHint,
  );
}

/**
 * @internal Open a path-bound audio file whose source generation was already
 * captured by the caller (used by utilities that must verify the descriptor
 * against an earlier read of the same path).
 */
export async function openWithExpectedIdentity(
  taglib: TagLib,
  input: string,
  expectedIdentity: FileIdentity,
  options?: OpenOptions,
): Promise<AudioFile> {
  const module = moduleOf(taglib);
  return openWithModule(module, input, options, expectedIdentity);
}

/**
 * @internal Open a path whose destination generation (or absence) was
 * captured at the public operation's entry: an existing destination's opened
 * descriptor must match the captured identity, and an absent destination must
 * still be absent.
 */
export async function openWithDestinationExpectation(
  taglib: TagLib,
  boundPath: string,
  expectation: PublishExpectation,
  options?: OpenOptions,
): Promise<AudioFile> {
  if (expectation.kind === "existing") {
    return openWithExpectedIdentity(
      taglib,
      boundPath,
      expectation.identity,
      options,
    );
  }
  const module = moduleOf(taglib);
  if (resolveFileIdentity(boundPath) !== undefined) {
    throw fileChanged(
      boundPath,
      "It was created before it could be opened",
      "open",
    );
  }
  return openWithModule(module, boundPath, options);
}

/**
 * @internal Open private bytes carrying the original path as filename hint
 * and acquisition identity, with no in-place save destination.
 */
export function openPrivateBufferWithHint(
  taglib: TagLib,
  bytes: Uint8Array,
  filenameHint: string | undefined,
  identity: FileIdentity | undefined,
): AudioFile {
  const module = moduleOf(taglib);
  return openPrivateBuffer(module, bytes, filenameHint, identity, () =>
    module.createFileHandle(),
  );
}

/** @internal The extensions of the files that TagLib opens, such as "mp3". */
export function audioFileExtensions(taglib: TagLib): string[] {
  return moduleOf(taglib).fileExtensions().split(" ");
}

let instanceWith: (module: TagLibModule) => TagLib;

/**
 * Main TagLib interface for audio metadata operations. {@link TagLib.initialize} makes one.
 */
export class TagLib {
  static {
    instanceWith = (module) => new TagLib(module);
  }

  private readonly module: TagLibModule;

  private constructor(module: TagLibModule) {
    this.module = module;
    if (typeof this.module?.createFileHandle !== "function") {
      throw taglibError(
        "INVALID_ARGUMENT",
        "TagLib has no constructor to call: use await TagLib.initialize()",
        { argument: "module" },
      );
    }
    tagLibModules.set(this, this.module);
  }

  /**
   * Initialize the TagLib Wasm module and return a ready-to-use instance.
   * @param options - Wasm loading configuration (binary, URL, backend selection).
   * @returns A configured TagLib instance.
   * @throws {TagLibError} `INITIALIZATION` if the Wasm module cannot be started
   */
  static async initialize(options?: LoadTagLibOptions): Promise<TagLib> {
    const { loadTagLibModule } = await import("../runtime/module-loader.ts");
    const module = await loadTagLibModule(options);
    return new TagLib(module);
  }

  /**
   * Open an audio file for reading and writing metadata.
   * @param input - File path, Uint8Array, ArrayBuffer, File object, or NamedAudioInput.
   * @param options - Partial-loading options for large files.
   * @returns An AudioFile instance (use `using` for automatic cleanup).
   * @throws {TagLibError} `INITIALIZATION` if the Wasm module cannot be started
   * @throws {TagLibError} `INVALID_FORMAT` if the file is damaged or no audio
   */
  async open(input: AudioFileInput, options?: OpenOptions): Promise<AudioFile> {
    return openWithModule(this.module, input, options);
  }

  /**
   * Open, modify, and save an audio file in one operation.
   *
   * With a file path, edits in place on disk. With a buffer/File, returns the modified data.
   * @param input - File path for in-place editing, or buffer/File for buffer-based editing.
   * @param fn - Callback receiving the AudioFile. Changes are auto-saved after it returns.
   * @returns Nothing for file paths; modified Uint8Array for buffers.
   * @throws {TagLibError} `INVALID_FORMAT` if the file is damaged or no audio
   * @throws {TagLibError} A code of the category `file` or `save` if the file cannot be read or saved
   */
  async edit(
    input: string,
    fn: (file: AudioFile) => void | Promise<void>,
  ): Promise<void>;
  async edit(
    input: Uint8Array | ArrayBuffer | File | NamedAudioInput,
    fn: (file: AudioFile) => void | Promise<void>,
  ): Promise<Uint8Array>;
  async edit(
    input: AudioFileInput,
    fn: (file: AudioFile) => void | Promise<void>,
  ): Promise<void | Uint8Array> {
    // A path is saved back through saveToFile(), which re-reads and replays a
    // partial load from disk; any other input returns its bytes, so it must
    // load in full.
    const bound =
      typeof input === "string" ? resolveAbsolutePath(input) : input;
    if (typeof bound === "string") {
      // Bind the destination generation (or absence) before the first await
      // and carry it through acquisition and publication: a retarget during
      // the callback must not redirect the edit.
      const destination = noteDestination(captureDestinationExpectation(bound));
      const file = await openWithDestinationExpectation(
        this,
        bound,
        destination.expectation(),
      );
      try {
        await fn(file);
        await saveToDestination(file, bound, destination);
      } finally {
        file.dispose();
      }
      return;
    }
    const file = await this.open(bound, { partial: false });
    try {
      await fn(file);
      file.save();
      return file.getFileBuffer();
    } finally {
      file.dispose();
    }
  }

  /**
   * Update tags in a file and save to disk in one operation.
   * @param path - Path to the audio file.
   * @param tags - Tag fields to update (partial update supported).
   * @param options - `strict`: throw instead, and leave the file, when a field
   *   cannot be stored.
   * @returns The fields that the file cannot store, and those left out.
   * @throws {TagLibError} `PROPERTY_NOT_STORED`, in strict mode.
   * @throws {TagLibError} `INVALID_FORMAT` if the file is damaged or no audio
   * @throws {TagLibError} A code of the category `file` or `save` if the file cannot be read or saved
   */
  async updateFile(
    path: string,
    tags: Partial<TagInput>,
    options?: PropertyWriteOptions,
  ): Promise<TagWriteResult> {
    const bound = resolveAbsolutePath(path);
    return editInTurn([bound], async (destination) => {
      const file = await openWithDestinationExpectation(
        this,
        bound,
        destination.expectation(),
      );
      try {
        const result = mergeTagUpdates(file, tags, options);
        await saveToDestination(file, bound, destination);
        return result;
      } finally {
        file.dispose();
      }
    });
  }

  /**
   * Copy an audio file to a new path with updated tags.
   * @param sourcePath - Path to the source audio file.
   * @param destPath - Destination path for the tagged copy.
   * @param tags - Tag fields to set on the copy.
   * @param options - `strict`: throw instead, and write no copy, when a field
   *   cannot be stored.
   * @returns The fields that the copy cannot store, and those left out.
   * @throws {TagLibError} `PROPERTY_NOT_STORED`, in strict mode.
   * @throws {TagLibError} `INVALID_FORMAT` if the file is damaged or no audio
   * @throws {TagLibError} A code of the category `file` or `save` if the file cannot be read or saved
   */
  async copyWithTags(
    sourcePath: string,
    destPath: string,
    tags: Partial<TagInput>,
    options?: PropertyWriteOptions,
  ): Promise<TagWriteResult> {
    // Bind BOTH paths before the first await: the destination resolved after
    // the source await would otherwise follow a cwd change to another file.
    const boundSource = resolveAbsolutePath(sourcePath);
    const boundDest = resolveAbsolutePath(destPath);
    // The destination's generation (or absence + parent identity) is captured
    // before the first await: a destination created or retargeted while the
    // source opens must be refused by publication, not overwritten.
    return editInTurn([boundSource, boundDest], async (_, destination) => {
      // A partial source can save-as to a different destination: saveToFile
      // re-reads the complete source and replays the accepted edits.
      const file = await this.open(boundSource);
      try {
        const result = mergeTagUpdates(file, tags, options);
        await saveToDestination(file, boundDest, destination);
        return result;
      } finally {
        file.dispose();
      }
    });
  }

  /** Returns the taglib-wasm version with embedded TagLib version. */
  version(): string {
    return `${VERSION} (TagLib ${this.taglibVersion()})`;
  }

  private taglibVersion(): string {
    if (this.module.getVersion) {
      return this.module.getVersion();
    }
    if (this.module.version) {
      return this.module.version();
    }
    return "unknown";
  }
}

/** @internal A TagLib for a Wasm module that is loaded, for tests. */
export function createTagLib(module: TagLibModule): TagLib {
  return instanceWith(module);
}
