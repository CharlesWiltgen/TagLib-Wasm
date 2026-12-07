# Synchronized Lyrics and Event Timing

ID3v2 tags carry two timed frame types that are not text properties:

- **SYLT** — synchronized lyrics: timed lines for karaoke, lyric videos, or
  highlighting the current line.
- **ETCO** — event timing codes: timed cues such as intro/verse/refrain starts,
  key changes, and profanity markers.

TagLib-Wasm exposes both as typed frames. Neither rides the text `PropertyMap`,
so they have dedicated accessors on `AudioFile`. They exist only on MP3 and
ADTS AAC; every other format throws `UnsupportedFormatError`. Payloads that
TagLib does not model remain reachable through `getId3v2Frames("SYLT")` /
`getId3v2Frames("ETCO")`.

## Reading

```typescript
import { TagLib } from "taglib-wasm";

const taglib = await TagLib.initialize();
using file = await taglib.open("karaoke.mp3");

// One entry per SYLT frame, in file order.
for (const lyrics of file.getSynchronizedLyrics()) {
  console.log(lyrics.language, lyrics.description, lyrics.type);
  for (const line of lyrics.lines) {
    console.log(line.timeMs, line.text);
  }
}

const codes = file.getEventTimingCodes(); // EventTimingCodes | null
if (codes) {
  for (const event of codes.events) {
    console.log(event.timeMs, event.type); // name or numeric code
  }
}
```

## Writing

```typescript
file.setSynchronizedLyrics([
  {
    language: "eng",
    description: "Karaoke",
    type: "lyrics",
    timestampFormat: "ms",
    lines: [
      { timeMs: 0, text: "First line" },
      { timeMs: 1_500, text: "Second line" },
    ],
  },
]);

file.setEventTimingCodes({
  timestampFormat: "ms",
  events: [
    { timeMs: 0, type: "introStart" },
    { timeMs: 1_000, type: 0xe5 }, // user-defined event: numeric fallback
    { timeMs: 2_000, type: "audioEnd" },
  ],
});

file.save();
```

`setSynchronizedLyrics()` replaces **all** SYLT frames (`[]` clears them).
`setEventTimingCodes()` replaces the tag's single ETCO frame; `null` removes it.
Writes are staged until `save()` on the WASI backend and applied immediately on
the Emscripten backend, as with the other `AudioFile` setters.

## Types

| Type                          | Shape                                                                                                                         |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `SynchronizedLyrics`          | `{ language, description?, type?, timestampFormat?, lines }` — one SYLT frame                                                 |
| `SynchronizedLyricsLine`      | `{ timeMs, text }`                                                                                                            |
| `SyltType`                    | `"other" \| "lyrics" \| "textTranscription" \| "movement" \| "events" \| "chord" \| "trivia" \| "webpageUrls" \| "imageUrls"` |
| `SynchronizedTimestampFormat` | `"ms" \| "mpegFrames"`                                                                                                        |
| `EventTimingCodes`            | `{ timestampFormat?, events }` — the tag's ETCO frame                                                                         |
| `EventTimingCode`             | `{ timeMs, type }`                                                                                                            |
| `EtcoEventType`               | Predefined event names from `"padding"` through `"audioFileEnds"`                                                             |

Notes:

- `timestampFormat` is omitted when the frame declares an unknown format;
  writes default to `"ms"`.
- `SyltType` covers all nine predefined SYLT content types. TagLib normalizes
  unrecognized content-type bytes to `"other"`, so every file-derived frame
  carries a name.
- `timeMs` is rounded to the nearest integer; negative values clamp to 0. This
  keeps the WASI wire format unsigned and rounds identically on both backends.
- `EtcoEventType` covers the predefined ETCO events. Custom events (the
  `0xE0`–`0xEF` user range) and unrecognized codes read back as numbers and
  round-trip numerically.
- A file can carry several SYLT frames (different language, description, or
  content type); they are returned in file order.
