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
