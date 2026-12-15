/**
 * Thin-12:
 *  - queued saveToFile calls bind their destination expectation at public
 *    invocation; a predecessor on the same handle that commits to the same
 *    file carries its committed state over (owner decision, 2026-12-15)
 *  - WASI path opens sample the live descriptor before and after native load
 *    and projection
 *  - successful no-replace publication uses ownership-checked temp cleanup
 *  - path-based picture writers keep the destination filename hint without
 *    attaching an in-place save destination
 *  - a missing destination whose parent identity is unavailable is
 *    indeterminate and refused
 */
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vite-plus/test";
import { FileOperationError } from "../src/errors.ts";
import {
  copyCoverArt,
  importPictureWithType,
} from "../src/file-utils/index.ts";
import { applyCoverArt } from "../src/simple/index.ts";
import { createNodeFsProvider } from "../src/runtime/wasi-fs-node.ts";
import type { FileSystemProvider } from "../src/runtime/wasi-fs-provider.ts";
import { loadWasiHost } from "../src/runtime/wasi-host-loader.ts";
import { getPreopens } from "../src/runtime/unified-loader/module-loading.ts";
import { WasiToTagLibAdapter } from "../src/runtime/wasi-adapter/adapter.ts";
import { TagLib } from "../src/taglib.ts";
import type { AudioFile } from "../src/taglib/audio-file-interface.ts";
import { openWasiPath } from "../src/taglib/open-audio-file.ts";
import { requireFileIdentity, resolveRealPath } from "../src/utils/file.ts";
import { getNodeFsSync } from "../src/utils/node-fs.ts";
import {
  captureDestinationExpectation,
  commitBytesSync,
  type PublishExpectation,
} from "../src/utils/publish.ts";
import { expectRejects, expectThrows } from "./_assert-helpers.ts";
import { useSimpleBackend } from "./simple-backend.ts";
import { BLUE_JPEG, RED_PNG } from "./test-utils.ts";

const MP3 = "tests/test-files/mp3/kiss-snippet.mp3";
const FLAC = "tests/test-files/flac/kiss-snippet.flac";
const BACKENDS = ["wasi", "emscripten"] as const;
type Backend = (typeof BACKENDS)[number];
const WINDOWS = {
  partial: true,
  maxHeaderSize: 4096,
  maxFooterSize: 1024,
} as const;
const encoder = new TextEncoder();

async function bytesAt(path: string): Promise<Uint8Array<ArrayBuffer>> {
  return Uint8Array.from(await readFile(path));
}

async function partialWithSuspendedSave(
  tl: TagLib,
  bytes: Uint8Array<ArrayBuffer>,
): Promise<{
  file: AudioFile;
  started: Promise<void>;
  release: () => void;
}> {
  const source = new File([bytes], "src.mp3");
  const originalArrayBuffer = source.arrayBuffer.bind(source);
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  let reads = 0;
  source.arrayBuffer = async () => {
    const data = await originalArrayBuffer();
    if (reads++ === 0) {
      started.resolve();
      await gate.promise;
    }
    return data;
  };
  const file = await tl.open(source, WINDOWS);
  return { file, started: started.promise, release: () => gate.resolve() };
}

