/**
 * Path binding must let the filesystem resolve traversal and separators on
 * POSIX: lexical `..` collapsing breaks symlinked directories, and rewriting
 * backslashes redirects literal filenames.
 */
import { describe, expect, it } from "vite-plus/test";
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
import { FileOperationError } from "../src/errors.ts";
import {
  _resetPlatformIO,
  _setPlatformIOForTesting,
  getPlatformIO,
} from "../src/runtime/platform-io.ts";
import { applyTagsToFile } from "../src/simple.ts";
import { resolveAbsolutePath } from "../src/utils/file.ts";
import { expectRejects } from "./_assert-helpers.ts";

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
            FileOperationError,
            "changed since it was opened",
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
        _setPlatformIOForTesting({
          ...real,
          async stat(path) {
            const info = await real.stat(path);
            if (!moved) {
              moved = true;
              process.chdir(newDeep);
            }
            return info;
          },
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
  },
);
