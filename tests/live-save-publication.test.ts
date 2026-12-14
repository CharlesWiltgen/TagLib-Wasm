/**
 * Persistence/publication cleanup regressions: full handles save their live
 * object, publication is transactional (symlink realpath, identity version,
 * hard links, permissions), and a save-as resets the live baseline.
 */
import { afterAll, describe, expect, it } from "vite-plus/test";
import {
  chmod,
  link,
  lstat,
  mkdtemp,
  readFile,
  readlink,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TagLib } from "../src/taglib.ts";
import { FileOperationError } from "../src/errors.ts";
import { expectRejects, expectThrows } from "./_assert-helpers.ts";
import {
  cleanupTempFiles,
  createTempFile,
  TEST_PICTURES,
} from "./test-utils.ts";

const MP3 = join(process.cwd(), "tests/test-files/mp3/kiss-snippet.mp3");
const FLAC = join(process.cwd(), "tests/test-files/flac/kiss-snippet.flac");
const WINDOWS = {
  partial: true,
  maxHeaderSize: 4096,
  maxFooterSize: 1024,
} as const;
type Backend = "wasi" | "emscripten";
const BACKENDS: readonly Backend[] = ["wasi", "emscripten"];
const enc = new TextEncoder();
const latin1 = new TextDecoder("latin1");

afterAll(cleanupTempFiles);

async function bytesAt(path: string): Promise<Uint8Array<ArrayBuffer>> {
  return Uint8Array.from(await readFile(path));
}

async function titleAt(backend: Backend, path: string): Promise<string> {
  const tl = await TagLib.initialize({ forceWasmType: backend });
  const file = await tl.open(await bytesAt(path), { partial: false });
  try {
    return file.tag().title ?? "";
  } finally {
    file.dispose();
  }
}

function cat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

function withId3v1(bytes: Uint8Array): Uint8Array {
  const tag = new Uint8Array(128);
  tag.set(enc.encode("TAG"), 0);
  tag.set(enc.encode("V1 Title"), 3);
  tag.set(enc.encode("V1 Artist"), 33);
  tag.set(enc.encode("V1 Comment"), 97);
  tag[127] = 17;
  return cat(bytes, tag);
}

function hasId3v1(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 128 &&
    latin1.decode(bytes.subarray(bytes.length - 128, bytes.length - 125)) ===
      "TAG"
  );
}

describe("full handle source identity", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] rejects a replaced source for saveToFile() and save()`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const path = await createTempFile(".mp3");
      await writeFile(path, await bytesAt(MP3));
      const replacement = await bytesAt(FLAC);
      const file = await tl.open(path, { partial: false });
      try {
        file.tag().setTitle("Stale Edit");
        await writeFile(path, replacement);
        await expectRejects(
          () => file.saveToFile(),
          FileOperationError,
          "changed since it was opened",
        );
        expect(await bytesAt(path)).toStrictEqual(replacement);

        file.tag().setTitle("Stale Sync");
        expectThrows(
          () => file.save(),
          FileOperationError,
          "changed since it was opened",
        );
        expect(await bytesAt(path)).toStrictEqual(replacement);
      } finally {
        file.dispose();
        await rm(path).catch(() => {});
      }
    });
  }

  it("[emscripten] detects a same-inode modification by size/version", async () => {
    const tl = await TagLib.initialize({ forceWasmType: "emscripten" });
    const path = await createTempFile(".mp3");
    const original = await bytesAt(MP3);
    await writeFile(path, original);
    const file = await tl.open(path, { partial: false });
    try {
      const before = await stat(path);
      file.tag().setTitle("Stale");
      // Same inode, different bytes/length.
      await writeFile(path, withId3v1(original));
      const after = await stat(path);
      expect(after.ino).toStrictEqual(before.ino);
      await expectRejects(
        () => file.saveToFile(),
        FileOperationError,
        "changed since it was opened",
      );
      expect(await bytesAt(path)).toStrictEqual(withId3v1(original));
    } finally {
      file.dispose();
      await rm(path).catch(() => {});
    }
  });
});

describe("publication failure and retry", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] retries a failed publication without applying the picture twice`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const dir = await mkdtemp(join(tmpdir(), "taglib-publish-"));
      const bad = join(dir, "missing", "out.mp3");
      const good = join(dir, "out.mp3");
      const file = await tl.open(await bytesAt(MP3), { partial: false });
      try {
        file.addPicture(TEST_PICTURES.frontCover);
        await expectRejects(() => file.saveToFile(bad), FileOperationError);
        expect(file.getPictures()).toHaveLength(1);
        await file.saveToFile(good);
        expect(file.getPictures()).toHaveLength(1);
        const reopened = await tl.open(await bytesAt(good), {
          partial: false,
        });
        try {
          const pictures = reopened.getPictures();
          expect(pictures).toHaveLength(1);
          expect(pictures[0].data).toStrictEqual(TEST_PICTURES.frontCover.data);
        } finally {
          reopened.dispose();
        }
      } finally {
        file.dispose();
        await rm(dir, { recursive: true, force: true });
      }
    });
  }
});

