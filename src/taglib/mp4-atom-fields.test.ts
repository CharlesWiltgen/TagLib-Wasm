/**
 * Atom ownership is TagLib's, not taglib-wasm's public PROPERTIES list
 * (ADR-010 decision 7). `MP4_ATOM_PROPERTY` is the full protected
 * `namePropertyMap`; this suite pins every entry and the ownership rules both
 * ways. The map is a static table now: the test-only native bindings that once
 * validated it live were retired with the per-owner structure write model.
 */

import { describe, expect, it } from "vite-plus/test";
import {
  atomDerivedField,
  atomFields,
  atomPropertyKey,
  atomsForField,
  isTextFreeform,
  MP4_ATOM_PROPERTY,
  upperNameTwin,
} from "./mp4-atom-fields.ts";

const FREEFORM = "----:com.apple.iTunes:";
const TEXT = 1;

describe("MP4_ATOM_PROPERTY", () => {
  it("holds TagLib's full 40 standard + 32 freeform map", () => {
    expect(MP4_ATOM_PROPERTY.size).toStrictEqual(72);
    const standard = [...MP4_ATOM_PROPERTY.keys()].filter(
      (atom) => !atom.startsWith("----:"),
    );
    const freeform = [...MP4_ATOM_PROPERTY.keys()].filter((atom) =>
      atom.startsWith("----:"),
    );
    expect(standard).toHaveLength(40);
    expect(freeform).toHaveLength(32);
  });

  it("maps standard atoms TagLib exposes nowhere else", () => {
    expect(MP4_ATOM_PROPERTY.get("ownr")).toStrictEqual("OWNER");
    expect(MP4_ATOM_PROPERTY.get("catg")).toStrictEqual("PODCASTCATEGORY");
    expect(MP4_ATOM_PROPERTY.get("tvsn")).toStrictEqual("TVSEASON");
    expect(MP4_ATOM_PROPERTY.get("©lyr")).toStrictEqual("LYRICS");
  });

  it("maps the explicit freeform entries TagLib names", () => {
    expect(
      MP4_ATOM_PROPERTY.get(`${FREEFORM}MusicBrainz Track Id`),
    ).toStrictEqual("MUSICBRAINZ_TRACKID");
    expect(MP4_ATOM_PROPERTY.get(`${FREEFORM}MOOD`)).toStrictEqual("MOOD");
    expect(MP4_ATOM_PROPERTY.get(`${FREEFORM}BARCODE`)).toStrictEqual(
      "BARCODE",
    );
  });
});

describe("atomPropertyKey", () => {
  it("uses the explicit TagLib map first", () => {
    expect(atomPropertyKey("trkn")).toStrictEqual("TRACKNUMBER");
    expect(atomPropertyKey("disk")).toStrictEqual("DISCNUMBER");
    expect(atomPropertyKey(`${FREEFORM}MusicBrainz Track Id`)).toStrictEqual(
      "MUSICBRAINZ_TRACKID",
    );
  });

  it("derives the key of an unnamed Apple freeform atom", () => {
    expect(atomPropertyKey(`${FREEFORM}UPC`)).toStrictEqual("UPC");
    expect(atomPropertyKey(`${FREEFORM}Mood`)).toStrictEqual("Mood");
  });

  it("has no key for an unmapped 4CC or a foreign mean", () => {
    expect(atomPropertyKey("zzzz")).toBeUndefined();
    expect(atomPropertyKey("----:com.foo:LABEL")).toBeUndefined();
    expect(atomPropertyKey("----:")).toBeUndefined();
  });
});

