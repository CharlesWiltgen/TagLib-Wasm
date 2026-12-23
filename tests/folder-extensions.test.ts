/**
 * scanFolder() looks at every kind of file that TagLib opens. TagLib owns that list
 * (FileRef::defaultFileExtensions()), so a scan asks for it.
 */
import { copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { scanFolder } from "../src/folder-api/index.ts";
import { useSimpleBackend } from "./simple-backend.ts";
import { FIXTURE_PATH } from "./shared-fixtures.ts";

const DATA = "lib/taglib/tests/data";
const FILES: Record<string, string> = {
  "book.m4b": FIXTURE_PATH.m4a,
  "ring.m4r": FIXTURE_PATH.m4a,
  "song.M4A": FIXTURE_PATH.m4a,
  "song.mp3": FIXTURE_PATH.mp3,
  "song.aac": "tests/test-files/aac/empty1s.aac",
  "song.aiff": `${DATA}/empty.aiff`,
  "SONG.AIF": `${DATA}/empty.aiff`,
  "song.aifc": `${DATA}/alaw.aifc`,
  "song.spx": `${DATA}/empty.spx`,
  "song.dsf": `${DATA}/empty10ms.dsf`,
  "song.dff": `${DATA}/empty10ms.dff`,
  "song.shn": `${DATA}/2sec-silence.shn`,
  "song.s3m": `${DATA}/test.s3m`,
  "song.it": `${DATA}/test.it`,
  "song.xm": `${DATA}/test.xm`,
  "song.mod": `${DATA}/test.mod`,
  "song.asf": `${DATA}/silence-1.wma`,
};

let folder: string;
beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), "taglib-extensions-"));
  for (const [name, source] of Object.entries(FILES)) {
    await copyFile(source, join(folder, name));
  }
  await writeFile(join(folder, "cover.jpg"), "no audio");
  await writeFile(join(folder, "mp3"), "no extension");
});
afterAll(() => rm(folder, { recursive: true, force: true }));

for (const [backend, bufferMode] of [
  ["wasi", false],
  ["emscripten", true],
] as const) {
  describe(`[${backend}] scanFolder()`, () => {
    beforeAll(() => useSimpleBackend(bufferMode));
    const scanned = async (extensions?: string[]) =>
      (
        await scanFolder(folder, extensions === undefined ? {} : { extensions })
      ).items
        .map((item) => `${item.path.slice(folder.length + 1)} ${item.status}`)
        .sort();

    it("reads every kind of audio file that TagLib opens", async () => {
      expect(await scanned()).toStrictEqual(
        Object.keys(FILES)
          .map((name) => `${name} ok`)
          .sort(),
      );
    });

    it("takes extensions in capitals and without the dot", async () => {
      const aiff = ["SONG.AIF ok", "song.aiff ok"];
      expect(await scanned([".aif", ".aiff"])).toStrictEqual(aiff);
      expect(await scanned([".AIF", "aiff"])).toStrictEqual(aiff);
      expect(await scanned([])).toStrictEqual([]);
      expect(await scanned([""])).toStrictEqual(["mp3 error"]);
    });
  });
}
