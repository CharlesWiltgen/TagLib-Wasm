/**
 * APEv2 per-item property delta (round-5 review):
 *
 * A property write must touch only the physical APEv2 items its key names.
 * TagLib's properties()/setProperties() merges the TRACK and TRACKNUMBER
 * spellings and rebuilds every item, dropping item flags and collapsing the
 * two physical items on an unrelated write.
 */

import { describe, expect, it } from "vite-plus/test";
import { readFile } from "node:fs/promises";
import { TagLib } from "../src/taglib.ts";

const BACKENDS = ["wasi", "emscripten"] as const;
const enc = new TextEncoder();

const FORMATS = [
  { name: "APE", path: "lib/taglib/tests/data/mac-399.ape" },
  { name: "WavPack", path: "lib/taglib/tests/data/click.wv" },
] as const;

function cat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

function u32(value: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value, true);
  return out;
}

/** An APEv2 text item with optional read-only flag (flags bit 0). */
function apeItem(key: string, value: string, readOnly = false): Uint8Array {
  const bytes = enc.encode(value);
  return cat(
    u32(bytes.length),
    u32(readOnly ? 1 : 0),
    enc.encode(key),
    new Uint8Array([0]),
    bytes,
  );
}

function apev2Tag(items: Uint8Array[]): Uint8Array {
  const body = cat(...items);
  const footer = new Uint8Array(32);
  footer.set(enc.encode("APETAGEX"), 0);
  const view = new DataView(footer.buffer);
  view.setUint32(8, 2000, true);
  view.setUint32(12, body.length + 32, true);
  view.setUint32(16, items.length, true);
  return cat(body, footer);
}

interface PhysicalApeItem {
  key: string;
  value: string;
  flags: number;
}

function parseApeItems(bytes: Uint8Array): PhysicalApeItem[] {
  let footer = -1;
  for (let i = bytes.length - 32; i >= 0; i--) {
    if (
      bytes[i] === 0x41 &&
      bytes[i + 1] === 0x50 &&
      bytes[i + 2] === 0x45 &&
      bytes[i + 3] === 0x54 &&
      bytes[i + 4] === 0x41 &&
      bytes[i + 5] === 0x47 &&
      bytes[i + 6] === 0x45 &&
      bytes[i + 7] === 0x58
    ) {
      footer = i;
      break;
    }
  }
  if (footer < 0) throw new Error("saved file has no APEv2 footer");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tagSize = view.getUint32(footer + 12, true);
  const count = view.getUint32(footer + 16, true);
  let p = footer + 32 - tagSize;
  const items: PhysicalApeItem[] = [];
  for (let i = 0; i < count && p < footer; i++) {
    const valueLength = view.getUint32(p, true);
    const flags = view.getUint32(p + 4, true);
    let nul = p + 8;
    while (bytes[nul] !== 0) nul++;
    const key = new TextDecoder("latin1").decode(bytes.subarray(p + 8, nul));
    const raw = bytes.subarray(nul + 1, nul + 1 + valueLength);
    const value = new TextDecoder("utf-8").decode(raw).split("\0").join("\0");
    items.push({ key, value, flags: flags & 3 });
    p += 8 + (nul - p - 8) + 1 + valueLength;
  }
  return items;
}

function itemOf(bytes: Uint8Array, key: string): PhysicalApeItem | undefined {
  return parseApeItems(bytes).find((item) => item.key === key);
}

async function seed(formatPath: string): Promise<Uint8Array> {
  const base = new Uint8Array(await readFile(formatPath));
  return cat(
    base,
    apev2Tag([
      apeItem("TRACK", "5", true),
      apeItem("TRACKNUMBER", "6"),
      apeItem("COMPOSER", "Old", true),
    ]),
  );
}

describe("APEv2 physical text delta", () => {
  for (const backend of BACKENDS) {
    for (const format of FORMATS) {
      it(`[${backend}] ${format.name}: unrelated COMPOSER write keeps TRACK + TRACKNUMBER and item flags`, async () => {
        const src = await seed(format.path);
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const file = await tl.open(src);
        let saved: Uint8Array;
        try {
          file.setProperties({ COMPOSER: ["Carol"] });
          expect(file.save()).toStrictEqual(true);
          saved = file.getFileBuffer();
        } finally {
          file.dispose();
        }
        expect(
          itemOf(saved, "TRACK"),
          `${backend}/${format.name}: physical TRACK preserved with flag`,
        ).toStrictEqual({ key: "TRACK", value: "5", flags: 1 });
        expect(
          itemOf(saved, "TRACKNUMBER"),
          `${backend}/${format.name}: physical TRACKNUMBER preserved`,
        ).toStrictEqual({ key: "TRACKNUMBER", value: "6", flags: 0 });
        expect(
          itemOf(saved, "COMPOSER"),
          `${backend}/${format.name}: COMPOSER updated`,
        ).toStrictEqual({ key: "COMPOSER", value: "Carol", flags: 1 });
      });

      it(`[${backend}] ${format.name}: clearing COMPOSER removes only COMPOSER`, async () => {
        const src = await seed(format.path);
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const file = await tl.open(src);
        let saved: Uint8Array;
        try {
          file.setProperties({ COMPOSER: [] });
          expect(file.save()).toStrictEqual(true);
          saved = file.getFileBuffer();
        } finally {
          file.dispose();
        }
        expect(
          itemOf(saved, "COMPOSER"),
          `${backend}/${format.name}: COMPOSER removed`,
        ).toBeUndefined();
        expect(
          itemOf(saved, "TRACK"),
          `${backend}/${format.name}: TRACK kept`,
        ).toStrictEqual({ key: "TRACK", value: "5", flags: 1 });
        expect(
          itemOf(saved, "TRACKNUMBER"),
          `${backend}/${format.name}: TRACKNUMBER kept`,
        ).toStrictEqual({ key: "TRACKNUMBER", value: "6", flags: 0 });
      });

      it(`[${backend}] ${format.name}: clearing TRACKNUMBER clears both alias spellings only`, async () => {
        const src = await seed(format.path);
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const file = await tl.open(src);
        let saved: Uint8Array;
        try {
          file.setProperty("TRACKNUMBER", "");
          expect(file.save()).toStrictEqual(true);
          saved = file.getFileBuffer();
        } finally {
          file.dispose();
        }
        expect(
          itemOf(saved, "TRACK"),
          `${backend}/${format.name}: physical TRACK cleared by property clear`,
        ).toBeUndefined();
        expect(
          itemOf(saved, "TRACKNUMBER"),
          `${backend}/${format.name}: physical TRACKNUMBER cleared`,
        ).toBeUndefined();
        expect(
          itemOf(saved, "COMPOSER"),
          `${backend}/${format.name}: unrelated COMPOSER item kept with flag`,
        ).toStrictEqual({ key: "COMPOSER", value: "Old", flags: 1 });
      });
    }
  }
});
