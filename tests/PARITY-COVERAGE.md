# Cross-Backend Parity Coverage

taglib-wasm ships **two Wasm backends** with fundamentally different state
models — **Emscripten** (Embind, stateful imperative method calls on a C++
`FileHandle`) and **WASI** (declarative MessagePack snapshots). Any feature can
drift between them in subtle ways, and such drift is only caught by tests that
exercise BOTH backends through the same scenario (e.g. `taglib-y91`,
`taglib-nc5`, the `bitrateMode`-in-`properties()` leak).

This table inventories per-method backend coverage for the public `AudioFile`
surface (`src/taglib/audio-file-interface.ts`). It is a point-in-time audit
(`taglib-7ek`); update it when you add a method or a parity test.

## Convention (MANDATORY)

**Any `AudioFile` feature with format-specific or backend-specific behavior MUST
have at least one parity test** that runs the same scenario on both backends.
The default Node backend is WASI, so a test without `forceWasmType` exercises
WASI only — that is NOT parity coverage. Acceptable patterns:
`for (const backend of ["wasi", "emscripten"])` with
`TagLib.initialize({ forceWasmType: backend })`; `forEachBackend()` /
`BackendAdapter` (`tests/backend-adapter.ts`); or paired `[${backend}]` cases.
Prefer one seed-then-assert scenario looped over both backends (so it can fail
on a real divergence) over separate per-backend tests.

Both `BackendAdapter`s drive the public `AudioFile` API on the committed
`build/*.wasm`, so the WASI half goes through `WasiFileHandle`'s cache and
`save()`. Until 2026-12-10 the WASI adapter called the raw `tl_*` exports on a
`dist/wasi/` copy, so `forEachBackend` rows dated before then did not cover the
WASI adapter layer.

## Legend

- **✓** – Exercised on this backend through the public `AudioFile` API.
- **unit** – Exercised only at the `WasiFileHandle` adapter level
  (`wasi-adapter-unit.test.ts` / `wasi-host.test.ts`), not via `AudioFile`.
- **error** – Exercised only on an error path (e.g. throws on wrong format),
  not a functional round-trip.
- **✗** – Not exercised.
- **Paired** – A single test runs the SAME scenario on both backends (the
  strongest form: a `for (const backend of ["wasi","emscripten"])` loop,
  `forEachBackend`, the `BackendAdapter` layer, or paired `[backend]` cases).

## Coverage matrix

