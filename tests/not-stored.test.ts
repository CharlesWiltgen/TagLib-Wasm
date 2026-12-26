/**
 * @fileoverview What no tag of a file can hold is reported, not lost in silence
 * (ADR-011, Decision 3): `setProperties()` returns those keys in `notStored`, and with
 * `{ strict: true }` it throws before it writes anything.
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { isTagLibError } from "../src/errors.ts";
import {
  applyTags,
  applyTagsToFile,
  readTags,
  writeTagsBatch,
} from "../src/simple.ts";
import { TagLib } from "../src/taglib.ts";
import { readExtendedTag, writeTagUpdate } from "../src/utils/tag-mapping.ts";
import type { PropertyMap, TagInput } from "../src/types.ts";
import { expectThrows } from "./_assert-helpers.ts";
import { FIXTURE_PATH } from "./shared-fixtures.ts";
import { useSimpleBackend } from "./simple-backend.ts";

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
        ({ notStored } = file.setProperties(edit));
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

    // Owner decision, 2026-12-16: where both are new, the separate total counts.
    it("reports a number whose total differs from the total beside it", async () => {
      const written = [];
      for (const path of [mp3, flac, m4a, wma]) {
        for (const total of ["12", "9"]) {
          const track = { trackNumber: ["5/9"], totalTracks: [total] };
          const { notStored } = await write(path, track);
          const saved = await write(path, track, {
            discNumber: ["2/3"],
            totalDiscs: ["5"],
          });
          written.push([notStored, saved.notStored]);
        }
      }
      expect(written).toStrictEqual(
        [mp3, flac, m4a, wma].flatMap(() => [
          [["trackNumber"], ["discNumber"]],
          [[], ["discNumber"]],
        ]),
      );
    });

    it("reports no number where only one of the two totals is new", async () => {
      const first = { trackNumber: ["5/12"], totalTracks: ["12"] };
      const newNumber = { trackNumber: ["5/9"], totalTracks: ["12"] };
      const newTotal = { trackNumber: ["5/12"], totalTracks: ["9"] };
      const results = [];
      for (const edit of [newNumber, newTotal]) {
        const { notStored, shown } = await write(flac, first, edit);
        results.push([notStored, shown.trackNumber, shown.totalTracks]);
      }
      expect(results).toStrictEqual([
        [[], ["5/9"], undefined],
        [[], ["5"], ["9"]],
      ]);
    });

    it("reports an ID3v2 date in which TagLib reads a T as a space", async () => {
      const dates = ["2024-05-06T07:08:09", "The 90s", "TBD"];
      const written = [];
      for (const date of dates) {
        const { notStored } = await write(mp3, { date: [date] });
        written.push(notStored);
      }
      expect(written).toStrictEqual([[], ["date"], ["date"]]);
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
      const { notStored: seen } = file.setProperties({
        artist: [],
        title: file.properties().title ?? [],
      });
      file.dispose();
      expect(seen).toStrictEqual([]);
      // A total of 0 is no total.
      const zero = await write(mp3, { totalDiscs: ["0"] });
      expect(zero.notStored).toStrictEqual([]);
    });

    it("reports no total that the file shows already, in the number or beside it", async () => {
      const both = { trackNumber: ["3"], totalTracks: ["12"], title: ["T"] };
      const total = { totalTracks: ["12"] };
      const seen: Record<string, unknown> = {};
      for (const [name, path] of Object.entries({ mp3, m4a, wav, flac })) {
        const { notStored } = await write(path, both, both);
        const alone = await write(path, both, total);
        const file = await open(path);
        file.setProperties(both);
        file.setProperties(both, { strict: true });
        file.save();
        const bytes = file.getFileBuffer().slice();
        file.setProperties(total, { strict: true });
        file.save();
        const rewritten = Buffer.compare(file.getFileBuffer(), bytes) !== 0;
        file.dispose();
        seen[name] = [notStored, alone.notStored, rewritten];
      }
      expect(seen).toStrictEqual(
        Object.fromEntries(
          ["mp3", "m4a", "wav", "flac"].map((name) => [name, [[], [], false]]),
        ),
      );
    });

    it("reports a name, a number and a text that the tag's own encoding lacks", async () => {
      const kept = async (path: string, edit: PropertyMap) => {
        const { notStored, shown } = await write(path, edit);
        return [notStored, Object.values(shown)];
      };
      expect({
        // TagLib writes no freeform atom with a colon in its name.
        colon: await kept(m4a, { "COMMENT:foo": ["note"] }),
        nonAscii: await kept(m4a, { Größe: ["12"] }),
        mp4Total: await kept(m4a, { totalTracks: ["abc"] }),
        modTotal: await kept(mod, { totalTracks: ["abc"] }),
        url: await kept(mp3, { ARTISTWEBPAGE: ["http://x/日本"] }),
        identifier: await kept(wav, { musicbrainzTrackId: ["日本"] }),
        // ID3v2 divides a credit at its commas, and has numbers for genres.
        credit: await kept(mp3, { engineer: ["Smith, John"] }),
        credits: await kept(mp3, { engineer: ["Ann", "Bob"] }),
        genre: await kept(mp3, { genre: ["17"] }),
        // In parentheses only the file reads as a number, so shown is what was given.
        genreCode: await kept(mp3, { genre: ["(17)"] }),
        genreCodeAndText: await kept(wav, { genre: ["Ska", "(17)Foo"] }),
        genreRemix: await kept(mp3, { genre: ["(RX)"] }),
        genreText: await kept(mp3, { genre: ["(Live)", "((Live)"] }),
        genreUnlisted: await kept(mp3, { genre: ["70000"] }),
        // The first of them stands in the number, as "1/12".
        totals: await kept(mp3, { totalTracks: ["12", "13"] }),
        urlLatin1: await kept(mp3, { ARTISTWEBPAGE: ["http://x/é"] }),
        modTitle: await kept(mod, { title: ["日本"] }),
        wmaNumber: await kept(wma, { ENCODINGTIME: ["Abc"] }),
        wmaDigits: await kept(wma, { ENCODINGTIME: ["5"] }),
        wmaLargest: await kept(wma, { ENCODINGTIME: ["18446744073709551615"] }),
        wmaTooLarge: await kept(wma, {
          ENCODINGTIME: ["18446744073709551616"],
        }),
        // An ISO date reads with a space, and a podcast is a flag, there or not.
        date: await kept(mp3, { date: ["2024-05-06T07:00:00Z"] }),
        podcast: await kept(mp3, { PODCAST: ["true"] }),
        noPodcast: await kept(mp3, { PODCAST: ["0"] }),
      }).toStrictEqual({
        colon: [["COMMENT:foo"], [undefined]],
        nonAscii: [["Größe"], [undefined]],
        mp4Total: [["totalTracks"], [undefined]],
        modTotal: [["totalTracks"], [undefined]],
        url: [["ARTISTWEBPAGE"], [undefined]],
        identifier: [["musicbrainzTrackId"], [undefined]],
        credit: [["engineer"], [["Smith", " John"]]],
        credits: [[], [["Ann", "Bob"]]],
        genre: [["genre"], [["Rock"]]],
        genreCode: [["genre"], [["Rock"]]],
        genreCodeAndText: [["genre"], [["Ska", "Rock", "Foo"]]],
        genreRemix: [["genre"], [["RX"]]],
        genreText: [[], [["(Live)", "((Live)"]]],
        genreUnlisted: [[], [["70000"]]],
        totals: [["totalTracks"], [undefined]],
        urlLatin1: [[], [["http://x/é"]]],
        modTitle: [["title"], [["title of song"]]],
        wmaNumber: [["ENCODINGTIME"], [undefined]],
        wmaDigits: [[], [["5"]]],
        wmaLargest: [[], [["18446744073709551615"]]],
        wmaTooLarge: [["ENCODINGTIME"], [undefined]],
        date: [[], [["2024-05-06 07:00:00Z"]]],
        podcast: [[], [["1"]]],
        noPodcast: [[], [undefined]],
      });
    });

    // An ID3v2.3 tag can hold the text "(17)Foo", which a default save would change.
    it("does not write a genre in parentheses back as it was read", async () => {
      const file = await open(mp3);
      file.setProperties({ genre: ["(17)Foo"] });
      file.save({ id3v2Version: 3 });
      const source = file.getFileBuffer().slice();
      file.dispose();
      const saved = await open(source);
      const read = saved.properties();
      const { notStored } = saved.setProperties(read, { strict: true });
      saved.save();
      const isSame = Buffer.compare(saved.getFileBuffer(), source) === 0;
      saved.dispose();
      expect([read.genre, notStored, isSame]).toStrictEqual([
        ["(17)Foo"],
        [],
        true,
      ]);
    });

    it("keeps a WMA identifier when the new one is none", async () => {
      const id = "D1607DBC-E323-4BE2-86A1-48A42A28441E";
      expect(
        await write(
          wma,
          { MEDIACLASSPRIMARYID: [id] },
          { MEDIACLASSPRIMARYID: ["Music"] },
        ),
      ).toStrictEqual({
        notStored: ["MEDIACLASSPRIMARYID"],
        shown: { MEDIACLASSPRIMARYID: [id] },
      });
    });

    // A WAV has an ID3v2 tag, which a read asks first, and RIFF INFO.
    it("reports what a read will show when a file has several tags", async () => {
      const page = "ARTISTWEBPAGE";
      expect({
        page: await write(
          wav,
          { [page]: ["http://old/"] },
          { [page]: ["http://x/日本"] },
        ),
        genre: await write(wav, { genre: ["17"] }),
        arranger: await write(wav, { ARRANGER: ["Smith, John"] }),
      }).toStrictEqual({
        page: { notStored: [], shown: { [page]: ["http://x/日本"] } },
        genre: { notStored: ["genre"], shown: { genre: ["Rock"] } },
        arranger: {
          notStored: ["ARRANGER"],
          shown: { ARRANGER: ["Smith", " John"] },
        },
      });
    });

    it("lists the keys once, in the caller's order", async () => {
      const file = await open(mod);
      const { notStored: seen } = file.setProperties({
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
          `Not every property can be stored: This ${format} file did not take ${keys[0]}. Leave the listed keys out, or store their values under other names.`,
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
      expect([seen, title]).toStrictEqual([
        { notStored: [], leftOut: [] },
        ["T"],
      ]);
    });
  });
}

/** What a strict write threw: the names it gives, and the format. */
const refusal = (write: Promise<unknown>) =>
  write.then(
    () => "written",
    (error: unknown) =>
      isTagLibError(error) ? [error.code, error.details] : error,
  );