describe.skipIf(process.platform === "win32")("symlink publication", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] updates the target and preserves the symlink`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const dir = await mkdtemp(join(tmpdir(), "taglib-symlink-"));
      const original = join(dir, "original.mp3");
      const alias = join(dir, "alias.mp3");
      await writeFile(original, await bytesAt(MP3));
      await symlink(original, alias);
      const file = await tl.open(alias, { partial: false });
      try {
        file.tag().setTitle("Via Symlink");
        await file.saveToFile();
      } finally {
        file.dispose();
      }
      try {
        expect((await lstat(alias)).isSymbolicLink()).toStrictEqual(true);
        expect(await readlink(alias)).toStrictEqual(original);
        expect(await titleAt(backend, original)).toStrictEqual("Via Symlink");
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  }
});

describe.skipIf(process.platform === "win32")("publication permissions", () => {
  it("preserves the source mode and creates new files quietly", async () => {
    const tl = await TagLib.initialize({ forceWasmType: "wasi" });
    const dir = await mkdtemp(join(tmpdir(), "taglib-mode-"));
    const src = join(dir, "src.mp3");
    const created = join(dir, "new.mp3");
    await writeFile(src, await bytesAt(MP3));
    await chmod(src, 0o600);
    const file = await tl.open(src, { partial: false });
    try {
      file.tag().setTitle("Mode Preserved");
      await file.saveToFile();
      expect((await stat(src)).mode & 0o777).toStrictEqual(0o600);
      file.tag().setTitle("New Destination");
      await file.saveToFile(created);
      expect((await stat(created)).mode & 0o777).toStrictEqual(0o600);
    } finally {
      file.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("partial save-as baseline", () => {
  it("[emscripten] does not resurrect ID3v1 and keeps save() on the source", async () => {
    const tl = await TagLib.initialize({ forceWasmType: "emscripten" });
    const src = await createTempFile(".mp3");
    const a = await createTempFile(".mp3");
    const b = await createTempFile(".mp3");
    await writeFile(src, withId3v1(await bytesAt(MP3)));
    const file = await tl.open(src, WINDOWS);
    try {
      expectThrows(
        () => file.getFileBuffer(),
        FileOperationError,
        "partially loaded",
      );
      file.tag().setTitle("Removed V1");
      await file.saveToFile(a, { id3v1: "remove" });
      expect(hasId3v1(await bytesAt(a))).toStrictEqual(false);
      await file.saveToFile(b, { id3v1: "keep" });
      expect(hasId3v1(await bytesAt(b))).toStrictEqual(false);
      file.tag().setTitle("Source Updated");
      expect(file.save()).toStrictEqual(true);
    } finally {
      file.dispose();
    }
    try {
      expect(await titleAt("emscripten", src)).toStrictEqual("Source Updated");
    } finally {
      await rm(src).catch(() => {});
      await rm(a).catch(() => {});
      await rm(b).catch(() => {});
    }
  });
});

describe("partial edits during an async save", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] keeps edits made while the save is in flight`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const dst = await createTempFile(".mp3");
      const dst2 = await createTempFile(".mp3");
      const file = await tl.open(
        new File([await bytesAt(MP3)], "src.mp3"),
        WINDOWS,
      );
      try {
        expectThrows(
          () => file.getFileBuffer(),
          FileOperationError,
          "partially loaded",
        );
        file.tag().setTitle("First");
        const pending = file.saveToFile(dst);
        file.tag().setArtist("Second");
        await pending;
        expect(file.tag().title).toStrictEqual("First");
        expect(file.tag().artist).toStrictEqual("Second");
        await file.saveToFile(dst2);
      } finally {
        file.dispose();
      }
      try {
        const reopened = await tl.open(await bytesAt(dst2), {
          partial: false,
        });
        try {
          expect(reopened.tag().title).toStrictEqual("First");
          expect(reopened.tag().artist).toStrictEqual("Second");
        } finally {
          reopened.dispose();
        }
      } finally {
        await rm(dst).catch(() => {});
        await rm(dst2).catch(() => {});
      }
    });
  }
});

// Keep the hard-link import covered by a direct full-handle publication
// check: linked inodes are written through, never split by rename.
describe.skipIf(process.platform === "win32")("hard link publication", () => {
  it("[wasi] writes through a hard-linked destination", async () => {
    const tl = await TagLib.initialize({ forceWasmType: "wasi" });
    const dir = await mkdtemp(join(tmpdir(), "taglib-link-"));
    const src = join(dir, "src.mp3");
    const alias = join(dir, "alias.mp3");
    await writeFile(src, await bytesAt(MP3));
    await link(src, alias);
    const ino = (await stat(src)).ino;
    const file = await tl.open(src, { partial: false });
    try {
      file.tag().setTitle("Through Link");
      await file.saveToFile();
    } finally {
      file.dispose();
    }
    try {
      expect((await stat(src)).ino).toStrictEqual(ino);
      expect((await stat(alias)).ino).toStrictEqual(ino);
      expect(await titleAt("wasi", alias)).toStrictEqual("Through Link");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
