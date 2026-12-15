/**
 * Cross-backend parity for RAW property strings (taglib-qpl).
 *
 * The WASI backend used to coerce the five `FIELD_NUMERIC` property keys
 * through `toInt()` at the msgpack wire boundary, so `properties()` answered
 * "3" for an on-disk `TRACKNUMBER` of "03" — and, worse, "3" for "3/12",
 * destroying the total on any read-modify-write. Emscripten passes the
 * `StringList` through verbatim and was always correct, so these tests pin
 * WASI to Emscripten's answer.
 *
 * The `PropertyMap` surface is the RAW text surface; the numeric narrowing
 * belongs to the typed surfaces (`tag().track`, `readTags()`), which are
 * asserted here too so the fix can't over-correct and break them.
 */

import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { readFile, rm, writeFile } from "node:fs/promises";
import {
  cleanupTempFiles,
  createTempFile,
  patchFlacComments,
} from "./test-utils.ts";
import { TagLib } from "../src/taglib.ts";
import {
  applyTags,
  clearTags,
  readTags,
} from "../src/simple/tag-operations.ts";
import { FIXTURE_PATH } from "./shared-fixtures.ts";
import { mergeTagUpdates } from "../src/utils/tag-mapping.ts";
import type { AudioFile } from "../src/taglib/audio-file-interface.ts";

const BACKENDS = ["wasi", "emscripten"] as const;
type Backend = (typeof BACKENDS)[number];

afterAll(cleanupTempFiles);

/**
 * Formats grouped by how the shim treats their track field. The distinction is
 * NOT "text versus binary on disk" — ID3v2 TRCK is a text frame — but whether
 * `split_intpair_properties` / `merge_intpair_properties` reinterpret an
 * "n/total" value, which is what decides the expected `properties()` shape.
 */

/** Zero-padding survives verbatim, and so does "n/total": no int-pair handling. */
const PLAIN_TRACK_FORMATS = ["flac", "ogg", "wav"] as const;

/**
 * The shim splits "n/total" into trackNumber + totalTracks on read and merges it
 * back on write. Zero-padding without a "/" is untouched, so these formats
 * appear in both the padded cases and the split cases below.
 */
const INT_PAIR_FORMATS = ["mp3", "m4a"] as const;

/** Every format whose track field is a string on disk, so padding can survive. */
const PADDABLE_TRACK_FORMATS = ["mp3", "flac", "ogg", "wav"] as const;

/**
 * MP4 `trkn` is a pair of binary integers, so even "03" is unrepresentable —
 * both backends must normalize it, and that is correct rather than a defect.
 */
const INT_PAIR_FORMAT = "m4a";

/**
 * Zero-padded values carrying no "/", so no format's int-pair handling
 * reinterprets them and every paddable format must round-trip them verbatim.
 */
const RAW_TRACK_VALUES = ["03", "003"] as const;

const taglibs = {} as Record<Backend, TagLib>;

beforeAll(async () => {
  for (const backend of BACKENDS) {
    taglibs[backend] = await TagLib.initialize({ forceWasmType: backend });
  }
});

/** Copy a fixture to a temp path so each case mutates an isolated file. */
async function tempCopy(format: string): Promise<string> {
  const src = new Uint8Array(
    await readFile(FIXTURE_PATH[format as keyof typeof FIXTURE_PATH]),
  );
  const tmp = await createTempFile(`.${format}`);
  await writeFile(tmp, src);
  return tmp;
}

/**
 * Write `props` through `backend` as the file's whole PropertyMap (every other
 * key is cleared) and persist the result to `path`.
 */
async function seedProperties(
  backend: Backend,
  path: string,
  props: Record<string, string[]>,
): Promise<void> {
  const file = await taglibs[backend].open(path);
  try {
    const cleared = Object.fromEntries(
      Object.keys(file.properties()).map((key) => [key, []]),
    );
    file.setProperties({ ...cleared, ...props });
    file.save();
    const buf = file.getFileBuffer();
    await writeFile(path, buf);
  } finally {
    file.dispose();
  }
}

async function readProperty(
  backend: Backend,
  path: string,
  key: string,
): Promise<string[] | undefined> {
  const file = await taglibs[backend].open(path);
  try {
    return (file.properties() as Record<string, string[]>)[key];
  } finally {
    file.dispose();
  }
}

