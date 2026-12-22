/**
 * Path binding must let the filesystem resolve traversal and separators on
 * POSIX: lexical `..` collapsing breaks symlinked directories, and rewriting
 * backslashes redirects literal filenames.
 */
import { describe, expect, it, vi } from "vite-plus/test";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TagLib } from "../src/taglib.ts";
import {
  _resetPlatformIO,
  _setPlatformIOForTesting,
  getPlatformIO,
} from "../src/runtime/platform-io.ts";
import {
  applyTags,
  applyTagsToFile,
  editTagsBatch,
  readTags,
  writeTagsBatch,
} from "../src/simple.ts";
import { toWasiPath } from "../src/taglib/open-audio-file.ts";
import { resolveAbsolutePath } from "../src/utils/file.ts";
import {
  joinDisplayPath,
  joinHostPath,
  splitHostPath,
} from "../src/utils/path.ts";
import {
  bytesContent,
  captureDestinationExpectation,
  commitContent,
} from "../src/utils/publish.ts";
import { exportFolderMetadata, scanFolder } from "../src/folder-api/index.ts";
import { expectRejects, expectThrows } from "./_assert-helpers.ts";

const MP3 = join(process.cwd(), "tests/test-files/mp3/kiss-snippet.mp3");
type Backend = "wasi" | "emscripten";
const BACKENDS: readonly Backend[] = ["wasi", "emscripten"];

async function titledMp3(title: string): Promise<Uint8Array> {
  const tl = await TagLib.initialize({ forceWasmType: "emscripten" });
  const file = await tl.open(new Uint8Array(await readFile(MP3)), {
    partial: false,
  });
  try {
    file.tag().setTitle(title);
    expect(file.save()).toStrictEqual(true);
    return Uint8Array.from(file.getFileBuffer());
  } finally {
    file.dispose();
  }
}

async function titleAt(
  backend: Backend,
  path: string,
): Promise<string | undefined> {
  const tl = await TagLib.initialize({ forceWasmType: backend });
  const file = await tl.open(new Uint8Array(await readFile(path)), {
    partial: false,
  });
  try {
    return file.tag().title;
  } finally {
    file.dispose();
  }
}

/** A symlinked directory whose traversal shape resolves into `archive/`. */
async function traversalFixture(prefix: string) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  const music = join(dir, "music");
  const archive = join(dir, "archive");
  const disc = join(archive, "disc");
  await mkdir(music);
  await mkdir(disc, { recursive: true });
  const musicSong = join(music, "song.mp3");
  const archiveSong = join(archive, "song.mp3");
  await writeFile(musicSong, await titledMp3("Music Song"));
  await writeFile(archiveSong, await titledMp3("Archive Song"));
  await symlink(disc, join(music, "link"));
  return {
    dir,
    musicSong,
    archiveSong,
    logical: `${music}/link/../song.mp3`,
  };
}

