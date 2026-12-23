# Migrating from 2.x to 3.0

Version 3.0 tells you what happened: errors have codes, writes report what a file could not
store, and a save that did not happen throws. This page lists what to change. The import
paths are the same as in 2.x.

## Checklist

1. Run your tests on 2.x and note the result, so that you can tell old failures from new ones.
2. Install 3.0 with `npm install taglib-wasm@3`, `pnpm add taglib-wasm@3` or
   `bun add taglib-wasm@3`. In Deno, import `npm:taglib-wasm@3` or
   `jsr:@charlesw/taglib-wasm@3`. Node.js must be 24.23.0 or later. Deno can refuse a version
   that is less than a day old: `--minimum-dependency-age=0` allows it.
3. Run the TypeScript compiler, and fix what it finds with the first table.
4. Search the code for each row of the second table. The compiler reports nothing new there:
   the code still compiles, or it got past the types with `any` or a cast. In plain
   JavaScript, search for the rows of both tables.
5. Run the tests, and look at tests that compare error texts or whole files.
6. Try it on **copies** of real music files, in every format that you use: read the tags, edit
   them, replace a cover, and check that the files still play.

If something behaves differently and is not on this page, please
[open an issue](https://github.com/CharlesWiltgen/TagLib-Wasm/issues) with the smallest code
that shows it, the file format, the runtime and its version, and what 2.x did.

For coding agents, [AGENTS.md](https://github.com/CharlesWiltgen/TagLib-Wasm/blob/main/AGENTS.md)
has the 3.0 API, recipes and common mistakes in one file. It is in the npm package of 3.0.0, too.

| The compiler finds                                                                                | Change to                                                                         |
| ------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| The result of `applyTags()` used as bytes                                                         | [`const { bytes } = await applyTags(…)`](#applytags-resolves-to-an-object)        |
| `InvalidFormatError`, `isFileOperationError()` and the other classes and guards                   | [`isTagLibError(error, "INVALID_FORMAT")`](#errors-have-codes-instead-of-classes) |
| `error.code` compared with `"FILE_OPERATION"`, `"METADATA"`, `"MEMORY"` or `"UNSUPPORTED_FORMAT"` | [The new codes](#errors-have-codes-instead-of-classes)                            |
| `error.bufferSize`, `error.format`                                                                | [`error.details`](#errors-have-codes-instead-of-classes)                          |
| `new TagLibError(…)` in a test                                                                    | [`TagLibError.from(…)`](#an-error-for-a-test)                                     |
| `BatchResult<void>` for the result of `writeTagsBatch()`                                          | [`BatchResult<TagWriteResult>`](#smaller-changes-of-types)                        |
| A plain `Error` in a `FolderScanItem` or a batch result that a test makes                         | [A `TagLibError`](#an-error-for-a-test)                                           |
| `getProperty("compilation")` used as a boolean                                                    | [Compare the text with `"1"`](#smaller-changes-of-types)                          |
| `appleGaplessInfo` in `applyTags()`                                                               | [`file.setProperty("appleGaplessInfo", value)`](#smaller-changes-of-types)        |
| `id3v2Frames` of a tag                                                                            | [`file.getId3v2Frames()`](#smaller-changes-of-types)                              |
| `loadTagLibModule()`, `createTagLib()` or `new TagLib()`                                          | [`TagLib.initialize(options)`](#smaller-changes-of-types)                         |
| `AudioFileImpl`, `TagLibModule`, `WasmModule`                                                     | [`AudioFile`, `TagLib`](#smaller-changes-of-types)                                |
| A second argument of `createPictureDownloadURL()`                                                 | [Leave it out](#smaller-changes-of-types)                                         |

| Search for                                                                         | Change to                                                                                               |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `if (!file.save())`, or any test of what `save()` returns                          | [`try` and `catch`](#save-never-returns-false)                                                          |
| `catch` around `exportCoverArt()`, `exportPictureByType()` or `copyCoverArt()`     | [A check for `undefined`, or for `0`](#a-picture-that-is-not-there-is-no-error)                         |
| `"ENOENT"`, or a comparison with `error.message`                                   | [`isTagLibError(error, "FILE_NOT_FOUND")`](#errors-have-codes-instead-of-classes)                       |
| `Promise.all()` or two open files that edit one song                               | [One `edit()` for all changes, or one after the other](#a-file-that-changed-on-disk-is-not-overwritten) |
| `{ ...tags, year }` written to another file                                        | [Set `date` too](#a-new-year-beside-the-old-date-is-written)                                            |
| `save()` of an MP3 for players that read only ID3v1                                | [`save({ id3v1: "write" })`](#an-mp3-save-adds-no-id3v1-tag)                                            |
| `"\0"` between values                                                              | [`setProperties({ artist: ["A", "B"] })`](#wrong-values-are-refused)                                    |
| An `ArrayBuffer` as picture data                                                   | [`new Uint8Array(buffer)`](#wrong-values-are-refused)                                                   |
| `setYear()` or `setTrack()` with a string, `null`, `undefined` or `NaN` as a value | [A number or a text, or leave the call out](#wrong-values-are-refused)                                  |
| `setRating()` for a WavPack or WMA file                                            | [Expect `UNSUPPORTED_OPERATION`](#wrong-values-are-refused)                                             |
| `applyTags()` with names such as `ALBUM` or `myCustom`                             | [`album`, `MYCUSTOM`](#names-that-are-no-field-are-reported-not-written)                                |
| `applyTags()` with `pictures`, `ratings` or `chapters`                             | [`setPictures()`, `setRatings()`, `setChapters()`](#applytags-writes-text-and-nothing-else)             |
| `applyTags()` with `year: 0` or `track: 0`                                         | [Expect the field to be removed](#smaller-changes-at-run-time)                                          |
| `tag().title ?? "none"`                                                            | [`tag().title \|\| "none"`](#smaller-changes-at-run-time)                                               |
| `tag().artist`, `title`, `album`, `genre` or `comment` compared with one value     | [`getProperty("artist")`, a list](#smaller-changes-at-run-time)                                         |
| A test that "changes" a file by writing the value it has                           | [Write another value](#save-never-returns-false)                                                        |
| `catch` around `readFormat()`                                                      | [A check for `undefined`](#questions-about-a-file-have-an-answer-or-an-error)                           |
| `isValidAudioFile()` for a path that may not exist                                 | [`try` and `catch`](#questions-about-a-file-have-an-answer-or-an-error)                                 |
| `scanFolder()` without `extensions`                                                | [Expect more files](#smaller-changes-at-run-time)                                                       |
| `"COMMENT:ITUNNORM"` or `"COMMENT:ITUNSMPB"` from `properties()`                   | [`appleSoundCheck`, `appleGaplessInfo`](#smaller-changes-at-run-time)                                   |
| `wasmUrl` with `@latest` or another version in it                                  | [The exact version that you installed](#smaller-changes-at-run-time)                                    |
| `setProperties()` with the map of another file                                     | [Expect fields of the audio to be left out](#smaller-changes-at-run-time)                               |
| `ITRK`, `involvedPeople` or `producer` from `PROPERTIES` or `FormatMappings`       | [The new names](#smaller-changes-at-run-time)                                                           |

The rest of this page explains each change, first what the compiler finds, then what behaves
differently, with the most likely first. Every row links to its section.

## What the compiler finds

### `applyTags()` resolves to an object

It has the file as `bytes`, and `notStored`, the fields that the file could not store. The
compiler says, for example, "Property 'length' does not exist on type 'AppliedTags'".

```typescript
// 2.x
const modified = await applyTags("song.mp3", { title: "New" });
```

```typescript
// 3.0
import { applyTags } from "taglib-wasm/simple";

const { bytes, notStored } = await applyTags("song.mp3", { title: "New" });
if (notStored.length > 0) console.warn("Not stored:", notStored);
```

Plain JavaScript gets no compile error here: code that writes the result to a file must
change too. `clearTags()`, `applyCoverArt()` and the other functions for pictures still
resolve to the bytes.

`applyTagsToFile()`, `updateFile()` and `copyWithTags()` resolved to nothing and now resolve to
`{ notStored, leftOut }`, and so does `setProperties()`. Each result of `writeTagsBatch()` has
both in `data`. `leftOut` names the
[fields of the audio](https://charleswiltgen.github.io/TagLib-Wasm/api/#fields-of-the-audio)
of another file, which are not copied. That is no failure. With `{ strict: true }` these functions throw
instead, and write nothing. Use it where a file with a field missing is worse than no change.

### Errors have codes instead of classes

Every error is a `TagLibError`. Its `code` says what happened. The old classes are gone
("has no exported member 'InvalidFormatError'").

```typescript
// 2.x
try {
  await readTags("song.mp3");
} catch (error) {
  if (error instanceof InvalidFormatError) skip();
  else if (isFileOperationError(error)) report(error.path);
  else throw error;
}
```

```typescript
// 3.0
import { isTagLibError, readTags } from "taglib-wasm/simple";

try {
  await readTags("song.mp3");
} catch (error) {
  if (isTagLibError(error, "INVALID_FORMAT", "AMBIGUOUS_FORMAT")) skip();
  else if (isTagLibError(error) && error.category === "file")
    report(error.path);
  else throw error;
}
```

These classes and their guards are gone:

| 2.x                                                    | 3.0                                                                                     |
| ------------------------------------------------------ | --------------------------------------------------------------------------------------- |
| `InvalidFormatError`, `isInvalidFormatError()`         | `INVALID_FORMAT`, or `AMBIGUOUS_FORMAT` for data that fits several formats              |
| `UnsupportedFormatError`, `isUnsupportedFormatError()` | `UNSUPPORTED_OPERATION`                                                                 |
| `FileOperationError`, `isFileOperationError()`         | The category `file`, such as `FILE_NOT_FOUND`, and `SAVE_REFUSED` or `SAVE_FAILED`      |
| `MetadataError`, `isMetadataError()`                   | `INVALID_ARGUMENT` for a wrong value, `HANDLE_DISPOSED` for a file that was disposed of |
| `MemoryError`, `isMemoryError()`                       | `OUT_OF_MEMORY`                                                                         |
| `EnvironmentError`, `isEnvironmentError()`             | `ENVIRONMENT`                                                                           |
| `TagLibInitializationError`                            | `INITIALIZATION`                                                                        |
| `error.bufferSize`, `error.format`, …                  | `error.details`                                                                         |

The codes `FILE_OPERATION`, `METADATA`, `UNSUPPORTED_FORMAT`, `MEMORY`, `WASM_MEMORY`,
`MODULE_LOAD` and `WASI_HOST` are gone too. A `switch` over them needs the new ones. The
message texts are new: compare codes, not texts.

A call with a wrong kind of input, such as `applyTagsToFile(bytes)`, now gives
`INVALID_ARGUMENT` and no longer `FILE_OPERATION`.

Errors of the system have these codes too. For a folder that does not exist, `scanFolder()`
threw an error of Node.js with the code `ENOENT`. Now the code is `FILE_NOT_FOUND`, and
`error.cause` is the error of Node.js. A comparison with `"ENOENT"` compiles, but is never true.

The category `file` has more than missing files, such as `PERMISSION_DENIED`. Where 2.x code
means "the file is missing", compare with `FILE_NOT_FOUND`.

The type `TagLibErrorCode` and the page
[Error handling](https://charleswiltgen.github.io/TagLib-Wasm/concepts/error-handling.html) list every code.

### An error for a test

Do not construct a `TagLibError`. `TagLibError.from()` makes one from what `toJSON()` gives. All
five fields are needed, and `name` is always `"TagLibError"`:

```typescript
import { TagLibError } from "taglib-wasm";

const error = TagLibError.from({
  name: "TagLibError",
  code: "FILE_NOT_FOUND",
  category: "file",
  message: "The file does not exist",
  details: {},
});
const item = { status: "error", path: "song.mp3", error };
```

The errors in the results of `scanFolder()` and of the batch functions are typed as
`TagLibError`, so a plain `Error` no longer fits there. Only `editTagsBatch()` can give an error
of your own callback: its result is a `BatchResult<void, Error>`.

### Smaller changes of types

- **`writeTagsBatch()`** – It resolves to a `BatchResult<TagWriteResult>`, no longer to a
  `BatchResult<void>`: each `data` has `notStored` and `leftOut`.

- **`getProperty("compilation")`** – It is typed as `string[]`, no longer as `boolean[]`. The
  values were always text: compare with `"1"`.
- **`appleGaplessInfo`** – It is no field for `applyTags()` any more, because it describes the
  audio of one file. Write it with `file.setProperty("appleGaplessInfo", value)`.
- **`ExtendedTag.id3v2Frames`** – It is gone. It was never filled. Use `getId3v2Frames()`.
- **`loadTagLibModule()`, `createTagLib()` and `new TagLib()`** – They are gone.
  `TagLib.initialize()` does all of it and takes the same options, such as `wasmBinary`.
- **`AudioFileImpl`, `TagLibModule` and `WasmModule`** – These types described the inside of
  TagLib-Wasm. Use `AudioFile` and `TagLib`.
- **`createPictureDownloadURL(picture)`** – It takes no file name. It never used one: set
  `link.download`.

## What behaves differently

### A file that changed on disk is not overwritten

A save throws `FILE_CHANGED` when another program, or another open file of your own, changed
the file since it was opened. In 2.x, the later save could win and the earlier change was
lost. Reopen the file and make the edit again.

A usual cause is two `edit()` calls or two open files for one song at the same time. Make all
changes in one `edit()`, or await one after the other. Functions that take no callback, such as `applyTagsToFile()` and
`updateFile()`, wait for each other by themselves.

```typescript
import { isTagLibError, TagLib } from "taglib-wasm";

const taglib = await TagLib.initialize();
const setTitle = () =>
  taglib.edit("song.mp3", (file) => {
    file.tag().setTitle("New");
  });

try {
  await setTitle();
} catch (error) {
  if (!isTagLibError(error, "FILE_CHANGED")) throw error;
  await setTitle();
}
```

### A new year beside the old date is written

`readTags()` gives both `year` and `date`. In 2.x, `date` always counted, so
`applyTagsToFile("song.mp3", { ...tags, year: 1999 })` changed nothing. In 3.0, the one that you
changed counts, and the date becomes `1999`.

In a copy to **another** file both are new, and `date` counts, as in 2.x. There, `notStored`
names a `year` that says something else. The same holds for `track` beside `trackNumber`, and
`advisory` beside `itunesAdvisory`. To copy tags with another year, set both:

```typescript
import { applyTagsToFile, readTags } from "taglib-wasm/simple";

const tags = await readTags("song.mp3");
await applyTagsToFile("copy.flac", { ...tags, year: 1999, date: "1999" });
```

### A picture that is not there is no error

`exportCoverArt()` and `exportPictureByType()` resolve to `undefined` where 2.x threw a
`MetadataError`, and to the path, type and size of the picture otherwise. `copyCoverArt()`
resolves to the number of pictures that it copied, which can be 0. Code that used `catch` to
learn that there is no cover must check for these instead.

```typescript
import { exportCoverArt } from "taglib-wasm";

const picture = await exportCoverArt("song.mp3", "cover.jpg");
if (picture === undefined) console.log("The song has no cover");
```

### Questions about a file have an answer, or an error

`readFormat()` resolves to `undefined` when the content is no audio, as documented. In 2.x,
it threw. `isValidAudioFile()` still resolves to `false` for such a file, but it no longer
says so about a file that it could not read: a missing file, one without permission, and a
Wasm module that does not start all throw.

```typescript
// 3.0
try {
  if (await isValidAudioFile(path)) await index(path);
} catch (error) {
  if (!isTagLibError(error, "FILE_NOT_FOUND")) throw error;
}
```

### `save()` never returns `false`

It returns `true` or throws. Remove `if (!file.save())`, which still compiles, and catch the
error where you handled `false`. A save without an edit leaves the file as it is.
Setting a field to the value that it has is no edit either, so the file and its time of change
stay the same.

### An MP3 save adds no ID3v1 tag

In 2.x, each save of an MP3 added one. In 3.0, a save updates an ID3v1 tag that is there and
adds none. For players that read only ID3v1, ask for it with `save({ id3v1: "write" })`. That
writes the tag from the current values, even if you changed nothing else.

### Wrong values are refused

These calls throw `INVALID_ARGUMENT` and leave the file as it was:

| Call                                                                 | 2.x                                                    |
| -------------------------------------------------------------------- | ------------------------------------------------------ |
| `setProperty("artist", "A\0B")`                                      | Two artists in an MP3, only `A` in a FLAC              |
| `setPictures()` with an empty `Uint8Array`, or with an `ArrayBuffer` | Replaced the cover with an empty picture               |
| `applyTags(file, { year: null })`, `{ bpm: NaN }`                    | Stored a value that is no number                       |
| `setTitle(undefined)`                                                | Removed the title or kept it, depending on the backend |
| `setYear("2020")`                                                    | Stored 2020: use `Number(value)`                       |
| `setRating(NaN)`                                                     | Set the rating to 0                                    |

`setProperty()` takes one value. For several, use `setProperties({ artist: ["A", "B"] })`, which
leaves the other properties alone, or `artist: ["A", "B"]` in `applyTags()`. Wrap a buffer as
`new Uint8Array(buffer)`.
`setRating()` on a format without ratings, such as WavPack or WMA, throws
`UNSUPPORTED_OPERATION`. In 2.x, it did nothing.

### Names that are no field are reported, not written

`applyTags(file, { ALBUM: "X" })` wrote the album in 2.x. In 3.0, `ALBUM` is in `notStored`,
and the field is `album`. Names of your own are written as before if they are in capitals, such
as `MYCUSTOM`. Check first whether there is a field for it: `mood`, for example, is one. In 2.x, `myCustom` was written as `MYCUSTOM`. Now it is in `notStored`, too.
`setProperties()` still takes names such as `ALBUM`.

### `applyTags()` writes text, and nothing else

Pictures, ratings and chapters in the tags are left out in every format. In 2.x, an MP4 file
took them on the WASI backend. Use `setPictures()`, `setRatings()` and `setChapters()`.
A copy of tags also leaves out what a file says about its own audio, such as the bit rate mode
of a WMA. [`applyTags()`](https://charleswiltgen.github.io/TagLib-Wasm/api/#applytags) has the list.

### An edit reaches every tag in the file

An MP3 can have an ID3v2 and an APEv2 tag, and a FLAC an ID3v2 tag beside its own. Reads now
show values that only a second tag holds, and an edit changes the field in every tag that has
it. So a file can show an artist or a cover that 2.x did not. See
[Files with multiple tags](https://charleswiltgen.github.io/TagLib-Wasm/concepts/files-with-multiple-tags.html).

### Smaller changes at run time

- **A year over a full date** – `setYear(1999)` leaves the date `1999-05-06` alone. Another year
  replaces the date, as before.
- **Several values, on the WASI backend** – `tag()` joins them: `tag().artist` gives `A / B`. In
  2.x, it gave `A`. The same holds for `title`, `album`, `genre` and `comment`.
- **`EXPLICIT` in a FLAC, Ogg or Opus file** – It keeps its name. In 2.x, writing `properties()`
  back renamed it to `ITUNESADVISORY`, and up to 2.7.1 most other writes did, too.
- **`save()` of a file opened by path, on the Emscripten backend** – It writes the file. In 2.x,
  it changed only the data in memory.
- **The time of a save by path** – It waits until the disk has the data, which takes about 10
  milliseconds more on an SSD.
- **`applyTags(file, { year: 0 })`** – It removes the year. In 2.x, it stored `0`. The same holds
  for `track`.
- **`tag()`** – No field is typed as `undefined`. A missing text is `""` and a missing number is
  `0`, as before at run time, so `tag().title ?? "none"` needs `||`.
- **`readProperties()`, on the WASI backend** – It gives `bitrateMode`, as on the Emscripten
  backend.
- **`scanFolder()` and the other functions for folders** – Without `extensions`, they include
  the files of every format that TagLib reads. In 2.x, they left out audiobooks (`.m4b`), AIFF,
  AAC, DSD and others without a word.
- **Sound Check and gapless data in an MP3** – `appleSoundCheck` and `appleGaplessInfo` are
  read from the comments where iTunes keeps them, and written there. In 2.x, they went to a
  `TXXX` frame, which iTunes does not use for them. Such a frame is still read, and writing
  another value moves it. To move an unchanged value, call `removeProperty()` before
  `setProperty()`.
- **`wasmUrl`** – The Wasm file must be of the release that you installed, such as
  `taglib-wasm@3.0.0`. The code of 2.x does not start with the Wasm file of 3.0, so with
  `@latest` in the address a site on 2.x stops when 3.0.0 comes out, before you upgrade it.
- **`copy.setProperties(source.properties())`** – It leaves what `copy` says about its own
  audio, such as `appleGaplessInfo`, and returns the names of those fields in `leftOut`. In 2.x, it wrote
  the values of the source, with which players can cut the sound of a newly encoded file.
  The `properties` of `writeTagsBatch()` work the same. `setProperty()`, `setMP4FreeformItems()`
  and `setId3v2Frames()` write what you give them. So if you copy with those, leave out the
  [fields of the audio](https://charleswiltgen.github.io/TagLib-Wasm/api/#fields-of-the-audio).
- **`clearTags()`** – It leaves what the file says about its own audio, such as the data for
  gapless playback.
- **`PROPERTIES` and `FormatMappings`** – The track number of a WAV is `IPRT`, no longer `ITRK`.
  For ID3v2, `producer` is `TIPL`, `involvedPeople` is a `TXXX` frame, and the names of the
  ReplayGain fields are in capitals. These are the names that TagLib writes.