describe("properties() raw-string fidelity (taglib-qpl)", () => {
  // "3/12" has no int-pair reinterpretation on these formats, so the raw
  // string must survive verbatim — this is the data-loss case from taglib-qpl.
  for (const format of PLAIN_TRACK_FORMATS) {
    it(`round-trips trackNumber "3/12" verbatim on both backends [${format}]`, async () => {
      for (const backend of BACKENDS) {
        const path = await tempCopy(format);
        try {
          await seedProperties(backend, path, { trackNumber: ["3/12"] });
          for (const reader of BACKENDS) {
            expect(
              await readProperty(reader, path, "trackNumber"),
              `${reader} disagrees about a file written by ${backend}`,
            ).toStrictEqual(["3/12"]);
          }
        } finally {
          await rm(path).catch(() => {});
        }
      }
    });
  }

  for (const value of RAW_TRACK_VALUES) {
    for (const format of PADDABLE_TRACK_FORMATS) {
      it(`round-trips trackNumber ${JSON.stringify(
        value,
      )} identically on both backends [${format}]`, async () => {
        // Seed once per backend so the WRITE path is exercised on each, then
        // assert both backends read back the value they were given.
        for (const backend of BACKENDS) {
          const path = await tempCopy(format);
          try {
            await seedProperties(backend, path, { trackNumber: [value] });
            const readByWriter = await readProperty(
              backend,
              path,
              "trackNumber",
            );
            expect(
              readByWriter,
              `${backend} lost the raw string it wrote`,
            ).toStrictEqual([value]);

            // And the OTHER backend must agree about the same bytes.
            for (const reader of BACKENDS) {
              expect(
                await readProperty(reader, path, "trackNumber"),
                `${reader} disagrees about a file written by ${backend}`,
              ).toStrictEqual([value]);
            }
          } finally {
            await rm(path).catch(() => {});
          }
        }
      });
    }
  }

  // Formerly a PINNED DIVERGENCE: the shim split "3/12" into
  // trackNumber + totalTracks for MPEG/MP4 while Emscripten reported the raw
  // string, so the same file read differently per backend — and once the raw
  // string became a public typed field, the same input produced different FILES.
  // The shim no longer transforms the PropertyMap at all, so the raw string is
  // canonical everywhere and the backends agree by construction (taglib-asg).
  for (const format of INT_PAIR_FORMATS) {
    it(`reports "3/12" raw and identically on both backends [${format}]`, async () => {
      for (const backend of BACKENDS) {
        const path = await tempCopy(format);
        try {
          await seedProperties(backend, path, { trackNumber: ["3/12"] });
          for (const reader of BACKENDS) {
            const file = await taglibs[reader].open(path);
            try {
              const props = file.properties() as Record<string, string[]>;
              expect(
                props.trackNumber,
                `${reader} did not report the raw pair`,
              ).toStrictEqual(["3/12"]);
              expect(
                props.totalTracks,
                `${reader} still splits the pair into a separate total`,
              ).toStrictEqual(undefined);
            } finally {
              file.dispose();
            }
          }
          // The total stays reachable on the TYPED surface, where narrowing is
          // additive and cannot destroy the raw value.
          const tags = await readTags(path);
          expect(tags.trackNumber).toStrictEqual("3/12");
          expect(tags.track).toStrictEqual(3);
          expect(tags.totalTracks).toStrictEqual(12);
        } finally {
          await rm(path).catch(() => {});
        }
      }
    });
  }

  it(`normalizes to a bare integer on both backends [${INT_PAIR_FORMAT}]`, async () => {
    // Documented format constraint, not a defect: MP4 trkn is a binary int
    // pair, so "03" cannot survive. Both backends must agree it becomes "3".
    for (const backend of BACKENDS) {
      const path = await tempCopy(INT_PAIR_FORMAT);
      try {
        await seedProperties(backend, path, { trackNumber: ["03"] });
        expect(await readProperty(backend, path, "trackNumber")).toStrictEqual([
          "3",
        ]);
      } finally {
        await rm(path).catch(() => {});
      }
    }
  });

  // The other four FIELD_NUMERIC keys are the same defect class. BPM is the
  // one that loses PRECISION rather than padding, so it is the sharpest case.
  const OTHER_NUMERIC_CASES: Array<[string, string]> = [
    ["bpm", "120.5"],
    ["discNumber", "01"],
    ["totalDiscs", "02"],
    ["totalTracks", "012"],
  ];

  for (const [key, value] of OTHER_NUMERIC_CASES) {
    it(`round-trips ${key} ${JSON.stringify(
      value,
    )} identically on both backends [flac]`, async () => {
      for (const backend of BACKENDS) {
        const path = await tempCopy("flac");
        try {
          await seedProperties(backend, path, { [key]: [value] });
          expect(await readProperty(backend, path, key)).toStrictEqual([value]);
        } finally {
          await rm(path).catch(() => {});
        }
      }
    });
  }
});

