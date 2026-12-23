import { describe, expect, it } from "vite-plus/test";
import { SUPPORTED_FORMATS } from "../src/errors.ts";

describe("SUPPORTED_FORMATS", () => {
  it("names every format the library reads", () => {
    // Prose source: README "Supported Formats" (the section corrected in
    // 159e0da), which names MP3/AAC/M4A/MP4/FLAC/OGG (Vorbis, FLAC-in-Ogg,
    // Speex)/WAV plus Opus, APE, MPC, WavPack, TrueAudio, AIFF, WMA and — for
    // the rest — FileType itself (src/types/audio-formats.ts). Every FileType
    // member except "unknown" appears, under either its FileType spelling or
    // the extension alias users' files carry.
    expect(SUPPORTED_FORMATS).toStrictEqual([
      "MP3",
      "AAC",
      "MP4",
      "M4A",
      "FLAC",
      "OGG",
      "OPUS",
      "OggFLAC",
      "SPEEX",
      "WAV",
      "AIFF",
      "ASF",
      "APE",
      "DSF",
      "DSDIFF",
      "WV",
      "MPC",
      "TTA",
      "SHN",
      "MOD",
      "S3M",
      "IT",
      "XM",
      "MATROSKA",
      "MKA",
    ]);
  });
});