for (const backend of ["wasi", "emscripten"] as const) {
  describe(`[${backend}] a tag writer's report`, () => {
    // Names as the caller gives them, in their order, two for one property too.
    const tags = {
      year: 1999,
      composer: "C",
      title: "T",
      track: 3,
      advisory: "explicit",
      trackNumber: "3/12",
      comment: "",
    } as const;
    const names = ["year", "composer", "track", "advisory", "trackNumber"];
    const refused = [
      "PROPERTY_NOT_STORED",
      { keys: names, format: "MOD" },
    ] as const;

    const withFiles = async (
      sources: string[],
      run: (paths: string[]) => Promise<void>,
    ) => {
      const dir = await mkdtemp(join(tmpdir(), "not-stored-"));
      try {
        await useSimpleBackend(backend === "emscripten");
        const paths = sources.map((source, index) =>
          join(dir, `${index}${source.slice(source.lastIndexOf("."))}`),
        );
        await Promise.all(
          paths.map(async (path, index) =>
            writeFile(path, await readFile(sources[index])),
          ),
        );
        await run(paths);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    };

    it("has no total that differs only by zeros in front of it", () =>
      useSimpleBackend(backend === "emscripten").then(async () => {
        const { bytes: source } = await applyTags(FIXTURE_PATH.mp3, {
          trackNumber: "05/09",
          discNumber: 1,
          totalDiscs: 12,
        });
        const tags = await readTags(source);
        for (const path of [mp3, flac, m4a, wma, wav]) {
          const { bytes, notStored } = await applyTags(path, tags, {
            strict: true,
          });
          const { track, totalTracks, discNumber, totalDiscs } =
            await readTags(bytes);
          expect([
            notStored,
            [track, totalTracks, discNumber, totalDiscs],
          ]).toStrictEqual([[], [5, 9, 1, 12]]);
        }
      }));

    it("keeps the total that is given beside a number that is removed", () =>
      useSimpleBackend(backend === "emscripten").then(async () => {
        for (const path of [mp3, flac, m4a, wma, wav]) {
          const { bytes: source } = await applyTags(path, {
            trackNumber: "3/12",
          });
          const tags = await readTags(source);
          const after = async (input: TagInput) => {
            const { bytes } = await applyTags(source, input);
            const { track = 0, totalTracks } = await readTags(bytes);
            return [track, totalTracks];
          };
          expect([
            await after({ ...tags, track: 0 }),
            await after({ ...tags, trackNumber: "" }),
            await after({ track: 0 }),
          ]).toStrictEqual([
            [0, 12],
            [0, 12],
            [0, undefined],
          ]);
          // The number can also be removed by its raw name.
          for (const key of ["trackNumber", "TRACKNUMBER"]) {
            const tl = await TagLib.initialize({ forceWasmType: backend });
            const file = await tl.open(source);
            const { notStored } = writeTagUpdate(file, {
              tags: { totalTracks: 12 },
              properties: { [key]: [] },
            });
            const { track = 0, totalTracks } = readExtendedTag(file);
            file.dispose();
            expect([notStored, track, totalTracks]).toStrictEqual([[], 0, 12]);
          }
        }
      }));

    it("comes with the bytes from applyTags()", () =>
      withFiles([mod, flac], async ([modPath, flacPath]) => {
        const written = await applyTags(modPath, tags);
        expect(written.notStored).toStrictEqual(names);
        expect((await readTags(written.bytes)).title).toStrictEqual(["T"]);
        expect((await applyTags(flacPath, tags)).notStored).toStrictEqual([]);
        expect(
          await refusal(applyTags(modPath, tags, { strict: true })),
        ).toStrictEqual(refused);
      }));

    it("has the names that are no tag field, but not what readTags() gives", () =>
      withFiles([mp3], async ([path]) => {
        const misspelled = {
          ALBUM: "X",
          title: "T",
          foo: "bar",
          nil: undefined,
        };
        const before = await readFile(path);
        expect(
          await refusal(applyTagsToFile(path, misspelled, { strict: true })),
        ).toStrictEqual([
          "PROPERTY_NOT_STORED",
          { keys: ["ALBUM", "foo"], format: "MP3" },
        ]);
        expect(Buffer.compare(await readFile(path), before)).toBe(0);
        const written = await applyTags(path, misspelled);
        expect(written.notStored).toStrictEqual(["ALBUM", "foo"]);
        const { album, title } = await readTags(written.bytes);
        expect(title).toStrictEqual(["T"]);
        expect(album).toStrictEqual((await readTags(path)).album);
        // Each has a field that readTags() gives and TagInput does not have.
        for (const source of [mp3, m4a, FIXTURE_PATH.opus, wv, mod]) {
          const { bytes, notStored } = await applyTags(
            source,
            await readTags(source),
            { strict: true },
          );
          expect([
            source,
            notStored,
            Buffer.compare(bytes, await readFile(source)),
          ]).toStrictEqual([source, [], 0]);
        }
      }));

    it("comes from applyTagsToFile(), and a strict one leaves the file", () =>
      withFiles([mod], async ([path]) => {
        const before = await readFile(path);
        expect(
          await refusal(applyTagsToFile(path, tags, { strict: true })),
        ).toStrictEqual(refused);
        expect(Buffer.compare(await readFile(path), before)).toBe(0);
        expect(await applyTagsToFile(path, tags)).toStrictEqual({
          notStored: names,
          leftOut: [],
        });
        expect((await readTags(path)).title).toStrictEqual(["T"]);
      }));

    it("comes per file from writeTagsBatch(), typed fields before raw ones", () =>
      withFiles([mod, flac, mod], async ([first, second, third]) => {
        const updates = [
          { path: first, tags, properties: { UPC: ["1"], composer: ["D"] } },
          { path: second, tags },
          { path: third, tags: { title: "T" } },
        ];
        const { items } = await writeTagsBatch(updates);
        const typed = names.filter((name) => name !== "composer");
        expect(items).toStrictEqual([
          {
            status: "ok",
            path: first,
            data: { notStored: [...typed, "UPC", "composer"], leftOut: [] },
          },
          { status: "ok", path: second, data: { notStored: [], leftOut: [] } },
          { status: "ok", path: third, data: { notStored: [], leftOut: [] } },
        ]);
        const strict = await writeTagsBatch(updates, { strict: true });
        expect(
          strict.items.map((item) =>
            item.status === "error" && isTagLibError(item.error)
              ? [item.error.code, item.error.details]
              : item.status,
          ),
        ).toStrictEqual([
          [
            "PROPERTY_NOT_STORED",
            { keys: [...typed, "UPC", "composer"], format: "MOD" },
          ],
          "ok",
          "ok",
        ]);
      }));

    it("comes from updateFile() and copyWithTags()", () =>
      withFiles([mod], async ([path]) => {
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const copy = `${path}.copy.mod`;
        const before = await readFile(path);
        expect([
          await refusal(tl.updateFile(path, tags, { strict: true })),
          await refusal(tl.copyWithTags(path, copy, tags, { strict: true })),
          await refusal(readFile(copy)).then((error) => (error as Error).name),
        ]).toStrictEqual([refused, refused, "Error"]);
        expect(Buffer.compare(await readFile(path), before)).toBe(0);
        expect([
          await tl.copyWithTags(path, copy, tags),
          await tl.updateFile(path, tags),
        ]).toStrictEqual([
          { notStored: names, leftOut: [] },
          { notStored: names, leftOut: [] },
        ]);
      }));
  });
}

// Their text stands in fields of a fixed length and number, and a save cuts the rest.
for (const backend of ["wasi", "emscripten"] as const) {
  describe(`[${backend}] a tracker module names each value that it cuts`, () => {
    const NAMES = ["test.mod", "test.s3m", "test.it", "test.xm"] as const;
    /** The longest title and line, the lines there are, and the name it takes. */
    const LIMITS = {
      "test.mod": { title: 20, line: 22, lines: 31, takesTracker: false },
      "test.s3m": { title: 27, line: 27, lines: 5, takesTracker: false },
      "test.it": { title: 25, line: 25, lines: Infinity, takesTracker: false },
      "test.xm": { title: 20, line: 22, lines: 133, takesTracker: true },
    };
    const withoutLastLines = (text = "") => text.replace(/\n+$/, "");
    const open = async (data: Uint8Array) =>
      (await TagLib.initialize({ forceWasmType: backend })).open(data.slice());

    it.each(NAMES)("%s", async (name) => {
      const { title, line, lines, takesTracker } = LIMITS[name];
      const source = new Uint8Array(await readFile(taglibData(name)));
      using original = await open(source);
      const tracker = original.properties().TRACKERNAME?.[0] ?? "";
      const manyLines = (count: number) =>
        Array.from({ length: count }, (_, i) => `l${i}`).join("\n");
      const most = Number.isFinite(lines) ? lines : 200;
      const cases: [string, string, boolean, string?][] = [
        ["title", "T".repeat(title), true],
        ["title", "T".repeat(title + 1), false, "T".repeat(title)],
        ["comment", "c".repeat(line), true],
        ["comment", "c".repeat(line + 1), false, "c".repeat(line)],
        ["comment", manyLines(most), true],
        ...(most === lines
          ? [
              ["comment", manyLines(lines + 1), false, manyLines(lines)] as [
                string,
                string,
                boolean,
                string,
              ],
            ]
          : []),
        [
          "TRACKERNAME",
          "My Tracker",
          takesTracker,
          takesTracker ? "My Tracker" : tracker,
        ],
        [
          "TRACKERNAME",
          "N".repeat(21),
          false,
          takesTracker ? "N".repeat(20) : tracker,
        ],
      ];
      const seen: unknown[] = [];
      for (const [key, value] of cases) {
        using file = await open(source);
        const { notStored } = file.setProperties({ [key]: [value] });
        file.save();
        using saved = await open(file.getFileBuffer());
        seen.push([
          key,
          value.length,
          notStored,
          withoutLastLines(saved.properties()[key]?.[0]),
        ]);
      }
      expect(seen).toStrictEqual(
        cases.map(([key, value, isWhole, held = value]) => [
          key,
          value.length,
          isWhole ? [] : [key],
          held,
        ]),
      );
      using strict = await open(source);
      expectThrows(
        () =>
          strict.setProperties(
            { title: ["T".repeat(title + 1)] },
            { strict: true },
          ),
        "PROPERTY_NOT_STORED",
        "title",
      );
      expect(strict.properties()).toStrictEqual(original.properties());
    });

    it.each(NAMES)("%s, also when it is given a second time", async (name) => {
      const source = new Uint8Array(await readFile(taglibData(name)));
      const long = "T".repeat(40);
      using file = await open(source);
      const again = [
        file.setProperties({ title: [long] }).notStored,
        file.setProperties({ title: [long] }).notStored,
      ];
      expect(again).toStrictEqual([["title"], ["title"]]);
      expectThrows(
        () => file.setProperties({ title: [long] }, { strict: true }),
        "PROPERTY_NOT_STORED",
        "title",
      );
      using plain = await open(source);
      expect(
        plain.setProperties(plain.properties(), { strict: true }).notStored,
      ).toStrictEqual([]);
    });
  });
}