describe("read-modify-write preserves an untouched raw track total", () => {
  // The data-loss case: TRACKNUMBER="3/12" on a format with no int-pair split.
  // Editing ONLY the title must not rewrite the track field at all.
  for (const format of PLAIN_TRACK_FORMATS) {
    it(`keeps "3/12" across a title-only applyTags [${format}]`, async () => {
      const path = await tempCopy(format);
      try {
        await seedProperties("emscripten", path, { trackNumber: ["3/12"] });

        const out = await applyTags(path, { title: "Unrelated edit" });
        await writeFile(path, out);

        for (const reader of BACKENDS) {
          expect(
            await readProperty(reader, path, "trackNumber"),
            `${reader} sees a truncated total after a title-only edit`,
          ).toStrictEqual(["3/12"]);
        }
      } finally {
        await rm(path).catch(() => {});
      }
    });
  }
});

describe("readTags() preserves the raw track string", () => {
  // Fixing only the wire boundary left this path lossy: readTags() kept just
  // the numeric `track`, so applyTags(readTags()) — the copy-tags-between-
  // formats flow in AGENTS.md — wrote back a bare "3" and destroyed the total.
  it("survives a readTags() -> applyTags() round-trip [flac]", async () => {
    const path = await tempCopy("flac");
    try {
      await seedProperties("emscripten", path, { trackNumber: ["3/12"] });

      const tags = await readTags(path);
      expect(tags.trackNumber, "raw string must be exposed").toStrictEqual(
        "3/12",
      );
      expect(tags.track, "numeric mirror still narrows").toStrictEqual(3);

      await writeFile(path, await applyTags(path, tags));

      for (const reader of BACKENDS) {
        expect(
          await readProperty(reader, path, "trackNumber"),
          `${reader} sees a truncated total after a readTags round-trip`,
        ).toStrictEqual(["3/12"]);
      }
    } finally {
      await rm(path).catch(() => {});
    }
  });

  it("prefers an explicit raw trackNumber over a numeric track [flac]", async () => {
    const path = await tempCopy("flac");
    try {
      await writeFile(
        path,
        await applyTags(path, { track: 9, trackNumber: "3/12" }),
      );
      expect(
        await readProperty("emscripten", path, "trackNumber"),
      ).toStrictEqual(["3/12"]);
    } finally {
      await rm(path).catch(() => {});
    }
  });
});

describe("the numeric track mirror never outlives its raw string", () => {
  // Both cases used to leave a stale `track` behind on WASI only.
  it("clearing via setProperty removes the value on both backends [flac]", async () => {
    for (const backend of BACKENDS) {
      const path = await tempCopy("flac");
      try {
        await seedProperties("emscripten", path, { trackNumber: ["9"] });
        const file = await taglibs[backend].open(path);
        try {
          file.setProperty("trackNumber", "");
          expect(
            file.properties().trackNumber,
            `${backend} still reports a cleared track in-handle`,
          ).toStrictEqual(undefined);
          file.save();
          await writeFile(path, file.getFileBuffer());
        } finally {
          file.dispose();
        }
        expect(
          await readProperty("emscripten", path, "trackNumber"),
          `${backend} wrote the stale number back to disk`,
        ).toStrictEqual(undefined);
      } finally {
        await rm(path).catch(() => {});
      }
    }
  });

  it("an unparseable setProperty value drops the mirror on both backends [flac]", async () => {
    for (const backend of BACKENDS) {
      const path = await tempCopy("flac");
      try {
        await seedProperties("emscripten", path, { trackNumber: ["5"] });
        const file = await taglibs[backend].open(path);
        try {
          file.setProperty("trackNumber", "unknown");
          expect(
            file.tag().track,
            `${backend} reports a stale numeric track`,
          ).toStrictEqual(0);
        } finally {
          file.dispose();
        }
      } finally {
        await rm(path).catch(() => {});
      }
    }
  });
});

