# TagLib Foot-Guns

TagLib-Wasm is built on [TagLib](https://taglib.org/), and inherits its format
support and its save semantics. In a few places a TagLib default silently
loses or corrupts data. TagLib-Wasm prevents each of them, so you get the same
result whichever backend runs and whatever else the file carries.

Each entry says what TagLib does, what TagLib-Wasm does instead, and which test
guards it.

## MP3: a save deletes track, date and genre values TagLib cannot read

**TagLib.** Every MP3 save runs a "duplicate" pass that copies missing fields
between the ID3v1 and ID3v2 tags. It decides a field is missing by reading it
as a number or a known genre, so a present value that is not a plain number
reads as missing:

| Tag    | Value                                                 | TagLib reads it as |
| ------ | ----------------------------------------------------- | ------------------ |
| `TRCK` | `A1`, `B2`, `Side A`, `0`                             | track 0            |
| `TDRC` | `unknown`, `n/a`                                      | year 0             |
| `TCON` | `200`, `255`, any number outside the ID3v1 genre list | no genre           |
| ID3v1  | year `????`                                           | year 0             |
| ID3v1  | genre byte outside the genre list (such as `250`)     | no genre           |

The pass then "fills" the field from the other tag. If that tag has a value,
it overwrites the one it could not read (a `TRCK` of `A1` beside ID3v1 track 3
became `3`). If it has none, the ID3v2 setter deletes the frame, and the
ID3v1 field is cleared. An open and save that changed nothing removed vinyl
track numbers such as `A1`, and the same values could not be written at all.
The same pass replaced an empty ID3v1 comment with an iTunes payload such as
`iTunNORM`.

**TagLib-Wasm.** MP3 saves run the same pass, minus the steps that lose data:

- A value that is present in either tag is never treated as missing.
- An empty ID3v1 comment never clears ID3v2's comment frames.
- A described comment (`iTunNORM`, `iTunSMPB`) is never copied into ID3v1.
- An ID3v1 value is not copied into ID3v2 when APEv2 already carries that
  field, because APEv2 outranks ID3v1 when the tags are read.

A genuinely absent field is still filled from the other tag, as TagLib does
it. With `id3v1: "write"` (the default) both directions run and ID3v1 is
written. With `"keep"` only ID3v1's values fill ID3v2, and the ID3v1 block
stays as it is on disk. With `"remove"` nothing is copied.

`id3v2Version: 3` is a separate, lossy conversion: ID3v2.3 has no `TDRC`, and
TagLib's conversion drops or shortens a date that is not a plain year
(`n/a` is dropped, `unknown` becomes `unkn`), and a `TCON` of `255` reads back
empty.

**Tests.** `tests/property-raw-values.test.ts` ("an MPEG save keeps a
TRCK/TDRC that narrows to 0"), `tests/live-round10-fixes.test.ts` ("MPEG
duplicate policy") and `tests/live-handle-preservation.test.ts`.

## ID3v1: a save truncates a 30-byte comment and deletes footers TagLib reads as empty

This applies to every format that can carry an ID3v1 footer: MP3, APE,
Musepack, WavPack, TrueAudio and FLAC.

**TagLib.** Two things happen whenever a save renders the ID3v1 tag, even for
an edit to an unrelated field such as the title:

- TagLib always writes the ID3v1.1 layout: a 28-byte comment followed by a
  track byte. An ID3v1.0 tag's comment can use all 30 bytes, and its last two
  bytes were cut off.
- TagLib writes the footer only when the tag reads as non-empty, and deletes
  it otherwise. A footer whose only value is one TagLib reads as missing, such
  as genre byte `250` or the year `????`, was deleted.

**TagLib-Wasm.** After TagLib saves, TagLib-Wasm checks the footer:

- A 30-byte comment is written back in full when neither the comment nor the
  track number was changed. Setting either one writes TagLib's ID3v1.1 layout,
  as before, and comment bytes 29 and 30 that are only spaces count as
  padding. While such a comment is kept, ID3v1's track is not filled in from
  ID3v2 on MP3, since the comment uses the track byte's place.
- A footer TagLib deleted is written again, rendered by TagLib, when the tag
  still holds stored values. A footer you clear or remove (`clearTags()`, or
  `save({ id3v1: "remove" })` on MP3) stays removed.

**Tests.** `tests/live-handle-preservation.test.ts`,
`tests/live-authority-removal.test.ts`, `tests/ape-physical-delta.test.ts`,
`tests/live-round11-fixes.test.ts` ("physical ID3v1 presence survives save")
and `tests/wasi-path-io.test.ts`.
