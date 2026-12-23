/**
 * MPEG audio frame headers and lengths (taglib-saq6 split).
 */

// MPEG frame-length tables, mirroring mpegheader.cpp:250-266. Indexed
// [version: 0=MPEG-1, 1=MPEG-2/2.5][layer: 0=I, 1=II, 2=III][bitrate index].
const MPEG_BITRATES: readonly number[][][] = [
  [
    [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448, 0], // Layer I
    [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384, 0], // Layer II
    [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0], // Layer III
  ],
  [
    [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256, 0], // Layer I
    [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0], // Layer II
    [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0], // Layer III
  ],
];

/** kbps tables are shared by MPEG-2 and MPEG-2.5; sample rates are not. */
const MPEG_SAMPLE_RATES: readonly number[][] = [
  [44100, 48000, 32000], // MPEG-1
  [22050, 24000, 16000], // MPEG-2
  [11025, 12000, 8000], // MPEG-2.5
];

type MpegFrameHeader = {
  mpeg1: boolean;
  layerIndex: number;
  bitrateIndex: number;
  sampleRateIndex: number;
  sampleRateTable: number;
};

/** Parse and validate the four header bytes; undefined when implausible. */
function parseMpegFrameHeader(
  bytes: Uint8Array,
  at: number,
): MpegFrameHeader | undefined {
  if (bytes.length < at + 4) return undefined;
  if (bytes[at] !== 0xff || (bytes[at + 1] & 0xe0) !== 0xe0) return undefined;
  const version = (bytes[at + 1] >> 3) & 0x03;
  const layer = (bytes[at + 1] >> 1) & 0x03;
  if (version === 0x01 || layer === 0x00) return undefined;
  const bitrateIndex = (bytes[at + 2] >> 4) & 0x0f;
  const sampleRateIndex = (bytes[at + 2] >> 2) & 0x03;
  if (
    bitrateIndex === 0x00 ||
    bitrateIndex === 0x0f ||
    sampleRateIndex === 0x03
  ) {
    return undefined;
  }
  let sampleRateTable = 2;
  if (version === 0b11) sampleRateTable = 0;
  else if (version === 0b10) sampleRateTable = 1;
  return {
    mpeg1: version === 0b11,
    layerIndex: layer ^ 0b11, // 11=Layer I → 0, 10=II → 1, 01=III → 2
    bitrateIndex,
    sampleRateIndex,
    sampleRateTable,
  };
}

/**
 * Length in bytes of the MPEG (Layer I/II/III) frame whose header sits at `at`,
 * or 0 when `at` is not a plausible frame header.
 *
 * Plausibility is the header alone: eleven sync bits, a non-reserved version
 * and layer, a bitrate index that is neither free (0) nor invalid (15), and a
 * sample-rate index that is not reserved (3). Nothing here looks at what
 * FOLLOWS the frame — a frame header at the very end of a file is as plausible
 * as any other, which is what lets a walk reach the last frame. Callers that
 * need confidence the bytes really are MPEG audio want isMpegFrameSync, which
 * adds the next-header consistency check.
 *
 * The arithmetic mirrors mpegheader.cpp:236-264: bitrate/sample-rate tables
 * plus the padding bit, and C++ integer division truncates.
 */
export function mpegFrameLength(bytes: Uint8Array, at: number): number {
  const header = parseMpegFrameHeader(bytes, at);
  if (!header) return 0;
  const { mpeg1, layerIndex, bitrateIndex, sampleRateIndex, sampleRateTable } =
    header;
  const bitrate = MPEG_BITRATES[mpeg1 ? 0 : 1][layerIndex][bitrateIndex];
  const sampleRate = MPEG_SAMPLE_RATES[sampleRateTable][sampleRateIndex];
  let samplesPerFrame: number;
  if (layerIndex === 2) samplesPerFrame = mpeg1 ? 1152 : 576;
  else if (layerIndex === 1) samplesPerFrame = 1152;
  else samplesPerFrame = 384;
  // C++ integer division truncates (mpegheader.cpp:236-264); JS `/` is float,
  // and a fractional frame length would describe a frame no header can start at.
  let frameLength = Math.floor((samplesPerFrame * bitrate * 125) / sampleRate);
  if ((bytes[at + 2] & 0x02) !== 0) frameLength += layerIndex === 0 ? 4 : 1;
  return frameLength === 0 ? 0 : frameLength;
}