describe("typed surfaces still narrow to numbers", () => {
  // Guard against over-correcting: the RAW string belongs to properties(),
  // but tag().track and readTags() promise numbers and must keep delivering
  // them — including from a value the PropertyMap reports as "3/12".
  for (const backend of BACKENDS) {
    it(`tag().track is the leading integer of "3/12" [${backend}]`, async () => {
      const path = await tempCopy("flac");
      try {
        await seedProperties(backend, path, { trackNumber: ["3/12"] });
        const file = await taglibs[backend].open(path);
        try {
          expect(file.properties().trackNumber).toStrictEqual(["3/12"]);
          expect(file.tag().track).toStrictEqual(3);
        } finally {
          file.dispose();
        }
      } finally {
        await rm(path).catch(() => {});
      }
    });
  }

  it("readTags() reports track and bpm as numbers", async () => {
    const path = await tempCopy("flac");
    try {
      await seedProperties("emscripten", path, {
        trackNumber: ["03"],
        bpm: ["120.5"],
      });
      const tags = await readTags(path);
      expect(tags.track).toStrictEqual(3);
      expect(tags.bpm).toStrictEqual(120);
    } finally {
      await rm(path).catch(() => {});
    }
  });

  it("setTrack() is visible on the raw properties() surface", async () => {
    // The numeric mirror and the raw string must not drift apart in-handle.
    for (const backend of BACKENDS) {
      const path = await tempCopy("flac");
      try {
        const file = await taglibs[backend].open(path);
        try {
          file.tag().setTrack(7);
          expect(file.properties().trackNumber).toStrictEqual(["7"]);
          expect(file.tag().track).toStrictEqual(7);
        } finally {
          file.dispose();
        }
      } finally {
        await rm(path).catch(() => {});
      }
    }
  });
});

