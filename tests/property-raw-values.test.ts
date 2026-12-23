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
 * Formats grouped by how their track field is stored. The distinction is NOT
 * "text versus binary on disk" — ID3v2 TRCK is a text frame — but whether the
 * format keeps "n/total" in one field (the combined form,
 * src/capi/taglib_pair_totals.h), which decides the expected `properties()`
 * shape.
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
    // Later steps patch the ID3v1 tag this makes.
    file.save({ id3v1: "write" });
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

        const out = (await applyTags(path, { title: "Unrelated edit" })).bytes;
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

      await writeFile(path, (await applyTags(path, tags)).bytes);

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
        (await applyTags(path, { track: 9, trackNumber: "3/12" })).bytes,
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

describe("setTrack() preserves an existing track total (taglib-eq3)", () => {
  // ID3v2::Tag::setTrack replaces the whole TRCK frame, so Emscripten wrote a
  // bare "7" over a "3/12" and destroyed the total, while WASI preserved it via
  // its separate totalTracks field. Asserted on the RAW TRCK frame bytes so the
  // check is identical on both backends despite their different PropertyMap
  // presentation of an int pair.
  for (const backend of BACKENDS) {
    it(`keeps the total when setting only the number [${backend}]`, async () => {
      const path = await tempCopy("mp3");
      try {
        await seedProperties("emscripten", path, { trackNumber: ["3/12"] });

        const file = await taglibs[backend].open(path);
        try {
          file.tag().setTrack(7);
          file.save();
          await writeFile(path, file.getFileBuffer());
        } finally {
          file.dispose();
        }

        const reopened = await taglibs[backend].open(path);
        try {
          const frames = reopened.getId3v2Frames("TRCK");
          expect(
            frames.length,
            "expected exactly one TRCK frame",
          ).toStrictEqual(1);
          // Text frame body: 1 encoding byte, then the value.
          const raw = new TextDecoder()
            .decode(frames[0].data.slice(1))
            .replace(/\0+$/, "");
          expect(raw, `${backend} dropped the track total`).toStrictEqual(
            "7/12",
          );
          expect(reopened.tag().track).toStrictEqual(7);
        } finally {
          reopened.dispose();
        }
      } finally {
        await rm(path).catch(() => {});
      }
    });
  }

  // setTrack(0) is a CLEAR, not a renumbering: it must not stage "0/12". Asserts
  // the in-handle state AND the saved file, because a first version of the fix
  // staged "0/12" while the save path happened to drop it — the file looked right
  // and properties() did not, so either half alone misses a direction.
  for (const backend of BACKENDS) {
    it(`setTrack(0) clears the field rather than zeroing the pair [${backend}]`, async () => {
      const path = await tempCopy("mp3");
      try {
        await seedProperties("emscripten", path, { trackNumber: ["3/12"] });
        const file = await taglibs[backend].open(path);
        try {
          file.tag().setTrack(0);
          expect(
            file.properties().trackNumber,
            `${backend} staged a zeroed pair instead of clearing`,
          ).toStrictEqual(undefined);
          expect(file.tag().track).toStrictEqual(0);
          file.save();
          await writeFile(path, file.getFileBuffer());
        } finally {
          file.dispose();
        }

        // And the on-disk half: the WASI merge can resurrect "0/<total>" on an
        // int-pair format, which the in-handle assertion above cannot see.
        const reopened = await taglibs[backend].open(path);
        try {
          expect(
            (reopened.properties() as Record<string, string[]>).trackNumber,
            `${backend}: a cleared track came back from disk`,
          ).toStrictEqual(undefined);
        } finally {
          reopened.dispose();
        }
      } finally {
        await rm(path).catch(() => {});
      }
    });
  }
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

      it(`keeps the stated pair when total is omitted [${format}][${backend}]`, async () => {
        expect(
          await rawAfterSetTrack(backend, format, "3/12", [7]),
        ).toStrictEqual("7/12");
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

describe("an MPEG save keeps a TRCK/TDRC that narrows to 0 (taglib-9m0w)", () => {
  // DATA LOSS, both backends. MPEG::File::read() ends with ID3v1Tag(true)
  // (mpegfile.cpp:511-512), so ID3v1Tag() is never null and the v1 -> v2 half of
  // MPEG::File::save()'s Duplicate pass (mpegfile.cpp:221-222) runs on EVERY
  // save, even for a file carrying no ID3v1 tag at all. That pass is
  // Tag::duplicate(v1, v2, overwrite=false), whose guard is
  //
  //     if(target->track() == 0) target->setTrack(source->track());
  //
  // and ID3v2::Tag::track() narrows the frame text with String::toInt(). A vinyl
  // "A1" therefore reads 0 — indistinguishable from an ABSENT frame — so the
  // empty ID3v1 source makes this setTrack(0), which id3v2tag.cpp:309-315
  // defines as removeFrames("TRCK"). An ordinary open + save deleted the value
  // with no error and no signal on read. year/TDRC dies by the same chain via
  // setYear(0).
  //
  // The trigger is exactly "the frame is present but the typed getter reads 0",
  // so these cases are the boundary. Values narrowing to a positive int were
  // never affected and are pinned below so the fix cannot over-correct.
  const NARROWS_TO_ZERO: Array<
    [frameId: string, property: string, value: string]
  > = [
    // Vinyl side/track numbering, which rippers emit — the reported case.
    ["TRCK", "trackNumber", "A1"],
    ["TRCK", "trackNumber", "B2"],
    ["TRCK", "trackNumber", "Side A"],
    ["TRCK", "trackNumber", "0"],
    ["TDRC", "date", "unknown"],
    ["TDRC", "date", "n/a"],
  ];

  /** ID3v2 text-frame body: one encoding byte (UTF-8) then the value. */
  function textFrameBody(value: string): Uint8Array {
    const encoded = new TextEncoder().encode(value);
    const body = new Uint8Array(encoded.length + 1);
    body[0] = 0x03;
    body.set(encoded, 1);
    return body;
  }

  /**
   * Seed a frame that the defect destroys, WITHOUT going through the property
   * write path — a raw write to an ID3v1-mapped ID trips the taglib-b67
   * DoNotDuplicate hatch, so it is the one route that survives the defect. That
   * keeps the no-op-save assertions below independent of the write path, which
   * this defect breaks too and which is asserted separately.
   */
  async function seedRawFrame(
    path: string,
    frameId: string,
    value: string,
  ): Promise<void> {
    const file = await taglibs.emscripten.open(path);
    try {
      file.setId3v2Frames(frameId, [textFrameBody(value)]);
      file.save();
      await writeFile(path, file.getFileBuffer());
    } finally {
      file.dispose();
    }
  }

  for (const backend of BACKENDS) {
    for (const [frameId, property, value] of NARROWS_TO_ZERO) {
      it(`keeps ${frameId} ${JSON.stringify(
        value,
      )} across a no-op open+save [${backend}]`, async () => {
        const path = await tempCopy("mp3");
        try {
          await seedRawFrame(path, frameId, value);
          expect(
            await readProperty("emscripten", path, property),
            "seed did not land — the rest of this test would be vacuous",
          ).toStrictEqual([value]);

          // The reported scenario: open and save, changing nothing at all.
          const file = await taglibs[backend].open(path);
          try {
            file.save();
            await writeFile(path, file.getFileBuffer());
          } finally {
            file.dispose();
          }

          for (const reader of BACKENDS) {
            expect(
              await readProperty(reader, path, property),
              `${backend} deleted ${frameId} on a save that changed nothing`,
            ).toStrictEqual([value]);
          }
        } finally {
          await rm(path).catch(() => {});
        }
      });

      it(`can write ${frameId} ${JSON.stringify(
        value,
      )} through setProperties [${backend}]`, async () => {
        // The same duplication pass runs after a property write, so the value
        // could not be written at all — not just not preserved.
        const path = await tempCopy("mp3");
        try {
          await seedProperties(backend, path, { [property]: [value] });
          expect(
            await readProperty("emscripten", path, property),
            `${backend} could not write ${frameId}=${value}`,
          ).toStrictEqual([value]);
        } finally {
          await rm(path).catch(() => {});
        }
      });
    }
  }

  // TCON dies by the same chain, and the first fix missed it. ID3v2::Tag::genre()
  // maps a purely numeric field through ID3v1::genre(n) (id3v2tag.cpp:200-217),
  // which answers "" for an index outside the ID3v1 list -- so a TCON of "255"
  // reads back empty while the frame is plainly there. Tag::duplicate's
  // `if(target->genre().isEmpty()) target->setGenre(source->genre())` then calls
  // setGenre(""), which is defined as removeFrames("TCON").
  //
  // Asserted on the raw frame: the loss under test is the frame itself.
  //
  // Both backends now. WASI used to lose this frame by a second route
  // (taglib-yc1x): an empty-valued property was dropped at the msgpack boundary,
  // so GENRE never reached the snapshot and setProperties() removed the frame.
  //
  // The [emscripten] instance is a BASELINE — it passed before the yc1x fix and
  // asserts cross-backend agreement. The [wasi] instance is the guard: it fails
  // against the defect.
  for (const backend of BACKENDS) {
    it(`keeps a numeric TCON across an unrelated edit [${backend}]`, async () => {
      const path = await tempCopy("mp3");
      try {
        await seedRawFrame(path, "TCON", "255");
        const seeded = await taglibs[backend].open(path);
        try {
          expect(
            seeded.getId3v2Frames("TCON").length,
            "seed did not land — the rest of this test would be vacuous",
          ).toStrictEqual(1);
        } finally {
          seeded.dispose();
        }

        const file = await taglibs[backend].open(path);
        try {
          file.setProperty("composer", "Edited");
          file.save();
          await writeFile(path, file.getFileBuffer());
        } finally {
          file.dispose();
        }

        const reopened = await taglibs.emscripten.open(path);
        try {
          expect(
            reopened.getId3v2Frames("TCON").length,
            `${backend} deleted TCON on a save that changed nothing`,
          ).toStrictEqual(1);
        } finally {
          reopened.dispose();
        }
      } finally {
        await rm(path).catch(() => {});
      }
    });
  }

  // Guards against over-correcting. The fix replaces the destructive Duplicate
  // pass with an equivalent one, so BOTH directions of the ID3v1 <-> ID3v2 sync
  // must still happen.
  for (const backend of BACKENDS) {
    it(`still writes the ID3v1 tag alongside a preserved TRCK [${backend}]`, async () => {
      const path = await tempCopy("mp3");
      try {
        await seedRawFrame(path, "TRCK", "A1");
        const file = await taglibs[backend].open(path);
        try {
          file.save({ id3v1: "write" });
          await writeFile(path, file.getFileBuffer());
        } finally {
          file.dispose();
        }

        const bytes = new Uint8Array(await readFile(path));
        expect(
          new TextDecoder().decode(
            bytes.slice(bytes.length - 128, bytes.length - 125),
          ),
          `${backend} stopped writing the ID3v1 tag`,
        ).toStrictEqual("TAG");
      } finally {
        await rm(path).catch(() => {});
      }
    });

    it(`an edit fills no absent TRCK from the ID3v1 tag [${backend}]`, async () => {
      // v1 -> v2: the half that carries the defect still has a legitimate job,
      // and protecting a hidden TDRC on the same file must not cost it. A frame
      // that is genuinely ABSENT still has to be filled in from ID3v1.
      //
      // Both backends now agree here. They did not before taglib-nft5: WASI's
      // declarative save writes the JS snapshot through
      // MPEG::File::setProperties(), which rewrites the ID3v1 tag too
      // (mpegfile.cpp:191-192), and the generic Tag::setProperties() zeroes every
      // field the map omits. The map only ever describes ID3v2, so ID3v1's track
      // was ERASED — and the fill-in then had nothing left to copy. Preserving
      // the ID3v1-only value across that write restores both halves at once.
      const path = await tempCopy("mp3");
      try {
        // Clear every frame, then seed only the hidden TDRC — no TRCK.
        await seedProperties("emscripten", path, { title: ["Kiss"] });
        await seedRawFrame(path, "TDRC", "unknown");
        expect(
          await readProperty("emscripten", path, "trackNumber"),
          "fixture still carries a TRCK, so the fill-in cannot be observed",
        ).toStrictEqual(undefined);

        // Patch the ID3v1.1 track byte in place (offset 125 is 0, 126 is track).
        const seeded = new Uint8Array(await readFile(path));
        expect(
          new TextDecoder().decode(
            seeded.slice(seeded.length - 128, seeded.length - 125),
          ),
          "expected an ID3v1 tag to patch",
        ).toStrictEqual("TAG");
        seeded[seeded.length - 3] = 0x00;
        seeded[seeded.length - 2] = 5;
        await writeFile(path, seeded);

        const file = await taglibs[backend].open(path);
        try {
          file.setProperty("composer", "Edited");
          file.save();
          await writeFile(path, file.getFileBuffer());
        } finally {
          file.dispose();
        }

        // Shown from ID3v1, and copied nowhere.
        const reread = await taglibs[backend].open(path);
        const trackFrames = reread.getId3v2Frames("TRCK").length;
        reread.dispose();
        expect([
          await readProperty("emscripten", path, "trackNumber"),
          trackFrames,
        ]).toStrictEqual([["5"], 0]);

        // And the ID3v1 tag still holds its own copy: the write must PRESERVE
        // the value, not move it. Reading it back by hand because properties()
        // never surfaces ID3v1 (TagUnion returns ID3v2's map wholesale).
        const saved = new Uint8Array(await readFile(path));
        expect(
          saved[saved.length - 2],
          `${backend} erased the ID3v1 track byte`,
        ).toStrictEqual(5);
        expect(
          await readProperty("emscripten", path, "date"),
          `${backend} destroyed the hidden TDRC`,
        ).toStrictEqual(["unknown"]);
      } finally {
        await rm(path).catch(() => {});
      }
    });

    it(`still narrows a normal date and track [${backend}]`, async () => {
      const path = await tempCopy("mp3");
      try {
        await seedProperties(backend, path, {
          date: ["1986-03-25"],
          trackNumber: ["3/12"],
        });
        const file = await taglibs[backend].open(path);
        try {
          expect(file.properties().date).toStrictEqual(["1986-03-25"]);
          expect(file.properties().trackNumber).toStrictEqual(["3/12"]);
          expect(file.tag().year).toStrictEqual(1986);
          expect(file.tag().track).toStrictEqual(3);
        } finally {
          file.dispose();
        }
      } finally {
        await rm(path).catch(() => {});
      }
    });
  }
});

describe("an empty value survives a save on both backends (taglib-yc1x)", () => {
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
      it(`keeps an ${label} TXXX:BARCODE across an unrelated edit [${backend}]`, async () => {
        const path = await tempCopy("mp3");
        try {
          // As a raw frame: a property write stores no empty value.
          const seeding = await taglibs[backend].open(path);
          try {
            seeding.setId3v2Frames("TXXX", [
              ...seeding.getId3v2Frames("TXXX").map((fr) => fr.data),
              new TextEncoder().encode(`\u0003BARCODE\0${seeded}`),
            ]);
            seeding.save();
            await writeFile(path, seeding.getFileBuffer());
          } finally {
            seeding.dispose();
          }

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
            file.setProperty("composer", "Edited");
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

  // The documented copy-tags flow feeds a value read FROM a file back in AS a
  // caller's input. Attempt B's fix destroyed the very frame it existed to save
  // this way — TCON went 1 -> 0 — because the empty value it taught the boundary
  // to carry then read back as "delete this". The fix compares against the FILE
  // instead of guessing intent, so an unchanged empty value is a no-op.
  //
  // NOTE the loop varies the SEED backend only: readTags/applyTags are the
  // simple API, which always uses the default backend (WASI on Node). Neither
  // instance is an Emscripten baseline — both exercise the WASI round trip, one
  // on a file Emscripten wrote. Both fail against the defect.
  for (const backend of BACKENDS) {
    it(`readTags -> applyTags keeps a numeric TCON [seeded by ${backend}]`, async () => {
      const path = await tempCopy("mp3");
      try {
        await seedProperties(backend, path, { genre: ["255"] });
        const tconCount = async () => {
          const f = await taglibs.emscripten.open(path);
          try {
            return f.getId3v2Frames("TCON").length;
          } finally {
            f.dispose();
          }
        };
        expect(
          await tconCount(),
          "seed did not land — the rest of this test would be vacuous",
        ).toStrictEqual(1);

        await writeFile(
          path,
          (await applyTags(path, await readTags(path))).bytes,
        );

        expect(
          await tconCount(),
          `${backend}: the round trip destroyed the frame it exists to preserve`,
        ).toStrictEqual(1);
      } finally {
        await rm(path).catch(() => {});
      }
    });
  }
});

describe("ID3v1-only values are visible, writable and clearable (taglib-nft5)", () => {
  // properties() used to report ID3v2's map alone (TagUnion::properties(),
  // tagunion.cpp:108-114), so a value living only in ID3v1 was INVISIBLE. Every
  // problem in this area came from that: the declarative save could not carry
  // what it could not see, so it erased it; preserving it in C++ instead then
  // made a deliberate clear inexpressible, because clearTags() builds its map
  // from properties() and so could never name the field it needed to remove.
  //
  // Surfacing the value on READ settles both: a round-trip carries it, and a
  // clear can finally address it.

  /** An MP3 whose ID3v2 lacks `frameId` while ID3v1 carries `value`. */
  async function id3v1Only(
    field: "title" | "track",
    value: string,
  ): Promise<string> {
    const path = await tempCopy("mp3");
    // A non-empty ID3v2 that deliberately omits the field under test, and a
    // save so TagLib writes the ID3v1 tag this then patches.
    await seedProperties("emscripten", path, { artist: ["KeepArtist"] });
    const bytes = new Uint8Array(await readFile(path));
    const tag = bytes.length - 128;
    expect(
      new TextDecoder().decode(bytes.slice(tag, tag + 3)),
      "expected an ID3v1 tag to patch",
    ).toStrictEqual("TAG");
    if (field === "title") {
      bytes.set(new Uint8Array(30), tag + 3);
      bytes.set(new TextEncoder().encode(value), tag + 3);
    } else {
      bytes[bytes.length - 3] = 0x00; // ID3v1.1 marker
      bytes[bytes.length - 2] = Number(value);
    }
    await writeFile(path, bytes);
    return path;
  }

  for (const backend of BACKENDS) {
    it(`reports an ID3v1-only value from properties() [${backend}]`, async () => {
      const path = await id3v1Only("title", "GhostTitle");
      try {
        expect(
          await readProperty(backend, path, "title"),
          `${backend} cannot see a value held only in ID3v1`,
        ).toStrictEqual(["GhostTitle"]);
      } finally {
        await rm(path).catch(() => {});
      }
    });

    it(`clearTags() removes an ID3v1-only value [${backend}]`, async () => {
      // The regression this redesign exists to kill: the value came back as a
      // ghost in ID3v2 after a clear, because the clear could not name it.
      const path = await id3v1Only("title", "GhostTitle");
      try {
        await writeFile(path, await clearTags(path));
        expect(
          await readProperty(backend, path, "title"),
          `${backend}: a cleared ID3v1 value came back`,
        ).toStrictEqual(undefined);
        const file = await taglibs[backend].open(path);
        try {
          expect(
            file.tag().title,
            `${backend}: stale typed title`,
          ).toStrictEqual("");
        } finally {
          file.dispose();
        }
      } finally {
        await rm(path).catch(() => {});
      }
    });

    // The read above goes through properties(), so a save that zeroes the
    // ID3v1 track byte would stay hidden until 2b; this asserts the byte.
    it(`an unrelated edit keeps the ID3v1-only track byte on disk [${backend}]`, async () => {
      const path = await id3v1Only("track", "5");
      try {
        const file = await taglibs[backend].open(path);
        let saved: Uint8Array;
        try {
          file.setProperty("title", "Unrelated edit");
          file.save();
          saved = file.getFileBuffer();
        } finally {
          file.dispose();
        }
        const v1 = saved.subarray(saved.length - 128);
        expect(
          new TextDecoder("latin1").decode(v1.subarray(0, 3)),
        ).toStrictEqual("TAG");
        expect(
          [v1[125], v1[126]],
          `${backend}: the ID3v1.1 track byte changed`,
        ).toStrictEqual([0, 5]);
      } finally {
        await rm(path).catch(() => {});
      }
    });

    it(`carries an ID3v1-only track through an unrelated edit [${backend}]`, async () => {
      // And the original defect: an ordinary save must not lose it.
      const path = await id3v1Only("track", "5");
      try {
        const file = await taglibs[backend].open(path);
        try {
          file.setProperty("title", "Unrelated edit");
          file.save();
          await writeFile(path, file.getFileBuffer());
        } finally {
          file.dispose();
        }
        expect(
          await readProperty(backend, path, "trackNumber"),
          `${backend} lost an ID3v1-only track across an unrelated edit`,
        ).toStrictEqual(["5"]);
      } finally {
        await rm(path).catch(() => {});
      }
    });
  }
});

describe("a described COMM does not attract a duplicate (taglib-o3sl)", () => {
  // CommentsFrame keys a DESCRIBED frame as "COMMENT:<DESC>", so a file whose
  // only comment carries a description (the usual iTunes shape) has no bare
  // COMMENT key, and merge_id3v1_only_properties fills it from ID3v1. The map
  // MUST carry that value — ID3v1's own comment is written from the same map and
  // withholding it CLEARS ID3v1, which is why suppressing the merge was tried
  // and reverted — so the spurious frame is withdrawn after the write instead.
  function commFrame(description: string, text: string): Uint8Array {
    return Uint8Array.from([
      0x03,
      ...new TextEncoder().encode("eng"),
      ...new TextEncoder().encode(description),
      0x00,
      ...new TextEncoder().encode(text),
    ]);
  }

  /** ID3v1's comment field begins 31 bytes before the end of the file. */
  async function seedDescribedComment(backend: Backend): Promise<string> {
    const path = await tempCopy("mp3");
    const file = await taglibs[backend].open(path);
    try {
      file.setProperties({ title: ["Song"], artist: ["Band"] });
      file.setId3v2Frames("COMM", [commFrame("iTunNORM", " 00000A1B")]);
      file.save({ id3v1: "write" });
      await writeFile(path, file.getFileBuffer());
    } finally {
      file.dispose();
    }
    const bytes = new Uint8Array(await readFile(path));
    const tag = bytes.length - 128;
    expect(
      new TextDecoder().decode(bytes.slice(tag, tag + 3)),
      "expected an ID3v1 tag to patch",
    ).toStrictEqual("TAG");
    bytes.set(new Uint8Array(30), tag + 97);
    bytes.set(new TextEncoder().encode("V1RealComment"), tag + 97);
    await writeFile(path, bytes);
    return path;
  }

  const id3v1Comment = (bytes: Uint8Array) =>
    new TextDecoder()
      .decode(bytes.slice(bytes.length - 31, bytes.length - 1))
      .replace(/\0/g, "")
      .trim();

  for (const backend of BACKENDS) {
    it(`keeps one COMM and the ID3v1 comment across an unrelated edit [${backend}]`, async () => {
      const path = await seedDescribedComment(backend);
      try {
        const file = await taglibs[backend].open(path);
        try {
          file.setProperty("composer", "Edited");
          file.save();
          await writeFile(path, file.getFileBuffer());
        } finally {
          file.dispose();
        }

        expect(
          id3v1Comment(new Uint8Array(await readFile(path))),
          `${backend} destroyed the ID3v1 comment`,
        ).toStrictEqual("V1RealComment");
        const reopened = await taglibs[backend].open(path);
        try {
          const frames = reopened.getId3v2Frames("COMM");
          expect(
            frames.length,
            `${backend} added a duplicate COMM frame`,
          ).toStrictEqual(1);
          // The COUNT alone blessed silent data loss: withdrawing the bare frame
          // before the typed COMMENT mirror ran left setComment() with no bare
          // frame to write to, so it fell through to the DESCRIBED frame and
          // overwrote the Sound Check value — still exactly one frame. Assert
          // what the defect actually destroys.
          const text = new TextDecoder("latin1").decode(frames[0].data);
          expect(
            text.includes(" 00000A1B"),
            `${backend} overwrote the described frame's payload: ${JSON.stringify(
              text,
            )}`,
          ).toStrictEqual(true);
        } finally {
          reopened.dispose();
        }
      } finally {
        await rm(path).catch(() => {});
      }
    });

    it(`keeps one COMM across an unrelated property write [${backend}]`, async () => {
      // The reopened half of taglib-o3sl. A bare Emscripten save never calls
      // setProperties, so the no-op case above cannot fail there; it is
      // setProperty/setProperties round-tripping the merged map through
      // file->setProperties() that materialises the spurious bare frame.
      const path = await seedDescribedComment(backend);
      try {
        const file = await taglibs[backend].open(path);
        try {
          file.setProperty("album", "NewAlbum");
          file.save();
          await writeFile(path, file.getFileBuffer());
        } finally {
          file.dispose();
        }

        expect(
          id3v1Comment(new Uint8Array(await readFile(path))),
          `${backend} destroyed the ID3v1 comment`,
        ).toStrictEqual("V1RealComment");
        expect(
          await readProperty(backend, path, "album"),
          `${backend} lost the property write itself`,
        ).toStrictEqual(["NewAlbum"]);
        const reopened = await taglibs[backend].open(path);
        try {
          const frames = reopened.getId3v2Frames("COMM");
          expect(
            frames.length,
            `${backend} added a duplicate COMM frame`,
          ).toStrictEqual(1);
          const text = new TextDecoder("latin1").decode(frames[0].data);
          expect(
            text.includes(" 00000A1B"),
            `${backend} overwrote the described frame's payload: ${JSON.stringify(
              text,
            )}`,
          ).toStrictEqual(true);
        } finally {
          reopened.dispose();
        }
      } finally {
        await rm(path).catch(() => {});
      }
    });

    it(`still writes a comment the caller actually set [${backend}]`, async () => {
      // The withdrawal must take back only the value that came from ID3v1.
      const path = await seedDescribedComment(backend);
      try {
        const file = await taglibs[backend].open(path);
        try {
          file.setProperty("comment", "CallerSet");
          file.save();
          await writeFile(path, file.getFileBuffer());
        } finally {
          file.dispose();
        }
        expect(
          await readProperty(backend, path, "comment"),
          `${backend} withdrew a comment the caller set`,
        ).toStrictEqual(["CallerSet"]);
      } finally {
        await rm(path).catch(() => {});
      }
    });
  }
});

// A save fills a field ID3v2 lacks from ID3v1. ID3v2 holds a list of comments
// as TXXX:COMMENT (TagLib's FrameFactory), which TagLib's comment() getter does
// not see, so the fill added the ID3v1 comment to the list (taglib-mfmy.29).
describe("an MPEG save adds no ID3v1 copy of a field ID3v2 holds in another frame", () => {
  const text = (value: string) => new TextEncoder().encode(value);

  async function saved(
    backend: Backend,
    source: Uint8Array,
    edit: (file: AudioFile) => void,
  ): Promise<Uint8Array> {
    const file = await taglibs[backend].open(source.slice());
    try {
      edit(file);
      expect(file.save({ id3v1: "write" })).toStrictEqual(true);
      return file.getFileBuffer();
    } finally {
      file.dispose();
    }
  }

  function withId3v1Title(source: Uint8Array, value: string): Uint8Array {
    const bytes = source.slice();
    const tag = bytes.length - 128;
    expect(new TextDecoder().decode(bytes.slice(tag, tag + 3))).toBe("TAG");
    bytes.fill(0, tag + 3, tag + 33);
    bytes.set(text(value), tag + 3);
    return bytes;
  }

  for (const backend of BACKENDS) {
    it(`[${backend}] a comment list reads back as written`, async () => {
      const source = new Uint8Array(await readFile(FIXTURE_PATH.mp3));
      const lists = [
        ["a", "b"],
        ["", "x"],
        ["x", ""],
      ];
      const results: unknown[] = [];
      for (const list of lists) {
        const once = await saved(backend, source, (file) =>
          file.setProperties({ comment: list }),
        );
        const twice = await saved(backend, once, () => {});
        for (const bytes of [once, twice]) {
          const file = await taglibs[backend].open(bytes);
          results.push(file.properties().comment);
          file.dispose();
        }
      }
      // TagLib drops an empty entry from an ID3v2.4 text frame on read.
      expect(results).toStrictEqual([
        ["a", "b"],
        ["a", "b"],
        ["x"],
        ["x"],
        ["x"],
        ["x"],
      ]);
    });

    it(`[${backend}] an unrelated edit keeps a title held only as TXXX:TITLE as it is`, async () => {
      const source = new Uint8Array(await readFile(FIXTURE_PATH.mp3));
      const seeded = withId3v1Title(
        await saved(backend, source, (file) => {
          file.setId3v2Frames("TIT2", []);
          file.setId3v2Frames("TXXX", [
            Uint8Array.from([3, ...text("TITLE"), 0, ...text("Held")]),
          ]);
        }),
        "FromV1",
      );
      const file = await taglibs[backend].open(
        await saved(backend, seeded, (edited) =>
          edited.setProperty("composer", "Edited"),
        ),
      );
      try {
        expect(file.properties().title).toStrictEqual(["Held"]);
      } finally {
        file.dispose();
      }
    });
  }
});

// A tag with a total field of its own takes a new total there, and the number then
// carries none, so the file states it once and one edit or two store the same.
describe("a new total over a stored 'n/t' is stored once", () => {
  type Edit = (file: AudioFile) => void;
  const EDITS: Record<string, Edit> = {
    "both at once": (file) =>
      file.setProperties({
        trackNumber: ["4"],
        totalTracks: ["10"],
        discNumber: ["2"],
        totalDiscs: ["5"],
      }),
    "number, then total": (file) => {
      file.setProperty("trackNumber", "4");
      file.setProperty("totalTracks", "10");
      file.setProperty("discNumber", "2");
      file.setProperty("totalDiscs", "5");
    },
    "total, then number": (file) => {
      file.setProperty("totalTracks", "10");
      file.setProperty("trackNumber", "4");
      file.setProperty("totalDiscs", "5");
      file.setProperty("discNumber", "2");
    },
    "total only": (file) => {
      file.setProperty("totalTracks", "10");
      file.setProperty("totalDiscs", "5");
    },
    "the read with a new total": (file) =>
      file.setProperties({
        ...file.properties(),
        totalTracks: ["10"],
        totalDiscs: ["5"],
      }),
    "number only": (file) => {
      file.setProperty("trackNumber", "4");
      file.setProperty("discNumber", "2");
    },
    "a pair with its total": (file) =>
      file.setProperties({
        trackNumber: ["4/10"],
        totalTracks: ["10"],
        discNumber: ["2/5"],
        totalDiscs: ["5"],
      }),
    "the same total": (file) => {
      file.setProperty("totalTracks", "9");
      file.setProperty("totalDiscs", "3");
    },
    "no total": (file) => {
      file.removeProperty("totalTracks");
      file.removeProperty("totalDiscs");
    },
  };
  const BOTH = ["4", "10", "2", "5"];
  const STORED = {
    "both at once": BOTH,
    "number, then total": BOTH,
    "total, then number": BOTH,
    "total only": ["3", "10", "1", "5"],
    "the read with a new total": ["3", "10", "1", "5"],
    "number only": ["4/9", undefined, "2/3", undefined],
    "a pair with its total": ["4/10", undefined, "2/5", undefined],
    "the same total": ["3/9", undefined, "1/3", undefined],
    "no total": ["3", undefined, "1", undefined],
  };

  for (const format of ["flac", "ogg", "opus", "wv", "mka", "wma"] as const) {
    it(`[${format}]`, async () => {
      for (const writer of BACKENDS) {
        const stored: Record<string, (string | undefined)[]> = {};
        for (const [name, edit] of Object.entries(EDITS)) {
          const path = await tempCopy(format);
          await seedProperties(writer, path, {
            trackNumber: ["3/9"],
            discNumber: ["1/3"],
          });
          const file = await taglibs[writer].open(path);
          try {
            edit(file);
            file.save();
            await writeFile(path, file.getFileBuffer());
          } finally {
            file.dispose();
          }
          const reopened = await taglibs[writer].open(path);
          try {
            const props = reopened.properties();
            stored[name] = [
              props.trackNumber,
              props.totalTracks,
              props.discNumber,
              props.totalDiscs,
            ].map((values) => values?.join("|"));
          } finally {
            reopened.dispose();
          }
        }
        expect(stored, writer).toStrictEqual(STORED);
      }
    });
  }
});

describe("track and disc totals land in the standard on-disk field", () => {
  // Every totals test in the suite used FLAC, which stores TRACKTOTAL as its own
  // Vorbis field — so nothing covered the formats where the total belongs INSIDE
  // the number field (ID3v2 TRCK/TPOS, MP4 trkn/disk). A caller supplying
  // separate track + totalTracks must still end up with the combined form there,
  // or ordinary players show no total.
  for (const format of ["mp3", "m4a"] as const) {
    it(`stores a separate track/disc total in the combined field [${format}]`, async () => {
      for (const writer of BACKENDS) {
        const path = await tempCopy(format);
        try {
          const file = await taglibs[writer].open(path);
          try {
            mergeTagUpdates(file, {
              track: 3,
              totalTracks: 12,
              discNumber: 1,
              totalDiscs: 2,
            });
            file.save();
            await writeFile(path, file.getFileBuffer());
          } finally {
            file.dispose();
          }

          for (const reader of BACKENDS) {
            const reopened = await taglibs[reader].open(path);
            try {
              const props = reopened.properties() as Record<string, string[]>;
              expect(
                props.trackNumber,
                `${reader} reading a file written by ${writer}: the track total is not in the combined field`,
              ).toStrictEqual(["3/12"]);
              expect(
                props.discNumber,
                `${reader} reading a file written by ${writer}: the disc total is not in the combined field`,
              ).toStrictEqual(["1/2"]);
              // And not ALSO stashed in a separate tag.
              expect(props.totalTracks).toStrictEqual(undefined);
              expect(props.totalDiscs).toStrictEqual(undefined);
            } finally {
              reopened.dispose();
            }
          }
        } finally {
          await rm(path).catch(() => {});
        }
      }
    });

    it(`folds a separate setProperty total write [${format}]`, async () => {
      for (const writer of BACKENDS) {
        const path = await tempCopy(format);
        try {
          const file = await taglibs[writer].open(path);
          try {
            file.setProperty("TRACKNUMBER", "3");
            file.setProperty("TRACKTOTAL", "12");
            file.setProperty("DISCNUMBER", "1");
            file.setProperty("DISCTOTAL", "2");
            file.save();
            await writeFile(path, file.getFileBuffer());
          } finally {
            file.dispose();
          }

          for (const reader of BACKENDS) {
            expect(
              await readProperty(reader, path, "trackNumber"),
              `${reader} reading a file written by ${writer}`,
            ).toStrictEqual(["3/12"]);
            expect(
              await readProperty(reader, path, "discNumber"),
              `${reader} reading a file written by ${writer}`,
            ).toStrictEqual(["1/2"]);
            expect(
              await readProperty(reader, path, "totalTracks"),
            ).toStrictEqual(undefined);
            expect(
              await readProperty(reader, path, "totalDiscs"),
            ).toStrictEqual(undefined);
          }
        } finally {
          await rm(path).catch(() => {});
        }
      }
    });

    it(`a typed total replaces a denominator the file already states [${format}]`, async () => {
      for (const writer of BACKENDS) {
        const path = await tempCopy(format);
        try {
          await seedProperties("emscripten", path, {
            trackNumber: ["3/12"],
            discNumber: ["1/2"],
          });

          const file = await taglibs[writer].open(path);
          try {
            mergeTagUpdates(file, { totalTracks: 11, totalDiscs: 3 });
            file.save();
            await writeFile(path, file.getFileBuffer());
          } finally {
            file.dispose();
          }

          for (const reader of BACKENDS) {
            expect(
              await readProperty(reader, path, "trackNumber"),
              `${reader} reading a file written by ${writer}: the typed track total did not replace the stated denominator`,
            ).toStrictEqual(["3/11"]);
            expect(
              await readProperty(reader, path, "discNumber"),
              `${reader} reading a file written by ${writer}: the typed disc total did not replace the stated denominator`,
            ).toStrictEqual(["1/3"]);
          }
        } finally {
          await rm(path).catch(() => {});
        }
      }
    });

    it(`a typed total with a bare number replaces the denominator [${format}]`, async () => {
      for (const writer of BACKENDS) {
        const path = await tempCopy(format);
        try {
          await seedProperties("emscripten", path, { trackNumber: ["3/12"] });

          const file = await taglibs[writer].open(path);
          try {
            mergeTagUpdates(file, { track: 5, totalTracks: 11 });
            file.save();
            await writeFile(path, file.getFileBuffer());
          } finally {
            file.dispose();
          }

          for (const reader of BACKENDS) {
            expect(
              await readProperty(reader, path, "trackNumber"),
              `${reader} reading a file written by ${writer}: the bare number + typed total did not replace the denominator`,
            ).toStrictEqual(["5/11"]);
          }
        } finally {
          await rm(path).catch(() => {});
        }
      }
    });

    it(`a setProperty total replaces the denominator [${format}]`, async () => {
      for (const writer of BACKENDS) {
        const path = await tempCopy(format);
        try {
          await seedProperties("emscripten", path, {
            trackNumber: ["3/12"],
            discNumber: ["1/2"],
          });

          const file = await taglibs[writer].open(path);
          try {
            file.setProperty("TOTALTRACKS", "11");
            file.setProperty("DISCTOTAL", "3");
            file.save();
            await writeFile(path, file.getFileBuffer());
          } finally {
            file.dispose();
          }

          for (const reader of BACKENDS) {
            expect(
              await readProperty(reader, path, "trackNumber"),
              `${reader} reading a file written by ${writer}: the total write did not replace the stated denominator`,
            ).toStrictEqual(["3/11"]);
            expect(
              await readProperty(reader, path, "discNumber"),
              `${reader} reading a file written by ${writer}: the disc total write did not replace the stated denominator`,
            ).toStrictEqual(["1/3"]);
          }
        } finally {
          await rm(path).catch(() => {});
        }
      }
    });

    it(`a total-only setProperties pairs with the existing number [${format}]`, async () => {
      for (const writer of BACKENDS) {
        const path = await tempCopy(format);
        try {
          await seedProperties("emscripten", path, {
            trackNumber: ["3/12"],
            discNumber: ["1/2"],
          });

          const file = await taglibs[writer].open(path);
          try {
            file.setProperties({ TRACKTOTAL: ["11"], DISCTOTAL: ["3"] });
            file.save();
            await writeFile(path, file.getFileBuffer());
          } finally {
            file.dispose();
          }

          for (const reader of BACKENDS) {
            expect(
              await readProperty(reader, path, "trackNumber"),
              `${reader} reading a file written by ${writer}: the total-only write did not pair with the number`,
            ).toStrictEqual(["3/11"]);
            expect(
              await readProperty(reader, path, "discNumber"),
              `${reader} reading a file written by ${writer}: the disc total-only write did not pair with the number`,
            ).toStrictEqual(["1/3"]);
          }
        } finally {
          await rm(path).catch(() => {});
        }
      }
    });

    it(`encodes a total with no number as 0/<total> [${format}]`, async () => {
      for (const writer of BACKENDS) {
        for (const surface of ["setProperty", "setProperties"] as const) {
          const path = await tempCopy(format);
          try {
            // Seed the no-number state the edge is about.
            const seed = await taglibs[writer].open(path);
            try {
              seed.removeProperty("TRACKNUMBER");
              seed.removeProperty("TRACKTOTAL");
              seed.save();
              await writeFile(path, seed.getFileBuffer());
            } finally {
              seed.dispose();
            }

            const file = await taglibs[writer].open(path);
            try {
              if (surface === "setProperty")
                file.setProperty("TRACKTOTAL", "12");
              else file.setProperties({ TRACKTOTAL: ["12"] });
              file.save();
              await writeFile(path, file.getFileBuffer());
            } finally {
              file.dispose();
            }

            for (const reader of BACKENDS) {
              expect(
                await readProperty(reader, path, "trackNumber"),
                `${reader} reading a ${surface} file written by ${writer}: a total with no number encodes the pair as 0/<total>`,
              ).toStrictEqual(["0/12"]);
            }
          } finally {
            await rm(path).catch(() => {});
          }
        }
      }
    });

    it(`treats an empty total write as a clear [${format}]`, async () => {
      for (const writer of BACKENDS) {
        const path = await tempCopy(format);
        try {
          const seed = await taglibs[writer].open(path);
          try {
            seed.setProperty("TRACKNUMBER", "3");
            seed.save();
            await writeFile(path, seed.getFileBuffer());
          } finally {
            seed.dispose();
          }

          const file = await taglibs[writer].open(path);
          try {
            file.removeProperty("TRACKTOTAL");
            file.save();
            await writeFile(path, file.getFileBuffer());
          } finally {
            file.dispose();
          }
          for (const reader of BACKENDS) {
            expect(
              await readProperty(reader, path, "trackNumber"),
              `${reader} reading a file written by ${writer}: empty total must not become "3/"`,
            ).toStrictEqual(["3"]);
            expect(
              await readProperty(reader, path, "totalTracks"),
            ).toStrictEqual(undefined);
          }

          // The same clear expressed as an empty string list.
          const file2 = await taglibs[writer].open(path);
          try {
            file2.setProperties({ TRACKNUMBER: ["4"], TRACKTOTAL: [""] });
            file2.save();
            await writeFile(path, file2.getFileBuffer());
          } finally {
            file2.dispose();
          }
          for (const reader of BACKENDS) {
            expect(
              await readProperty(reader, path, "trackNumber"),
              `${reader} reading a file written by ${writer}: empty total list`,
            ).toStrictEqual(["4"]);
            expect(
              await readProperty(reader, path, "totalTracks"),
              `${reader} reading a file written by ${writer}: empty total list must clear the total`,
            ).toStrictEqual(undefined);
          }
        } finally {
          await rm(path).catch(() => {});
        }
      }
    });

    it(`keeps an existing total when only the number is set [${format}]`, async () => {
      for (const writer of BACKENDS) {
        const path = await tempCopy(format);
        try {
          const seed = await taglibs[writer].open(path);
          try {
            seed.setProperty("TRACKNUMBER", "3/12");
            seed.setProperty("DISCNUMBER", "1/2");
            seed.save();
            await writeFile(path, seed.getFileBuffer());
          } finally {
            seed.dispose();
          }

          const file = await taglibs[writer].open(path);
          try {
            file.setProperty("TRACKNUMBER", "5");
            file.setProperty("DISCNUMBER", "2");
            file.save();
            await writeFile(path, file.getFileBuffer());
          } finally {
            file.dispose();
          }
          for (const reader of BACKENDS) {
            expect(
              await readProperty(reader, path, "trackNumber"),
              `${reader} reading a file written by ${writer}: track total lost`,
            ).toStrictEqual(["5/12"]);
            expect(
              await readProperty(reader, path, "discNumber"),
              `${reader} reading a file written by ${writer}: disc total lost`,
            ).toStrictEqual(["2/2"]);
          }

          // Reverse order: a total written before its number must survive too.
          const fresh = await tempCopy(format);
          try {
            const f = await taglibs[writer].open(fresh);
            try {
              f.setProperty("TRACKTOTAL", "12");
              f.setProperty("TRACKNUMBER", "3");
              f.setProperty("DISCTOTAL", "2");
              f.setProperty("DISCNUMBER", "1");
              f.save();
              await writeFile(fresh, f.getFileBuffer());
            } finally {
              f.dispose();
            }
            for (const reader of BACKENDS) {
              expect(
                await readProperty(reader, fresh, "trackNumber"),
                `${reader} reading a file written by ${writer}: total-before-number`,
              ).toStrictEqual(["3/12"]);
              expect(
                await readProperty(reader, fresh, "discNumber"),
                `${reader} reading a file written by ${writer}: disc total-before-number`,
              ).toStrictEqual(["1/2"]);
            }
          } finally {
            await rm(fresh).catch(() => {});
          }
        } finally {
          await rm(path).catch(() => {});
        }
      }
    });

    it(`the later of a raw pair and a separate total wins [${format}]`, async () => {
      // Last-write-wins on one handle: a total written after a pair replaces
      // the pair's denominator (the reported bug), and a pair written after a
      // total supersedes the total. The read-modify-write rule (a pair in the
      // same update clears a stale separate total) lives in
      // src/capi/taglib_pair_totals.h.
      for (const writer of BACKENDS) {
        for (const [first, second, expected] of [
          ["pair", "total", "3/20"],
          ["total", "pair", "3/12"],
        ] as const) {
          const path = await tempCopy(format);
          try {
            const file = await taglibs[writer].open(path);
            try {
              if (first === "pair") file.setProperty("TRACKNUMBER", "3/12");
              else file.setProperty("TRACKTOTAL", "20");
              if (second === "pair") file.setProperty("TRACKNUMBER", "3/12");
              else file.setProperty("TRACKTOTAL", "20");
              file.save();
              await writeFile(path, file.getFileBuffer());
            } finally {
              file.dispose();
            }
            for (const reader of BACKENDS) {
              expect(
                await readProperty(reader, path, "trackNumber"),
                `${reader} reading a file written by ${writer}: ${first} then ${second}`,
              ).toStrictEqual([expected]);
              expect(
                await readProperty(reader, path, "totalTracks"),
                `${reader} reading a file written by ${writer}: a separate total survived`,
              ).toStrictEqual(undefined);
            }
          } finally {
            await rm(path).catch(() => {});
          }
        }
      }
    });
  }

  it("does not fold totals where the number and total are separate fields [flac]", async () => {
    for (const writer of BACKENDS) {
      const path = await tempCopy("flac");
      try {
        const file = await taglibs[writer].open(path);
        try {
          mergeTagUpdates(file, {
            track: 3,
            totalTracks: 12,
            discNumber: 1,
            totalDiscs: 2,
          });
          file.save();
          await writeFile(path, file.getFileBuffer());
        } finally {
          file.dispose();
        }

        for (const reader of BACKENDS) {
          expect(
            await readProperty(reader, path, "trackNumber"),
            `${reader} reading a file written by ${writer}: FLAC track`,
          ).toStrictEqual(["3"]);
          expect(
            await readProperty(reader, path, "totalTracks"),
            `${reader} reading a file written by ${writer}: FLAC track total`,
          ).toStrictEqual(["12"]);
          expect(
            await readProperty(reader, path, "discNumber"),
            `${reader} reading a file written by ${writer}: FLAC disc`,
          ).toStrictEqual(["1"]);
          expect(
            await readProperty(reader, path, "totalDiscs"),
            `${reader} reading a file written by ${writer}: FLAC disc total`,
          ).toStrictEqual(["2"]);
        }
      } finally {
        await rm(path).catch(() => {});
      }
    }
  });

  it("applyTags({track}) preserves an existing total, like tag().setTrack() [mp3]", async () => {
    // The two write surfaces expressed the same intent and produced different
    // files: setTrack(5) kept "5/12" while applyTags({track:5}) wrote "5".
    const path = await tempCopy("mp3");
    try {
      await seedProperties("emscripten", path, { trackNumber: ["3/12"] });
      await writeFile(path, (await applyTags(path, { track: 5 })).bytes);
      expect(
        await readProperty("emscripten", path, "trackNumber"),
        "applyTags dropped the total that setTrack preserves",
      ).toStrictEqual(["5/12"]);
    } finally {
      await rm(path).catch(() => {});
    }
  });

  // readTags() returns both trackNumber "3/12" and totalTracks 12, so an
  // applyTags() after changing one of them sends a pair and a total that
  // disagree. The one that differs from the file wins (owner, 2026-12-16).
  for (const format of ["mp3", "flac"] as const) {
    it(`a pair and a different total in one edit: the changed one wins [${format}]`, async () => {
      const results: Record<string, unknown> = {};
      for (const [label, update] of [
        ["total changed", { trackNumber: "3/12", totalTracks: 15 }],
        ["pair changed", { trackNumber: "3/20", totalTracks: 12 }],
        ["total cleared", { trackNumber: "3/12", totalTracks: 0 }],
      ] as const) {
        const path = await tempCopy(format);
        try {
          await seedProperties("emscripten", path, { trackNumber: ["3/12"] });
          await writeFile(path, (await applyTags(path, update)).bytes);
          results[label] = {
            trackNumber: await readProperty("wasi", path, "trackNumber"),
            totalTracks: (await readTags(path)).totalTracks,
          };
        } finally {
          await rm(path).catch(() => {});
        }
      }
      expect(results).toStrictEqual({
        // FLAC has a field for the total.
        "total changed": {
          trackNumber: [format === "flac" ? "3" : "3/15"],
          totalTracks: 15,
        },
        "pair changed": { trackNumber: ["3/20"], totalTracks: 20 },
        "total cleared": { trackNumber: ["3"], totalTracks: undefined },
      });
    });
  }

  // An empty entry in a number list is not a number: it gains no "0/t".
  it("an empty entry in a number list stays empty beside a kept total [flac]", async () => {
    const path = await tempCopy("flac");
    try {
      await seedProperties("emscripten", path, { trackNumber: ["3/12"] });
      const results: Record<string, unknown> = {};
      for (const backend of BACKENDS) {
        const file = await taglibs[backend].open(path);
        try {
          file.setProperties({ trackNumber: ["", "4"] });
          results[backend] = {
            trackNumber: file.properties().trackNumber,
            track: file.tag().track,
          };
        } finally {
          file.dispose();
        }
      }
      // TagLib's Vorbis comment drops the empty entry itself; before the fix
      // it became "0/12" and the track read 0.
      expect(results).toStrictEqual({
        wasi: { trackNumber: ["4/12"], track: 4 },
        emscripten: { trackNumber: ["4/12"], track: 4 },
      });
    } finally {
      await rm(path).catch(() => {});
    }
  });

  // "0/12" states only a total: removing it leaves no number to keep, and a
  // total of "0" states none, as setTrack(n, 0) does.
  for (const format of ["mp3", "m4a"] as const) {
    it(`removing the total of a total-only pair removes the field [${format}]`, async () => {
      const results: Array<string[] | undefined> = [];
      const cases: Array<[string, Record<string, string[]>]> = [
        ["0/12", { TRACKTOTAL: [] }],
        ["3/12", { TRACKTOTAL: ["0"] }],
        ["3/12", { TRACKTOTAL: [" 0"] }],
        ["3/12", { TRACKNUMBER: ["3/12"], TRACKTOTAL: [] }],
      ];
      for (const [seed, edit] of cases) {
        const path = await tempCopy(format);
        try {
          await seedProperties("emscripten", path, { trackNumber: [seed] });
          const file = await taglibs.wasi.open(path);
          try {
            file.setProperties(edit);
            file.save();
            await writeFile(path, file.getFileBuffer());
          } finally {
            file.dispose();
          }
          results.push(await readProperty("emscripten", path, "trackNumber"));
        } finally {
          await rm(path).catch(() => {});
        }
      }
      expect(results).toStrictEqual([undefined, ["3"], ["3"], ["3"]]);
    });
  }

  it("a new raw pair does not leave a contradicting stale total [flac]", async () => {
    // mergeTagUpdates spreads the file's current properties first, so a total
    // that the incoming pair supersedes could survive and disagree with it.
    const path = await tempCopy("flac");
    try {
      await seedProperties("wasi", path, {
        trackNumber: ["1"],
        totalTracks: ["5"],
      });
      await writeFile(
        path,
        (await applyTags(path, { trackNumber: "3/12", totalTracks: 12 })).bytes,
      );
      const props = await readProperty("wasi", path, "trackNumber");
      expect(props).toStrictEqual(["3/12"]);
      expect(
        await readProperty("wasi", path, "totalTracks"),
        "a stale total survived alongside the new pair",
      ).toStrictEqual(undefined);
      const tags = await readTags(path);
      expect(
        tags.totalTracks,
        "readTags reported the stale total",
      ).toStrictEqual(12);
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
      // survived the save (taglib-qyw2 review). The atom's casing is matched
      // case-insensitively here; Apple's casing is the subject of the
      // mp4-items "writes Apple's iTunNORM casing" case (slice 2d).
      const soundCheckAtom = /itunnorm/i;
      const taglib = taglibs[backend];
      const src = new Uint8Array(await readFile(FIXTURE_PATH.m4a));

      const seed = await taglib.open(src);
      seed.setProperty("appleSoundCheck", "to-remove");
      seed.save();
      const seeded = seed.getFileBuffer();
      seed.dispose();
      expect(
        soundCheckAtom.test(new TextDecoder("latin1").decode(seeded)),
        `${backend}: seed did not write the freeform atom`,
      ).toStrictEqual(true);

      const file = await taglib.open(seeded);
      file.removeProperty("appleSoundCheck");
      file.save();
      const removed = file.getFileBuffer();
      file.dispose();
      expect(
        soundCheckAtom.test(new TextDecoder("latin1").decode(removed)),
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

// A comment write targets the BARE (description-less) COMM frame only. Described
// frames such as iTunNORM (Sound Check) and iTunSMPB (gapless) are separate data.
// ID3v2::Tag::setComment("") deletes EVERY COMM frame, and with no bare frame it
// overwrites the first described one, so no write path may reach it carrying "",
// or carrying a value while no bare frame exists. The save-time ID3v1 -> ID3v2
// sync reaches it too, whenever the bare frame reads empty.
describe("comment writes leave described COMM frames alone", () => {
  const enc = new TextEncoder();
  const cat = (...parts: Uint8Array[]): Uint8Array => {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) {
      out.set(p, at);
      at += p.length;
    }
    return out;
  };
  const synchsafe = (n: number) =>
    new Uint8Array([(n >> 21) & 127, (n >> 14) & 127, (n >> 7) & 127, n & 127]);
  const frame = (id: string, body: Uint8Array) =>
    cat(enc.encode(id), synchsafe(body.length), new Uint8Array(2), body);
  const comm = (description: string, text: string) =>
    frame(
      "COMM",
      cat(
        new Uint8Array([3]),
        enc.encode("eng"),
        enc.encode(`${description}\0`),
        enc.encode(text),
      ),
    );
  const occurrences = (hay: Uint8Array, needle: string): number => {
    const n = enc.encode(needle);
    let found = 0;
    outer: for (let i = 0; i + n.length <= hay.length; i++) {
      for (let j = 0; j < n.length; j++)
        if (hay[i + j] !== n[j]) continue outer;
      found++;
    }
    return found;
  };

  /** ID3v1.1 tag whose 28-byte comment field holds `comment`. */
  function id3v1(comment: string, genre = 255, artist = ""): Uint8Array {
    const tag = new Uint8Array(128);
    tag.set(enc.encode("TAG"), 0);
    tag.set(enc.encode("Song"), 3);
    tag.set(enc.encode(artist).subarray(0, 30), 33);
    tag.set(enc.encode(comment).subarray(0, 28), 97);
    tag[127] = genre;
    return tag;
  }

  /** Minimal APEv2 tag: UTF-8 items plus a footer (no header). */
  function apev2Tag(items: Array<[string, string]>): Uint8Array {
    const parts: Uint8Array[] = [];
    for (const [key, value] of items) {
      const bytes = enc.encode(value);
      const item = new Uint8Array(8 + key.length + 1 + bytes.length);
      item.set(
        [
          bytes.length & 255,
          (bytes.length >> 8) & 255,
          (bytes.length >> 16) & 255,
          (bytes.length >> 24) & 255,
        ],
        0,
      );
      item.set(enc.encode(key), 8);
      item.set(bytes, 9 + key.length);
      parts.push(item);
    }
    const body = parts.reduce((n, p) => n + p.length, 0);
    const footer = new Uint8Array(32);
    footer.set(enc.encode("APETAGEX"), 0);
    const put = (offset: number, n: number) => {
      footer[offset] = n & 255;
      footer[offset + 1] = (n >> 8) & 255;
      footer[offset + 2] = (n >> 16) & 255;
      footer[offset + 3] = (n >> 24) & 255;
    };
    put(8, 2000); // version
    put(12, body + 32); // tag size, footer included
    put(16, items.length);
    return cat(...parts, footer);
  }

  async function mp3With(
    bare: string | null,
    options: {
      ape?: Uint8Array;
      described?: Uint8Array[];
      extra?: Uint8Array[];
      noTitle?: boolean;
      v1Artist?: string;
      v1Comment?: string;
      v1Genre?: number;
    } = {},
  ): Promise<Uint8Array> {
    const plain = new Uint8Array(await readFile(FIXTURE_PATH.mp3));
    const tagEnd =
      10 + ((plain[6] << 21) | (plain[7] << 14) | (plain[8] << 7) | plain[9]);
    const frames = cat(
      ...(options.noTitle
        ? []
        : [frame("TIT2", cat(new Uint8Array([3]), enc.encode("Song")))]),
      ...(bare === null ? [] : [comm("", bare)]),
      ...(options.described ?? [
        comm("iTunNORM", " 00000A6B NORM-MARKER"),
        comm("iTunSMPB", " 00000210 SMPB-MARKER"),
      ]),
      ...(options.extra ?? []),
    );
    const audio = plain.subarray(tagEnd);
    const hasV1 =
      audio[audio.length - 128] === 0x54 &&
      audio[audio.length - 127] === 0x41 &&
      audio[audio.length - 126] === 0x47;
    const body = hasV1 ? audio.subarray(0, audio.length - 128) : audio;
    return cat(
      enc.encode("ID3"),
      new Uint8Array([4, 0, 0]),
      synchsafe(frames.length),
      frames,
      body,
      ...(options.ape === undefined ? [] : [options.ape]),
      ...(options.v1Comment === undefined
        ? []
        : [id3v1(options.v1Comment, options.v1Genre, options.v1Artist)]),
    );
  }

  const v1CommentOf = (bytes: Uint8Array) =>
    new TextDecoder()
      .decode(bytes.slice(bytes.length - 31, bytes.length - 3))
      .replace(/\0/g, "")
      .trim();

  /** ID3v1 genre byte: the last byte of the file whenever a TAG block exists. */
  const v1GenreOf = (bytes: Uint8Array) => bytes[bytes.length - 1];

  async function markersAfter(
    backend: Backend,
    seed: Uint8Array,
    edit: (file: AudioFile) => void,
  ): Promise<Record<string, number>> {
    const file = await taglibs[backend].open(seed.slice());
    try {
      edit(file);
      expect(file.save(), `${backend}: save() must succeed`).toStrictEqual(
        true,
      );
      const saved = file.getFileBuffer();
      return {
        bare: occurrences(saved, "BARE-MARKER"),
        norm: occurrences(saved, "NORM-MARKER"),
        smpb: occurrences(saved, "SMPB-MARKER"),
        added: occurrences(saved, "NEW-MARKER"),
      };
    } finally {
      file.dispose();
    }
  }

  for (const backend of BACKENDS) {
    it(`tag().setComment("") clears only the bare frame [${backend}]`, async () => {
      const seed = await mp3With("BARE-MARKER");
      expect(
        await markersAfter(backend, seed, (f) => f.tag().setComment("")),
      ).toStrictEqual({ bare: 0, norm: 1, smpb: 1, added: 0 });
    });

    // FrameFactory creates a replacement COMM in "XXX"; the edit keeps the
    // language of the frame it replaces.
    it(`tag().setComment keeps the replaced comment's language [${backend}]`, async () => {
      const seed = await mp3With("BARE-MARKER");
      const file = await taglibs[backend].open(seed.slice());
      let saved: Uint8Array;
      try {
        file.tag().setComment("NEW");
        expect(file.save(), `${backend}: save`).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const reopened = await taglibs[backend].open(saved);
      try {
        const bare = reopened
          .getId3v2Frames("COMM")
          .map((f) => new TextDecoder("latin1").decode(f.data.subarray(1, 5)))
          .filter((head) => head.endsWith("\0"));
        expect(bare, `${backend}: the bare COMM language`).toStrictEqual([
          "eng\0",
        ]);
      } finally {
        reopened.dispose();
      }
    });

    it(`setProperty("comment", "") clears only the bare frame [${backend}]`, async () => {
      const seed = await mp3With("BARE-MARKER");
      expect(
        await markersAfter(backend, seed, (f) => f.setProperty("comment", "")),
      ).toStrictEqual({ bare: 0, norm: 1, smpb: 1, added: 0 });
    });

    it(`tag().setComment(value) with no bare frame adds one [${backend}]`, async () => {
      const seed = await mp3With(null);
      const result = await markersAfter(backend, seed, (f) =>
        f.tag().setComment("NEW-MARKER"),
      );
      // NEW-MARKER also lands in ID3v1's comment field, hence "at least one".
      expect({ ...result, added: result.added > 0 }).toStrictEqual({
        bare: 0,
        norm: 1,
        smpb: 1,
        added: true,
      });
    });

    // The guard withdraws a bare frame that only echoes ID3v1's comment; a
    // setComment mirror that ran after it found no bare frame and overwrote
    // iTunNORM instead (id3v2tag.cpp:265).
    it(`setting the comment ID3v1 already holds keeps iTunNORM [${backend}]`, async () => {
      const seed = await mp3With(null, { v1Comment: "V1C" });
      const result = await markersAfter(backend, seed, (f) =>
        f.tag().setComment("V1C"),
      );
      expect({ norm: result.norm, smpb: result.smpb }).toStrictEqual({
        norm: 1,
        smpb: 1,
      });
    });

    // ID3v2::Tag::comment() falls back to the first DESCRIBED frame, so
    // TagLib's duplicate pass wrote the iTunNORM payload into a new ID3v1 tag.
    it(`a requested ID3v1 tag takes no described COMM [${backend}]`, async () => {
      const seed = await mp3With(null);
      const file = await taglibs[backend].open(seed.slice());
      try {
        expect(file.save({ id3v1: "write" }), `${backend}: save`).toStrictEqual(
          true,
        );
        const saved = file.getFileBuffer();
        expect({
          id3v1: v1CommentOf(saved),
          norm: occurrences(saved, "NORM-MARKER"),
        }).toStrictEqual({ id3v1: "", norm: 1 });
      } finally {
        file.dispose();
      }
    });

    // The ID3v1 clear must only undo a value copied in this save, never a
    // comment ID3v1 already held that happens to equal a described payload.
    it(`an unrelated edit keeps an ID3v1 comment that equals a described frame [${backend}]`, async () => {
      const seed = await mp3With(null, {
        described: [comm("ID3v1 Comment", "Nice track")],
        v1Comment: "Nice track",
      });
      const file = await taglibs[backend].open(seed.slice());
      try {
        file.tag().setTitle("title only");
        expect(file.save(), `${backend}: save`).toStrictEqual(true);
        expect(v1CommentOf(file.getFileBuffer())).toStrictEqual("Nice track");
      } finally {
        file.dispose();
      }
    });

    // An empty bare COMM holds nothing, so ID3v1's comment must stay visible
    // and must survive a save rather than be overwritten with "".
    it(`an empty bare COMM neither hides nor erases ID3v1's comment [${backend}]`, async () => {
      const seed = await mp3With("", { v1Comment: "V1C" });
      const file = await taglibs[backend].open(seed.slice());
      try {
        const read = file.tag().comment;
        file.tag().setTitle("title only");
        expect(file.save(), `${backend}: save`).toStrictEqual(true);
        expect({
          read,
          id3v1: v1CommentOf(file.getFileBuffer()),
        }).toStrictEqual({ read: "V1C", id3v1: "V1C" });
      } finally {
        file.dispose();
      }
    });

    // TagLib projects a TCON holding a number outside the ID3v1 list as an
    // empty GENRE, but the frame holds a value: ID3v1's genre must not be filled
    // over it. The empty projection used to be written BACK into ID3v1 on every
    // property-map write, clearing genre 17 to 255 (taglib-nvn5).
    it(`a hidden numeric TCON survives a save beside an ID3v1 genre [${backend}]`, async () => {
      const seed = await mp3With(null, {
        extra: [frame("TCON", cat(new Uint8Array([3]), enc.encode("200")))],
        v1Comment: "V1C",
        v1Genre: 17,
      });
      const file = await taglibs[backend].open(seed.slice());
      try {
        file.setProperty("artist", "Someone");
        expect(file.save(), `${backend}: save`).toStrictEqual(true);
        const saved = file.getFileBuffer();
        const reopened = await taglibs[backend].open(saved);
        const tcon = reopened
          .getId3v2Frames("TCON")
          .map((f) =>
            new TextDecoder().decode(f.data.subarray(1)).replace(/\0+$/, ""),
          );
        reopened.dispose();
        expect(tcon).toStrictEqual(["200"]);
        expect(v1GenreOf(saved), `${backend}: ID3v1 genre`).toStrictEqual(17);
      } finally {
        file.dispose();
      }
    });

    // A genre with a name is shown before a number without one, and writing it
    // back as it was read leaves the number in its frame (taglib-mfmy.49.10).
    it(`properties() shows ID3v1's genre beside a numeric TCON, and an echo keeps both [${backend}]`, async () => {
      const seed = await mp3With(null, {
        extra: [frame("TCON", cat(new Uint8Array([3]), enc.encode("200")))],
        v1Comment: "V1C",
        v1Genre: 17,
      });
      const file = await taglibs[backend].open(seed.slice());
      try {
        expect(
          file.properties().genre,
          `${backend}: the genre that has a name`,
        ).toStrictEqual(["Rock"]);
        file.setProperties({ GENRE: file.properties().genre ?? [] });
        expect(file.save(), `${backend}: save`).toStrictEqual(true);
        const saved = file.getFileBuffer();
        expect(v1GenreOf(saved), `${backend}: ID3v1 genre after an echo`).toBe(
          17,
        );
        const reopened = await taglibs[backend].open(saved);
        const tcon = reopened
          .getId3v2Frames("TCON")
          .map((f) =>
            new TextDecoder().decode(f.data.subarray(1)).replace(/\0+$/, ""),
          );
        reopened.dispose();
        expect(tcon, `${backend}: TCON after an echo`).toStrictEqual(["200"]);
      } finally {
        file.dispose();
      }
    });

    // The untended save: WASI replays the whole snapshot on EVERY save, so the
    // hidden TCON's empty GENRE projection reached ID3v1 with no edit at all.
    // Emscripten is a baseline for this row — its no-op save never wiped it.
    it(`a hidden numeric TCON keeps the ID3v1 genre on an unrelated edit [${backend}]`, async () => {
      const seed = await mp3With(null, {
        extra: [frame("TCON", cat(new Uint8Array([3]), enc.encode("200")))],
        v1Comment: "V1C",
        v1Genre: 17,
      });
      const file = await taglibs[backend].open(seed.slice());
      try {
        file.setProperty("composer", "Edited");
        expect(file.save(), `${backend}: save`).toStrictEqual(true);
        expect(
          v1GenreOf(file.getFileBuffer()),
          `${backend}: ID3v1 genre`,
        ).toStrictEqual(17);
      } finally {
        file.dispose();
      }
    });

    // The guard must not freeze ID3v1: a real genre write updates it, and an
    // explicit clear still clears it (255).
    it(`a real genre write still updates and clears ID3v1 beside a hidden TCON [${backend}]`, async () => {
      const seed = await mp3With(null, {
        extra: [frame("TCON", cat(new Uint8Array([3]), enc.encode("200")))],
        v1Comment: "V1C",
        v1Genre: 17,
      });
      const saveWith = async (genre: string) => {
        const file = await taglibs[backend].open(seed.slice());
        try {
          file.setProperty("genre", genre);
          expect(file.save(), `${backend}: save`).toStrictEqual(true);
          return v1GenreOf(file.getFileBuffer());
        } finally {
          file.dispose();
        }
      };
      expect({
        jazz: await saveWith("Jazz"),
        cleared: await saveWith(""),
      }).toStrictEqual({ jazz: 8, cleared: 255 });
    });

    // An explicit numeric genre is a real edit, not the hidden projection: the
    // guard must not put the old ID3v1 genre back, and both backends must
    // agree on what the edit wrote (taglib-nvn5 review).
    it(`an explicit numeric genre edit agrees across backends [${backend}]`, async () => {
      const seed = await mp3With(null, {
        extra: [frame("TCON", cat(new Uint8Array([3]), enc.encode("200")))],
        v1Comment: "V1C",
        v1Genre: 17,
      });
      const file = await taglibs[backend].open(seed.slice());
      try {
        file.tag().setGenre("201");
        expect(file.save(), `${backend}: save`).toStrictEqual(true);
        const saved = file.getFileBuffer();
        expect(v1GenreOf(saved), `${backend}: ID3v1 genre`).toStrictEqual(255);
        const reopened = await taglibs[backend].open(saved);
        const tcon = reopened
          .getId3v2Frames("TCON")
          .map((f) =>
            new TextDecoder().decode(f.data.subarray(1)).replace(/\0+$/, ""),
          );
        reopened.dispose();
        expect(tcon, `${backend}: TCON`).toStrictEqual(["201"]);
      } finally {
        file.dispose();
      }
    });

    // The property-map projection hides EVERY parseable integer outside the
    // ID3v1 list, while the scalar genre() only hides 0..255: a frame of "999"
    // must not be replaced from ID3v1 either (taglib-nvn5 review).
    it(`a numeric TCON above the ID3v1 range survives an unrelated edit [${backend}]`, async () => {
      const seed = await mp3With(null, {
        extra: [frame("TCON", cat(new Uint8Array([3]), enc.encode("999")))],
        v1Comment: "V1C",
        v1Genre: 17,
      });
      const file = await taglibs[backend].open(seed.slice());
      try {
        file.setProperty("composer", "Edited");
        expect(file.save(), `${backend}: save`).toStrictEqual(true);
        const saved = file.getFileBuffer();
        expect(v1GenreOf(saved), `${backend}: ID3v1 genre`).toStrictEqual(17);
        const reopened = await taglibs[backend].open(saved);
        const tcon = reopened
          .getId3v2Frames("TCON")
          .map((f) =>
            new TextDecoder().decode(f.data.subarray(1)).replace(/\0+$/, ""),
          );
        reopened.dispose();
        expect(tcon, `${backend}: TCON`).toStrictEqual(["999"]);
      } finally {
        file.dispose();
      }
    });

    // The WASI save replays single values through TagUnion setters, which
    // write EVERY tag. A fallback taken from a lower-priority tag would
    // therefore overwrite a higher one: here APEv2's multi-value artist must
    // survive a save untouched (taglib-fs46 review, critical).
    it(`a save keeps a multi-value APEv2 artist it did not write [${backend}]`, async () => {
      const seed = await mp3With(null, {
        // One APEv2 item carries multi-values as null-separated text; keys are
        // unique per tag.
        ape: apev2Tag([["ARTIST", "Alice\0Bob"]]),
        v1Artist: "Carol",
        v1Comment: "V1C",
        v1Genre: 17,
      });
      const file = await taglibs[backend].open(seed.slice());
      try {
        expect(
          file.properties().artist,
          `${backend}: properties()`,
        ).toStrictEqual(["Alice", "Bob"]);
        expect(file.save(), `${backend}: save`).toStrictEqual(true);
        const saved = file.getFileBuffer();
        file.dispose();
        const reopened = await taglibs[backend].open(saved);
        try {
          expect(
            reopened.properties().artist,
            `${backend}: artist after the save`,
          ).toStrictEqual(["Alice", "Bob"]);
        } finally {
          reopened.dispose();
        }
      } finally {
        file.dispose();
      }
    });

    // A value read from ID3v1 alone, written back, must land in ID3v2: the
    // write is not an echo of a multi-value field, so it is not skipped.
    it(`writing back an ID3v1-only title stores it in ID3v2 [${backend}]`, async () => {
      const seed = await mp3With(null, { noTitle: true, v1Comment: "V1C" });
      const file = await taglibs[backend].open(seed.slice());
      try {
        const tag = file.tag();
        tag.setTitle(tag.title ?? "");
        expect(
          file.save({ id3v1: "remove" }),
          `${backend}: save`,
        ).toStrictEqual(true);
        const reopened = await taglibs[backend].open(file.getFileBuffer());
        const title = reopened.tag().title;
        reopened.dispose();
        expect(title).toStrictEqual("Song");
      } finally {
        file.dispose();
      }
    });

    // tag().comment is the bare frame (or ID3v1's comment), never a described
    // payload, so writing it back unchanged must not add a comment frame.
    it(`echoing tag().comment back writes no Sound Check text [${backend}]`, async () => {
      const seed = await mp3With(null);
      const file = await taglibs[backend].open(seed.slice());
      try {
        const echoed = file.tag().comment;
        file.tag().setComment(echoed ?? "");
        expect(file.save(), `${backend}: save`).toStrictEqual(true);
        const saved = file.getFileBuffer();
        expect({
          echoed: echoed ?? "",
          norm: occurrences(saved, "NORM-MARKER"),
        }).toStrictEqual({ echoed: "", norm: 1 });
      } finally {
        file.dispose();
      }
    });

    it(`an unrelated save keeps described frames beside an empty bare one [${backend}]`, async () => {
      const seed = await mp3With("");
      expect(
        await markersAfter(backend, seed, (f) =>
          f.tag().setTitle("title only"),
        ),
      ).toStrictEqual({ bare: 0, norm: 1, smpb: 1, added: 0 });
    });
  }
});

// Writing back what a tag read returns must not change the file, and a save
// must not rewrite a comment field the caller never touched. XiphComment's
// setComment writes DESCRIPTION whenever the file has one, so the typed comment
// mirror overwrote DESCRIPTION with COMMENT's value; tag().comment is a single
// string, so echoing it collapsed a multi-value field; and an empty bare COMM
// hid (then let a save erase) the comment ID3v1 holds.
describe("comment and basic-field write-backs leave the file intact", () => {
  const flacWith = async (fields: Array<[string, string]>) =>
    patchFlacComments(
      new Uint8Array(await readFile(FIXTURE_PATH.flac)),
      fields,
      ["COMMENT", "DESCRIPTION", "TITLE"],
    );

  /** The FLAC with its VORBIS_COMMENT block removed (STREAMINFO becomes last). */
  function withoutVorbisCommentBlock(flac: Uint8Array): Uint8Array {
    const blocks: Uint8Array[] = [];
    let at = 4;
    for (;;) {
      const header = flac[at];
      const length = (flac[at + 1] << 16) | (flac[at + 2] << 8) | flac[at + 3];
      if ((header & 0x7f) !== 4) blocks.push(flac.slice(at, at + 4 + length));
      at += 4 + length;
      if (header & 0x80) break;
    }
    blocks.forEach((block, i) => {
      block[0] = (block[0] & 0x7f) | (i === blocks.length - 1 ? 0x80 : 0);
    });
    const head = flac.subarray(0, 4);
    const parts = [head, ...blocks, flac.subarray(at)];
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let o = 0;
    for (const p of parts) {
      out.set(p, o);
      o += p.length;
    }
    return out;
  }

  async function propertiesAfter(
    backend: Backend,
    seed: Uint8Array,
    edit: (file: AudioFile) => void,
  ): Promise<Record<string, string[] | undefined>> {
    const file = await taglibs[backend].open(seed.slice());
    edit(file);
    expect(file.save(), `${backend}: save`).toStrictEqual(true);
    const reopened = await taglibs[backend].open(file.getFileBuffer());
    file.dispose();
    const props = reopened.properties() as Record<string, string[] | undefined>;
    reopened.dispose();
    return props;
  }

  for (const backend of BACKENDS) {
    it(`a FLAC save keeps DESCRIPTION beside COMMENT [${backend}]`, async () => {
      const seed = await flacWith([
        ["TITLE", "Song"],
        ["COMMENT", "CMT"],
        ["DESCRIPTION", "DESC"],
      ]);
      const titleOnly = await propertiesAfter(backend, seed, (f) =>
        f.tag().setTitle("title only"),
      );
      const echoed = await propertiesAfter(backend, seed, (f) =>
        f.tag().setComment(f.tag().comment ?? ""),
      );
      const changed = await propertiesAfter(backend, seed, (f) =>
        f.tag().setComment("NEW"),
      );
      expect({
        titleOnly: [titleOnly.comment, titleOnly.DESCRIPTION],
        echoed: [echoed.comment, echoed.DESCRIPTION],
        changed: [changed.comment, changed.DESCRIPTION],
      }).toStrictEqual({
        titleOnly: [["CMT"], ["DESC"]],
        echoed: [["CMT"], ["DESC"]],
        changed: [["NEW"], ["DESC"]],
      });
    });

    // hasXiphComment() reflects the file as read, so a FLAC with no comment
    // block still had its new DESCRIPTION overwritten by the comment mirror.
    it(`a FLAC with no comment block keeps a DESCRIPTION written beside COMMENT [${backend}]`, async () => {
      const flac = new Uint8Array(await readFile(FIXTURE_PATH.flac));
      const seed = withoutVorbisCommentBlock(flac);
      const viaMap = await propertiesAfter(backend, seed, (f) =>
        f.setProperties({ comment: ["A"], DESCRIPTION: ["D"] }),
      );
      const viaTag = await propertiesAfter(backend, seed, (f) => {
        f.setProperties({ comment: ["A"], DESCRIPTION: ["D"] });
        f.tag().setComment("B");
      });
      expect({
        viaMap: [viaMap.comment, viaMap.DESCRIPTION],
        viaTag: [viaTag.comment, viaTag.DESCRIPTION],
      }).toStrictEqual({ viaMap: [["A"], ["D"]], viaTag: [["B"], ["D"]] });
    });

    // TRACKNUM and YEAR are Xiph's legacy copies of the track and year: a
    // read falls back to them, and a track or year write replaces them.
    it(`a FLAC TRACKNUM reads as the track and a track write replaces it [${backend}]`, async () => {
      const seed = patchFlacComments(
        new Uint8Array(await readFile(FIXTURE_PATH.flac)),
        [["TRACKNUM", "7"]],
        ["TRACKNUMBER", "TRACKNUM"],
      );
      const file = await taglibs[backend].open(seed.slice());
      try {
        expect(file.tag().track, `${backend}: legacy track read`).toBe(7);
      } finally {
        file.dispose();
      }
      const after = await propertiesAfter(backend, seed, (f) =>
        f.tag().setTrack(9),
      );
      expect({
        trackNumber: after.trackNumber,
        TRACKNUM: after.TRACKNUM,
      }).toStrictEqual({ trackNumber: ["9"], TRACKNUM: undefined });
    });

    it(`a FLAC setYear replaces the legacy YEAR [${backend}]`, async () => {
      const seed = patchFlacComments(
        new Uint8Array(await readFile(FIXTURE_PATH.flac)),
        [
          ["DATE", "2001-02-03"],
          ["YEAR", "1999"],
        ],
        ["DATE", "YEAR"],
      );
      // 2002, not the 2001 the DATE reads: writing the read year back is an
      // echo and changes nothing.
      const after = await propertiesAfter(backend, seed, (f) =>
        f.tag().setYear(2002),
      );
      expect({ date: after.date, YEAR: after.YEAR }).toStrictEqual({
        date: ["2002"],
        YEAR: undefined,
      });
    });

    // A scalar read narrows: a year is the DATE's leading number, a track the
    // TRACKNUMBER's, and an unparseable one reads 0. Writing the read back
    // must still change nothing (taglib-mfmy.7): setYear(1986) would narrow
    // "1986-03-25", and setTrack(0) would clear "A1".
    it(`writing back tag() year, track and date changes nothing [${backend}]`, async () => {
      const seed = patchFlacComments(
        new Uint8Array(await readFile(FIXTURE_PATH.flac)),
        [
          ["DATE", "1986-03-25"],
          ["TRACKNUMBER", "A1"],
        ],
        ["DATE", "YEAR", "TRACKNUMBER", "TRACKNUM"],
      );
      const after = await propertiesAfter(backend, seed, (f) => {
        const tag = f.tag();
        tag
          .setYear(tag.year)
          .setTrack(tag.track)
          .setDate(tag.date ?? "");
      });
      expect({
        date: after.date,
        trackNumber: after.trackNumber,
      }).toStrictEqual({ date: ["1986-03-25"], trackNumber: ["A1"] });
    });

    // An exact echo is written again, but only to the main key: a legacy
    // copy that differs is a value the read never showed.
    it(`writing back tag() year and track keeps a differing legacy copy [${backend}]`, async () => {
      const seed = patchFlacComments(
        new Uint8Array(await readFile(FIXTURE_PATH.flac)),
        [
          ["DATE", "2001"],
          ["YEAR", "1986"],
          ["TRACKNUMBER", "3"],
          ["TRACKNUM", "9"],
        ],
        ["DATE", "YEAR", "TRACKNUMBER", "TRACKNUM"],
      );
      const after = await propertiesAfter(backend, seed, (f) => {
        const tag = f.tag();
        tag.setYear(tag.year).setTrack(tag.track);
      });
      expect({
        date: after.date,
        YEAR: after.YEAR,
        trackNumber: after.trackNumber,
        TRACKNUM: after.TRACKNUM,
      }).toStrictEqual({
        date: ["2001"],
        YEAR: ["1986"],
        trackNumber: ["3"],
        TRACKNUM: ["9"],
      });
    });

    it(`a legacy YEAR reads as tag().date, and writing it back keeps it [${backend}]`, async () => {
      const seed = patchFlacComments(
        new Uint8Array(await readFile(FIXTURE_PATH.flac)),
        [["YEAR", "1986"]],
        ["DATE", "YEAR"],
      );
      const after = await propertiesAfter(backend, seed, (f) => {
        const tag = f.tag();
        expect(
          { year: tag.year, date: tag.date },
          `${backend}: legacy reads`,
        ).toStrictEqual({ year: 1986, date: "1986" });
        tag.setDate(tag.date ?? "");
      });
      expect({ date: after.date, YEAR: after.YEAR }).toStrictEqual({
        date: undefined,
        YEAR: ["1986"],
      });
    });

    // TagLib's ID3v2 and INFO year() read a date's first four characters; a
    // compact "20250501" is the year 2025 on every typed read, and a long run
    // of digits no longer reads as a year outside setYear's range.
    it(`a compact DATE reads its leading four digits as the year [${backend}]`, async () => {
      for (const [raw, year] of [
        ["20250501", 2025],
        ["123456789012", 1234],
      ] as const) {
        const seed = patchFlacComments(
          new Uint8Array(await readFile(FIXTURE_PATH.flac)),
          [["DATE", raw]],
          ["DATE", "YEAR"],
        );
        const after = await propertiesAfter(backend, seed, (f) => {
          expect(f.tag().year, `${backend}: tag().year of ${raw}`).toBe(year);
          f.tag().setYear(f.tag().year);
        });
        expect(after.date, `${backend}: echo of ${raw}`).toStrictEqual([raw]);
        expect(
          (await readTags(seed)).year,
          `${backend}: readTags year of ${raw}`,
        ).toBe(year);
      }
    });

    // A tag() object held across other writes must not skip a real change.
    it(`a held tag() still writes after setProperty changed the field [${backend}]`, async () => {
      const seed = await flacWith([["TITLE", "A"]]);
      const after = await propertiesAfter(backend, seed, (f) => {
        const tag = f.tag();
        f.setProperty("title", "B");
        tag.setTitle("A");
      });
      expect(after.title).toStrictEqual(["A"]);
    });

    it(`writing back tag() values keeps multi-value fields [${backend}]`, async () => {
      const seed = await flacWith([
        ["TITLE", "T1"],
        ["TITLE", "T2"],
        ["COMMENT", "C1"],
        ["COMMENT", "C2"],
      ]);
      const after = await propertiesAfter(backend, seed, (f) => {
        const tag = f.tag();
        tag.setTitle(tag.title ?? "").setComment(tag.comment ?? "");
      });
      expect({ title: after.title, comment: after.comment }).toStrictEqual({
        title: ["T1", "T2"],
        comment: ["C1", "C2"],
      });
    });
  }
});
