/**
 * @fileoverview No call lets an error escape that is not a TagLibError (ADR-011): every
 * code is raised for real, and every exported function is called with what makes it fail.
 */
import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { isTagLibError, type TagLibErrorCode } from "../src/errors.ts";
import { nativeError } from "../src/runtime/native-error.ts";
import { _resetPlatformIO, getPlatformIO } from "../src/runtime/platform-io.ts";
import { loadWasiHost } from "../src/runtime/wasi-host-loader.ts";
import { WasiToTagLibAdapter } from "../src/runtime/wasi-adapter/adapter.ts";
import { TagLib } from "../src/taglib.ts";
import { createTagLib } from "../src/taglib/taglib-class.ts";
import {
  type EmbindFileHandle,
  wrapEmbindHandle,
} from "../src/taglib/embind-adapter.ts";
import type { AudioFile } from "../src/taglib/audio-file-interface.ts";
import type { AudioFileInput } from "../src/types.ts";
import { getNodeFsSync } from "../src/utils/node-fs.ts";
import { FIXTURE_PATH, twoFormats } from "./shared-fixtures.ts";

type Backend = "wasi" | "emscripten";
const BACKENDS: readonly Backend[] = ["wasi", "emscripten"];

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "taglib-walk-"));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

const thrownBy = async (run: () => unknown): Promise<unknown> => {
  try {
    await run();
  } catch (error) {
    return error;
  }
  return undefined;
};

let copies = 0;
const copyOf = async (path: string): Promise<string> => {
  const copy = join(dir, `${copies++}.mp3`);
  await writeFile(copy, await readFile(path));
  return copy;
};
const withFile = async (
  tl: TagLib,
  input: AudioFileInput,
  use: (file: AudioFile) => unknown,
): Promise<void> => {
  const file = await tl.open(input, { partial: false });
  try {
    await use(file);
  } finally {
    file.dispose();
  }
};
const mp3 = async (): Promise<Uint8Array> =>
  new Uint8Array(await readFile(FIXTURE_PATH.mp3));

/** Makes each code happen. A new code does not compile until it has a scenario. */
const SCENARIOS: Record<
  TagLibErrorCode,
  (tl: TagLib, backend: Backend) => unknown
> = {
  INVALID_FORMAT: (tl) => tl.open(new Uint8Array(5000).fill(7)),
  AMBIGUOUS_FORMAT: async (tl) => tl.open(await twoFormats()),
  // A tracker module has no album.
  PROPERTY_NOT_STORED: async (tl) =>
    withFile(tl, "lib/taglib/tests/data/test.xm", (file) =>
      file.setProperties({ album: ["x"] }, { strict: true }),
    ),
  UNSUPPORTED_OPERATION: async (tl) =>
    withFile(tl, await mp3(), (file) => file.getMP4Item("cpil")),
  FILE_NOT_FOUND: (tl) => tl.open(join(dir, "missing.mp3")),
  PERMISSION_DENIED: async (tl) => {
    const path = await copyOf(FIXTURE_PATH.mp3);
    await chmod(path, 0);
    return tl.open(path);
  },
  // Only the WASI backend has a sandbox.
  PATH_OUTSIDE_SANDBOX: async () => {
    using wasi = await loadWasiHost({
      wasmPath: "build/taglib-wasi.wasm",
      preopens: { "/inside": dir },
    });
    const adapter = Object.assign(new WasiToTagLibAdapter(wasi), {
      isWasi: true,
    });
    await createTagLib(adapter).open("/outside/a.mp3");
  },
  FILE_CHANGED: async (tl) => {
    const path = await copyOf(FIXTURE_PATH.mp3);
    await withFile(tl, path, async (file) => {
      file.tag().setTitle("x");
      await writeFile(path, "another program was here");
      file.save();
    });
  },
  IO_FAILED: async (tl) => {
    await mkdir(join(dir, "folder.mp3"), { recursive: true });
    return tl.open(join(dir, "folder.mp3"));
  },
  SAVE_REFUSED: async (tl) =>
    withFile(tl, await mp3(), (file) => file.saveToFile()),
  // A file with hard links is written in place, so a full disk stops it partway.
  SAVE_FAILED: async (tl) => {
    const path = await copyOf(FIXTURE_PATH.mp3);
    await link(path, `${path}.link`);
    await withFile(tl, path, (file) => {
      file.tag().setTitle("x");
      const fs = getNodeFsSync() as unknown as { writeSync: unknown };
      const { writeSync } = fs;
      fs.writeSync = () => {
        throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
      };
      try {
        file.save();
      } finally {
        fs.writeSync = writeSync;
      }
    });
  },
  HANDLE_DISPOSED: async (tl) => {
    const file = await tl.open(await mp3());
    file.dispose();
    file.properties();
  },
  HANDLE_INVALIDATED: async (tl) =>
    withFile(tl, await copyOf(FIXTURE_PATH.mp3), (file) => {
      (
        file as unknown as { handle: { invalidate(): void } }
      ).handle.invalidate();
      file.save();
    }),
  INVALID_ARGUMENT: async (tl) =>
    withFile(tl, await mp3(), (file) => file.tag().setTitle("a\0b")),
  INITIALIZATION: (_, backend) =>
    TagLib.initialize({
      forceWasmType: backend,
      wasmUrl: join(dir, "missing.wasm"),
    }),
  ENVIRONMENT: () => {
    const { process } = globalThis;
    try {
      Reflect.deleteProperty(globalThis, "process");
      _resetPlatformIO();
      getPlatformIO();
    } finally {
      globalThis.process = process;
      _resetPlatformIO();
    }
  },
  // Filling the memory takes gigabytes; tests/wasi-path-io.test.ts has a file too large.
  OUT_OF_MEMORY: () => {
    throw nativeError(-3, "std::bad_alloc");
  },
  INTERNAL: async (_, backend) => {
    if (backend === "wasi") {
      using wasi = await loadWasiHost({ wasmPath: "build/taglib-wasi.wasm" });
      wasi.tl_live_open_buffer(0xfffffff0, 4096, 0);
    }
    wrapEmbindHandle({
      getFormat() {
        throw new WebAssembly.RuntimeError("unreachable");
      },
    } as unknown as EmbindFileHandle).getFormat();
  },
};

