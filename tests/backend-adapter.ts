/**
 * @fileoverview Backend adapter layer for cross-backend parameterized tests.
 *
 * Normalizes WASI and Emscripten backends to a common interface so that
 * tests can be written once and run against both, each on bytes and on a file
 * path: a path is read and saved by code of its own.
 */

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe } from "vite-plus/test";
import type { AudioProperties } from "../src/types.ts";
import type { AudioFile, TagLib } from "../src/taglib.ts";
import { mediaChecksum } from "../src/taglib/audio-file-checksum.ts";
import type {
  MediaChecksum,
  MediaChecksumOptions,
} from "../src/taglib/audio-file-checksum.ts";
import type { Format } from "./shared-fixtures.ts";
import { fileExists, FIXTURE_PATH } from "./shared-fixtures.ts";

export type BasicTags = {
  title: string;
  artist: string;
  album: string;
  genre: string;
  comment: string;
  year: number;
  track: number;
};

export type BasicAudioProps = Pick<
  AudioProperties,
  "duration" | "bitrate" | "sampleRate" | "channels"
>;

export type ExtendedAudioProps = BasicAudioProps & {
  bitsPerSample: number;
  codec: string;
  containerFormat: string;
  isLossless: boolean;
  codecId?: string;
};

export interface BackendAdapter {
  readonly kind: "wasi" | "emscripten";
  /** What the library is given: the bytes of a file, or its path. */
  readonly source: "bytes" | "path";
  init(): Promise<void>;
  dispose(): Promise<void>;
  readTags(buffer: Uint8Array, ext: string): Promise<BasicTags>;
  readAudioProperties(
    buffer: Uint8Array,
    ext: string,
  ): Promise<BasicAudioProps>;
  readExtendedAudioProperties(
    buffer: Uint8Array,
    ext: string,
  ): Promise<ExtendedAudioProps>;
  readProperties(
    buffer: Uint8Array,
    ext: string,
  ): Promise<Record<string, string[]>>;
  readFormat(buffer: Uint8Array, ext: string): Promise<string>;
  readPictureCount(buffer: Uint8Array, ext: string): Promise<number>;
  readRatingCount(buffer: Uint8Array, ext: string): Promise<number>;
  writeTags(
    buffer: Uint8Array,
    tags: Partial<BasicTags>,
    ext: string,
  ): Promise<Uint8Array>;
  /**
   * `AudioFile.mediaChecksum()` over a buffer. `ext` is the caller's extension
   * string — the module normalizes it, exactly as the walks' dispatch does.
   */
  mediaChecksum(
    buffer: Uint8Array,
    ext: string,
    options?: MediaChecksumOptions,
  ): Promise<MediaChecksum>;
}

// ---------------------------------------------------------------------------
// Adapters
// ---------------------------------------------------------------------------

// Both backends go through the public AudioFile API and the binaries
// TagLib.initialize({ forceWasmType }) loads, so a parity test exercises the
// WASI adapter's snapshot cache and save() path, not raw tl_* exports.
const WASI_WASM_PATH = resolve(process.cwd(), "build/taglib-wasi.wasm");
export const HAS_WASI = fileExists(WASI_WASM_PATH);

export const HAS_EMSCRIPTEN =
  fileExists(resolve(process.cwd(), "build/taglib-wrapper.js")) ||
  fileExists(resolve(process.cwd(), "dist/taglib-wrapper.js"));

type AdapterInput = string | Uint8Array | { name: string; data: Uint8Array };

class AudioFileBackendAdapter implements BackendAdapter {
  #taglib: TagLib | null = null;
  #dir = "";
  #files = 0;

  constructor(
    readonly kind: "wasi" | "emscripten",
    readonly source: "bytes" | "path" = "bytes",
  ) {}

  async #input(buffer: Uint8Array, ext?: string): Promise<AdapterInput> {
    const suffix = ext ? `.${ext}` : "";
    if (this.source === "path") {
      const path = join(this.#dir, `${this.#files++}${suffix}`);
      await writeFile(path, buffer);
      return path;
    }
    return suffix ? { name: `buffer${suffix}`, data: buffer } : buffer;
  }

