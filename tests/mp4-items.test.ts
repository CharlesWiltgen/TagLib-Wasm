/**
 * Cross-backend parity for MP4 freeform items (taglib-1qn).
 *
 * Emscripten implements getMP4Item/setMP4Item/removeMP4Item via TagLib's
 * dedicated C++ MP4 Item API (full `----:mean:name` atom keys). WASI has only
 * the PropertyMap snapshot, where TagLib keys freeform atoms by their bare,
 * uppercased NAME — so the full iTunes atom key must be normalized for the
 * round-trip to survive a save. These tests pin that both backends agree.
 */

import { withCode } from "./_assert-helpers.ts";
import * as fc from "fast-check";
import { randomUUID } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { TagLib } from "../src/taglib.ts";
import { clearTags } from "../src/simple.ts";
import type { MP4FreeformItem } from "../src/types.ts";
import type { AudioFile } from "../src/taglib/audio-file-interface.ts";
import {
  fromRawFreeformItem,
  toRawFreeformItem,
} from "../src/utils/mp4-freeform.ts";
import { FIXTURE_PATH } from "./shared-fixtures.ts";
import { TEST_PICTURES } from "./test-utils.ts";

const BACKENDS = ["wasi", "emscripten"] as const;
// A standard uppercase freeform key (round-trips losslessly on both backends)
// plus the real-world Apple Sound Check atom that the dynamics reader falls back
// to via getMP4Item.
const CUSTOM = "----:com.apple.iTunes:CUSTOM_PARITY";
const ITUNNORM = "----:com.apple.iTunes:iTunNORM";
// A genuinely foreign mean (NOT com.apple.iTunes): TagLib's PropertyMap
// translation covers iTunes-mean freeform atoms but no others, so WASI's
// setProperties-based erase pass cannot delete this atom — the taglib-65nm
// defect half the saved-bytes assertions below exist to catch.
const FOREIGN = "----:org.example.test:FOREIGN_ATOM";

/** A unique temp path with the given suffix (Node has no makeTempFile). */
/**
 * Insert a UTF-8 freeform atom (`----` with mean/name/data children) at the end
 * of moov/udta/meta/ilst, growing each container. Seeds atoms the public item
 * API refuses to write, such as an empty mean or name.
 */
function withFreeformAtom(
  bytes: Uint8Array,
  mean: string,
  name: string,
  value: string,
): Uint8Array {
  const enc = new TextEncoder();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const find = (start: number, end: number, type: string): number => {
    for (let p = start; p + 8 <= end; p += view.getUint32(p)) {
      if (view.getUint32(p) < 8) break;
      if (new TextDecoder().decode(bytes.subarray(p + 4, p + 8)) === type) {
        return p;
      }
    }
    throw new Error(`Fixture has no ${type} atom: cannot seed ${mean}:${name}`);
  };
  const moov = find(0, bytes.length, "moov");
  const udta = find(moov + 8, moov + view.getUint32(moov), "udta");
  const meta = find(udta + 8, udta + view.getUint32(udta), "meta");
  // meta carries a 4-byte version/flags header before its children.
  const ilst = find(meta + 12, meta + view.getUint32(meta), "ilst");
  const box = (type: string, payload: readonly number[]): number[] => {
    const size = 8 + payload.length;
    return [
      (size >>> 24) & 0xff,
      (size >>> 16) & 0xff,
      (size >>> 8) & 0xff,
      size & 0xff,
      ...enc.encode(type),
      ...payload,
    ];
  };
  const item = new Uint8Array(
    box("----", [
      ...box("mean", [0, 0, 0, 0, ...enc.encode(mean)]),
      ...box("name", [0, 0, 0, 0, ...enc.encode(name)]),
      ...box("data", [0, 0, 0, 1, 0, 0, 0, 0, ...enc.encode(value)]),
    ]),
  );
  const at = ilst + view.getUint32(ilst);
  const out = new Uint8Array(bytes.length + item.length);
  out.set(bytes.subarray(0, at));
  out.set(item, at);
  out.set(bytes.subarray(at), at + item.length);
  const outView = new DataView(out.buffer);
  for (const p of [ilst, meta, udta, moov]) {
    outView.setUint32(p, view.getUint32(p) + item.length);
  }
  return out;
}

function tempFile(suffix: string): string {
  return join(tmpdir(), `taglib-${randomUUID()}${suffix}`);
}

/** True when `needle` appears verbatim in `haystack` (ASCII atom names). */
function bytesContain(haystack: Uint8Array, needle: string): boolean {
  const bytes = new TextEncoder().encode(needle);
  if (bytes.length === 0 || bytes.length > haystack.length) return false;
  outer: for (let i = 0; i <= haystack.length - bytes.length; i++) {
    for (let j = 0; j < bytes.length; j++) {
      if (haystack[i + j] !== bytes[j]) continue outer;
    }
    return true;
  }
  return false;
}

for (const backend of BACKENDS) {
  it(`[${backend}] MP4 freeform item round-trips through save (taglib-1qn)`, async () => {
    const tl = await TagLib.initialize({ forceWasmType: backend });
    const file = await tl.open(
      new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
    );
    file.setMP4Item(CUSTOM, "parity-value");
    file.save();
    const buf = file.getFileBuffer();
    file.dispose();

    const reopened = await tl.open(buf);
    const value = reopened.getMP4Item(CUSTOM);
    reopened.dispose();
    expect(
      value,
      `${backend}: freeform MP4 item lost on save round-trip`,
    ).toStrictEqual("parity-value");
  });

  it(`[${backend}] MP4 Sound Check (iTunNORM) item round-trips through save (taglib-1qn)`, async () => {
    const tl = await TagLib.initialize({ forceWasmType: backend });
    const file = await tl.open(
      new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
    );
    file.setMP4Item(ITUNNORM, " 00000200 00000200");
    file.save();
    const buf = file.getFileBuffer();
    file.dispose();

    const reopened = await tl.open(buf);
    const value = reopened.getMP4Item(ITUNNORM);
    reopened.dispose();
    expect(
      value,
      `${backend}: iTunNORM item lost on save round-trip`,
    ).toStrictEqual(" 00000200 00000200");
  });

  it(`[${backend}] removeMP4Item clears a freeform item through save (taglib-1qn)`, async () => {
    const tl = await TagLib.initialize({ forceWasmType: backend });
    const seeded = await tl.open(
      new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
    );
    seeded.setMP4Item(CUSTOM, "to-remove");
    seeded.save();
    const withItem = seeded.getFileBuffer();
    seeded.dispose();

    const file = await tl.open(withItem);
    file.removeMP4Item(CUSTOM);
    file.save();
    const buf = file.getFileBuffer();
    file.dispose();

    const reopened = await tl.open(buf);
    const value = reopened.getMP4Item(CUSTOM);
    reopened.dispose();
    expect(
      value,
      `${backend}: removeMP4Item did not persist through save`,
    ).toStrictEqual(undefined);
  });

  it(`[${backend}] removeMP4Item clears a FOREIGN-mean atom through save (taglib-65nm)`, async () => {
    const tl = await TagLib.initialize({ forceWasmType: backend });
    const seeded = await tl.open(
      new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
    );
    seeded.setMP4Item(FOREIGN, "to-remove");
    seeded.save();
    const withItem = seeded.getFileBuffer();
    seeded.dispose();

    // Seed check: the atom must actually be on disk before removal — a test
    // that only asserts post-removal absence cannot tell "removed" from
    // "never written" (AGENTS.md observed-failing rule).
    expect(
      bytesContain(withItem, "FOREIGN_ATOM"),
      `${backend}: seed did not write the foreign atom to disk`,
    ).toStrictEqual(true);

    const file = await tl.open(withItem);
    file.removeMP4Item(FOREIGN);
    // Layer 1 — same-handle JS view: the raw `----:` snapshot slot must clear
    // immediately (the WASI raw-key deletion fix; Emscripten applies at once).
    expect(
      file.getMP4Item(FOREIGN),
      `${backend}: removeMP4Item did not clear the live handle view`,
    ).toStrictEqual(undefined);
    file.save();
    const buf = file.getFileBuffer();
    file.dispose();

    // Layer 2 — the on-disk half: the atom bytes must be gone from the saved
    // file. This is the assertion the WASI C++ deletion channel exists for;
    // a view-only test cannot fail on the defect (AGENTS.md).
    expect(
      bytesContain(buf, "FOREIGN_ATOM"),
      `${backend}: foreign-mean atom survives on disk after removeMP4Item`,
    ).toStrictEqual(false);

    // Layer 3 — reopened view: disk-backed read-back agrees.
    const reopened = await tl.open(buf);
    const value = reopened.getMP4Item(FOREIGN);
    reopened.dispose();
    expect(
      value,
      `${backend}: foreign-mean atom still reported after reopen`,
    ).toStrictEqual(undefined);
  });
}

/**
 * isMP4() on the public surface. The WASI mock unit test
 * (wasi-adapter-unit.test.ts) covers magic-byte sniffing; this asserts both
 * backends agree on real fixtures, so a format-detection divergence on either
 * backend fails here.
 */
for (const backend of BACKENDS) {
  it(`[${backend}] isMP4() reflects the opened format`, async () => {
    const tl = await TagLib.initialize({ forceWasmType: backend });
    const mp4 = await tl.open(new Uint8Array(await readFile(FIXTURE_PATH.m4a)));
    expect(
      mp4.isMP4(),
      `${backend}: m4a fixture not detected as MP4`,
    ).toStrictEqual(true);
    mp4.dispose();

    const mp3 = await tl.open(new Uint8Array(await readFile(FIXTURE_PATH.mp3)));
    expect(
      mp3.isMP4(),
      `${backend}: mp3 fixture detected as MP4`,
    ).toStrictEqual(false);
    mp3.dispose();
  });
}

/**
 * Atom-NAME fidelity (taglib-bnhl).
 *
 * TagLib::PropertyMap uppercases every key, so a freeform atom written through
 * it comes out as `----:com.apple.iTunes:ITUNNORM` rather than Apple's
 * `iTunNORM`. ExifTool recognises Apple's casing and not the upper-cased
 * variant, so this is not cosmetic.
 *
 * These tests deliberately assert on the atom names in the FILE BYTES, not on a
 * taglib-wasm read-back: TagLib reads both spellings as `appleSoundCheck`, so a
 * round-trip inside the library looks clean and cannot see the bug at all.
 */

/** Count occurrences of each atom-name spelling in the raw file bytes. */
function countAtomNames(
  buf: Uint8Array,
  names: string[],
): Record<string, number> {
  const haystack = new TextDecoder("latin1").decode(buf);
  const counts: Record<string, number> = {};
  for (const name of names) {
    // Match the exact spelling only — indexOf is case-sensitive, which is the
    // whole point here.
    let n = 0;
    for (
      let i = haystack.indexOf(name);
      i !== -1;
      i = haystack.indexOf(name, i + 1)
    )
      n++;
    counts[name] = n;
  }
  return counts;
}

const SOUND_CHECK =
  " 00000599 00000308 00003460 00001D47 000061C7 000061DE 00007FEE 00007173 00007775 000056FC";

/** Atoms whose exact Apple casing must survive a write. */
const CANONICAL_ATOMS: Array<[name: string, value: string]> = [
  ["iTunNORM", SOUND_CHECK],
  // iTunSMPB carries encoder delay/padding for gapless playback, so an
  // ambiguous upper-cased duplicate is the worst case of this bug.
  [
    "iTunSMPB",
    " 00000000 00000840 000002CE 00000000000098F2 00000000 00000000",
  ],
];

for (const backend of BACKENDS) {
  it(`[${backend}] setProperties(appleSoundCheck) writes Apple's iTunNORM casing (taglib-bnhl)`, async () => {
    const tl = await TagLib.initialize({ forceWasmType: backend });
    const file = await tl.open(
      new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
    );
    file.setProperties({ appleSoundCheck: [SOUND_CHECK] });
    file.save();
    const buf = file.getFileBuffer();
    file.dispose();

    expect(
      countAtomNames(buf, ["iTunNORM", "ITUNNORM"]),
      `${backend}: wrong atom-name casing written to the file`,
    ).toStrictEqual({ iTunNORM: 1, ITUNNORM: 0 });

    // The value must still be readable, i.e. the correct casing is not bought
    // by breaking the round-trip.
    const reopened = await tl.open(buf);
    expect(reopened.getProperty("appleSoundCheck")?.[0]).toStrictEqual(
      SOUND_CHECK,
    );
    reopened.dispose();
  });

  it(`[${backend}] re-saving an existing iTunNORM does not add an upper-cased twin (taglib-bnhl)`, async () => {
    const tl = await TagLib.initialize({ forceWasmType: backend });
    const seeded = await tl.open(
      new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
    );
    seeded.setMP4Item(ITUNNORM, SOUND_CHECK);
    seeded.save();
    const withAtom = seeded.getFileBuffer();
    seeded.dispose();
    // Guard the premise: the seed itself must carry Apple's casing.
    expect(
      countAtomNames(withAtom, ["iTunNORM", "ITUNNORM"]),
      `${backend}: seed did not use Apple's casing`,
    ).toStrictEqual({ iTunNORM: 1, ITUNNORM: 0 });

    const file = await tl.open(withAtom);
    file.tag().setTitle("an unrelated edit");
    file.save();
    const buf = file.getFileBuffer();
    file.dispose();

    expect(
      countAtomNames(buf, ["iTunNORM", "ITUNNORM"]),
      `${backend}: an unrelated edit duplicated the atom under a new casing`,
    ).toStrictEqual({ iTunNORM: 1, ITUNNORM: 0 });
  });
}

for (const backend of BACKENDS) {
  for (const [atom, value] of CANONICAL_ATOMS) {
    const upper = atom.toUpperCase();

    it(`[${backend}] setMP4Item writes ${atom} with Apple's casing (taglib-bnhl)`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
      );
      file.setMP4Item(`----:com.apple.iTunes:${atom}`, value);
      file.save();
      const buf = file.getFileBuffer();
      file.dispose();

      expect(
        countAtomNames(buf, [atom, upper]),
        `${backend}: ${atom} written with wrong casing`,
      ).toStrictEqual({ [atom]: 1, [upper]: 0 });
    });

    it(`[${backend}] an unrelated edit does not duplicate ${atom} (taglib-bnhl)`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const seeded = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
      );
      seeded.setMP4Item(`----:com.apple.iTunes:${atom}`, value);
      seeded.save();
      const withAtom = seeded.getFileBuffer();
      seeded.dispose();
      expect(
        countAtomNames(withAtom, [atom, upper]),
        `${backend}: seed did not use Apple's casing for ${atom}`,
      ).toStrictEqual({ [atom]: 1, [upper]: 0 });

      const file = await tl.open(withAtom);
      file.tag().setTitle("an unrelated edit");
      file.save();
      const buf = file.getFileBuffer();
      file.dispose();

      expect(
        countAtomNames(buf, [atom, upper]),
        `${backend}: an unrelated edit duplicated ${atom} under a new casing`,
      ).toStrictEqual({ [atom]: 1, [upper]: 0 });
    });
  }
}

/**
 * General atom-name preservation (taglib-bnhl part a).
 *
 * The fix is not a list of known atoms: C++ snapshots the real freeform names
 * off the file before the PropertyMap write and repairs the mangled twins after,
 * so ANY atom name survives — including vendor atoms the library has never heard
 * of. These cases are the ones that were provably broken before that landed.
 */
const ARBITRARY_ATOMS = [
  "iTunes_CDDB_1", // real-world mixed case
  "MusicBrainz Track Id", // Title Case with spaces
  "lowercase", // no upper-case character at all
  "MiXeD_Vendor Atom", // nothing in any table could know this one
];

for (const backend of BACKENDS) {
  for (const atom of ARBITRARY_ATOMS) {
    it(`[${backend}] setMP4Item preserves the atom name "${atom}" (taglib-bnhl)`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
      );
      file.setMP4Item(`----:com.apple.iTunes:${atom}`, "probe-value");
      file.save();
      const buf = file.getFileBuffer();
      file.dispose();

      // Assert the WHOLE record, not just the canonical count: checking only
      // counts[atom] cannot fail if a future change re-introduces the
      // upper-cased twin alongside it, which is taglib-bnhl's headline symptom.
      expect(
        countAtomNames(buf, [atom, atom.toUpperCase()]),
        `${backend}: "${atom}" not written verbatim`,
      ).toStrictEqual({ [atom]: 1, [atom.toUpperCase()]: 0 });
    });
  }
}

/**
 * Typed properties whose MP4 atom is a mixed-case freeform atom. These were
 * written upper-cased on BOTH backends, which matters most for ReplayGain:
 * `replaygain_track_gain` is the ecosystem's spelling, so an upper-cased atom is
 * invisible to other players.
 */
const TYPED_FREEFORM: Array<[property: string, atom: string]> = [
  ["replayGainTrackGain", "replaygain_track_gain"],
  ["replayGainAlbumGain", "replaygain_album_gain"],
  ["acoustidFingerprint", "Acoustid Fingerprint"],
  ["acoustidId", "Acoustid Id"],
];

for (const backend of BACKENDS) {
  for (const [property, atom] of TYPED_FREEFORM) {
    it(`[${backend}] ${property} writes the atom "${atom}" (taglib-bnhl)`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
      );
      file.setProperties({ [property]: ["probe-value"] });
      file.save();
      const buf = file.getFileBuffer();
      file.dispose();

      expect(
        countAtomNames(buf, [atom, atom.toUpperCase()]),
        `${backend}: ${property} wrote the wrong atom name`,
      ).toStrictEqual({ [atom]: 1, [atom.toUpperCase()]: 0 });

      // Correct casing must not cost the round-trip.
      const reopened = await tl.open(buf);
      expect(reopened.getProperty(property)?.[0]).toStrictEqual("probe-value");
      reopened.dispose();
    });
  }
}

/**
 * Standard (non-freeform) atoms (taglib-0piv).
 *
 * `mp4ItemPropertyKey` only understood `----:`-prefixed names; a plain atom like
 * "trkn" or "©nam" fell through unchanged, so WASI looked for tagData["trkn"]
 * while the value actually lives under `trackNumber`. removeMP4Item was
 * therefore a silent no-op on WASI for every standard atom, while Emscripten's
 * Item API removed them correctly.
 *
 * Seeded through the typed property rather than setMP4Item, so the seed is known
 * to have written the atom — an earlier version of this check seeded with
 * setMP4Item, which silently wrote nothing, making "removed" vacuously true.
 */
const STANDARD_ATOMS: Array<[atom: string, property: string, value: string]> = [
  ["trkn", "trackNumber", "7"],
  ["disk", "discNumber", "2"],
  ["©nam", "title", "Seeded Title"],
  ["©gen", "genre", "Funk"],
];

for (const backend of BACKENDS) {
  for (const [atom, property, value] of STANDARD_ATOMS) {
    it(`[${backend}] removeMP4Item("${atom}") removes the atom (taglib-0piv)`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });

      const seed = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
      );
      seed.setProperties({ [property]: [value] });
      seed.save();
      const withAtom = seed.getFileBuffer();
      seed.dispose();
      const check = await tl.open(withAtom);
      expect(
        (check.properties() as Record<string, string[]>)[property],
        `${backend}: seed did not write ${atom}`,
      ).toStrictEqual([value]);
      check.dispose();

      const file = await tl.open(withAtom);
      file.removeMP4Item(atom);
      file.save();
      const buf = file.getFileBuffer();
      file.dispose();

      const reopened = await tl.open(buf);
      expect(
        (reopened.properties() as Record<string, string[]>)[property],
        `${backend}: removeMP4Item("${atom}") did not remove it`,
      ).toStrictEqual(undefined);
      if (property === "trackNumber") {
        // The numeric mirror must go with the raw value, or tag().track would
        // keep reporting a removed track (taglib-qpl mirror invariant).
        expect(reopened.tag().track).toStrictEqual(0);
      }
      reopened.dispose();
    });
  }
}

/**
 * Item TYPE selection (taglib-uj2b).
 *
 * Emscripten's setMP4Item guessed the MP4 item type from the value string: a
 * value that parsed as an integer became an Int item. But the ATOM NAME
 * determines the type, not the value's spelling — `trkn`/`disk` are IntPair
 * atoms, so an Int item is the wrong shape and never renders, and a text atom
 * whose value happens to be all digits was filed as an Int.
 */
const TYPED_ATOM_CASES: Array<[atom: string, value: string, why: string]> = [
  ["trkn", "7", "IntPair atom, integer value"],
  ["disk", "2", "IntPair atom, integer value"],
  ["©nam", "Text Title", "Text atom, text value"],
  ["©nam", "2024", "Text atom whose value is all digits"],
  ["©gen", "Funk", "Text atom"],
];

for (const backend of BACKENDS) {
  for (const [atom, value, why] of TYPED_ATOM_CASES) {
    it(`[${backend}] setMP4Item round-trips ${atom}="${value}" — ${why} (taglib-uj2b)`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
      );
      file.setMP4Item(atom, value);
      file.save();
      const buf = file.getFileBuffer();
      file.dispose();

      const reopened = await tl.open(buf);
      try {
        expect(
          reopened.getMP4Item(atom),
          `${backend}: ${atom} did not survive as "${value}"`,
        ).toStrictEqual(value);
      } finally {
        reopened.dispose();
      }
    });
  }
}

/**
 * Regressions from the taglib-bnhl code review. Each of these shipped broken and
 * was caught only by probing a path the tests did not reach.
 */