describe.skipIf(process.platform === "win32")("POSIX path resolution", () => {
  it("binds relative paths without collapsing .. or rewriting separators", () => {
    const cwd = process.cwd().replace(/\/+$/, "");
    expect(resolveAbsolutePath("music/link/../song.mp3")).toStrictEqual(
      `${cwd}/music/link/../song.mp3`,
    );
    expect(resolveAbsolutePath("/music/back\\slash.mp3")).toStrictEqual(
      "/music/back\\slash.mp3",
    );
  });

  it("needs the current folder for a relative path only", () => {
    const gone = Object.assign(new Error("ENOENT: uv_cwd"), { code: "ENOENT" });
    const cwd = vi.spyOn(process, "cwd").mockImplementation(() => {
      throw gone;
    });
    try {
      if (process.platform !== "win32") {
        expect(resolveAbsolutePath("/music/a.mp3")).toStrictEqual(
          "/music/a.mp3",
        );
      }
      const error = expectThrows(
        () => resolveAbsolutePath("a.mp3"),
        "FILE_NOT_FOUND",
        "a.mp3",
      );
      expect(error.cause).toBe(gone);
    } finally {
      cwd.mockRestore();
    }
  });

  for (const backend of BACKENDS) {
    it(`[${backend}] opens the filesystem-resolved file through a symlinked directory and ..`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const dir = await mkdtemp(join(tmpdir(), "taglib-path-sem-"));
      try {
        const music = join(dir, "music");
        const archive = join(dir, "archive");
        const inner = join(archive, "inner");
        await mkdir(music);
        await mkdir(inner, { recursive: true });
        await writeFile(
          join(archive, "song.mp3"),
          await titledMp3("Archive Song"),
        );
        await writeFile(join(music, "song.mp3"), await titledMp3("Music Song"));
        await symlink(inner, join(music, "link"));
        const logicalPath = `${music}/link/../song.mp3`;
        const file = await tl.open(logicalPath, { partial: false });
        try {
          expect(file.tag().title).toStrictEqual("Archive Song");
        } finally {
          file.dispose();
        }
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it(`[${backend}] synchronously saves in place through a symlinked directory and ..`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const fixture = await traversalFixture("taglib-path-sync-");
      try {
        const file = await tl.open(fixture.logical, { partial: false });
        try {
          file.tag().setTitle("Synced Archive Song");
          expect(file.save()).toStrictEqual(true);
        } finally {
          file.dispose();
        }
        expect(await titleAt(backend, fixture.archiveSong)).toStrictEqual(
          "Synced Archive Song",
        );
        expect(await titleAt(backend, fixture.musicSong)).toStrictEqual(
          "Music Song",
        );
        expect(
          (await lstat(join(fixture.dir, "music", "link"))).isSymbolicLink(),
        ).toStrictEqual(true);
      } finally {
        await rm(fixture.dir, { recursive: true, force: true });
      }
    });

    it(`[${backend}] rejects an explicit equivalent-path save after the source is replaced`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const fixture = await traversalFixture("taglib-path-replaced-");
      try {
        const file = await tl.open(fixture.archiveSong, { partial: false });
        try {
          file.tag().setTitle("Stale Edit");
          await writeFile(
            `${fixture.archiveSong}.new`,
            await titledMp3("Replacement Song"),
          );
          await rename(`${fixture.archiveSong}.new`, fixture.archiveSong);
          await expectRejects(
            () => file.saveToFile(fixture.logical),
            "FILE_CHANGED",
            "changed before the save was finished",
          );
        } finally {
          file.dispose();
        }
        expect(await titleAt(backend, fixture.archiveSong)).toStrictEqual(
          "Replacement Song",
        );
        expect(await titleAt(backend, fixture.musicSong)).toStrictEqual(
          "Music Song",
        );
      } finally {
        await rm(fixture.dir, { recursive: true, force: true });
      }
    });

    it(`[${backend}] preserves a POSIX filename containing a backslash`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const dir = await mkdtemp(join(tmpdir(), "taglib-path-backslash-"));
      try {
        const oddPath = `${dir}/back\\slash.mp3`;
        await writeFile(oddPath, await titledMp3("Backslash Song"));
        const file = await tl.open(oddPath, { partial: false });
        try {
          expect(file.tag().title).toStrictEqual("Backslash Song");
        } finally {
          file.dispose();
        }
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  }
});

describe("Windows path resolution", () => {
  it("binds current-drive-rooted forms to the current drive", () => {
    const platform = { windows: true, cwd: "D:\\work\\dir" };
    expect(resolveAbsolutePath("/C/song.mp3", platform)).toStrictEqual(
      "D:/C/song.mp3",
    );
    expect(resolveAbsolutePath("/music/song.mp3", platform)).toStrictEqual(
      "D:/music/song.mp3",
    );
    expect(resolveAbsolutePath("\\music\\song.mp3", platform)).toStrictEqual(
      "D:\\music\\song.mp3",
    );
    expect(toWasiPath("/C/song.mp3", platform)).toStrictEqual("/D/C/song.mp3");
    expect(toWasiPath("/music/song.mp3", platform)).toStrictEqual(
      "/D/music/song.mp3",
    );
  });

  it("binds same-drive drive-relative paths and rejects other-drive forms", () => {
    expect(
      resolveAbsolutePath("C:foo.mp3", { windows: true, cwd: "C:\\work" }),
    ).toStrictEqual("C:\\work\\foo.mp3");
    expect(
      toWasiPath("C:foo.mp3", { windows: true, cwd: "C:\\work" }),
    ).toStrictEqual("/C/work/foo.mp3");
    const otherDrive = { windows: true, cwd: "D:\\work" };
    expectThrows(
      () => resolveAbsolutePath("C:foo.mp3", otherDrive),
      "INVALID_ARGUMENT",
      "drive",
    );
    expectThrows(
      () => toWasiPath("C:foo.mp3", otherDrive),
      "INVALID_ARGUMENT",
      "drive",
    );
  });
});

describe("platform path grammar", () => {
  it("splits and joins with host-specific separators", () => {
    const posix = { windows: false };
    expect(splitHostPath("/music/covers\\song.mp3", posix)).toStrictEqual({
      parent: "/music",
      leaf: "covers\\song.mp3",
    });
    expect(joinHostPath("/music/covers\\", "song.mp3", posix)).toStrictEqual(
      "/music/covers\\/song.mp3",
    );
    const win = { windows: true };
    expect(splitHostPath("C:\\music\\song.mp3", win)).toStrictEqual({
      parent: "C:\\music",
      leaf: "song.mp3",
    });
    expect(joinHostPath("C:\\music", "song.mp3", win)).toStrictEqual(
      "C:\\music\\song.mp3",
    );
  });

  it("joins display paths keeping the caller's slash spelling", () => {
    const posix = { windows: false };
    expect(joinDisplayPath("album\\", "song.mp3", posix)).toStrictEqual(
      "album\\/song.mp3",
    );
    expect(joinDisplayPath("/", "song.mp3", posix)).toStrictEqual("/song.mp3");
    expect(joinDisplayPath("", "song.mp3", posix)).toStrictEqual("song.mp3");
    const win = { windows: true };
    expect(joinDisplayPath("C:\\music", "song.mp3", win)).toStrictEqual(
      "C:\\music/song.mp3",
    );
    expect(joinDisplayPath("C:\\", "song.mp3", win)).toStrictEqual(
      "C:\\song.mp3",
    );
  });
});

describe.skipIf(process.platform === "win32")(
  "POSIX destination path grammar",
  () => {
    it("keeps a literal backslash in an absent destination's leaf", async () => {
      const dir = await mkdtemp(join(tmpdir(), "taglib-path-dest-slash-"));
      try {
        const music = join(dir, "music");
        await mkdir(join(music, "covers"), { recursive: true });
        const target = `${music}/covers\\song.mp3`;
        const bytes = Uint8Array.from([1, 2, 3, 4]);
        commitContent(target, () => bytesContent(bytes), {
          expectation: captureDestinationExpectation(target),
        });
        expect(new Uint8Array(await readFile(target))).toStrictEqual(bytes);
        await expectRejects(
          () => stat(join(music, "covers", "song.mp3")),
          Error,
        );
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("joins under a parent directory whose name ends with a backslash", async () => {
      const dir = await mkdtemp(join(tmpdir(), "taglib-path-dest-parent-"));
      try {
        const parent = `${dir}/covers\\`;
        await mkdir(parent);
        const target = `${parent}/song.mp3`;
        const bytes = Uint8Array.from([5, 6, 7, 8]);
        commitContent(target, () => bytesContent(bytes), {
          expectation: captureDestinationExpectation(target),
        });
        expect(new Uint8Array(await readFile(target))).toStrictEqual(bytes);
        await expectRejects(() => stat(`${dir}/covers\\song.mp3`), Error);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  },
);

describe.skipIf(process.platform === "win32")(
  "path binding across async boundaries",
  () => {
    const cwd = process.cwd();

    for (const backend of BACKENDS) {
      it(`[${backend}] binds a relative TagLib.open path before the first await`, async () => {
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const dir = await mkdtemp(join(tmpdir(), "taglib-path-cwd-open-"));
        const oldDeep = join(dir, "old", "deep");
        const newDeep = join(dir, "new", "deep");
        await mkdir(oldDeep, { recursive: true });
        await mkdir(newDeep, { recursive: true });
        const song = join(dir, "old", "song.mp3");
        await writeFile(song, await titledMp3("Bound Source"));
        try {
          process.chdir(oldDeep);
          const pending = tl.open("../song.mp3", { partial: false });
          process.chdir(newDeep);
          const file = await pending;
          try {
            expect(file.tag().title).toStrictEqual("Bound Source");
          } finally {
            file.dispose();
          }
        } finally {
          process.chdir(cwd);
          await rm(dir, { recursive: true, force: true });
        }
      });
    }

    it("binds relative applyTagsToFile/readTags/applyTags paths before init resolves", async () => {
      const dir = await mkdtemp(join(tmpdir(), "taglib-path-cwd-simple-"));
      const oldDir = join(dir, "old");
      const newDir = join(dir, "new");
      await mkdir(oldDir, { recursive: true });
      await mkdir(newDir, { recursive: true });
      const oldSong = join(oldDir, "song.mp3");
      const newSong = join(newDir, "song.mp3");
      await writeFile(oldSong, await titledMp3("Old Song"));
      await writeFile(newSong, await titledMp3("New Song"));
      try {
        process.chdir(oldDir);
        const pendingWrite = applyTagsToFile("song.mp3", {
          title: "Bound Edit",
        });
        process.chdir(newDir);
        await pendingWrite;
        expect(await titleAt("wasi", oldSong)).toStrictEqual("Bound Edit");
        expect(await titleAt("wasi", newSong)).toStrictEqual("New Song");

        process.chdir(oldDir);
        const pendingRead = readTags("song.mp3");
        process.chdir(newDir);
        const tags = await pendingRead;
        expect(tags.title).toStrictEqual(["Bound Edit"]);

        process.chdir(oldDir);
        const pendingApply = applyTags("song.mp3", { genre: "Bound Genre" });
        process.chdir(newDir);
        const { bytes: modified } = await pendingApply;
        expect((await readTags(modified)).genre).toStrictEqual(["Bound Genre"]);
        expect((await readTags(modified)).title).toStrictEqual(["Bound Edit"]);
        expect(await titleAt("wasi", oldSong)).toStrictEqual("Bound Edit");
        expect(await titleAt("wasi", newSong)).toStrictEqual("New Song");
      } finally {
        process.chdir(cwd);
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("binds relative batch-writer paths before awaiting init", async () => {
      const dir = await mkdtemp(join(tmpdir(), "taglib-path-cwd-batch-"));
      const oldDir = join(dir, "old");
      const newDir = join(dir, "new");
      await mkdir(oldDir, { recursive: true });
      await mkdir(newDir, { recursive: true });
      const oldSong = join(oldDir, "song.mp3");
      const newSong = join(newDir, "song.mp3");
      await writeFile(oldSong, await titledMp3("Old Batch"));
      await writeFile(newSong, await titledMp3("New Batch"));
      try {
        process.chdir(oldDir);
        const pending = writeTagsBatch([
          { path: "song.mp3", tags: { title: "Batch Edit" } },
        ]);
        process.chdir(newDir);
        const result = await pending;
        expect(result.items[0]?.status).toStrictEqual("ok");
        expect(result.items[0]?.path).toStrictEqual("song.mp3");
        expect(await titleAt("wasi", oldSong)).toStrictEqual("Batch Edit");
        expect(await titleAt("wasi", newSong)).toStrictEqual("New Batch");

        process.chdir(oldDir);
        const edited = editTagsBatch(["song.mp3"], (file, path) => {
          expect(path).toStrictEqual("song.mp3");
          file.tag().setTitle("Edited Batch");
        });
        process.chdir(newDir);
        const editResult = await edited;
        expect(editResult.items[0]?.path).toStrictEqual("song.mp3");
        expect(await titleAt("wasi", oldSong)).toStrictEqual("Edited Batch");
        expect(await titleAt("wasi", newSong)).toStrictEqual("New Batch");
      } finally {
        process.chdir(cwd);
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("binds copyWithTags source and destination before awaiting source open", async () => {
      const tl = await TagLib.initialize({ forceWasmType: "wasi" });
      const dir = await mkdtemp(join(tmpdir(), "taglib-path-cwd-copy-"));
      const oldDir = join(dir, "old");
      const newDir = join(dir, "new");
      await mkdir(oldDir, { recursive: true });
      await mkdir(newDir, { recursive: true });
      const oldSong = join(oldDir, "song.mp3");
      const newSong = join(newDir, "song.mp3");
      const newCopy = join(newDir, "copy.mp3");
      await writeFile(oldSong, await titledMp3("Copy Source"));
      await writeFile(newSong, await titledMp3("Other Song"));
      await writeFile(newCopy, await titledMp3("Other Copy"));
      try {
        process.chdir(oldDir);
        const pending = tl.copyWithTags("song.mp3", "copy.mp3", {
          title: "Copied Title",
        });
        process.chdir(newDir);
        await pending;
        const oldCopy = join(oldDir, "copy.mp3");
        expect(await titleAt("wasi", oldCopy)).toStrictEqual("Copied Title");
        expect(await titleAt("wasi", oldSong)).toStrictEqual("Copy Source");
        expect(await titleAt("wasi", newCopy)).toStrictEqual("Other Copy");
      } finally {
        process.chdir(cwd);
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("binds a relative Simple API writer path before awaiting open", async () => {
      const dir = await mkdtemp(join(tmpdir(), "taglib-path-cwd-simple-"));
      const oldDeep = join(dir, "old", "deep");
      const newDeep = join(dir, "new", "deep");
      await mkdir(oldDeep, { recursive: true });
      await mkdir(newDeep, { recursive: true });
      const song = join(dir, "old", "song.mp3");
      await writeFile(song, await titledMp3("Simple Source"));
      const real = getPlatformIO();
      try {
        let moved = false;
        const originalPartial = real.readPartial?.bind(real);
        _setPlatformIOForTesting({
          ...real,
          ...(originalPartial
            ? {
                async readPartial(path, headerSize, footerSize, expected) {
                  const result = await originalPartial(
                    path,
                    headerSize,
                    footerSize,
                    expected,
                  );
                  if (!moved) {
                    moved = true;
                    process.chdir(newDeep);
                  }
                  return result;
                },
              }
            : {}),
        });
        process.chdir(oldDeep);
        await applyTagsToFile("../song.mp3", { title: "Simple Bound" });
        expect(moved, "the cwd changed while open was in flight").toStrictEqual(
          true,
        );
        expect(await titleAt("wasi", song)).toStrictEqual("Simple Bound");
        await expectRejects(() => stat(join(dir, "new", "song.mp3")), Error);
      } finally {
        _resetPlatformIO();
        process.chdir(cwd);
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("binds scanFolder and exportFolderMetadata inputs before awaits", async () => {
      const dir = await mkdtemp(join(tmpdir(), "taglib-path-cwd-folder-"));
      const oldDir = join(dir, "old");
      const newDir = join(dir, "new");
      await mkdir(join(oldDir, "music"), { recursive: true });
      await mkdir(join(newDir, "music"), { recursive: true });
      const oldSong = join(oldDir, "music", "song.mp3");
      const newSong = join(newDir, "music", "song.mp3");
      await writeFile(oldSong, await titledMp3("Old Folder"));
      await writeFile(newSong, await titledMp3("New Folder"));
      const oldOut = join(oldDir, "out.json");
      const newOut = join(newDir, "out.json");
      const real = getPlatformIO();
      try {
        let changed = false;
        _setPlatformIOForTesting({
          ...real,
          async *readDir(path) {
            if (!changed) {
              changed = true;
              process.chdir(newDir);
            }
            yield* real.readDir(path);
          },
        });
        process.chdir(oldDir);
        const scanned = await scanFolder("music");
        expect(changed).toStrictEqual(true);
        expect(scanned.items.map((item) => item.path)).toStrictEqual([
          "music/song.mp3",
        ]);
        expect(scanned.items[0]?.status).toStrictEqual("ok");
        if (scanned.items[0]?.status === "ok") {
          expect(scanned.items[0].tags.title).toStrictEqual(["Old Folder"]);
        }

        changed = false;
        process.chdir(oldDir);
        await exportFolderMetadata("music", "out.json");
        expect(changed).toStrictEqual(true);
        const exported = JSON.parse(await readFile(oldOut, "utf8")) as {
          folder: string;
          files: Array<{ path: string }>;
        };
        expect(exported.folder).toStrictEqual("music");
        expect(exported.files.map((file) => file.path)).toStrictEqual([
          "music/song.mp3",
        ]);
        await expectRejects(() => stat(newOut), Error);
      } finally {
        _resetPlatformIO();
        process.chdir(cwd);
        await rm(dir, { recursive: true, force: true });
      }
    });
  },
);
