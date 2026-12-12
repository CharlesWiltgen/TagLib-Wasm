import { expect, it } from "vite-plus/test";
import { EXTRA_FIELDS } from "./extra-state-registry.ts";
import { PASSTHROUGH_KEYS } from "../msgpack/encoder.ts";

// Control/meta keys in PASSTHROUGH_KEYS that are NOT standalone editable
// metadata: save directives (_stripId3, _mp4ItemNames), a chapter-save hint
// carried with chapters (_mp4ChapterStyle), and read-only info (id3Tags).
// Everything else is reconstructable state the registry must carry.
const CONTROL_KEYS = new Set([
  "_mp4ChapterStyle",
  "id3Tags",
  "_stripId3",
  // Exact MP4 atom names: a write-time directive recomputed at each write site
  // from the PROPERTIES table, not state carried on the handle — so it needs no
  // EXTRA_FIELDS entry. The reconstruct in save-reconstruct.ts recomputes it,
  // which is what stops saveToFile() silently reverting atom casing.
  "_mp4ItemNames",
  // Read-only raw item map (taglib-5y0s): the fresh handle's own read snapshot
  // supplies it, so there is no state to carry across a reconstruct.
  "_mp4Items",
  // One-shot MP3 save directives (taglib-oxav), supplied per save() call and
  // never part of handle state, so a reconstruct must not carry them.
  "_id3v2Version",
  "_id3v1Mode",
  // The WASI write-intent delta (write-intent Task 8): built at save time from
  // the handle's written values, so there is no reconstruct state to carry.
  "_delta",
]);

it("extra-state registry covers every passthrough data field", () => {
  const registered = new Set(EXTRA_FIELDS.map((f) => f.name));
  const dataKeys = [...PASSTHROUGH_KEYS].filter((k) => !CONTROL_KEYS.has(k));

  for (const key of dataKeys) {
    expect(
      registered.has(key),
      `extra-state registry is missing "${key}". A new passthrough metadata ` +
        `field must get an EXTRA_FIELDS entry, or it is silently dropped on ` +
        `partial-load / save-as reconstruct (the taglib-upg bug class).`,
    ).toBeTruthy();
  }

  // No stray registry entries either — keeps the two in lock-step.
  expect(
    [...registered].sort((a, b) => a.localeCompare(b)),
    "EXTRA_FIELDS and PASSTHROUGH_KEYS (minus control keys) have diverged",
  ).toStrictEqual(dataKeys.sort((a, b) => a.localeCompare(b)));
});

it("copies the atom-edit log last, after every property and structured channel", () => {
  // ADR-010 decision 10: the log replays after the property map, so it must be
  // the last registry entry; a later channel would otherwise pre-empt it.
  expect(EXTRA_FIELDS.at(-1)?.name).toStrictEqual("_mp4AtomEdits");
});