for (const backend of BACKENDS) {
  it(`[${backend}] saveToFile preserves freeform atom casing (reconstruct path)`, async () => {
    // The casing fix lived in the C++ write path; the saveToFile reconstruct
    // rebuilds the property map at the FileHandle layer, below the site that
    // supplies atom names, so casing silently reverted for save-as only.
    const tl = await TagLib.initialize({ forceWasmType: backend });
    const src = tempFile(".m4a");
    const dst = tempFile(".m4a");
    try {
      await writeFile(src, await readFile(FIXTURE_PATH.m4a));
      const file = await tl.open(src);
      file.setProperties({ replayGainTrackGain: ["-3.00 dB"] });
      await file.saveToFile(dst);
      file.dispose();

      expect(
        countAtomNames(new Uint8Array(await readFile(dst)), [
          "replaygain_track_gain",
          "REPLAYGAIN_TRACK_GAIN",
        ]),
        `${backend}: saveToFile reverted the atom casing`,
      ).toStrictEqual({ replaygain_track_gain: 1, REPLAYGAIN_TRACK_GAIN: 0 });
    } finally {
      await rm(src, { force: true }).catch(() => {});
      await rm(dst, { force: true }).catch(() => {});
    }
  });

  it(`[${backend}] setProperty (singular) writes the canonical atom name`, async () => {
    // The atom-name channel was wired into setProperties only.
    const tl = await TagLib.initialize({ forceWasmType: backend });
    const file = await tl.open(
      new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
    );
    file.setProperty("replayGainTrackGain", "-3.00 dB");
    file.save();
    const buf = file.getFileBuffer();
    file.dispose();

    expect(
      countAtomNames(buf, ["replaygain_track_gain", "REPLAYGAIN_TRACK_GAIN"]),
      `${backend}: setProperty wrote the upper-cased atom`,
    ).toStrictEqual({ replaygain_track_gain: 1, REPLAYGAIN_TRACK_GAIN: 0 });
  });

  it(`[${backend}] two atoms that fold alike both survive with their own values`, async () => {
    // The twin match folded away case AND separators, so "My_Atom" and "MyAtom"
    // looked like one atom: one was deleted and the survivor kept the other's
    // value, losing the value just written. Wrong casing is recoverable; a
    // deleted value is not.
    const tl = await TagLib.initialize({ forceWasmType: backend });
    const first = await tl.open(
      new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
    );
    first.setMP4Item("----:com.apple.iTunes:My_Atom", "AAA");
    first.save();
    const withFirst = first.getFileBuffer();
    first.dispose();

    const second = await tl.open(withFirst);
    second.setMP4Item("----:com.apple.iTunes:MyAtom", "BBB");
    second.save();
    const buf = second.getFileBuffer();
    second.dispose();

    const reopened = await tl.open(buf);
    try {
      expect(
        reopened.getMP4Item("----:com.apple.iTunes:My_Atom"),
        `${backend}: the pre-existing atom lost its value`,
      ).toStrictEqual("AAA");
      expect(
        reopened.getMP4Item("----:com.apple.iTunes:MyAtom"),
        `${backend}: the newly written value was lost`,
      ).toStrictEqual("BBB");
    } finally {
      reopened.dispose();
    }
  });
}

it("[wasi] removeMP4Item('trkn') does not resurrect the atom as 0/total", async () => {
  // trkn carries number AND total, so clearing the number while leaving
  // totalTracks let the old int-pair merge re-create the atom as "0/12" — a
  // removal that silently corrupted the value instead.
  const tl = await TagLib.initialize({ forceWasmType: "wasi" });
  const seed = await tl.open(new Uint8Array(await readFile(FIXTURE_PATH.m4a)));
  seed.setMP4Item("trkn", "3/12");
  seed.save();
  const withTotal = seed.getFileBuffer();
  seed.dispose();

  const file = await tl.open(withTotal);
  file.removeMP4Item("trkn");
  file.save();
  const buf = file.getFileBuffer();
  file.dispose();

  const reopened = await tl.open(buf);
  try {
    const props = reopened.properties() as Record<string, string[]>;
    expect(props.trackNumber, "atom resurrected").toStrictEqual(undefined);
    expect(props.totalTracks, "total outlived its atom").toStrictEqual(
      undefined,
    );
  } finally {
    reopened.dispose();
  }
});

/**
 * WRITE TWICE, then read. This is the pattern no test used, which is why a
 * regression that silently reverted the second write to most freeform-backed
 * properties survived a green suite: every existing test writes a field once,
 * and a design that restores the pre-edit on-disk value looks correct then.
 */
const REWRITE_FIELDS = [
  "label", // bare atom name is all-uppercase: LABEL
  "subtitle",
  "isrc",
  "conductor",
  "producer",
  "appleSoundCheck", // mixed-case bare name: iTunNORM
  "replayGainTrackGain", // lowercase bare name
  "acoustidFingerprint", // bare name differs by separator, not just case
];

for (const backend of BACKENDS) {
  for (const field of REWRITE_FIELDS) {
    it(`[${backend}] a second write to ${field} sticks [m4a]`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });

      const first = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
      );
      first.setProperties({ [field]: ["First"] });
      first.save();
      const once = first.getFileBuffer();
      first.dispose();

      const second = await tl.open(once);
      // Read-modify-write, as a real consumer does.
      second.setProperties({ ...second.properties(), [field]: ["Second"] });
      second.save();
      const twice = second.getFileBuffer();
      second.dispose();

      const reopened = await tl.open(twice);
      try {
        expect(
          (reopened.properties() as Record<string, string[]>)[field],
          `${backend}: the second write to ${field} was lost`,
        ).toStrictEqual(["Second"]);
      } finally {
        reopened.dispose();
      }
    });
  }

  it(`[${backend}] writing a freeform property leaves no upper-cased twin [m4a]`, async () => {
    // acoustidFingerprint's atom name differs from its wire key by a separator
    // (space vs underscore), so a twin-detection scheme that only re-cases the
    // name misses it and both spellings end up on disk.
    const tl = await TagLib.initialize({ forceWasmType: backend });
    const file = await tl.open(
      new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
    );
    file.setProperties({ acoustidFingerprint: ["V1"] });
    file.save();
    const buf = file.getFileBuffer();
    file.dispose();

    expect(
      countAtomNames(buf, ["Acoustid Fingerprint", "ACOUSTID_FINGERPRINT"]),
      `${backend}: an upper-cased twin atom was written alongside`,
    ).toStrictEqual({ "Acoustid Fingerprint": 1, ACOUSTID_FINGERPRINT: 0 });
  });

  it(`[${backend}] save-as preserves freeform-backed properties on a NON-MP4 file [flac]`, async () => {
    // A guard that assumes "MP4" while running for every container strips these
    // keys from the property map and then never writes them back.
    const tl = await TagLib.initialize({ forceWasmType: backend });
    const src = tempFile(".flac");
    const dst = tempFile(".flac");
    try {
      await writeFile(src, await readFile(FIXTURE_PATH.flac));
      const seed = await tl.open(src);
      seed.setProperties({
        replayGainTrackGain: ["-3.00 dB"],
        appleSoundCheck: [" 0001"],
        musicbrainzTrackId: ["mbid"],
      });
      seed.save();
      await writeFile(src, seed.getFileBuffer());
      seed.dispose();

      const file = await tl.open(src);
      await file.saveToFile(dst);
      file.dispose();

      const reopened = await tl.open(dst);
      try {
        const props = reopened.properties() as Record<string, string[]>;
        expect(props.replayGainTrackGain).toStrictEqual(["-3.00 dB"]);
        expect(props.appleSoundCheck).toStrictEqual([" 0001"]);
        expect(props.musicbrainzTrackId).toStrictEqual(["mbid"]);
      } finally {
        reopened.dispose();
      }
    } finally {
      await rm(src, { force: true }).catch(() => {});
      await rm(dst, { force: true }).catch(() => {});
    }
  });
}

// taglib-wkyi: WASI routes MP4 items through TagLib's PropertyMap, which knows
// exactly one freeform namespace — ItemFactory::nameForPropertyKey rebuilds every
// freeform key as `----:com.apple.iTunes:<NAME>`, upper-cased. So an atom with a
// foreign mean came back in Apple's namespace under a different name and the
// caller's atom was gone. The exact name the caller supplied crosses the boundary
// and is reinstated afterwards.
//
// Asserted on the raw bytes because the atom NAME is what the defect mangled; a
// reader that normalises names would hide exactly that.
for (const backend of BACKENDS) {
  it(`[${backend}] a foreign freeform mean survives a save (taglib-wkyi)`, async () => {
    const tl = await TagLib.initialize({ forceWasmType: backend });
    const file = await tl.open(
      new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
    );
    file.setMP4Item("----:com.acme.tool:MyTag", "v");
    file.save();
    const buf = file.getFileBuffer();
    file.dispose();

    const text = new TextDecoder("latin1").decode(buf);
    expect(
      (text.match(/com\.acme\.tool/g) ?? []).length,
      `${backend} moved the atom out of its own namespace`,
    ).toStrictEqual(1);
    expect(
      (text.match(/MyTag/g) ?? []).length,
      `${backend} did not keep the atom name verbatim`,
    ).toStrictEqual(1);
    expect(
      (text.match(/MYTAG/g) ?? []).length,
      `${backend} left an upper-cased twin behind`,
    ).toStrictEqual(0);
  });
}

// taglib-5ibr: the write fix above keeps the atom's bytes correct, but WASI
// resolved every ----: read through the PropertyMap, which never carries a
// foreign mean — so the library could not read back an atom it had itself just
// written, nor one any other tool wrote. The wkyi test passes on the raw bytes
// while the read is broken, so this one must assert the ROUND TRIP.
for (const backend of BACKENDS) {
  it(`[${backend}] a foreign freeform atom reads back after a save (taglib-5ibr)`, async () => {
    const tl = await TagLib.initialize({ forceWasmType: backend });
    const file = await tl.open(
      new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
    );
    file.setMP4Item("----:com.acme.tool:MyTag", "acme-value");
    file.save();
    const sameHandle = file.getMP4Item("----:com.acme.tool:MyTag");
    const buf = file.getFileBuffer();
    file.dispose();

    expect(
      sameHandle,
      `${backend} lost the atom on its own handle across a save`,
    ).toStrictEqual("acme-value");

    const reopened = await tl.open(buf);
    try {
      expect(
        reopened.getMP4Item("----:com.acme.tool:MyTag"),
        `${backend} cannot read back the atom it wrote`,
      ).toStrictEqual("acme-value");
      // The atom rides a dedicated channel, not the property surface: TagLib's
      // PropertyMap never carries a foreign mean, so Emscripten's properties()
      // does not show it and WASI's must not either.
      const props = reopened.properties() as Record<string, string[]>;
      expect(
        props["----:com.acme.tool:MyTag"],
        `${backend} leaked the foreign atom into properties()`,
      ).toStrictEqual(undefined);
    } finally {
      reopened.dispose();
    }
  });
}

// ---------------------------------------------------------------------------
// Typed MP4 freeform items (taglib-gja)
// ---------------------------------------------------------------------------

const FREEFORM_ITEMS: MP4FreeformItem[] = [
  {
    mean: "com.apple.iTunes",
    name: "Test Text",
    type: "utf8",
    value: "héllo",
  },
  {
    mean: "com.apple.iTunes",
    name: "Test Binary",
    type: "jpeg",
    value: new Uint8Array([0xff, 0xd8, 0xff, 0x00, 0x01]),
  },
  {
    mean: "com.apple.iTunes",
    name: "Test Implicit",
    type: "implicit",
    value: new Uint8Array([0, 1, 2, 0xff]),
  },
  {
    mean: "com.apple.iTunes",
    name: "Test Utf16",
    type: "utf16",
    value: new Uint8Array([0xff, 0xfe, 0x41, 0x00]),
  },
  {
    mean: "com.apple.iTunes",
    name: "Test Int",
    type: "integer",
    value: -123456,
  },
  {
    mean: "com.apple.iTunes",
    name: "Test Other",
    type: "other",
    typeCode: 99,
    value: new Uint8Array([9, 8, 7]),
  },
  {
    mean: "com.apple.iTunes",
    name: "Test Multi",
    type: "utf8",
    value: "one",
  },
  {
    mean: "com.apple.iTunes",
    name: "Test Multi",
    type: "utf8",
    value: "two",
  },
];

/** Group one-item-per-value results by atom/type; values keep their order. */
function freeformGroups(items: readonly MP4FreeformItem[]): unknown[] {
  const groups = new Map<
    string,
    {
      type: MP4FreeformItem["type"];
      typeCode?: number | undefined;
      values: unknown[];
    }
  >();
  for (const item of items) {
    const key = `${item.mean}\u0000${item.name}\u0000${item.type}\u0000${
      item.typeCode ?? ""
    }`;
    const value =
      item.value instanceof Uint8Array ? Array.from(item.value) : item.value;
    const group = groups.get(key);
    if (group === undefined) {
      groups.set(key, {
        type: item.type,
        typeCode: item.typeCode,
        values: [value],
      });
    } else {
      group.values.push(value);
    }
  }
  return [...groups.entries()].sort(([a], [b]) => a.localeCompare(b));
}

