/**
 * @fileoverview Read-side alias layer (taglib-7ru2).
 *
 * Legacy/common wire names resolve to the canonical property:
 *   ALBUM ARTIST/ALBUM_ARTIST -> albumArtist
 *   ORGANIZATION/PUBLISHER    -> label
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
import { remapKeysFromTagLib } from "../src/constants/properties.ts";
import { applyTags, readTags, writeTagsBatch } from "../src/simple/index.ts";
import { mapPropertiesToExtendedTag } from "../src/utils/tag-mapping.ts";
import { FIXTURE_PATH } from "./shared-fixtures.ts";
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
  // wrote. A typed batch write must leave ONE canonical field, not a
  // duplicate — no direct raw property write/clear is needed.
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
          const tags =
            typed === "releaseType"
              ? { releaseType: [value] }
              : { releaseStatus: [value] };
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
            value,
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
  it("readTags -> applyTags preserves resolved values and canonicalizes YEAR", async () => {
    const src = await yearOnlyFlac();
    const tags = await readTags(src);
    expect(tags.year).toStrictEqual(1986);
    expect(tags.date).toStrictEqual("1986");

    const back = await applyTags(src, tags);
    const text = new TextDecoder().decode(back);
    // The typed surface canonicalizes the fallback: YEAR becomes DATE.
    expect(text.includes("DATE=1986")).toBeTruthy();
    expect(!text.includes("YEAR=1986")).toBeTruthy();
    const reread = await readTags(back);
    expect(reread.year).toStrictEqual(1986);
  });
});

// Embind's raw PropertyMap keeps the file's own spelling (ALBUM ARTIST,
// ORGANIZATION) while writes arrive canonical (ALBUMARTIST, LABEL), so a merge
// keyed on spelling could neither remove nor replace an aliased field. Drives
// AudioFile with forceWasmType: the simple API's cached instance is WASI unless
// buffer mode is on, so its [emscripten] cases never reached this path.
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
      // The untouched alias may be rewritten canonically; its value must stay.
      expect({
        stale: count(saved, "ALBUM ARTIST=Old VA"),
        canonical: count(saved, "ALBUMARTIST=New VA"),
        label,
      }).toStrictEqual({ stale: 0, canonical: 1, label: ["Old Label"] });
    });
  }
});
