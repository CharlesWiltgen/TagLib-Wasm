import { describe, expect, it } from "vite-plus/test";
import {
  id3v2End,
  metadataFitsInHeader,
  partialGeometryAvailable,
  trailerFitsInFooter,
} from "./metadata-extent.ts";

/** ID3v2 header: "ID3", version, flags, then the size as four syncsafe bytes. */
function id3v2(declaredSize: number, flags = 0): Uint8Array {
  const b = new Uint8Array(10);
  b.set(new TextEncoder().encode("ID3"), 0);
  b[3] = 3;
  b[5] = flags;
  b[6] = (declaredSize >>> 21) & 0x7f;
  b[7] = (declaredSize >>> 14) & 0x7f;
  b[8] = (declaredSize >>> 7) & 0x7f;
  b[9] = declaredSize & 0x7f;
  return b;
}

/** One FLAC METADATA_BLOCK_HEADER: last-block flag, type, 24-bit length. */
function flacBlock(length: number, isLast: boolean, type = 1): Uint8Array {
  const b = new Uint8Array(4 + length);
  b[0] = (isLast ? 0x80 : 0) | type;
  b[1] = (length >>> 16) & 0xff;
  b[2] = (length >>> 8) & 0xff;
  b[3] = length & 0xff;
  return b;
}

/**
 * A COMPLETE ID3v2 tag: the header plus the bytes it declares. Distinct from
 * the bare `id3v2()` header above, which is used only to check that a probe
 * refuses to vouch for an extent the buffer does not contain.
 */
