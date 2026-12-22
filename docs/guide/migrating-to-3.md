# Migrating from 2.x to 3.0

Version 3.0 tells you what happened: errors have codes, writes report what a file could not
store, and a save that did not happen throws. This page lists what to change. The import
paths are the same as in 2.x.

Start with the compiler. It finds most of the first part. The second part lists what
compiles but behaves differently.

## What the compiler finds

### `applyTags()` resolves to an object

It has the file as `bytes`, and `notStored`, the fields that the file could not store.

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
change too. `applyTagsToFile()`, `updateFile()` and `copyWithTags()` resolved to nothing and
now resolve to `{ notStored }`. `setProperties()` returns the names of what was not stored,
and each result of `writeTagsBatch()` has them in `data.notStored`. With
`{ strict: true }` these functions throw instead, and write nothing.

### Errors have codes instead of classes

Every error is a `TagLibError`. Its `code` says what happened.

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
message texts are new: compare codes, not texts. `TagLibError` can no longer be constructed.
[Error handling](../concepts/error-handling.md) lists every code.

### A picture that is not there is no error

`exportCoverArt()` and `exportPictureByType()` resolve to `undefined` where 2.x threw a
`MetadataError`, and to the path, type and size of the picture otherwise. `copyCoverArt()`
resolves to the number of pictures that it copied, which can be 0.

```typescript
import { exportCoverArt } from "taglib-wasm";

const picture = await exportCoverArt("song.mp3", "cover.jpg");
if (picture === undefined) console.log("The song has no cover");
```

### Smaller changes of types

- **`save()`** – It returns `true` or throws. Remove `if (!file.save())`, and catch the error
  where you handled `false`.
- **`getProperty()`** – It gives `string[] | undefined` for every property, also for one such
  as `bpm` whose values look like numbers. That is what it gave in 2.x, too.
- **`tag()`** – No field is `undefined`. A missing text is `""` and a missing number is `0`, as
  before at run time.
- **`appleGaplessInfo`** – It is no field for `applyTags()` any more, because it describes the
  audio of one file. Write it with `file.setProperty("appleGaplessInfo", value)`.
- **`ExtendedTag.id3v2Frames`** – It is gone. It was never filled. Use `getId3v2Frames()`.

## What behaves differently

### A file that changed on disk is not overwritten

A save throws `FILE_CHANGED` when another program, or another open file of your own, changed
the file since it was opened. In 2.x, the later save won and the earlier change was lost.
Reopen the file and make the edit again. Two open files of one song are the usual cause:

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

### An MP3 save adds no ID3v1 tag

In 2.x, each save of an MP3 added one. In 3.0, a save updates an ID3v1 tag that is there and
adds none. For players that read only ID3v1, ask for it with `save({ id3v1: "write" })`.

### Wrong values are refused

These calls throw `INVALID_ARGUMENT` and leave the file as it was. In 2.x, they stored
something else, or nothing:

| Call                                                                 | 2.x                                                    |
| -------------------------------------------------------------------- | ------------------------------------------------------ |
| `setProperty("artist", "A\0B")`                                      | Two artists in an MP3, only `A` in a FLAC              |
| `setPictures()` with an empty `Uint8Array`, or with an `ArrayBuffer` | Replaced the cover with an empty picture               |
| `applyTags(file, { year: null })`, `{ bpm: NaN }`                    | Stored a value that is no number                       |
| `setTitle(undefined)`, `setYear("2020")`                             | Removed the title or kept it, depending on the backend |
| `setRating(NaN)`                                                     | Set the rating to 0                                    |

Give several values as a list, `["A", "B"]`, and wrap a buffer as `new Uint8Array(buffer)`.
`setRating()` on a format without ratings, such as WavPack or WMA, throws
`UNSUPPORTED_OPERATION`. In 2.x, it did nothing.

### Names that are no field are reported, not written

`applyTags(file, { ALBUM: "X" })` wrote the album in 2.x. In 3.0, `ALBUM` is in `notStored`,
and the field is `album`. Names of your own in capitals, such as `MYCUSTOM`, are written as
before.

### A year that differs from the date is reported

`readTags()` gives both `year` and `date`, and in a copy to another file `date` counts, as in
2.x. In 3.0, `notStored` names a `year` that says something else. The same holds for `track`
beside `trackNumber`, and `advisory` beside `itunesAdvisory`. To copy tags with another year, set
both:

```typescript
import { applyTagsToFile, readTags } from "taglib-wasm/simple";

const tags = await readTags("song.mp3");
await applyTagsToFile("copy.flac", { ...tags, year: 1999, date: "1999" });
```

### `applyTags()` writes text, and nothing else

Pictures, ratings and chapters in the tags are left out in every format. In 2.x, an MP4 file
took them and other formats did not. Use `setPictures()`, `setRatings()` and `setChapters()`.
A copy of tags also leaves out what a file says about its own audio, such as the bit rate mode
of a WMA. [`applyTags()`](../api/index.md#applytags) has the list.

### An edit reaches every tag in the file

An MP3 can have an ID3v2 and an APEv2 tag, and a FLAC an ID3v2 tag beside its own. Reads now
show values that only a second tag holds, and an edit changes the field in every tag that has
it. So a file can show an artist or a cover that 2.x did not. See
[Files with multiple tags](../concepts/files-with-multiple-tags.md).

### Smaller changes at run time

- **A year over a full date** – `setYear(1999)` leaves the date `1999-05-06` alone. Another year
  replaces the date, as before.
- **Several artists, on the WASI backend** – `tag().artist` gives `A / B`. In 2.x, it gave `A`.
- **`save()` of a file opened by path, on the Emscripten backend** – It writes the file. In 2.x,
  it changed only the data in memory.
- **The time of a save by path** – It waits until the disk has the data, which takes 5 to 10
  milliseconds on an SSD.
- **`clearTags()`** – It leaves what the file says about its own audio, such as the data for
  gapless playback.
- **`PROPERTIES` and `FormatMappings`** – The track number of a WAV is `IPRT`, no longer `ITRK`.
  For ID3v2, `producer` is `TIPL`, `involvedPeople` is a `TXXX` frame, and the names of the
  ReplayGain fields are in capitals. These are the names that TagLib writes.
