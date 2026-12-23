import { describe, expect, it } from "vite-plus/test";
import { getFormat } from "./audio-properties.ts";

describe("getFormat canonical native file type", () => {
  it("projects the snapshot's native fileFormat verbatim", () => {
    expect(getFormat({ fileFormat: "AAC" })).toStrictEqual("AAC");
    expect(getFormat({ fileFormat: "OggFLAC" })).toStrictEqual("OggFLAC");
    expect(getFormat({ fileFormat: "MOD" })).toStrictEqual("MOD");
  });

  it("returns unknown when the snapshot carries no fileFormat", () => {
    expect(getFormat(null)).toStrictEqual("unknown");
    expect(getFormat({ containerFormat: "MP3" })).toStrictEqual("unknown");
  });
});