describe("setTrack(value, total) writes an explicit pair (taglib-ix1s)", () => {
  const PAIR_FORMATS = ["mp3", "m4a"] as const;
  type PairFormat = (typeof PAIR_FORMATS)[number];

  /** The on-disk track field: TRCK frame text for mp3, the trkn item for m4a. */
  async function readRawTrack(
    backend: Backend,
    buf: Uint8Array,
    format: PairFormat,
  ): Promise<string | undefined> {
    const file = await taglibs[backend].open(buf);
    try {
      if (format === "m4a") return file.getMP4Item("trkn");
      const frames = file.getId3v2Frames("TRCK");
      if (frames.length === 0) return undefined;
      expect(frames.length, "expected exactly one TRCK frame").toStrictEqual(1);
      // Text frame body: 1 encoding byte, then the value.
      return new TextDecoder()
        .decode(frames[0].data.slice(1))
        .replace(/\0+$/, "");
    } finally {
      file.dispose();
    }
  }

  /** Seed a stated pair (when given), apply setTrack, save, read the field back. */
  async function rawAfterSetTrack(
    backend: Backend,
    format: PairFormat,
    seed: string | undefined,
    args: [value: number, total?: number],
  ): Promise<string | undefined> {
    const path = await tempCopy(format);
    try {
      if (seed !== undefined) {
        await seedProperties("emscripten", path, { trackNumber: [seed] });
      }
      const file = await taglibs[backend].open(path);
      let buf: Uint8Array;
      try {
        file.tag().setTrack(...args);
        file.save();
        buf = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      return await readRawTrack(backend, buf, format);
    } finally {
      await rm(path).catch(() => {});
    }
  }

  for (const format of PAIR_FORMATS) {
    for (const backend of BACKENDS) {
      it(`writes the explicit total [${format}][${backend}]`, async () => {
        expect(
          await rawAfterSetTrack(backend, format, undefined, [5, 11]),
        ).toStrictEqual("5/11");
        expect(
          await rawAfterSetTrack(backend, format, "3/12", [5, 11]),
        ).toStrictEqual("5/11");
      });

      it(`writes the bare number when total is omitted [${format}][${backend}]`, async () => {
        expect(
          await rawAfterSetTrack(backend, format, "3/12", [7]),
        ).toStrictEqual("7");
      });

      it(`writes the bare number for a non-positive total [${format}][${backend}]`, async () => {
        expect(
          await rawAfterSetTrack(backend, format, "3/12", [7, 0]),
        ).toStrictEqual("7");
        expect(
          await rawAfterSetTrack(backend, format, "3/12", [7, -1]),
        ).toStrictEqual("7");
      });

      it(`clears on a non-positive value even with a total [${format}][${backend}]`, async () => {
        expect(
          await rawAfterSetTrack(backend, format, "3/12", [0, 11]),
        ).toBeUndefined();
      });
    }
  }
});

describe("the date/year mirror obeys the same rules as trackNumber/track", () => {
  // taglib-iyfr: the raw/mirror rule was hand-written at seven sites, and the
  // copies drifted — only the trackNumber/track copy had been fixed, so BOTH
  // taglib-qpl defects were still live for date/year on WASI. Generalizing the
  // rule fixed them; these pin the two pairs to one behaviour.
  const PAIRS: Array<
    [raw: string, numericOf: (f: AudioFile) => number | undefined]
  > = [
    ["date", (f) => f.tag().year],
    ["trackNumber", (f) => f.tag().track],
  ];

  for (const backend of BACKENDS) {
    for (const [raw, readNumeric] of PAIRS) {
      it(`drops the numeric mirror when ${raw} becomes unparseable [${backend}]`, async () => {
        const path = await tempCopy("flac");
        try {
          await seedProperties("emscripten", path, { [raw]: ["1975"] });
          const file = await taglibs[backend].open(path);
          try {
            file.setProperty(raw, "unknown");
            expect(
              readNumeric(file),
              `${backend}: stale numeric mirror for ${raw}`,
            ).toStrictEqual(0);
          } finally {
            file.dispose();
          }
        } finally {
          await rm(path).catch(() => {});
        }
      });

      it(`clears both halves when ${raw} is set to "" [${backend}]`, async () => {
        const path = await tempCopy("flac");
        try {
          await seedProperties("emscripten", path, { [raw]: ["1975"] });
          const file = await taglibs[backend].open(path);
          try {
            file.setProperty(raw, "");
            expect(
              (file.properties() as Record<string, string[]>)[raw],
              `${backend}: ${raw} not cleared`,
            ).toStrictEqual(undefined);
            expect(
              readNumeric(file),
              `${backend}: mirror not cleared`,
            ).toStrictEqual(0);
          } finally {
            file.dispose();
          }
        } finally {
          await rm(path).catch(() => {});
        }
      });
    }
  }
});

describe("an empty value survives a save and is visible on both backends (taglib-yc1x)", () => {
  // taglib-yc1x generalises past TCON: ANY ID3v2 frame whose PropertyMap
  // projection is empty was destroyed by a WASI save that changed nothing.
  // Measured on the reference library, the empty-valued keys that actually
  // occur are barcode / label / replayGainTrackGain — once claimed to be
  // "unaffected because dropped consistently", which was wrong: the frame is
  // deleted from disk. The non-empty case is the control, so a blanket
  // "TXXX survives" regression cannot make this pass vacuously.
  for (const backend of BACKENDS) {
    // Both rows must survive. The non-empty row is the CONTROL: without it a
    // blanket "TXXX survives" regression would make the empty row vacuous.
    for (const [label, seeded] of [
      ["empty", ""],
      ["non-empty", "0123456789"],
    ] as const) {
      it(`keeps an ${label} TXXX:BARCODE across a no-op open+save [${backend}]`, async () => {
        const path = await tempCopy("mp3");
        try {
          await seedProperties(backend, path, { barcode: [seeded] });

          // Count the BARCODE frame specifically. The fixture already carries a
          // Copyright TXXX, so any assertion on TXXX *count* passes whether or
          // not BARCODE survives — a check that cannot fail.
          const barcodeFrames = async () => {
            const f = await taglibs.emscripten.open(path);
            try {
              return f
                .getId3v2Frames("TXXX")
                .filter((fr) =>
                  new TextDecoder().decode(fr.data).includes("BARCODE"),
                ).length;
            } finally {
              f.dispose();
            }
          };

          expect(
            await barcodeFrames(),
            "seed did not land — the rest of this test would be vacuous",
          ).toStrictEqual(1);

          const file = await taglibs[backend].open(path);
          try {
            file.save();
            await writeFile(path, file.getFileBuffer());
          } finally {
            file.dispose();
          }

          expect(
            await barcodeFrames(),
            `${backend} destroyed the ${label} TXXX:BARCODE on a save that changed nothing`,
          ).toStrictEqual(1);
        } finally {
          await rm(path).catch(() => {});
        }
      });
    }
  }

  // Whether an empty value can be stored AT ALL is a property of the container,
  // not of the backend: a Xiph comment has no representation for an empty field,
  // so FLAC and Ogg drop it while MP3/MP4/RIFF keep it. Both backends must agree
  // per format — the fix is format-agnostic, and the previous attempt at it is
  // recorded as having broken clearing on exactly MP4 and WAV.
  for (const [format, retained] of [
    ["mp3", true],
    ["m4a", true],
    ["wav", true],
    ["flac", false],
    ["ogg", false],
  ] as const) {
    it(`agrees across backends on whether an empty value is storable [${format}]`, async () => {
      const seen: Record<string, string[] | undefined> = {};
      for (const backend of BACKENDS) {
        const path = await tempCopy(format);
        try {
          await seedProperties(backend, path, { barcode: [""] });
          seen[backend] = await readProperty(backend, path, "barcode");
        } finally {
          await rm(path).catch(() => {});
        }
      }
      expect(seen).toStrictEqual({
        wasi: retained ? [""] : undefined,
        emscripten: retained ? [""] : undefined,
      });
    });
  }

  // An empty value and an absent value are different states, and properties()
  // must say so identically on both backends. This is the read-side half of
  // taglib-yc1x: WASI collapsed "frame present, value empty" into undefined,
  // which is also why clearTags() could not name the field to remove it.
  it("reports an empty-valued property identically on both backends (taglib-yc1x)", async () => {
    const path = await tempCopy("mp3");
    try {
      await seedProperties("emscripten", path, { barcode: [""] });
      const seen: Record<string, unknown> = {};
      for (const backend of BACKENDS) {
        const file = await taglibs[backend].open(path);
        try {
          seen[backend] = (
            file.properties() as Record<string, string[]>
          ).barcode;
        } finally {
          file.dispose();
        }
      }
      expect(seen).toStrictEqual({ wasi: [""], emscripten: [""] });
    } finally {
      await rm(path).catch(() => {});
    }
  });
});

describe("removeProperty (taglib-qyw2)", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] removes a property through save`, async () => {
      const taglib = taglibs[backend];
      const src = new Uint8Array(await readFile(FIXTURE_PATH.mp3));

      const seed = await taglib.open(src);
      seed.setProperty("album", "to-remove");
      seed.save();
      const seeded = seed.getFileBuffer();
      seed.dispose();

      const reopened = await taglib.open(seeded);
      expect(
        reopened.getProperty("album")?.[0],
        `${backend}: seed did not write the property`,
      ).toStrictEqual("to-remove");
      reopened.removeProperty("album");
      reopened.save();
      const removed = reopened.getFileBuffer();
      reopened.dispose();

      const final = await taglib.open(removed);
      expect(
        final.getProperty("album")?.[0],
        `${backend}: removeProperty did not persist through save`,
      ).toStrictEqual(undefined);
      final.dispose();
    });

    it(`[${backend}] removeProperty clears an MP4 freeform-backed property from the raw file`, async () => {
      // The read surface masks an empty-valued freeform atom ("" reads as
      // absent), so only the raw-bytes assertion can fail on the residue
      // defect: before the fix, [""] wrote an empty iTunNORM atom that
      // survived the save (taglib-qyw2 review).
      const taglib = taglibs[backend];
      const src = new Uint8Array(await readFile(FIXTURE_PATH.m4a));

      const seed = await taglib.open(src);
      seed.setProperty("appleSoundCheck", "to-remove");
      seed.save();
      const seeded = seed.getFileBuffer();
      seed.dispose();
      expect(
        new TextDecoder().decode(seeded).includes("ITUNNORM"),
        `${backend}: seed did not write the freeform atom`,
      ).toStrictEqual(true);

      const file = await taglib.open(seeded);
      file.removeProperty("appleSoundCheck");
      file.save();
      const removed = file.getFileBuffer();
      file.dispose();
      expect(
        new TextDecoder().decode(removed).includes("ITUNNORM"),
        `${backend}: empty freeform atom survives removeProperty`,
      ).toStrictEqual(false);
    });
  }
});

describe("getProperty array shape (taglib-sip2)", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] returns ALL values for a multi-value property`, async () => {
      const taglib = taglibs[backend];
      const src = new Uint8Array(await readFile(FIXTURE_PATH.mp3));

      const file = await taglib.open(src);
      file.setProperties({ genre: ["Rock", "Alternative"] });
      file.save();
      const buf = file.getFileBuffer();
      file.dispose();

      const reopened = await taglib.open(buf);
      const values = reopened.getProperty("genre");
      expect(
        values,
        `${backend}: getProperty must return every value, not just the first`,
      ).toStrictEqual(["Rock", "Alternative"]);
      // Scalar access is the documented `?.[0]` idiom.
      expect(values?.[0]).toStrictEqual("Rock");
      expect(reopened.getProperty("genre")?.[0]).toStrictEqual("Rock");
      // Absent keys read as undefined, not [].
      expect(reopened.getProperty("totallyAbsentKey")).toStrictEqual(undefined);
      reopened.dispose();
    });
  }
});