describe("every code", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] happens, and says what it is`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const wrong: Record<string, unknown> = {};
      for (const [code, run] of Object.entries(SCENARIOS)) {
        const error = await thrownBy(() => run(tl, backend));
        if (!isTagLibError(error, code as TagLibErrorCode)) {
          wrong[code] = isTagLibError(error) ? error.code : error;
        }
      }
      // The superuser may read every file, and chmod() on Windows takes no reading away.
      if (process.getuid?.() === 0 || process.platform === "win32") {
        delete wrong.PERMISSION_DENIED;
      }
      expect(wrong).toStrictEqual({});
    });
  }
});

const PICTURE = {
  mimeType: "image/png",
  data: new Uint8Array(8),
  type: "FrontCover",
} as const;
const stop = { continueOnError: false };

/** What follows the audio in each function that takes audio first. */
const AUDIO_FIRST: Record<string, readonly unknown[]> = {
  addPicture: [PICTURE],
  applyCoverArt: [PICTURE.data, PICTURE.mimeType],
  applyPictures: [[PICTURE]],
  applyTags: [{ title: "x" }],
  applyTagsToFile: [{ title: "x" }],
  clearPictures: [],
  clearTags: [],
  copyCoverArt: ["never-written.mp3"],
  createPictureGallery: [{}],
  exportAllPictures: ["never-written"],
  exportCoverArt: ["never-written.png"],
  exportPictureByType: ["never-written.png", "FrontCover"],
  importCoverArt: ["missing.png"],
  importPictureWithType: ["missing.png", "FrontCover"],
  readCoverArt: [],
  isValidAudioFile: [],
  readFormat: [],
  readMediaChecksum: [],
  readMetadata: [],
  readPictureMetadata: [],
  readPictures: [],
  readProperties: [],
  readTags: [],
  replacePictureByType: [PICTURE],
};
/** The functions that take a list of audio first, and what follows it. */
const LIST_FIRST: Record<string, readonly unknown[]> = {
  editTagsBatch: [() => undefined, stop],
  readMetadataBatch: [stop],
  readPropertiesBatch: [stop],
  readTagsBatch: [stop],
};
/** Other functions that can fail, with a call that does. */
const OTHERS: Record<string, readonly unknown[]> = {
  canvasToPicture: [{ toBlob: (done: (blob: null) => void) => done(null) }],
  dataURLToPicture: ["no data URL"],
  exportFolderMetadata: ["missing-folder", "never-written.json"],
  findDuplicates: ["missing-folder"],
  loadPictureFromFile: ["missing.png"],
  prepareWasmForEmbedding: ["missing-folder/taglib-web.wasm"],
  savePictureToFile: [PICTURE, "missing-folder/x.png"],
  scanFolder: ["missing-folder"],
  scanForAlbums: ["missing-folder"],
  setCoverArtFromCanvas: [
    "missing.mp3",
    { toBlob: (done: (blob: null) => void) => done(null) },
  ],
  writeTagsBatch: [[{ path: "missing.mp3", tags: { title: "x" } }], stop],
};
/** Functions that only compute, only answer yes or no, or cannot fail. */
const CANNOT_FAIL = `
  TagLib TagLibError createPictureDownloadURL
  displayPicture pictureToDataURL discFolderInfo findCoverArtFiles
  findPictureByType getAllProperties getAllPropertyKeys getPropertiesByFormat
  getPropertyMetadata getTagLib groupAlbums initializeForDenoCompile
  isDenoCompiled isNamedAudioInput isTagLibError
  isValidProperty propertyValue propertyValues setBufferMode
  clamp fromNormalized fromPercent fromPopm
  fromStars isValid normalized popm
  toNormalized toPercent toPopm toStars