describe("atomDerivedField", () => {
  it("resolves the camel property and read aliases", () => {
    expect(atomDerivedField("©nam")).toStrictEqual("title");
    expect(atomDerivedField("©lyr")).toStrictEqual("lyrics");
    expect(atomDerivedField("©enc")).toStrictEqual("encodedBy");
    expect(atomDerivedField("©wrk")).toStrictEqual("work");
    expect(atomDerivedField(`${FREEFORM}UPC`)).toStrictEqual("barcode");
    expect(atomDerivedField(`${FREEFORM}EAN`)).toStrictEqual("barcode");
    expect(atomDerivedField(`${FREEFORM}ORGANIZATION`)).toStrictEqual("label");
  });

  it("passes raw wire keys through when PROPERTIES has no camel name", () => {
    expect(atomDerivedField("ownr")).toStrictEqual("OWNER");
    expect(atomDerivedField("tvsn")).toStrictEqual("TVSEASON");
    expect(atomDerivedField("catg")).toStrictEqual("PODCASTCATEGORY");
    expect(atomDerivedField("©mvi")).toStrictEqual("MOVEMENTNUMBER");
  });

  it("resolves mixed-case freeform names and TagLib's other atoms", () => {
    expect(atomDerivedField(`${FREEFORM}iTunNORM`)).toStrictEqual(
      "appleSoundCheck",
    );
    expect(atomDerivedField(`${FREEFORM}replaygain_track_gain`)).toStrictEqual(
      "replayGainTrackGain",
    );
    expect(atomDerivedField(`${FREEFORM}mood`)).toStrictEqual("mood");
    expect(atomDerivedField(`${FREEFORM}Mood`)).toStrictEqual("mood");
  });
});

describe("upperNameTwin", () => {
  it("upper-cases only the bare NAME, ASCII-only", () => {
    expect(upperNameTwin(`${FREEFORM}iTunNORM`)).toStrictEqual(
      `${FREEFORM}ITUNNORM`,
    );
    expect(upperNameTwin(`${FREEFORM}Mood`)).toStrictEqual(`${FREEFORM}MOOD`);
    expect(upperNameTwin(`${FREEFORM}MusicBrainz Track Id`)).toStrictEqual(
      `${FREEFORM}MUSICBRAINZ TRACK ID`,
    );
    expect(upperNameTwin(`${FREEFORM}Straße`)).toStrictEqual(
      `${FREEFORM}STRAßE`,
    );
  });

  it("leaves non-Apple names alone", () => {
    expect(upperNameTwin("----:com.foo:label")).toStrictEqual(
      "----:com.foo:label",
    );
    expect(upperNameTwin("©nam")).toStrictEqual("©nam");
  });

  it("is not a whole-key toUpperCase (the iTunNORM regression)", () => {
    const atom = `${FREEFORM}iTunNORM`;
    const naive = atom.toUpperCase();
    // The naive form moves the mean out of Apple's namespace and is not a
    // table key, so it would own nothing.
    expect(naive).toStrictEqual("----:COM.APPLE.ITUNES:ITUNNORM");
    expect(MP4_ATOM_PROPERTY.has(naive)).toStrictEqual(false);
    expect(atomFields(naive, TEXT)).toStrictEqual([]);
    expect(upperNameTwin(atom)).toStrictEqual(`${FREEFORM}ITUNNORM`);
    expect(atomFields(`${FREEFORM}ITUNNORM`, TEXT)).toStrictEqual([
      "appleSoundCheck",
    ]);
  });
});

