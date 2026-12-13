import { describe, expect, it } from "vite-plus/test";
import {
  mapPropertiesToExtendedTag,
  normalizeTagInput,
} from "./tag-mapping.ts";

describe(mapPropertiesToExtendedTag.name, () => {
  it("should map basic fields", () => {
    const result = mapPropertiesToExtendedTag({
      title: ["Hello"],
      artist: ["Artist"],
      date: ["2025"],
      trackNumber: ["3"],
    });
    expect(result).toStrictEqual({
      title: ["Hello"],
      artist: ["Artist"],
      year: 2025,
      date: "2025",
      track: 3,
      // The raw string rides alongside the narrowed number, exactly as `date`
      // does beside `year` — without it a readTags() -> applyTags() round-trip
      // rewrites "3/12" as "3" (taglib-qpl).
      trackNumber: "3",
    });
  });

  it("should preserve a full ISO date string alongside the numeric year", () => {
    const result = mapPropertiesToExtendedTag({ date: ["1975-10-31"] });
    expect(result).toStrictEqual({ year: 1975, date: "1975-10-31" });
  });

  it("should map extended string fields", () => {
    const result = mapPropertiesToExtendedTag({
      albumArtist: ["Various Artists"],
      composer: ["Bach", "Handel"],
      musicbrainzTrackId: ["abc-123"],
      replayGainTrackGain: ["-6.54 dB"],
    });
    expect(result).toStrictEqual({
      albumArtist: ["Various Artists"],
      composer: ["Bach", "Handel"],
      musicbrainzTrackId: ["abc-123"],
      replayGainTrackGain: ["-6.54 dB"],
    });
  });

  it("should map numeric extended fields", () => {
    const result = mapPropertiesToExtendedTag({
      discNumber: ["2"],
      totalTracks: ["12"],
      totalDiscs: ["3"],
      bpm: ["128"],
    });
    expect(result).toStrictEqual({
      discNumber: 2,
      totalTracks: 12,
      totalDiscs: 3,
      bpm: 128,
    });
  });

  it("should map compilation to boolean", () => {
    expect(
      mapPropertiesToExtendedTag({ compilation: ["1"] }).compilation,
    ).toStrictEqual(true);
    expect(
      mapPropertiesToExtendedTag({ compilation: ["0"] }).compilation,
    ).toStrictEqual(false);
    // Non-canonical disk values (literal "true" COMPILATION fields) must
    // read the same on both backends: WASI canonicalizes to "1", Emscripten
    // surfaces "true" verbatim (taglib-c9b).
    expect(
      mapPropertiesToExtendedTag({ compilation: ["true"] }).compilation,
    ).toStrictEqual(true);
    expect(
      mapPropertiesToExtendedTag({ compilation: ["false"] }).compilation,
    ).toStrictEqual(false);
  });

  it("should pass through unknown camelCase property keys", () => {
    const result = mapPropertiesToExtendedTag({
      title: ["X"],
      someUnknownKey: ["kept"],
    });
    expect(result.title).toStrictEqual(["X"]);
    expect((result as Record<string, unknown>).someUnknownKey).toStrictEqual([
      "kept",
    ]);
  });

  it("should skip fields with empty values arrays", () => {
    const result = mapPropertiesToExtendedTag({
      title: [],
      albumArtist: [],
      discNumber: [],
      compilation: [],
    });
    expect(result).toStrictEqual({});
  });

  it("should drop non-numeric year/track but preserve both raw strings", () => {
    const result = mapPropertiesToExtendedTag({
      date: ["not-a-number"],
      trackNumber: ["abc"],
    });
    // Numeric mirrors are dropped when they do not parse; the raw strings are
    // still the authoritative values and must survive.
    expect(result).toStrictEqual({ date: "not-a-number", trackNumber: "abc" });
  });
});