describe("thin12 queued saveToFile destination expectations", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] refuses a destination that appears while the queued save waits`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const dir = await mkdtemp(join(tmpdir(), "taglib-thin12-queued-"));
      const firstTarget = join(dir, "first.mp3");
      const absentTarget = join(dir, "absent.mp3");
      const intruder = await bytesAt(FLAC);
      const { file, started, release } = await partialWithSuspendedSave(
        tl,
        await bytesAt(MP3),
      );
      try {
        file.tag().setTitle("Queued First");
        const first = file.saveToFile(firstTarget);
        await started;
        const second = file.saveToFile(absentTarget);
        await writeFile(absentTarget, intruder);
        release();
        await first;
        await expectRejects(
          () => second,
          FileOperationError,
          "changed before the save could be committed",
        );
        expect(
          await bytesAt(absentTarget),
          "the file created while queued must not be overwritten",
        ).toStrictEqual(intruder);
      } finally {
        file.dispose();
        await rm(dir, { recursive: true, force: true });
      }
    });

    it(`[${backend}] refuses an existing destination replaced while the queued save waits`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const dir = await mkdtemp(join(tmpdir(), "taglib-thin12-queued-ex-"));
      const firstTarget = join(dir, "first.mp3");
      const existingTarget = join(dir, "existing.mp3");
      await writeFile(existingTarget, await bytesAt(MP3));
      const intruder = await bytesAt(FLAC);
      const { file, started, release } = await partialWithSuspendedSave(
        tl,
        await bytesAt(MP3),
      );
      try {
        file.tag().setTitle("Queued First");
        const first = file.saveToFile(firstTarget);
        await started;
        const second = file.saveToFile(existingTarget);
        await writeFile(existingTarget, intruder);
        release();
        await first;
        await expectRejects(
          () => second,
          FileOperationError,
          "changed before the save could be committed",
        );
        expect(
          await bytesAt(existingTarget),
          "the replacement destination must not be overwritten",
        ).toStrictEqual(intruder);
      } finally {
        file.dispose();
        await rm(dir, { recursive: true, force: true });
      }
    });

    // Owner decision (2026-12-15): a queued save adopts the state its
    // predecessor on this handle committed; only another writer's change rejects.
    it.fails(`[${backend}] accepts a queued save to a destination its preceding save commits [taglib-mfmy.18 6b]`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const dir = await mkdtemp(join(tmpdir(), "taglib-thin12-queued-same-"));
      const target = join(dir, "same.mp3");
      const { file, started, release } = await partialWithSuspendedSave(
        tl,
        await bytesAt(MP3),
      );
      try {
        file.tag().setTitle("First");
        const first = file.saveToFile(target);
        await started;
        file.tag().setTitle("Second");
        const second = file.saveToFile(target);
        release();
        await Promise.all([first, second]);
      } finally {
        file.dispose();
      }
      try {
        const reopened = await tl.open(await bytesAt(target), {
          partial: false,
        });
        try {
          expect(reopened.tag().title).toStrictEqual("Second");
        } finally {
          reopened.dispose();
        }
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  }
});

async function mp3WithCover(
  data: Uint8Array,
  mimeType: string,
): Promise<Uint8Array<ArrayBuffer>> {
  const tl = await TagLib.initialize({ forceWasmType: "emscripten" });
  const file = await tl.open(await bytesAt(MP3), { partial: false });
  try {
    file.setPictures([
      {
        mimeType,
        data,
        type: "FrontCover",
        description: "Cover",
      },
    ]);
    expect(file.save()).toStrictEqual(true);
    return Uint8Array.from(file.getFileBuffer());
  } finally {
    file.dispose();
  }
}

describe("thin12 WASI descriptor sampling after parse", () => {
  it("[wasi] rejects a source rewritten in place between open and picture read", async () => {
    const dir = await mkdtemp(join(tmpdir(), "taglib-thin12-rewrite-"));
    const sourcePath = join(dir, "source.mp3");
    const sourceA = await mp3WithCover(RED_PNG, "image/png");
    const sourceB = await mp3WithCover(BLUE_JPEG, "image/jpeg");
    await writeFile(sourcePath, sourceA);
    const expected = requireFileIdentity(sourcePath);
    const base = await createNodeFsProvider();
    let rewritten = false;
    const fs: FileSystemProvider = {
      ...base,
      openSync(path, options) {
        const handle = base.openSync(path, options);
        return {
          identity: () => handle.identity(),
          readSync(target) {
            if (!rewritten && path === sourcePath) {
              rewritten = true;
              writeFileSync(sourcePath, sourceB);
            }
            return handle.readSync(target);
          },
          writeSync: (data) => handle.writeSync(data),
          seekSync: (offset, whence) => handle.seekSync(offset, whence),
          truncateSync: (size) => handle.truncateSync(size),
          close: () => handle.close(),
        };
      },
    };
    using wasi = await loadWasiHost({
      wasmPath: "build/taglib-wasi.wasm",
      preopens: getPreopens(),
      fs,
    });
    const adapter = new WasiToTagLibAdapter(wasi);
    Object.assign(adapter, { isWasi: true });
    try {
      await expectRejects(
        () => openWasiPath(adapter, sourcePath, sourcePath, expected),
        FileOperationError,
        "changed while it was being read",
      );
      expect(rewritten).toStrictEqual(true);
      expect(wasi.tl_live_handle_count()).toStrictEqual(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("thin12 publication cleanup and absent parent identity", () => {
  it("leaves an unowned temp replacement after a successful no-replace publish", async () => {
    const dir = await mkdtemp(join(tmpdir(), "taglib-thin12-temp-"));
    const target = join(dir, "out.mp3");
    const bytes = await bytesAt(MP3);
    const expectation = captureDestinationExpectation(target);
    const sentinel = Uint8Array.from([0xde, 0xad, 0xbe, 0xef]);
    const fs = getNodeFsSync() as unknown as {
      linkSync: (from: string, to: string) => void;
    };
    const originalLink = fs.linkSync;
    let tempPath: string | undefined;
    let replaced = false;
    fs.linkSync = (from: string, to: string) => {
      originalLink(from, to);
      if (!replaced) {
        replaced = true;
        tempPath = from;
        renameSync(from, `${from}.moved`);
        writeFileSync(from, sentinel);
      }
    };
    try {
      const publishedIdentity = commitBytesSync(target, bytes, expectation);
      expect(publishedIdentity).toBeDefined();
    } finally {
      fs.linkSync = originalLink;
    }
    try {
      expect(replaced).toStrictEqual(true);
      expect(tempPath).toBeDefined();
      expect(
        existsSync(tempPath!),
        "cleanup must not unlink another owner's entry",
      ).toStrictEqual(true);
      expect(new Uint8Array(readFileSync(tempPath!))).toStrictEqual(sentinel);
      expect(await bytesAt(target)).toStrictEqual(bytes);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("refuses a missing destination when its parent identity is unavailable, including same-spelling directory replacement", async () => {
    const dir = await mkdtemp(join(tmpdir(), "taglib-thin12-parent-"));
    const parent = join(dir, "parent");
    mkdirSync(parent);
    const target = join(parent, "out.mp3");
    const resolvedParent = resolveRealPath(parent);
    expect(resolvedParent).toBeDefined();
    const fs = getNodeFsSync() as unknown as {
      statSync: (path: string) => unknown;
    };
    const originalStat = fs.statSync;
    let armed = true;
    fs.statSync = (path: string) => {
      const info = originalStat.call(fs, path) as Record<string, unknown>;
      if (armed && path === resolvedParent) {
        armed = false;
        return { ...info, ino: 0 };
      }
      return info;
    };
    let expectation: PublishExpectation;
    try {
      expectation = captureDestinationExpectation(target);
    } finally {
      fs.statSync = originalStat;
    }
    try {
      // Replace the parent directory at the exact same canonical spelling.
      renameSync(parent, `${parent}-old`);
      mkdirSync(parent);
      const bytes = await bytesAt(MP3);
      expectThrows(
        () => commitBytesSync(target, bytes, expectation),
        FileOperationError,
        "parent directory",
      );
      expect(
        existsSync(target),
        "nothing may be written into the replacement directory",
      ).toStrictEqual(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

function extensionAssistedMp3(base: Uint8Array): Uint8Array {
  // A 4 KiB leading APEv2 header block pushes the ID3v2 tag (and any APIC)
  // past the selector's 1 KiB content probe, so only filename-assisted
  // parsing admits the MP3 writer.
  const leading = new Uint8Array(4096);
  leading.set(encoder.encode("APETAGEX"), 0);
  const view = new DataView(leading.buffer);
  view.setUint32(8, 2000, true);
  view.setUint32(12, 4096, true);
  view.setUint32(20, 0x80000000, true);
  const out = new Uint8Array(leading.length + base.length);
  out.set(leading, 0);
  out.set(base, leading.length);
  return out;
}

for (const backend of [
  { id: "wasi", bufferMode: false },
  { id: "emscripten", bufferMode: true },
] as const) {
  describe(`[${backend.id}] thin12 path-based picture writer filename hint`, () => {
    beforeAll(async () => {
      await useSimpleBackend(backend.bufferMode);
    });

    it("copyCoverArt keeps the extension-assisted MP3 target hint for regular and copyAll", async () => {
      const dir = await mkdtemp(join(tmpdir(), "taglib-thin12-cover-"));
      try {
        const sourcePath = join(dir, "source.mp3");
        const targetPath = join(dir, "target.mp3");
        await writeFile(
          sourcePath,
          await applyCoverArt(await bytesAt(MP3), RED_PNG, "image/png"),
        );
        for (const options of [{}, { copyAll: true }] as const) {
          await writeFile(targetPath, extensionAssistedMp3(await bytesAt(MP3)));
          await copyCoverArt(sourcePath, targetPath, options);
          const tl = await TagLib.initialize({ forceWasmType: backend.id });
          const file = await tl.open(targetPath, { partial: false });
          try {
            const pictures = file.getPictures();
            expect(pictures.length, "copied cover present").toStrictEqual(1);
            expect(pictures[0]?.data).toStrictEqual(RED_PNG);
            expect(pictures[0]?.type).toStrictEqual("FrontCover");
          } finally {
            file.dispose();
          }
        }
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("importPictureWithType keeps the extension-assisted MP3 target hint", async () => {
      const dir = await mkdtemp(join(tmpdir(), "taglib-thin12-import-"));
      try {
        const targetPath = join(dir, "target.mp3");
        const imagePath = join(dir, "back.jpg");
        await writeFile(targetPath, extensionAssistedMp3(await bytesAt(MP3)));
        await writeFile(imagePath, BLUE_JPEG);
        await importPictureWithType(targetPath, imagePath, "BackCover", {
          mimeType: "image/jpeg",
        });
        const tl = await TagLib.initialize({ forceWasmType: backend.id });
        const file = await tl.open(targetPath, { partial: false });
        try {
          const pictures = file.getPictures();
          expect(pictures.length, "imported picture present").toStrictEqual(1);
          expect(pictures[0]?.type).toStrictEqual("BackCover");
          expect(pictures[0]?.data).toStrictEqual(BLUE_JPEG);
        } finally {
          file.dispose();
        }
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  });
}