describe("atomFields: standard atoms", () => {
  it("gives trkn and disk both halves of their pair", () => {
    expect(atomFields("trkn")).toStrictEqual(["trackNumber", "totalTracks"]);
    expect(atomFields("disk")).toStrictEqual(["discNumber", "totalDiscs"]);
  });

  it("maps the standard atoms by their TagLib property", () => {
    expect(atomFields("©nam")).toStrictEqual(["title"]);
    expect(atomFields("cprt")).toStrictEqual(["copyright"]);
    expect(atomFields("ownr")).toStrictEqual(["OWNER"]);
    expect(atomFields("©lyr")).toStrictEqual(["lyrics"]);
    expect(atomFields("©enc")).toStrictEqual(["encodedBy"]);
    expect(atomFields("©wrk")).toStrictEqual(["work"]);
  });

  it("maps the tv and podcast atoms TagLib keeps in its protected map", () => {
    expect(atomFields("tvsn")).toStrictEqual(["TVSEASON"]);
    expect(atomFields("tves")).toStrictEqual(["TVEPISODE"]);
    expect(atomFields("tven")).toStrictEqual(["TVEPISODEID"]);
    expect(atomFields("tvnn")).toStrictEqual(["TVNETWORK"]);
    expect(atomFields("tvsh")).toStrictEqual(["TVSHOW"]);
    expect(atomFields("pcst")).toStrictEqual(["PODCAST"]);
    expect(atomFields("catg")).toStrictEqual(["PODCASTCATEGORY"]);
    expect(atomFields("desc")).toStrictEqual(["PODCASTDESC"]);
    expect(atomFields("egid")).toStrictEqual(["podcastId"]);
    expect(atomFields("purl")).toStrictEqual(["podcastUrl"]);
    expect(atomFields("pgap")).toStrictEqual(["GAPLESSPLAYBACK"]);
    expect(atomFields("shwm")).toStrictEqual(["SHOWWORKMOVEMENT"]);
    expect(atomFields("©mvn")).toStrictEqual(["MOVEMENTNAME"]);
    expect(atomFields("©mvi")).toStrictEqual(["MOVEMENTNUMBER"]);
    expect(atomFields("©mvc")).toStrictEqual(["MOVEMENTCOUNT"]);
  });

  it("owns the advisory byte", () => {
    expect(atomFields("rtng")).toStrictEqual(["itunesAdvisory"]);
  });

  it("rejects the complex atoms and owns nothing unmapped", () => {
    expect(atomFields("covr")).toStrictEqual([]);
    expect(atomFields("stem")).toStrictEqual([]);
    expect(atomFields("chpl")).toStrictEqual([]);
    expect(atomFields("zzzz")).toStrictEqual([]);
  });
});

describe("atomFields: freeform ownership", () => {
  it("owns the explicit freeform names", () => {
    expect(atomFields(`${FREEFORM}BARCODE`, TEXT)).toStrictEqual(["barcode"]);
    expect(atomFields(`${FREEFORM}MOOD`, TEXT)).toStrictEqual(["mood"]);
    expect(atomFields(`${FREEFORM}MusicBrainz Track Id`, TEXT)).toStrictEqual([
      "musicbrainzTrackId",
    ]);
  });

  it("owns the ry0r alias spellings of a field", () => {
    expect(atomFields(`${FREEFORM}UPC`, TEXT)).toStrictEqual(["barcode"]);
    expect(atomFields(`${FREEFORM}EAN`, TEXT)).toStrictEqual(["barcode"]);
    expect(atomFields(`${FREEFORM}ORGANIZATION`, TEXT)).toStrictEqual([
      "label",
    ]);
    expect(atomFields(`${FREEFORM}ALBUM ARTIST`, TEXT)).toStrictEqual([
      "albumArtist",
    ]);
  });

  it("owns a mixed-case name through its ASCII upper twin", () => {
    expect(atomFields(`${FREEFORM}iTunNORM`, TEXT)).toStrictEqual([
      "appleSoundCheck",
    ]);
    expect(atomFields(`${FREEFORM}replaygain_track_gain`, TEXT)).toStrictEqual([
      "replayGainTrackGain",
    ]);
    expect(atomFields(`${FREEFORM}mood`, TEXT)).toStrictEqual(["mood"]);
    expect(atomFields(`${FREEFORM}Mood`, TEXT)).toStrictEqual(["mood"]);
  });

  it("does not own a freeform twin of a standard atom", () => {
    expect(atomFields(`${FREEFORM}TITLE`, TEXT)).toStrictEqual([]);
    expect(atomFields(`${FREEFORM}TRACKNUMBER`, TEXT)).toStrictEqual([]);
    expect(atomFields(`${FREEFORM}ARTIST`, TEXT)).toStrictEqual([]);
  });

  it("does not own the separator variant of a mapped name", () => {
    // TagLib rebuilds `MusicBrainz Track Id`, not the underscore spelling.
    expect(atomFields(`${FREEFORM}MUSICBRAINZ_TRACKID`, TEXT)).toStrictEqual(
      [],
    );
  });

  it("does not own a foreign mean", () => {
    expect(atomFields("----:com.foo:LABEL", TEXT)).toStrictEqual([]);
    expect(atomFields("----:com.foo:UPC", TEXT)).toStrictEqual([]);
  });

  it("never owns a typed atom", () => {
    expect(atomFields(`${FREEFORM}UPC`, 21)).toStrictEqual([]);
    expect(atomFields(`${FREEFORM}BARCODE`, 21)).toStrictEqual([]);
    expect(atomFields(`${FREEFORM}TITLE`, 0)).toStrictEqual([]);
    expect(atomFields(`${FREEFORM}UPC`, undefined)).toStrictEqual([]);
  });
});

