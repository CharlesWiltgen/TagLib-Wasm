/**
 * @fileoverview ASF unknown-attribute support (taglib-984r).
 *
 * ASF::Tag::setProperties returns untranslated keys as ignoredProps (never
 * written) and properties() reports untranslated attributes as unsupported
 * data (never surfaced) — so ReplayGain/ITUNESADVISORY/R128 on WMA were
 * silently dropped, and the WASI same-handle read echoed the write back
 * (optimistic cache). The shim now writes ignored keys as real ASF
 * attributes and reports unsupported ones on read.
 */

import { describe, expect, it } from "vite-plus/test";
import { readFile } from "node:fs/promises";
import { TagLib } from "../src/taglib.ts";
import { FIXTURE_PATH } from "./shared-fixtures.ts";

const BACKENDS = ["wasi", "emscripten"] as const;
const OTHER: Record<string, "wasi" | "emscripten"> = {
  wasi: "emscripten",
  emscripten: "wasi",
};

async function roundTrip(
  writeBackend: "wasi" | "emscripten",
  props: Record<string, string[]>,
): Promise<{
  readBack: Record<string, string[]>;
  sameHandle: Record<string, string[]>;
}> {
  const src = new Uint8Array(await readFile(FIXTURE_PATH.wma));
  const tl = await TagLib.initialize({ forceWasmType: writeBackend });
  const file = await tl.open(new Uint8Array(src));
  file.setProperties({ ...props });
  file.save();
  const buf = file.getFileBuffer();
  const sameHandle = file.properties() as Record<string, string[]>;
  file.dispose();

  const tlR = await TagLib.initialize({ forceWasmType: OTHER[writeBackend] });
  const reopened = await tlR.open(buf);
  const readBack = reopened.properties() as Record<string, string[]>;
  reopened.dispose();
  return { readBack, sameHandle };
}

