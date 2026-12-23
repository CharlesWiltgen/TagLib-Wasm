/**
 * A map of properties that was read from one file and is written to another one does not
 * bring what the first file says about its own audio. Found by TuneUp in 3.0.0-beta.3: the
 * gapless information of a short MP3 made players cut a longer one.
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vite-plus/test";
import { useSimpleBackend } from "./simple-backend.ts";
import { isTagLibError } from "../src/errors.ts";
import { writeTagsBatch } from "../src/simple/index.ts";
import { setBufferMode } from "../src/simple/config.ts";
import { INTRINSIC_PROPERTIES } from "../src/utils/tag-mapping-shared.ts";
import { TagLib } from "../src/taglib.ts";
import type { AudioFile } from "../src/taglib/audio-file-interface.ts";

const OLD = " 00000000 00000240 00000180 0000000000015888";
const OWN = " 00000000 00000210 00000A2C 000000000006BAA8";
const MASK = "WAVEFORMATEXTENSIBLE_CHANNEL_MASK";
const FILES = {
  mp3: "mp3/kiss-snippet.mp3",
  m4a: "mp4/kiss-snippet.m4a",
  flac: "flac/kiss-snippet.flac",
} as const;

const fixture = async (path: string) =>
  new Uint8Array(await readFile(join(import.meta.dirname, "test-files", path)));

describe.each(["wasi", "emscripten"] as const)(
  "[%s] setProperties() with the map of another file",
  (backend) => {
    let taglib: TagLib;
    beforeAll(async () => {
      taglib = await TagLib.initialize({ forceWasmType: backend });
    });

    async function edited<T>(
      data: Uint8Array,
      edit: (file: AudioFile) => T,
    ): Promise<{ data: Uint8Array; result: T }> {
      const file = await taglib.open(data.slice());
      try {
        const result = edit(file);
        file.save();
        return { data: new Uint8Array(file.getFileBuffer()), result };
      } finally {
        file.dispose();
      }
    }
    const read = async <T>(data: Uint8Array, get: (file: AudioFile) => T) =>
      (await edited(data, get)).result;

    describe.each(Object.entries(FILES))("%s", (_, path) => {
      const seeded = async (value?: string) =>
        (
          await edited(await fixture(path), (file) => {
            file.removeProperty("appleGaplessInfo");
            if (value !== undefined)
              file.setProperty("appleGaplessInfo", value);
            file.setProperty("title", value === OLD ? "Source" : "Target");
            file.setProperty("appleSoundCheck", " 00000001");
          })
        ).data;

      it.each([
        ["without its own", undefined],
        ["with its own", OWN],
      ])("leaves the gapless information of a file %s", async (_, own) => {
        const map = await read(await seeded(OLD), (file) => file.properties());
        const { data, result } = await edited(await seeded(own), (file) =>
          file.setProperties(map),
        );
        expect([
          map.appleGaplessInfo,
          result,
          await read(data, (file) => [
            file.getProperty("appleGaplessInfo"),
            file.getProperty("title"),
            file.getProperty("appleSoundCheck"),
          ]),
        ]).toStrictEqual([
          [OLD],
          ["appleGaplessInfo"],
          [own === undefined ? undefined : [own], ["Source"], [" 00000001"]],
        ]);
      });

      it("writes back its own map without a report", async () => {
        const { data, result } = await edited(await seeded(OWN), (file) =>
          file.setProperties({ ...file.properties(), title: "New" }),
        );
        expect([
          result,
          await read(data, (file) => file.getProperty("appleGaplessInfo")),
        ]).toStrictEqual([[], [OWN]]);
      });

      it("writes nothing in strict mode", async () => {
        const file = await taglib.open(await seeded(OWN));
        try {
          let error: unknown;
          try {
            file.setProperties(
              { title: "Source", appleGaplessInfo: [OLD] },
              { strict: true },
            );
          } catch (thrown) {
            error = thrown;
          }
          expect(
            isTagLibError(error, "PROPERTY_NOT_STORED") && error.details.keys,
          ).toStrictEqual(["appleGaplessInfo"]);
          expect(file.getProperty("title")).toStrictEqual(["Target"]);
        } finally {
          file.dispose();
        }
      });

      it("removes it for an empty list, and setProperty() writes it", async () => {
        const { result } = await edited(await seeded(OLD), (file) => {
          const report = file.setProperties({ appleGaplessInfo: [] });
          const removed = file.getProperty("appleGaplessInfo");
          file.setProperty("appleGaplessInfo", OWN);
          return [report, removed, file.getProperty("appleGaplessInfo")];
        });
        expect(result).toStrictEqual([[], undefined, [OWN]]);
      });
    });

    it("leaves every such field, under any spelling", async () => {
      const respelled = new Set(["ITUNSMPB", MASK]);
      const map = {
        ...Object.fromEntries(
          INTRINSIC_PROPERTIES.filter((key) => !respelled.has(key)).map(
            (key) => [key, ["1"]],
          ),
        ),
        "COMMENT:ITUNSMPB": OLD,
        [MASK.toLowerCase()]: "0x3",
        title: "Source",
      };
      const { data, result } = await edited(await fixture(FILES.flac), (file) =>
        file.setProperties(map),
      );
      const left = await read(data, (file) =>
        INTRINSIC_PROPERTIES.filter((key) => file.getProperty(key)),
      );
      expect([result, left]).toStrictEqual([
        Object.keys(map).filter((key) => key !== "title"),
        [],
      ]);
    });

    it("names every refused field in strict mode, with the reason", async () => {
      const map = { bpm: "70000", appleGaplessInfo: OLD, title: "Source" };
      const data = await fixture(FILES.m4a);
      const file = await taglib.open(data.slice());
      try {
        const before = file.getProperty("title");
        let error: unknown;
        try {
          file.setProperties(map, { strict: true });
        } catch (thrown) {
          error = thrown;
        }
        expect([
          isTagLibError(error, "PROPERTY_NOT_STORED") && error.details.keys,
          String(error).includes("its own audio"),
          file.getProperty("title"),
          file.save() && file.getFileBuffer().length,
          file.setProperties(map),
        ]).toStrictEqual([
          ["bpm", "appleGaplessInfo"],
          true,
          before,
          data.length,
          ["bpm", "appleGaplessInfo"],
        ]);
      } finally {
        file.dispose();
      }
    });

    it("gives the reason in a batch too", async () => {
      const dir = await mkdtemp(join(tmpdir(), "taglib-copy-"));
      try {
        const path = join(dir, "a.mp3");
        await writeFile(path, await fixture(FILES.mp3));
        await useSimpleBackend(backend === "emscripten");
        const { items } = await writeTagsBatch(
          [{ path, properties: { appleGaplessInfo: [OLD] } }],
          { strict: true },
        );
        expect(
          items.map((item) => item.status === "error" && item.error.message),
        ).toStrictEqual([expect.stringContaining("its own audio")]);
      } finally {
        setBufferMode(false);
        await rm(dir, { recursive: true });
      }
    });

    it("refuses a value of a wrong type for one", async () => {
      const file = await taglib.open(await fixture(FILES.mp3));
      try {
        expect(() =>
          file.setProperties({ appleGaplessInfo: 5 as unknown as string }),
        ).toThrow(expect.objectContaining({ code: "INVALID_ARGUMENT" }));
      } finally {
        file.dispose();
      }
    });
  },
);
