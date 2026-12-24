# Gotchas

A few things surprise people who are new to TagLib-Wasm, or to audio files. Each one links to
the full explanation.

## In your code

### `save()` doesn't change the bytes you passed in

For a file opened from a path, `save()` writes to the disk. For a file opened from bytes, it
changes only TagLib-Wasm's copy. Get the result with `getFileBuffer()`, and only after
`save()`: before that, it doesn't have your edits.

```typescript
using file = await taglib.open(bytes);
file.setProperty("title", "New");
file.save();
const result = file.getFileBuffer();
```

More: [`getFileBuffer()`](../api/index.md#getfilebuffer)

### `setProperty()` takes one value

For several, such as two artists, use `setProperties()`. It leaves your other tags alone.

```typescript
file.setProperties({ artist: ["Ann", "Ben"] });
```

More: [`setProperties()`](../api/index.md#setproperties)

### A copy leaves out what a file says about its own audio

`copy.setProperties(source.properties())` doesn't copy fields such as `appleGaplessInfo`. They
describe the audio they came from, and with other audio, players can cut the sound. The names
are in `leftOut`. To write such a field anyway, name it in `setProperty()`.

More: [Fields of the audio](../api/index.md#fields-of-the-audio)

### `wasmUrl` needs an exact version

Use the version you installed, never `@latest`. Otherwise, your site can stop working when a
new version comes out, because its Wasm file no longer matches your JavaScript.

More: [Loading from a CDN](./performance-streaming.md)

### Files stay in memory until you dispose of them

Open them with `using`, or call `dispose()`. In a large batch, memory can run out otherwise.
If it does run out in a browser or a Worker, do not save the other files that are open. Open
them anew, because their data can be damaged.

More: [Memory management](../concepts/memory-management.md)

## In your files

### Not every format can store every value

A MOD file has no artist, and an MP4 file can't store a BPM of 70000. Look at `notStored`
after a write, or pass `{ strict: true }` to get an error.

```typescript
const { notStored } = file.setProperties({ bpm: ["70000"] });
```

More: [`setProperties()`](../api/index.md#setproperties)

### One file can have several kinds of tag

An MP3 can have ID3v2, APEv2 and ID3v1 at the same time, and they can disagree. You see one
value, and an edit updates every tag that has the field.

More: [Files with multiple tags](../concepts/files-with-multiple-tags.md)

### A Sound Check value starts with a space

That space is part of the value. If you trim it, macOS doesn't read the value.

More: [Apple Sound Check](../api/index.md#apple-sound-check-and-gapless-playback)

## Handled for you

TagLib-Wasm is built on [TagLib](https://taglib.org/), which does the hard work of reading and
writing all these formats. On top of that, TagLib-Wasm makes sure that an edit changes only what
you asked for, also in unusual files. The few exceptions are under "Known limitations" in the
[release notes](https://github.com/CharlesWiltgen/TagLib-Wasm/releases).

More: [Differences from TagLib](../concepts/differences-from-taglib.md)
