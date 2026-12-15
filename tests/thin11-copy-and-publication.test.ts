/**
 * Thin-11:
 *  - copyCoverArt opens its source through the normal path route (filename
 *    hint + descriptor generation verification), not anonymous buffer bytes
 *  - copyWithTags captures its destination expectation at operation entry
 *  - atomic temp verification uses lstat plus a regular-file check, and
 *    cleanup only removes an established-owned entry
 *  - an existing publication expectation requires a verified identity, and a
 *    destination whose identity cannot be established is indeterminate
 */
import {
  existsSync,
  lstatSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vite-plus/test";
import { FileOperationError } from "../src/errors.ts";
import { applyCoverArt, setBufferMode } from "../src/simple/index.ts";
import { copyCoverArt } from "../src/file-utils/index.ts";
import {
  _resetPlatformIO,
  _setPlatformIOForTesting,
  getPlatformIO,
  type PlatformIO,
} from "../src/runtime/platform-io.ts";
import { TagLib } from "../src/taglib.ts";
import {
  resolveFileIdentity,
  resolveTargetRelation,
} from "../src/utils/file.ts";
import { getNodeFsSync } from "../src/utils/node-fs.ts";
import { commitBytesSync } from "../src/utils/publish.ts";
import { RED_PNG } from "./test-utils.ts";
import { expectRejects, expectThrows } from "./_assert-helpers.ts";

const MP3 = "tests/test-files/mp3/kiss-snippet.mp3";
const FLAC = "tests/test-files/flac/kiss-snippet.flac";
const LARGE_MP3 = "tests/test-files/mp3/large-1_2MiB.mp3";
const BACKENDS = ["wasi", "emscripten"] as const;
type Backend = (typeof BACKENDS)[number];
const encoder = new TextEncoder();

afterEach(() => {
  _resetPlatformIO();
});

/** Force the WASI backend onto the buffer route (path contains ".."). */
async function inputFor(
  backend: Backend,
  dir: string,
  name: string,
): Promise<{ target: string; input: string }> {
  const target = join(dir, name);
  if (backend !== "wasi") return { target, input: target };
  const sub = join(dir, "sub");
  await mkdir(sub, { recursive: true });
  return { target, input: `${sub}${sep}..${sep}${name}` };
}

/** Wrap PlatformIO so the first read of `watched` runs `onRead` after it. */
function afterFirstRead(
  watched: string,
  onRead: () => Promise<void>,
): PlatformIO {
  const real = getPlatformIO();
  let fired = false;
  const run = async <T>(path: string, read: () => Promise<T>): Promise<T> => {
    const result = await read();
    if (!fired && path === watched) {
      fired = true;
      await onRead();
    }
    return result;
  };
  const wrapped: PlatformIO = {
    ...real,
    readFile: (path, expected) =>
      run(path, () => real.readFile(path, expected)),
  };
  if (real.readPartial) {
    const original = real.readPartial.bind(real);
    wrapped.readPartial = (path, headerSize, footerSize, expected) =>
      run(path, () => original(path, headerSize, footerSize, expected));
  }
  return wrapped;
}

async function makeCopySourceWithCover(): Promise<Uint8Array> {
  const withCover = await applyCoverArt(
    new Uint8Array(await readFile(MP3)),
    RED_PNG,
    "image/png",
  );
  // A 4 KiB leading APEv2 header block pushes the ID3v2 tag (and its APIC)
  // past the selector's 1 KiB buffer probe; only extension-selected path
  // parsing scans forward to it.
  const leading = new Uint8Array(4096);
  leading.set(encoder.encode("APETAGEX"), 0);
  const view = new DataView(leading.buffer);
  view.setUint32(8, 2000, true);
  view.setUint32(12, 4096, true);
  view.setUint32(20, 0x80000000, true);
  const out = new Uint8Array(leading.length + withCover.length);
  out.set(leading, 0);
  out.set(withCover, leading.length);
  return out;
}

for (const backend of [
  { id: "wasi", bufferMode: false },
  { id: "emscripten", bufferMode: true },
] as const) {
  describe(`[${backend.id}] thin11 copyCoverArt source route`, () => {
    beforeAll(() => {
      setBufferMode(backend.bufferMode);
    });

    it("copies artwork from a path whose APIC needs filename-assisted parsing, for regular and copyAll", async () => {
      const sourceBytes = await makeCopySourceWithCover();
      const targetBase = new Uint8Array(await readFile(MP3));
      for (const options of [{}, { copyAll: true }] as const) {
        const dir = await mkdtemp(join(tmpdir(), "taglib-thin11-cover-"));
        try {
          const sourcePath = join(dir, "source.mp3");
          const targetPath = join(dir, "target.mp3");
          await writeFile(sourcePath, sourceBytes);
          await writeFile(targetPath, targetBase);
          const reads: string[] = [];
          const real = getPlatformIO();
          _setPlatformIOForTesting({
            ...real,
            async readFile(path, expected) {
              reads.push(path);
              return real.readFile(path, expected);
            },
          });
          try {
            await copyCoverArt(sourcePath, targetPath, options);
          } finally {
            _resetPlatformIO();
          }
          if (backend.id === "wasi") {
            expect(
              reads.includes(sourcePath),
              "WASI must open the source by path, not materialize it",
            ).toStrictEqual(false);
          }
          const target = await TagLib.initialize({
            forceWasmType: backend.id,
          });
          const file = await target.open(targetPath);
          try {
            const pictures = file.getPictures();
            expect(pictures.length).toStrictEqual(1);
            expect(pictures[0]?.data).toStrictEqual(RED_PNG);
            expect(pictures[0]?.type).toStrictEqual("FrontCover");
          } finally {
            file.dispose();
          }
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      }
    });
  });
}

describe("thin11 copyWithTags destination expectation", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] refuses a destination created while the source is opening (full and partial sources)`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      for (const sourceFixture of [MP3, LARGE_MP3]) {
        const dir = await mkdtemp(join(tmpdir(), "taglib-thin11-copy-"));
        try {
          const { target: sourceTarget, input: sourceInput } = await inputFor(
            backend,
            dir,
            "source.mp3",
          );
          const sourceBytes = new Uint8Array(await readFile(sourceFixture));
          await writeFile(sourceTarget, sourceBytes);
          const dest = join(dir, "dest.mp3");
          const intruder = new Uint8Array(await readFile(FLAC));
          let created = false;
          _setPlatformIOForTesting(
            afterFirstRead(sourceInput, async () => {
              created = true;
              await writeFile(dest, intruder);
            }),
          );
          try {
            await expectRejects(
              () => tl.copyWithTags(sourceInput, dest, { title: "Copied" }),
              FileOperationError,
              "changed before the save could be committed",
            );
          } finally {
            _resetPlatformIO();
          }
          expect(
            created,
            `${sourceFixture}: destination was created during source open`,
          ).toStrictEqual(true);
          expect(
            new Uint8Array(await readFile(dest)),
            "the created destination must not be overwritten",
          ).toStrictEqual(intruder);
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      }
    });

    it.skipIf(process.platform === "win32")(
      `[${backend}] refuses a destination symlink retargeted while the source is opening`,
      async () => {
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const dir = await mkdtemp(join(tmpdir(), "taglib-thin11-link-"));
        try {
          const { target: sourceTarget, input: sourceInput } = await inputFor(
            backend,
            dir,
            "source.mp3",
          );
          await writeFile(sourceTarget, new Uint8Array(await readFile(MP3)));
          const destA = join(dir, "a.mp3");
          const destB = join(dir, "b.mp3");
          const alias = join(dir, "alias.mp3");
          const originalA = new Uint8Array(await readFile(MP3));
          const originalB = new Uint8Array(await readFile(FLAC));
          await writeFile(destA, originalA);
          await writeFile(destB, originalB);
          await symlink(destA, alias);
          let retargeted = false;
          _setPlatformIOForTesting(
            afterFirstRead(sourceInput, async () => {
              retargeted = true;
              await rm(alias, { force: true });
              await symlink(destB, alias);
            }),
          );
          try {
            await expectRejects(
              () => tl.copyWithTags(sourceInput, alias, { title: "Copied" }),
              FileOperationError,
              "changed before the save could be committed",
            );
          } finally {
            _resetPlatformIO();
          }
          expect(retargeted).toStrictEqual(true);
          expect(new Uint8Array(await readFile(destA))).toStrictEqual(
            originalA,
          );
          expect(new Uint8Array(await readFile(destB))).toStrictEqual(
            originalB,
          );
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      },
    );
  }
});

type PatchableNodeFs = {
  openSync: (path: string, flags: string | number, mode?: number) => number;
  closeSync: (fd: number) => void;
  lstatSync: (path: string) => {
    isSymbolicLink?: boolean | (() => boolean);
    isFile?: boolean | (() => boolean);
    ino?: number;
    [key: string]: unknown;
  };
  statSync: (path: string) => { ino?: number; [key: string]: unknown };
};

describe("thin11 temp verification and cleanup", () => {
  it("rejects a temp replaced by a symlink to the moved written file, leaving the destination intact", async () => {
    const dir = await mkdtemp(join(tmpdir(), "taglib-thin11-tmp-link-"));
    const target = join(dir, "out.mp3");
    const original = new Uint8Array(await readFile(MP3));
    const replacement = new Uint8Array(await readFile(FLAC));
    await writeFile(target, original);
    const expectation = {
      kind: "existing" as const,
      identity: resolveFileIdentity(target)!,
    };
    const fs = getNodeFsSync() as unknown as PatchableNodeFs;
    const originalOpen = fs.openSync;
    const originalClose = fs.closeSync;
    let tempPath: string | undefined;
    let replaced = false;
    fs.openSync = function (path: string, flags: string | number, mode) {
      const fd = originalOpen.call(fs, path, flags, mode);
      if (String(path).includes(".taglib-") && String(path).endsWith(".tmp")) {
        tempPath = String(path);
      }
      return fd;
    };
    fs.closeSync = function (fd: number) {
      originalClose.call(fs, fd);
      if (tempPath !== undefined && !replaced) {
        replaced = true;
        const moved = `${tempPath}.moved`;
        renameSync(tempPath, moved);
        symlinkSync(moved, tempPath);
      }
    };
    try {
      expectThrows(
        () => commitBytesSync(target, replacement, expectation),
        FileOperationError,
        "changed before the save could be committed",
      );
      expect(replaced).toStrictEqual(true);
      expect(
        lstatSync(target).isFile(),
        "destination must remain the original regular file",
      ).toStrictEqual(true);
      expect(new Uint8Array(readFileSync(target))).toStrictEqual(original);
      expect(tempPath).toBeDefined();
      expect(
        lstatSync(tempPath!).isSymbolicLink(),
        "unowned replacement entry must not be unlinked",
      ).toStrictEqual(true);
    } finally {
      fs.openSync = originalOpen;
      fs.closeSync = originalClose;
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects a temp replaced by a regular file and leaves that replacement alone", async () => {
    const dir = await mkdtemp(join(tmpdir(), "taglib-thin11-tmp-file-"));
    const target = join(dir, "out.mp3");
    const original = new Uint8Array(await readFile(MP3));
    const replacement = new Uint8Array(await readFile(FLAC));
    const sentinel = Uint8Array.from([0xaa, 0xbb, 0xcc]);
    await writeFile(target, original);
    const expectation = {
      kind: "existing" as const,
      identity: resolveFileIdentity(target)!,
    };
    const fs = getNodeFsSync() as unknown as PatchableNodeFs;
    const originalOpen = fs.openSync;
    const originalClose = fs.closeSync;
    let tempPath: string | undefined;
    let replaced = false;
    fs.openSync = function (path: string, flags: string | number, mode) {
      const fd = originalOpen.call(fs, path, flags, mode);
      if (String(path).includes(".taglib-") && String(path).endsWith(".tmp")) {
        tempPath = String(path);
      }
      return fd;
    };
    fs.closeSync = function (fd: number) {
      originalClose.call(fs, fd);
      if (tempPath !== undefined && !replaced) {
        replaced = true;
        const other = `${tempPath}.other`;
        writeFileSync(other, sentinel);
        rmSync(tempPath, { force: true });
        renameSync(other, tempPath);
      }
    };
    try {
      expectThrows(
        () => commitBytesSync(target, replacement, expectation),
        FileOperationError,
        "changed before the save could be committed",
      );
      expect(replaced).toStrictEqual(true);
      expect(new Uint8Array(readFileSync(target))).toStrictEqual(original);
      expect(
        new Uint8Array(readFileSync(tempPath!)),
        "replacement temp must not be unlinked",
      ).toStrictEqual(sentinel);
    } finally {
      fs.openSync = originalOpen;
      fs.closeSync = originalClose;
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("leaves the temp entry when its pathname identity cannot be captured", async () => {
    const dir = await mkdtemp(join(tmpdir(), "taglib-thin11-tmp-id-"));
    const target = join(dir, "out.mp3");
    const bytes = new Uint8Array(await readFile(MP3));
    const fs = getNodeFsSync() as unknown as PatchableNodeFs;
    const originalOpen = fs.openSync;
    const originalStat = fs.statSync;
    const originalLstat = fs.lstatSync;
    let tempPath: string | undefined;
    fs.openSync = function (path: string, flags: string | number, mode) {
      const fd = originalOpen.call(fs, path, flags, mode);
      if (String(path).includes(".taglib-") && String(path).endsWith(".tmp")) {
        tempPath = String(path);
      }
      return fd;
    };
    fs.statSync = (path: string) =>
      path === tempPath
        ? { ...originalStat.call(fs, path), ino: 0 }
        : originalStat.call(fs, path);
    fs.lstatSync = (path: string) => {
      const info = originalLstat.call(fs, path);
      if (path !== tempPath) return info;
      const isFile = info.isFile;
      const isSymbolicLink = info.isSymbolicLink;
      const patched: {
        ino?: number;
        isFile?: boolean | (() => boolean);
        isSymbolicLink?: boolean | (() => boolean);
        [key: string]: unknown;
      } = { ...info, ino: 0 };
      if (isFile !== undefined) {
        patched.isFile =
          typeof isFile === "function" ? isFile.bind(info) : isFile;
      }
      if (isSymbolicLink !== undefined) {
        patched.isSymbolicLink =
          typeof isSymbolicLink === "function"
            ? isSymbolicLink.bind(info)
            : isSymbolicLink;
      }
      return patched;
    };
    try {
      expectThrows(
        () => commitBytesSync(target, bytes, { kind: "absent" }),
        FileOperationError,
        "identity",
      );
      expect(tempPath).toBeDefined();
      expect(
        existsSync(tempPath!),
        "cleanup must not unlink a temp whose ownership cannot be proven",
      ).toStrictEqual(true);
      expect(existsSync(target)).toStrictEqual(false);
    } finally {
      fs.openSync = originalOpen;
      fs.statSync = originalStat;
      fs.lstatSync = originalLstat;
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("thin11 existing destination identity requirement", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] refuses save-as when an existing destination has no verified identity (full and partial)`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      for (const partial of [false, true]) {
        const dir = await mkdtemp(join(tmpdir(), "taglib-thin11-dest-id-"));
        try {
          const { target: sourceTarget, input: sourceInput } = await inputFor(
            backend,
            dir,
            "source.mp3",
          );
          await writeFile(sourceTarget, new Uint8Array(await readFile(MP3)));
          const dest = join(dir, "dest.mp3");
          const originalDest = new Uint8Array(await readFile(FLAC));
          await writeFile(dest, originalDest);
          const fs = getNodeFsSync() as unknown as PatchableNodeFs;
          const originalStat = fs.statSync;
          fs.statSync = (path: string) =>
            path === dest
              ? { ...originalStat.call(fs, path), ino: 0 }
              : originalStat.call(fs, path);
          try {
            const file = await tl.open(
              sourceInput,
              partial
                ? { partial: true, maxHeaderSize: 4096, maxFooterSize: 1024 }
                : { partial: false },
            );
            try {
              file.tag().setTitle("Overwrite?");
              await expectRejects(
                () => file.saveToFile(dest),
                FileOperationError,
                "identity",
              );
            } finally {
              file.dispose();
            }
          } finally {
            fs.statSync = originalStat;
          }
          expect(
            new Uint8Array(await readFile(dest)),
            "destination must not be overwritten",
          ).toStrictEqual(originalDest);
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      }
    });
  }

  it("copyWithTags refuses an existing destination with no verified identity", async () => {
    const tl = await TagLib.initialize({ forceWasmType: "wasi" });
    const dir = await mkdtemp(join(tmpdir(), "taglib-thin11-copy-id-"));
    try {
      const source = join(dir, "source.mp3");
      const dest = join(dir, "dest.mp3");
      await writeFile(source, new Uint8Array(await readFile(MP3)));
      const originalDest = new Uint8Array(await readFile(FLAC));
      await writeFile(dest, originalDest);
      const fs = getNodeFsSync() as unknown as PatchableNodeFs;
      const originalStat = fs.statSync;
      fs.statSync = (path: string) =>
        path === dest
          ? { ...originalStat.call(fs, path), ino: 0 }
          : originalStat.call(fs, path);
      try {
        await expectRejects(
          () => tl.copyWithTags(source, dest, { title: "Copied" }),
          FileOperationError,
          "identity",
        );
      } finally {
        fs.statSync = originalStat;
      }
      expect(new Uint8Array(await readFile(dest))).toStrictEqual(originalDest);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("treats an existing destination without identity as indeterminate and refuses a direct commit", async () => {
    const dir = await mkdtemp(join(tmpdir(), "taglib-thin11-relation-id-"));
    try {
      const target = join(dir, "out.mp3");
      const original = new Uint8Array(await readFile(MP3));
      await writeFile(target, original);
      const fs = getNodeFsSync() as unknown as PatchableNodeFs;
      const originalStat = fs.statSync;
      fs.statSync = (path: string) =>
        path === target
          ? { ...originalStat.call(fs, path), ino: 0 }
          : originalStat.call(fs, path);
      const replacement = new Uint8Array(await readFile(FLAC));
      try {
        expect(
          resolveTargetRelation(undefined, undefined, target).relation,
        ).toStrictEqual("indeterminate");
        expectThrows(
          () =>
            commitBytesSync(target, replacement, {
              kind: "existing",
            } as never),
          FileOperationError,
          "identity",
        );
      } finally {
        fs.statSync = originalStat;
      }
      expect(new Uint8Array(await readFile(target))).toStrictEqual(original);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
