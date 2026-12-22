/**
 * @fileoverview Read-side alias layer (taglib-7ru2).
 *
 * Legacy/common wire names resolve to the canonical property:
 *   ALBUM ARTIST/ALBUM_ARTIST -> albumArtist
 *   ORGANIZATION              -> label (PUBLISHER is its own property)
 *   UPC/EAN/GTIN              -> barcode
 *   TOTALTRACKS/TOTALDISCS    -> totalTracks/totalDiscs
 *   MUSICBRAINZ_ALBUMTYPE     -> releaseType
 *   MUSICBRAINZ_ALBUMSTATUS   -> releaseStatus
 *   CONTENTADVISORY/EXPLICIT  -> itunesAdvisory
 *   DATE then YEAR as fallback (typed surface only; YEAR stays raw on
 *   properties() so raw round-trips are byte-stable)
 * Writes through setProperties/setProperty normalize alias names to the
 * canonical wire key, so both backends behave identically.
 *
 * Real legacy-name files are built by byte-surgery on the FLAC fixture:
 * FLAC metadata blocks carry no CRC, so inserting Vorbis comment fields is
 * safe and exact.
 */

import { describe, expect, it } from "vite-plus/test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AudioFile, TagLib } from "../src/taglib.ts";
import { FileOperationError } from "../src/errors.ts";
import { remapKeysFromTagLib } from "../src/constants/properties.ts";
import { applyTags, readTags, writeTagsBatch } from "../src/simple/index.ts";
import {
  mapPropertiesToExtendedTag,
  mergeTagUpdates,
} from "../src/utils/tag-mapping.ts";
import { FIXTURE_PATH } from "./shared-fixtures.ts";
import { expectThrows } from "./_assert-helpers.ts";
import { patchFlacComments } from "./test-utils.ts";

const BACKENDS = ["wasi", "emscripten"] as const;
const OTHER: Record<string, "wasi" | "emscripten"> = {
  wasi: "emscripten",
  emscripten: "wasi",
};

let legacyFixture: Uint8Array | undefined;
function legacyFlac(): Promise<Uint8Array> {
  return (async () => {
    legacyFixture ??= patchFlacComments(
      new Uint8Array(await readFile(FIXTURE_PATH.flac)),
      [
        ["ALBUM ARTIST", "VA"],
        ["ORGANIZATION", "Reprise"],
        ["TOTALTRACKS", "12"],
        ["CONTENTADVISORY", "1"],
        ["MUSICBRAINZ_ALBUMTYPE", "EP"],
        ["MUSICBRAINZ_ALBUMSTATUS", "Official"],
      ],
      [],
    );
    return legacyFixture;
  })();
}

let yearOnlyFixture: Uint8Array | undefined;
function yearOnlyFlac(): Promise<Uint8Array> {
  return (async () => {
    yearOnlyFixture ??= patchFlacComments(
      new Uint8Array(await readFile(FIXTURE_PATH.flac)),
      [["YEAR", "1986"]],
      ["DATE"],
    );
    return yearOnlyFixture;
  })();
}

describe("alias resolution units (taglib-7ru2)", () => {
  it("remapKeysFromTagLib resolves every alias name to its camel key", () => {
    const mapped = remapKeysFromTagLib({
      "ALBUM ARTIST": ["VA"],
      ALBUM_ARTIST: ["VA"],
      ORGANIZATION: ["Reprise"],
      PUBLISHER: ["Reprise"],
      UPC: ["093624577429"],
      EAN: ["093624577429"],
      GTIN: ["093624577429"],
      TOTALTRACKS: ["12"],
      TOTALDISCS: ["2"],
      MUSICBRAINZ_ALBUMTYPE: ["EP"],
      "MusicBrainz Album Type": ["EP"],
      MUSICBRAINZ_ALBUMSTATUS: ["Official"],
      "MusicBrainz Album Status": ["Official"],
      CONTENTADVISORY: ["1"],
    });
    expect(mapped.albumArtist).toStrictEqual(["VA"]);
    expect(mapped.label).toStrictEqual(["Reprise"]);
    expect(mapped.barcode).toStrictEqual(["093624577429"]);
    expect(mapped.totalTracks).toStrictEqual(["12"]);
    expect(mapped.totalDiscs).toStrictEqual(["2"]);
    expect(mapped.releaseType).toStrictEqual(["EP"]);
    expect(mapped.releaseStatus).toStrictEqual(["Official"]);
    expect(mapped.itunesAdvisory).toStrictEqual(["1"]);
    // EXPLICIT resolves to the same group.
    expect(
      remapKeysFromTagLib({ EXPLICIT: ["0"] }).itunesAdvisory,
    ).toStrictEqual(["0"]);
  });

  it("canonical spelling wins when both are present", () => {
    const mapped = remapKeysFromTagLib({
      ALBUMARTIST: ["Canonical"],
      "ALBUM ARTIST": ["Legacy"],
    });
    expect(mapped.albumArtist).toStrictEqual(["Canonical"]);
  });

  it("typed map resolves aliases and consumes YEAR", () => {
    const tag = mapPropertiesToExtendedTag({
      "ALBUM ARTIST": ["VA"],
      TOTALTRACKS: ["12"],
      CONTENTADVISORY: ["1"],
      YEAR: ["1986"],
    });
    expect(tag.albumArtist).toStrictEqual(["VA"]);
    expect(tag.totalTracks).toStrictEqual(12);
    expect(tag.itunesAdvisory).toStrictEqual(["1"]);
    expect(tag.year).toStrictEqual(1986);
    expect(tag.date).toStrictEqual("1986");
    expect((tag as Record<string, unknown>)["YEAR"]).toStrictEqual(undefined);
  });

  it("DATE wins over YEAR when both present", () => {
    // The pipeline hands the typed map camelized keys (date) plus raw
    // pass-through keys (YEAR).
    const tag = mapPropertiesToExtendedTag({
      date: ["2020-05-05"],
      YEAR: ["1986"],
    });
    expect(tag.year).toStrictEqual(2020);
    expect(tag.date).toStrictEqual("2020-05-05");
  });
});

