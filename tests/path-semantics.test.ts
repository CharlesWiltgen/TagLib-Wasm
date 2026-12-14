/**
 * Path binding must let the filesystem resolve traversal and separators on
 * POSIX: lexical `..` collapsing breaks symlinked directories, and rewriting
 * backslashes redirects literal filenames.
 */
import { describe, expect, it } from "vite-plus/test";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TagLib } from "../src/taglib.ts";
import { resolveAbsolutePath } from "../src/utils/file.ts";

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
