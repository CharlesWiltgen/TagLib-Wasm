import type { TagLibModule, WasmModule } from "../wasm.ts";
import type { AudioFileInput, OpenOptions, TagInput } from "../types.ts";
import type { LoadTagLibOptions } from "../runtime/loader-types.ts";
import {
  isNamedAudioInput,
  type NamedAudioInput,
} from "../types/audio-formats.ts";
import { TagLibInitializationError } from "../errors.ts";
import type { AudioFile } from "./audio-file-interface.ts";
import { mergeTagUpdates } from "../utils/tag-mapping.ts";
import { resolveAbsolutePath } from "../utils/file.ts";
import {
  openFromBuffer,
  openPrivateBuffer,
  openWasiPath,
} from "./open-audio-file.ts";
import type { FileIdentity } from "../utils/file-identity.ts";
import { captureDestinationExpectation } from "../utils/publish.ts";
import { saveToFileWithTargetExpectation } from "./audio-file-impl.ts";
import { VERSION } from "../version.ts";

const tagLibModules = new WeakMap<TagLib, TagLibModule>();

async function openWithModule(
  module: TagLibModule,
  input: AudioFileInput,
  options: OpenOptions | undefined,
  expectedIdentity?: FileIdentity,
): Promise<AudioFile> {
  if (!module.createFileHandle) {
    throw new TagLibInitializationError(
      "TagLib module not properly initialized: createFileHandle not found. " +
        "Make sure the module is fully loaded before calling open.",
    );
  }

  const createHandle = () => module.createFileHandle();
  const actualInput = isNamedAudioInput(input) ? input.data : input;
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
  );
}

/**
 * @internal Open a path-bound audio file whose source generation was already
 * captured by the caller (used by utilities that must verify the descriptor
 * against an earlier read of the same path).
 */
export function openWithExpectedIdentity(
  taglib: TagLib,
  input: string,
  expectedIdentity: FileIdentity,
  options?: OpenOptions,
): Promise<AudioFile> {
  const module = tagLibModules.get(taglib);
  if (module === undefined) {
    return Promise.reject(
      new TagLibInitializationError(
        "TagLib instance is not bound to an initialized module",
      ),
    );
  }
  return openWithModule(module, input, options, expectedIdentity);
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
  const module = tagLibModules.get(taglib);
  if (module === undefined) {
    throw new TagLibInitializationError(
      "TagLib instance is not bound to an initialized module",
    );
  }
  if (!module.createFileHandle) {
    throw new TagLibInitializationError(
      "TagLib module not properly initialized: createFileHandle not found. " +
        "Make sure the module is fully loaded before calling open.",
    );
  }
  return openPrivateBuffer(module, bytes, filenameHint, identity, () =>
    module.createFileHandle(),
  );
}

/**
 * Main TagLib interface for audio metadata operations.
 */
export class TagLib {
  private readonly module: TagLibModule;

  constructor(module: WasmModule) {
    this.module = module as TagLibModule;
    tagLibModules.set(this, this.module);
  }

  /**
   * Initialize the TagLib Wasm module and return a ready-to-use instance.
   * @param options - Wasm loading configuration (binary, URL, backend selection).
   * @returns A configured TagLib instance.
   * @throws {TagLibInitializationError} If the Wasm module fails to load.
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
   * @throws {TagLibInitializationError} If the module is not properly initialized.
   * @throws {InvalidFormatError} If the file is corrupted or unsupported.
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
   * @throws {InvalidFormatError} If the file is corrupted or unsupported.
   * @throws {FileOperationError} If saving to disk fails.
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
    const file = await this.open(
      bound,
      typeof bound === "string" ? undefined : { partial: false },
    );
    try {
      await fn(file);
      if (typeof bound === "string") {
        await file.saveToFile();
      } else {
        file.save();
        return file.getFileBuffer();
      }
    } finally {
      file.dispose();
    }
  }

  /**
   * Update tags in a file and save to disk in one operation.
   * @param path - Path to the audio file.
   * @param tags - Tag fields to update (partial update supported).
   * @throws {InvalidFormatError} If the file is corrupted or unsupported.
   * @throws {FileOperationError} If saving to disk fails.
   */
  async updateFile(path: string, tags: Partial<TagInput>): Promise<void> {
    const bound = resolveAbsolutePath(path);
    const file = await this.open(bound);
    try {
      mergeTagUpdates(file, tags);
      await file.saveToFile();
    } finally {
      file.dispose();
    }
  }

  /**
   * Copy an audio file to a new path with updated tags.
   * @param sourcePath - Path to the source audio file.
   * @param destPath - Destination path for the tagged copy.
   * @param tags - Tag fields to set on the copy.
   * @throws {InvalidFormatError} If the source file is corrupted or unsupported.
   * @throws {FileOperationError} If reading or writing fails.
   */
  async copyWithTags(
    sourcePath: string,
    destPath: string,
    tags: Partial<TagInput>,
  ): Promise<void> {
    // Bind BOTH paths before the first await: the destination resolved after
    // the source await would otherwise follow a cwd change to another file.
    const boundSource = resolveAbsolutePath(sourcePath);
    const boundDest = resolveAbsolutePath(destPath);
    // Capture the destination's generation (or absence + parent identity)
    // before the first await: a destination created or retargeted while the
    // source opens must be refused by publication, not overwritten.
    const destinationExpectation = captureDestinationExpectation(boundDest);
    // A partial source can save-as to a different destination: saveToFile
    // re-reads the complete source and replays the accepted edits.
    const file = await this.open(boundSource);
    try {
      mergeTagUpdates(file, tags);
      await saveToFileWithTargetExpectation(
        file,
        boundDest,
        destinationExpectation,
      );
    } finally {
      file.dispose();
    }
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

/**
 * Create a TagLib instance from a pre-loaded Wasm module.
 */
export function createTagLib(module: WasmModule): Promise<TagLib> {
  return Promise.resolve(new TagLib(module));
}