  #open(input: AdapterInput): Promise<AudioFile> {
    if (this.#taglib === null) {
      throw new Error(`${this.kind} backend adapter is not initialized`);
    }
    return this.#taglib.open(input);
  }

  async #withFile<T>(
    buffer: Uint8Array,
    ext: string | undefined,
    fn: (file: AudioFile, path?: string) => T | Promise<T>,
  ): Promise<T> {
    const input = await this.#input(buffer, ext);
    const path = typeof input === "string" ? input : undefined;
    try {
      const file = await this.#open(input);
      try {
        return await fn(file, path);
      } finally {
        file.dispose();
      }
    } finally {
      if (path !== undefined) await rm(path);
    }
  }

  async init(): Promise<void> {
    const { TagLib } = await import("../src/taglib.ts");
    this.#taglib = await TagLib.initialize({ forceWasmType: this.kind });
    if (this.source === "path") {
      this.#dir = await mkdtemp(join(tmpdir(), "taglib-wasm-"));
    }
  }

  async dispose(): Promise<void> {
    this.#taglib = null;
    if (this.#dir) await rm(this.#dir, { recursive: true });
    this.#dir = "";
  }

  readTags(buffer: Uint8Array, ext: string): Promise<BasicTags> {
    return this.#withFile(buffer, ext, (file) => {
      const tag = file.tag();
      return {
        title: tag.title ?? "",
        artist: tag.artist ?? "",
        album: tag.album ?? "",
        genre: tag.genre ?? "",
        comment: tag.comment ?? "",
        year: tag.year ?? 0,
        track: tag.track ?? 0,
      };
    });
  }

  async readAudioProperties(
    buffer: Uint8Array,
    ext: string,
  ): Promise<BasicAudioProps> {
    const { duration, bitrate, sampleRate, channels } =
      await this.readExtendedAudioProperties(buffer, ext);
    return { duration, bitrate, sampleRate, channels };
  }

  readExtendedAudioProperties(
    buffer: Uint8Array,
    ext: string,
  ): Promise<ExtendedAudioProps> {
    return this.#withFile(buffer, ext, (file) => {
      const props = file.audioProperties();
      return {
        duration: props?.duration ?? 0,
        bitrate: props?.bitrate ?? 0,
        sampleRate: props?.sampleRate ?? 0,
        channels: props?.channels ?? 0,
        bitsPerSample: props?.bitsPerSample ?? 0,
        codec: props?.codec ?? "",
        containerFormat: props?.containerFormat ?? "",
        isLossless: props?.isLossless ?? false,
        ...(props?.codecId ? { codecId: props.codecId } : {}),
      };
    });
  }

  readProperties(
    buffer: Uint8Array,
    ext: string,
  ): Promise<Record<string, string[]>> {
    return this.#withFile(buffer, ext, (file) => {
      const result: Record<string, string[]> = {};
      for (const [key, values] of Object.entries(file.properties())) {
        if (values !== undefined) result[key] = values;
      }
      return result;
    });
  }

  readFormat(buffer: Uint8Array, ext: string): Promise<string> {
    return this.#withFile(buffer, ext, (file) => file.getFormat());
  }

  readPictureCount(buffer: Uint8Array, ext: string): Promise<number> {
    return this.#withFile(buffer, ext, (file) => file.getPictures().length);
  }

  readRatingCount(buffer: Uint8Array, ext: string): Promise<number> {
    return this.#withFile(buffer, ext, (file) => file.getRatings().length);
  }

  writeTags(
    buffer: Uint8Array,
    tags: Partial<BasicTags>,
    ext: string,
  ): Promise<Uint8Array> {
    return this.#withFile(buffer, ext, async (file, path) => {
      const tag = file.tag();
      if (tags.title !== undefined) tag.setTitle(tags.title);
      if (tags.artist !== undefined) tag.setArtist(tags.artist);
      if (tags.album !== undefined) tag.setAlbum(tags.album);
      if (tags.genre !== undefined) tag.setGenre(tags.genre);
      if (tags.comment !== undefined) tag.setComment(tags.comment);
      if (tags.year !== undefined) tag.setYear(tags.year);
      if (tags.track !== undefined) tag.setTrack(tags.track);
      if (path !== undefined) {
        await file.saveToFile();
        return new Uint8Array(await readFile(path));
      }
      file.save();
      return file.getFileBuffer();
    });
  }

  async mediaChecksum(
    buffer: Uint8Array,
    ext: string,
    options?: MediaChecksumOptions,
  ): Promise<MediaChecksum> {
    // The checksum is pure JS over the bytes, so there is no backend behaviour
    // here to differ on. The backend-specific part — a handle that holds no
    // bytes at all (WASI path mode) versus one holding the file — is covered by
    // the AudioFile surface group in tests/media-checksum.test.ts.
    return await mediaChecksum(
      { whole: () => buffer, start: () => buffer },
      ext,
      options,
    );
  }
}

export class WasiBackendAdapter extends AudioFileBackendAdapter {
  constructor(source?: "bytes" | "path") {
    super("wasi", source);
  }
}

export class EmscriptenBackendAdapter extends AudioFileBackendAdapter {
  constructor(source?: "bytes" | "path") {
    super("emscripten", source);
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

export function getAdapters(): BackendAdapter[] {
  return (["bytes", "path"] as const).flatMap((source) => [
    ...(HAS_WASI ? [new WasiBackendAdapter(source)] : []),
    ...(HAS_EMSCRIPTEN ? [new EmscriptenBackendAdapter(source)] : []),
  ]);
}

export function forEachBackend(
  suiteName: string,
  fn: (adapter: BackendAdapter) => void,
): void {
  const adapters = getAdapters();
  for (const adapter of adapters) {
    const label = adapter.source === "path" ? ", path" : "";
    describe(`${suiteName} [${adapter.kind}${label}]`, () => {
      fn(adapter);
    });
  }
}

export async function readFixture(format: Format): Promise<Uint8Array> {
  return new Uint8Array(await readFile(FIXTURE_PATH[format]));
}

export function extForFormat(format: Format): string {
  return format === "m4a" ? "m4a" : format;
}