function id3v2Tag(declaredSize: number, flags = 0): Uint8Array {
  const out = new Uint8Array(10 + declaredSize + (flags & 0x10 ? 10 : 0));
  out.set(id3v2(declaredSize, flags), 0);
  return out;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/** One MP4 top-level atom: 32-bit big-endian size, then the four-char type. */
function atom(type: string, payloadLength: number): Uint8Array {
  const size = 8 + payloadLength;
  const b = new Uint8Array(size);
  b[0] = (size >>> 24) & 0xff;
  b[1] = (size >>> 16) & 0xff;
  b[2] = (size >>> 8) & 0xff;
  b[3] = size & 0xff;
  b.set(new TextEncoder().encode(type), 4);
  return b;
}

/** One MP4 box with a payload, for building nested atom trees. */
function box(type: string, payload: Uint8Array): Uint8Array {
  const out = atom(type, payload.length);
  out.set(payload, 8);
  return out;
}

const LIMIT = 1024;

describe("metadataFitsInHeader", () => {
  /** One Ogg page: "OggS", header bytes, a segment table, then its payload. */
  function oggPage(segments: number[], payload?: number[]): Uint8Array {
    const payloadLength = segments.reduce((n, s) => n + s, 0);
    const b = new Uint8Array(27 + segments.length + payloadLength);
    b.set(new TextEncoder().encode("OggS"), 0);
    b[26] = segments.length;
    b.set(Uint8Array.from(segments), 27);
    if (payload) b.set(Uint8Array.from(payload), 27 + segments.length);
    return b;
  }

  it("accepts an ID3v2 tag that ends inside the window", () => {
    // 10-byte header + 100 declared = 110 bytes, well inside LIMIT.
    expect(metadataFitsInHeader(id3v2Tag(100), LIMIT)).toStrictEqual(true);
  });

  it("rejects an ID3v2 tag that ends past the window", () => {
    // The reported defect: a tag larger than the header window gets spliced
    // mid-frame, so the caller must fall back to a full read.
    expect(metadataFitsInHeader(id3v2Tag(LIMIT), LIMIT)).toStrictEqual(false);
  });

  it("counts the ID3v2 footer against the window", () => {
    // Footer flag (0x10) adds 10 bytes beyond the declared size, which is
    // exactly enough to push this tag over. Sized so the no-footer case ends
    // just INSIDE the window rather than exactly filling it: a tag that fills
    // the window leaves no room to check what follows it, and is correctly
    // rejected on those grounds instead — which is a different rule.
    const almost = LIMIT - 15;
    expect(metadataFitsInHeader(id3v2Tag(almost), LIMIT)).toStrictEqual(true);
    expect(metadataFitsInHeader(id3v2Tag(almost, 0x10), LIMIT)).toStrictEqual(
      false,
    );
  });

  it("counts a flagged ID3v2 footer only where there is one", () => {
    // Some tags flag a footer they lack: the audio, or the next tag, starts right
    // behind the frames (taglib-mfmy.90).
    const flagged = id3v2Tag(20, 0x10).subarray(0, 30);
    const audio = Uint8Array.of(0xff, 0xfb, ...new Uint8Array(38));
    const footer = new Uint8Array(10);
    footer.set(new TextEncoder().encode("3DI"));
    const damaged = new Uint8Array(10);
    const next = id3v2Tag(20).subarray(0, 30);
    expect(
      [
        [flagged, audio],
        [flagged, footer, audio],
        [flagged, next, audio],
        [flagged, damaged, next, audio],
        [flagged, damaged, audio],
        [flagged, flagged.subarray(0, 10), audio],
      ].map((parts) => id3v2End(concat(...parts))),
    ).toStrictEqual([30, 40, 60, 70, 30, 40]);
  });

  it("takes unknown bytes for a footer where MPEG frames start behind them", () => {
    const flagged = id3v2Tag(20, 0x10).subarray(0, 30);
    // MPEG-1 layer III, 128 kbit/s at 44.1 kHz: 417 bytes.
    const frame = new Uint8Array(417);
    frame.set([0xff, 0xfb, 0x90, 0x64]);
    const unknown = new TextEncoder().encode("0123456789");
    expect({
      two: id3v2End(concat(flagged, unknown, frame, frame)),
      one: id3v2End(concat(flagged, unknown, frame, new Uint8Array(417))),
      cut: id3v2End(concat(flagged, unknown, frame)),
      inPlace: id3v2End(concat(flagged, frame, frame)),
    }).toStrictEqual({ two: 40, one: 30, cut: 40, inPlace: 30 });
  });

  it("takes unknown bytes for a footer only where a mark stands behind them", () => {
    const flagged = id3v2Tag(20, 0x10).subarray(0, 30);
    const marks = ["fLaC", "TTA1", "OggS", "MAC ", "MPCK", "MP+", "wvpk"];
    marks.push("RIFF", "FORM", "TAG", "APETAGEX");
    const frames = ["\u00FF\u00FB", "\u00FF\u00F1"];
    const unknown = "0123456789";
    const endBefore = (text: string) =>
      id3v2End(
        concat(flagged, Buffer.from(text, "latin1"), new Uint8Array(30)),
      );
    expect({
      markBehind: marks.map((mark) => endBefore(unknown + mark)),
      // Two bytes of any audio can look like a frame.
      frameBehind: frames.map((frame) => endBefore(unknown + frame)),
      inPlace: [...marks, ...frames].map((mark) => endBefore(mark)),
      unknown: endBefore(unknown + unknown),
      tooFewToTell: id3v2End(concat(flagged, Buffer.from(unknown))),
    }).toStrictEqual({
      markBehind: marks.map(() => 40),
      frameBehind: frames.map(() => 30),
      inPlace: [...marks, ...frames].map(() => 30),
      unknown: 30,
      tooFewToTell: 40,
    });
  });

  it("walks FLAC metadata blocks to the last one", () => {
    const flac = concat(
      new TextEncoder().encode("fLaC"),
      flacBlock(34, false, 0),
      flacBlock(100, true, 6),
    );
    expect(metadataFitsInHeader(flac, LIMIT)).toStrictEqual(true);
  });

  it("rejects a FLAC picture block that overruns the window", () => {
    // The real-world FLAC failure: one oversized METADATA_BLOCK_PICTURE.
    const flac = concat(
      new TextEncoder().encode("fLaC"),
      flacBlock(34, false, 0),
      flacBlock(LIMIT * 4, true, 6),
    );
    expect(metadataFitsInHeader(flac, LIMIT)).toStrictEqual(false);
  });

  it("accepts MP4 when moov precedes the media data", () => {
    // "faststart" layout: ftyp, moov, then mdat.
    const mp4 = concat(atom("ftyp", 16), atom("moov", 200), atom("mdat", 64));
    expect(metadataFitsInHeader(mp4, LIMIT)).toStrictEqual(true);
  });

  it("rejects MP4 when moov sits past the window behind the media data", () => {
    // Non-faststart: moov is at the end, so a header+footer splice moves it to
    // an offset TagLib will not find it at.
    const mp4 = concat(atom("ftyp", 16), atom("mdat", LIMIT * 4));
    expect(metadataFitsInHeader(mp4, LIMIT)).toStrictEqual(false);
  });

  it("rejects MP4 whose moov carries a QuickTime chapter track reference", () => {
    // QuickTime chapter text lives in an mdat at EOF with absolute sample
    // offsets, so a faststart file with only moov in the header window loses
    // its chapters when spliced.
    const trak = box(
      "trak",
      concat(
        box("tkhd", new Uint8Array(80)),
        box("tref", box("chap", new Uint8Array(4))),
      ),
    );
    const mp4 = concat(
      box("ftyp", new Uint8Array(16)),
      box("moov", concat(box("mvhd", new Uint8Array(100)), trak)),
      box("mdat", new Uint8Array(64)),
    );
    expect(metadataFitsInHeader(mp4, LIMIT)).toStrictEqual(false);
  });

  it("accepts MP4 whose track references are not chapters", () => {
    const trak = box("trak", box("tref", box("tmcd", new Uint8Array(4))));
    const mp4 = concat(
      box("ftyp", new Uint8Array(16)),
      box("moov", concat(box("mvhd", new Uint8Array(100)), trak)),
      box("mdat", new Uint8Array(64)),
    );
    expect(metadataFitsInHeader(mp4, LIMIT)).toStrictEqual(true);
  });

  it("accepts Ogg once the comment header packet completes", () => {
    // Packet 1 is the identification header, packet 2 the comment header; a
    // segment shorter than 255 terminates a packet. Both land in the window
    // here, which is the ordinary case a partial read exists for.
    const ogg = concat(oggPage([30]), oggPage([100]));
    expect(metadataFitsInHeader(ogg, LIMIT)).toStrictEqual(true);
  });

  it("rejects Ogg whose comment header runs past the window", () => {
    // 255 continues the packet into the next page, so this one never completes
    // inside the window.
    const ogg = concat(oggPage([30]), oggPage([255, 255]), oggPage([255, 255]));
    expect(metadataFitsInHeader(ogg, 200)).toStrictEqual(false);
  });

  it("accepts an MP3 carrying no ID3v2 tag at all", () => {
    // Metadata lives only in the trailer (ID3v1/APE), which the FOOTER window
    // covers — so there is nothing in the header window to truncate. These are
    // precisely the files the footer half was added for, and rejecting them
    // gave up the optimisation on exactly the wrong set.
    // A real tagless MP3 has a FRAME CHAIN, not a lone header: frameLength for
    // this header (128 kbps / 44100 Hz) is 417, so the second frame starts at
    // byte 417 (taglib-rfwe requires the next frame to be consistent).
    const mp3 = new Uint8Array(417 + 4);
    mp3[0] = 0xff;
    mp3[1] = 0xfb; // MPEG-1 Layer III
    mp3[2] = 0x90; // 128 kbps, 44100 Hz — TagLib rejects a free/invalid index
    mp3[417] = 0xff;
    mp3[418] = 0xfb;
    mp3[419] = 0x90;
    expect(metadataFitsInHeader(mp3, LIMIT)).toStrictEqual(true);
  });

  it("rejects a bare frame sync that is not an MPEG header", () => {
    // Sync bits PRESENT and bitrate/sample-rate valid, so only the version and
    // layer test can reject this. The previous fixture (0xFF 0x00 0x00) was
    // caught independently by three guards, so it exercised the sync-bit check
    // rather than the one it names.
    const notMp3 = new Uint8Array(64);
    notMp3[0] = 0xff;
    notMp3[1] = 0xf8; // sync bits set, version 3, layer index 0 = reserved
    notMp3[2] = 0x90; // valid bitrate and sample-rate indices
    expect(metadataFitsInHeader(notMp3, LIMIT)).toStrictEqual(false);
  });

  it("walks past an ID3v2 prefix into the container behind it", () => {
    // TagLib supports an ID3v2 tag PRECEDING FLAC's own chain
    // (flacfile.cpp:90). Judging by the ID3v2 extent alone authorised a splice
    // through a 2 MB picture block — a 37-byte prefix flipped the verdict.
    const prefix = id3v2Tag(27);
    const oversized = concat(
      new TextEncoder().encode("fLaC"),
      flacBlock(34, false, 0),
      flacBlock(LIMIT * 4, true, 6),
    );
    const modest = concat(
      new TextEncoder().encode("fLaC"),
      flacBlock(34, false, 0),
      flacBlock(100, true, 6),
    );
    expect(
      metadataFitsInHeader(concat(prefix, oversized), LIMIT),
    ).toStrictEqual(false);
    expect(metadataFitsInHeader(concat(prefix, modest), LIMIT)).toStrictEqual(
      true,
    );
  });

  it("declines FLAC-in-Ogg, whose comment need not be the second packet", () => {
    // Ogg::FLAC::File::scan() takes the comment from wherever block type 4
    // appears; only libFLAC's convention puts it second, and nothing enforces it.
    const flacInOgg = concat(
      oggPage([5], [0x7f, ...new TextEncoder().encode("FLAC")]),
      oggPage([30]),
    );
    expect(metadataFitsInHeader(flacInOgg, LIMIT)).toStrictEqual(false);
  });

  it("rejects a frame sync TagLib itself would reject", () => {
    // MPEG::Header also requires a usable bitrate and sample-rate index, and
    // MPEG::File::findID3v2 keeps scanning for a tag when byte 0 is not a valid
    // frame — so a lax test here concludes "no ID3v2" for a file that has one.
    const bogus = Uint8Array.from([0xff, 0xfb, 0xff, 0xff, 0, 0, 0, 0]);
    expect(metadataFitsInHeader(bogus, LIMIT)).toStrictEqual(false);
    // "Valid" means a chained pair of frames: the first header alone cannot
    // vouch for "no metadata" any more (taglib-rfwe).
    const valid = new Uint8Array(417 + 4);
    valid.set([0xff, 0xfb, 0x90, 0x00], 0);
    valid.set([0xff, 0xfb, 0x90, 0x00], 417);
    expect(metadataFitsInHeader(valid, LIMIT)).toStrictEqual(true);
  });

  it("rejects a lone MPEG frame whose next frame is inconsistent (taglib-rfwe)", () => {
    // MPEG::Header additionally requires the frame at offset + frameLength to
    // be consistent (checkLength, mpegheader.cpp:330-357); MPEG::File::findID3v2
    // keeps scanning for an ID3v2 tag when it is not. A probe that answers
    // "no metadata in the header window" here authorises a splice straight
    // through the tag it did not see — measured losing every value of a 1.2 MB
    // ID3v2 tag behind 4 valid-looking frame bytes.
    // Frame: FF FB 90 64 — MPEG-1 Layer III, bitrate index 9 (128 kbps),
    // sample-rate index 0 (44100 Hz) → frameLength 417; byte 417 lands inside
    // the ID3v2 tag, whose header fails the mask comparison.
    const frame = Uint8Array.from([0xff, 0xfb, 0x90, 0x64]);
    const id3 = new Uint8Array(LIMIT * 2);
    id3.set(new TextEncoder().encode("ID3\x04\x00\x00"), 0);
    const tagged = concat(frame, id3);
    expect(metadataFitsInHeader(tagged, LIMIT)).toStrictEqual(false);

    // The same frame followed by a CONSISTENT frame is a real tagless MP3 —
    // the next-frame check must not reject the population the footer window
    // exists for.
    const chain = new Uint8Array(417 + 4);
    chain.set(frame, 0);
    chain.set(Uint8Array.from([0xff, 0xfb, 0x90, 0x64]), 417);
    expect(metadataFitsInHeader(chain, LIMIT)).toStrictEqual(true);

    // A frame whose chain is cut off by the end of the buffer cannot vouch for
    // "no metadata" either (TagLib: nextData.size() < 4 → invalid).
    expect(metadataFitsInHeader(frame, LIMIT)).toStrictEqual(false);
  });

  it("refuses to vouch for an extent outside the buffer it was given", () => {
    // The probes read structural fields only, so they can report an extent they
    // never saw. Both call sites currently pass a full-length buffer, but a
    // short-read optimisation would otherwise reopen this whole defect class.
    expect(metadataFitsInHeader(id3v2(100_000), 1_000_000)).toStrictEqual(
      false,
    );
  });

  it("does not vouch for a container it lacks the bytes to look at", () => {
    // A WINDOW-length buffer whose ID3v2 tag ends a few bytes short of the
    // limit: the container behind it cannot be inspected, so the tag's own
    // extent must not stand in for it. A tag ending exactly AT the limit is the
    // same case. (A buffer shorter than the limit is a whole small file, where
    // the tag really is the end — covered by the tests above.)
    // The buffer is EXACTLY the window, so the bytes after the tag are the ones
    // partial loading would splice away. At these gaps the container magic
    // cannot be read, which previously answered "nothing there" and let the
    // tag's own extent stand in for a FLAC chain nobody looked at.
    for (const gap of [0, 1, 2, 3]) {
      const window = new Uint8Array(LIMIT);
      window.set(id3v2Tag(LIMIT - gap - 10), 0);
      expect(
        metadataFitsInHeader(window, LIMIT),
        `a tag ending ${gap} bytes before the limit vouched for what follows`,
      ).toStrictEqual(false);
    }
  });

  it("rejects a format whose metadata extent it cannot determine", () => {
    // Unknown container: partial loading is unsafe because nothing here proves
    // the metadata is intact, so the safe answer is a full read.
    expect(metadataFitsInHeader(new Uint8Array(64), LIMIT)).toStrictEqual(
      false,
    );
  });

  it("rejects malformed input rather than looping or overrunning", () => {
    // A zero/short atom size must not spin forever, and a truncated ID3v2
    // header must not be read past its end.
    expect(
      metadataFitsInHeader(atom("ftyp", 0).slice(0, 8), LIMIT),
    ).toStrictEqual(false);
    expect(metadataFitsInHeader(id3v2(100).slice(0, 6), LIMIT)).toStrictEqual(
      false,
    );
    const zeroSized = new Uint8Array(16);
    zeroSized.set(new TextEncoder().encode("ftyp"), 4);
    expect(metadataFitsInHeader(zeroSized, LIMIT)).toStrictEqual(false);
  });
});

describe("partialGeometryAvailable MP4 top-level walk", () => {
  const TOTAL = 4096;
  const HEAD = 512;
  const TAIL = 128;

  it("rejects a second mdat header that lies inside the opaque gap", () => {
    // ftyp | moov | mdat#1 | mdat#2: mdat#1's header is visible and its
    // declared size advances the walk to mdat#2, whose header sits wholly in
    // the gap. TagLib would drop the unreadable trailing atom and measure only
    // the first media region, so the window is not provably adequate.
    const ftyp = atom("ftyp", 16);
    const moov = atom("moov", 200);
    const mdat1 = atom("mdat", 800);
    const rest = TOTAL - (ftyp.length + moov.length + mdat1.length);
    const mdat2 = atom("mdat", rest - 8);
    const bytes = concat(ftyp, moov, mdat1, mdat2);
    expect(bytes.length).toStrictEqual(TOTAL);
    const head = bytes.subarray(0, HEAD);
    const tail = bytes.subarray(TOTAL - TAIL);
    expect(partialGeometryAvailable(head, tail, TAIL, TOTAL)).toStrictEqual(
      false,
    );
  });

  it("accepts a faststart ftyp | moov | mdat walk whose headers are all visible", () => {
    const ftyp = atom("ftyp", 16);
    const moov = atom("moov", 200);
    const mdat = atom("mdat", TOTAL - (ftyp.length + moov.length) - 8);
    const bytes = concat(ftyp, moov, mdat);
    expect(bytes.length).toStrictEqual(TOTAL);
    const head = bytes.subarray(0, HEAD);
    const tail = bytes.subarray(TOTAL - TAIL);
    expect(partialGeometryAvailable(head, tail, TAIL, TOTAL)).toStrictEqual(
      true,
    );
  });
});

describe("trailerFitsInFooter", () => {
  /** A file tail whose last bytes are an APE footer declaring `size`. */
  function apeTail(size: number, followedById3v1: boolean): Uint8Array {
    const tail = new Uint8Array(4096);
    const at = tail.length - 32 - (followedById3v1 ? 128 : 0);
    tail.set(new TextEncoder().encode("APETAGEX"), at);
    tail[at + 12] = size & 0xff;
    tail[at + 13] = (size >>> 8) & 0xff;
    tail[at + 14] = (size >>> 16) & 0xff;
    tail[at + 15] = (size >>> 24) & 0xff;
    if (followedById3v1) {
      tail.set(new TextEncoder().encode("TAG"), tail.length - 128);
    }
    return tail;
  }

  const FOOTER = 131072;

  it("accepts an APE tag that fits the footer window", () => {
    expect(trailerFitsInFooter(apeTail(41_000, false), FOOTER)).toStrictEqual(
      true,
    );
  });

  it("rejects an APE tag larger than the footer window", () => {
    // Measured: a 410 KB APE tag lost EVERY tag value, because the splice
    // makes TagLib compute the tag start inside the header window's audio.
    expect(trailerFitsInFooter(apeTail(410_000, false), FOOTER)).toStrictEqual(
      false,
    );
  });

  it("counts the ID3v1 block sitting after an APE tag", () => {
    // When ID3v1 follows, the APE body ends 128 bytes earlier and needs that
    // much more of the window. Omitting it left a 96-byte band in which a tag
    // was spliced and then parsed out of audio.
    const size = FOOTER - 100; // fits under +32, does NOT fit under +128
    expect(trailerFitsInFooter(apeTail(size, false), FOOTER)).toStrictEqual(
      true,
    );
    expect(trailerFitsInFooter(apeTail(size, true), FOOTER)).toStrictEqual(
      false,
    );
  });

  it("accepts a tail with no APE trailer at all", () => {
    expect(trailerFitsInFooter(new Uint8Array(4096), FOOTER)).toStrictEqual(
      true,
    );
  });

  it("accepts an APE tag in view only when its items fill the claimed size", () => {
    // A wrong size hides where the tag starts, which the windows may have cut
    // off; a full load lets the native parser look for it (taglib-mfmy.32).
    const inView = (sizeOff: number, count: number) => {
      const item = [
        4, 0, 0, 0, 0, 0, 0, 0, 77, 79, 79, 68, 0, 67, 97, 108, 109,
      ];
      const tail = new Uint8Array(4096);
      const at = tail.length - 32;
      tail.set(item, at - item.length);
      tail.set(new TextEncoder().encode("APETAGEX"), at);
      new DataView(tail.buffer).setUint32(
        at + 12,
        item.length + 32 + sizeOff,
        true,
      );
      tail[at + 16] = count;
      return trailerFitsInFooter(tail, 4096);
    };
    expect([
      inView(0, 1),
      inView(32, 1),
      inView(1000, 1),
      inView(-17, 1),
      inView(-49, 1),
      inView(0, 2),
    ]).toStrictEqual([true, false, false, false, false, false]);
  });

  it("refuses to vouch for a tail shorter than the footer it is asked about", () => {
    expect(trailerFitsInFooter(new Uint8Array(8), FOOTER)).toStrictEqual(false);
  });

  it("requires room to probe an APE footer before an ID3v1 block", () => {
    // A 128..159-byte footer ends with ID3v1 but cannot see the 32 bytes in
    // front of it, where TagLib's findAPE looks for an APEv2 footer.
    const short = new Uint8Array(128);
    short.set(new TextEncoder().encode("TAG"), 0);
    expect(trailerFitsInFooter(short, 128)).toStrictEqual(false);

    const withProbe = new Uint8Array(160);
    withProbe.set(new TextEncoder().encode("TAG"), 32);
    expect(trailerFitsInFooter(withProbe, 160)).toStrictEqual(true);

    const apeBefore = new Uint8Array(160);
    apeBefore.set(new TextEncoder().encode("TAG"), 32);
    apeBefore.set(new TextEncoder().encode("APETAGEX"), 0);
    apeBefore[12] = 32;
    expect(trailerFitsInFooter(apeBefore, 160)).toStrictEqual(false);
  });

  it("refuses a footer window smaller than an ID3v1 block", () => {
    // ID3v1 is exactly 128 bytes; a smaller footer cannot prove it absent
    // because the block's signature sits before the window.
    expect(trailerFitsInFooter(new Uint8Array(128), 127)).toStrictEqual(false);
    const noTrailer = new Uint8Array(128);
    noTrailer.fill(1);
    expect(trailerFitsInFooter(noTrailer, 128)).toStrictEqual(true);
  });
});