for (const backend of BACKENDS) {
  it(`[${backend}] typed freeform items round-trip through save (taglib-gja)`, async () => {
    const tl = await TagLib.initialize({ forceWasmType: backend });
    const file = await tl.open(
      new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
    );
    try {
      file.setMP4FreeformItems(FREEFORM_ITEMS);
      expect(
        freeformGroups(file.getMP4FreeformItems()),
        `${backend}: staged reads disagree`,
      ).toStrictEqual(freeformGroups(FREEFORM_ITEMS));

      file.save();
      const buf = file.getFileBuffer();
      for (const reader of BACKENDS) {
        const readerTl = await TagLib.initialize({ forceWasmType: reader });
        const reopened = await readerTl.open(new Uint8Array(buf));
        try {
          expect(
            freeformGroups(reopened.getMP4FreeformItems()),
            `${reader} reading a file written by ${backend}`,
          ).toStrictEqual(freeformGroups(FREEFORM_ITEMS));
        } finally {
          reopened.dispose();
        }
      }
    } finally {
      file.dispose();
    }
  });

  it(`[${backend}] freeform items survive a property-map write (taglib-gja)`, async () => {
    const tl = await TagLib.initialize({ forceWasmType: backend });
    const file = await tl.open(
      new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
    );
    try {
      file.setMP4FreeformItems(FREEFORM_ITEMS);
      file.save();
      const withItems = file.getFileBuffer();

      const reopened = await tl.open(withItems);
      try {
        const props = reopened.properties() as Record<string, string[]>;
        reopened.setProperties({ ...props, title: ["Freeform Survivor"] });
        reopened.save();
        const afterEdit = reopened.getFileBuffer();

        const again = await tl.open(afterEdit);
        try {
          expect(
            freeformGroups(again.getMP4FreeformItems()),
            `${backend}: property write dropped freeform items`,
          ).toStrictEqual(freeformGroups(FREEFORM_ITEMS));
        } finally {
          again.dispose();
        }
      } finally {
        reopened.dispose();
      }
    } finally {
      file.dispose();
    }
  });

  it(`[${backend}] setMP4FreeformItems([]) clears every freeform item (taglib-gja)`, async () => {
    const tl = await TagLib.initialize({ forceWasmType: backend });
    const file = await tl.open(
      new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
    );
    try {
      file.setMP4FreeformItems(FREEFORM_ITEMS);
      file.save();
      const withItems = file.getFileBuffer();

      const reopened = await tl.open(withItems);
      try {
        reopened.setMP4FreeformItems([]);
        reopened.save();
        const cleared = reopened.getFileBuffer();

        const again = await tl.open(cleared);
        try {
          expect(
            again.getMP4FreeformItems(),
            `${backend}: freeform items survived an explicit clear`,
          ).toStrictEqual([]);
        } finally {
          again.dispose();
        }
      } finally {
        reopened.dispose();
      }
    } finally {
      file.dispose();
    }
  });

  it(`[${backend}] freeform methods reject non-MP4 files (taglib-gja)`, async () => {
    const tl = await TagLib.initialize({ forceWasmType: backend });
    const file = await tl.open(
      new Uint8Array(await readFile(FIXTURE_PATH.mp3)),
    );
    try {
      expect(() => file.getMP4FreeformItems()).toThrow(
        withCode("UNSUPPORTED_OPERATION"),
      );
      expect(() => file.setMP4FreeformItems([])).toThrow(
        withCode("UNSUPPORTED_OPERATION"),
      );
    } finally {
      file.dispose();
    }
  });

  it(`[${backend}] freeform setters validate mean/name/type/value (taglib-gja)`, async () => {
    const tl = await TagLib.initialize({ forceWasmType: backend });
    const file = await tl.open(
      new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
    );
    try {
      expect(() =>
        file.setMP4FreeformItems([
          { mean: "a:b", name: "X", type: "utf8", value: "x" },
        ]),
      ).toThrow(withCode("INVALID_ARGUMENT"));
      expect(() =>
        file.setMP4FreeformItems([
          { mean: "com.apple.iTunes", name: "X", type: "integer", value: 1.5 },
        ]),
      ).toThrow(withCode("INVALID_ARGUMENT"));
      expect(() =>
        file.setMP4FreeformItems([
          {
            mean: "com.apple.iTunes",
            name: "X",
            type: "utf8",
            value: new Uint8Array([1]),
          },
        ]),
      ).toThrow(withCode("INVALID_ARGUMENT"));
    } finally {
      file.dispose();
    }
  });

  it(`[${backend}] clearTags clears a property-backed freeform atom (taglib-gja review)`, async () => {
    const tl = await TagLib.initialize({ forceWasmType: backend });
    const source = new Uint8Array(await readFile(FIXTURE_PATH.m4a));
    const seeded = await tl.open(source);
    try {
      seeded.setMP4FreeformItems([
        {
          mean: "com.apple.iTunes",
          name: "iTunNORM",
          type: "utf8",
          value: "clear-me-12345",
        },
      ]);
      seeded.save();
      const cleared = await clearTags(seeded.getFileBuffer());

      const reopened = await tl.open(cleared);
      try {
        expect(
          reopened.getMP4FreeformItems().filter((i) => i.name === "iTunNORM"),
          `${backend}: clearTags left the freeform item`,
        ).toStrictEqual([]);
        expect(
          (reopened.properties() as Record<string, unknown>).appleSoundCheck,
          `${backend}: clearTags left the property slot`,
        ).toBeUndefined();
      } finally {
        reopened.dispose();
      }
    } finally {
      seeded.dispose();
    }
  });

  it(`[${backend}] a field with a colon in its name can be removed`, async () => {
    const tl = await TagLib.initialize({ forceWasmType: backend });
    const source = new Uint8Array(
      await readFile("lib/taglib/tests/data/infloop.m4a"),
    );
    const key = "UFIDHTTP://WWW.CDDB.COM/ID3/TAGINFO1.HTML";
    const left = async (bytes: Uint8Array) => {
      using file = await tl.open(bytes);
      return { value: file.getProperty(key), title: file.tag().title };
    };
    const edited = async (edit: (file: AudioFile) => unknown) => {
      using file = await tl.open(source);
      edit(file);
      file.save();
      return left(file.getFileBuffer());
    };
    const before = await left(source);
    expect(before.value).toStrictEqual([
      "3CD3N77Q212557223V982EEA5EC41A3CF8AF48C52AFD66BC57D2P2",
    ]);
    expect([
      await edited((file) => file.setProperties({ [key]: [] })),
      await edited((file) => file.removeProperty(key)),
      await edited((file) => file.setProperty(key, "")),
      await left(await clearTags(source)),
      // TagLib cannot write such a name, so the field stays as it is.
      await edited((file) => file.setProperties({ [key]: ["new"] })),
    ]).toStrictEqual([
      { value: undefined, title: before.title },
      { value: undefined, title: before.title },
      { value: undefined, title: before.title },
      { value: undefined, title: "" },
      before,
    ]);
  });

  it(`[${backend}] a partial setProperties keeps a text freeform atom it does not name`, async () => {
    const tl = await TagLib.initialize({ forceWasmType: backend });
    const source = new Uint8Array(await readFile(FIXTURE_PATH.m4a));
    const seeded = await tl.open(source);
    try {
      seeded.setMP4FreeformItems([
        {
          mean: "com.apple.iTunes",
          name: "MOOD",
          type: "utf8",
          value: "Clear Me",
        },
      ]);
      seeded.save();
      const file = await tl.open(seeded.getFileBuffer());
      try {
        file.setProperties({ title: ["Merge Style"] });
        file.save();
        const reopened = await tl.open(file.getFileBuffer());
        try {
          expect(
            reopened
              .getMP4FreeformItems()
              .filter((i) => i.name === "MOOD")
              .map((i) => i.value),
            `${backend}: a partial setProperties must keep the freeform item`,
          ).toStrictEqual(["Clear Me"]);
        } finally {
          reopened.dispose();
        }
      } finally {
        file.dispose();
      }
    } finally {
      seeded.dispose();
    }
  });

  it(`[${backend}] a property write over a binary freeform atom wins (taglib-gja review)`, async () => {
    const tl = await TagLib.initialize({ forceWasmType: backend });
    const source = new Uint8Array(await readFile(FIXTURE_PATH.m4a));
    const seeded = await tl.open(source);
    try {
      seeded.setMP4FreeformItems([
        {
          mean: "com.apple.iTunes",
          name: "MOOD",
          type: "jpeg",
          value: new Uint8Array([1, 2, 3]),
        },
      ]);
      seeded.save();

      const file = await tl.open(seeded.getFileBuffer());
      try {
        file.setProperty("MOOD", "Happy");
        file.save();
        const reopened = await tl.open(file.getFileBuffer());
        try {
          expect(
            reopened.getMP4FreeformItems().map((i) => ({
              name: i.name,
              type: i.type,
              value: i.value,
            })),
            `${backend}: the explicit property write did not replace the binary atom`,
          ).toStrictEqual([{ name: "MOOD", type: "utf8", value: "Happy" }]);
          expect(
            (reopened.properties() as Record<string, unknown>).mood,
            `${backend}: the property slot is missing the explicit value`,
          ).toStrictEqual(["Happy"]);
        } finally {
          reopened.dispose();
        }
      } finally {
        file.dispose();
      }
    } finally {
      seeded.dispose();
    }
  });

  it(`[${backend}] a property write after setMP4FreeformItems wins in the same save`, async () => {
    const tl = await TagLib.initialize({ forceWasmType: backend });
    const file = await tl.open(
      new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
    );
    try {
      file.setMP4FreeformItems([
        {
          mean: "com.apple.iTunes",
          name: "MOOD",
          type: "jpeg",
          value: new Uint8Array([1, 2, 3]),
        },
      ]);
      // Same handle, same save: last write wins, as on the live Emscripten tag.
      file.setProperty("MOOD", "Happy");
      file.save();

      const reopened = await tl.open(file.getFileBuffer());
      try {
        expect(
          reopened.getMP4FreeformItems().map((i) => ({
            name: i.name,
            type: i.type,
            value: i.value,
          })),
          `${backend}: the later property write was discarded`,
        ).toStrictEqual([{ name: "MOOD", type: "utf8", value: "Happy" }]);
        expect(
          (reopened.properties() as Record<string, unknown>).mood,
          `${backend}: the property slot is missing the later value`,
        ).toStrictEqual(["Happy"]);
      } finally {
        reopened.dispose();
      }
    } finally {
      file.dispose();
    }
  });

  it(`[${backend}] a foreign-mean UTF-8 typed item gets no Apple twin`, async () => {
    const tl = await TagLib.initialize({ forceWasmType: backend });
    const file = await tl.open(
      new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
    );
    try {
      file.setMP4FreeformItems([
        {
          mean: "org.example.test",
          name: "FOREIGN_TEXT",
          type: "utf8",
          value: "foreign-value",
        },
      ]);
      // The PropertyMap only expresses com.apple.iTunes; a slot here would
      // save a SECOND atom in Apple's namespace.
      expect(
        (file.properties() as Record<string, unknown>).foreignText,
        `${backend}: a foreign atom was mirrored into the PropertyMap`,
      ).toBeUndefined();
      file.save();

      const reopened = await tl.open(file.getFileBuffer());
      try {
        expect(
          reopened.getMP4FreeformItems().map((i) => ({
            mean: i.mean,
            name: i.name,
            type: i.type,
            value: i.value,
          })),
          `${backend}: the foreign atom did not round-trip alone`,
        ).toStrictEqual([
          {
            mean: "org.example.test",
            name: "FOREIGN_TEXT",
            type: "utf8",
            value: "foreign-value",
          },
        ]);
      } finally {
        reopened.dispose();
      }
    } finally {
      file.dispose();
    }
  });

  it(`[${backend}] setMP4Item updates the typed freeform view`, async () => {
    const tl = await TagLib.initialize({ forceWasmType: backend });
    const file = await tl.open(
      new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
    );
    try {
      file.setMP4FreeformItems([
        {
          mean: "com.apple.iTunes",
          name: "MOOD",
          type: "utf8",
          value: "old",
        },
      ]);
      file.setMP4Item("----:com.apple.iTunes:MOOD", "new");
      expect(
        file
          .getMP4FreeformItems()
          .filter((i) => i.name === "MOOD")
          .map((i) => i.value),
        `${backend}: getMP4FreeformItems served a stale value`,
      ).toStrictEqual(["new"]);

      file.save();
      const reopened = await tl.open(file.getFileBuffer());
      try {
        expect(
          reopened.getMP4Item("----:com.apple.iTunes:MOOD"),
          `${backend}: the saved atom kept the pre-setMP4Item value`,
        ).toStrictEqual("new");
      } finally {
        reopened.dispose();
      }
    } finally {
      file.dispose();
    }
  });

  it(`[${backend}] a typed replacement clears a freeform property written earlier`, async () => {
    const tl = await TagLib.initialize({ forceWasmType: backend });
    const file = await tl.open(
      new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
    );
    try {
      file.setProperty("MOOD", "Happy");
      file.setMP4FreeformItems([
        {
          mean: "com.apple.iTunes",
          name: "BAR",
          type: "utf8",
          value: "b",
        },
      ]);
      file.save();

      const reopened = await tl.open(file.getFileBuffer());
      try {
        expect(
          reopened.getMP4FreeformItems().map((i) => i.name),
          `${backend}: the replacement left an earlier property atom behind`,
        ).toStrictEqual(["BAR"]);
        expect(
          (reopened.properties() as Record<string, unknown>).mood,
          `${backend}: the earlier property survived the replacement`,
        ).toBeUndefined();
      } finally {
        reopened.dispose();
      }
    } finally {
      file.dispose();
    }
  });

  it(`[${backend}] setMP4Item updates the typed view on a file with no freeform atoms`, async () => {
    const tl = await TagLib.initialize({ forceWasmType: backend });
    const file = await tl.open(
      new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
    );
    try {
      file.setMP4Item("----:com.apple.iTunes:NEW_ATOM", "hello");
      expect(
        file.getMP4FreeformItems().map((i) => ({
          name: i.name,
          type: i.type,
          value: i.value,
        })),
        `${backend}: the item write is missing from the typed view`,
      ).toStrictEqual([{ name: "NEW_ATOM", type: "utf8", value: "hello" }]);

      file.save();
      const reopened = await tl.open(file.getFileBuffer());
      try {
        expect(
          reopened.getMP4Item("----:com.apple.iTunes:NEW_ATOM"),
        ).toStrictEqual("hello");
      } finally {
        reopened.dispose();
      }
    } finally {
      file.dispose();
    }
  });

  it(`[${backend}] setMP4Item(key, "") removes the typed entry`, async () => {
    const tl = await TagLib.initialize({ forceWasmType: backend });
    const file = await tl.open(
      new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
    );
    try {
      file.setMP4FreeformItems([
        {
          mean: "com.apple.iTunes",
          name: "MOOD",
          type: "utf8",
          value: "old",
        },
      ]);
      file.setMP4Item("----:com.apple.iTunes:MOOD", "");
      // Baseline, not an observed-failing guard: 7df942c already removed empty
      // freeform atoms on the Embind path, so the pre-fix code also read back
      // undefined here. The foreign-mean test below is the guard for routing
      // the clear through removeMP4Item.
      expect(
        file.getMP4Item("----:com.apple.iTunes:MOOD"),
        `${backend}: the cleared item is still readable before save`,
      ).toBeUndefined();
      expect(
        file.getMP4FreeformItems(),
        `${backend}: the cleared item is still in the typed view`,
      ).toStrictEqual([]);

      file.save();
      const reopened = await tl.open(file.getFileBuffer());
      try {
        expect(reopened.getMP4FreeformItems()).toStrictEqual([]);
        expect(
          reopened.getMP4Item("----:com.apple.iTunes:MOOD"),
        ).toBeUndefined();
      } finally {
        reopened.dispose();
      }
    } finally {
      file.dispose();
    }
  });

  it(`[${backend}] a property write after saving a binary atom updates the typed view`, async () => {
    const tl = await TagLib.initialize({ forceWasmType: backend });
    const file = await tl.open(
      new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
    );
    try {
      file.setMP4FreeformItems([
        {
          mean: "com.apple.iTunes",
          name: "MOOD",
          type: "jpeg",
          value: new Uint8Array([1, 2, 3]),
        },
      ]);
      file.save();
      file.setProperty("MOOD", "Happy");
      expect(
        file.getMP4FreeformItems().map((i) => ({
          name: i.name,
          type: i.type,
          value: i.value,
        })),
        `${backend}: the typed view still shows the binary atom`,
      ).toStrictEqual([{ name: "MOOD", type: "utf8", value: "Happy" }]);

      file.save();
      const reopened = await tl.open(file.getFileBuffer());
      try {
        expect(
          reopened.getMP4FreeformItems().map((i) => ({
            name: i.name,
            type: i.type,
            value: i.value,
          })),
        ).toStrictEqual([{ name: "MOOD", type: "utf8", value: "Happy" }]);
        expect(
          (reopened.properties() as Record<string, unknown>).mood,
        ).toStrictEqual(["Happy"]);
      } finally {
        reopened.dispose();
      }
    } finally {
      file.dispose();
    }
  });

  it(`[${backend}] setMP4Item(key, "") clears a foreign-mean atom`, async () => {
    const tl = await TagLib.initialize({ forceWasmType: backend });
    const key = "----:com.acme.tool:MyTag";
    const file = await tl.open(
      new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
    );
    try {
      file.setMP4Item(key, "to-remove");
      file.save();
      expect(
        bytesContain(file.getFileBuffer(), "MyTag"),
        `${backend}: the seeded foreign atom is not on disk`,
      ).toStrictEqual(true);

      const cleared = await tl.open(file.getFileBuffer());
      try {
        cleared.setMP4Item(key, "");
        expect(
          cleared.getMP4Item(key),
          `${backend}: the foreign atom is still readable after the clear`,
        ).toBeUndefined();
        cleared.save();

        const reopened = await tl.open(cleared.getFileBuffer());
        try {
          expect(
            reopened.getMP4Item(key),
            `${backend}: the foreign atom survived the clear`,
          ).toBeUndefined();
          expect(
            reopened.getMP4FreeformItems().map((i) => i.name),
            `${backend}: the foreign atom is still in the typed list`,
          ).toStrictEqual([]);
        } finally {
          reopened.dispose();
        }
      } finally {
        cleared.dispose();
      }
    } finally {
      file.dispose();
    }
  });

  it(`[${backend}] a numeric-looking freeform value persists and replaces the old one`, async () => {
    const tl = await TagLib.initialize({ forceWasmType: backend });
    const key = "----:com.apple.iTunes:PROBE_NUM";
    const file = await tl.open(
      new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
    );
    try {
      file.setMP4Item(key, "old-value");
      file.save();

      const overwrite = await tl.open(file.getFileBuffer());
      try {
        overwrite.setMP4Item(key, "42");
        overwrite.save();

        const reopened = await tl.open(overwrite.getFileBuffer());
        try {
          expect(
            reopened.getMP4Item(key),
            `${backend}: a numeric-looking value must not become an Int item`,
          ).toStrictEqual("42");
          expect(
            reopened.getMP4FreeformItems().map((i) => i.name),
            `${backend}: the atom was deleted instead of updated`,
          ).toStrictEqual(["PROBE_NUM"]);
        } finally {
          reopened.dispose();
        }
      } finally {
        overwrite.dispose();
      }
    } finally {
      file.dispose();
    }
  });

  it(`[${backend}] setMP4Item(key, "") clears a binary atom`, async () => {
    const tl = await TagLib.initialize({ forceWasmType: backend });
    const key = "----:com.apple.iTunes:BINARY_CLEAR";
    const file = await tl.open(
      new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
    );
    try {
      file.setMP4FreeformItems([
        {
          mean: "com.apple.iTunes",
          name: "BINARY_CLEAR",
          type: "jpeg",
          value: new Uint8Array([1, 2, 3]),
        },
      ]);
      file.save();

      const cleared = await tl.open(file.getFileBuffer());
      try {
        expect(
          cleared.getMP4FreeformItems().map((i) => i.name),
          `${backend}: the binary seed is not on disk`,
        ).toStrictEqual(["BINARY_CLEAR"]);
        cleared.setMP4Item(key, "");
        cleared.save();

        const reopened = await tl.open(cleared.getFileBuffer());
        try {
          expect(
            reopened.getMP4Item(key),
            `${backend}: the binary atom survived the clear`,
          ).toBeUndefined();
          expect(
            reopened.getMP4FreeformItems(),
            `${backend}: the binary atom is still in the typed list`,
          ).toStrictEqual([]);
        } finally {
          reopened.dispose();
        }
      } finally {
        cleared.dispose();
      }
    } finally {
      file.dispose();
    }
  });

  it(`[${backend}] a numeric-looking value on a mapped text atom persists`, async () => {
    // ©grp maps to GROUPING through the property surface, so this is parity.
    const tl = await TagLib.initialize({ forceWasmType: backend });
    const key = "©grp";
    const file = await tl.open(
      new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
    );
    try {
      file.setMP4Item(key, "Rock");
      file.save();

      const overwrite = await tl.open(file.getFileBuffer());
      try {
        overwrite.setMP4Item(key, "1984");
        overwrite.save();

        const reopened = await tl.open(overwrite.getFileBuffer());
        try {
          expect(
            reopened.getMP4Item(key),
            `${backend}: the text atom ${key} lost its numeric-looking value`,
          ).toStrictEqual("1984");
        } finally {
          reopened.dispose();
        }
      } finally {
        overwrite.dispose();
      }
    } finally {
      file.dispose();
    }
  });

  it(`[${backend}] a numeric-looking value on an unmapped text atom persists`, async () => {
    const tl = await TagLib.initialize({ forceWasmType: backend });
    for (const key of ["©lyr", "abcd"]) {
      const file = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
      );
      try {
        file.setMP4Item(key, "Rock");
        file.save();

        const overwrite = await tl.open(file.getFileBuffer());
        try {
          overwrite.setMP4Item(key, "1984");
          overwrite.save();

          const reopened = await tl.open(overwrite.getFileBuffer());
          try {
            expect(
              reopened.getMP4Item(key),
              `${backend}: the text atom ${key} lost its numeric-looking value`,
            ).toStrictEqual("1984");
          } finally {
            reopened.dispose();
          }
        } finally {
          overwrite.dispose();
        }
      } finally {
        file.dispose();
      }
    }
  });

  it(`[${backend}] a numeric atom with a non-ASCII name keeps its value`, async () => {
    // The handler lookup keys on the atom's raw bytes; ©-names are Latin-1.
    const tl = await TagLib.initialize({ forceWasmType: backend });
    const key = "©mvi";
    const file = await tl.open(
      new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
    );
    try {
      file.setMP4Item(key, "2");
      file.save();

      const reopened = await tl.open(file.getFileBuffer());
      try {
        expect(
          reopened.getMP4Item(key),
          `${backend}: the Int atom ©mvi lost its value`,
        ).toStrictEqual("2");
      } finally {
        reopened.dispose();
      }
    } finally {
      file.dispose();
    }
  });

  it(`[${backend}] a raw item value longer than 4 KiB persists`, async () => {
    const tl = await TagLib.initialize({ forceWasmType: backend });
    const key = "©lyr";
    const value = "x".repeat(5000);
    const file = await tl.open(
      new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
    );
    try {
      file.setMP4Item(key, value);
      file.save();

      const reopened = await tl.open(file.getFileBuffer());
      try {
        expect(
          reopened.getMP4Item(key),
          `${backend}: the long raw item was dropped`,
        ).toStrictEqual(value);
      } finally {
        reopened.dispose();
      }
    } finally {
      file.dispose();
    }
  });

  it(`[${backend}] an item write after a property write wins`, async () => {
    const tl = await TagLib.initialize({ forceWasmType: backend });
    const file = await tl.open(
      new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
    );
    try {
      file.setMP4Item("©lyr", "OLD");
      file.save();

      const edited = await tl.open(file.getFileBuffer());
      try {
        edited.setProperty("LYRICS", "PROP");
        edited.setMP4Item("©lyr", "ITEM");
        edited.save();

        const reopened = await tl.open(edited.getFileBuffer());
        try {
          expect(reopened.getMP4Item("©lyr")).toStrictEqual("ITEM");
        } finally {
          reopened.dispose();
        }
      } finally {
        edited.dispose();
      }
    } finally {
      file.dispose();
    }
  });

  it(`[${backend}] a property write after an item write wins`, async () => {
    const tl = await TagLib.initialize({ forceWasmType: backend });
    const file = await tl.open(
      new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
    );
    try {
      file.setMP4Item("©lyr", "OLD");
      file.save();

      const edited = await tl.open(file.getFileBuffer());
      try {
        edited.setMP4Item("©lyr", "ITEM");
        edited.setProperty("LYRICS", "PROP");
        edited.save();

        const reopened = await tl.open(edited.getFileBuffer());
        try {
          expect(reopened.getMP4Item("©lyr")).toStrictEqual("PROP");
        } finally {
          reopened.dispose();
        }
      } finally {
        edited.dispose();
      }
    } finally {
      file.dispose();
    }
  });

  it(`[${backend}] a property write updates the staged item read`, async () => {
    const tl = await TagLib.initialize({ forceWasmType: backend });
    const file = await tl.open(
      new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
    );
    try {
      file.setMP4Item("©lyr", "OLD");
      file.save();

      const edited = await tl.open(file.getFileBuffer());
      try {
        edited.setProperty("LYRICS", "NEW");
        expect(edited.getMP4Item("©lyr")).toStrictEqual("NEW");
      } finally {
        edited.dispose();
      }
    } finally {
      file.dispose();
    }
  });

  it(`[${backend}] removeMP4Item clears a property-backed atom`, async () => {
    const tl = await TagLib.initialize({ forceWasmType: backend });
    const file = await tl.open(
      new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
    );
    try {
      file.setMP4Item("©lyr", "to-remove");
      file.save();

      const cleared = await tl.open(file.getFileBuffer());
      try {
        cleared.removeMP4Item("©lyr");
        cleared.save();

        const reopened = await tl.open(cleared.getFileBuffer());
        try {
          expect(reopened.getMP4Item("©lyr")).toBeUndefined();
        } finally {
          reopened.dispose();
        }
      } finally {
        cleared.dispose();
      }
    } finally {
      file.dispose();
    }
  });

  it(`[${backend}] an rtng item write round-trips through the item API`, async () => {
    const tl = await TagLib.initialize({ forceWasmType: backend });
    const file = await tl.open(
      new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
    );
    try {
      file.setProperty("ITUNESADVISORY", "1");
      file.save();

      const edited = await tl.open(file.getFileBuffer());
      try {
        edited.setMP4Item("rtng", "0");
        edited.save();

        const reopened = await tl.open(edited.getFileBuffer());
        try {
          expect(reopened.getMP4Item("rtng")).toStrictEqual("0");

          reopened.removeMP4Item("rtng");
          reopened.save();

          const cleared = await tl.open(reopened.getFileBuffer());
          try {
            expect(cleared.getMP4Item("rtng")).toBeUndefined();
          } finally {
            cleared.dispose();
          }
        } finally {
          reopened.dispose();
        }
      } finally {
        edited.dispose();
      }
    } finally {
      file.dispose();
    }
  });

  it(`[${backend}] a property clear after an item write clears the atom`, async () => {
    const tl = await TagLib.initialize({ forceWasmType: backend });
    const file = await tl.open(
      new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
    );
    try {
      file.setMP4Item("©lyr", "OLD");
      file.save();

      const edited = await tl.open(file.getFileBuffer());
      try {
        edited.setMP4Item("©lyr", "ITEM");
        edited.removeProperty("LYRICS");
        edited.save();

        const reopened = await tl.open(edited.getFileBuffer());
        try {
          expect(reopened.getMP4Item("©lyr")).toBeUndefined();
        } finally {
          reopened.dispose();
        }
      } finally {
        edited.dispose();
      }
    } finally {
      file.dispose();
    }
  });

  it(`[${backend}] a UInt atom write reaches its property`, async () => {
    const tl = await TagLib.initialize({ forceWasmType: backend });
    const file = await tl.open(
      new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
    );
    try {
      file.setProperty("TVSEASON", "1");
      file.save();

      const edited = await tl.open(file.getFileBuffer());
      try {
        edited.setMP4Item("tvsn", "2");
        edited.save();

        const reopened = await tl.open(edited.getFileBuffer());
        try {
          expect(reopened.getProperty("TVSEASON")).toStrictEqual(["2"]);

          reopened.removeMP4Item("tvsn");
          reopened.save();

          const cleared = await tl.open(reopened.getFileBuffer());
          try {
            expect(cleared.getProperty("TVSEASON")).toBeUndefined();
          } finally {
            cleared.dispose();
          }
        } finally {
          reopened.dispose();
        }
      } finally {
        edited.dispose();
      }
    } finally {
      file.dispose();
    }
  });

  it(`[${backend}] an item value over 1 MiB is rejected`, async () => {
    const tl = await TagLib.initialize({ forceWasmType: backend });
    const file = await tl.open(
      new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
    );
    try {
      expect(() => file.setMP4Item("abcd", "z".repeat(1_048_577))).toThrow(
        /1 MiB/,
      );
    } finally {
      file.dispose();
    }
  });

  it(`[${backend}] the accepted 1 MiB item boundary survives immediate read, save and reopen`, async () => {
    const tl = await TagLib.initialize({ forceWasmType: backend });
    const value = "z".repeat(1_048_576);
    const file = await tl.open(
      new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
    );
    let saved: Uint8Array;
    try {
      file.setMP4Item("abcd", value);
      expect(
        file.getMP4Item("abcd"),
        `${backend}: immediate read`,
      ).toStrictEqual(value);
      expect(file.save(), `${backend}: save`).toStrictEqual(true);
      saved = file.getFileBuffer();
    } finally {
      file.dispose();
    }
    const reopened = await tl.open(saved);
    try {
      expect(
        reopened.getMP4Item("abcd"),
        `${backend}: value after save and reopen`,
      ).toStrictEqual(value);
    } finally {
      reopened.dispose();
    }
  });

  it(`[${backend}] removeMP4Item clears an unmapped atom`, async () => {
    const tl = await TagLib.initialize({ forceWasmType: backend });
    const key = "abcd";
    const file = await tl.open(
      new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
    );
    try {
      file.setMP4Item(key, "1984");
      file.save();

      const cleared = await tl.open(file.getFileBuffer());
      try {
        expect(cleared.getMP4Item(key)).toStrictEqual("1984");
        cleared.removeMP4Item(key);
        cleared.save();

        const reopened = await tl.open(cleared.getFileBuffer());
        try {
          expect(
            reopened.getMP4Item(key),
            `${backend}: the unmapped atom survived the removal`,
          ).toBeUndefined();
        } finally {
          reopened.dispose();
        }
      } finally {
        cleared.dispose();
      }
    } finally {
      file.dispose();
    }
  });

  it(`[${backend}] a non-4CC bare key is rejected`, async () => {
    const tl = await TagLib.initialize({ forceWasmType: backend });
    const file = await tl.open(
      new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
    );
    try {
      expect(() => file.setMP4Item("MY_VENDOR_TAG", "42")).toThrow(
        /not an MP4 4CC atom name/,
      );
      expect(() => file.setMP4Item("音乐符号", "X")).toThrow(
        /not an MP4 4CC atom name/,
      );
      expect(() => file.removeMP4Item("MY_VENDOR_TAG")).toThrow(
        /not an MP4 4CC atom name/,
      );
    } finally {
      file.dispose();
    }
  });

  it(`[${backend}] a typed text update is stable across two saves (taglib-gja review)`, async () => {
    const tl = await TagLib.initialize({ forceWasmType: backend });
    const source = new Uint8Array(await readFile(FIXTURE_PATH.m4a));
    const seeded = await tl.open(source);
    try {
      seeded.setMP4FreeformItems([
        {
          mean: "com.apple.iTunes",
          name: "MOOD",
          type: "utf8",
          value: "Old",
        },
      ]);
      seeded.save();

      const file = await tl.open(seeded.getFileBuffer());
      try {
        file.setMP4FreeformItems([
          {
            mean: "com.apple.iTunes",
            name: "MOOD",
            type: "utf8",
            value: "New",
          },
        ]);
        expect(
          (file.properties() as Record<string, unknown>).mood,
          `${backend}: staged property slot is stale`,
        ).toStrictEqual(["New"]);
        file.save();
        file.save();

        const reopened = await tl.open(file.getFileBuffer());
        try {
          expect(
            reopened.getMP4FreeformItems().map((i) => ({
              name: i.name,
              type: i.type,
              value: i.value,
            })),
            `${backend}: the second save reverted the typed value`,
          ).toStrictEqual([{ name: "MOOD", type: "utf8", value: "New" }]);
          expect(
            (reopened.properties() as Record<string, unknown>).mood,
            `${backend}: the second save reverted the property slot`,
          ).toStrictEqual(["New"]);
        } finally {
          reopened.dispose();
        }
      } finally {
        file.dispose();
      }
    } finally {
      seeded.dispose();
    }
  });

  it(`[${backend}] saveToFile carries staged typed freeform items (taglib-gja review)`, async () => {
    const tl = await TagLib.initialize({ forceWasmType: backend });
    const source = new Uint8Array(await readFile(FIXTURE_PATH.m4a));
    const target = tempFile(".m4a");
    try {
      const file = await tl.open(source);
      try {
        file.setMP4FreeformItems(FREEFORM_ITEMS);
        await file.saveToFile(target);
      } finally {
        file.dispose();
      }
      const reopened = await tl.open(target);
      try {
        expect(
          freeformGroups(reopened.getMP4FreeformItems()),
          `${backend}: saveToFile dropped the staged typed items`,
        ).toStrictEqual(freeformGroups(FREEFORM_ITEMS));
      } finally {
        reopened.dispose();
      }
    } finally {
      await rm(target, { force: true });
    }
  });

  it(`[${backend}] mixed types for one freeform atom are rejected (taglib-gja review)`, async () => {
    const tl = await TagLib.initialize({ forceWasmType: backend });
    const file = await tl.open(
      new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
    );
    try {
      expect(() =>
        file.setMP4FreeformItems([
          {
            mean: "com.apple.iTunes",
            name: "Mixed",
            type: "utf8",
            value: "text",
          },
          {
            mean: "com.apple.iTunes",
            name: "Mixed",
            type: "jpeg",
            value: new Uint8Array([1]),
          },
        ]),
      ).toThrow(withCode("INVALID_ARGUMENT"));
    } finally {
      file.dispose();
    }
  });
}

