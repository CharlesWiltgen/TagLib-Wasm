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
import { type AudioFile, TagLib } from "../src/taglib.ts";
import { mergeTagUpdates } from "../src/utils/tag-mapping.ts";

const BACKENDS = ["wasi", "emscripten"] as const;
const enc = new TextEncoder();

const FORMATS = [
  { name: "APE", path: "lib/taglib/tests/data/mac-399.ape" },
  { name: "WavPack", path: "lib/taglib/tests/data/click.wv" },
] as const;

const ALL_APE_FORMATS = [
  ...FORMATS,
  { name: "MPC", path: "lib/taglib/tests/data/click.mpc" },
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
  if (footer < 0) return [];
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

async function seedItems(
  formatPath: string,
  items: Uint8Array[],
): Promise<Uint8Array> {
  const base = new Uint8Array(await readFile(formatPath));
  return cat(base, apev2Tag(items));
}

describe("APEv2 typed DATE/YEAR writes", () => {
  for (const backend of BACKENDS) {
    for (const format of ALL_APE_FORMATS) {
      it(`[${backend}] ${format.name}: typed year persists after save/reopen`, async () => {
        const src = await seedItems(format.path, []);
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const file = await tl.open(src);
        let saved: Uint8Array;
        try {
          mergeTagUpdates(file, { year: 2026 });
          expect(file.save()).toStrictEqual(true);
          saved = file.getFileBuffer();
        } finally {
          file.dispose();
        }
        const reopened = await tl.open(saved);
        try {
          expect(
            reopened.properties().date,
            `${backend}/${format.name}: date erased by the legacy YEAR clear`,
          ).toStrictEqual(["2026"]);
          expect(reopened.tag().year).toStrictEqual(2026);
        } finally {
          reopened.dispose();
        }
      });

      it(`[${backend}] ${format.name}: full-precision date persists after save/reopen`, async () => {
        const src = await seedItems(format.path, []);
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const file = await tl.open(src);
        let saved: Uint8Array;
        try {
          mergeTagUpdates(file, { date: "2024-06-15" });
          expect(file.save()).toStrictEqual(true);
          saved = file.getFileBuffer();
        } finally {
          file.dispose();
        }
        const reopened = await tl.open(saved);
        try {
          expect(
            reopened.properties().date,
            `${backend}/${format.name}: full date lost`,
          ).toStrictEqual(["2024-06-15"]);
          expect(reopened.tag().year).toStrictEqual(2024);
        } finally {
          reopened.dispose();
        }
      });
    }
  }
});

// APEv2 stores DATE in the item named YEAR, TRACKNUMBER in TRACK, and so on
// (apetag.cpp keyConversions), so a property named after one of those items
// has no place of its own (taglib-mfmy.25). It never overwrites the field the
// item holds, as on every other format, where the two are separate fields.
describe("a property named after an APEv2 item keeps the field stored there", () => {
  const PAIRS = [
    { raw: "YEAR", field: "DATE", read: "date", held: "1999-01-02" },
    { raw: "TRACK", field: "TRACKNUMBER", read: "trackNumber", held: "3" },
    { raw: "DISC", field: "DISCNUMBER", read: "discNumber", held: "2" },
    { raw: "MIXARTIST", field: "REMIXER", read: "remixedBy", held: "Remix" },
  ] as const;

  for (const backend of BACKENDS) {
    for (const format of ALL_APE_FORMATS) {
      it(`[${backend}] ${format.name}: the raw name is stored only when the field is absent`, async () => {
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const edit = async (
          source: Uint8Array,
          update: Record<string, string[]>,
        ): Promise<Uint8Array> => {
          const file = await tl.open(source.slice());
          try {
            file.setProperties(update);
            expect(file.save()).toStrictEqual(true);
            return file.getFileBuffer();
          } finally {
            file.dispose();
          }
        };
        const read = async (bytes: Uint8Array, key: string) => {
          const file = await tl.open(bytes);
          try {
            return file.properties()[key];
          } finally {
            file.dispose();
          }
        };
        const empty = await seedItems(format.path, []);
        const results: Record<string, unknown> = {};
        const expected: Record<string, unknown> = {};
        for (const { raw, field, read: key, held } of PAIRS) {
          const seeded = await edit(empty, { [field]: [held] });
          results[raw] = {
            oneEdit: await read(
              await edit(empty, { [field]: [held], [raw]: ["77"] }),
              key,
            ),
            overHeld: await read(await edit(seeded, { [raw]: ["77"] }), key),
            // BASELINE: nothing to lose, so TagLib's item takes the value.
            absent: await read(await edit(empty, { [raw]: ["77"] }), key),
            fieldRemoved: await read(
              await edit(seeded, { [field]: [], [raw]: ["77"] }),
              key,
            ),
          };
          expected[raw] = {
            oneEdit: [held],
            overHeld: [held],
            absent: ["77"],
            fieldRemoved: ["77"],
          };
        }
        expect(results).toStrictEqual(expected);
      });
    }
  }
});

describe("a property named after an APEv2 item keeps a field held only in ID3v1", () => {
  function id3v1Footer(): Uint8Array {
    const tag = new Uint8Array(128);
    tag.set(enc.encode("TAG"), 0);
    tag.set(enc.encode("1986"), 93);
    tag[126] = 5;
    tag[127] = 255;
    return tag;
  }

  for (const backend of BACKENDS) {
    for (const format of ALL_APE_FORMATS) {
      it(`[${backend}] ${format.name}: the read date and track do not change`, async () => {
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const base = new Uint8Array(await readFile(format.path));
        const results: unknown[] = [];
        for (const update of [
          { YEAR: ["1888"], TRACK: ["77"] },
          { DATE: [], YEAR: ["1888"], TRACKNUMBER: [], TRACK: ["77"] },
        ]) {
          const file = await tl.open(cat(base, id3v1Footer()));
          let saved: Uint8Array;
          try {
            file.setProperties(update);
            expect(file.save()).toStrictEqual(true);
            saved = file.getFileBuffer();
          } finally {
            file.dispose();
          }
          const reopened = await tl.open(saved);
          const { date, trackNumber } = reopened.properties();
          results.push([date, trackNumber]);
          reopened.dispose();
        }
        expect(results).toStrictEqual([
          [["1986"], ["5"]],
          [["1888"], ["77"]],
        ]);
      });
    }
  }
});

describe("APEv2 physical text delta", () => {
  for (const backend of BACKENDS) {
    for (const format of FORMATS) {
      it(`[${backend}] ${format.name}: total-only write keeps TRACK/TRACKNUMBER and persists the total`, async () => {
        for (const via of ["setProperties", "typed"] as const) {
          const src = await seed(format.path);
          const tl = await TagLib.initialize({ forceWasmType: backend });
          const file = await tl.open(src);
          let saved: Uint8Array;
          try {
            if (via === "setProperties") {
              file.setProperties({ TRACKTOTAL: ["12"] });
            } else {
              mergeTagUpdates(file, { totalTracks: 12 });
            }
            expect(file.save()).toStrictEqual(true);
            saved = file.getFileBuffer();
          } finally {
            file.dispose();
          }
          expect(
            itemOf(saved, "TRACK"),
            `${backend}/${format.name}/${via}: canonical TRACK kept`,
          ).toStrictEqual({ key: "TRACK", value: "5", flags: 1 });
          expect(
            itemOf(saved, "TRACKNUMBER"),
            `${backend}/${format.name}/${via}: TRACKNUMBER alias survived the total write`,
          ).toStrictEqual({ key: "TRACKNUMBER", value: "6", flags: 0 });
          expect(
            itemOf(saved, "COMPOSER"),
            `${backend}/${format.name}/${via}: untouched COMPOSER item kept with flag`,
          ).toStrictEqual({ key: "COMPOSER", value: "Old", flags: 1 });
          const reopened = await tl.open(saved);
          try {
            expect(
              reopened.properties().totalTracks,
              `${backend}/${format.name}/${via}: total persisted`,
            ).toStrictEqual(["12"]);
          } finally {
            reopened.dispose();
          }
        }
      });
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

function id3v1Block(comment30: string, track = 0, genre = 17): Uint8Array {
  const block = new Uint8Array(128);
  block.set(enc.encode("TAG"), 0);
  block.set(enc.encode("OldTitle").subarray(0, 30), 3);
  // ID3v1.0 carries a 30-byte comment through byte 126. A non-zero track
  // makes the block ID3v1.1: 28 comment bytes, a zero separator, then the
  // track byte at 126 — never overwrite the 30th comment byte with 0.
  if (track === 0) {
    block.set(enc.encode(comment30).subarray(0, 30), 97);
  } else {
    block.set(enc.encode(comment30).subarray(0, 28), 97);
    block[125] = 0;
    block[126] = track;
  }
  block[127] = genre;
  return block;
}

type TrackMutation = {
  name: string;
  apply: (file: AudioFile) => void;
  expect: "clear" | "nine";
};

const TRACK_MUTATIONS: TrackMutation[] = [
  {
    name: "tag().setTrack(0)",
    apply: (file) => void file.tag().setTrack(0),
    expect: "clear",
  },
  {
    name: "tag().setTrack(9)",
    apply: (file) => void file.tag().setTrack(9),
    expect: "nine",
  },
  {
    name: "setProperty('TRACKNUMBER','')",
    apply: (file) => file.setProperty("TRACKNUMBER", ""),
    expect: "clear",
  },
  {
    name: "removeProperty('TRACKNUMBER')",
    apply: (file) => file.removeProperty("TRACKNUMBER"),
    expect: "clear",
  },
  {
    name: "setProperty('TRACKNUMBER','9')",
    apply: (file) => file.setProperty("TRACKNUMBER", "9"),
    expect: "nine",
  },
  {
    name: "setProperties({TRACKNUMBER:[]})",
    apply: (file) => file.setProperties({ TRACKNUMBER: [] }),
    expect: "clear",
  },
  {
    name: "setProperties({TRACKNUMBER:['9']})",
    apply: (file) => file.setProperties({ TRACKNUMBER: ["9"] }),
    expect: "nine",
  },
];

describe("APEv2 scalar track ownership", () => {
  for (const backend of BACKENDS) {
    for (const format of ALL_APE_FORMATS) {
      for (const seedKind of ["alias-only", "canonical+alias"] as const) {
        const seedBody =
          seedKind === "alias-only"
            ? [apeItem("TRACKNUMBER", "6")]
            : [apeItem("TRACK", "5", true), apeItem("TRACKNUMBER", "6")];

        it(`[${backend}] ${format.name}: scalar getter agrees (${seedKind})`, async () => {
          const seedBytes = await seedItems(format.path, seedBody);
          const tl = await TagLib.initialize({ forceWasmType: backend });
          const file = await tl.open(seedBytes);
          try {
            expect(
              file.tag().track,
              `${backend} ${seedKind} scalar track`,
            ).toStrictEqual(seedKind === "alias-only" ? 6 : 5);
          } finally {
            file.dispose();
          }
        });

        for (const mutation of TRACK_MUTATIONS) {
          it(`[${backend}] ${format.name}: ${mutation.name} (${seedKind})`, async () => {
            const seedBytes = await seedItems(format.path, seedBody);
            const tl = await TagLib.initialize({ forceWasmType: backend });
            const file = await tl.open(seedBytes);
            let saved: Uint8Array;
            try {
              mutation.apply(file);
              expect(file.save()).toStrictEqual(true);
              saved = file.getFileBuffer();
            } finally {
              file.dispose();
            }
            if (mutation.expect === "clear") {
              expect(itemOf(saved, "TRACK")).toBeUndefined();
              expect(itemOf(saved, "TRACKNUMBER")).toBeUndefined();
            } else {
              expect(itemOf(saved, "TRACK")?.key).toStrictEqual("TRACK");
              expect(itemOf(saved, "TRACK")?.value).toStrictEqual("9");
              expect(itemOf(saved, "TRACKNUMBER")).toBeUndefined();
              const reopened = await tl.open(saved);
              try {
                expect(reopened.tag().track).toStrictEqual(9);
              } finally {
                reopened.dispose();
              }
            }
          });
        }
      }
    }
  }
});

describe("APEv2 ID3v1 v1.0 comment preservation", () => {
  const comment30 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123";

  for (const backend of BACKENDS) {
    for (const format of ALL_APE_FORMATS) {
      it(`[${backend}] ${format.name}: unrelated property edit keeps the 30-byte comment`, async () => {
        const base = new Uint8Array(await readFile(format.path));
        const seedBytes = cat(
          base,
          apev2Tag([apeItem("COMPOSER", "Old")]),
          id3v1Block(comment30),
        );
        const expectedTail = id3v1Block(comment30);
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const file = await tl.open(seedBytes);
        let saved: Uint8Array;
        try {
          file.setProperties({ COMPOSER: ["New"] });
          expect(file.save()).toStrictEqual(true);
          saved = file.getFileBuffer();
        } finally {
          file.dispose();
        }
        expect(
          saved.subarray(saved.length - 128),
          `${backend}/${format.name}: untouched ID3v1 block stays byte-identical`,
        ).toStrictEqual(expectedTail);
        expect(
          itemOf(saved, "COMPOSER"),
          `${backend}/${format.name}: the property edit actually landed`,
        ).toStrictEqual({ key: "COMPOSER", value: "New", flags: 0 });
      });
    }
  }
});

describe("APEv2-family ID3v1 numbers from property writes", () => {
  // TagLib's Tag::setProperties() sets the ID3v1 year and track to 0 unless
  // the whole value is one integer (tag.cpp:114-136), so a full date or a
  // "3/12" pair cleared them; the field takes the number the typed getters read.
  for (const backend of BACKENDS) {
    for (const format of ALL_APE_FORMATS) {
      it(`[${backend}] ${format.name}: DATE and TRACKNUMBER writes keep the ID3v1 year and track`, async () => {
        const base = new Uint8Array(await readFile(format.path));
        const seedBytes = cat(
          base,
          apev2Tag([apeItem("COMPOSER", "Old")]),
          id3v1Block("Short", 1),
        );
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const file = await tl.open(seedBytes);
        let saved: Uint8Array;
        try {
          file.setProperties({ DATE: ["2025-05-01"], TRACKNUMBER: ["3/12"] });
          expect(file.save()).toStrictEqual(true);
          saved = file.getFileBuffer();
        } finally {
          file.dispose();
        }
        const tail = saved.subarray(saved.length - 128);
        expect(
          {
            year: new TextDecoder("latin1").decode(tail.subarray(93, 97)),
            track: tail[126],
          },
          `${backend}/${format.name}: ID3v1 year and track`,
        ).toStrictEqual({ year: "2025", track: 3 });
      });
    }
  }
});

describe("APEv2-family ID3v1 v1.0 comment edits", () => {
  for (const backend of BACKENDS) {
    for (const format of ALL_APE_FORMATS) {
      it(`[${backend}] ${format.name}: a 28-character comment edit over a v1.0 comment is not reverted`, async () => {
        const seedBytes = cat(
          new Uint8Array(await readFile(format.path)),
          id3v1Block("ABCDEFGHIJKLMNOPQRSTUVWXYZ0123"),
        );
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const file = await tl.open(seedBytes);
        let saved: Uint8Array;
        try {
          file.tag().setComment("ABCDEFGHIJKLMNOPQRSTUVWXYZ01");
          expect(file.save()).toStrictEqual(true);
          saved = file.getFileBuffer();
        } finally {
          file.dispose();
        }
        expect(
          new TextDecoder("latin1").decode(
            saved.subarray(saved.length - 31, saved.length - 1),
          ),
          `${backend}/${format.name}: ID3v1 holds the edited comment`,
        ).toStrictEqual("ABCDEFGHIJKLMNOPQRSTUVWXYZ01\0\0");
      });
    }
  }
});

// TagLib's save drops an ID3v1 tag that isEmpty() reports empty, and its
// getters read a genre byte outside the list (250) and a year such as "????"
// as nothing, so a footer holding only such a value was deleted.
describe("APEv2-family ID3v1 footer read as empty", () => {
  function storedOnly(field: "genre" | "year"): Uint8Array {
    const block = new Uint8Array(128);
    block.set(enc.encode("TAG"), 0);
    block[127] = field === "genre" ? 250 : 255;
    if (field === "year") block.set(enc.encode("????"), 93);
    return block;
  }

  for (const backend of BACKENDS) {
    for (const format of ALL_APE_FORMATS) {
      for (const field of ["genre", "year"] as const) {
        it(`[${backend}] ${format.name}: an unrelated edit keeps a footer whose only value is a ${field} TagLib cannot read`, async () => {
          const block = storedOnly(field);
          const seedBytes = cat(
            new Uint8Array(await readFile(format.path)),
            apev2Tag([apeItem("COMPOSER", "Old")]),
            block,
          );
          const tl = await TagLib.initialize({ forceWasmType: backend });
          const file = await tl.open(seedBytes);
          let saved: Uint8Array;
          try {
            file.setProperty("composer", "Edited");
            expect(file.save()).toStrictEqual(true);
            saved = file.getFileBuffer();
          } finally {
            file.dispose();
          }
          expect(
            saved.subarray(saved.length - 128),
            `${backend}/${format.name}: the ID3v1 footer is byte-identical`,
          ).toStrictEqual(block);
        });
      }
    }
  }
});

describe("APEv2 slash-form track total reconciliation", () => {
  for (const backend of BACKENDS) {
    for (const format of FORMATS) {
      it(`[${backend}] ${format.name}: a total write reconciles physical TRACK and preserves flags`, async () => {
        const src = await seedItems(format.path, [
          apeItem("TRACK", "3/12", true),
          apeItem("COMPOSER", "Old", true),
        ]);
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const file = await tl.open(src);
        let saved: Uint8Array;
        try {
          file.setProperties({ TRACKTOTAL: ["11"] });
          expect(file.save(), `${backend}/${format.name}: save`).toStrictEqual(
            true,
          );
          saved = file.getFileBuffer();
        } finally {
          file.dispose();
        }
        expect(
          itemOf(saved, "TRACK"),
          `${backend}/${format.name}: physical TRACK without the old total`,
        ).toStrictEqual({ key: "TRACK", value: "3", flags: 1 });
        expect(
          itemOf(saved, "COMPOSER"),
          `${backend}/${format.name}: untouched item and flag`,
        ).toStrictEqual({ key: "COMPOSER", value: "Old", flags: 1 });
        const reopened = await tl.open(saved);
        try {
          expect(
            reopened.properties().trackNumber,
            `${backend}/${format.name}: projected track`,
          ).toStrictEqual(["3"]);
          expect(reopened.properties().totalTracks).toStrictEqual(["11"]);
        } finally {
          reopened.dispose();
        }
      });
    }
  }
});