`
  .trim()
  .split(/\s+/);

/** What asks whether data is audio, and so has an answer when it is not. */
const ANSWERED = ["readFormat: no audio", "isValidAudioFile: no audio"];

/** A File of the browser whose content is gone since the user chose it. */
class GoneFile extends File {
  override arrayBuffer(): Promise<ArrayBuffer> {
    return Promise.reject(new DOMException("gone", "NotReadableError"));
  }
  override slice(): Blob {
    return new GoneFile(["x"], this.name);
  }
}

describe("every exported function", () => {
  it("fails with a TagLibError", async () => {
    const functions: Record<string, (...args: unknown[]) => unknown> = {};
    for (const entry of await Promise.all([
      import("../src/index.ts"),
      import("../src/simple.ts"),
      import("../src/folder.ts"),
      import("../src/web.ts"),
      import("../src/rating.ts"),
    ])) {
      for (const [name, value] of Object.entries(entry)) {
        if (typeof value === "function") functions[name] = value as never;
      }
    }

    const bad: Record<string, unknown> = {
      "missing file": join(dir, "missing.mp3"),
      folder: dir,
      "no audio": new Uint8Array(5000).fill(7),
      "unreadable File": new GoneFile(["x"], "a.mp3"),
    };
    const calls: [name: string, args: readonly unknown[]][] = [];
    for (const [what, input] of Object.entries(bad)) {
      for (const [name, rest] of Object.entries(AUDIO_FIRST)) {
        calls.push([`${name}: ${what}`, [input, ...rest]]);
      }
      for (const [name, rest] of Object.entries(LIST_FIRST)) {
        calls.push([`${name}: ${what}`, [[input], ...rest]]);
      }
    }
    for (const [name, args] of Object.entries(OTHERS)) calls.push([name, args]);
    calls.push(["imageFileToPicture", [bad["unreadable File"]]]);

    const wrong: Record<string, unknown> = {};
    for (const [call, args] of calls) {
      if (ANSWERED.includes(call)) continue;
      const name = call.split(":")[0];
      const error = await thrownBy(() => functions[name](...args));
      if (!isTagLibError(error)) wrong[call] = String(error);
    }
    const known = new Set([
      ...calls.map(([call]) => call.split(":")[0]),
      ...CANNOT_FAIL,
    ]);
    expect({
      unknown: Object.keys(functions).filter((name) => !known.has(name)),
      wrong,
    }).toStrictEqual({ unknown: [], wrong: {} });
  });
});

describe("a batch and a folder scan", () => {
  it("give each file's failure as a TagLibError", async () => {
    const { readTagsBatch } = await import("../src/simple.ts");
    const folder = join(dir, "scan");
    await mkdir(folder);
    await writeFile(join(folder, "junk.mp3"), new Uint8Array(5000).fill(7));
    const { scanFolder } = await import("../src/folder.ts");
    const items = [
      ...(await readTagsBatch([join(folder, "none.mp3")])).items,
      ...(await scanFolder(folder)).items,
    ];
    expect(
      items.map((item) => item.status === "error" && item.error.code),
    ).toStrictEqual(["FILE_NOT_FOUND", "INVALID_FORMAT"]);
  });
});

/** An ID3v2.2 tag with a frame that TagLib cannot keep, so a save is refused. */
const refusedMp3 = async (): Promise<Uint8Array> => {
  const audio = await mp3();
  const size = audio
    .subarray(6, 10)
    .reduce((sum, byte) => sum * 128 + byte, 10);
  const frame = (id: string, text: string) =>
    `${id}\0\0${String.fromCharCode(text.length)}${text}`;
  const body = frame("TT2", "\0Old") + frame("XYZ", "data");
  const head = `ID3\u0002\0\0\0\0\0${String.fromCharCode(body.length)}${body}`;
  return Buffer.concat([Buffer.from(head, "latin1"), audio.subarray(size)]);
};

describe("a save that the C++ code refuses", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] tells the path of the file`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const path = join(dir, `refused-${backend}.mp3`);
      const other = join(dir, `other-${backend}.mp3`);
      await writeFile(path, await refusedMp3());
      const errors = [
        await thrownBy(() =>
          withFile(tl, path, (file) => {
            file.tag().setTitle("x");
            file.save();
          }),
        ),
        await thrownBy(() =>
          withFile(tl, path, async (file) => {
            file.tag().setTitle("x");
            await file.saveToFile(other);
          }),
        ),
        await thrownBy(() => tl.updateFile(path, { title: "x" })),
        await thrownBy(() =>
          tl.edit(path, (file) => {
            file.tag().setTitle("x");
          }),
        ),
      ];
      expect(
        errors.map(
          (error) =>
            isTagLibError(error, "SAVE_REFUSED") && [
              error.path,
              error.message.endsWith(`. Path: ${error.path}`),
            ],
        ),
      ).toStrictEqual([
        [path, true],
        [other, true],
        [path, true],
        [path, true],
      ]);
    });
  }
});