describe("legacy-name FLAC read on both backends (taglib-7ru2)", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] legacy fields resolve to the typed surface`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(await legacyFlac());
      const tag = mapPropertiesToExtendedTag(file.properties());
      expect(tag.albumArtist).toStrictEqual(["VA"]);
      expect(tag.label).toStrictEqual(["Reprise"]);
      expect(tag.totalTracks).toStrictEqual(12);
      expect(tag.itunesAdvisory).toStrictEqual(["1"]);
      expect(tag.releaseType).toStrictEqual(["EP"]);
      expect(tag.releaseStatus).toStrictEqual(["Official"]);
      expect(tag.year).toStrictEqual(1986); // from DATE=1986-03-25
      file.dispose();
    });

    it(`[${backend}] properties() presents canonical camel keys`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(await legacyFlac());
      const props = file.properties() as Record<string, string[]>;
      expect(props.albumArtist).toStrictEqual(["VA"]);
      expect(props.label).toStrictEqual(["Reprise"]);
      expect(props.totalTracks).toStrictEqual(["12"]);
      expect(props.itunesAdvisory).toStrictEqual(["1"]);
      expect(props.releaseType).toStrictEqual(["EP"]);
      expect(props["MUSICBRAINZ_ALBUMSTATUS"]).toStrictEqual(undefined);
      expect(props.releaseStatus).toStrictEqual(["Official"]);
      expect(props["ALBUM ARTIST"]).toStrictEqual(undefined);
      file.dispose();
    });

    it(`[${backend}] competing aliases resolve identically for properties() and getProperty()`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const cases: Array<{
        seed: Array<[string, string]>;
        expected: string[];
      }> = [
        {
          seed: [
            ["EAN", "222"],
            ["UPC", "111"],
          ],
          expected: ["111"],
        },
        {
          seed: [
            ["EAN", "222"],
            ["UPC", "111"],
            ["BARCODE", "333"],
          ],
          expected: ["333"],
        },
      ];
      for (const { seed, expected } of cases) {
        const file = await tl.open(
          patchFlacComments(
            new Uint8Array(await readFile(FIXTURE_PATH.flac)),
            seed,
            [],
          ),
        );
        try {
          expect(file.getProperty("barcode")).toStrictEqual(expected);
          expect(
            (file.properties() as Record<string, string[]>).barcode,
          ).toStrictEqual(expected);
        } finally {
          file.dispose();
        }
      }
    });

    it(`[${backend}] YEAR fallback works on a real DATE-less file`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(await yearOnlyFlac());
      const tag = mapPropertiesToExtendedTag(file.properties());
      expect(tag.year).toStrictEqual(1986);
      expect(tag.date).toStrictEqual("1986");
      // The property surface keeps the raw YEAR key (byte-stable).
      const props = file.properties() as Record<string, string[]>;
      expect(props.YEAR).toStrictEqual(["1986"]);
      expect(props.date).toStrictEqual(undefined);
      file.dispose();
    });
  }
});

// Embind's raw PropertyMap keeps the file's own spelling (ALBUM ARTIST,
// ORGANIZATION) while writes arrive canonical (ALBUMARTIST, LABEL), so a merge
// keyed on spelling could neither remove nor replace an aliased field.
describe("setProperties replaces and removes aliased fields on both backends", () => {
  const ALIASED: Array<[string, string]> = [
    ["ALBUM ARTIST", "Old VA"],
    ["ORGANIZATION", "Old Label"],
  ];
  const enc = new TextEncoder();
  const count = (hay: Uint8Array, s: string): number => {
    const n = enc.encode(s);
    let found = 0;
    outer: for (let i = 0; i + n.length <= hay.length; i++) {
      for (let j = 0; j < n.length; j++)
        if (hay[i + j] !== n[j]) continue outer;
      found++;
    }
    return found;
  };

  for (const backend of BACKENDS) {
    it(`[${backend}] removes an aliased field with []`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const seeded = patchFlacComments(
        new Uint8Array(await readFile(FIXTURE_PATH.flac)),
        ALIASED,
        [],
      );
      const file = await tl.open(seeded);
      file.setProperties({ albumArtist: [], label: [] });
      file.save();
      const saved = file.getFileBuffer();
      file.dispose();
      const reopened = await tl.open(saved.slice());
      const { albumArtist, label } = reopened.properties();
      reopened.dispose();
      expect({ albumArtist, label }).toStrictEqual({
        albumArtist: undefined,
        label: undefined,
      });
    });

    it(`[${backend}] replaces an aliased field instead of adding a second one`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const seeded = patchFlacComments(
        new Uint8Array(await readFile(FIXTURE_PATH.flac)),
        ALIASED,
        [],
      );
      const file = await tl.open(seeded);
      file.setProperties({ albumArtist: ["New VA"] });
      file.save();
      const saved = file.getFileBuffer();
      file.dispose();
      const reopened = await tl.open(saved.slice());
      const label = reopened.properties().label;
      reopened.dispose();
      expect({
        stale: count(saved, "ALBUM ARTIST=Old VA"),
        canonical: count(saved, "ALBUMARTIST=New VA"),
        label,
      }).toStrictEqual({ stale: 0, canonical: 1, label: ["Old Label"] });
    });
  }
});

describe("untouched alias spellings survive a merge", () => {
  const enc = new TextEncoder();
  const count = (hay: Uint8Array, s: string): number => {
    const n = enc.encode(s);
    let found = 0;
    outer: for (let i = 0; i + n.length <= hay.length; i++) {
      for (let j = 0; j < n.length; j++)
        if (hay[i + j] !== n[j]) continue outer;
      found++;
    }
    return found;
  };

  // Picard writes these mixed-case MP4 atoms; other tools read them by name.
  // WASI already keeps them: its half is a BASELINE for the Emscripten fix.
  for (const backend of BACKENDS) {
    it(`[${backend}] an unrelated setProperties keeps Picard's AcoustID atom names`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const seed = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
      );
      seed.setMP4FreeformItems([
        {
          mean: "com.apple.iTunes",
          name: "Acoustid Id",
          type: "utf8",
          value: "ID-MARKER",
        },
        {
          mean: "com.apple.iTunes",
          name: "Acoustid Fingerprint",
          type: "utf8",
          value: "FP-MARKER",
        },
      ]);
      seed.save();
      const seeded = seed.getFileBuffer();
      seed.dispose();

      const file = await tl.open(seeded);
      file.setProperties({ title: ["Edited"] });
      file.save();
      const saved = file.getFileBuffer();
      file.dispose();
      expect({
        mixedCase:
          count(saved, "Acoustid Id") + count(saved, "Acoustid Fingerprint"),
        upperCase:
          count(saved, "ACOUSTID_ID") + count(saved, "ACOUSTID_FINGERPRINT"),
      }).toStrictEqual({ mixedCase: 2, upperCase: 0 });
    });

    // The partial-load rebuild sends the source's raw spelling ("ALBUM ARTIST");
    // the merge must match it to the target's key however that is spelled.
    it(`[${backend}] a partial-load removal of an aliased field sticks`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const seeded = patchFlacComments(
        new Uint8Array(await readFile(FIXTURE_PATH.flac)),
        [["ALBUM ARTIST", "VA"]],
        [],
      );
      const out = await mkdtemp(join(tmpdir(), "alias-"));
      try {
        // A File input engages partial replay on BOTH backends (a WASI path
        // open would take full path mode and never exercise the journal).
        const work = join(out, "a.flac");
        await writeFile(work, seeded);
        const file = await tl.open(
          new File([new Uint8Array(seeded)], "a.flac"),
          {
            partial: true,
            maxHeaderSize: 4096,
            maxFooterSize: 1024,
          },
        );
        expectThrows(
          () => file.getFileBuffer(),
          FileOperationError,
          "partially loaded",
        );
        file.setProperties({ albumArtist: [] });
        await file.saveToFile(work);
        file.dispose();
        const saved = new Uint8Array(await readFile(work));
        expect({
          alias: count(saved, "ALBUM ARTIST=VA"),
          canonical: count(saved, "ALBUMARTIST=VA"),
        }).toStrictEqual({ alias: 0, canonical: 0 });
      } finally {
        await rm(out, { recursive: true, force: true });
      }
    });
  }

  // Two aliases with no canonical key, holding different values.
  for (const backend of BACKENDS) {
    it(`[${backend}] an unrelated edit keeps two alias spellings and their values`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const seeded = patchFlacComments(
        new Uint8Array(await readFile(FIXTURE_PATH.flac)),
        [
          ["UPC", "111"],
          ["EAN", "222"],
        ],
        [],
      );
      const file = await tl.open(seeded);
      file.setProperties({ title: ["Edited"] });
      file.save();
      const saved = file.getFileBuffer();
      file.dispose();
      expect({
        upc: count(saved, "UPC=111"),
        ean: count(saved, "EAN=222"),
        barcode: count(saved, "BARCODE="),
      }).toStrictEqual({ upc: 1, ean: 1, barcode: 0 });
    });
  }

  // A partial-load rebuild sends every key the source holds, so a file with two
  // spellings of one field yields an update carrying both. All removals run
  // before any write, or the second spelling would delete the first.
  for (const backend of BACKENDS) {
    it(`[${backend}] a partial-load save keeps both spellings of one field`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const seeded = patchFlacComments(
        new Uint8Array(await readFile(FIXTURE_PATH.flac)),
        [
          ["ALBUM ARTIST", "Alias Value"],
          ["ALBUMARTIST", "Canonical Value"],
        ],
        [],
      );
      const out = await mkdtemp(join(tmpdir(), "alias-"));
      try {
        const file = await tl.open(new File([seeded.slice()], "a.flac"), {
          partial: true,
          maxHeaderSize: 4096,
          maxFooterSize: 1024,
        });
        file.tag().setTitle("Edited");
        await file.saveToFile(join(out, "a.flac"));
        file.dispose();
        const saved = new Uint8Array(await readFile(join(out, "a.flac")));
        expect({
          alias: count(saved, "ALBUM ARTIST=Alias Value"),
          canonical: count(saved, "ALBUMARTIST=Canonical Value"),
        }).toStrictEqual({ alias: 1, canonical: 1 });
      } finally {
        await rm(out, { recursive: true, force: true });
      }
    });
  }

  for (const backend of BACKENDS) {
    // setProperty on Emscripten went straight to C++, which only adds a key,
    // so the alias spelling survived beside the new canonical value.
    it(`[${backend}] setProperty replaces an aliased field`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const seeded = patchFlacComments(
        new Uint8Array(await readFile(FIXTURE_PATH.flac)),
        [["ALBUM ARTIST", "VA"]],
        [],
      );
      const file = await tl.open(seeded);
      file.setProperty("albumArtist", "NEW");
      file.save();
      const saved = file.getFileBuffer();
      file.dispose();
      expect({
        stale: count(saved, "ALBUM ARTIST=VA"),
        canonical: count(saved, "ALBUMARTIST=NEW"),
      }).toStrictEqual({ stale: 0, canonical: 1 });
    });

    // Editing a field Picard stored as a mixed-case MP4 atom keeps that atom
    // name; WASI's half is a BASELINE.
    it(`[${backend}] editing Picard's AcoustID atom keeps its name`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const seed = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
      );
      seed.setMP4FreeformItems([
        {
          mean: "com.apple.iTunes",
          name: "Acoustid Id",
          type: "utf8",
          value: "OLD-ID",
        },
      ]);
      seed.save();
      const seeded = seed.getFileBuffer();
      seed.dispose();
      const file = await tl.open(seeded);
      file.setProperties({ acoustidId: ["NEW-ID"] });
      file.save();
      const saved = file.getFileBuffer();
      file.dispose();
      expect({
        mixedCase: count(saved, "Acoustid Id"),
        upperCase: count(saved, "ACOUSTID_ID"),
        value: count(saved, "NEW-ID"),
      }).toStrictEqual({ mixedCase: 1, upperCase: 0, value: 1 });
    });
  }

  // Only the field's own mixed-case atom spelling is reused on MP4. An alias
  // atom (a freeform "ALBUM ARTIST" beside the native aART) must not capture
  // the edit, or players reading aART lose the value. WASI is a BASELINE.
  for (const backend of BACKENDS) {
    it(`[${backend}] an MP4 edit lands in the native atom, not an alias atom`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const seed = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
      );
      seed.setProperties({ albumArtist: ["AA"] });
      seed.setMP4FreeformItems([
        {
          mean: "com.apple.iTunes",
          name: "ALBUM ARTIST",
          type: "utf8",
          value: "FREEFORM",
        },
      ]);
      seed.save();
      const seeded = seed.getFileBuffer();
      seed.dispose();

      const file = await tl.open(seeded);
      file.setProperties({ albumArtist: ["NEW"] });
      file.save();
      const reopened = await tl.open(file.getFileBuffer());
      file.dispose();
      const aART = reopened.getMP4Item("aART");
      reopened.dispose();
      expect(aART).toStrictEqual("NEW");
    });
  }

  // The read-modify-write helpers sent the whole collapsed properties() map,
  // so every field looked edited and every alias spelling was removed.
  for (const backend of BACKENDS) {
    it(`[${backend}] an applyTags-style edit keeps untouched alias spellings`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const seeded = patchFlacComments(
        new Uint8Array(await readFile(FIXTURE_PATH.flac)),
        [
          ["ORGANIZATION", "Org"],
          ["LABEL", "Lab"],
          ["UPC", "111"],
          ["EAN", "222"],
        ],
        [],
      );
      const file = await tl.open(seeded);
      mergeTagUpdates(file, { title: "Edited" });
      file.save();
      const saved = file.getFileBuffer();
      file.dispose();
      expect({
        org: count(saved, "ORGANIZATION=Org"),
        label: count(saved, "LABEL=Lab"),
        upc: count(saved, "UPC=111"),
        ean: count(saved, "EAN=222"),
        title: count(saved, "TITLE=Edited"),
      }).toStrictEqual({ org: 1, label: 1, upc: 1, ean: 1, title: 1 });
    });
  }

  for (const backend of BACKENDS) {
    // An untouched alias-only field is written back as read: no canonical copy
    // is added beside it.
    it(`[${backend}] a save adds no canonical copy of an alias-only field`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const seeded = patchFlacComments(
        new Uint8Array(await readFile(FIXTURE_PATH.flac)),
        [["ORGANIZATION", "Org"]],
        [],
      );
      const file = await tl.open(seeded);
      file.tag().setTitle("Edited");
      file.save();
      const saved = file.getFileBuffer();
      file.dispose();
      expect({
        org: count(saved, "ORGANIZATION=Org"),
        label: count(saved, "LABEL="),
      }).toStrictEqual({ org: 1, label: 0 });
    });

    // PUBLISHER is its own property, not a spelling of LABEL (taglib-iv0w).
    it(`[${backend}] a save keeps PUBLISHER beside LABEL`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const seeded = patchFlacComments(
        new Uint8Array(await readFile(FIXTURE_PATH.flac)),
        [
          ["LABEL", "Lab"],
          ["PUBLISHER", "Pub"],
        ],
        [],
      );
      const file = await tl.open(seeded);
      const read = file.properties().publisher;
      file.tag().setTitle("Edited");
      file.save();
      const saved = file.getFileBuffer();
      file.dispose();
      expect({
        read,
        publisher: count(saved, "PUBLISHER=Pub"),
        label: count(saved, "LABEL=Lab"),
      }).toStrictEqual({ read: ["Pub"], publisher: 1, label: 1 });
    });
  }

  // Picard and another tool can leave both spellings of one MP4 atom. Seeded
  // through Emscripten: WASI's setMP4FreeformItems renames the literal atom
  // (taglib-6ubi.18), which is a seeding defect, not the save under test.
  for (const backend of BACKENDS) {
    it(`[${backend}] a save keeps two spellings of an MP4 AcoustID atom`, async () => {
      const em = await TagLib.initialize({ forceWasmType: "emscripten" });
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const seed = await em.open(
        new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
      );
      seed.setMP4FreeformItems([
        {
          mean: "com.apple.iTunes",
          name: "Acoustid Id",
          type: "utf8",
          value: "PIC",
        },
        {
          mean: "com.apple.iTunes",
          name: "ACOUSTID_ID",
          type: "utf8",
          value: "UND",
        },
      ]);
      seed.save();
      const seeded = seed.getFileBuffer();
      seed.dispose();
      const file = await tl.open(seeded);
      file.tag().setTitle("Edited");
      file.save();
      const reopened = await tl.open(file.getFileBuffer());
      file.dispose();
      const items = reopened
        .getMP4FreeformItems()
        .filter((i) => i.name.toUpperCase().startsWith("ACOUSTID"))
        .map((i) => `${i.name}=${String(i.value)}`)
        .sort();
      reopened.dispose();
      expect(items).toStrictEqual(["ACOUSTID_ID=UND", "Acoustid Id=PIC"]);
    });
  }

  // writeTagsBatch with raw properties only must not rewrite untouched fields.
  // It runs on the simple API's default backend, WASI.
  it("writeTagsBatch with raw properties keeps untouched alias spellings", async () => {
    const dir = await mkdtemp(join(tmpdir(), "alias-batch-"));
    const path = join(dir, "a.flac");
    try {
      await writeFile(
        path,
        patchFlacComments(
          new Uint8Array(await readFile(FIXTURE_PATH.flac)),
          [
            ["ORGANIZATION", "Org"],
            ["LABEL", "Lab"],
          ],
          [],
        ),
      );
      const result = await writeTagsBatch([
        { path, properties: { TITLE: ["Edited"] } },
      ]);
      expect(result.items.map((i) => i.status)).toStrictEqual(["ok"]);
      const saved = new Uint8Array(await readFile(path));
      expect({
        org: count(saved, "ORGANIZATION=Org"),
        label: count(saved, "LABEL=Lab"),
      }).toStrictEqual({ org: 1, label: 1 });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  for (const backend of BACKENDS) {
    // The canonical value wins over an alias whatever their order in the file:
    // ALBUM_ARTIST and TOTALDISCS sort after their canonical keys.
    it(`[${backend}] a save keeps both values when the alias sorts after the canonical key`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const seeded = patchFlacComments(
        new Uint8Array(await readFile(FIXTURE_PATH.flac)),
        [
          ["ALBUMARTIST", "Canon"],
          ["ALBUM_ARTIST", "Alias"],
          ["DISCTOTAL", "2"],
          ["TOTALDISCS", "3"],
        ],
        [],
      );
      const file = await tl.open(seeded);
      const read = file.properties().albumArtist;
      file.tag().setTitle("Edited");
      file.save();
      const saved = file.getFileBuffer();
      file.dispose();
      expect({
        read,
        canonical: count(saved, "ALBUMARTIST=Canon"),
        alias: count(saved, "ALBUM_ARTIST=Alias"),
        discTotal: count(saved, "DISCTOTAL=2"),
        totalDiscs: count(saved, "TOTALDISCS=3"),
      }).toStrictEqual({
        read: ["Canon"],
        canonical: 1,
        alias: 1,
        discTotal: 1,
        totalDiscs: 1,
      });
    });

    // An explicit write of the value an alias already holds is still an edit.
    it(`[${backend}] a same-value setMP4Item on an alias-only field writes the atom`, async () => {
      const em = await TagLib.initialize({ forceWasmType: "emscripten" });
      const seed = await em.open(
        new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
      );
      seed.setMP4FreeformItems([
        { mean: "com.apple.iTunes", name: "UPC", type: "utf8", value: "111" },
      ]);
      seed.save();
      const seeded = seed.getFileBuffer();
      seed.dispose();
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(seeded);
      file.setMP4Item("----:com.apple.iTunes:BARCODE", "111");
      file.save();
      const saved = file.getFileBuffer();
      file.dispose();
      expect(count(saved, "BARCODE")).toBeGreaterThan(0);
    });

    // After a same-value edit drops the alias, a later untouched save must not
    // restore it from the record taken at load.
    it(`[${backend}] an alias removed by an edit stays removed on the next save`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const seeded = patchFlacComments(
        new Uint8Array(await readFile(FIXTURE_PATH.flac)),
        [
          ["LABEL", "Lab"],
          ["ORGANIZATION", "Org"],
        ],
        [],
      );
      const file = await tl.open(seeded);
      const kept = () => count(file.getFileBuffer(), "ORGANIZATION=Org");
      // The label as it was read is no edit (ADR-012).
      file.setProperties({ label: ["Lab"] });
      file.save();
      const unchanged = kept();
      file.setProperties({ label: ["New"] });
      file.save();
      const first = kept();
      file.tag().setTitle("Edited");
      file.save();
      const second = kept();
      file.dispose();
      expect({ unchanged, first, second }).toStrictEqual({
        unchanged: 1,
        first: 0,
        second: 0,
      });
    });
  }
});

