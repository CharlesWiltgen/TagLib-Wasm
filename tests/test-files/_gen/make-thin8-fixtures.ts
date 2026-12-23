#!/usr/bin/env tsx
// Regenerates the thin-8 file-class-selection regression fixtures:
//   * mod/mod-id3-title.mod       - TagLib's real test.mod with a 20-byte title
//                                    that starts with "ID3" (the speculative
//                                    ID3 header must not beat the MOD signature
//                                    at offset 1080)
//   * ogg/vorbis-opushead-comment.ogg - kiss-snippet.ogg with "OpusHead" in an
//                                    early Vorbis comment (within the first 200
//                                    bytes; must stay Ogg Vorbis, not Opus)
//   * oga/legacy-ogg-flac.oga     - kiss-snippet-flac.oga rewritten from the
//                                    FLAC 1.1.2+ Ogg mapping to the FLAC
//                                    1.1.0/1.1.1 mapping (packet 0 "fLaC",
//                                    packet 1 STREAMINFO, then the comment page)
//
// Run: pnpm exec tsx tests/test-files/_gen/make-thin8-fixtures.ts
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { Buffer } from "node:buffer";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const testFiles = join(root, "tests/test-files");

function oggCrc(bytes: Uint8Array): number {
  let crc = 0;
  for (const byte of bytes) {
    crc ^= byte << 24;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc & 0x80000000 ? (crc << 1) ^ 0x04c11db7 : crc << 1) >>> 0;
    }
  }
  return crc >>> 0;
}

function oggPage(
  payloads: readonly Buffer[],
  template: Buffer,
  pageSequence = 0,
): Buffer {
  const header = Buffer.from(template.subarray(0, 22));
  header[5] = 0x02; // beginning of stream
  header.writeUInt32BE(pageSequence, 18);
  const lacing: number[] = [];
  for (const payload of payloads) {
    let remaining = payload.length;
    while (remaining >= 255) {
      lacing.push(255);
      remaining -= 255;
    }
    lacing.push(remaining);
  }
  const page = Buffer.concat([
    header,
    Buffer.from([0, 0, 0, 0]), // checksum placeholder
    Buffer.from([lacing.length, ...lacing]),
    ...payloads,
  ]);
  page.writeUInt32LE(oggCrc(page), 22);
  return page;
}

function makeModFixture(): void {
  const source = readFileSync(join(root, "lib/taglib/tests/data/test.mod"));
  const out = Buffer.from(source);
  out.fill(0, 0, 20);
  out.write("ID3", 0, "ascii");
  const target = join(testFiles, "mod/mod-id3-title.mod");
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, out);
  console.log(`wrote ${target} (${out.length} bytes)`);
}

function makeVorbisFixture(): void {
  const source = readFileSync(join(testFiles, "ogg/kiss-snippet.ogg"));
  const needle = Buffer.from("GENRE=R&B", "ascii");
  const at = source.indexOf(needle);
  if (at < 0 || at + needle.length > 200) {
    throw new Error(
      `early Vorbis comment not found in first 200 bytes (at ${at})`,
    );
  }
  const out = Buffer.from(source);
  out.write("OpusHead=", at, "ascii"); // same 9-byte length as GENRE=R&B
  const target = join(testFiles, "ogg/vorbis-opushead-comment.ogg");
  writeFileSync(target, out);
  console.log(`wrote ${target} (OpusHead at offset ${at})`);
}

function makeLegacyOggFlacFixture(): void {
  const source = readFileSync(join(testFiles, "oga/kiss-snippet-flac.oga"));
  const segmentCount = source[26] ?? 0;
  if (segmentCount !== 1) throw new Error("unexpected first Ogg page layout");
  const page0Size = 27 + segmentCount + (source[27] ?? 0);
  const firstPayload = source.subarray(28, page0Size);
  if (
    firstPayload[0] !== 0x7f ||
    firstPayload.subarray(1, 5).toString("latin1") !== "FLAC"
  ) {
    throw new Error("first payload is not the FLAC 1.1.2+ Ogg mapping");
  }
  // Verify the CRC helper against the real page (with checksum field zeroed).
  const originalPage = Buffer.from(source.subarray(0, page0Size));
  const storedCrc = originalPage.readUInt32LE(22);
  originalPage.writeUInt32BE(0, 22);
  if (oggCrc(originalPage) !== storedCrc) {
    throw new Error("Ogg CRC check failed against the real fixture page");
  }
  const streamInfoBlock = firstPayload.subarray(13); // metadata header + STREAMINFO
  const legacyPage0 = oggPage(
    [Buffer.from("fLaC", "latin1"), streamInfoBlock],
    source,
    0,
  );
  const out = Buffer.concat([legacyPage0, source.subarray(page0Size)]);
  const target = join(testFiles, "oga/legacy-ogg-flac.oga");
  writeFileSync(target, out);
  console.log(`wrote ${target} (${out.length} bytes)`);
}

makeModFixture();
makeVorbisFixture();
makeLegacyOggFlacFixture();
