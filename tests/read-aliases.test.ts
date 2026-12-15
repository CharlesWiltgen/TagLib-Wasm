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
import { TagLib } from "../src/taglib.ts";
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

  for (const backend of BACKENDS) {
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

    // The read-modify-write helpers sent the whole collapsed properties() map,
    // so every field looked edited and every alias spelling was removed.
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