it("a non-int32 AtomDataType 21 atom stays writable", () => {
  const raw = {
    mean: "com.apple.iTunes",
    name: "SHORT_INT",
    type: 21,
    value: new Uint8Array([0, 7]),
  };
  const item = fromRawFreeformItem(raw);
  expect(item.type).toStrictEqual("other");
  expect(item.typeCode).toStrictEqual(21);
  expect(toRawFreeformItem(item)).toStrictEqual(raw);
});

// ---------------------------------------------------------------------------
// Exact-atom contract (taglib-6ubi.19): setMP4Item, removeMP4Item and
// setMP4FreeformItems change exactly the atom they name, on both backends.
// Every expectation below is read from the saved bytes by a reader that shares
// no code with TagLib or either backend (checked against exiftool when
// written); neither backend is the reference.
// ---------------------------------------------------------------------------

describe("exact-atom contract (taglib-6ubi.19)", () => {
  const APPLE = "com.apple.iTunes";

  /** The full freeform atom key the item API takes: `----:mean:name`. */
  const atom = (name: string, mean: string = APPLE): string =>
    `----:${mean}:${name}`;

  /** The `mean:name` prefix freeformAtomsOnDisk reports for that atom. */
  const freeformLineKey = (name: string, mean: string = APPLE): string =>
    `${mean}:${name}`;

  const sortAtomLines = (lines: readonly string[]): string[] =>
    [...lines].sort((a, b) => a.localeCompare(b));

  /**
   * Every `ilst` atom in an MP4 file, one line per data value, as `key=value`.
   *
   * - a standard 4CC is reported by its four byte codes (`©nam=Kiss`);
   * - `trkn`/`disk` are the raw pair (`5/10`);
   * - integer/bool data is decimal (`cpil=1`, `tmpo=120`);
   * - a freeform atom is `mean:name=value`;
   * - a typed (non-UTF-8) freeform value is marked `#`: int32 type 21 as
   *   `#7`, every other type as `#<type>:<hex>`.
   *
   * Full list, deliberately: a filtered helper cannot fail when an atom it
   * does not name disappears.
   */
  function freeformAtomsOnDisk(bytes: Uint8Array): string[] {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const decode = (start: number, end: number) =>
      new TextDecoder().decode(bytes.subarray(start, end));
    const hex = (payload: Uint8Array) =>
      Array.from(payload, (b) => b.toString(16).padStart(2, "0")).join("");
    const children = (start: number, end: number) => {
      const boxes: { type: string; start: number; end: number }[] = [];
      for (let at = start; at + 8 <= end;) {
        const size = view.getUint32(at);
        if (size < 8 || at + size > end) break;
        boxes.push({
          // A box type is four byte codes ("©nam"), not UTF-8.
          type: String.fromCharCode(...bytes.subarray(at + 4, at + 8)),
          start: at,
          end: at + size,
        });
        at += size;
      }
      return boxes;
    };
    const child = (
      parent: { start: number; end: number } | undefined,
      type: string,
      headerSize = 8,
    ) =>
      parent &&
      children(parent.start + headerSize, parent.end).find(
        (box) => box.type === type,
      );
    const intValue = (payload: Uint8Array): string | undefined => {
      const data = new DataView(
        payload.buffer,
        payload.byteOffset,
        payload.byteLength,
      );
      if (payload.length === 1) return String(payload[0]);
      if (payload.length === 2) return String(data.getInt16(0, false));
      if (payload.length === 4) return String(data.getInt32(0, false));
      if (payload.length === 8) return String(data.getBigInt64(0, false));
      return undefined;
    };
    const standardValue = (
      name: string,
      type: number,
      payload: Uint8Array,
    ): string => {
      if (name === "trkn" || name === "disk") {
        if (payload.length >= 6) {
          const number = (payload[2] << 8) | payload[3];
          const total = (payload[4] << 8) | payload[5];
          return `${number}/${total}`;
        }
      }
      if (type === 1) return new TextDecoder().decode(payload);
      if (type === 21) {
        const value = intValue(payload);
        if (value !== undefined) return value;
      }
      // Non-21 integer widths and implicit data are not written by these cases.
      return `#${type}:${hex(payload)}`;
    };
    const freeformValue = (type: number, payload: Uint8Array): string => {
      if (type === 1) return new TextDecoder().decode(payload);
      if (type === 21 && payload.length === 4) {
        return `#${new DataView(payload.buffer, payload.byteOffset, 4).getInt32(0, false)}`;
      }
      return `#${type}:${hex(payload)}`;
    };

    const moov = children(0, bytes.length).find((box) => box.type === "moov");
    const meta = child(child(moov, "udta"), "meta");
    const ilst = child(meta, "ilst", 12);
    if (!ilst) return [];
    const atoms: string[] = [];
    for (const box of children(ilst.start + 8, ilst.end)) {
      const parts = children(box.start + 8, box.end);
      const data = parts.filter((part) => part.type === "data");
      if (box.type !== "----") {
        if (data.length === 0) {
          // A data-less atom (the shape a string write must never produce) is
          // still an atom; hiding it would make its corruption invisible.
          atoms.push(`${box.type}=<no data>`);
          continue;
        }
        for (const datum of data) {
          atoms.push(
            `${box.type}=${standardValue(
              box.type,
              view.getUint32(datum.start + 8),
              bytes.subarray(datum.start + 16, datum.end),
            )}`,
          );
        }
        continue;
      }
      const mean = parts.find((part) => part.type === "mean");
      const name = parts.find((part) => part.type === "name");
      if (!mean || !name) continue;
      const label = `${decode(mean.start + 12, mean.end)}:${decode(name.start + 12, name.end)}`;
      if (data.length === 0) {
        atoms.push(`${label}=<no data>`);
        continue;
      }
      for (const datum of data) {
        atoms.push(
          `${label}=${freeformValue(
            view.getUint32(datum.start + 8),
            bytes.subarray(datum.start + 16, datum.end),
          )}`,
        );
      }
    }
    return atoms.sort((a, b) => a.localeCompare(b));
  }

  /**
   * The atoms the unseeded M4A fixture carries. Hard-coded so a fixture change
   * fails here loudly instead of silently moving every expectation below; the
   * first `seeded()` call also asserts it against the fixture bytes.
   */
  const FIXTURE_ATOMS = sortAtomLines([
    "©alb=Kiss (Single)",
    "©ART=Prince",
    "©cmt=Test snippet",
    "©day=1986",
    "©gen=Pop",
    "©nam=Kiss",
    "©too=Lavf62.3.100",
    "trkn=1/0",
  ]);

  /** The camelCase property that writes each standard atom these cases seed. */
  const STANDARD_ATOM_PROPERTY: Readonly<Record<string, string>> = {
    aART: "albumArtist",
    trkn: "trackNumber",
    disk: "discNumber",
    "©nam": "title",
    "©ART": "artist",
    "©alb": "album",
    "©gen": "genre",
    "©day": "date",
    "©cmt": "comment",
    "©lyr": "lyrics",
    cprt: "copyright",
    cpil: "compilation",
    tmpo: "bpm",
  };

  /** A freeform seed: name, value, optional mean, optional AtomDataType. */
  type FreeformSeed = readonly [
    name: string,
    value: string | number,
    mean?: string,
    type?: number,
  ];

  /** One full atom-list line change: a value sets/replaces, null removes. */
  type AtomDelta = Readonly<Record<string, string | null>>;

  /** The disk line a freeform seed produces. */
  function seedLine(value: string | number, type?: number): string {
    if (type === undefined || type === 1) return String(value);
    if (type === 21) return `#${Number(value)}`;
    throw new Error(`Freeform seed type ${type} is not supported`);
  }

  function seedItems(atoms: readonly FreeformSeed[]): MP4FreeformItem[] {
    return atoms.map(([name, value, mean, type]) =>
      type === undefined || type === 1
        ? {
            mean: mean ?? APPLE,
            name,
            type: "utf8" as const,
            value: String(value),
          }
        : {
            mean: mean ?? APPLE,
            name,
            type: "integer" as const,
            value: Number(value),
          },
    );
  }

  /** Replace (or append) one full atom-list line. */
  function setAtomLine(
    atoms: readonly string[],
    name: string,
    value: string | null,
  ): string[] {
    const next = atoms.filter((line) => !line.startsWith(`${name}=`));
    if (value !== null) next.push(`${name}=${value}`);
    return next;
  }

  /** The seeded full list with exact full-line changes applied. */
  function withDelta(atoms: readonly string[], delta: AtomDelta): string[] {
    let next = [...atoms];
    for (const [name, value] of Object.entries(delta)) {
      next = setAtomLine(next, name, value);
    }
    return sortAtomLines(next);
  }

  /**
   * An M4A seeded byte-exactly with these freeform atoms and standard atoms.
   * Standards are seeded through `setProperties` (not the item API under test),
   * then `removals` clears the standard atoms a case needs absent (a twin-only
   * file), then the freeform list is written last so a standard seed cannot
   * canonicalize the twins away.
   */
  async function seeded(
    atoms: readonly FreeformSeed[],
    standards: Readonly<Record<string, string>> = {},
    removals: readonly string[] = [],
  ): Promise<{ bytes: Uint8Array; atoms: string[] }> {
    let expected = [...FIXTURE_ATOMS];
    for (const name of removals) expected = setAtomLine(expected, name, null);
    for (const [name, value] of Object.entries(standards)) {
      expected = setAtomLine(expected, name, value);
    }
    for (const [name, value, mean, type] of atoms) {
      expected = setAtomLine(
        expected,
        freeformLineKey(name, mean),
        seedLine(value, type),
      );
    }
    expected = sortAtomLines(expected);

    const tl = await TagLib.initialize({ forceWasmType: "emscripten" });
    const fixture = new Uint8Array(await readFile(FIXTURE_PATH.m4a));
    expect(
      freeformAtomsOnDisk(fixture),
      "fixture baseline changed; update FIXTURE_ATOMS deliberately",
    ).toStrictEqual(FIXTURE_ATOMS);

    const file = await tl.open(fixture);
    try {
      const update: Record<string, string[]> = {};
      for (const name of removals) {
        const property = STANDARD_ATOM_PROPERTY[name];
        if (property === undefined) throw new Error(`No property for ${name}`);
        update[property] = [];
        if (name === "trkn") update.totalTracks = [];
        if (name === "disk") update.totalDiscs = [];
      }
      for (const [name, value] of Object.entries(standards)) {
        const property = STANDARD_ATOM_PROPERTY[name];
        if (property === undefined) throw new Error(`No property for ${name}`);
        update[property] = [value];
      }
      if (Object.keys(update).length > 0) file.setProperties(update);
      if (atoms.length > 0) file.setMP4FreeformItems(seedItems(atoms));
      expect(file.save(), "seed save").toStrictEqual(true);
      const bytes = file.getFileBuffer();
      expect(freeformAtomsOnDisk(bytes), "seed").toStrictEqual(expected);
      return { bytes, atoms: expected };
    } finally {
      file.dispose();
    }
  }

  interface ContractCase {
    name: string;
    freeform?: readonly FreeformSeed[];
    standards?: Readonly<Record<string, string>>;
    removals?: readonly string[];
    edit: (file: AudioFile) => void;
    /** Exact full-list changes from the seeded list. */
    delta: AtomDelta;
  }

  const CASES: ContractCase[] = [
    {
      name: "setMP4Item writes an alias-named atom under its own name",
      freeform: [["UPC", "111"]],
      edit: (file) => file.setMP4Item(atom("UPC"), "333"),
      delta: { [freeformLineKey("UPC")]: "333" },
    },
    {
      name: "setMP4Item leaves a sibling spelling of the same field alone",
      freeform: [
        ["BARCODE", "111"],
        ["UPC", "111"],
      ],
      edit: (file) => file.setMP4Item(atom("UPC"), "222"),
      delta: { [freeformLineKey("UPC")]: "222" },
    },
    {
      name: "removeMP4Item removes only the named atom",
      freeform: [
        ["BARCODE", "111"],
        ["UPC", "111"],
      ],
      edit: (file) => file.removeMP4Item(atom("BARCODE")),
      delta: { [freeformLineKey("BARCODE")]: null },
    },
    {
      name: "re-sending getMP4FreeformItems() changes nothing",
      freeform: [
        ["UPC", "111"],
        ["EAN", "222"],
      ],
      edit: (file) => file.setMP4FreeformItems(file.getMP4FreeformItems()),
      delta: {},
    },
    {
      name: "a foreign-namespace atom never touches Apple atoms",
      freeform: [
        ["LABEL", "L"],
        ["ORGANIZATION", "O"],
        ["LABEL", "F", "com.foo"],
      ],
      edit: (file) => file.setMP4Item(atom("LABEL", "com.foo"), "F2"),
      delta: { [freeformLineKey("LABEL", "com.foo")]: "F2" },
    },
    {
      name: "a same-value setMP4Item leaves the other spellings alone",
      freeform: [
        ["UPC", "111"],
        ["EAN", "222"],
      ],
      edit: (file) => file.setMP4Item(atom("UPC"), "111"),
      delta: {},
    },
    {
      name: "setMP4Item of a standard atom keeps an alias-named freeform sibling",
      freeform: [["ALBUM ARTIST", "FF"]],
      edit: (file) => file.setMP4Item("aART", "NEW"),
      delta: { aART: "NEW" },
    },
    {
      name: "removeMP4Item of a standard atom keeps an alias-named freeform sibling",
      freeform: [["ALBUM ARTIST", "FF"]],
      standards: { aART: "AA" },
      edit: (file) => file.removeMP4Item("aART"),
      delta: { aART: null },
    },
    {
      name: "a freeform item write leaves a standard atom's freeform twin alone",
      freeform: [["TITLE", "FFTITLE"]],
      edit: (file) => file.setMP4Item(atom("OTHER"), "o"),
      delta: { [freeformLineKey("OTHER")]: "o" },
    },
    {
      name: "an item write after a property write to the same field keeps both atoms",
      freeform: [["BARCODE", "111"]],
      edit: (file) => {
        file.setProperties({ barcode: ["P"] });
        file.setMP4Item(atom("UPC"), "I");
      },
      delta: {
        [freeformLineKey("BARCODE")]: "P",
        [freeformLineKey("UPC")]: "I",
      },
    },
    {
      name: "setMP4Item of the canonical atom keeps an alias-named sibling",
      freeform: [["UPC", "111"]],
      edit: (file) => file.setMP4Item(atom("BARCODE"), "111"),
      delta: {
        [freeformLineKey("UPC")]: "111",
        [freeformLineKey("BARCODE")]: "111",
      },
    },
    {
      name: "a property write after an item write to the same field wins",
      freeform: [["BARCODE", "111"]],
      edit: (file) => {
        file.setMP4Item(atom("UPC"), "I");
        file.setProperties({ barcode: ["P"] });
      },
      delta: {
        [freeformLineKey("BARCODE")]: "P",
        [freeformLineKey("UPC")]: null,
      },
    },
    {
      name: "an alias item write after a property clear lands on its own atom",
      freeform: [["BARCODE", "111"]],
      edit: (file) => {
        file.setProperties({ barcode: [] });
        file.setMP4Item(atom("UPC"), "u");
      },
      delta: {
        [freeformLineKey("BARCODE")]: null,
        [freeformLineKey("UPC")]: "u",
      },
    },
    {
      name: "an Acoustid property write then its exact atom item write",
      edit: (file) => {
        file.setProperties({ acoustidId: ["old"] });
        file.setMP4Item(atom("Acoustid Id"), "new");
      },
      delta: { [freeformLineKey("Acoustid Id")]: "new" },
    },
    {
      name: "a foreign atom key longer than 64 bytes is kept whole",
      edit: (file) => file.setMP4Item(atom("L".repeat(70)), "long"),
      delta: { [freeformLineKey("L".repeat(70))]: "long" },
    },
    {
      name: "a foreign atom set then removed is gone",
      edit: (file) => {
        file.setMP4Item(atom("TMP_FOREIGN", "org.example"), "x");
        file.removeMP4Item(atom("TMP_FOREIGN", "org.example"));
      },
      delta: {},
    },
    {
      // A PENDING freeform advisory, not an on-disk seed: a plain save folds
      // it into rtng (a 6ubi.22 property fold), which would let a missing
      // rtng hook pass by accident.
      name: "an rtng write drops a pending freeform ITUNESADVISORY",
      edit: (file) => {
        file.setMP4Item(atom("ITUNESADVISORY"), "2");
        file.setMP4Item("rtng", "1");
      },
      delta: { rtng: "1" },
    },
    {
      name: "a list write after an item write replaces the freeform set",
      freeform: [["UPC", "111"]],
      edit: (file) => {
        file.setMP4Item(atom("UPC"), "I");
        file.setMP4FreeformItems(
          seedItems([
            ["UPC", "I"],
            ["EAN", "2"],
          ]),
        );
      },
      delta: {
        [freeformLineKey("UPC")]: "I",
        [freeformLineKey("EAN")]: "2",
      },
    },
    {
      name: "a list write after a property write replaces the freeform set",
      freeform: [["BARCODE", "111"]],
      edit: (file) => {
        file.setProperties({ barcode: ["P"] });
        file.setMP4FreeformItems(seedItems([["EAN", "222"]]));
      },
      delta: {
        [freeformLineKey("BARCODE")]: null,
        [freeformLineKey("EAN")]: "222",
      },
    },
    {
      // Every copy of an updated field is updated (owner rule, 2026-12-16):
      // the freeform TITLE text twin goes, ©nam holds the value.
      name: "a non-empty title property write replaces the freeform TITLE twin",
      freeform: [["TITLE", "FFTITLE"]],
      edit: (file) => file.setProperties({ title: ["T"] }),
      delta: { "©nam": "T", [freeformLineKey("TITLE")]: null },
    },
    {
      name: "a title property clear deletes the freeform TITLE twin",
      freeform: [["TITLE", "FFTITLE"]],
      edit: (file) => file.setProperties({ title: [] }),
      delta: { "©nam": null, [freeformLineKey("TITLE")]: null },
    },
    {
      // A bare number keeps the file's total on every write surface (owner,
      // 2026-12-16; src/capi/taglib_pair_totals.h).
      name: "a trackNumber property write replaces the TRACKNUMBER twin",
      freeform: [["TRACKNUMBER", "tw"]],
      standards: { trkn: "1/10" },
      edit: (file) => file.setProperties({ trackNumber: ["7"] }),
      delta: { trkn: "7/10", [freeformLineKey("TRACKNUMBER")]: null },
    },
    {
      name: "an artist property write replaces the ARTIST twin",
      freeform: [["ARTIST", "tw"]],
      edit: (file) => file.setProperties({ artist: ["A"] }),
      delta: { "©ART": "A", [freeformLineKey("ARTIST")]: null },
    },
    {
      name: "a MUSICBRAINZ_TRACKID separator variant is a different atom",
      freeform: [["MUSICBRAINZ_TRACKID", "old"]],
      edit: (file) => file.setMP4Item(atom("MusicBrainz Track Id"), "new"),
      delta: { [freeformLineKey("MusicBrainz Track Id")]: "new" },
    },
    {
      name: "a pair then a total write keeps the numerator",
      edit: (file) => {
        file.setMP4Item("trkn", "5/10");
        file.setProperties({ totalTracks: ["12"] });
      },
      delta: { trkn: "5/12" },
    },
    {
      name: "a pair removal then a total write stores 0/total",
      edit: (file) => {
        file.removeMP4Item("trkn");
        file.setProperties({ totalTracks: ["12"] });
      },
      delta: { trkn: "0/12" },
    },
    {
      // Main dropped the total here, because its setProperties replaced the
      // whole map; on a live handle every property write is an edit, and one
      // rule holds for all of them (owner, 2026-12-16).
      name: "a pair then a number-only property write keeps the total",
      edit: (file) => {
        file.setMP4Item("trkn", "5/10");
        file.setProperties({ trackNumber: ["7"] });
      },
      delta: { trkn: "7/10" },
    },
    {
      name: "a pair then a total clear drops the total",
      edit: (file) => {
        file.setMP4Item("trkn", "5/10");
        file.setProperties({ totalTracks: [] });
      },
      delta: { trkn: "5/0" },
    },
    {
      name: "an integer UPC atom survives its field's property write",
      freeform: [["UPC", 7, APPLE, 21]],
      edit: (file) => file.setProperties({ barcode: ["P"] }),
      delta: {
        [freeformLineKey("UPC")]: "#7",
        [freeformLineKey("BARCODE")]: "P",
      },
    },
    {
      name: "a typed BARCODE atom survives a barcode clear",
      freeform: [["BARCODE", 7, APPLE, 21]],
      edit: (file) => file.setProperties({ barcode: [] }),
      delta: { [freeformLineKey("BARCODE")]: "#7" },
    },
    {
      name: "a typed TITLE atom survives a title clear",
      freeform: [["TITLE", 7, APPLE, 21]],
      edit: (file) => file.setProperties({ title: [] }),
      delta: { "©nam": null, [freeformLineKey("TITLE")]: "#7" },
    },
    {
      name: "a typed TITLE atom survives a title property write",
      freeform: [["TITLE", 5, APPLE, 21]],
      edit: (file) => file.setProperties({ title: ["PT"] }),
      delta: { "©nam": "PT", [freeformLineKey("TITLE")]: "#5" },
    },
    {
      name: "a typed TITLE atom survives a title write then clear",
      freeform: [["TITLE", 5, APPLE, 21]],
      edit: (file) => {
        file.setProperties({ title: ["PT"] });
        file.setProperties({ title: [] });
      },
      delta: { "©nam": null, [freeformLineKey("TITLE")]: "#5" },
    },
    {
      name: "a typed ARTIST atom survives a typed setter clear",
      freeform: [["ARTIST", 6, APPLE, 21]],
      edit: (file) => {
        file.setProperties({ artist: ["PA"] });
        file.tag().setArtist("");
      },
      delta: { "©ART": null, [freeformLineKey("ARTIST")]: "#6" },
    },
    {
      name: "a typed TITLE atom survives a title write after a list write",
      freeform: [["TITLE", 5, APPLE, 21]],
      edit: (file) => {
        file.setMP4FreeformItems([
          { mean: APPLE, name: "TITLE", type: "integer", value: 8 },
        ]);
        file.setProperties({ title: ["PT"] });
      },
      delta: { "©nam": "PT", [freeformLineKey("TITLE")]: "#8" },
    },
    {
      // A tag() setter is a property edit: its clear removes every copy.
      name: "a typed title clear removes the freeform TITLE twin",
      freeform: [["TITLE", "tw"]],
      edit: (file) => file.tag().setTitle(""),
      delta: { "©nam": null, [freeformLineKey("TITLE")]: null },
    },
    {
      name: "a typed track clear removes the TRACKNUMBER twin",
      freeform: [["TRACKNUMBER", "tw"]],
      edit: (file) => file.tag().setTrack(0),
      delta: { trkn: null, [freeformLineKey("TRACKNUMBER")]: null },
    },
    {
      name: "a typed year clear removes the DATE twin",
      freeform: [["DATE", "tw"]],
      edit: (file) => file.tag().setYear(0),
      delta: { "©day": null, [freeformLineKey("DATE")]: null },
    },
    {
      name: "a typed comment clear uses the full-map clear",
      freeform: [["COMMENT", "tw"]],
      edit: (file) => file.tag().setComment(""),
      delta: {
        "©cmt": null,
        [freeformLineKey("COMMENT")]: null,
      },
    },
    {
      name: "an item write of the cprt atom",
      edit: (file) => file.setMP4Item("cprt", "©2020 Example"),
      delta: { cprt: "©2020 Example" },
    },
    {
      name: "an item write of the lyrics atom",
      edit: (file) => file.setMP4Item("©lyr", "NEW"),
      delta: { "©lyr": "NEW" },
    },
    {
      name: "properties() written back leaves a lone alias atom as it is",
      freeform: [["UPC", "222"]],
      edit: (file) => {
        file.setMP4Item(atom("UPC"), "I");
        file.setProperties(file.properties());
      },
      delta: { [freeformLineKey("UPC")]: "I" },
    },
    {
      name: "properties() written back keeps both of two differing atoms",
      freeform: [
        ["BARCODE", "111"],
        ["UPC", "222"],
      ],
      edit: (file) => {
        file.setMP4Item(atom("UPC"), "I");
        file.setProperties(file.properties());
      },
      delta: { [freeformLineKey("UPC")]: "I" },
    },
  ];

  /**
   * Remaining `taglib-6ubi.22` exclusions, out of the item API's scope:
   * `tag()`/`properties()` twin-only reads (a freeform twin answering for a
   * standard atom it does not own) and a staged total followed by a
   * property-map number clear (WASI folds it to `0/total`; Emscripten removes
   * the pair). The data-loss classes — plain-save canonicalization, the
   * full-map folds and the Emscripten data-less `©nam` — are fixed by the
   * written-fields delta and asserted below. The property-based alphabet never
   * performs the remaining two; the I5 case is skipped on WASI below.
   */
  const KNOWN_6UBI_22: Readonly<Record<string, true>> = {
    "staged total + property-map number clear": true,
  };

  /** Restored main cases the live branch still fails, by the slice that fixes each. */
  const KNOWN_RED_CASES: Readonly<Record<string, string>> = {};

  for (const backend of BACKENDS) {
    for (const contractCase of CASES) {
      const {
        name,
        freeform = [],
        standards = {},
        removals = [],
        edit,
        delta,
      } = contractCase;
      const red = KNOWN_RED_CASES[name];
      (red ? it.fails : it)(
        `[${backend}] exact-atom contract: ${name}${red ? ` [${red}]` : ""}`,
        async () => {
          const seed = await seeded(freeform, standards, removals);
          const tl = await TagLib.initialize({ forceWasmType: backend });
          const file = await tl.open(seed.bytes);
          try {
            edit(file);
            expect(file.save(), `${backend}: save`).toStrictEqual(true);
            expect(
              freeformAtomsOnDisk(file.getFileBuffer()),
              `${backend}: the saved atom list`,
            ).toStrictEqual(withDelta(seed.atoms, delta));
          } finally {
            file.dispose();
          }
        },
      );
    }
  }

  /** A fixture opened fresh on `backend`, for the standalone cases below. */
  async function openFixture(
    backend: (typeof BACKENDS)[number],
  ): Promise<AudioFile> {
    const tl = await TagLib.initialize({ forceWasmType: backend });
    return tl.open(new Uint8Array(await readFile(FIXTURE_PATH.m4a)));
  }

  for (const backend of BACKENDS) {
    it(`[${backend}] exact-atom contract: an item edit and removal survive two saves`, async () => {
      const file = await openFixture(backend);
      let edited: Uint8Array;
      try {
        file.setMP4Item(atom("UPC"), "1");
        expect(file.save(), `${backend}: first save`).toStrictEqual(true);
        expect(file.save(), `${backend}: second save`).toStrictEqual(true);
        edited = file.getFileBuffer();
      } finally {
        file.dispose();
      }

      const tl = await TagLib.initialize({ forceWasmType: backend });
      const reopened = await tl.open(edited);
      let removed: Uint8Array;
      try {
        expect(
          reopened.getMP4Item(atom("UPC")),
          `${backend}: the second save lost the item`,
        ).toStrictEqual("1");
        reopened.removeMP4Item(atom("UPC"));
        reopened.save();
        reopened.save();
        removed = reopened.getFileBuffer();
      } finally {
        reopened.dispose();
      }

      const cleared = await tl.open(removed);
      try {
        expect(
          cleared.getMP4Item(atom("UPC")),
          `${backend}: the removal did not survive a second save`,
        ).toBeUndefined();
      } finally {
        cleared.dispose();
      }
    });

    it(`[${backend}] exact-atom contract: tag().setTrack preserves the pair denominator`, async () => {
      const file = await openFixture(backend);
      try {
        file.setMP4Item("trkn", "5/10");
        file.tag().setTrack(7);
        expect(
          file.getMP4Item("trkn"),
          `${backend}: the typed setter lost the total`,
        ).toStrictEqual("7/10");
        file.save();
        expect(
          freeformAtomsOnDisk(file.getFileBuffer()),
          `${backend}: the saved pair`,
        ).toStrictEqual(withDelta(FIXTURE_ATOMS, { trkn: "7/10" }));
      } finally {
        file.dispose();
      }

      const other = await openFixture(backend);
      try {
        // The property surface keeps the total too (owner, 2026-12-16).
        other.setMP4Item("trkn", "5/10");
        other.setProperties({ trackNumber: ["7"] });
        expect(
          other.getMP4Item("trkn"),
          `${backend}: a number-only property write lost the total`,
        ).toStrictEqual("7/10");
        other.save();
        expect(
          freeformAtomsOnDisk(other.getFileBuffer()),
          `${backend}: a number-only property write keeps the total`,
        ).toStrictEqual(withDelta(FIXTURE_ATOMS, { trkn: "7/10" }));
      } finally {
        other.dispose();
      }
    });

    it(`[${backend}] exact-atom contract: typed standard atoms through setMP4Item`, async () => {
      const file = await openFixture(backend);
      let bytes: Uint8Array;
      try {
        file.setMP4Item("trkn", "5/12");
        file.setMP4Item("cpil", "1");
        file.setMP4Item("tmpo", "120");
        file.save();
        bytes = file.getFileBuffer();
        expect(
          freeformAtomsOnDisk(bytes),
          `${backend}: the saved typed atoms`,
        ).toStrictEqual(
          withDelta(FIXTURE_ATOMS, {
            trkn: "5/12",
            cpil: "1",
            tmpo: "120",
          }),
        );
      } finally {
        file.dispose();
      }

      const tl = await TagLib.initialize({ forceWasmType: backend });
      const reopened = await tl.open(bytes);
      try {
        expect(reopened.getMP4Item("trkn")).toStrictEqual("5/12");
        expect(reopened.getMP4Item("cpil")).toStrictEqual("1");
        expect(reopened.getMP4Item("tmpo")).toStrictEqual("120");
      } finally {
        reopened.dispose();
      }
    });

    it(`[${backend}] exact-atom contract: a pending BPM item edit reads normalized before save`, async () => {
      const file = await openFixture(backend);
      try {
        file.setMP4Item("tmpo", "120.5");
        expect(file.getMP4Item("tmpo"), "BPM normalized").toStrictEqual("120");
      } finally {
        file.dispose();
      }
    });

    // taglib-6ubi.6: a boolean atom maps "true" to 1; storing it as text made
    // TagLib render 0, silently inverting the flag.
    it(`[${backend}] exact-atom contract: a pending boolean item edit maps "true" to 1`, async () => {
      const file = await openFixture(backend);
      try {
        file.setMP4Item("cpil", "true");
        expect(file.getMP4Item("cpil"), "bool normalized").toStrictEqual("1");
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] exact-atom contract: pending item edits read normalized before save`, async () => {
      const file = await openFixture(backend);
      try {
        file.setMP4Item("trkn", "07/09");
        expect(file.getMP4Item("trkn"), "pair normalized").toStrictEqual("7/9");
        file.setMP4Item("disk", "5/0");
        expect(file.getMP4Item("disk"), "zero total dropped").toStrictEqual(
          "5",
        );
        file.setMP4Item("©nam", "Pending Title");
        expect(file.tag().title, "the typed title").toStrictEqual(
          "Pending Title",
        );
        file.setMP4Item("trkn", "5/10");
        expect(file.tag().track, "the typed track").toStrictEqual(5);
        file.removeMP4Item("©nam");
        expect(file.tag().title, "a pending removal").toStrictEqual("");
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] exact-atom contract: a pending item edit reads through the property surface`, async () => {
      const file = await openFixture(backend);
      try {
        file.setMP4Item("tmpo", "120");
        expect(
          file.getProperty("BPM"),
          `${backend}: a newly created atom's property`,
        ).toStrictEqual(["120"]);
        file.setMP4Item("©day", "2021-05");
        expect(
          file.getProperty("DATE"),
          `${backend}: a pending date edit`,
        ).toStrictEqual(["2021-05"]);
        expect(file.tag().year, `${backend}: the year mirror`).toStrictEqual(
          2021,
        );
      } finally {
        file.dispose();
      }
    });

    // The WASI read projection resolves pending alias spellings through the
    // same READ_ALIASES table the snapshot overlay used. Emscripten's public
    // property read does not resolve the pending alias spelling (measured),
    // so its user-facing alias coverage lives in tests/read-aliases.test.ts
    // and tests/mp4-atom-property-map.test.ts.
    it("[wasi] exact-atom contract: a pending alias atom edit reads through its field", async () => {
      const seed = await seeded([["UPC", "111"]]);
      const tl = await TagLib.initialize({ forceWasmType: "wasi" });
      const file = await tl.open(seed.bytes);
      try {
        file.setMP4Item(atom("UPC"), "I");
        expect(file.getProperty("BARCODE"), "the alias spelling").toStrictEqual(
          ["I"],
        );
      } finally {
        file.dispose();
      }
    });

    it("[wasi] exact-atom contract: a pending alias edit does not beat the canonical spelling", async () => {
      const seed = await seeded([
        ["BARCODE", "111"],
        ["UPC", "222"],
      ]);
      const tl = await TagLib.initialize({ forceWasmType: "wasi" });
      const file = await tl.open(seed.bytes);
      try {
        file.setMP4Item(atom("UPC"), "I");
        expect(
          file.properties()["barcode"],
          "the canonical spelling lost the slot",
        ).toStrictEqual(["111"]);
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] exact-atom contract: a property write deletes text twins but not typed atoms`, async () => {
      const seed = await seeded([
        ["TITLE", "tw"],
        ["UPC", 7, APPLE, 21],
      ]);
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(seed.bytes);
      try {
        file.setProperties({ title: [] });
        const items = file.getMP4FreeformItems();
        expect(
          items.some((item) => item.name === "TITLE"),
          `${backend}: the cleared text twin is still in the list`,
        ).toStrictEqual(false);
        expect(
          items
            .filter((item) => item.name === "UPC")
            .map((item) => ({ type: item.type, value: item.value })),
          `${backend}: the typed atom was hidden`,
        ).toStrictEqual([{ type: "integer", value: 7 }]);
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] exact-atom contract: an unrelated edit keeps a twin-only tag() read`, async () => {
      const seed = await seeded([["ARTIST", "y"]], {}, ["©ART"]);
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(seed.bytes);
      try {
        // Both backends read the native ©ART atom, so a lone freeform ARTIST
        // twin provisions nothing (main's WASI read the twin through its
        // snapshot). The rule under test is that the read source does not
        // switch.
        const fresh = file.tag().artist;
        file.setMP4Item(atom("UPC"), "1");
        expect(
          file.tag().artist,
          `${backend}: an unrelated edit changed the read source`,
        ).toStrictEqual(fresh);
        file.save();
        const reopened = await tl.open(file.getFileBuffer());
        try {
          expect(
            reopened.tag().artist,
            `${backend}: pre-save read != reopen`,
          ).toStrictEqual(fresh);
        } finally {
          reopened.dispose();
        }
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] exact-atom contract: a property write drops an alias spelling it skips`, async () => {
      const seed = await seeded([["ALBUM ARTIST", "x"]], { aART: "AA" });
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(seed.bytes);
      try {
        file.setProperties({ albumArtist: ["AA3"] });
        expect(
          file.getMP4Item(atom("ALBUM ARTIST")),
          `${backend}: the skipped alias answered the item read`,
        ).toBeUndefined();
        expect(
          file
            .getMP4FreeformItems()
            .some((item) => item.name === "ALBUM ARTIST"),
          `${backend}: the skipped alias stayed in the effective list`,
        ).toStrictEqual(false);
        file.save();
        expect(
          freeformAtomsOnDisk(file.getFileBuffer()),
          `${backend}: the saved atom list`,
        ).toStrictEqual(
          withDelta(seed.atoms, {
            aART: "AA3",
            [freeformLineKey("ALBUM ARTIST")]: null,
          }),
        );
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] exact-atom contract: a tag() title setter applies after an item edit`, async () => {
      const file = await openFixture(backend);
      try {
        file.setMP4Item("©nam", "Item Title");
        file.tag().setTitle("Tag Title");
        file.save();
        expect(
          freeformAtomsOnDisk(file.getFileBuffer()),
          `${backend}: the typed title did not land last`,
        ).toStrictEqual(withDelta(FIXTURE_ATOMS, { "©nam": "Tag Title" }));
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] exact-atom contract: a tag() track setter applies after an item edit and keeps the total`, async () => {
      const file = await openFixture(backend);
      try {
        file.setMP4Item("trkn", "5/10");
        file.tag().setTrack(7);
        file.save();
        expect(
          freeformAtomsOnDisk(file.getFileBuffer()),
          `${backend}: the typed track did not land last`,
        ).toStrictEqual(withDelta(FIXTURE_ATOMS, { trkn: "7/10" }));
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] exact-atom contract: rtng is the native advisory byte`, async () => {
      const file = await openFixture(backend);
      let bytes: Uint8Array;
      try {
        file.setMP4Item("rtng", "2");
        expect(file.getMP4Item("rtng"), "the live byte").toStrictEqual("2");
        expect(
          file.getProperty("ITUNESADVISORY"),
          "the property surface mirror",
        ).toStrictEqual(["2"]);
        file.save();
        bytes = file.getFileBuffer();
      } finally {
        file.dispose();
      }

      const tl = await TagLib.initialize({ forceWasmType: backend });
      const reopened = await tl.open(bytes);
      let cleared: Uint8Array;
      try {
        expect(reopened.getMP4Item("rtng")).toStrictEqual("2");
        expect(reopened.getProperty("ITUNESADVISORY")).toStrictEqual(["2"]);
        reopened.removeMP4Item("rtng");
        reopened.save();
        cleared = reopened.getFileBuffer();
      } finally {
        reopened.dispose();
      }

      const gone = await tl.open(cleared);
      try {
        expect(gone.getMP4Item("rtng")).toBeUndefined();
        expect(gone.getProperty("ITUNESADVISORY")).toBeUndefined();
      } finally {
        gone.dispose();
      }
    });

    it(`[${backend}] exact-atom contract: an rtng write drops a freeform ITUNESADVISORY`, async () => {
      const seed = await seeded([["ITUNESADVISORY", "2"]]);
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(seed.bytes);
      try {
        file.setMP4Item("rtng", "1");
        file.save();
        expect(
          freeformAtomsOnDisk(file.getFileBuffer()),
          `${backend}: the advisory left the freeform atom behind`,
        ).toStrictEqual(
          withDelta(seed.atoms, {
            rtng: "1",
            [freeformLineKey("ITUNESADVISORY")]: null,
          }),
        );
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] exact-atom contract: getMP4Item("rtng") reads the native byte`, async () => {
      const seed = await seeded([["ITUNESADVISORY", "2"]]);
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(seed.bytes);
      try {
        expect(
          file.getMP4Item("rtng"),
          `${backend}: a freeform property slot answered for rtng`,
        ).toBeUndefined();
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] exact-atom contract: getLyrics sees a ©lyr item edit`, async () => {
      const file = await openFixture(backend);
      let bytes: Uint8Array;
      try {
        file.setMP4Item("©lyr", "NEW");
        expect(
          file.getLyrics().map((lyric) => lyric.text),
          `${backend}: the pending lyric`,
        ).toStrictEqual(["NEW"]);
        file.setLyrics(file.getLyrics());
        file.save();
        bytes = file.getFileBuffer();
      } finally {
        file.dispose();
      }

      const tl = await TagLib.initialize({ forceWasmType: backend });
      const reopened = await tl.open(bytes);
      try {
        expect(
          reopened.getLyrics().map((lyric) => lyric.text),
          `${backend}: the written-back lyric`,
        ).toStrictEqual(["NEW"]);
      } finally {
        reopened.dispose();
      }
    });

    it(`[${backend}] exact-atom contract: setRating mirrors the RATING atom`, async () => {
      // 0.8 and 1e-7 separate %.6g from %f/to_string (0.800000/0.000000); the
      // 1/3 case is the value where both formats happen to agree.
      const cases: Array<[input: number, saved: string]> = [
        [1 / 3, "0.333333"],
        [0.8, "0.8"],
        [1e-7, "1e-07"],
      ];
      for (const [input, saved] of cases) {
        const file = await openFixture(backend);
        try {
          file.setRating(input);
          expect(
            file.getMP4FreeformItems().find((item) => item.name === "RATING")
              ?.value,
            `${backend}: the %.6g rating atom for ${input}`,
          ).toStrictEqual(saved);
          expect(
            file.getRatings()[0]?.rating,
            `${backend}: getRatings for ${input}`,
          ).toStrictEqual(Number(saved));
          file.save();
          expect(
            freeformAtomsOnDisk(file.getFileBuffer()),
            `${backend}: the saved rating for ${input}`,
          ).toStrictEqual(
            withDelta(FIXTURE_ATOMS, {
              [freeformLineKey("RATING")]: saved,
            }),
          );
        } finally {
          file.dispose();
        }
      }
    });

    it(`[${backend}] exact-atom contract: setRating then removeMP4Item(RATING) clears it`, async () => {
      const file = await openFixture(backend);
      try {
        file.setRating(0.8);
        file.removeMP4Item("----:com.apple.iTunes:RATING");
        expect(
          file.getRatings(),
          `${backend}: getRatings still sees the removed rating`,
        ).toStrictEqual([]);
        file.save();
        expect(
          freeformAtomsOnDisk(file.getFileBuffer()),
          `${backend}: the removed rating came back on save`,
        ).toStrictEqual(FIXTURE_ATOMS);
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] exact-atom contract: a RATING item write drives getRatings`, async () => {
      const file = await openFixture(backend);
      try {
        file.setMP4Item("----:com.apple.iTunes:RATING", "0.5");
        expect(
          file.getRatings()[0]?.rating,
          `${backend}: setMP4Item did not update getRatings`,
        ).toStrictEqual(0.5);
        file.removeMP4Item("----:com.apple.iTunes:RATING");
        expect(
          file.getRatings(),
          `${backend}: removeMP4Item did not clear getRatings`,
        ).toStrictEqual([]);
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] exact-atom contract: a freeform list write drives getRatings`, async () => {
      const file = await openFixture(backend);
      try {
        file.setMP4FreeformItems([
          {
            mean: APPLE,
            name: "RATING",
            type: "utf8" as const,
            value: "0.5",
          },
        ]);
        expect(
          file.getRatings()[0]?.rating,
          `${backend}: a list write did not update getRatings`,
        ).toStrictEqual(0.5);
        file.setMP4FreeformItems([]);
        expect(
          file.getRatings(),
          `${backend}: a list removal did not clear getRatings`,
        ).toStrictEqual([]);
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] exact-atom contract: a present standard atom still reads`, async () => {
      const file = await openFixture(backend);
      try {
        expect(file.getMP4Item("©nam")).toStrictEqual("Kiss");
        expect(file.getMP4Item("trkn")).toStrictEqual("1");
        expect(file.getMP4Item("©gen")).toStrictEqual("Pop");
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] exact-atom contract: getMP4Item of an absent atom is undefined`, async () => {
      const seed = await seeded([["BARCODE", "111"]]);
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(seed.bytes);
      try {
        expect(
          file.getMP4Item(atom("UPC")),
          `${backend}: an absent atom answered from a sibling's field`,
        ).toBeUndefined();
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] exact-atom contract: getMP4Item reads the named atom, not its field`, async () => {
      const cases: Array<{
        seed: FreeformSeed[];
        barcode: string | undefined;
        upc: string | undefined;
      }> = [
        { seed: [["BARCODE", "111"]], barcode: "111", upc: undefined },
        {
          seed: [
            ["BARCODE", "111"],
            ["UPC", "222"],
          ],
          barcode: "111",
          upc: "222",
        },
        { seed: [["UPC", "222"]], barcode: undefined, upc: "222" },
      ];
      for (const { seed: freeform, barcode, upc } of cases) {
        const seed = await seeded(freeform);
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const file = await tl.open(seed.bytes);
        try {
          const label = `${backend}: ${JSON.stringify(freeform)}`;
          expect(file.getMP4Item(atom("BARCODE")), label).toStrictEqual(
            barcode,
          );
          expect(file.getMP4Item(atom("UPC")), label).toStrictEqual(upc);
        } finally {
          file.dispose();
        }
      }
    });

    it(`[${backend}] exact-atom contract: mapped typed atoms read the property form`, async () => {
      const file = await openFixture(backend);
      let bytes: Uint8Array;
      try {
        file.setMP4Item("tvsn", "3");
        expect(
          file.getMP4Item("tvsn"),
          `${backend}: a pending UInt atom read`,
        ).toStrictEqual("3");
        file.setMP4Item("pgap", "1");
        expect(
          file.getMP4Item("pgap"),
          `${backend}: a pending Bool atom read`,
        ).toStrictEqual("1");
        file.save();
        bytes = file.getFileBuffer();
        expect(
          freeformAtomsOnDisk(bytes),
          `${backend}: the saved typed standards`,
        ).toStrictEqual(withDelta(FIXTURE_ATOMS, { tvsn: "3", pgap: "1" }));
      } finally {
        file.dispose();
      }

      const tl = await TagLib.initialize({ forceWasmType: backend });
      const reopened = await tl.open(bytes);
      try {
        expect(
          reopened.getMP4Item("tvsn"),
          `${backend}: a reopened UInt atom read`,
        ).toStrictEqual("3");
        expect(
          reopened.getMP4Item("pgap"),
          `${backend}: a reopened Bool atom read`,
        ).toStrictEqual("1");
      } finally {
        reopened.dispose();
      }
    });

    it(`[${backend}] exact-atom contract: standard reads require the exact atom`, async () => {
      const seed = await seeded(
        [
          ["TITLE", "FFTITLE"],
          ["TRACKNUMBER", "FFTRACK"],
        ],
        {},
        ["©nam", "trkn"],
      );
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(seed.bytes);
      try {
        expect(
          file.getMP4Item("©nam"),
          `${backend}: a twin fed the standard atom read`,
        ).toBeUndefined();
        expect(
          file.getMP4Item("trkn"),
          `${backend}: a TRACKNUMBER twin fed the pair read`,
        ).toBeUndefined();
        expect(file.getMP4Item(atom("TITLE"))).toStrictEqual("FFTITLE");
        expect(file.getMP4Item(atom("TRACKNUMBER"))).toStrictEqual("FFTRACK");
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] exact-atom contract: a rejected covr removal keeps the artwork`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const seed = await openFixture(backend);
      let seeded: Uint8Array;
      try {
        seed.addPicture(TEST_PICTURES.frontCover);
        expect(seed.save()).toStrictEqual(true);
        seeded = seed.getFileBuffer();
      } finally {
        seed.dispose();
      }
      const file = await tl.open(seeded);
      let saved: Uint8Array;
      try {
        expect(() => file.removeMP4Item("covr")).toThrow(
          withCode("INVALID_ARGUMENT"),
        );
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const reopened = await tl.open(saved);
      try {
        expect(
          reopened.getPictures().map((p) => [...p.data]),
          `${backend}: the rejected removal lost the artwork`,
        ).toStrictEqual([[...TEST_PICTURES.frontCover.data]]);
      } finally {
        reopened.dispose();
      }
    });

    it(`[${backend}] exact-atom contract: complex atom keys are rejected`, async () => {
      const file = await openFixture(backend);
      try {
        for (const key of ["covr", "stem", "chpl"]) {
          expect(() => file.setMP4Item(key, "x"), `set ${key}`).toThrow(
            withCode("INVALID_ARGUMENT"),
          );
          expect(() => file.getMP4Item(key), `get ${key}`).toThrow(
            withCode("INVALID_ARGUMENT"),
          );
          expect(() => file.removeMP4Item(key), `remove ${key}`).toThrow(
            withCode("INVALID_ARGUMENT"),
          );
        }
      } finally {
        file.dispose();
      }
    });
  }

  /**
   * Task 3 regression coverage: the staged-total decision, the captured-name
   * rule, the rating channel precedence, and the WASI accessor/save contract.
   */
  for (const backend of BACKENDS) {
    it(`[${backend}] exact-atom contract: a staged total plus a typed track clear leaves no pair`, async () => {
      const file = await openFixture(backend);
      try {
        file.setProperties({ trackNumber: ["5"], totalTracks: ["12"] });
        file.tag().setTrack(0);
        expect(file.save(), `${backend}: save`).toStrictEqual(true);
        expect(
          freeformAtomsOnDisk(file.getFileBuffer()),
          `${backend}: the clear left a 0/total pair behind`,
        ).toStrictEqual(withDelta(FIXTURE_ATOMS, { trkn: null }));
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] exact-atom contract: a mood property write lands on the captured Mood atom`, async () => {
      const seed = await seeded([["Mood", "happy"]]);
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(seed.bytes);
      try {
        file.setProperties({ mood: ["sad"] });
        expect(
          file
            .getMP4FreeformItems()
            .filter((item) => item.name === "Mood")
            .map((item) => item.value),
          `${backend}: the pending read lost the captured atom name`,
        ).toStrictEqual(["sad"]);
        file.save();
        expect(
          freeformAtomsOnDisk(file.getFileBuffer()),
          `${backend}: the property write did not use the captured atom name`,
        ).toStrictEqual(
          withDelta(seed.atoms, { [freeformLineKey("Mood")]: "sad" }),
        );
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] exact-atom contract: a typed clear reads the atom as absent`, async () => {
      const file = await openFixture(backend);
      try {
        file.tag().setTitle("");
        expect(
          file.getMP4Item("©nam"),
          `${backend}: the cleared standard atom still answered`,
        ).toBeUndefined();
        expect(file.tag().title).toStrictEqual("");
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] exact-atom contract: a RATING property write beats a dirty ratings channel`, async () => {
      const file = await openFixture(backend);
      try {
        file.setRating(0.2);
        file.setProperties({ RATING: ["0.8"] });
        file.save();
        expect(
          freeformAtomsOnDisk(file.getFileBuffer()),
          `${backend}: the stale ratings channel overrode the property write`,
        ).toStrictEqual(
          withDelta(FIXTURE_ATOMS, {
            [freeformLineKey("RATING")]: "0.8",
          }),
        );
      } finally {
        file.dispose();
      }
    });
  }

  for (const backend of BACKENDS) {
    it(`[${backend}] exact-atom contract: a typed alias survives a property set then clear`, async () => {
      const seed = await seeded([["UPC", 7, APPLE, 21]]);
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(seed.bytes);
      try {
        file.setProperties({ barcode: ["P"] });
        expect(
          file
            .getMP4FreeformItems()
            .filter((item) => item.name === "UPC")
            .map((item) => ({ name: item.name, type: item.type })),
          `${backend}: the property set rewrote the typed atom`,
        ).toStrictEqual([{ name: "UPC", type: "integer" }]);
        file.setProperties({ barcode: [] });
        expect(
          file.getMP4FreeformItems().map((item) => ({
            name: item.name,
            type: item.type,
            value: item.value,
          })),
          `${backend}: the clear lost the typed atom before saving`,
        ).toStrictEqual([{ name: "UPC", type: "integer", value: 7 }]);
        file.save();
        expect(
          freeformAtomsOnDisk(file.getFileBuffer()),
          `${backend}: the typed alias was deleted`,
        ).toStrictEqual(seed.atoms);
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] exact-atom contract: removeProperty and setProperties clear preserve a typed MusicBrainz Track Id twin`, async () => {
      const seed = await seeded([["MusicBrainz Track Id", 7, APPLE, 21]]);
      for (const via of ["removeProperty", "setProperties"] as const) {
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const file = await tl.open(seed.bytes);
        try {
          if (via === "removeProperty") {
            file.removeProperty("MUSICBRAINZ_TRACKID");
          } else {
            file.setProperties({ MUSICBRAINZ_TRACKID: [] });
          }
          expect(
            file
              .getMP4FreeformItems()
              .filter((item) => item.name === "MusicBrainz Track Id")
              .map((item) => ({ type: item.type, value: item.value })),
            `${backend}: ${via} dropped the typed twin before saving`,
          ).toStrictEqual([{ type: "integer", value: 7 }]);
          file.save();
          expect(
            freeformAtomsOnDisk(file.getFileBuffer()),
            `${backend}: ${via} deleted the typed twin on disk`,
          ).toStrictEqual(seed.atoms);
        } finally {
          file.dispose();
        }
      }
    });

    it(`[${backend}] exact-atom contract: typed setters and lyrics invent no freeform atoms`, async () => {
      const file = await openFixture(backend);
      let bytes: Uint8Array;
      try {
        file.tag().setYear(1999);
        file.tag().setTrack(3);
        file.setLyrics([{ text: "S", description: "", language: "" }]);
        const names = file
          .getMP4FreeformItems()
          .map((item) => item.name)
          .filter((name) => ["year", "track", "LYRICS"].includes(name));
        expect(
          names,
          `${backend}: a fake freeform atom is in the pre-save list`,
        ).toStrictEqual([]);
        file.setMP4FreeformItems(file.getMP4FreeformItems());
        file.save();
        bytes = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const reopened = await tl.open(bytes);
      try {
        const fake = reopened
          .getMP4FreeformItems()
          .map((item) => item.name)
          .filter((name) => ["year", "track", "LYRICS"].includes(name));
        expect(fake, `${backend}: a fake atom was saved`).toStrictEqual([]);
        expect(reopened.tag().year).toStrictEqual(1999);
        expect(reopened.tag().track).toStrictEqual(3);
        expect(reopened.getLyrics().map((lyric) => lyric.text)).toStrictEqual([
          "S",
        ]);
      } finally {
        reopened.dispose();
      }
    });

    it(`[${backend}] exact-atom contract: a foreign same-name atom cannot delete a typed Apple atom`, async () => {
      const seed = await seeded([
        ["FOO", 7, APPLE, 21],
        ["FOO", "f", "com.foo"],
      ]);
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(seed.bytes);
      try {
        file.setProperties({ FOO: [] });
        file.save();
        expect(
          freeformAtomsOnDisk(file.getFileBuffer()),
          `${backend}: the foreign atom took the Apple typed atom with it`,
        ).toStrictEqual(seed.atoms);
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] exact-atom contract: a property write after an item write removes the overwritten typed atom`, async () => {
      const seed = await seeded([["UPC", 7, APPLE, 21]]);
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(seed.bytes);
      try {
        file.setMP4Item(atom("UPC"), "111");
        file.setProperties({ barcode: ["P"] });
        file.save();
        expect(
          freeformAtomsOnDisk(file.getFileBuffer()),
          `${backend}: the overwritten typed atom came back`,
        ).toStrictEqual(
          withDelta(seed.atoms, {
            [freeformLineKey("UPC")]: null,
            [freeformLineKey("BARCODE")]: "P",
          }),
        );
      } finally {
        file.dispose();
      }
    });
  }

  it(`[emscripten] exact-atom contract: a staged total plus a property-map number clear leaves no pair`, async () => {
    const file = await openFixture("emscripten");
    try {
      file.setProperties({ totalTracks: ["12"] });
      file.setProperties({ trackNumber: [] });
      file.save();
      expect(
        freeformAtomsOnDisk(file.getFileBuffer()),
        "the staged total survived the number clear",
      ).toStrictEqual(withDelta(FIXTURE_ATOMS, { trkn: null }));
    } finally {
      file.dispose();
    }
  });

  if (KNOWN_6UBI_22["staged total + property-map number clear"]) {
    it.skip("[wasi] exact-atom contract: a staged total plus a property-map number clear (taglib-6ubi.22)", () => {
      // Pre-existing: WASI folds the staged total back as 0/12.
    });
  }

  // -----------------------------------------------------------------------
  // taglib-6ubi.22 data-loss classes. `freeformAtomsOnDisk` is the oracle
  // (cross-checked with exiftool); every case asserts the FULL atom list, so
  // a standard atom the save invents appears in the failure too.
  // -----------------------------------------------------------------------
  for (const backend of BACKENDS) {
    it(`[${backend}] exact-atom contract: a full list write keeps atoms collect cannot split`, async () => {
      // The public list API rejects an empty mean/name, but a real file can
      // carry them, so seed them into the ilst bytes directly. The full-list
      // write must not delete what it cannot represent.
      const seedBytes = withFreeformAtom(
        withFreeformAtom(
          new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
          "",
          "EMPTYMEAN",
          "a",
        ),
        APPLE,
        "",
        "b",
      );
      const seedAtoms = freeformAtomsOnDisk(seedBytes);
      expect(seedAtoms, "seed").toStrictEqual(
        withDelta(FIXTURE_ATOMS, {
          ":EMPTYMEAN": "a",
          [`${APPLE}:`]: "b",
        }),
      );

      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(seedBytes);
      try {
        file.setMP4FreeformItems(seedItems([["KEEP", "1"]]));
        expect(file.save(), `${backend}: list save`).toStrictEqual(true);
        expect(
          freeformAtomsOnDisk(file.getFileBuffer()),
          `${backend}: the full-list write deleted an atom it cannot split`,
        ).toStrictEqual(
          withDelta(seedAtoms, { [freeformLineKey("KEEP")]: "1" }),
        );
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] exact-atom contract: a plain save keeps case variants and folded atoms`, async () => {
      const seed = await seeded([
        ["Mood", "happy"],
        ["MOOD", "loud"],
        ["TRACKTOTAL", "12"],
        ["ITUNESADVISORY", "2"],
      ]);
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(seed.bytes);
      try {
        file.setProperty("composer", "Edited");
        expect(file.save(), `${backend}: plain save`).toStrictEqual(true);
        expect(
          freeformAtomsOnDisk(file.getFileBuffer()),
          `${backend}: the save rewrote the property map`,
        ).toStrictEqual(sortAtomLines([...seed.atoms, "©wrt=Edited"]));
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] exact-atom contract: a trkn item write keeps a freeform TRACKTOTAL`, async () => {
      const seed = await seeded([["TRACKTOTAL", "12"]]);
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(seed.bytes);
      try {
        file.setMP4Item("trkn", "5");
        expect(file.save(), `${backend}: save`).toStrictEqual(true);
        expect(
          freeformAtomsOnDisk(file.getFileBuffer()),
          `${backend}: the item write folded the freeform total into trkn`,
        ).toStrictEqual(
          withDelta(seed.atoms, {
            trkn: "5/0",
            [freeformLineKey("TRACKTOTAL")]: "12",
          }),
        );
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] exact-atom contract: a freeform TITLE item write touches only that atom`, async () => {
      const seed = await seeded([["TITLE", "FFTITLE"]], {}, ["©nam"]);
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(seed.bytes);
      try {
        file.setMP4Item(atom("TITLE"), "NEW");
        expect(file.save(), `${backend}: save`).toStrictEqual(true);
        expect(
          freeformAtomsOnDisk(file.getFileBuffer()),
          `${backend}: the item write leaked into the standard TITLE atom`,
        ).toStrictEqual(
          withDelta(seed.atoms, { [freeformLineKey("TITLE")]: "NEW" }),
        );
      } finally {
        file.dispose();
      }
    });
  }

  for (const backend of BACKENDS) {
    it(`[${backend}] exact-atom contract: a property write survives over an overwritten typed atom`, async () => {
      const seed = await seeded([["BARCODE", 7, APPLE, 21]]);
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(seed.bytes);
      try {
        file.setMP4Item(atom("BARCODE"), "x");
        file.setProperties({ barcode: ["y"] });
        file.save();
        expect(
          freeformAtomsOnDisk(file.getFileBuffer()),
          `${backend}: the property write was deleted by its own removal`,
        ).toStrictEqual(
          withDelta(seed.atoms, { [freeformLineKey("BARCODE")]: "y" }),
        );
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] exact-atom contract: the overwritten-typed removal survives a second write`, async () => {
      const seed = await seeded([["UPC", 7, APPLE, 21]]);
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(seed.bytes);
      try {
        file.setMP4Item(atom("UPC"), "222");
        file.setProperties({ barcode: ["P"] });
        file.setProperties({ barcode: ["P"] });
        file.save();
        expect(
          freeformAtomsOnDisk(file.getFileBuffer()),
          `${backend}: the second write brought the typed atom back`,
        ).toStrictEqual(
          withDelta(seed.atoms, {
            [freeformLineKey("UPC")]: null,
            [freeformLineKey("BARCODE")]: "P",
          }),
        );
      } finally {
        file.dispose();
      }
    });
  }

  it("[wasi] exact-atom contract: a rating survives a save and a second save", async () => {
    const file = await openFixture("wasi");
    let bytes: Uint8Array;
    try {
      file.setRating(0.8);
      expect(file.save(), "first save").toStrictEqual(true);
      expect(file.getMP4Item("----:com.apple.iTunes:RATING")).toStrictEqual(
        "0.8",
      );
      expect(file.save(), "second save").toStrictEqual(true);
      bytes = file.getFileBuffer();
    } finally {
      file.dispose();
    }
    const tl = await TagLib.initialize({ forceWasmType: "wasi" });
    const reopened = await tl.open(bytes);
    try {
      expect(
        freeformAtomsOnDisk(bytes),
        "the second save erased the rating",
      ).toStrictEqual(
        withDelta(FIXTURE_ATOMS, {
          [freeformLineKey("RATING")]: "0.8",
        }),
      );
      expect(reopened.getRatings()[0]?.rating).toStrictEqual(0.8);
    } finally {
      reopened.dispose();
    }
  });

  for (const backend of BACKENDS) {
    it(`[${backend}] exact-atom contract: a stale captured name is not reused after removal`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
      );
      try {
        file.setMP4Item(atom("Mood"), "h");
        file.setProperties({ mood: ["x"] });
        file.removeMP4Item(atom("Mood"));
        file.setProperties({ mood: ["y"] });
        file.save();
        expect(
          freeformAtomsOnDisk(file.getFileBuffer()),
          `${backend}: a stale name restore kept the old spelling`,
        ).toStrictEqual(
          withDelta(FIXTURE_ATOMS, { [freeformLineKey("MOOD")]: "y" }),
        );
      } finally {
        file.dispose();
      }
    });

    const sequences: Array<[string, (file: AudioFile) => void]> = [
      [
        "removal",
        (file) => {
          file.setProperties({ mood: ["x"] });
          file.removeMP4Item(atom("Mood"));
          file.setProperties({ mood: ["y"] });
        },
      ],
      [
        "list clear",
        (file) => {
          file.setProperties({ mood: ["x"] });
          file.setMP4FreeformItems([]);
          file.setProperties({ mood: ["y"] });
        },
      ],
    ];
    for (const [label, edit] of sequences) {
      it(`[${backend}] exact-atom contract: a ${label} expires the pending captured name`, async () => {
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const file = await tl.open(
          new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
        );
        try {
          edit(file);
          file.save();
          expect(
            freeformAtomsOnDisk(file.getFileBuffer()),
            `${backend}: the pending Mood name survived a ${label}`,
          ).toStrictEqual(
            withDelta(FIXTURE_ATOMS, { [freeformLineKey("MOOD")]: "y" }),
          );
        } finally {
          file.dispose();
        }
      });
    }

    it(`[${backend}] exact-atom contract: an alias spelling does not come back through a list round trip`, async () => {
      const seed = await seeded([
        ["BARCODE", "111"],
        ["UPC", "222"],
      ]);
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(seed.bytes);
      try {
        file.setProperties({ barcode: ["P"] });
        expect(
          file
            .getMP4FreeformItems()
            .map((item) => `${item.name}=${String(item.value)}`),
          `${backend}: a sibling spelling survived the property write`,
        ).toStrictEqual(["BARCODE=P"]);
        file.setMP4FreeformItems(
          file.getMP4FreeformItems().map((item) => ({
            ...item,
            value: `${String(item.value)}!`,
          })),
        );
        file.save();
        expect(
          freeformAtomsOnDisk(file.getFileBuffer()),
          `${backend}: the list round trip resurrected the alias`,
        ).toStrictEqual(
          withDelta(seed.atoms, {
            [freeformLineKey("BARCODE")]: "P!",
            [freeformLineKey("UPC")]: null,
          }),
        );
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] exact-atom contract: a written typed atom reads and saves its text`, async () => {
      const seed = await seeded([["BARCODE", 7, APPLE, 21]]);
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(seed.bytes);
      try {
        file.setMP4Item(atom("BARCODE"), "x");
        file.setProperties({ barcode: ["y"] });
        expect(
          file
            .getMP4FreeformItems()
            .filter((item) => item.name === "BARCODE")
            .map((item) => ({ type: item.type, value: item.value })),
          `${backend}: the pre-save read still shows the typed value`,
        ).toStrictEqual([{ type: "utf8", value: "y" }]);
        file.setMP4FreeformItems(
          file.getMP4FreeformItems().map((item) => ({
            ...item,
            value: `${String(item.value)}!`,
          })),
        );
        file.save();
        expect(
          freeformAtomsOnDisk(file.getFileBuffer()),
          `${backend}: the subsequent list write lost the text`,
        ).toStrictEqual(
          withDelta(seed.atoms, { [freeformLineKey("BARCODE")]: "y!" }),
        );
      } finally {
        file.dispose();
      }
    });
  }

  for (const backend of BACKENDS) {
    it(`[${backend}] exact-atom contract: a property clear expires the pending captured name`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
      );
      try {
        file.setMP4Item(atom("Mood"), "h");
        file.setProperties({ mood: ["x"] });
        file.setProperties({ mood: [] });
        file.setProperties({ mood: ["y"] });
        file.save();
        expect(
          freeformAtomsOnDisk(file.getFileBuffer()),
          `${backend}: the cleared property kept the pending Mood name`,
        ).toStrictEqual(
          withDelta(FIXTURE_ATOMS, { [freeformLineKey("MOOD")]: "y" }),
        );
      } finally {
        file.dispose();
      }
    });
  }

  for (const backend of BACKENDS) {
    it(`[${backend}] exact-atom contract: a property write keeps Apple's atom casing`, async () => {
      const seed = await seeded([["REPLAYGAIN_TRACK_GAIN", "-6 dB"]]);
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(seed.bytes);
      try {
        file.setProperties({ REPLAYGAIN_TRACK_GAIN: ["-6 dB!"] });
        expect(
          file
            .getMP4FreeformItems()
            .filter((item) => item.name.toLowerCase().startsWith("replaygain"))
            .map((item) => item.name),
          `${backend}: the pre-save list kept the upper-cased spelling`,
        ).toStrictEqual(["replaygain_track_gain"]);
        file.setProperties({ title: ["Unrelated"] });
        file.save();
        expect(
          freeformAtomsOnDisk(file.getFileBuffer()),
          `${backend}: the property write kept the wrong atom casing`,
        ).toStrictEqual(
          withDelta(seed.atoms, {
            [freeformLineKey("REPLAYGAIN_TRACK_GAIN")]: null,
            [freeformLineKey("replaygain_track_gain")]: "-6 dB!",
            "©nam": "Unrelated",
          }),
        );
      } finally {
        file.dispose();
      }
    });
  }

  for (const backend of BACKENDS) {
    const zSequences: Array<[string, (file: AudioFile) => void]> = [
      ["list clear", (file) => file.setMP4FreeformItems([])],
      [
        "item removal",
        (file) => file.removeMP4Item(atom("replaygain_track_gain")),
      ],
    ];
    for (const [label, remove] of zSequences) {
      it(`[${backend}] exact-atom contract: a ${label} after a casing-corrected write stays deleted`, async () => {
        const seed = await seeded([["REPLAYGAIN_TRACK_GAIN", "-6 dB"]]);
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const file = await tl.open(seed.bytes);
        try {
          file.setProperties({ REPLAYGAIN_TRACK_GAIN: ["-6 dB!"] });
          remove(file);
          file.save();
          expect(
            freeformAtomsOnDisk(file.getFileBuffer()),
            `${backend}: the removal resurrected the upper-case atom`,
          ).toStrictEqual(
            withDelta(seed.atoms, {
              [freeformLineKey("REPLAYGAIN_TRACK_GAIN")]: null,
            }),
          );
        } finally {
          file.dispose();
        }
      });
    }
  }

  for (const backend of BACKENDS) {
    const w1: Array<[string, (file: AudioFile) => void]> = [
      ["item removal", (file) => file.removeMP4Item(atom("ALBUM ARTIST"))],
      ["list clear", (file) => file.setMP4FreeformItems([])],
    ];
    for (const [label, remove] of w1) {
      it(`[${backend}] exact-atom contract: a ${label} of an alias keeps the standard atom`, async () => {
        const seed = await seeded([["ALBUM ARTIST", "x"]], { aART: "AA" });
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const file = await tl.open(seed.bytes);
        try {
          remove(file);
          file.save();
          expect(
            freeformAtomsOnDisk(file.getFileBuffer()),
            `${backend}: the alias removal deleted the standard aART atom`,
          ).toStrictEqual(
            withDelta(seed.atoms, {
              [freeformLineKey("ALBUM ARTIST")]: null,
            }),
          );
        } finally {
          file.dispose();
        }
      });
    }

    it(`[${backend}] exact-atom contract: removing one MusicBrainz spelling keeps its twin`, async () => {
      const seed = await seeded([
        ["MusicBrainz Track Id", "a"],
        ["MUSICBRAINZ_TRACKID", "b"],
      ]);
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(seed.bytes);
      try {
        file.removeMP4Item(atom("MusicBrainz Track Id"));
        file.save();
        expect(
          freeformAtomsOnDisk(file.getFileBuffer()),
          `${backend}: the removal deleted the untouched twin`,
        ).toStrictEqual(
          withDelta(seed.atoms, {
            [freeformLineKey("MusicBrainz Track Id")]: null,
          }),
        );
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] exact-atom contract: clearing a typed MOOD leaves both typed case variants`, async () => {
      const seed = await seeded([
        ["MOOD", 7, APPLE, 21],
        ["Mood", 8, APPLE, 21],
      ]);
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(seed.bytes);
      try {
        file.removeProperty("MOOD");
        expect(file.save(), `${backend}: save`).toStrictEqual(true);
        expect(
          freeformAtomsOnDisk(file.getFileBuffer()),
          `${backend}: the clear rewrote a typed atom`,
        ).toStrictEqual(seed.atoms);
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] exact-atom contract: a FOO_BAR property write leaves a binary FOO-BAR atom`, async () => {
      const tlSeed = await TagLib.initialize({ forceWasmType: "emscripten" });
      const seeder = await tlSeed.open(
        new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
      );
      let seedBytes: Uint8Array;
      try {
        seeder.setMP4FreeformItems([
          {
            mean: APPLE,
            name: "FOO-BAR",
            type: "jpeg",
            value: new Uint8Array([1, 2, 3]),
          },
        ]);
        expect(seeder.save(), "seed save").toStrictEqual(true);
        seedBytes = new Uint8Array(seeder.getFileBuffer());
      } finally {
        seeder.dispose();
      }
      const binaryLine = `${APPLE}:FOO-BAR=#13:010203`;
      expect(
        freeformAtomsOnDisk(seedBytes).includes(binaryLine),
        "seed lacks the binary atom",
      ).toStrictEqual(true);

      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(seedBytes);
      try {
        file.setProperties({ FOO_BAR: ["new text"] });
        expect(file.save(), `${backend}: save`).toStrictEqual(true);
        const after = freeformAtomsOnDisk(file.getFileBuffer());
        expect(
          after.includes(binaryLine),
          `${backend}: the binary FOO-BAR atom was overwritten`,
        ).toStrictEqual(true);
        expect(
          after.includes(`${APPLE}:FOO_BAR=new text`),
          `${backend}: the text FOO_BAR atom was not written`,
        ).toStrictEqual(true);
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] exact-atom contract: a logical total write drops stale text totals and aliases`, async () => {
      const seed = await seeded(
        [
          ["TRACKTOTAL", "10"],
          ["TOTALTRACKS", "9"],
          ["DISCTOTAL", "5"],
        ],
        { trkn: "3/10", disk: "2/5" },
      );
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(seed.bytes);
      try {
        file.setProperties({ totalTracks: ["12"], totalDiscs: ["6"] });
        expect(file.save(), `${backend}: save`).toStrictEqual(true);
        const reopened = await tl.open(file.getFileBuffer());
        try {
          expect(
            reopened.properties().totalTracks,
            `${backend}: a stale text total supplied the typed total`,
          ).toBeUndefined();
          expect(reopened.properties().totalDiscs).toBeUndefined();
        } finally {
          reopened.dispose();
        }
        expect(
          freeformAtomsOnDisk(file.getFileBuffer()),
          `${backend}: the saved atom list`,
        ).toStrictEqual(
          withDelta(seed.atoms, {
            trkn: "3/12",
            disk: "2/6",
            [freeformLineKey("TRACKTOTAL")]: null,
            [freeformLineKey("TOTALTRACKS")]: null,
            [freeformLineKey("DISCTOTAL")]: null,
          }),
        );
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] exact-atom contract: a logical total write preserves a typed total atom`, async () => {
      const seed = await seeded([["TRACKTOTAL", 11, APPLE, 21]], {
        trkn: "3/10",
      });
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(seed.bytes);
      try {
        file.setProperties({ totalTracks: ["12"] });
        expect(file.save(), `${backend}: save`).toStrictEqual(true);
        expect(
          freeformAtomsOnDisk(file.getFileBuffer()),
          `${backend}: the typed total atom was removed`,
        ).toStrictEqual(withDelta(seed.atoms, { trkn: "3/12" }));
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] exact-atom contract: setTrack replaces a freeform TRACKNUMBER twin without taking its denominator`, async () => {
      const seed = await seeded([["TRACKNUMBER", "7/15"]], {}, ["trkn"]);
      for (const via of ["tag().setTrack", "setProperty"] as const) {
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const file = await tl.open(seed.bytes);
        try {
          if (via === "tag().setTrack") file.tag().setTrack(4);
          else file.setProperty("TRACKNUMBER", "4");
          expect(file.save(), `${backend}/${via}: save`).toStrictEqual(true);
          expect(
            freeformAtomsOnDisk(file.getFileBuffer()),
            `${backend}/${via}: a freeform twin supplied the denominator`,
          ).toStrictEqual(
            withDelta(seed.atoms, {
              trkn: "4/0",
              [freeformLineKey("TRACKNUMBER")]: null,
            }),
          );
        } finally {
          file.dispose();
        }
      }
    });
  }
  // -----------------------------------------------------------------------
  // Task 4 rebuilds (ADR-010 decision 10; taglib-6ubi.21).
  //
  // A path-mode save-as (WASI) and a partial-load save rebuild the file on a
  // fresh source. The saved atoms must match the edit, not the overlaid read:
  // an item edit must not turn into the field's canonical atom, a value written
  // as it was read is no edit (ADR-012), and a partial clear must survive. `alac.m4a`
  // keeps its moov in the first 2048 bytes and its top-level atoms are
  // observable through a 256-byte footer, so the partial handle really is
  // partial (`getFileBuffer()` throws) while still reading its metadata.
  // -----------------------------------------------------------------------
  const ALAC_FIXTURE = join(dirname(FIXTURE_PATH.m4a), "alac.m4a");
  const ITUNSMPB_LABEL = freeformLineKey("iTunSMPB");
  const RATING_LABEL = freeformLineKey("RATING");
  const REBUILD_VIAS = ["path", "partial", "buffer"] as const;
  type RebuildVia = (typeof REBUILD_VIAS)[number];

  /**
   * Seed alac.m4a through Emscripten. A non-empty freeform seed replaces the
   * fixture's own freeform list (one iTunSMPB atom); standards are written
   * through setProperties first, the same order the fixture derives from.
   */
  async function seededAlac(
    atoms: readonly FreeformSeed[] = [],
    standards: Readonly<Record<string, string>> = {},
  ): Promise<{ bytes: Uint8Array; atoms: string[] }> {
    const fixture = new Uint8Array(await readFile(ALAC_FIXTURE));
    const baseAtoms = freeformAtomsOnDisk(fixture);
    expect(
      baseAtoms.map((line) => line.slice(0, line.indexOf("="))),
      "alac.m4a baseline changed; update these rebuild tests deliberately",
    ).toStrictEqual([ITUNSMPB_LABEL]);

    const tl = await TagLib.initialize({ forceWasmType: "emscripten" });
    const file = await tl.open(fixture);
    try {
      const update: Record<string, string[]> = {};
      for (const [name, value] of Object.entries(standards)) {
        const property = STANDARD_ATOM_PROPERTY[name];
        if (property === undefined) throw new Error(`No property for ${name}`);
        update[property] = [value];
      }
      if (Object.keys(update).length > 0) file.setProperties(update);
      if (atoms.length > 0) file.setMP4FreeformItems(seedItems(atoms));
      expect(file.save(), "seed save").toStrictEqual(true);
      const bytes = new Uint8Array(file.getFileBuffer());
      return { bytes, atoms: freeformAtomsOnDisk(bytes) };
    } finally {
      file.dispose();
    }
  }

  /** A full buffer save on `backend` — the per-backend live reference. */
  async function plainSaved(
    backend: (typeof BACKENDS)[number],
    seedBytes: Uint8Array,
    edit: (file: AudioFile) => void,
  ): Promise<string[]> {
    const tl = await TagLib.initialize({ forceWasmType: backend });
    const file = await tl.open(new Uint8Array(seedBytes));
    try {
      edit(file);
      expect(file.save(), `${backend}: plain save`).toStrictEqual(true);
      return freeformAtomsOnDisk(file.getFileBuffer());
    } finally {
      file.dispose();
    }
  }

  /** Run one edit on a rebuild path; return the saved atoms. */
  async function rebuildEdit(
    backend: (typeof BACKENDS)[number],
    via: RebuildVia,
    seedBytes: Uint8Array,
    edit: (file: AudioFile) => void,
  ): Promise<{ atoms: string[] }> {
    const tl = await TagLib.initialize({ forceWasmType: backend });
    const src = tempFile(".m4a");
    const dst = tempFile(".m4a");
    try {
      let file: AudioFile;
      if (via === "path") {
        await writeFile(src, seedBytes);
        file = await tl.open(src);
      } else if (via === "buffer") {
        // A full buffer load saved to another path (the branch's save-as).
        file = await tl.open(new Uint8Array(seedBytes));
      } else {
        file = await tl.open(new File([seedBytes.slice()], "seed.m4a"), {
          partial: true,
          maxHeaderSize: 2048,
          maxFooterSize: 256,
        });
        expect(
          () => file.getFileBuffer(),
          `${backend}: the seed must be a partial load for the rebuild case`,
        ).toThrow();
      }
      try {
        edit(file);
        await file.saveToFile(dst);
        return {
          atoms: freeformAtomsOnDisk(new Uint8Array(await readFile(dst))),
        };
      } finally {
        file.dispose();
      }
    } finally {
      await rm(src, { force: true });
      await rm(dst, { force: true });
    }
  }

  interface RebuildCase {
    readonly name: string;
    readonly seed: () => Promise<{ bytes: Uint8Array; atoms: string[] }>;
    readonly edit: (file: AudioFile) => void;
    readonly delta: AtomDelta;
  }

  const REBUILD_CASES: readonly RebuildCase[] = [
    {
      name: "an item edit adds no canonical atom for its field",
      seed: () => seededAlac(),
      edit: (file) => file.setMP4Item(atom("UPC"), "1"),
      delta: { [freeformLineKey("UPC")]: "1" },
    },
    {
      name: "an item edit keeps a sibling spelling of the same field",
      seed: () => seededAlac([["BARCODE", "111"]]),
      edit: (file) => file.setMP4Item(atom("UPC"), "1"),
      delta: { [freeformLineKey("UPC")]: "1" },
    },
    {
      name: "a standard atom item write",
      seed: () => seededAlac(),
      edit: (file) => file.setMP4Item("aART", "AA"),
      delta: { aART: "AA" },
    },
    {
      name: "a pair item write",
      seed: () => seededAlac(),
      edit: (file) => file.setMP4Item("trkn", "5/12"),
      delta: { trkn: "5/12" },
    },
    {
      name: "an item edit and a tag setter",
      seed: () => seededAlac(),
      edit: (file) => {
        file.setMP4Item(atom("UPC"), "1");
        file.tag().setTrack(3);
      },
      delta: { [freeformLineKey("UPC")]: "1", trkn: "3/0" },
    },
    {
      name: "a typed track setter keeps the total from the item edit",
      seed: () => seededAlac(),
      edit: (file) => {
        file.setMP4Item("trkn", "5/10");
        file.tag().setTrack(7);
      },
      delta: { trkn: "7/10" },
    },
    {
      name: "a typed track clear after a total write removes the pair",
      seed: () => seededAlac([], { trkn: "1/9" }),
      edit: (file) => {
        file.setProperties({ totalTracks: ["12"] });
        file.tag().setTrack(0);
      },
      delta: { trkn: null },
    },
    {
      name: "a pair removal then a total write",
      seed: () => seededAlac([], { trkn: "1/9" }),
      edit: (file) => {
        file.removeMP4Item("trkn");
        file.setProperties({ totalTracks: ["12"] });
      },
      delta: { trkn: "0/12" },
    },
    {
      // A total clear removes the denominator (owner, 2026-12-16); main left
      // the combined pair alone, so a total could not be removed at all.
      name: "a pair item write then a total clear",
      seed: () => seededAlac([], { trkn: "1/9" }),
      edit: (file) => {
        file.setMP4Item("trkn", "5/10");
        file.setProperties({ totalTracks: [] });
      },
      delta: { trkn: "5/0" },
    },
    {
      name: "a disc removal then a total write",
      seed: () => seededAlac([], { disk: "2/3" }),
      edit: (file) => {
        file.removeMP4Item("disk");
        file.setProperties({ totalDiscs: ["6"] });
      },
      delta: { disk: "0/6" },
    },
    {
      name: "a disc item write then a total clear",
      seed: () => seededAlac([], { disk: "2/3" }),
      edit: (file) => {
        file.setMP4Item("disk", "4/5");
        file.setProperties({ totalDiscs: [] });
      },
      delta: { disk: "4/0" },
    },
    {
      name: "an item removal",
      seed: () => seededAlac([["UPC", "111"]]),
      edit: (file) => file.removeMP4Item(atom("UPC")),
      delta: { [freeformLineKey("UPC")]: null },
    },
    {
      name: "a list write replaces the freeform set",
      seed: () => seededAlac([["BARCODE", "111"]]),
      edit: (file) => file.setMP4FreeformItems(seedItems([["EAN", "2"]])),
      delta: {
        [freeformLineKey("BARCODE")]: null,
        [freeformLineKey("EAN")]: "2",
      },
    },
    {
      name: "an item edit then a property write of the same field",
      seed: () => seededAlac([["BARCODE", "111"]]),
      edit: (file) => {
        file.setMP4Item(atom("UPC"), "I");
        file.setProperties({ barcode: ["P"] });
      },
      delta: { [freeformLineKey("BARCODE")]: "P" },
    },
    {
      name: "a property write of the value shown leaves a differing alias",
      seed: () => seededAlac([["ALBUM ARTIST", "FF"]], { aART: "AA" }),
      edit: (file) => file.setProperties({ albumArtist: ["AA"] }),
      delta: {},
    },
    {
      name: "a property write of another value replaces the alias",
      seed: () => seededAlac([["ALBUM ARTIST", "FF"]]),
      edit: (file) => file.setProperties({ albumArtist: ["BB"] }),
      delta: { [freeformLineKey("ALBUM ARTIST")]: null, aART: "BB" },
    },
    {
      name: "a typed atom survives its field's property write",
      seed: () => seededAlac([["UPC", 7, APPLE, 21]]),
      edit: (file) => file.setProperties({ barcode: ["P"] }),
      delta: { [freeformLineKey("BARCODE")]: "P" },
    },
    {
      name: "an empty lyrics write clears an old ©lyr on a partial load",
      seed: () => seededAlac([], { "©lyr": "OLD" }),
      edit: (file) => file.setLyrics([]),
      delta: { "©lyr": null },
    },
    {
      name: "a lyrics write before an item edit",
      seed: () => seededAlac(),
      edit: (file) => {
        file.setLyrics([{ text: "NEW", description: "", language: "" }]);
        file.setMP4Item(atom("UPC"), "1");
      },
      delta: { "©lyr": "NEW", [freeformLineKey("UPC")]: "1" },
    },
    {
      name: "an item edit of ©lyr after a lyrics write",
      seed: () => seededAlac(),
      edit: (file) => {
        file.setLyrics([{ text: "OLD", description: "", language: "" }]);
        file.setMP4Item("©lyr", "ITEM");
      },
      delta: { "©lyr": "ITEM" },
    },
    {
      name: "a ©lyr removal leaves a ----:LYRICS twin",
      seed: () => seededAlac([["LYRICS", "Z"]], { "©lyr": "OLD" }),
      edit: (file) => file.removeMP4Item("©lyr"),
      delta: { "©lyr": null },
    },
    {
      name: "a typed title clear beside lyrics removes its twin",
      seed: () => seededAlac([["TITLE", "x"]], { "©lyr": "L", "©nam": "T" }),
      edit: (file) => file.tag().setTitle(""),
      delta: { "©nam": null, [freeformLineKey("TITLE")]: null },
    },
    {
      name: "a ----:LYRICS item edit writes no standard ©lyr",
      seed: () => seededAlac(),
      edit: (file) => file.setMP4Item(atom("LYRICS"), "T"),
      delta: { [freeformLineKey("LYRICS")]: "T" },
    },
    {
      name: "a removed twin then a title property write",
      seed: () => seededAlac([["TITLE", "tw"]], { "©nam": "T" }),
      edit: (file) => {
        file.removeMP4Item(atom("TITLE"));
        file.setProperties({ title: ["X"] });
      },
      delta: { [freeformLineKey("TITLE")]: null, "©nam": "X" },
    },
    {
      name: "a removed twin then a typed title write",
      seed: () => seededAlac([["TITLE", "tw"]], { "©nam": "T" }),
      edit: (file) => {
        file.removeMP4Item(atom("TITLE"));
        file.tag().setTitle("X");
      },
      delta: { [freeformLineKey("TITLE")]: null, "©nam": "X" },
    },
    {
      name: "a freeform list clear then a title property write",
      seed: () => seededAlac([["TITLE", "tw"]], { "©nam": "T" }),
      edit: (file) => {
        file.setMP4FreeformItems([]);
        file.setProperties({ title: ["X"] });
      },
      delta: { [freeformLineKey("TITLE")]: null, "©nam": "X" },
    },
    {
      name: "a freeform list clear then a lyrics write",
      seed: () => seededAlac([["LYRICS", "tw"]]),
      edit: (file) => {
        file.setMP4FreeformItems([]);
        file.setLyrics([{ text: "NEW", description: "", language: "" }]);
      },
      delta: { [freeformLineKey("LYRICS")]: null, "©lyr": "NEW" },
    },
    {
      name: "a property write then a typed title clear",
      seed: () => seededAlac([["TITLE", "x"]], { "©lyr": "L", "©nam": "T" }),
      edit: (file) => {
        file.setProperties({ artist: ["A"] });
        file.tag().setTitle("");
      },
      delta: { "©ART": "A", "©nam": null, [freeformLineKey("TITLE")]: null },
    },
    {
      name: "a comment write then a typed title clear",
      seed: () => seededAlac([["TITLE", "x"]], { "©cmt": "C" }),
      edit: (file) => {
        file.tag().setComment("D");
        file.tag().setTitle("");
      },
      delta: { "©cmt": "D", "©nam": null, [freeformLineKey("TITLE")]: null },
    },
    {
      name: "an item RATING edit after a rating write keeps the exact value",
      seed: () => seededAlac(),
      edit: (file) => {
        file.setRating(0.8);
        file.setMP4Item(`----:com.apple.iTunes:RATING`, "0.50");
      },
      delta: { [RATING_LABEL]: "0.50" },
    },
    {
      name: "a rating write",
      seed: () => seededAlac(),
      edit: (file) => file.setRating(0.8),
      delta: { [RATING_LABEL]: "0.8" },
    },
    {
      name: "a rating list write",
      seed: () => seededAlac(),
      edit: (file) => file.setMP4FreeformItems(seedItems([["RATING", "0.5"]])),
      delta: { [ITUNSMPB_LABEL]: null, [RATING_LABEL]: "0.5" },
    },
    {
      name: "the rtng advisory item",
      seed: () => seededAlac(),
      edit: (file) => file.setMP4Item("rtng", "2"),
      delta: { rtng: "2" },
    },
  ];

  /** Rebuild cases the live branch still fails, by the slice that fixes each. */
  const KNOWN_RED_REBUILDS: Readonly<Record<string, string>> = {};

  for (const rebuildCase of REBUILD_CASES) {
    let seededOnce: Promise<{ bytes: Uint8Array; atoms: string[] }> | undefined;
    const seed = () => (seededOnce ??= rebuildCase.seed());
    const red = KNOWN_RED_REBUILDS[rebuildCase.name];
    for (const backend of BACKENDS) {
      for (const via of REBUILD_VIAS) {
        (red ? it.fails : it)(
          `[${backend}] exact-atom contract: ${rebuildCase.name} (${via} rebuild)${red ? ` [${red}]` : ""}`,
          async () => {
            const base = await seed();
            const result = await rebuildEdit(
              backend,
              via,
              base.bytes,
              rebuildCase.edit,
            );
            expect(
              result.atoms,
              `${backend}: the ${via} rebuild's saved atom list`,
            ).toStrictEqual(withDelta(base.atoms, rebuildCase.delta));
          },
        );
      }
    }
  }

  it("[emscripten] exact-atom contract: a property rebuild over a typed TITLE twin adds no data-less ©nam", async () => {
    // The property-based rebuild leg's shrunk counterexample: a write to an
    // UNRELATED field makes the full-map merge carry the typed `----:TITLE`
    // atom's empty property value, which the old path stored as a data-less
    // ©nam atom. No `©nam` may appear: the twin is a different atom.
    const seed = await seededAlac([["TITLE", 5, APPLE, 21]], {
      aART: "AA",
      trkn: "1/9",
      disk: "2/3",
    });
    const edit = (file: AudioFile) => {
      file.setProperties({ trackNumber: ["7"] });
      file.setMP4Item(atom("UPC"), "111");
      file.setMP4Item(atom("UPC"), "111");
    };
    const expected = withDelta(seed.atoms, {
      trkn: "7/9",
      [freeformLineKey("UPC")]: "111",
    });
    const result = await rebuildEdit("emscripten", "partial", seed.bytes, edit);
    expect(
      result.atoms,
      "emscripten: the rebuild changed the atom list",
    ).toStrictEqual(expected);
    expect(
      result.atoms.filter((line) => line.startsWith("©nam=")),
      "emscripten: the rebuild wrote a standard title atom",
    ).toStrictEqual([]);
    const reference = await plainSaved("wasi", seed.bytes, edit);
    expect(reference, "wasi: the plain-save reference").toStrictEqual(expected);
    expect(
      result.atoms,
      "emscripten: the rebuild disagrees with the WASI plain save",
    ).toStrictEqual(reference);
  });

  for (const backend of BACKENDS) {
    for (const via of REBUILD_VIAS) {
      it(`[${backend}] exact-atom contract: a ${via} rebuild agrees with a plain save on a typed title clear`, async () => {
        const base = await seededAlac([["TITLE", "x"]], { "©nam": "T" });
        const edit = (file: AudioFile) => file.tag().setTitle("");
        const plain = await plainSaved(backend, base.bytes, edit);
        const rebuilt = await rebuildEdit(backend, via, base.bytes, edit);
        expect(
          rebuilt.atoms,
          `${backend}: the ${via} rebuild disagrees with a plain save`,
        ).toStrictEqual(plain);
        expect(
          rebuilt.atoms,
          `${backend}: the typed title clear must remove the freeform twin`,
        ).toStrictEqual(
          withDelta(base.atoms, {
            "©nam": null,
            [freeformLineKey("TITLE")]: null,
          }),
        );
      });
    }
  }

  for (const backend of BACKENDS) {
    for (const via of REBUILD_VIAS) {
      it(`[${backend}] exact-atom contract: a ${via} rebuild agrees with a plain save on a typed track clear after a total write`, async () => {
        const base = await seededAlac([], { trkn: "1/9" });
        const edit = (file: AudioFile) => {
          file.setProperties({ totalTracks: ["12"] });
          file.tag().setTrack(0);
        };
        const plain = await plainSaved(backend, base.bytes, edit);
        const rebuilt = await rebuildEdit(backend, via, base.bytes, edit);
        expect(
          rebuilt.atoms,
          `${backend}: the ${via} rebuild disagrees with a plain save`,
        ).toStrictEqual(plain);
        expect(
          rebuilt.atoms,
          `${backend}: a typed track clear must remove the whole pair`,
        ).toStrictEqual(withDelta(base.atoms, { trkn: null }));
      });
    }
  }

  // -----------------------------------------------------------------------
  // Task 3 property-based interleavings (ADR-010 Review Focus 1/3).
  //
  // A fixed seed and an alphabet that keeps the remaining `KNOWN_6UBI_22`
  // exclusions out: the fixed seed never performs a staged-total number clear
  // or a twin-only read. The exhaustive pair sweep DOES run
  // `tag().setComment("")`, which is a field-level write on both backends, and
  // compares the full atom list and pre-save read == reopen there. Each
  // per-run assertion compares the whole editable read pre-save == reopen and
  // the full saved atom list; `namedAtoms` is only one cross-backend subset.
  //
  // The fixed-seed rebuild leg (ADR-010 decision 10) adds its own written
  // values to a partial-loadable (alac) seed: WASI runs it through a path
  // save-as, Emscripten through a partial load, and each rebuilt file is
  // compared with the WASI plain save, the contract's result. Every generated
  // order must match that reference exactly: a write applies only the fields
  // and atoms it names, so no untouched atom may change.
  // -----------------------------------------------------------------------
  describe("property-based: item/list interleavings", () => {
    const OPS: Array<(file: AudioFile) => void> = [
      (file) => file.setMP4Item(atom("UPC"), "111"),
      (file) => file.setMP4Item(atom("UPC"), "222"),
      (file) => file.removeMP4Item(atom("UPC")),
      (file) => file.setMP4Item(atom("Mood"), "happy"),
      (file) => file.removeMP4Item(atom("Mood")),
      (file) => file.setMP4Item(atom("LABEL"), "L2"),
      (file) => file.removeMP4Item(atom("LABEL")),
      (file) => file.setProperties({ mood: ["sad"] }),
      (file) => file.setProperties({ title: ["Random Title"] }),
      (file) => file.tag().setTitle("Tag Title"),
      (file) => file.setMP4Item("trkn", "5/10"),
      (file) => file.setProperties({ trackNumber: ["7"] }),
      (file) => file.setMP4Item("tvsn", "3"),
      (file) => file.setMP4Item("cpil", "1"),
      (file) => file.setRating(0.8),
      (file) => file.removeMP4Item(`----:com.apple.iTunes:RATING`),
      (file) => file.setProperties({ barcode: ["P"] }),
      (file) => file.tag().setYear(1999),
      (file) => file.tag().setTrack(3),
      (file) => file.tag().setComment(""),
      (file) => file.setLyrics([{ text: "L", description: "", language: "" }]),
      (file) => file.setProperties({ RATING: ["0.5"] }),
      (file) => file.setProperties({ REPLAYGAIN_TRACK_GAIN: ["-6 dB"] }),
      (file) => file.setProperties({ REPLAYGAIN_TRACK_GAIN: [] }),
      (file) => file.setMP4Item(atom("REPLAYGAIN_TRACK_GAIN"), "-7 dB"),
      (file) => file.removeMP4Item(atom("replaygain_track_gain")),
      (file) => file.removeMP4Item(atom("REPLAYGAIN_TRACK_GAIN")),
      (file) => file.removeMP4Item(atom("ALBUM ARTIST")),
      (file) => file.removeMP4Item(atom("MusicBrainz Track Id")),
      (file) => file.setMP4FreeformItems([]),
      (file) =>
        file.setMP4FreeformItems([
          ...file.getMP4FreeformItems().filter((item) => item.name !== "EAN"),
          { mean: APPLE, name: "EAN", type: "utf8", value: "2" },
        ]),
    ];
    const NAMED_ITEM_KEYS = [
      atom("UPC"),
      atom("Mood"),
      atom("LABEL"),
      atom("EAN"),
      atom("LABEL", "com.foo"),
      `----:com.apple.iTunes:RATING`,
      "©nam",
      "trkn",
      "tvsn",
      "cpil",
    ];
    const NAMED_LABELS = new Set([
      freeformLineKey("UPC"),
      freeformLineKey("Mood"),
      freeformLineKey("LABEL"),
      freeformLineKey("EAN"),
      freeformLineKey("RATING"),
      freeformLineKey("LABEL", "com.foo"),
      freeformLineKey("REPLAYGAIN_TRACK_GAIN"),
      freeformLineKey("replaygain_track_gain"),
      freeformLineKey("ALBUM ARTIST"),
      freeformLineKey("MusicBrainz Track Id"),
      "©nam",
      "trkn",
      "tvsn",
      "cpil",
    ]);
    const namedAtoms = (bytes: Uint8Array): string[] =>
      freeformAtomsOnDisk(bytes).filter((line) =>
        NAMED_LABELS.has(line.slice(0, line.indexOf("="))),
      );
    /** The whole editable read: items, PropertyMap and typed tag fields. */
    const readState = (file: AudioFile) => {
      const tag = file.tag();
      return {
        items: file
          .getMP4FreeformItems()
          .map((item) => ({
            mean: item.mean,
            name: item.name,
            type: item.type,
            value: item.value,
          }))
          .sort((a, b) =>
            `${a.mean}:${a.name}`.localeCompare(`${b.mean}:${b.name}`),
          ),
        properties: file.properties() as Record<string, string[]>,
        tag: {
          title: tag.title,
          artist: tag.artist,
          album: tag.album,
          comment: tag.comment,
          genre: tag.genre,
          year: tag.year,
          track: tag.track,
        },
        itemsByName: Object.fromEntries(
          NAMED_ITEM_KEYS.map((key) => [key, file.getMP4Item(key)]),
        ),
      };
    };

    // The rebuild leg also exercises the pair/total writes the property
    // alphabet keeps out: a total write drops a pending pair edit and must
    // carry the folded raw pair, or the rebuild replays only the total.
    const PAIR_OPS: Array<(file: AudioFile) => void> = [
      (file) => file.setProperties({ totalTracks: ["12"] }),
      (file) => file.setProperties({ totalTracks: [] }),
      (file) => file.removeMP4Item("trkn"),
      (file) => file.setProperties({ totalDiscs: ["6"] }),
      (file) => file.setProperties({ totalDiscs: [] }),
      (file) => file.removeMP4Item("disk"),
      (file) => file.setMP4Item("disk", "4/5"),
    ];
    // The full self-map write (`setProperties(file.properties())`) is NOT in
    // this alphabet: reading a typed twin's field back differs per backend
    // (the remaining twin-only read divergence, taglib-6ubi.22), so a
    // read-modify-write of it is not this leg's subject. Its data-less `©nam`
    // consequence has a dedicated deterministic test above.
    const REBUILD_OPS: Array<(file: AudioFile) => void> = [...OPS, ...PAIR_OPS];
    const REBUILD_VIA: Record<(typeof BACKENDS)[number], RebuildVia> = {
      wasi: "path",
      emscripten: "partial",
    };
    const runOps = (file: AudioFile, indices: readonly number[]): void => {
      for (const index of indices) REBUILD_OPS[index](file);
    };
    const interleavingSeed = () =>
      seeded(
        [
          ["Mood", "calm"],
          ["LABEL", "L"],
          ["LABEL", "F", "com.foo"],
          ["UPC", 7, APPLE, 21],
          ["BARCODE", 7, APPLE, 21],
          ["TITLE", 5, APPLE, 21],
          ["REPLAYGAIN_TRACK_GAIN", "-6 dB"],
          ["ALBUM ARTIST", "x"],
          ["MusicBrainz Track Id", "a"],
        ],
        { aART: "AA" },
      );

    it("random item/list orders agree on both backends", async () => {
      const seed = await interleavingSeed();
      const opIndices = fc.array(fc.integer({ min: 0, max: OPS.length - 1 }), {
        minLength: 2,
        maxLength: 5,
      });

      await fc.assert(
        fc.asyncProperty(opIndices, async (indices) => {
          const saved: Record<string, string[]> = {};
          for (const backend of BACKENDS) {
            const tl = await TagLib.initialize({ forceWasmType: backend });
            const file = await tl.open(seed.bytes);
            try {
              for (const index of indices) OPS[index](file);
              const preSave = readState(file);
              expect(file.save(), `${backend}: save`).toStrictEqual(true);
              const bytes = file.getFileBuffer();
              saved[backend] = namedAtoms(bytes);
              const reopened = await tl.open(bytes);
              try {
                expect(
                  readState(reopened),
                  `${backend}: pre-save read != post-reopen for ${JSON.stringify(indices)}`,
                ).toStrictEqual(preSave);
              } finally {
                reopened.dispose();
              }
            } finally {
              file.dispose();
            }
          }
          expect(
            saved.wasi,
            `cross-backend item/list delta for ${JSON.stringify(indices)}`,
          ).toStrictEqual(saved.emscripten);
        }),
        { seed: 20261210, numRuns: 50 },
      );
    });

    it("random orders land on the plain save through a rebuild", async () => {
      // A rebuild saves the live edit onto a fresh source, so its saved atoms
      // must land on the contract's result —
      // the WASI plain save. The leg's alphabet adds the full self-map write
      // (`setProperties(properties())`), which Emscripten replays through one
      // full PropertyMap write; a generated order that folds the seed's typed
      // aliases there fails loudly and must be classified deliberately.
      const rebuildSeed = await seededAlac(
        [
          ["Mood", "calm"],
          ["LABEL", "L"],
          ["LABEL", "F", "com.foo"],
          ["UPC", 7, APPLE, 21],
          // No typed BARCODE atom: `setProperties(file.properties())` reads a
          // typed twin's field differently per backend (the remaining twin-only
          // read divergence, taglib-6ubi.22), which is not this leg's subject.
          // Typed atoms stay covered by the rebuild cases above.
          ["TITLE", 5, APPLE, 21],
          ["REPLAYGAIN_TRACK_GAIN", "-6 dB"],
          ["ALBUM ARTIST", "x"],
          ["MusicBrainz Track Id", "a"],
        ],
        { aART: "AA", trkn: "1/9", disk: "2/3" },
      );
      const rebuildIndices = fc.array(
        fc.integer({ min: 0, max: REBUILD_OPS.length - 1 }),
        { minLength: 2, maxLength: 5 },
      );
      await fc.assert(
        fc.asyncProperty(rebuildIndices, async (indices) => {
          const reference = await plainSaved(
            "wasi",
            rebuildSeed.bytes,
            (file) => runOps(file, indices),
          );
          for (const backend of BACKENDS) {
            const rebuilt = await rebuildEdit(
              backend,
              REBUILD_VIA[backend],
              rebuildSeed.bytes,
              (file) => runOps(file, indices),
            );
            // Every order must land on the WASI plain save; a full-map fold or
            // an unrelated write leaking into a standard atom fails loudly here.
            expect(
              rebuilt.atoms,
              `${backend}: ${REBUILD_VIA[backend]} rebuild vs the plain save for ${JSON.stringify(indices)}`,
            ).toStrictEqual(reference);
          }
        }),
        { seed: 20261210, numRuns: 50 },
      );
    });

    it("every ordered pair agrees on both backends and survives a reopen", async () => {
      const seed = await interleavingSeed();
      // Exhaustive 2-step sweep over the same alphabet: every ordered pair must
      // leave the same FULL atom list on both backends and the same editable
      // read before saving as after reopening.
      for (const first of OPS.keys()) {
        for (const second of OPS.keys()) {
          const pair = [first, second];
          const atoms: string[] = [];
          for (const backend of BACKENDS) {
            const tl = await TagLib.initialize({ forceWasmType: backend });
            const file = await tl.open(seed.bytes);
            let preSave: ReturnType<typeof readState>;
            let bytes: Uint8Array;
            try {
              for (const index of pair) OPS[index](file);
              preSave = readState(file);
              expect(file.save(), `${backend}: save`).toStrictEqual(true);
              bytes = new Uint8Array(file.getFileBuffer());
              atoms.push(freeformAtomsOnDisk(bytes).join("\n"));
            } finally {
              file.dispose();
            }
            const reopened = await tl.open(bytes);
            try {
              expect(
                readState(reopened),
                `${backend}: pair ${JSON.stringify(pair)} pre-save != reopen`,
              ).toStrictEqual(preSave);
            } finally {
              reopened.dispose();
            }
          }
          expect(
            atoms[0],
            `pair ${JSON.stringify(pair)} diverged across backends`,
          ).toStrictEqual(atoms[1]);
        }
      }
    });
  });
});
