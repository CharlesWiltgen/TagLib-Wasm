# Working with Chapters

TagLib-Wasm reads and writes chapter markers — the named, timestamped sections
used by audiobooks, podcasts, and long-form recordings — through the Full API's
`AudioFile.getChapters()` and `AudioFile.setChapters()`.

## Quick Start

```typescript
import { TagLib } from "taglib-wasm";

const taglib = await TagLib.initialize();
using file = await taglib.open("audiobook.m4b");

// Read chapters (always ordered by start time)
for (const ch of file.getChapters()) {
  console.log(
    `${ch.startTimeMs}–${ch.endTimeMs ?? "?"} ${ch.title} (${ch.source})`,
  );
}

// Replace all chapters
file.setChapters([
  { startTimeMs: 0, title: "Intro" },
  { startTimeMs: 95_000, title: "Chapter 1" },
  { startTimeMs: 612_000, title: "Chapter 2" },
]);
file.save();
```

## The Chapter Type

```typescript
interface Chapter {
  /** Chapter start, milliseconds from the start of the file. On write it is
   *  rounded, clamped to 0, and bounded by the target container and requested
   *  MP4 style: ID3v2 CHAP and MP4 QuickTime (also "both") cap at unsigned
   *  32-bit milliseconds (4,294,967,295); MP4 Nero caps at 922,337,203,685,477
   *  ms (signed 64-bit 100-ns units). Non-finite timestamps throw INVALID_ARGUMENT. */
  startTimeMs: number;
  /**
   * Chapter end, milliseconds. Explicit for ID3v2 CHAP frames; inferred for
   * MP4 chapters (the next chapter's start, or the track duration for the
   * last one). `undefined` only when the duration can't be determined.
   */
  endTimeMs?: number;
  /** Chapter title. */
  title?: string;
  /** ID3v2 CHAP element ID. `undefined` for MP4 chapters. */
  id?: string;
  /** Which container structure this chapter was read from. */
  source?: "id3" | "nero" | "quicktime";
}
```

## How chapters are stored

| Format               | Read from                                               | Written by `setChapters()`                      |
| -------------------- | ------------------------------------------------------- | ----------------------------------------------- |
| MP3                  | ID3v2 `CHAP` frames                                     | ID3v2 `CHAP` frames                             |
| MP4 (.m4a/.m4b/.mp4) | QuickTime chapter track (preferred) or Nero `chpl` atom | QuickTime track, Nero atom, or both — see below |
| Other                | —                                                       | throws `UNSUPPORTED_OPERATION`                  |

When an MP4 file has both a QuickTime chapter track and a Nero `chpl` atom,
`getChapters()` returns the QuickTime chapters (they have no length limit and
are what Apple devices read). Each returned chapter reports which structure it
came from via `source`.

## Choosing an MP4 chapter style

For MP4 files, `setChapters()` accepts a `SetChaptersOptions` with
`mp4ChapterStyle`:

```typescript
file.setChapters(chapters, { mp4ChapterStyle: "both" });
```

| Value                   | Writes                    | Read by                                       | Notes                                                                             |
| ----------------------- | ------------------------- | --------------------------------------------- | --------------------------------------------------------------------------------- |
| `"quicktime"` (default) | a QuickTime chapter track | Apple Books / Podcasts / iOS and most players | no chapter-count limit                                                            |
| `"nero"`                | a Nero `chpl` atom        | ffmpeg, foobar2000, MP4Box                    | ignored by Apple devices; **max 255 chapters**                                    |
| `"both"`                | both of the above         | everything                                    | with >255 chapters the QuickTime track gets all, the Nero atom gets the first 255 |

The structures you don't select are removed, so the file ends up with exactly
what you asked for. `mp4ChapterStyle` is ignored for MP3 (which always writes
ID3v2 `CHAP` frames).

## Chapter end times

- **MP3**: `endTimeMs` is part of the `CHAP` frame. If you omit it when writing,
  it's filled from the next chapter's start time — and from the track duration
  for the last chapter.
- **MP4**: chapters are start-time-only on disk, so `endTimeMs` is always
  _inferred_ on read (the next chapter's start, or `audioProperties().durationMs`
  for the last one) and ignored on write.
- **Bounds**: timestamps must be finite (`NaN`/`Infinity` throw `INVALID_ARGUMENT`
  before chapters are ordered or end times inferred). Finite values round to the
  nearest millisecond and clamp to 0. The bound is chosen from the requested
  destination before ordering and end-time inference: ID3v2 CHAP (MP3/AAC) and
  the MP4 QuickTime chapter track (`"quicktime"` default, and the `"both"`
  intersection) cap at 4,294,967,295 ms (unsigned 32-bit sample ticks at
  timescale 1000); the Nero `chpl` atom caps at 922,337,203,685,477 ms (signed
  64-bit 100-nanosecond units). Chapter titles and IDs cannot contain an
  embedded NUL; a rejected `setChapters` list leaves existing chapters
  untouched.

## Editing chapters

Pass the chapters you read back with your changes. On MP3 a chapter can hold
more than `getChapters()` shows, such as a picture, a link or a subtitle. A
chapter whose `id` is still in the list keeps all of it:

```typescript
file.setChapters(
  file
    .getChapters()
    .map((ch) => (ch.title === "Intro" ? { ...ch, title: "Welcome" } : ch)),
);
```

Some files give several chapters the same `id`. These are told apart by their
times and titles: moving one leaves the others as they were, and so does moving
all of them by the same amount. Two that also share a title, or have none, can
still trade their pictures and links when several of them change at once, or
when one moves to exactly where moving all of them would put it.

A chapter without an `id` is a new one and gets an ID of its own. If the file
has a table of contents (`CTOC`), new chapters are added to it, up to its limit
of 255 entries, and removed ones taken out.

## Clearing chapters

```typescript
file.setChapters([]); // removes all chapter structures
file.save();
```

## Examples

### List chapters as a table of contents

```typescript
const fmt = (ms: number) => {
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

for (const ch of file.getChapters()) {
  console.log(`${fmt(ch.startTimeMs)}  ${ch.title ?? "(untitled)"}`);
}
```

### Build chapters from a cue list

```typescript
const cues = [
  { at: 0, name: "Opening" },
  { at: 132_500, name: "Topic 1" },
  { at: 945_000, name: "Topic 2" },
];

file.setChapters(cues.map((c) => ({ startTimeMs: c.at, title: c.name })));
file.save();
```

### Maximum compatibility for a podcast MP4

```typescript
using file = await taglib.open("episode.m4a");
file.setChapters(chapters, { mp4ChapterStyle: "both" });
file.save();
```

## See also

- [API Reference — Chapter Methods](https://charleswiltgen.github.io/TagLib-Wasm/api/#chapter-methods)
- [Broadcast Metadata (BWF bext / iXML)](./broadcast-metadata.md)