/**
 * True for a syntactically valid MPEG audio frame header whose frame CHAINS
 * into a consistent next frame: mpegFrameLength finds one, and — mirroring
 * MPEG::Header's checkLength (mpegheader.cpp:330-357) — a header at offset +
 * frameLength matches on sync/version/layer/sample-rate (mask 0xfffe0c00). A
 * frame that cannot be verified this way (no next header, or an inconsistent
 * one) answers false: MPEG::File::findID3v2 keeps scanning for a tag in exactly
 * that case (mpegfile.cpp:530), and a wrong-`true` here exposes a window over a
 * tag the probe did not see (taglib-rfwe).
 *
 * This is the loader's partial-load gate. The next-header requirement above is
 * why it cannot serve a walk that must reach a file's last frame — see
 * mpegFrameLength for that.
 */
export function isMpegFrameSync(bytes: Uint8Array, at = 0): boolean {
  const frameLength = mpegFrameLength(bytes, at);
  if (frameLength === 0) return false;

  const next = at + frameLength;
  if (bytes.length < next + 4) return false;
  const mask = 0xfffe0c00;
  const header =
    ((((bytes[at] << 24) |
      (bytes[at + 1] << 16) |
      (bytes[at + 2] << 8) |
      bytes[at + 3]) >>>
      0) &
      mask) >>>
    0;
  const nextHeader =
    ((((bytes[next] << 24) |
      (bytes[next + 1] << 16) |
      (bytes[next + 2] << 8) |
      bytes[next + 3]) >>>
      0) &
      mask) >>>
    0;
  return header === nextHeader;
}

function findAscii(
  bytes: Uint8Array,
  text: string,
  start: number,
  end: number,
): number {
  const length = text.length;
  outer: for (let i = start; i + length <= end; i++) {
    for (let j = 0; j < length; j++) {
      if (bytes[i + j] !== text.charCodeAt(j)) continue outer;
    }
    return i;
  }
  return -1;
}

function be32(bytes: Uint8Array, at: number): number {
  return (
    ((bytes[at] << 24) |
      (bytes[at + 1] << 16) |
      (bytes[at + 2] << 8) |
      bytes[at + 3]) >>>
    0
  );
}

/**
 * True when the first MPEG frame fully contained in `bytes` carries a valid
 * Xing/Info/VBRI header declaring both frame count and byte size, mirroring
 * MPEG::XingHeader::parse and isValid (xingheader.cpp), AND whose first frame
 * chains to a verified next frame header (MPEG::Header checkLength). Only such
 * a header establishes duration/bitrate without walking the whole stream, so
 * partial loading must fall back to a full read otherwise.
 */
export function mpegGeometryEstablished(
  bytes: Uint8Array,
  start: number,
): boolean {
  if (!isMpegFrameSync(bytes, start)) return false;
  const frameLength = mpegFrameLength(bytes, start);
  if (frameLength === 0 || start + frameLength > bytes.length) return false;
  const frameEnd = start + frameLength;

  let found = findAscii(bytes, "Xing", start, frameEnd);
  if (found < 0) found = findAscii(bytes, "Info", start, frameEnd);
  if (found >= 0) {
    const relative = found - start;
    if (relative + 16 > frameLength) return false;
    if ((bytes[found + 7] & 0x03) !== 0x03) return false;
    return be32(bytes, found + 8) > 0 && be32(bytes, found + 12) > 0;
  }

  found = findAscii(bytes, "VBRI", start, frameEnd);
  if (found < 0) return false;
  const relative = found - start;
  if (relative + 32 > frameLength) return false;
  return be32(bytes, found + 14) > 0 && be32(bytes, found + 10) > 0;
}
