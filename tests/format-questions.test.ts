/**
 * readFormat() and isValidAudioFile() answer a question about what is in a file. That a
 * file is no audio is an answer. That it could not be read, or that TagLib-Wasm did not
 * start, says nothing about the file, so it is an error.
 */
import { chmod, copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";
import { taglibError } from "../src/errors/base.ts";
import { isValidAudioFile, readFormat } from "../src/simple/index.ts";
import { setBufferMode } from "../src/simple/config.ts";
import { TagLib } from "../src/taglib.ts";
import { expectRejects } from "./_assert-helpers.ts";
import { FIXTURE_PATH, twoFormats } from "./shared-fixtures.ts";
import { useSimpleBackend } from "./simple-backend.ts";

let folder: string;
beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), "taglib-questions-"));
});
afterAll(() => rm(folder, { recursive: true, force: true }));
afterEach(() => vi.restoreAllMocks());

for (const [backend, bufferMode] of [
  ["wasi", false],
  ["emscripten", true],
] as const) {
  describe(`[${backend}] questions about a file`, () => {
    beforeAll(() => useSimpleBackend(bufferMode));
    const answers = async (file: string | Uint8Array) => [
      await readFormat(file),
      await isValidAudioFile(file),
    ];

    it("have an answer for audio, for no audio, and for what fits two formats", async () => {
      expect(await answers(FIXTURE_PATH.flac)).toStrictEqual(["FLAC", true]);
      expect(await answers("package.json")).toStrictEqual([undefined, false]);
      expect(await answers(new Uint8Array(0))).toStrictEqual([
        undefined,
        false,
      ]);
      expect(await answers(await twoFormats())).toStrictEqual([
        undefined,
        false,
      ]);
    });

    it("have none for a file that is not there or may not be read", async () => {
      const locked = join(folder, `${backend}.mp3`);
      await copyFile(FIXTURE_PATH.mp3, locked);
      await chmod(locked, 0);
      for (const ask of [readFormat, isValidAudioFile]) {
        await expectRejects(
          () => ask(join(folder, "missing.mp3")),
          "FILE_NOT_FOUND",
        );
        // Windows has no such permission, and root may read everything.
        if (process.platform === "win32" || process.getuid?.() === 0) continue;
        await expectRejects(() => ask(locked), "PERMISSION_DENIED");
      }
    });
  });
}

it("a failed start is an error, not an answer", async () => {
  const failure = taglibError("INITIALIZATION", "no Wasm file", {});
  for (const ask of [readFormat, isValidAudioFile]) {
    setBufferMode(false);
    vi.spyOn(TagLib, "initialize").mockRejectedValueOnce(failure);
    await expectRejects(() => ask(FIXTURE_PATH.mp3), "INITIALIZATION");
  }
});
