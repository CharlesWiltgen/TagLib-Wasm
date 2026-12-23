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
import {
  applyTags,
  applyTagsToFile,
  readTags,
  writeTagsBatch,
} from "../src/simple/index.ts";
import { setBufferMode } from "../src/simple/config.ts";
import { INTRINSIC_PROPERTIES } from "../src/utils/tag-mapping-shared.ts";
import { sameValue } from "../src/utils/same-value.ts";
import { TagLib } from "../src/taglib.ts";
import type { AudioFile } from "../src/taglib/audio-file-interface.ts";
import type { PropertyInput } from "../src/types/tags.ts";
import { writeTagUpdate } from "../src/utils/tag-mapping-write.ts";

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
          { notStored: [], leftOut: ["appleGaplessInfo"] },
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
        ]).toStrictEqual([{ notStored: [], leftOut: [] }, [OWN]]);
      });

      it("is no reason to throw in strict mode", async () => {
        const { data, result } = await edited(await seeded(OWN), (file) =>
          file.setProperties(
            { title: "Source", appleGaplessInfo: [OLD] },
            { strict: true },
          ),
        );
        expect([
          result,
          await read(data, (file) => [
            file.getProperty("title"),
            file.getProperty("appleGaplessInfo"),
          ]),
        ]).toStrictEqual([
          { notStored: [], leftOut: ["appleGaplessInfo"] },
          [["Source"], [OWN]],
        ]);
      });

      it("gives the names to restore the file's own values", async () => {
        const { result } = await edited(await seeded(OWN), (file) => {
          const before = file.properties();
          file.setProperties({ title: "Other", appleGaplessInfo: [] });
          const { leftOut } = file.setProperties(before);
          for (const key of leftOut)
            file.setProperty(key, before[key]?.[0] ?? "");
          return [leftOut, sameValue(file.properties(), before)];
        });
        expect(result).toStrictEqual([["appleGaplessInfo"], true]);
      });

      it("removes it for an empty list, and setProperty() writes it", async () => {
        const { result } = await edited(await seeded(OLD), (file) => {
          const report = file.setProperties({ appleGaplessInfo: [] });
          const removed = file.getProperty("appleGaplessInfo");
          file.setProperty("appleGaplessInfo", OWN);
          return [report, removed, file.getProperty("appleGaplessInfo")];
        });
        expect(result).toStrictEqual([
          { notStored: [], leftOut: [] },
          undefined,
          [OWN],
        ]);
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
        {
          notStored: [],
          leftOut: Object.keys(map).filter((key) => key !== "title"),
        },
        [],
      ]);
    });

    it("is decided alike for a map, for tags and for raw properties", async () => {
      const seeded = (
        await edited(await fixture(FILES.mp3), (file) =>
          file.setProperty("appleGaplessInfo", OWN),
        )
      ).data;
      const left = (key: string) => [{ notStored: [], leftOut: [key] }, [OWN]];
      const none = { notStored: [], leftOut: [] };
      const cases: [PropertyInput, unknown][] = [
        [{ appleGaplessInfo: OWN }, [none, [OWN]]],
        [{ ITUNSMPB: [OWN] }, [none, [OWN]]],
        [{ appleGaplessInfo: OLD }, left("appleGaplessInfo")],
        [{ ITUNSMPB: [OLD] }, left("ITUNSMPB")],
        [{ appleGaplessInfo: [] }, [none, undefined]],
        [{ ITUNSMPB: "" }, [none, undefined]],
      ];
      for (const [given, expected] of cases) {
        const seen = [];
        for (const write of [
          (file: AudioFile) => file.setProperties(given),
          (file: AudioFile) =>
            writeTagUpdate(file, { tags: given as Record<string, never> }),
          (file: AudioFile) =>
            writeTagUpdate(file, {
              properties: given as Record<string, string[]>,
            }),
        ]) {
          const { data, result } = await edited(seeded, write);
          seen.push([
            result,
            await read(data, (file) => file.getProperty("appleGaplessInfo")),
          ]);
        }
        expect([given, seen]).toStrictEqual([
          given,
          [expected, expected, expected],
        ]);
      }
    });

    it("tells it apart from what the file cannot store", async () => {
      const map = { bpm: "70000", appleGaplessInfo: OLD, title: "Source" };
      const file = await taglib.open(await fixture(FILES.m4a));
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
          file.getProperty("title"),
          file.setProperties(map),
        ]).toStrictEqual([
          ["bpm"],
          before,
          { notStored: ["bpm"], leftOut: ["appleGaplessInfo"] },
        ]);
      } finally {
        file.dispose();
      }
    });

    it("is reported alike by the functions that write tags", async () => {
      const dir = await mkdtemp(join(tmpdir(), "taglib-copy-"));
      try {
        await useSimpleBackend(backend === "emscripten");
        const seeded = async (value: string) =>
          (
            await edited(await fixture(FILES.mp3), (file) =>
              file.setProperty("appleGaplessInfo", value),
            )
          ).data;
        const [source, target] = [await seeded(OLD), await seeded(OWN)];
        const tags = await readTags(source);
        const path = (name: string) => join(dir, `${name}.mp3`);
        for (const name of ["file", "update", "batch", "copy"]) {
          await writeFile(path(name), target);
        }
        const { bytes, ...applied } = await applyTags(target, tags, {
          strict: true,
        });
        const { items } = await writeTagsBatch([
          { path: path("batch"), tags },
          { path: path("batch"), properties: { appleGaplessInfo: [OLD] } },
        ]);
        const { bytes: _, ...own } = await applyTags(source, tags);
        const reports = [
          applied,
          await applyTagsToFile(path("file"), tags),
          await taglib.updateFile(path("update"), tags),
          await taglib.copyWithTags(path("copy"), path("new"), tags),
          ...items.map((item) => item.status === "ok" && item.data),
        ];
        const left = { notStored: [], leftOut: ["appleGaplessInfo"] };
        const kept = [
          bytes,
          ...(await Promise.all(
            ["file", "update", "batch", "new"].map((name) =>
              readFile(path(name)),
            ),
          )),
        ];
        expect([
          reports,
          own,
          await Promise.all(
            kept.map((data) =>
              read(new Uint8Array(data), (file) =>
                file.getProperty("appleGaplessInfo"),
              ),
            ),
          ),
        ]).toStrictEqual([
          reports.map(() => left),
          { notStored: [], leftOut: [] },
          kept.map(() => [OWN]),
        ]);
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