| Method                  | WASI | Emscripten | Paired | Where                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ----------------------- | :--: | :--------: | :----: | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `getFormat`             |  ✓   |     ✓      |   ✓    | format-detection, id3-format-detection (`forEachBackend`); ogg-flavor-parity (Vorbis/FLAC/Speex/Opus all four Ogg flavours); format-detection niche nine (uat8)                                                                                                                                                                                                                                                                                                                                  |
| `isFormat`              |  ✓   |     ✓      |   ✓    | format-narrowing `[wasi]`/`[emscripten]`                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `isValid`               |  ✓   |     ✓      |   ✓    | audio-file-parity-gaps (valid fixture + disposed on both); wasi-host (wasi) + taglib.test (emscripten) as baselines                                                                                                                                                                                                                                                                                                                                                                              |
| `isMP4`                 |  ✓   |     ✓      |   ✓    | mp4-items isMP4 parity (`[${backend}]` loop)                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `properties`            |  ✓   |     ✓      |   ✓    | cross-backend-parity, tag-roundtrip-property, property-raw-values (qpl, yc1x); MP4 genre precedence (lna2)                                                                                                                                                                                                                                                                                                                                                                                       |
| `getProperty`           |  ✓   |     ✓      |   ✓    | format-narrowing (typed); remap fallback for MP4 atom keys (bnhl)                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `setProperty`           |  ✓   |     ✓      |   ✓    | wasi-adapter-unit + extended-metadata; write-intent: the public clear shape (`setProperty(key, "")`) reaches every owning tag (APEv2 on MPEG, embedded ID3v2 on FLAC, RIFF INFO on WAV) on both backends                                                                                                                                                                                                                                                                                         |
| `removeProperty`        |  ✓   |     ✓      |   ✓    | property-raw-values (qyw2; empty-string clearing contract, buffer mode); parity-gaps: removes on m4a/wma/mka (6ubi.4)                                                                                                                                                                                                                                                                                                                                                                            |
| `setProperties`         |  ✓   |     ✓      |   ✓    | audio-file-save (merge contract); property-raw-values (qpl); mp4 casing (bnhl); parity-gaps: merge on 10 formats, save-as removal (6ubi.1); write-intent: a written-key delta (untouched fields never sent), `[]` vs `[""]`, both backends                                                                                                                                                                                                                                                       |
| `audioProperties`       |  ✓   |     ✓      |   ✓    | audio-properties (`forEachBackend`); lame-properties (Xing/Info/VBRI + LAME, no-header); mp4-codec (extended codec enum, both backends); adts-label (ADTS ≠ MP3); ogg-flavor-parity (Ogg FLAC/Speex); wav-codec-parity (PCM/IEEEFloat/WAV + lossless)                                                                                                                                                                                                                                            |
| `tag()` read            |  ✓   |     ✓      |   ✓    | basic-tags (`forEachBackend`); MP4 genre precedence, gnre vs ©gen (lna2); mp4-items: the log overlay is gated per atom, so an unrelated edit cannot switch a twin-only read (I2); twin-only property reads are 6ubi.22; a multi-value field reads the first property value on both (6ubi.14)                                                                                                                                                                                                     |
| `tag()` write           |  ✓   |     ✓      |   ✓    | basic-tags, BackendAdapter.writeTags; setTrack keeps the total (eq3), explicit pair and denominator clear (ix1s); MP4 setGenre wins (lna2); setComment keeps described COMM (6ubi.2); mp4-items: typed-setter clears are field-level (a typed standard-field twin survives, C1) and setTrack after an item edit keeps the pair; a multi-value write-back of the first value is an echo and does not collapse, while `setProperties` with a one-element list is the deliberate collapse (6ubi.14) |
| `save`                  |  ✓   |     ✓      |   ✓    | audio-file-save, all `forEachBackend` suites; write-intent: WASI ships `_delta` (written values only) and Embind applies the same delta, save masks consume `apeDirty`, ID3v1 keep/remove and the 30-byte v1.0 comment restore; both backends; MPEG ID3v1 sync must not delete a TRCK/TDRC narrowing to 0 (9m0w); MP4 genre precedence (lna2); MP3 `id3v2Version`/`id3v1` save options (oxav); untouched channels kept on save/save-as (21pu)                                                    |
| `getFileBuffer`         |  ✓   |     ✓      |   ✓    | audio-file-save loops both; 0sv read-failure throws (WASI) vs in-memory (EM)                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `saveToFile`            |  ✓   |     ✓      |   ✓    | write-intent: save-reconstruct replays written values (non-MP4 title-only copyWithTags leaves the target tags untouched) on both backends; audio-file-parity-gaps (path save-as target + no-path error on both); backend-specific paths: EM full-load (0iq) + EM partial + WASI save-as; mp4-items: MP4 rebuild replays item edits, folded pairs and written values (6ubi.21)                                                                                                                    |
| `getPictures`           |  ✓   |     ✓      |   ✓    | audio-file-save nc5 loops both; picture-formats loops both across WAV, Opus, Ogg FLAC, AIFF, ASF, WavPack, TTA, Matroska and DSF, an ID3v1-only TTA/WavPack, and a foreign ffmpeg APIC in AIFF; MP4 covr→FrontCover (cvr, WASI boundary maps missing pictureType for MP4); picture-fidelity preserves a 70 KB description and 308-byte MIME on both (ks6s)                                                                                                                                       |
| `setPictures`           |  ✓   |     ✓      |   ✓    | picture-api 1dr loops both (replace round-trip); picture-formats loops both across the nine formats this test covers and the ID3v1-only tag-creation cases (taglib-6ubi.3); picture-fidelity loops both for image/jpg normalization, a 70 KB description / 308-byte MIME, and the tracker UnsupportedFormatError (3ji2, ks6s)                                                                                                                                                                    |
| `addPicture`            |  ✓   |     ✓      |   ✓    | audio-file-save nc5 loops both; picture-fidelity loops both for the APEv2 slot rules (FrontCover replaces; BackCover and other types fill only an empty slot) and Matroska attachment preservation (3ji2)                                                                                                                                                                                                                                                                                        |
| `removePictures`        |  ✓   |     ✓      |   ✓    | audio-file-save nc5 (clearTags) loops both; picture-formats clears each of the nine formats on both backends and asserts no empty MP4 covr atom remains; picture-fidelity clears a tracker's empty list without an UnsupportedFormatError (SHN's save stays false for its missing tag) (3ji2)                                                                                                                                                                                                    |
| `getRatings`            |  ✓   |     ✓      |   ✓    | nc5 + cross-backend-parity readRatingCount; mp4-items: the RATING item and list edits mirror the channel                                                                                                                                                                                                                                                                                                                                                                                         |
| `setRatings`            |  ✓   |     ✓      |   ✓    | audio-file-save nc5 loops both                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `getRating`             |  ✓   |     ✓      |   ✓    | rating-api 86z loops both                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `setRating`             |  ✓   |     ✓      |   ✓    | rating-api 86z loops both; mp4-items: mirrors the RATING atom with C++ %.6g (1/3 → 0.333333) and a list write updates the channel                                                                                                                                                                                                                                                                                                                                                                |
| `getLyrics`             |  ✓   |     ✓      |   ✓    | audio-file-save loops both; mp4-items: overlays a pending ©lyr item edit and a typed lyrics setter                                                                                                                                                                                                                                                                                                                                                                                               |
| `setLyrics`             |  ✓   |     ✓      |   ✓    | audio-file-save loops both                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `getChapters`           |  ✓   |     ✓      |   ✓    | chapters loops both                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `setChapters`           |  ✓   |     ✓      |   ✓    | chapters loops both                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `getSynchronizedLyrics` |  ✓   |     ✓      |   ✓    | synchronized-frames loops both                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `setSynchronizedLyrics` |  ✓   |     ✓      |   ✓    | synchronized-frames loops both (round-trip + clear)                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `getEventTimingCodes`   |  ✓   |     ✓      |   ✓    | synchronized-frames loops both (custom numeric event)                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `setEventTimingCodes`   |  ✓   |     ✓      |   ✓    | synchronized-frames loops both (round-trip + clear)                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `getBext`               |  ✓   |     ✓      |   ✓    | bwf loops both                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `setBext`               |  ✓   |     ✓      |   ✓    | bwf loops both                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `getBextData`           |  ✓   |     ✓      |   ✓    | bwf loops both                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `setBextData`           |  ✓   |     ✓      |   ✓    | bwf loops both                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `getIxml`               |  ✓   |     ✓      |   ✓    | bwf loops both                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `setIxml`               |  ✓   |     ✓      |   ✓    | bwf loops both                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `getMP4Item`            |  ✓   |     ✓      |   ✓    | mp4-items loops both (6ubi.19): exact-atom reads from saved bytes, typed-atom rendering, pending normalization, twin-only reads `undefined`; freeform + standard/int-pair atoms (uj2b); foreign-mean round-trip (5ibr); ©gen precedence (lna2); `covr`/`stem`/`chpl` rejected; `rtng` native Byte                                                                                                                                                                                                |
| `setMP4Item`            |  ✓   |     ✓      |   ✓    | mp4-items loops both (6ubi.19): exact-atom contract from saved bytes, ordering vs property writes and tag setters, typed atoms are never removed by a clear and only their own write replaces them (C1: a typed standard-field twin survives), raw pair write; arbitrary names (bnhl); item types (uj2b); `covr`/`stem`/`chpl` rejected; `rtng` 0–255 advisory                                                                                                                                   |
| `removeMP4Item`         |  ✓   |     ✓      |   ✓    | mp4-items loops both (6ubi.19): removes exactly the named atom (unowned twin and typed siblings survive), second-save survival; freeform + standard atoms (0piv); `covr`/`stem`/`chpl` rejected; `rtng` clears the advisory byte                                                                                                                                                                                                                                                                 |
| `getMP4FreeformItems`   |  ✓   |     ✓      |   ✓    | mp4-items loops both: text/binary/int/other, multi-value, property-write preservation, clear (gja); the effective list over the log (pending edits, typed atoms, staged RATING)                                                                                                                                                                                                                                                                                                                  |
| `setMP4FreeformItems`   |  ✓   |     ✓      |   ✓    | mp4-items loops both (6ubi.19): ordered per-atom diff, typed atoms, list clear; save/read parity, grouping, clear, validation (gja); property-write agreement                                                                                                                                                                                                                                                                                                                                    |
| `hasId3Tags`            |  ✓   |     ✓      |   ✓    | strip-id3-flac loops both                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `stripId3Tags`          |  ✓   |     ✓      |   ✓    | strip-id3-flac loops both                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `dispose`               |  ✓   |     ✓      |   ✓    | ubiquitous (try/finally)                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `getId3v2Frames`        |  ✓   |     ✓      |   ✓    | id3v2-frames.test.ts seed-then-assert loop                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `setId3v2Frames`        |  ✓   |     ✓      |   ✓    | id3v2-frames.test.ts byte-identity round-trips                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `removeId3v2Frames`     |  ✓   |     ✓      |   ✓    | id3v2-frames.test.ts per-ID removal                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `[Symbol.dispose]`      |  ✓   |     ✓      |   ✓    | strip-id3-flac (`using`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `mediaChecksum`         |  ✓   |     ✓      |   ✓    | media-checksum (`forEachBackend`): tag-edit stability, payload ranges, STREAMINFO digest, fallback honesty, partial load (`taglib-did`)                                                                                                                                                                                                                                                                                                                                                          |

## Write-intent write paths (2026-12-12)

The write-intent branch made every public write a **delta** and removed the
merged-snapshot write from both backends. This inventory is the write-path
companion to the method matrix above; every row is exercised on BOTH backends
unless marked otherwise.

| Write path                                                                         | WASI | Emscripten | Paired | Where                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ---------------------------------------------------------------------------------- | :--: | :--------: | :----: | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Typed setters (`tag().setTitle` / `setArtist` / `setComment` / `setTrack`)         |  ✓   |     ✓      |   ✓    | write-intent "deltas reach every owning tag only" (a title-only set leaves the APEv2 and ID3v1 artists byte-identical), "save masks and duplicate control"                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `setProperties` / `setProperty`                                                    |  ✓   |     ✓      |   ✓    | write-intent: delta writes, `[]` clear vs `[""]` value, alias spellings replaced, nonbasic keys on the primary tag only; second review round: total-only writes preserve each owning tag's own numerator (MPEG), disc totals reach the primary only, `0/<total>` resolves independent of key order, one shared number/total reducer drives live writes and reconstruction; third review round: identical saved bytes cross-backend for staged multi-numerator rejection, total-then-bare-number, successive map writes over a stale literal TXXX, and a total after a pending raw TRCK removal; `MetadataError`/`AMBIGUOUS_VALUE` at the call on both backends; DIIN "last representable write wins" parity on successive writes |
| Clears (`[]`, `setProperty(key, "")`, `setComment("")`, `clearTags()`)             |  ✓   |     ✓      |   ✓    | write-intent: MPEG APEv2/ID3v1 clears, FLAC embedded-ID3 clear (described COMM kept), WAV INFO, ASF attribute, ID3v1-only; public entry points (Task 11) clearTags/applyTagsToFile/writeTagsBatch                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Batch APIs (`applyTagsToFile`, `writeTagsBatch`, `editTagsBatch`)                  |  ✓   |     ✓      |   ✓    | write-intent "public entry points (Task 11)" (WASI is the Simple API's Node default, pinned and asserted) + write-tags-batch.test.ts (both `[wasi]`/`[emscripten]` suites)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Save-as / `copyWithTags` reconstruction                                            |  ✓   |     ✓      |   ✓    | save-reconstruct.test.ts: non-MP4 replay from the written-value record, explicit clears, equal-value writes, `_stripId3` transfer, second-reconstruction; path-mode save-as is WASI-only, Emscripten partial/full-load cases are the paired half; audio-file-save save-as/partial FLAC cases                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Raw ID3v2 frames (`setId3v2Frames` / `removeId3v2Frames`)                          |  ✓   |     ✓      |   ✓    | write-intent "pending raw ID3v2 frames outrank typed writes" (replacement/removal in both call orders, settle on save) + id3v2-frames.test.ts; second review round: final replay at the Emscripten save boundary outranks later ratings (POPM) / pictures (APIC), and grouped-frame preflight ignores frames the same save's raw replay replaces                                                                                                                                                                                                                                                                                                                                                                                 |
| `stripId3Tags`                                                                     |  ✓   |     ✓      |   ✓    | strip-id3-flac.test.ts (both) + save-reconstruct.test.ts `_stripId3` transfer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Save masks / dirty bits (`id3v1: "keep"` / `"remove"`, APE dirty, ID3v1.0 comment) |  ✓   |     ✓      |   ✓    | write-intent "save masks and duplicate control (Task 10)"; id3-save-options.test.ts (keep byte-identical, remove never recreates)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |

## Simple-API typed-surface parity suites

Features above the `AudioFile` matrix (the typed `ExtendedTag` surface and the
Simple API batch layer) are pinned by looped-backend suites in `tests/`:

- `tests/release-country.test.ts` (taglib-m0c2) — `releaseCountry` typed
  mapping + cross-backend round-trip on MP3/M4A/WV/MKA/Opus/WMA/FLAC with
  wire-byte checks.
- `tests/include-properties.test.ts` (taglib-3s1f) — `includeProperties` →
  `extraProperties` on readTags/readTagsBatch/readMetadata/readMetadataBatch,
  absent-key omission, and the never-writes-EXTRAPROPERTIES round-trip guard;
  both `[wasi]` and `[emscripten]` suites via `setBufferMode`.
- `tests/write-tags-batch.test.ts` (taglib-pmhp) — `writeTagsBatch` /
  `editTagsBatch` parity: per-file status + input order, progress,
  pre-write-state atomicity on failure, `continueOnError=false` rejection,
  abort between files (never mid-save), mutator path delivery under
  concurrency > 1, raw wire-key `properties` (multi-value), empty-array
  removal without carrier, PUBLISHER+LABEL pair, combined tags+properties;
  both `[wasi]` and `[emscripten]` suites via `setBufferMode`.
- `tests/simple-write-contract.test.ts` (taglib-chrs) — the byte-returning
  writers (`applyTags`, `clearTags`) treat a path as an input: the file on disk
  stays byte-identical, the tagged bytes are the return value, and
  `applyTagsToFile` remains the writing surface; both backends, WASI is the
  guard and emscripten the baseline.
- `tests/write-intent.test.ts` "public entry points (Task 11)" — `clearTags()`
  states the seven basic fields explicitly (an APEv2-only COMMENT hidden from
  the read projection is cleared), `applyTagsToFile` and `writeTagsBatch` write
  only the given fields, and the batch raw `properties: { COMMENT: [] }`
  channel reaches APEv2; the suite pins and asserts the Simple API's Node
  default backend (WASI) so it cannot pass vacuously.

**Pitfall: a `setBufferMode` call at describe scope is collected before any
test runs, so the last one wins for the whole file** — a `[wasi]` suite written
that way silently runs on emscripten (found in `tests/simple-write-contract.test.ts`
during taglib-chrs: the WASI guard passed vacuously). Call
`useSimpleBackend(false)` / `(true)` from `tests/simple-backend.ts` in the
suite's `beforeAll` — it pins the backend and asserts the loaded one
(`module.isWasi`), so the suite can only cover what its name claims.

## Parity gaps (filed as sub-issues of taglib-7ek)

1. ~~**MP4 items — no functional round-trip on EITHER backend.**~~ **RESOLVED
   (taglib-1qn).** WASI dropped freeform `----:com.apple.iTunes:*` items on save
   (it routed them through the PropertyMap under the full atom key, which TagLib
   does not recognize). WASI now normalizes the iTunes atom key to the bare,
   uppercased NAME that TagLib's MP4 PropertyMap uses, so freeform items
   (including the Apple Sound Check `iTunNORM` atom) round-trip on both backends.
   Covered by `tests/mp4-items.test.ts` (loops both backends).
2. ~~**`setPictures` cross-backend parity.**~~ **RESOLVED (taglib-1dr).** No bug
   — the public `AudioFile.setPictures` replace + save round-trips on both
   backends. Covered by `picture-api.test.ts` (loops both backends).
3. ~~**`saveToFile` Emscripten full-load path.**~~ **RESOLVED (taglib-0iq).** No
   bug — the Emscripten full-load `saveToFile(target)` path now has a dedicated
   test in `audio-file-save.test.ts`. (Paths remain backend-specific by design:
   EM full-load, EM partial reconstruct, WASI path-mode save-as.)
4. ~~**`getRating`/`setRating` (singular) on WASI.**~~ **RESOLVED (taglib-86z).**
   No bug — `setRating`→`getRating` round-trips to the identical value on both
   backends. Covered by `rating-api.test.ts` (loops both backends).

5. ~~**ID3v1-only track/year is not promoted into ID3v2 on WASI.**~~ **RESOLVED
   (taglib-nft5).** The framing was wrong twice over. WASI was not failing to
   promote, it was ERASING: its declarative save routes the snapshot through
   `MPEG::File::setProperties()`, which rewrites the ID3v1 tag too
   (`mpegfile.cpp:191-192`), and the generic `Tag::setProperties()` zeroes every
   field the map omits. And the map only ever described ID3v2 —
   `TagUnion::properties()` returns the first non-empty tag's map without merging
   — so an ID3v1-only value was destroyed by a save that never meant to touch it
   (measured: track 5 → 0).

   The first fix preserved those fields down in C++, and code review showed that
   unsound: it made a deliberate clear **inexpressible**, because `clearTags()`
   builds its map from `properties()` and so could never name the field, and the
   value returned as a ghost in ID3v2. The read now merges ID3v1-only values
   instead (`merge_id3v1_only_properties`), which settles both directions and let
   the write-side preservation be deleted rather than special-cased further.
   Every C++ site that round-trips the map needs the merge — `getProperties`,
   `getProperty` and `setProperty`, not just the snapshot encoder.

6. ~~**An empty-valued property is invisible on WASI and destroyed on save.**~~
   **RESOLVED (taglib-yc1x).** A frame that exists holding an empty string is a
   different state from no frame at all. WASI collapsed both into `undefined`,
   so the value never reached the snapshot, `setProperties()` saw the field as
   absent, and TagLib deleted a frame the caller never touched — on any save,
   including one that changed nothing. Emscripten reported `[""]` and was
   unaffected. It generalised past the numeric `TCON` in the original report to
   ANY frame whose PropertyMap projection is empty; measured on the reference
   library, the keys that actually occur are `barcode` / `label` /
   `replayGainTrackGain`.

   Two attempts before this one tried to resolve it by inferring the CALLER's
   intent (is this `""` a delete or an empty value?), which is unresolvable —
   both arrive as identical bytes in the same argument, and the documented
   `readTags()` → `applyTags()` flow turns one into the other. The fix compares
   against the FILE instead: an empty value equal to what the file already held
   is a round-trip echo, not an instruction, so the typed mirror is skipped.
   That question is answerable, and only in `apply_propmap`, which holds both
   the incoming map and the open file.

   Writing an empty value _on purpose_, distinct from delete, remains
   unsupported: it needs a delete sentinel that is not `""` (`null`, or a
   dedicated remove API) applied to all ~25 string fields at once, because a
   a caller's `""` and a `""` read back from a file are identical bytes in the
   same argument. One consequence is already visible: writing `""` to a field
   whose stored value _already_ projects to empty is a no-op rather than a
   delete, on both backends. Use `setProperties({ key: [] })`, `clearTags()` or
   `removeId3v2Frames()` there.

7. ~~**MP4 covr reads back as `"Other"` on WASI.**~~ **RESOLVED (taglib-cvr).**
   An MP4 covr atom has no per-atom picture type; TagLib's
   `MP4::Tag::complexProperties("PICTURE")` emits only `data` + `mimeType`, no
   `pictureType` key. The WASI encoder defaulted the missing key to 0
   ("Other"), so every m4a picture read back as Other regardless of what was
   written, while Emscripten hardcoded type 3 ("FrontCover for MP4"). The
   encoder now maps the missing key to Front Cover when the file is an MP4,
   matching the Emscripten backend and every other format's convention (covr
   is album art by definition). Pinned by `picture-api.test.ts` "MP4 covr
   picture-type parity (taglib-cvr)", which loops both backends through
   write→save→reopen; the WASI instance was observed failing before the fix
   (`["Other", "Other"]`). Within one session the backends still answer
   differently for staged writes (WASI reads its cache, Emscripten the live
   object) — assert only on the reopened file. The write side is unaffected:
   MP4 `setComplexProperties` ignores `pictureType`, so BackCover/Media
   distinctions remain unrepresentable in m4a by design.

   **Boundary, not vendored (taglib-ri4b):** the fix lives in the WASI
   encoder (`encode_pictures` maps the missing key to Front Cover when the
   file is an MP4); the submodule stays at upstream taglib v2.3.2 — no
   vendored fork. Proposed upstream as taglib-ri4b; if merged, the boundary
   fallback can be deleted. Behavior is byte-identical; this parity test
   remains the guard.

8. ~~**Emscripten pictures are a silent no-op outside MPEG/MP4/FLAC/Ogg
   Vorbis.**~~ **RESOLVED (taglib-6ubi.3).** The Embind reader and writer
   dynamic-cast the file to four classes; `Ogg::Opus::File` and
   `Ogg::FLAC::File` derive from `Ogg::File`, not their Vorbis sibling, and
   every other format fell through to an empty array or a dropped write with no
   error. Both methods now use TagLib's generic `complexProperties("PICTURE")`
   / `setComplexProperties("PICTURE", ...)`, the same calls the WASI boundary
   uses, so the format decision is TagLib's. MP4 keeps its Front Cover
   normalization (covr has no picture type), and the read shape matches the
   WASI encoder's missing-key defaults (`application/octet-stream` for MIME,
   Front Cover for MP4's missing type). The shared boundary
   (`src/capi/taglib_pictures_support.h`) supplies the two things TagLib's
   generic setter does not: it creates the modern tag for ID3v1-only MPEG/TTA/
   WavPack/APE/MPC files (otherwise the write returns false and is silently
   dropped), and it removes MP4's `covr` item for an empty list (otherwise
   `removePictures()` / `clearTags()` leaves an empty atom). Pinned by
   `picture-formats.test.ts`, which loops both backends over the nine formats
   this test covers, an ID3v1-only TTA and WavPack, MP4 covr removal, and a
   foreign ffmpeg APIC read from AIFF; the Emscripten cases were observed
   failing before the fix (`0` pictures), while the WASI baseline passed the
   read/write cases and failed only the MP4 residue (its generic setter stores
   an empty `covr` item). The `[emscripten]` instance of that residue case is a
   cross-backend agreement check, not the regression guard.

Minor/unpaired (tracked here, not filed): `getProperty` string-overload
(single-backend each).

## Resolved divergence: the int-pair split (MP3/MP4)

`properties()` used to present a `TRACKNUMBER` of `"3/12"` differently per
backend — WASI split it into `trackNumber` + `totalTracks` for MPEG/MP4, while
Emscripten reported the raw string. It was lossless but real, and once the raw
string became a public typed field it meant the same input produced different
FILES depending on which backend loaded it (`taglib-febo`).

Resolved by making the raw string canonical everywhere (`taglib-asg`): the C shim
no longer transforms the PropertyMap in either direction, so both backends defer
to TagLib and agree by construction rather than by two transformations being kept
in sync. Narrowing a pair into number + total now happens only on the TYPED
surface (`mapPropertiesToExtendedTag`), where it is additive and cannot destroy
the raw value — so `readTags().totalTracks` still answers 12 for a `"3/12"`, and
`normalizeTagInput` suppresses the derived total on write so a round-trip cannot
store it twice.

Pinned by `property-raw-values.test.ts` ("reports 3/12 raw and identically on
both backends").