describe("alias identity folds case after exact public keys", () => {
  const decLatin1 = new TextDecoder("latin1");

  for (const backend of BACKENDS) {
    it(`[${backend}] lowercase upc replaces competing canonical and alias entries`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const seeded = patchFlacComments(
        new Uint8Array(await readFile(FIXTURE_PATH.flac)),
        [
          ["UPC", "111"],
          ["EAN", "222"],
          ["BARCODE", "333"],
        ],
        [],
      );
      const file = await tl.open(seeded);
      let saved: Uint8Array;
      try {
        file.setProperty("upc", "999");
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }

      const text = decLatin1.decode(saved);
      expect(text.includes("BARCODE=999")).toStrictEqual(true);
      expect(text.includes("UPC=111")).toStrictEqual(false);
      expect(text.includes("EAN=222")).toStrictEqual(false);
      expect(text.includes("UPC=999")).toStrictEqual(false);

      const reopened = await tl.open(saved);
      try {
        expect(reopened.getProperty("barcode")).toStrictEqual(["999"]);
        expect(reopened.getProperty("upc")).toStrictEqual(["999"]);
        expect(reopened.getProperty("UPC")).toStrictEqual(["999"]);
        expect(
          (reopened.properties() as Record<string, string[]>).barcode,
        ).toStrictEqual(["999"]);
      } finally {
        reopened.dispose();
      }
    });

    it(`[${backend}] mixed-case alias album artist writes the canonical key`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const seeded = patchFlacComments(
        new Uint8Array(await readFile(FIXTURE_PATH.flac)),
        [["ALBUM ARTIST", "Old"]],
        [],
      );
      const file = await tl.open(seeded);
      let saved: Uint8Array;
      try {
        file.setProperty("Album Artist", "New");
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }

      const text = decLatin1.decode(saved);
      expect(text.includes("ALBUMARTIST=New")).toStrictEqual(true);
      expect(text.includes("ALBUM ARTIST=Old")).toStrictEqual(false);
      expect(text.includes("ALBUM ARTIST=New")).toStrictEqual(false);

      const reopened = await tl.open(saved);
      try {
        expect(reopened.getProperty("album artist")).toStrictEqual(["New"]);
        expect(reopened.getProperty("albumArtist")).toStrictEqual(["New"]);
        expect(
          (reopened.properties() as Record<string, string[]>).albumArtist,
        ).toStrictEqual(["New"]);
      } finally {
        reopened.dispose();
      }
    });

    it(`[${backend}] public year resolves DATE while raw YEAR stays distinct`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const seeded = patchFlacComments(
        new Uint8Array(await readFile(FIXTURE_PATH.flac)),
        [
          ["DATE", "2024"],
          ["YEAR", "1986"],
        ],
        ["DATE", "YEAR"],
      );
      const file = await tl.open(seeded);
      let saved: Uint8Array;
      try {
        expect(file.getProperty("year")).toStrictEqual(["2024"]);
        expect(file.getProperty("YEAR")).toStrictEqual(["1986"]);
        file.setProperty("year", "2030");
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }

      const reopened = await tl.open(saved);
      try {
        const props = reopened.properties() as Record<string, string[]>;
        expect(reopened.getProperty("date")).toStrictEqual(["2030"]);
        expect(reopened.getProperty("year")).toStrictEqual(["2030"]);
        expect(reopened.getProperty("YEAR")).toStrictEqual(["1986"]);
        expect(props.date).toStrictEqual(["2030"]);
        expect(props.YEAR).toStrictEqual(["1986"]);
      } finally {
        reopened.dispose();
      }
    });
  }
});