describe("isTextFreeform", () => {
  it("requires an Apple freeform atom holding UTF-8 text", () => {
    expect(isTextFreeform(`${FREEFORM}UPC`, 1)).toStrictEqual(true);
    expect(isTextFreeform(`${FREEFORM}UPC`, 21)).toStrictEqual(false);
    expect(isTextFreeform(`${FREEFORM}UPC`, undefined)).toStrictEqual(false);
    expect(isTextFreeform("trkn", 1)).toStrictEqual(false);
    expect(isTextFreeform("----:com.foo:UPC", 1)).toStrictEqual(false);
  });
});

describe("atomsForField", () => {
  it("accepts name/type pairs and never returns a typed atom", () => {
    expect(atomsForField("barcode", [[`${FREEFORM}UPC`, 1]])).toStrictEqual([
      `${FREEFORM}UPC`,
    ]);
    // A typed atom is unowned, so the table's text atom is the write target.
    expect(atomsForField("barcode", [[`${FREEFORM}UPC`, 21]])).toStrictEqual([
      `${FREEFORM}BARCODE`,
    ]);
    expect(atomsForField("barcode", [[`${FREEFORM}UPC`, 0]])).toStrictEqual([
      `${FREEFORM}BARCODE`,
    ]);
  });

  it("prefers the file's captured atom names", () => {
    expect(atomsForField("mood", [`${FREEFORM}Mood`])).toStrictEqual([
      `${FREEFORM}Mood`,
    ]);
    expect(
      atomsForField("barcode", [`${FREEFORM}BARCODE`, `${FREEFORM}UPC`]),
    ).toStrictEqual([`${FREEFORM}BARCODE`, `${FREEFORM}UPC`]);
  });

  it("falls back to the table only when the file has no such atom", () => {
    expect(atomsForField("mood")).toStrictEqual([`${FREEFORM}MOOD`]);
    expect(atomsForField("title")).toStrictEqual(["©nam"]);
    expect(atomsForField("TITLE")).toStrictEqual(["©nam"]);
    expect(atomsForField("lyrics")).toStrictEqual(["©lyr"]);
  });

  it("resolves the pair and special fields to their atoms", () => {
    expect(atomsForField("track")).toStrictEqual(["trkn"]);
    expect(atomsForField("trackNumber")).toStrictEqual(["trkn"]);
    expect(atomsForField("totalTracks")).toStrictEqual(["trkn"]);
    expect(atomsForField("discNumber")).toStrictEqual(["disk"]);
    expect(atomsForField("totalDiscs")).toStrictEqual(["disk"]);
    expect(atomsForField("itunesAdvisory")).toStrictEqual(["rtng"]);
  });

  it("ignores captured names the field does not own", () => {
    // A freeform TITLE twin is not what a title write lands on.
    expect(atomsForField("title", [`${FREEFORM}TITLE`])).toStrictEqual([
      "©nam",
    ]);
    expect(atomsForField("title", ["----:com.foo:TITLE"])).toStrictEqual([
      "©nam",
    ]);
  });

  it("has no atom for a field TagLib's table does not name", () => {
    expect(atomsForField("appleSoundCheck")).toStrictEqual([]);
    expect(atomsForField("")).toStrictEqual([]);
  });
});
