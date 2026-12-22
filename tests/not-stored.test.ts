/**
 * @fileoverview What no tag of a file can hold is reported, not lost in silence
 * (ADR-011, Decision 3): `setProperties()` returns those keys, and with
 * `{ strict: true }` it throws before it writes anything.
 */
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { isTagLibError } from "../src/errors.ts";
import { TagLib } from "../src/taglib.ts";
import type { PropertyMap } from "../src/types.ts";
import { FIXTURE_PATH } from "./shared-fixtures.ts";

const taglibData = (name: string) =>
  resolve(import.meta.dirname, "../lib/taglib/tests/data", name);
const { m4a, flac, mp3, wav, wv, wma, mka } = FIXTURE_PATH;
const mod = taglibData("test.mod");

for (const backend of ["wasi", "emscripten"] as const) {
  describe(`[${backend}] keys that no tag stores`, () => {
    const open = async (source: string | Uint8Array) => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      return tl.open(
        typeof source === "string"
          ? new Uint8Array(await readFile(source))
          : source,
      );
    };
    /** What `edit` reports, and what the saved file then shows for its keys. */
    const write = async (path: string, ...edits: PropertyMap[]) => {
      let bytes: string | Uint8Array = path;
      let notStored: string[] = [];
      for (const edit of edits) {
        const file = await open(bytes);
        notStored = file.setProperties(edit);
        file.save();
        bytes = file.getFileBuffer().slice();
        file.dispose();
      }
      const saved = await open(bytes);
      const shown = Object.fromEntries(
        Object.keys(edits.at(-1) ?? {}).map((key) => [
          key,
          saved.getProperty(key),
        ]),
      );
      saved.dispose();
      return { notStored, shown };
    };

    it("reports a field that the format has no place for", async () => {
      expect(await write(mod, { artist: ["A"], title: ["T"] })).toStrictEqual({
        notStored: ["artist"],
        shown: { artist: undefined, title: ["T"] },
      });
    });

    it("reports a key that the format cannot spell, by the caller's name", async () => {
      expect({
        flac: await write(flac, { "Bad=Key": ["x"], title: ["T"] }),
        // An APEv2 key has at least two characters.
        wv: await write(wv, { z: ["x"], title: ["T"] }),
        mp3: await write(mp3, { "Bad=Key": ["x"], z: ["x"] }),
        wav: await write(wav, { "Bad=Key": ["x"], z: ["x"] }),
        wma: await write(wma, { "Bad=Key": ["x"], z: ["x"] }),
        mka: await write(mka, { "Bad=Key": ["x"], z: ["x"] }),
      }).toStrictEqual({
        flac: {
          notStored: ["Bad=Key"],
          shown: { "Bad=Key": undefined, title: ["T"] },
        },
        wv: { notStored: ["z"], shown: { z: undefined, title: ["T"] } },
        ...Object.fromEntries(
          ["mp3", "wav", "wma", "mka"].map((format) => [
            format,
            { notStored: [], shown: { "Bad=Key": ["x"], z: ["x"] } },
          ]),
        ),
      });
    });

    it("keeps an MP4 number as it is when the new one does not fit", async () => {
      const before = {
        bpm: ["120"],
        trackNumber: ["3/12"],
        TVSEASON: ["2"],
        MOVEMENTNUMBER: ["7"],
      };
      const kept = async (edit: PropertyMap) => {
        const { notStored, shown } = await write(m4a, before, edit);
        return [notStored, Object.values(shown)];
      };
      expect({
        bpmTooLarge: await kept({ bpm: ["70000"] }),
        bpmText: await kept({ bpm: ["abc"] }),
        bpmFraction: await kept({ bpm: ["128.5"] }),
        trackTooLarge: await kept({ trackNumber: ["70000"] }),
        trackText: await kept({ trackNumber: ["A1"] }),
        totalTooLarge: await kept({ trackNumber: ["3/70000"] }),
        totalAlone: await kept({ totalTracks: ["70000"] }),
        spaces: await kept({ trackNumber: [" 04 / 13 "] }),
        seasonLarge: await kept({ TVSEASON: ["4000000000"] }),
        seasonText: await kept({ TVSEASON: ["x"] }),
        movement: await kept({ MOVEMENTNUMBER: ["40000"] }),
        advisory: await kept({ itunesAdvisory: ["300"] }),
      }).toStrictEqual({
        bpmTooLarge: [["bpm"], [["120"]]],
        bpmText: [["bpm"], [["120"]]],
        bpmFraction: [[], [["128"]]],
        trackTooLarge: [["trackNumber"], [["3/12"]]],
        trackText: [["trackNumber"], [["3/12"]]],
        totalTooLarge: [["trackNumber"], [["3/12"]]],
        totalAlone: [["totalTracks"], [undefined]],
        spaces: [[], [["4/13"]]],
        seasonLarge: [[], [["4000000000"]]],
        seasonText: [["TVSEASON"], [["2"]]],
        movement: [["MOVEMENTNUMBER"], [["7"]]],
        advisory: [["itunesAdvisory"], [undefined]],
      });
    });

    it("reports a list of which only a part is stored", async () => {
      expect({
        mod: await write(mod, { title: ["One", "Two"] }),
        m4a: await write(m4a, { trackNumber: ["3", "4"], artist: ["A", "B"] }),
      }).toStrictEqual({
        mod: { notStored: ["title"], shown: { title: ["One"] } },
        m4a: {
          notStored: ["trackNumber"],
          shown: { trackNumber: ["3"], artist: ["A", "B"] },
        },
      });
    });

    it("reports a key named after an APEv2 item that another field holds", async () => {
      const edit = { MIXARTIST: ["Mixer"] };
      expect({
        taken: await write(wv, { REMIXER: ["R"] }, edit),
        free: (await write(wv, { REMIXER: [] }, edit)).notStored,
      }).toStrictEqual({
        taken: { notStored: ["MIXARTIST"], shown: { MIXARTIST: undefined } },
        free: [],
      });
    });

    it("reports neither a removal nor a value written back as it was read", async () => {
      const file = await open(mod);
      const seen = file.setProperties({
        artist: [],
        title: file.properties().title ?? [],
      });
      file.dispose();
      expect(seen).toStrictEqual([]);
      // A total of 0 is no total.
      const zero = await write(mp3, { totalDiscs: ["0"] });
      expect(zero.notStored).toStrictEqual([]);
    });

    it("lists the keys once, in the caller's order", async () => {
      const file = await open(mod);
      const seen = file.setProperties({
        genre: ["G"],
        title: ["T"],
        "ALBUM ARTIST": ["X"],
        albumArtist: ["Y"],
        artist: ["A"],
      });
      file.dispose();
      expect(seen).toStrictEqual(["genre", "albumArtist", "artist"]);
    });

    it("throws in strict mode, and changes nothing", async () => {
      for (const [path, edit, keys, format] of [
        [mod, { title: ["T"], artist: ["A"] }, ["artist"], "MOD"],
        [m4a, { title: ["T"], bpm: ["70000"] }, ["bpm"], "MP4"],
        [taglibData("mac-399.ape"), { title: ["T"], z: ["x"] }, ["z"], "APE"],
      ] as const) {
        const source = new Uint8Array(await readFile(path));
        const file = await open(source.slice());
        const before = file.properties();
        let error: unknown;
        try {
          file.setProperties(edit, { strict: true });
        } catch (thrown) {
          error = thrown;
        }
        const after = file.properties();
        file.save();
        const saved = file.getFileBuffer();
        file.dispose();
        expect(
          isTagLibError(error) && [error.code, error.details, error.message],
        ).toStrictEqual([
          "PROPERTY_NOT_STORED",
          { keys, format },
          `The file cannot store every property: No tag of this ${format} file holds ${keys[0]}. Leave the listed keys out, or write without strict.`,
        ]);
        expect(after).toStrictEqual(before);
        expect(Buffer.compare(saved, source)).toBe(0);
      }
    });

    it("writes in strict mode when everything is stored", async () => {
      const file = await open(m4a);
      const seen = file.setProperties({ title: ["T"] }, { strict: true });
      const title = file.getProperty("title");
      file.dispose();
      expect([seen, title]).toStrictEqual([[], ["T"]]);
    });
  });
}