describe("write normalization (taglib-7ru2)", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] setProperties with an alias name writes the canonical key`, async () => {
      const src = new Uint8Array(await readFile(FIXTURE_PATH.flac));
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(new Uint8Array(src));
      file.setProperties({ "ALBUM ARTIST": ["VA"] });
      file.save();
      const buf = file.getFileBuffer();
      file.dispose();

      const text = new TextDecoder().decode(buf);
      expect(text.includes("ALBUMARTIST=VA")).toBeTruthy();
      expect(!text.includes("ALBUM ARTIST=VA")).toBeTruthy();

      const tlR = await TagLib.initialize({ forceWasmType: OTHER[backend] });
      const reopened = await tlR.open(buf);
      const props = reopened.properties() as Record<string, string[]>;
      expect(props.albumArtist).toStrictEqual(["VA"]);
      reopened.dispose();
    });

    it(`[${backend}] getProperty resolves an alias name`, async () => {
      const src = new Uint8Array(await readFile(FIXTURE_PATH.flac));
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(new Uint8Array(src));
      file.setProperty("TOTALTRACKS", "12");
      expect(file.getProperty("TOTALTRACKS")?.[0]).toStrictEqual("12");
      expect(file.getProperty("totalTracks")?.[0]).toStrictEqual("12");
      file.dispose();
    });
  }
});

describe("typed write canonicalizes a legacy APEv2-named comment", () => {
  // Consumer flow: a source FLAC carries the APEv2-style names an older tool
  // wrote. A typed batch write of a new value must leave ONE canonical field, not
  // a duplicate — no direct raw property write/clear is needed. (The value as it
  // was read is no edit: ADR-012.)
  const CASES = [
    {
      legacy: "MUSICBRAINZ_ALBUMTYPE",
      typed: "releaseType",
      canonical: "RELEASETYPE",
      value: "Album",
    },
    {
      legacy: "MUSICBRAINZ_ALBUMSTATUS",
      typed: "releaseStatus",
      canonical: "RELEASESTATUS",
      value: "Official",
    },
  ] as const;

  for (const backend of BACKENDS) {
    for (const { legacy, typed, canonical, value } of CASES) {
      it(`[${backend}] ${legacy} disappears after a typed ${typed} write`, async () => {
        const dir = await mkdtemp(join(tmpdir(), "taglib-alias-"));
        try {
          const path = join(dir, "legacy.flac");
          const src = patchFlacComments(
            new Uint8Array(await readFile(FIXTURE_PATH.flac)),
            [[legacy, value]],
            [],
          );
          await writeFile(path, src);
          await TagLib.initialize({ forceWasmType: backend });
          const written = `New ${value}`;
          const tags =
            typed === "releaseType"
              ? { releaseType: [written] }
              : { releaseStatus: [written] };
          const result = await writeTagsBatch([{ path, tags }], {
            concurrency: 1,
          });
          expect(result.items[0].status).toStrictEqual("ok");

          const buf = new Uint8Array(await readFile(path));
          const text = new TextDecoder().decode(buf);
          expect(text.includes(legacy), `${legacy} should be gone`).toBe(false);
          expect(text.includes(canonical), `${canonical} expected`).toBe(true);

          const readBack = await readTags(buf);
          expect((readBack as Record<string, unknown>)[typed]).toStrictEqual([
            written,
          ]);
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      });
    }
  }
});

describe("typed write replaces a pre-existing RELEASETYPE value", () => {
  // The reported symptom: a FLAC source whose legacy comment reads
  // RELEASETYPE=Compilation must come back with only the new value. This is
  // the disk writer; applyTags(path) intentionally returns bytes and never
  // touches the file, so a caller using it sees the old field survive.
  for (const backend of BACKENDS) {
    it(`[${backend}] Compilation is replaced and the APEv2 duplicate removed`, async () => {
      const dir = await mkdtemp(join(tmpdir(), "taglib-alias-"));
      try {
        const path = join(dir, "legacy.flac");
        const src = patchFlacComments(
          new Uint8Array(await readFile(FIXTURE_PATH.flac)),
          [
            ["RELEASETYPE", "Compilation"],
            ["MUSICBRAINZ_ALBUMTYPE", "Compilation"],
          ],
          [],
        );
        await writeFile(path, src);
        await TagLib.initialize({ forceWasmType: backend });
        const result = await writeTagsBatch(
          [{ path, tags: { releaseType: ["Album"] } }],
          { concurrency: 1 },
        );
        expect(result.items[0].status).toStrictEqual("ok");

        const buf = new Uint8Array(await readFile(path));
        const text = new TextDecoder().decode(buf);
        expect(text.includes("RELEASETYPE=Album")).toBe(true);
        expect(text.includes("RELEASETYPE=Compilation")).toBe(false);
        expect(text.includes("MUSICBRAINZ_ALBUMTYPE")).toBe(false);

        const tags = await readTags(buf);
        expect(tags.releaseType).toStrictEqual(["Album"]);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  }
});

describe("typed round-trip with legacy names (taglib-7ru2)", () => {
  it("readTags -> applyTags keeps a legacy YEAR, and a new year replaces it", async () => {
    const src = await yearOnlyFlac();
    const tags = await readTags(src);
    expect(tags.year).toStrictEqual(1986);
    expect(tags.date).toStrictEqual("1986");

    const stored = async (edit: typeof tags) => {
      const back = (await applyTags(src, edit)).bytes;
      const text = new TextDecoder().decode(back);
      return [
        text.includes("DATE=19"),
        text.includes("YEAR=1986"),
        (await readTags(back)).year,
      ];
    };
    expect([
      // As it was read, it is no edit (ADR-012).
      await stored(tags),
      await stored({ ...tags, year: 1987 }),
    ]).toStrictEqual([
      [false, true, 1986],
      [true, false, 1987],
    ]);
  });

  it("readTags reads a legacy TRACKNUM as the track, and a typed track write removes it", async () => {
    // TRACKNUM is the track's legacy copy (basic-tag.ts LEGACY_SCALAR_KEYS),
    // as YEAR is the year's: tag().track already fell back to it.
    const src = patchFlacComments(
      new Uint8Array(await readFile(FIXTURE_PATH.flac)),
      [["TRACKNUM", "7"]],
      ["TRACKNUMBER", "TRACKNUM"],
    );
    const tags = (await readTags(src)) as Record<string, unknown>;
    const legacyKeys = Object.keys(tags).filter((k) => /^tracknum$/i.test(k));
    expect({
      track: tags.track,
      trackNumber: tags.trackNumber,
      legacyKeys,
    }).toStrictEqual({ track: 7, trackNumber: "7", legacyKeys: [] });

    const text = new TextDecoder().decode(
      (await applyTags(src, { track: 9 })).bytes,
    );
    expect({
      number: text.includes("TRACKNUMBER=9"),
      legacy: text.includes("TRACKNUM=7"),
    }).toStrictEqual({ number: true, legacy: false });
  });
});

// One update can name a field twice, under two spellings. An empty entry used
// to erase the value under the other one (taglib-v7f3).
describe("one update naming a field under two spellings", () => {
  const UPDATES: ReadonlyArray<[Record<string, string[]>, string[]]> = [
    // An empty entry never erases a value under another spelling.
    [{ ALBUMARTIST: ["A"], "ALBUM ARTIST": [] }, ["A"]],
    [{ "ALBUM ARTIST": [], ALBUMARTIST: ["A"] }, ["A"]],
    [{ ALBUMARTIST: [], "ALBUM ARTIST": ["A"] }, ["A"]],
    [{ ALBUMARTIST: [""], "ALBUM ARTIST": ["A"] }, ["A"]],
    [{ "ALBUM ARTIST": ["A"], ALBUMARTIST: [""] }, ["A"]],
    [{ albumArtist: ["A"], "Album Artist": [] }, ["A"]],
    // Of two values the later one wins, as in any object spread.
    [{ ALBUMARTIST: ["B"], "ALBUM ARTIST": ["A"] }, ["A"]],
    [{ "ALBUM ARTIST": ["B"], ALBUMARTIST: ["A"] }, ["A"]],
    [{ albumArtist: ["B"], ALBUMARTIST: ["A"] }, ["A"]],
  ];
  const TWICE = ["mp3", "flac", "m4a", "wv", "wma"] as const;

  for (const backend of ["wasi", "emscripten"] as const) {
    const edited = async (
      format: (typeof TWICE)[number],
      edit: (file: AudioFile) => void,
    ) => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH[format])),
      );
      try {
        edit(file);
        file.save();
        const reopened = await tl.open(file.getFileBuffer());
        const properties = reopened.properties();
        reopened.dispose();
        return properties;
      } finally {
        file.dispose();
      }
    };

    it(`[${backend}] setProperties keeps the value`, async () => {
      const results: unknown[] = [];
      const expected: unknown[] = [];
      for (const format of TWICE) {
        for (const [update, albumArtist] of UPDATES) {
          const read = await edited(format, (f) => f.setProperties(update));
          results.push([format, update, read.albumArtist]);
          expected.push([format, update, albumArtist]);
        }
      }
      expect(results).toStrictEqual(expected);
    });

    it(`[${backend}] an edit spread over properties() applies under any spelling`, async () => {
      const results: unknown[] = [];
      for (const format of TWICE) {
        const read = await edited(format, (file) => {
          file.setProperties({
            title: ["Old"],
            albumArtist: ["Old"],
            barcode: ["1"],
            totalTracks: ["12"],
            trackNumber: ["3"],
          });
          file.setProperties({
            ...file.properties(),
            TITLE: [],
            "ALBUM ARTIST": ["New"],
            UPC: ["2"],
            TRACKTOTAL: ["14"],
          });
        });
        results.push([
          format,
          read.title,
          read.albumArtist,
          read.barcode,
          read.totalTracks ?? read.trackNumber?.[0]?.split("/").slice(1),
        ]);
      }
      expect(results).toStrictEqual(
        TWICE.map((format) => [format, undefined, ["New"], ["2"], ["14"]]),
      );
    });
  }

  it("writeTagsBatch settles them by the same rule", async () => {
    const dir = await mkdtemp(join(tmpdir(), "taglib-v7f3-"));
    try {
      const cases: Array<
        [Parameters<typeof writeTagsBatch>[0][number], unknown]
      > = [
        ...UPDATES.map(
          ([properties, expected], index) =>
            [{ path: join(dir, `${index}.flac`), properties }, expected] as [
              Parameters<typeof writeTagsBatch>[0][number],
              unknown,
            ],
        ),
        [
          {
            path: join(dir, "undefined.flac"),
            tags: { albumArtist: "A" },
            properties: { ALBUMARTIST: undefined } as never,
          },
          ["A"],
        ],
        [
          {
            path: join(dir, "channels.flac"),
            tags: { albumArtist: "B" },
            properties: { ALBUMARTIST: ["A"] },
          },
          ["A"],
        ],
      ];
      const source = await readFile(FIXTURE_PATH.flac);
      for (const [{ path }] of cases) await writeFile(path, source);
      const result = await writeTagsBatch(cases.map(([update]) => update));
      expect(result.items.map((entry) => entry.status)).toStrictEqual(
        cases.map(() => "ok"),
      );
      const read: unknown[] = [];
      for (const [{ path }] of cases) {
        read.push((await readTags(path)).albumArtist);
      }
      expect(read).toStrictEqual(cases.map(([, expected]) => expected));
    } finally {
      await rm(dir, { recursive: true });
    }
  });
});