describe("ASF unknown attributes (taglib-984r)", () => {
  for (const backend of BACKENDS) {
    it.fails(`[${backend}] unknown attributes round-trip to disk and read truthfully [taglib-mfmy.6 2e]`, async () => {
      const props = {
        replayGainTrackGain: ["-3.00 dB"],
        "X-CUSTOM-TAG": ["1"],
        "X-CUSTOM-ATTRIBUTE": ["custom-value"],
      };
      const { readBack, sameHandle } = await roundTrip(backend, props);

      // Disk truth (read by the OTHER backend): nothing dropped.
      expect(readBack.replayGainTrackGain).toStrictEqual(["-3.00 dB"]);
      expect(readBack["X-CUSTOM-TAG"]).toStrictEqual(["1"]);
      expect(readBack["X-CUSTOM-ATTRIBUTE"]).toStrictEqual(["custom-value"]);

      // Same-handle read (WASI cache echo) must agree with disk.
      expect(sameHandle.replayGainTrackGain).toStrictEqual(["-3.00 dB"]);
      expect(sameHandle["X-CUSTOM-TAG"]).toStrictEqual(["1"]);
    });

    it.fails(`[${backend}] multi-value unknown attribute keeps order across a save [taglib-mfmy.6 2e]`, async () => {
      const { readBack } = await roundTrip(backend, {
        "X-CUSTOM-TAG": ["a", "b", "c"],
      });
      expect(readBack["X-CUSTOM-TAG"]).toStrictEqual(["a", "b", "c"]);
    });

    it(`[${backend}] unknown attribute removal via empty list`, async () => {
      const src = new Uint8Array(await readFile(FIXTURE_PATH.wma));
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(new Uint8Array(src));
      file.setProperties({ "X-CUSTOM-TAG": ["1"] });
      file.save();
      const withAttr = file.getFileBuffer();
      file.dispose();

      const tl2 = await TagLib.initialize({ forceWasmType: OTHER[backend] });
      const file2 = await tl2.open(withAttr);
      file2.setProperties({ "X-CUSTOM-TAG": [] });
      file2.save();
      const cleared = file2.getFileBuffer();
      file2.dispose();

      const tl3 = await TagLib.initialize({ forceWasmType: OTHER[backend] });
      const file3 = await tl3.open(cleared);
      const props = file3.properties() as Record<string, string[]>;
      file3.dispose();
      expect(props["X-CUSTOM-TAG"]).toStrictEqual(undefined);
    });

    it.fails(`[${backend}] unknown attributes survive a no-op save [taglib-mfmy.6 2e]`, async () => {
      const src = new Uint8Array(await readFile(FIXTURE_PATH.wma));
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(new Uint8Array(src));
      file.setProperties({ "X-CUSTOM-TAG": ["1"] });
      file.save();
      const once = file.getFileBuffer();
      file.dispose();

      const tl2 = await TagLib.initialize({ forceWasmType: OTHER[backend] });
      const file2 = await tl2.open(once);
      file2.save(); // no-op
      const twice = file2.getFileBuffer();
      file2.dispose();

      const tl3 = await TagLib.initialize({ forceWasmType: OTHER[backend] });
      const file3 = await tl3.open(twice);
      const props = file3.properties() as Record<string, string[]>;
      file3.dispose();
      expect(props["X-CUSTOM-TAG"]).toStrictEqual(["1"]);
    });

    it(`[${backend}] lowercase-named attributes survive saves (name case normalizes)`, async () => {
      // Attribute names are preserved verbatim on READ (e.g. the Vorbis-case
      // "replaygain_track_gain" found in the wild); a WRITE normalizes the
      // name to TagLib's PropertyMap case (PropertyMap::insert uppercases).
      // The contract is no data loss: the old WASI decoder dropped lowercase
      // wire keys, so a no-op save DELETED the attribute (taglib-984r
      // review). The value must survive any number of saves, identically on
      // both backends.
      const src = new Uint8Array(await readFile(FIXTURE_PATH.wma));
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(new Uint8Array(src));
      file.setProperties({ replaygain_track_gain: ["-3.00 dB"] });
      file.save();
      const once = file.getFileBuffer();
      file.dispose();

      const tl2 = await TagLib.initialize({ forceWasmType: OTHER[backend] });
      const file2 = await tl2.open(once);
      // The value is there; the name has normalized to the canonical case.
      const props2 = file2.properties() as Record<string, string[]>;
      const surviving =
        props2["replayGainTrackGain"] ?? props2["replaygain_track_gain"];
      expect(surviving).toStrictEqual(["-3.00 dB"]);
      file2.save(); // no-op: must not strip the attribute
      const twice = file2.getFileBuffer();
      file2.dispose();

      const tl3 = await TagLib.initialize({ forceWasmType: OTHER[backend] });
      const file3 = await tl3.open(twice);
      const props = file3.properties() as Record<string, string[]>;
      file3.dispose();
      const survived =
        props["replayGainTrackGain"] ?? props["replaygain_track_gain"];
      expect(survived).toStrictEqual(["-3.00 dB"]);
    });

    it.fails(`[${backend}] read surfaces mixed-case attribute names verbatim [taglib-mfmy.6 2e]`, async () => {
      // The fixture carries a capital-"A" "Author" attribute; the read merge
      // reports it exactly as stored, not normalized.
      const src = new Uint8Array(await readFile(FIXTURE_PATH.wma));
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(new Uint8Array(src));
      const props = file.properties() as Record<string, string[]>;
      expect(props.AUTHOR).toStrictEqual(["Prince and The Revolution"]);
      file.dispose();
    });

    it(`[${backend}] writing a key with a differently-cased on-disk attribute replaces it, not duplicates`, async () => {
      // wma-lowercase-attr.wma is a REAL wild file produced by ffmpeg: it
      // carries the Vorbis-case attribute "replaygain_track_gain". The
      // PropertyMap normalizes incoming names to upper case, so the write
      // must replace the differently-cased original, not leave a stale
      // duplicate (taglib-984r review).
      //
      // The write must collapse the differently-cased on-disk name into ONE
      // attribute — the spelling itself is TagLib's: 2.3.2 matches attribute
      // names case-insensitively and rewrites the canonical name from its
      // translation table (replaygain_track_gain), where 2.3.1 wrote the
      // property-key spelling. Assert on the raw occurrence list, not a
      // deduped set: a deduped set also passes when both spellings are
      // present, which is exactly the stale-duplicate regression this test
      // exists for (measured: a correct write leaves exactly one occurrence).
      const src = new Uint8Array(
        await readFile("tests/test-files/wma/wma-lowercase-attr.wma"),
      );
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(src);
      // Deliberately the property-key (upper) spelling: it is the casing that
      // would land beside the existing lower-case attribute if the collapse
      // regressed.
      file.setProperties({ REPLAYGAIN_TRACK_GAIN: ["-9.99 dB"] });
      file.save();
      const buf = file.getFileBuffer();
      file.dispose();

      const text = new TextDecoder("utf-16le").decode(buf);
      const names = [...text.matchAll(/[A-Za-z_]*replaygain[A-Za-z_]*/gi)].map(
        (m) => m[0],
      );
      expect(names).toStrictEqual(["replaygain_track_gain"]);

      const tlR = await TagLib.initialize({ forceWasmType: OTHER[backend] });
      const reopened = await tlR.open(buf);
      const props = reopened.properties() as Record<string, string[]>;
      expect(props.replayGainTrackGain).toStrictEqual(["-9.99 dB"]);
      reopened.dispose();
    });
  }
});
