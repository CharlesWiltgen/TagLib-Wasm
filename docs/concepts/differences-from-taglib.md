# Differences from TagLib

TagLib-Wasm is built on [TagLib](https://taglib.org/), which reads and writes every format it
supports. TagLib-Wasm has one extra goal: an edit changes only what you asked for, whatever else
is in the file. This page lists where that makes it behave differently from TagLib on its own.

Each entry says what TagLib does, what TagLib-Wasm does instead, and which test
guards it.

You don't have to do anything about these. For what your own code has to watch out for,
see [Gotchas](../guide/gotchas.md).

## Every format

### A save rewrites tags nobody changed

**TagLib.** Every save renders the tags again, also when nothing was edited. An MP3
save does more:

- It makes an ID3v1 tag when there is none, and fills gaps between ID3v1 and ID3v2 in
  both directions. A value it cannot read as a number or a known genre (a `TRCK` of
  `A1`, a `TDRC` of `unknown`, a genre of `200`) looks missing, and is overwritten or
  deleted.
- It converts the tag to ID3v2.4, and deletes the older fields `RVAD`, `EQUA`, `TRDA`
  and `TSIZ`, which ID3v2.4 no longer defines.

**TagLib-Wasm.** A save writes what you asked for:

| Call                        | Result                                           |
| --------------------------- | ------------------------------------------------ |
| `save()` without an edit    | The file keeps its bytes, in every format        |
| `save()` with an edit       | ID3v2 is written as 2.4, the recommended version |
| `save({ id3v2Version: 4 })` | Upgrades to ID3v2.4, also without an edit        |
| `save({ id3v2Version: 3 })` | Writes ID3v2.3, for an older device              |
| `save({ id3v1: "write" })`  | Writes an ID3v1 tag, and makes one if needed     |

- An edit updates the ID3v1 tag of a file that has one. Nothing is copied between tags.
- An upgrade converts the fields that have a new form, such as the dates, and keeps
  the others as they are. An ID3v2.2 field without a newer name, such as `CRM`,
  cannot be written: the save throws `SAVE_REFUSED` and writes nothing.
- `id3v1: "write"` alone leaves the ID3v2 tag as it is. So does `"remove"`, unless
  ID3v1 alone holds a value: that moves to ID3v2, which is then written as 2.4.

**Tests.** `tests/live-edit-model.test.ts` ("a save writes only what was asked for").

### File type: content that looks like another format

**TagLib.** Each format's content check looks for a few marker bytes, and some
of them match by accident:

- The Ogg checks (Vorbis, Opus, Speex, Ogg FLAC) search the first kilobyte, an
  ID3v2 tag included. An MP3 carrying an Ogg file in its tag opened as that Ogg
  file, and a save edited it inside the tag. An Ogg file behind a long ID3v2 tag
  opened as MP3.
- A MOD or S3M module starts with its title. One titled `MAC ATTACK` opened as
  Monkey's Audio: a save appended an APE tag, and the title never changed.
  `RIFF....WAVE`, `wvpk` and `MP+` did the same.
- The FLAC and Monkey's Audio checks search the first kilobyte too. A Matroska
  file with FLAC audio that was cut off opened as FLAC, and a save wrote into its
  track header.
- The file name decides when no check matches, and a MOD can be read from any
  bytes. An MP3 named `.mod` with `M.K.` at byte 1080 opened as MOD, and a new
  title went over its first audio frame.
- An XM can start with zeros, as does a MOD without a title. One with a line break in the
  name of a sample opened as XM, and an edit changed the volume of a sample.

**TagLib-Wasm.** A file whose start proves a format opens as that format or not at
all, whatever its name or what stands further in. A marker made of text is proof
only with the numbers that format puts behind it, and an MP3 needs two frames in a
row. Without them, a file that is a module by its own signature or its file name
opens as the module. A file that starts with an ID3v2 tag is never a module.

The Ogg checks look at what follows the ID3v2 tags. An Ogg file whose own ID3v2 tag carries another Ogg file opens as an ID3v2 file,
because TagLib would edit the carried one.

**Tests.** `tests/selector-taglib-detection.test.ts` ("an Ogg file inside an
ID3v2 tag does not choose the class", "a tracker title that spells another
format's magic", "a file whose start proves a format opens as that format or not at
all").

### A tag that states a wrong size or position: a save deletes audio

**TagLib.** A file states how long its tag is, or where it is. A save replaces as many bytes
as that, or writes at that place. In a damaged file the number can be wrong and reach into the
audio. Players often play such a file in full, as they find the audio another way. The save then
deletes the audio that the number takes in, or puts the tag inside the audio, and reports
success.

**TagLib-Wasm.** Checks the number before a save writes anything. Where the tag would reach into
other parts of the file, the save throws `SAVE_REFUSED` and leaves the file as it is:

- ID3v2 in front of the audio (MP3, FLAC, TTA): behind the tag's own frames and padding, but
  inside its stated size, MPEG or AAC frames, the start of another audio file or the first
  part of another ID3v2 tag are found.
- FLAC: a FLAC frame with a correct checksum is inside the last metadata block, and the first
  one is not behind it. Or something else than a frame is behind it. Or a comment block holds
  something else than text, or a picture block or RIFF chunk holds text or other blocks. A
  save would delete what is hidden that way. Padding that is not all zeros is kept.
- WMA: the header does not end where the audio begins.
- MP4: the `moov` takes in audio.
- Matroska: tags, chapters, attachments or an index hold another main part of the file.
- Speex: there are other bytes between the first two pages, so TagLib does not find the comment.
  It then stored nothing.

TagLib 2.3.3 does not open some of these files at all: an MP4 in which a part is longer than the
one that holds it or has a few bytes behind its last part, a DSF whose tag stands inside the audio, a DSF whose audio states more than the file
has, and a WMA whose header states 0 bytes or that has two content descriptions.
`open()` throws `INVALID_FORMAT`.

A file whose tag does not show that it is wrong is saved, for example one with unknown bytes
between the tag and the first MPEG frame.

**Tests.** `tests/tag-bounds.test.ts`.

### Property writes: saving what was read overwrites another tag

**TagLib.** A file can store a field more than once: a FLAC has its own tags and
often ID3v2 tags that another program added, and an MP3 can have ID3v2, APEv2 and
ID3v1. A read shows one value. TagLib's `setProperties()` writes the map it is
given to every tag it manages, so a program that reads all fields and saves them
again replaces the values it never saw.

**TagLib-Wasm.** A value written exactly as it was read is no edit and changes
nothing in any tag; see [Files with multiple tags](./files-with-multiple-tags.md#the-rules).
This holds for every getter with a setter: properties, the `tag()` fields, `readTags()`
with `applyTags()`, pictures, ratings, lyrics, chapters, timed lyrics, event times and
raw frames.

An empty list, `null` or an empty text is a removal. It also takes what cannot be
read: `setRatings([])` deletes a rating such as `3/5`, and `removePictures()` an
encrypted picture. Chapters are the exception: one that cannot be read stays. A removal that finds nothing is no edit, so `stripId3Tags()` on a
file without ID3 tags leaves every byte as it is.

**Tests.** `tests/live-edit-model.test.ts` ("writing back what was read saves the
same bytes as no edit", "values written back as they were read change no tag") and
`tests/no-op-removals.test.ts`.

### Property writes: an edit to one field rewrites every tag

**TagLib.** `File::setProperties()` replaces the whole property map, and each
format writes that map into each of its tags: MP3 and TrueAudio into ID3v2 and
ID3v1, APE, Musepack and WavPack into APEv2 and ID3v1, WAV into RIFF INFO and
ID3v2. Changing one field means reading the merged map, editing it and writing
it back, and that round trip is lossy:

- ID3v2 deletes every frame that does not match the map exactly. Comments or
  lyrics in two languages (`COMM[eng]` and `COMM[deu]`) came back as one
  `COMM[XXX]` plus a `TXXX:COMMENT`, `TXXX:Mood` and `TXXX:MOOD` merged into
  `TMOO`, and a credits (`TIPL`/`TMCL`) frame holding a role TagLib does not
  know was replaced.
- Every tag took the other tags' values: a composer edit copied ID3v2's
  artist over ID3v1's.
- ID3v1 fields were rebuilt from values read as numbers: a year of `19??`
  became `19`, genre byte `250` became "no genre", and a date such as
  `2025-05-01` or a track such as `3/12` cleared the year or track.
- APEv2 items lost their read-only flag, and `TRACK` and `TRACKNUMBER` items
  merged into one.
- Matroska tags lost their language (reset to `und`) and default flag.

**TagLib-Wasm.** A property write changes only the fields it names. It reaches
the tags TagLib's own `setProperties()` writes, and each tag takes it through
its own TagLib API: ID3v2 frame by frame, ID3v1 field by field, APEv2 item by
item, Matroska tag by tag. Frames and items for other fields keep their bytes.
ID3v1's year and track take the number at the start of the value (`2025`,
`3`).

An edit also reaches tags TagLib's `setProperties()` never writes: an MP3's APEv2 tag, a
FLAC file's ID3v2 tag or ID3v1 footer, a DSDIFF file's DIIN chunk. A stale copy is
read back by other software, and even by TagLib: after a track write of `A1`
(which TagLib reads as 0), an APEv2 `TRACK` of `5` was reported as the track. See
[Files with multiple tags](./files-with-multiple-tags.md).

**Tests.** `tests/live-edit-model.test.ts` ("a property write leaves
multilingual COMM frames intact"), `tests/live-property-delta.test.ts`,
`tests/ape-physical-delta.test.ts`, `tests/live-ownership-round9.test.ts` and
the native fan-out drift test `tests/capi_property_fanout.test.cpp`.

### Property reads: a value held only in a secondary tag is invisible

**TagLib.** A file with several tags (an MP3's ID3v2, APEv2 and ID3v1; a FLAC
file's Xiph comment, ID3v2 and ID3v1; a WAV file's ID3v2 and RIFF INFO)
reports the property map of only the first tag that has a title, artist,
album, comment, genre, year or track. A value held only in another tag, such
as a RIFF INFO copyright beside an ID3v2 title, or an APEv2 album once the MP3
has an ID3v2 tag, is not in the map, although TagLib's own `tag()` accessors
fall back to it field by field.

**TagLib-Wasm.** `properties()` reports each field from the first tag that has it
([Files with multiple tags](./files-with-multiple-tags.md#the-rules)), so every field is
visible and `clearTags()` can name it. Names that programs use for the same field, such
as `ALBUM ARTIST` and `ALBUMARTIST`, count as one key here.

TagLib gives no text for some values that have a text form. An iTunes podcast flag
(`PCST`) reads as an empty list, which in a write means remove, so a map written
back as it was read would have deleted the flag. A genre number outside the ID3v1
genre list (such as `200`) reads as an empty genre, also in an MP4 file, and an ID3v1 year such as
`????` as no year. One such as `199?` reads as the year 199. TagLib-Wasm reads the flag as `"1"`, as TagLib does in MP4, and
the others as they are stored; the numeric `tag().year` is then 0. A field
without any text is left out, so a map copied to another file clears nothing there.

**Tests.** `tests/secondary-tag-reads.test.ts`, `tests/live-edit-model.test.ts`
("properties() gives every value as text, and nothing else"),
`tests/property-raw-values.test.ts` ("properties() shows ID3v1's genre beside a
numeric TCON"), `tests/live-round10-fixes.test.ts` and the native check in
`tests/capi_property_fanout.test.cpp`.

### Pictures and ratings in a second tag are invisible, and edits leave them

**TagLib.** A file's pictures can stand in more than one tag: a FLAC file's in
its picture blocks, its Vorbis comment and an ID3v2 tag, an MP3's in ID3v2 and
APEv2. TagLib reads one of them. A FLAC file whose cover is only in its ID3v2
tag or its Vorbis comment shows no cover, and `removePictures()` and
`clearTags()` leave it in the file. A FLAC file's POPM rating in an ID3v2 tag
is not read either, and in WAV, AIFF, TrueAudio, DSF and DSDIFF, whose tag is
ID3v2, `setRating()` stored nothing at all. In an Ogg FLAC, the picture blocks that
`flac --ogg --picture` writes are not read, and `removePictures()` leaves them.

**TagLib-Wasm.** Pictures and ratings follow the rules text follows: those of every tag
are read, and an edit or a removal reaches each tag that holds them. See
[Files with multiple tags](./files-with-multiple-tags.md#pictures-and-ratings). Every format
whose tag is ID3v2 stores ratings as POPM. A picture block of an Ogg FLAC keeps its bytes
until its picture is edited; the picture then goes to the Vorbis comment, where most programs
look.

**Tests.** `tests/secondary-tag-reads.test.ts` ("pictures and ratings that only
a FLAC's ID3v2 tag holds", "a rating in a format whose tag is ID3v2") and
`tests/picture-fidelity.test.ts` (an MP3's APEv2 cover), and
`tests/picture-formats.test.ts` ("picture blocks of an Ogg FLAC").

### Track and disc totals: a number edit drops the total

**TagLib.** Each key is written as named. ID3v2 and MP4 keep the total inside
the number field (`TRCK` `"3/12"`, the `trkn` pair), so:

- a bare `TRACKNUMBER` write of `"5"` over `"3/12"` deleted the 12, and
  `tag().setTrack(5)` did the same;
- a `TRACKTOTAL` write to an MP3 became a `TXXX:TRACKTOTAL` frame that players
  ignore, leaving the old total in `TRCK`;
- on Vorbis comments and APEv2, a new `TRACKTOTAL` left a slash-form
  `TRACKNUMBER` of `"3/12"` contradicting it.

**TagLib-Wasm.** A number and its total are one pair, and every tag holding
the pair is kept consistent (`src/capi/taglib_pair_totals.h`):

- A bare number keeps the total. `"n/t"` states both, as one value.
- **A new total is stored once in each tag:** in the tag's own total field if it can have one,
  and else in the number. Over `"3/12"` in a FLAC file, a total of 14 gives `TRACKNUMBER` `3`
  and `TRACKTOTAL` `14`; in an MP3 file, it gives `"3/14"`. One edit or two store the same.
- Removing the total (or writing `0`) removes both forms, and a `"0/12"` left with no
  total is removed.
- When one edit states a pair and a different total, as `applyTags()` of a
  `readTags()` result with one of them changed does, the one that differs
  from the file wins (the total if both do), so no contradictory pair and
  total is stored. If both do, the number is in `notStored`: its own total was lost.
- ID3v2 and MP4 fold the total into the number field (`"0/12"` when there is
  no number) and drop any separate total spelling. Vorbis comments, Matroska, ASF and
  the APEv2 tag of a WavPack or Monkey's Audio file have a total field. RIFF INFO has none, and
  an APEv2 tag in an MP3 keeps the form that it has.
- A total stored under another spelling (`TOTALTRACKS`, a `TXXX:TOTALDISCS`)
  is the same field: it is folded or replaced with the rest, never left
  behind to win the next read.
- A tag can state two totals, one in the number and one of its own
  (`"3/12"` beside `TOTALTRACKS` `14`). A read shows the one of its own, and
  an edit keeps that one: `tag().setTrack(4)` gives track 4 of 14, and the
  12 is gone. Setting the total to 12 is an edit too. Writing back a value as
  it was read, `"3/12"` included, changes nothing, so both totals stay.
- Which total is shown, and what an edit reaches, where several tags hold a pair is in
  [Files with multiple tags](./files-with-multiple-tags.md#track-and-disc-numbers).
- A total of 0 is not set, as TagLib reads a track or year of 0: no
  specification gives it a meaning. `"3/0"` reads as track 3 with no total, a
  separate `TOTALTRACKS` of `0` is left out of `properties()`. An edit of the number
  drops the `/0`; writing a total of 0 removes the total.
- ID3v1, which stores only a number, is left alone by a total-only write.

The same rule holds for `setProperty`, `setProperties`, `tag().setTrack` and
the typed `applyTags`/`mergeTagUpdates` fields.

**Tests.** `tests/property-raw-values.test.ts` ("track and disc totals land in
the standard on-disk field", "a new total over a stored 'n/t' is stored once"),
`tests/live-handle-preservation.test.ts` (RIFF INFO), `tests/live-authority-removal.test.ts`
("pair/total ownership at the storage owner"),
`tests/ape-physical-delta.test.ts` and `tests/mp4-items.test.ts`.

### Tag fields: writing back a read value merges or narrows it

**TagLib.** `Tag::title()` and the other getters join a field's values into
one string (`"T1 / T2"`), and `year()`/`track()` narrow the stored text to a
number. Writing the read back through the matching setter stores that result:

- `setTitle(title())` on a field with two values stored one joined value, and
  on ID3v2 replaced a `TXXX:TITLE` twin and every comment language with one
  frame;
- `setYear(year())` narrowed a `DATE` of `"1986-03-25"` to `"1986"`;
- `setTrack(track())` cleared a `TRACKNUMBER` of `"A1"`, which reads as 0.

**TagLib-Wasm.** Writing back what `tag()` reads changes nothing that is
stored. It is no edit, and a value that only ID3v1 holds stays there. A year reads as the date's leading
four digits, so a compact `"19751031"` is 1975. Fewer count only on their own:
`"199?"` has no year.

**Tests.** `tests/property-raw-values.test.ts` ("comment and basic-field
write-backs leave the file intact"), `tests/live-edit-model.test.ts`
("echoing tag() text ...") and `tests/audio-file-parity-gaps.test.ts`.

### Comments: the comment you read is not always the one you write

**TagLib.** The typed comment accessors (`tag().comment`) do not agree with
the comment frame they write:

- On ID3v2, `comment` falls back to the first comment frame with a
  description when there is no plain one, which is usually iTunes' Sound Check
  data (`iTunNORM`). Reading the comment and writing it back copied that data
  into a new plain comment.
- `setComment("")` removes every comment frame, iTunes' `iTunNORM` and
  `iTunSMPB` included.
- On a Vorbis comment, `comment` reads `DESCRIPTION` when it exists and then
  writes there, so `setComment()` overwrote `DESCRIPTION` with the comment.
- Replacing a comment or lyrics frame through the property map creates the new
  frame in the unknown language `XXX`, so `COMM[eng]` became `COMM[XXX]`, and
  names it after its key: an undescribed `USLT` came back described `LYRICS`,
  and Apple's `iTunNORM` comment as `ITUNNORM`.

**TagLib-Wasm.** `tag().comment` is the plain comment: on ID3v2 the comment
frame without a description, on Vorbis the `COMMENT` field. `setComment()`
writes and clears only that, leaving described comment frames and
`DESCRIPTION` alone, and the same holds for every other `tag()` setter: each
is a property edit of one field. A replaced comment or lyrics frame keeps the
language and description of the frame it replaces.

**Tests.** `tests/property-raw-values.test.ts` ("tag().setComment(\"\")
clears only the bare frame", "echoing tag().comment back writes no Sound Check
text", "a FLAC save keeps DESCRIPTION beside COMMENT"),
`tests/live-edit-model.test.ts` ("editing a lyrics or described comment frame
keeps its language and description") and
`tests/xiph-comment-determinism.test.ts`.

### Text: an embedded NUL truncates or splits a value

**TagLib.** A string containing a NUL character (`"a\0b"`) is accepted, then
damaged by the save. Vorbis comments, MP4, WMA, Matroska and ID3v2 comments
read back `a`; ID3v2 text frames and APEv2 read back two values. Inside a
picture description, synchronized lyrics or a rating's email, the NUL shifts
what is stored behind it: a WMA cover came back with no image data, lyrics with
wrong timestamps, and a rating with a wrong play counter.

**TagLib-Wasm.** Every method that writes text throws `INVALID_ARGUMENT` for a
string with an embedded NUL, before anything changes. To write several values,
pass a list: `setProperties({ genre: ["Pop", "Rock"] })`.

**Tests.** `tests/thin6-text-boundary.test.ts` ("strings with an embedded NUL")
and `tests/live-edit-model.test.ts` ("native property patch decoding agrees on
both backends").

### Any format: a field that the format cannot store is dropped

**TagLib.** `setProperties()` returns the fields it could not store, per tag. A caller
who does not look, or a file with several tags, gives no sign that a value is missing:
an artist on a MOD file, a key that APEv2 or a Vorbis comment does not allow, the second
of two titles on a MOD file.

It returns nothing for a value that it stores as another one: `Größe` on an MP4 file
gets a garbled name, and Japanese letters in a MOD
title or in the web addresses of ID3v2 become others. MOD, S3M, IT and XM files have fields
of a fixed length: a title over 20 to 27 characters and a long line of a comment are cut, and
only XM stores `TRACKERNAME`.

**TagLib-Wasm.** `setProperties()` returns, in `notStored`, the keys that no tag of the file holds in
full. When none can hold any of the new value, the old one stays; otherwise as much is
written as fits, such as the first of two titles. With `{ strict: true }` it throws `PROPERTY_NOT_STORED` before it writes anything.

**Tests.** `tests/not-stored.test.ts`.

### More than 1,024 values in one field: a save stores what nobody can read

**TagLib.** Reads an ID3v2 text frame or an APEv2 item with too many values as empty. The limit
is 1,024, or one value for each 32 bytes of the text where that is more, and at most 50,000. A
save writes any number of them and reports success.

**TagLib-Wasm.** Reports such a field as not stored. Where a save would put too many credits into
one ID3v2 frame, it throws `SAVE_REFUSED` (`too-many-values`) and changes nothing. A field that has
too many already keeps its bytes until you edit that field.

**Tests.** `tests/thin2-property-parity.test.ts` ("an ID3v2 or APE field takes as many values as
TagLib reads") and `tests/live-edit-model.test.ts` ("a field with more values than TagLib reads").

### Ratings: the same number means something else in each format

**TagLib.** The property `RATING` is the number that the file stores, on the scale of its format.
Four stars are `80` in an M4A file and `75` in a WMA file, and `0.8` on a WMA file is saved
as 0, no rating. A WMA rating stored as `POPULARIMETER` has a third scale, and TagLib shows
neither its email address nor its play counter.

**TagLib-Wasm.** In M4A and WMA, shows and takes a rating from 0 to 1, as `getRating()` does, and
stores it on the scale of the format: four stars are `0.8`. There a number above 1 is a
percentage, and text that is no number from 0 to 100 is returned in `notStored`. In all other
formats the property is a text without a scale, shown and stored as it is; `setRating()` takes 0 to 1
in each. A WMA's `POPULARIMETER` is shown too. It keeps its email address and counter when the rating
changes, and goes when the rating is removed.

**Tests.** `tests/rating-api.test.ts` ("a rating of an M4A or WMA file").

### Copying properties brings what a file says about its own audio

**TagLib.** `File::properties()` lists data about the audio beside the metadata: Apple's
gapless information (`iTunSMPB`: the silence to skip, and the length of the audio), the
speaker layout of a FLAC, the bit rate mode of a WMA, the undo data of mp3gain. So
`b.setProperties(a.properties())` writes what is true for `a` to `b`. If `b` was encoded
anew, players can cut it: Apple's decoder plays 2 of 10 seconds of an MP3 that has the
`iTunSMPB` of a shorter one.

**TagLib-Wasm.** `setProperties()` and the tag functions such as `applyTags()` leave these
fields as the file has them, and return the name of each for which they were given another
value in `leftOut`. `setProperty()` names one field, so it writes it. The list is
`INTRINSIC_PROPERTIES`. Sound Check and ReplayGain are metadata, and are copied.

**Tests.** `tests/copy-audio-facts.test.ts` and `tests/copy-tags.test.ts`.

### Clearing tags: gaps between songs

**TagLib.** Apple stores how much silence to skip at the start and end of a song among
its tags (`iTunSMPB`), and the FLAC tools store an unusual speaker layout there
(`WAVEFORMATEXTENSIBLE_CHANNEL_MASK`). To TagLib these are fields like any other. When
tags are cleared they go too: albums that run together then get short gaps, and sound
can come from the wrong speakers. When tags are copied, the target gets the data of other
audio: a WMA with a variable bit rate says that it has a constant one, and mp3gain would
undo a change that this file never had.

**TagLib-Wasm.** Such data is a property of the audio, not metadata. `clearTags()`
keeps it, and a FLAC's cue sheet. A write of the result of `readTags()` to another file
leaves it out. [`applyTags()`](../api/index.md#applytags) has the list.

**Tests.** `tests/clear-tags-intrinsic.test.ts` and `tests/copy-tags.test.ts`.

### Removing a tag drops the values only it holds

**TagLib.** `strip()` removes a tag with everything in it. A read shows the fields of
every tag, so a composer that only a FLAC's ID3v2 tag has, or an artist that only an
MP3's ID3v1 tag has, was shown, and gone after the removal.

**TagLib-Wasm.** `stripId3Tags()` on a FLAC and `save({ id3v1: "remove" })` on an MP3
first move what only the removed tag holds to the format's own tag. A FLAC comment cannot
hold a field named `Größe`: then `stripId3Tags()` throws `PROPERTY_NOT_STORED` with the
name of the field, and removes nothing. See
[Files with multiple tags](./files-with-multiple-tags.md#remove-a-tag).

**Tests.** `tests/live-edit-model.test.ts` ("removing a tag loses no value that was
shown") and `tests/strip-id3-flac.test.ts`.

## MP3 and other files with ID3 tags

### MP3: an ID3v2.3 save cuts dates and genres and drops mood

**TagLib.** ID3v2.3 stores a year in four digits and has no frame for some
ID3v2.4 text. `save({ id3v2Version: 3 })` lost what did not fit:

| Value                                                            | After the save     |
| ---------------------------------------------------------------- | ------------------ |
| date `1986-03`                                                   | `1986`             |
| date `unknown`                                                   | `unkn`             |
| date `n/a`                                                       | gone               |
| original date `1986-03-25`                                       | `1986`             |
| several genres without an ID3v1 number                           | only the first one |
| mood, release date, tagging date, disc subtitle, produced notice | gone               |

**TagLib-Wasm.** A value that would not read back the same is also written to a
custom text frame (`TXXX`), and the two read back as one value. The standard
frame is still written when it holds something true, such as the year of
`1986-03`, so other software shows it. Values that fit are written as before,
without a custom frame. A later ID3v2.4 save moves the value into its own frame.

The ID3v2.3 specification offers `TXXX` for text without a frame, but names no
fallback for these values, so this is a convention. The names are the ones other
software uses: `mood` and `RELEASEDATE` are MusicBrainz Picard's, and the rest
follow the common rule of naming the frame after its field (`DATE`, `GENRE`,
`ORIGINALDATE`, `TAGGINGDATE`, `PRODUCEDNOTICE`, `DISCSUBTITLE`). Software that
does not know them may ignore the frame or show it as an extra field. A `TXXX`
frame of one of these names is read this way only when the standard frame is
missing or holds the shortened value; otherwise it is left alone.

TagLib also writes the dates, credits and genres that it converts behind all other
frames. A custom field for the same property then came first, and apps show the first
value: `1999` with a custom `DATE` of `2003-05` read as 2003 after the save. Each converted
frame now stands in the place of the one it is made from. It
keeps its own value too when a custom field stands in front: most programs read only that frame.

Frames that are not text and do not exist in ID3v2.3 (`RVA2`, `EQU2`, `ASPI`,
`SEEK`, `SIGN`) are still dropped.

**Tests.** `tests/id3-save-options.test.ts` ("an ID3v2.3 save keeps text its own
frames cannot hold" and "an ID3v2.3 save keeps the order of the values of").

### MP3: an ID3v2.3 save mixes older fields into the date

**TagLib.** ID3v2.3 splits a date over three frames, a year (`TYER`), a day
(`TDAT`) and a time (`TIME`), and readers join them. An ID3v2.4 tag has the whole
date in `TDRC`, but can still hold the three from an older version.
`save({ id3v2Version: 3 })` makes new ones from `TDRC` and writes the old ones
beside them, which changes the date:

| The ID3v2.4 tag holds          | Date after the save |
| ------------------------------ | ------------------- |
| `TDRC` 1999, `TDAT` 0302       | `1999-02-03`        |
| `TDRC` 2003-05-06, `TDAT` 0102 | `2003`              |
| `TDRC` 2003-05-06, `TYER` 2003 | `2003` twice        |

An old `TORY` beside the original date (`TDOR`), and an old `IPLS` beside the
credits (`TIPL`, `TMCL`), were doubled in the same way.

**TagLib-Wasm.** The date, original date and credits of an ID3v2.3 file are made
from the ID3v2.4 frames and from nothing else, so they read as before. A `TYER` is
shown as one more date and converted with the others. A `TDAT`, `TIME`, `TORY` or
`IPLS` that ID3v2.4 does not show moves to a private frame (`PRIV`).
Its owner is `taglib-wasm:` and the old name, such as `taglib-wasm:TDAT`, and
`getId3v2Frames("PRIV")` returns it. This includes one written with
`setId3v2Frames()`: set the `date` or `originalDate` property instead. An edit of
the date deletes an old `TDAT` and `TIME`, which are parts of it. A year that
`save({ id3v1: "remove" })` moves from ID3v1 to ID3v2 is no edit: a `TDAT` and `TIME`
without a year move to a `PRIV` then.

**Tests.** `tests/live-edit-model.test.ts` ("a save as ID3v2.3 reads as before,
whatever older fields the tag holds").

### ID3v2: a save in another version loses odd credits, days and text

**TagLib.** A save that changes the ID3v2 version, and some that do not, lost
values that TagLib does not take in:

| The tag holds                                                         | What was lost                             |
| --------------------------------------------------------------------- | ----------------------------------------- |
| credits `producer`, `P`, `extra` (no name for `extra`)                | `extra`, in an ID3v2.3 save               |
| credits `Bass`, no name, `Guitar`, `G`                                | `G`, in an ID3v2.3 save                   |
| ID3v2.3 year (`TYER`) `2003-05-06` and day (`TDAT`) `0302`            | `0302`                                    |
| text that cannot be decoded, such as UTF-16 without a byte order mark | the text, where the frame is written anew |

TagLib skips an empty name when it reads a list of credits, so the names behind
it go to the wrong roles.

**TagLib-Wasm.** A role without a name is read as one, and is written with an empty
name. In an ID3v2.3 file it can come back in the list of musicians (`TMCL`), as
every role does that `TIPL` has no property for. A day or time leaves the tag only
when the date states it. A text frame that cannot be decoded shows no value and keeps
its bytes; an edit of its field, and `clearTags()`, remove it. In an ID3v2.3 save, one whose frame changes its name or does
not exist there (`TDRC`, `TIPL`, `TCON`, `TMOO` and the like) goes to a private
frame, named as in the entry above.

The same goes for a comment (`COMM`), lyrics (`USLT`) or a named field (`TXXX`) whose text
cannot be decoded. Where only its description cannot be, or that of a picture (`APIC`), the
description is read by its likely byte order, and the text or picture is shown. A comment, lyrics
or web address is then shown under its description, as `COMMENT:My note`, `LYRICS:My note`
or `URL:My shop`, like one whose description needs no guess.

TagLib also shortens some frames that it can read, when it writes the tag anew, as for a save in
another ID3v2 version. It drops the text behind a NUL in a comment or a web address, a web address
(`WXXX`) in UTF-16 or without a description, names or text without a byte order mark in an attached
file (`GEOB`), synchronized lyrics (`SYLT`) or an ownership frame (`OWNE`), and part of a play count
(`POPM`) of more than 4 bytes. TagLib-Wasm keeps such a frame whole until you edit one of its
values, also inside a chapter. `getId3v2Frames()` gives all of it, and `setId3v2Frames()` stores
all of it, so a frame can be copied to another file.

A save that writes the frame anew still drops one of several values in a text frame, when it
alone cannot be decoded. The frame shows the others.

**Tests.** `tests/id3-save-options.test.ts` ("a save in another ID3v2 version keeps
odd values"), `tests/id3v2-frames.test.ts` ("a raw frame keeps all of its content").

### ID3v2: a second tag at the start of the file is deleted

This applies to MP3, TrueAudio and FLAC files.

**TagLib.** Some files start with two or more ID3v2 tags, usually because a
program added a tag without removing the old one. TagLib reads only the first
and treats the others as empty space: their fields are never shown, and every
save overwrites them, even one that changes nothing. The second tag can be the
fuller one. In TagLib's own sample file it holds the cover art, track number,
genre and MusicBrainz IDs.

**TagLib-Wasm.** All the tags are read, as one. A save without an edit writes nothing,
and an edit of these tags writes one tag that has every field a read shows. Bytes that
cannot be read stay in the file. The rules, and the odd cases, are in
[Files with multiple tags](./files-with-multiple-tags.md#several-id3v2-tags).

**Tests.** `tests/id3v2-several-tags.test.ts`.

### ID3v2: frames TagLib passes over are deleted

This applies to every format that can hold an ID3v2 tag: MP3, WAV, AIFF,
TrueAudio, FLAC, DSF and DSDIFF.

**TagLib.** A save writes the frames TagLib read, so a frame it did not read is
deleted, and one it read in part is cut, even when nothing was edited:

- An ID3v2.3 tag with an extended header lost every frame. TagLib starts reading
  four bytes too early and takes what it finds for the end of the tag.
- A short last frame was not read in an ID3v2.2 tag without padding (four bytes
  of data or fewer), nor in an ID3v2.4 tag with a footer (ten or fewer).
- A last frame whose size is written the ID3v2.3 way in an ID3v2.4 tag, as old
  iTunes versions did, was cut. A 20,000-byte picture became 10,016 bytes.
- A compressed frame was emptied when it unpacks to more than 64 times the bytes
  left in the tag, as flat pictures and repeated text do. In an ID3v2.3 tag it
  was cut when it unpacks to 128 bytes or more.
- A frame that asks to be dropped when a program that does not know it changes
  the tag was shown, and then dropped by every save.
- A frame that states the length of its content in fewer bytes than that takes
  stopped the reading: it and every frame behind it were not read.
- A frame whose ID is not valid, such as one in lower case, stopped the reading in the
  same way. FFmpeg and ExifTool show the frames behind it.

**TagLib-Wasm.** All of these frames are read and kept, but for one whose ID is not valid.
That one is not shown. An edit keeps its bytes in an undamaged tag that keeps its version,
until the last other frame goes, and leaves it out of a tag that is written anew. The frames
behind it are read when its size leads to one of them, over some more of its kind (at most
31). Where its size leads nowhere, it counts as damage, and so does a last one that is empty
or ends in four or more zeros. Of the two ways to read
a frame's size, the one that leads to the next frames is used. The request to be
dropped is ignored. A frame too short for the length it states is kept as one of
unknown content, and the frames behind it are read. Header flags that no version
defines are passed over, as TagLib does (all but [the footer's](#id3v2-a-tag-that-flags-a-footer-it-lacks-takes-audio-along)). In a damaged tag, frames are read up to the damage, as TagLib
does, and a save writes only those.

In an undamaged tag that keeps its version (ID3v2.4, or ID3v2.3 with
`id3v2Version: 3`), an edit changes the frames of the edited field only. All others
keep their bytes: their text encoding, flags and compression, and whatever TagLib
would not read or would write differently. A tag that changes version is written
anew with the same contents, and its compressed frames uncompressed. So is a damaged
one, up to the damage.

The frames of a file may unpack to 64 MB together, in all of its ID3v2 tags, so that
a small file cannot fill the memory. A frame that is damaged or too large to unpack is treated like an
encrypted one, [below](#id3v2-a-save-turns-encrypted-or-grouped-frames-into-ordinary-text).

**Tests.** `tests/id3v2-unread-frames.test.ts`.

### ID3v2: a tag that flags a footer it lacks takes audio along

This applies to every file that starts with an ID3v2 tag.

**TagLib.** A flag in the header of an ID3v2.4 tag says that a 10-byte footer
follows. TagLib counts those bytes wherever the flag is set, also in ID3v2.2 and
2.3 tags, which have no footer, and does not look whether one is there. Where it is
not:

- a save replaced the first 10 bytes behind the tag: audio, or the header of the
  next tag, whose frames then stood without one in front of the audio;
- a FLAC, TrueAudio, APE or Musepack file opened as an MP3, without its own tags;
- the length and sample rate were read from the wrong place.

**TagLib-Wasm.** TagLib is given the header without the flag when a tag, audio or
another known start stands where the footer should be
(`src/capi/core/live_stream.h`). Such a file opens as what it is, a tag behind such
a one is read and folded like
[any other](#id3v2-a-second-tag-at-the-start-of-the-file-is-deleted), and the audio
keeps every byte. A footer that is there but damaged goes with the tag when a tag,
the mark of a file (`fLaC`, `TTA1`) or MPEG frames start right behind it: an MPEG
frame counts when the header of a second one stands at its end. All other bytes stay:
they can be audio of a kind TagLib does not know, such as AC-3 or DTS.

**Tests.** `tests/id3v2-several-tags.test.ts` ("whatever stands for the flagged
footer", "bytes of an unknown kind").

### ID3v2: a genre in parentheses is deleted

This applies to every format that can hold an ID3v2 tag: MP3, WAV, AIFF,
TrueAudio, FLAC, DSF and DSDIFF.

**TagLib.** ID3v2.3 writes an ID3v1 genre by number in parentheses, `(17)`.
TagLib takes any parentheses at the start of a genre for such a number and drops
them when they are not: `(Live)` read as no genre and `(Live) Rock` as ` Rock`.
So did `((Live)`, the form ID3v2.3 prescribes for text that starts with a
parenthesis. The next save, even of an unrelated edit, deleted the text.

**TagLib-Wasm.** Only a number, `RX` (Remix) or `CR` (Cover) in parentheses is a
reference; anything else is text and is kept. An ID3v2.3 save writes such text
in the prescribed form. Text that looks like a reference is read as one, as
other software does: a genre set to `(17)` reads `Rock` after an ID3v2.4 save, and
the write lists it in `notStored`. An ID3v2.3 save keeps it, but it is listed all the
same: the version of the save is not known when you write.

**Tests.** `tests/id3v2-genre.test.ts`.

### ID3v2: a chapter loses its picture and links

**TagLib.** An ID3v2 chapter (`CHAP`) or table of contents (`CTOC`) holds frames
of its own: a title, and often a picture, a link or a subtitle. TagLib stops at
the first one it has no class for, so that frame and all after it are deleted by
every save. Chapters are also easy to lose in an edit: writing a list of titles
and times means building new chapters, without anything else the old ones held.

**TagLib-Wasm.** All frames in a chapter are read and kept, with the same care
for genres and sizes as elsewhere. `setChapters()` changes the chapters whose
`id` is in the list in place and keeps their other frames. New chapters are
added to the file's table of contents, and removed ones taken out of it. A table
holds at most 255 entries, so further chapters are left out of it. A chapter that
is encrypted or grouped, or holds such a frame, is kept as it is, as below.

**Tests.** `tests/id3v2-chapter-frames.test.ts`.

### ID3v2: Sound Check and gapless data go to another place than in iTunes

**TagLib.** iTunes keeps its Sound Check volume and its gapless information in ID3v2
comments named `iTunNORM` and `iTunSMPB`. TagLib reads such a comment as the property
`COMMENT:ITUNNORM`, and writes the property `ITUNNORM` to another place, a `TXXX` frame. So
the value that iTunes wrote seemed to be missing, and a new one stood beside it.

**TagLib-Wasm.** Both are one property, `appleSoundCheck` and `appleGaplessInfo`. A read
finds either place. A new value makes the comment as iTunes does, in English and in Latin-1
(iTunes is reported not to read them in Unicode), and removes the `TXXX` frame. `tag().comment` is
never one of them. To write the value that the file already shows is no edit, so it leaves
a `TXXX` frame of 2.x where it is. `removeProperty()` before the write moves it.

**Tests.** `tests/apple-comments.test.ts` and `tests/format-mappings-drift.test.ts`.

### ID3v2: a save turns encrypted or grouped frames into ordinary text

**TagLib.** TagLib cannot decrypt a frame, and it keeps a compressed frame it
cannot decompress as raw bytes. When it saves, it writes every frame with its
flags cleared, so the encrypted or compressed bytes, or a frame's grouping
byte, come back as the frame's text, and their meaning changes. It also reads a
grouped frame's grouping byte as part of its content: a grouped title reads as
garbage text, and an ID3v1 write copies that text into the ID3v1 title. Such a frame
that also states its content's length holds the rest of the tag as TagLib reads it.

**TagLib-Wasm.** Each frame of a tag is read from its own bytes. A grouped frame
is read as one of unknown content, as TagLib reads an encrypted one: no field shows
it, and ID3v1 gets nothing from it. `getId3v2Frames()` lists it. In an ID3v2.4 tag,
such a frame keeps its bytes, flags included, while other fields are edited.
`removeId3v2Frames()` removes it. Writing the field
replaces a protected text frame such as the title, a picture, a rating or timed
lyrics. A protected comment, lyrics, custom text, identifier, web link or credits
frame cannot be matched to a field, so it can stay beside the new one. Remove it with
`removeId3v2Frames()`.

Where the frame itself would have to be written anew, `save()` throws
`SAVE_REFUSED` before anything is written, and the file stays open, as it
was. So it does where `save({ id3v1: "remove" })` would give ID3v2 a value only
ID3v1 shows, a title say, in place of such a frame of that field. That is so
when the tag changes version (ID3v2.2 or 2.3 to 2.4, or 2.4 to 2.3), when the tag is
damaged, and when the edited chapter or credits frame itself is protected.

The message names the frame, why it cannot be written, and what helps. In an MP3 or AAC
file with an undamaged tag, that is a save in the version that the file has, which keeps the
frame: `save({ id3v2Version: 3 })` for ID3v2.3, `save()` for ID3v2.4. Elsewhere it is
`removeId3v2Frames()`, which removes every frame with that ID, also those that can
be read.

**Tests.** `tests/live-round10-fixes.test.ts` and
`tests/live-round11-fixes.test.ts` ("encrypted ID3v2 frames"),
`tests/id3v2-unread-frames.test.ts` ("an unreadable frame that states its length
keeps it", "a grouped text frame is not read, nor copied into ID3v1").

### ID3v2: a tag over 256 MB is written with a wrong size

**TagLib.** The size of an ID3v2 tag has 28 bits. A save of a larger one, with a very large
picture say, wrote the size without its highest bits. A player then took part of the
picture for audio.

**TagLib-Wasm.** Such a save throws, and changes nothing.

**Tests.** `tests/capi_id3v2_size.test.cpp`.

### ID3v1: a save truncates a 30-byte comment and deletes footers TagLib reads as empty

This applies to every format that can carry an ID3v1 footer: MP3, APE,
Musepack, WavPack, TrueAudio and FLAC.

**TagLib.** Two things happen whenever a save renders the ID3v1 tag, even for
an edit to an unrelated field such as the title:

- TagLib always writes the ID3v1.1 layout: a 28-byte comment followed by a
  track byte. An ID3v1.0 tag's comment can use all 30 bytes, and its last two
  bytes were cut off. TagLib 2.3.3 also strips white space at its start, from any ID3v1.0 comment.
- TagLib writes the footer only when the tag reads as non-empty, and deletes
  it otherwise. A footer whose only value is one TagLib reads as missing, such
  as genre byte `250` or the year `????`, was deleted.

A character that is not in Latin-1 becomes a question mark in ID3v1 since TagLib 2.3.3. Up to
2.3.2 such a field was left empty. TagLib-Wasm leaves this as it is: the main tag has the whole text.

**TagLib-Wasm.** After TagLib saves, TagLib-Wasm checks the footer:

- An ID3v1.0 comment is written back in full when neither the comment nor the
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

## APE, Musepack, WavPack and other files with APEv2 tags

### APEv2: a save can delete audio, and drops items TagLib could not read

This applies to every format that keeps an APEv2 tag at the end of the file:
MP3, APE, Musepack and WavPack.

**TagLib.** A save writes the APEv2 tag again from the items TagLib could read,
over the size the tag's footer claims:

- A footer that claims too large a size, or a header that is not there, covers
  audio, and the save deletes it. A size 5,000 bytes too large cost the last
  5,000 bytes of audio. Such a tag also reads as empty.
- An item TagLib cannot represent is dropped: a value that is not UTF-8 (older
  software wrote Latin-1), all but the last item of one key, or an invalid key.

Both happened on a save that changed nothing.

**TagLib-Wasm.** The size in the footer is checked, not trusted. It is believed
when a matching APE header stands where the tag should start, or when the items
that start there agree with it.

- Otherwise the real start is looked for. Each item states its own length, so
  reading forward from the real start ends exactly at the footer. A start is
  used only when it is the only one that passes, the tag's own item count agrees
  and no other item ends right in front of it. The tag's fields can then be
  read, and a save that edits the tag writes a correct footer.
- All items up to the footer are read, also when the footer states fewer. One
  past that number never replaces one before it.
- A tag your edit does not change keeps its bytes, wrong footer included.
- An edited tag is rewritten item by item, and the items you did not change
  keep their bytes.
- When an edit changes a tag whose start cannot be determined, `save()` throws
  `SAVE_REFUSED` and writes nothing.

**Tests.** `tests/ape-tag-region.test.ts` and `tests/live-round10-fixes.test.ts`
("an MPEG save leaves an APEv2 tag the edit did not change byte for byte", "an
MPEG save writes APEv2 edits in every id3v1 mode").

### APE, Musepack, WavPack: a `YEAR` write replaces the full date

**TagLib.** APEv2 has its own names for some fields: `DATE` is stored in the
item `YEAR`, `TRACKNUMBER` in `TRACK`, `DISCNUMBER` in `DISC` and `REMIXER` in
`MIXARTIST`. A property with one of those item names is a separate field in
other formats (a Vorbis file can hold both `DATE` and `YEAR`), but on APEv2
both land in the same item. Copying `DATE` `1999-01-02` and `YEAR` `1999` from
a FLAC file to a WavPack file kept only `1999`.

**TagLib-Wasm.** The item belongs to the standard field. A property named after
the item is stored only while the file has no value for that field, so `YEAR`
never replaces a `DATE`. On a file without a date, `YEAR` is stored and reads
back as the date. To change a date that is already there, write `date`.

**Tests.** `tests/ape-physical-delta.test.ts` ("a property named after an APEv2
item keeps the field stored there").

## MP4

### MP4: a property write rewrites atoms the property map cannot represent

**TagLib.** `MP4::Tag::setProperties()` replaces the whole map, recreating
every atom from it. Changing one field that way deleted or rewrote what the
map cannot represent:

- a typed or binary freeform atom, such as an integer `BARCODE`, was erased by
  an unrelated title edit;
- a mixed-case atom came back upper-cased (Apple's `iTunNORM` as `ITUNNORM`),
  leaving two copies, and a new Sound Check value went to the wrong one;
- the native `rtng` advisory byte, which the map never reports, could be
  neither read nor written as `ITUNESADVISORY`;
- a separate track or disc total did not reach the `trkn`/`disk` pair.

TagLib also stores a boolean atom written as `"true"` (such as `cpil`) as 0,
inverting it.

**TagLib-Wasm.** A property write changes one atom per field, built by
TagLib's own item factory, and leaves every other atom as it is:

- An existing atom keeps its spelling (`Mood`, Picard's
  `Acoustid Fingerprint`).
- A new or all-caps one takes Apple's spelling (`iTunNORM`,
  `replaygain_track_gain`), and the other case spellings of that atom are
  removed.
- Setting or clearing a field also removes its other text copies, such as a
  freeform `TITLE` atom beside `©nam`, so no stale copy is left. A typed or
  binary atom is removed only through the exact atom methods
  (`removeMP4Item`).
- `ITUNESADVISORY` reads and writes the native `rtng` byte.
- `TRACKTOTAL` and `DISCTOTAL` fold into the `trkn`/`disk` pair (see
  [Track and disc totals](#track-and-disc-totals-a-number-edit-drops-the-total)).
- A boolean atom maps `"true"` to 1.

**Tests.** `tests/mp4-items.test.ts` (the exact-atom contract),
`tests/mp4-freeform-validation.test.ts`, `tests/advisory.test.ts` and
`tests/read-aliases.test.ts`.

### MP4: an edit rewrites every other atom

**TagLib.** A save writes the whole list of tag atoms anew from what TagLib has read.
Editing a title also changed or deleted atoms nobody touched:

- a numeric genre (`gnre`) became text, and an empty one when the ID3v1 list has no
  name for the number;
- an atom whose data has a type TagLib does not expect was deleted, and so was the
  second of two atoms with one name;
- a custom atom with values of several types got one type for all;
- numbers got another width, languages were cleared, and all atoms were sorted.

**TagLib-Wasm.** An atom that was not edited keeps its bytes and its place in the
list. An edited one is written behind them, and replaces every atom of that name. An
edit of the genre replaces the numeric one too. Where a file has both, the text is
shown.

**Tests.** `tests/mp4-untouched-atoms.test.ts` and
`tests/mp4-genre-precedence.test.ts`.

### MP4: QuickTime's form of tags does not have room for every field

**TagLib.** Some M4A files have a list of names and a list of values for them, as ffmpeg writes with
`-movflags use_metadata_tags`. TagLib 2.3.3 reads and writes text, pictures, ratings and all fields
that it has a property for there. It skips an edit to any other field, such as a custom one of
another program (`----:org.example:name`), and the save reports success. TagLib up to 2.3.2 wrote
ordinary MP4 tags into the same list. TagLib 2.3.3 does not read those.

**TagLib-Wasm.** Reads both, and an ordinary tag counts first, as it is newer. An edit is written in
QuickTime's form where TagLib can store the same value there, and as an ordinary tag behind it where
not. An ordinary tag that was not edited keeps its bytes, unless the field is in both places. A text
that is no number, under a name for one, is shown as TagLib reads it: a track `A1` as 0. The file
keeps the text until the field gets another value. A value named `rating`, which ffmpeg uses for an
age rating, is kept but not shown, and so is one whose name is not ASCII.

**Tests.** `tests/mp4-keyed-metadata.test.ts`.

### MP4: a number that does not fit is stored as another number

**TagLib.** Some MP4 fields are numbers of a fixed size, such as the BPM, the track
and the disc. TagLib takes any text for them. It cut off what did not fit, and made 0 of
what is no number: a BPM of 70000 was saved as 4464 and `"abc"` as 0, track 3 of 70000
as 3 of 4464, and track `"A1"` as 0. A TV season above 2147483647 was read as a negative
number.

**TagLib-Wasm.** A field keeps its number when the new one does not fit, and
`setProperties()` returns the key in `notStored`, or throws with `{ strict: true }`. The whole part of
a decimal is stored: 128.5 as 128. `setMP4Item()` has the same limits and throws.

**Tests.** `tests/not-stored.test.ts` ("keeps an MP4 number").

### MP4: a tag breaks the audio of a fragmented file

**TagLib.** Some MP4 files, often made for streaming, are a row of fragments. Each can
state where its audio starts, counted from the beginning of the file. A new or longer
tag moves them all, and TagLib up to 2.3.2 corrects that in the first fragment only. Players then
read the audio of every other one from the wrong place. The save reports success. The
index that players use to skip to a point in time is not corrected either.

**TagLib-Wasm.** Built with the code of the coming TagLib 2.3.3, which corrects the fragments, and
corrects the index itself: after a save, every such position moves by as much as the part of the
file that it lies in. Ordinary M4A files have no fragments and were not affected.

**Tests.** `tests/mp4-fragments.test.ts` reads the audio from where the file says that it
is, as a player does.

### MP4: QuickTime user data hides tracks, and a save breaks their audio

**TagLib.** The user data of a track can end in four zeros, as QuickTime writes it. TagLib up to
2.3.2 takes them for an atom up to the end of the file and sees neither the tracks nor the
tag behind it. Such a file usually shows no tags. When a save moves the audio, the positions of
the hidden tracks are not corrected: their audio is lost, and the save reports success. The
same happens to an old QuickTime file whose `moov` atom is compressed (`cmov`).

**TagLib-Wasm.** Built with the code of the coming TagLib 2.3.3, which reads past the zeros,
so the tags are shown and a save keeps the audio. A file with a compressed `moov`
still shows no tags. A save that would change it throws `SAVE_REFUSED` and writes nothing, and
`clearTags()` returns it as it is.

**Tests.** `tests/mp4-hidden-tracks.test.ts`.

### MP4: a last atom of size 0 ends too early after a save

**TagLib.** The last atom of an MP4 file may state the size 0, which means that it goes on to
the end of the file. Where that is the `moov`, which holds the tags and the description of the
audio, a save adds to the 0 what the tags have grown by. The `moov` then states a size that is
far too small. Players no longer open the file, and the save reports success.

**TagLib-Wasm.** Writes the size that such an atom really has, then lets TagLib save.

**Tests.** `tests/tag-bounds.test.ts`.

## FLAC and Ogg

### FLAC and Ogg: an edit deletes the fields that TagLib does not read

**TagLib.** When it reads a Vorbis comment, TagLib leaves out a field whose name has a `~`
or a letter outside ASCII, text without a `=`, and a picture that it cannot decode. It
reads a value that is not UTF-8 as empty, and cuts one at a NUL. A save writes the
fields that were read, so an edit of the title deleted all the others. Where the comment
states more fields than it has, nothing was read, and the edit deleted everything.

**TagLib-Wasm.** Such a field stays in the file, in FLAC, Ogg Vorbis, Opus, Speex and
FLAC in Ogg. One with a name is shown and can be removed, but not changed, as TagLib does
not write its name. Text that is not UTF-8 is read as Latin-1, and a NUL separates two
values. Text without a name and a damaged picture are kept, but not shown. The picture goes
when you remove or replace pictures. TagLib-Wasm reads at most 50,000 fields, and as many
values in one. A file that has more can be read, but a save throws, and changes nothing.

An Opus file can have other data behind its fields, which TagLib drops. It stays where its
first bit is 1. Otherwise it is padding (RFC 7845, section 5.2).

**Tests.** `tests/vorbis-comment-unread.test.ts`.

### Ogg: an edit damages a second stream

**TagLib.** An Ogg file can have several streams, such as a video beside its sound, whose
pages take turns. TagLib up to 2.3.2 wrote the text over all pages from its first to its last, so
a page of another stream between them was lost, and others got wrong numbers. TagLib 2.3.3 keeps
them.

A second Ogg file can also be joined to one that was cut off, such as a recording, and have the
same stream number. TagLib takes both for one stream. When the text takes more or fewer pages, it
gives the pages of the second file new numbers too, and players then skip that file. Where the
text itself or a picture is cut off, TagLib writes over what stands behind it.

**TagLib-Wasm.** Each page has its right number after a save, in Ogg Vorbis, Opus, Speex and
FLAC in Ogg. Where the text or a picture is cut off and something else stands behind it, a save
throws `SAVE_REFUSED` with the slug `interleaved-streams`, and writes nothing.

**Tests.** `tests/ogg-streams.test.ts`.

### Ogg: a file that is cut off has no length

**TagLib.** TagLib 2.3.3 reads the length of an Ogg file from its last page. Where that page is cut
off, as in a download that broke off, the duration is 0.

**TagLib-Wasm.** The length is that of the last whole page, in Ogg Vorbis, Opus and Speex.

**Tests.** `tests/ogg-streams.test.ts` ("an Ogg file that is cut off").

### FLAC: an edit deletes the metadata blocks that TagLib does not read

**TagLib.** A FLAC file is a list of metadata blocks. `FLAC::File::save()` writes the ones
that were read, in the form TagLib gives them. It does not read a second Vorbis comment, a
second iXML or `bext` block, or a picture whose stated lengths are more than the block
holds, which other programs may still show. iXML that is not UTF-8 is read as empty. An
edit of the title deleted all of these. It also emptied a picture description that is not
UTF-8, and cut an image to the length that it states.

**TagLib-Wasm.** A block that the edit does not concern keeps its bytes, whatever its type.
Only padding of zeros changes. A picture that states more or less than its block holds goes behind
the padding, as the last block: `metaflac` and mutagen cannot open a file that has another
block behind such a picture. `flac -t` reports an error for such a file, before and after
the edit. An edit of a text field concerns the first Vorbis comment. A second one stays in the
file, but is not shown. ffmpeg shows the text of both: `New;Second` after an edit of the title.

An edit or a removal of pictures concerns every picture block. So `removePictures()`,
`setPictures()` with other pictures or an empty list, and `applyCoverArt()` also remove those
that cannot be read, and those in a second Vorbis comment. `addPicture()` keeps them. Where a
file has only such pictures, `getPictures()` gives an empty list, and writing that list back
removes them. In the same way, setting or removing iXML or `bext` replaces or removes all blocks
of that kind.

`clearTags()` removes the text, pictures and broadcast data of a FLAC, also in blocks that
are not shown, such as a second Vorbis comment. It leaves the fields that describe the audio
and the blocks of other kinds: the seek table, the cue sheet and what other programs keep in
blocks of their own, or in padding.

**Tests.** `tests/flac-blocks.test.ts`.

### FLAC: an edit makes a file with a very large cover unplayable

**TagLib.** The header of a FLAC metadata block has 24 bits for its size, too few for a
picture of more than 16 MB. ffmpeg and other programs wrote such files with only the last
24 bits. TagLib then takes a part of the image for the next blocks. It did not open the
file, or an edit of the title left one in which players found no audio.

**TagLib-Wasm.** The true size is the one in the header, or larger by a multiple of 16 MB.
TagLib-Wasm looks which of these sizes leads to the start of the audio. If only one does, and
the picture's own length states it, the text behind the picture is read, and a save keeps
the picture as it is. It is not shown, and goes with `removePictures()`. Where the size is not
certain, such as after damage to one of these numbers, a save throws, and changes nothing. For
a file with such a picture, `mediaChecksum()` covers the whole file. `flac` and `metaflac`
cannot open it, before or after the edit; without the picture they can.

**Tests.** `tests/flac-blocks.test.ts`.

### FLAC: the first edit loses a track number, or a block that is too large

**TagLib.** `FLAC::File::save()` fills a new Vorbis comment from the other tags, as short
text and plain numbers. In a file without a Vorbis comment, the first edit lost the track
number `A1` and the date `Spring 1999`. Where the file had ID3 tags, an edit of the
composer cut a long title to 30 characters, `1999-05-06` to `1999` and `3/12` to `3`. A
FLAC block holds 16 MB: `save()` left out a larger one without a word, so one very long
text took every other field with it.

**TagLib-Wasm.** A new Vorbis comment holds what was edited and nothing else. A save with
a block that is too large throws, and changes nothing.

**Tests.** `tests/flac-save.test.ts`.

### Vorbis comment: a legacy cover loses its image type

**TagLib.** Before `METADATA_BLOCK_PICTURE`, Ogg and FLAC programs stored a
cover as `COVERART`, with its type in `COVERARTMIME`. TagLib reads such a cover
as type `image/` and keeps `COVERARTMIME` as a text field. Its next save writes
the cover in the modern form, still as `image/`, and `removePictures()` leaves
`COVERARTMIME` behind.

**TagLib-Wasm.** The cover takes its type from `COVERARTMIME`, or, where there
is none, from its bytes (PNG or JPEG), and `COVERARTMIME` goes once its type
has moved into the cover.

**Tests.** `tests/picture-fidelity.test.ts` ("a legacy COVERART picture keeps
its MIME type").

## WMA

### WMA: a property write drops attribute details and custom attributes

**TagLib.** `ASF::Tag::setProperties()` replaces the whole map, erasing and
re-adding every attribute it translates. Changing one field that way:

- dropped the stream and language of every other attribute, such as a
  composer stored once per language;
- could not store a custom attribute (`X-CUSTOM-TAG`), because keys outside
  TagLib's table are ignored;
- did not report such attributes on read;
- stores a boolean written as `"no"` as true.

**TagLib-Wasm.** A property write changes only the attributes of the fields
it names, in the form TagLib uses for each. A key outside TagLib's table is
stored as a text attribute under its own name, and text attributes outside
the table are reported on read. Booleans are stored as written. Every copy of
the field is updated too: an attribute named after the property (a raw
`Title` beside the title), and for the track number the legacy `WM/Track`.

**Tests.** `tests/asf-unknown-attributes.test.ts` and
`tests/asf-physical-records.test.ts`.

### WMA: only the first of several artists is saved, and a long comment breaks the file

**TagLib.** Title, artist, comment and copyright have one place each in a WMA file.
TagLib stores the first value of a list there and drops the others: of the artists `Ann` and
`Bob`, only `Ann` was saved. The length of the text has 16 bits, so with 32767 characters or more the
file could no longer be opened. Further artists that another program had stored, and the
second copy of the artist that ffmpeg writes, were not taken for artists: an edit left
the old name behind.

**TagLib-Wasm.** The first value stands in that place. What it cannot hold goes to the
attributes `Title`, `Author`, `Description` and `Copyright`, as mutagen (Picard) writes
them and exiftool reads them. A read lists both, and an edit replaces both. In every WMA
field that TagLib has a name for, a value that is stored twice is shown once. Programs built on ffmpeg show the last
value of a list.

**Tests.** `tests/asf-unknown-attributes.test.ts` ("the four fields of the ASF content
description").

### WMA: several values of one field change order with every save

**TagLib.** A WMA file keeps its attributes in up to three places, and
`ASF::File::save()` writes the first value of an attribute to one of them and the
rest to another. Up to 2.3.2 it read them as they stand in the file, in most of them the second
place first, so the genres `Pop, Rock, Jazz` came back as `Rock, Jazz, Pop`, and moved on with each
further save, whatever was edited. TagLib 2.3.3 reads the first place first. That still changes the
order where the first value cannot stand there, as with a cover of more than 64 KB before a small one.

**TagLib-Wasm.** Values, and covers, keep the order they were given in or read
in, in every layout, through any number of saves. A value is stored where TagLib
stores it, except where that cannot give the order: then all values of that attribute go to the
place (the Metadata Library) that holds the large one (`src/capi/taglib_asf_value_order.h`).

**Files of earlier releases.** TagLib-Wasm 1.7.0 to 3.0.3 stored several values, and covers, so that
TagLib up to 2.3.2 read most files in order. In most of these files, TagLib 2.3.3 shows the last value
first, as Mutagen does; in files of 3.0.0 to 3.0.3, second in an artist, title, copyright or comment.
No value is lost. Such a file looks like one that another program wrote on purpose, so this is not
corrected. Set the field again to store its order.

**Tests.** `tests/asf-physical-records.test.ts` and
`tests/multi-value-tags.test.ts`.

## WAV and AIFF

### WAV and AIFF: a tag behind audio of unknown length is lost, and played as noise

**TagLib.** The audio of a WAV or AIFF file states its size. A program that writes to a pipe,
such as ffmpeg or SoX, does not know it and states 0, 0xFFFFFFFF or about 2 GB, and a recording
that broke off states 0 or what was planned. Where the file has as much, TagLib takes the size
at its word and puts the tag there, inside the audio. With a size that is too large, it reads
the audio up to the end of the file, puts the tag behind it and leaves the size as it was.
Either way the tag is now part of the audio: a player plays it as noise, no other program finds
it, and the save reports success.

**TagLib-Wasm.** Audio with such a size goes to the end of the file, unless a tag follows it,
or chunks that go up to the end of the file or to the one that it states. One chunk is not
enough, because loud samples can look like one. A save that writes a tag states the right size.
That includes RF64, the form of WAV for more than 4 GB, which has the size of the audio in a
second place: TagLib-Wasm goes by that one where the first states none or does not fit, and a
save corrects both. Any other WAV or AIFF with more than 4 GB of audio cannot state its size, or
states one that is 4 GB too small. A save of such a file throws `SAVE_REFUSED` and changes
nothing.

**TagLib, WAV and AIFF just under 4 GB.** A tag that takes the file past 4 GB makes the size of
the whole file wrap to a small number. The audio is intact, but Apple's software plays only the
start of a WAV, and ffmpeg does not find the tag of an AIFF. TagLib-Wasm states the largest size
that both accept.

**Tests.** `tests/riff-sizes.test.ts`.

### WAV and AIFF: a chunk without its padding byte makes an edit fail or disappear

**TagLib.** A chunk of odd length needs one byte of padding behind it, and some programs leave it
out. TagLib reads such a file, but adds the byte to each chunk it writes, and then looks for the
chunks behind it one byte too early. The edit was lost while `save()` reported success, the save
failed, or the tag went where no other program finds it. For some lengths of the next
chunk, TagLib also takes the first letter of its name for the padding, and does not read it: the
artist in a `LIST` of 64 bytes, for example.

**TagLib-Wasm.** A save gives every chunk the padding it lacks. Other programs then also find the
chunks and the audio that they could not find before.

**Tests.** `tests/riff-sizes.test.ts`.

### WAV: a save changes or deletes INFO text

**TagLib.** A WAV can have its text in an `INFO` list, and a `CSET` chunk that says which
characters it is in. Without it, TagLib 2.3.3 reads the text as Latin-1, though
many programs write UTF-8. A save writes all text as UTF-8 and adds a `CSET` chunk, also when
nothing was edited. TagLib keeps one value for each name, stops at a field that states a wrong size, loses the fields behind one without its padding
byte, and reads only the first of several lists. A save replaces all lists with what was read, so
an edit of the title deleted everything else.

**TagLib-Wasm.** Text is read by the `CSET` chunk. Without one, it is read as UTF-8, or as Latin-1
if it is not that. An edit of the text adds a `CSET` chunk for UTF-8 where all text is that; any
other save leaves the chunk as it was. Text in the characters that a `CSET` chunk names is written
as UTF-8 with the first edit of the text. Of two values for one name, the last
is shown, as with TagLib, and a second list fills in what the first lacks. A field that an edit
does not concern keeps its bytes, also one that cannot be read. An edited field is written once,
as UTF-8. All fields end up in one list, except those behind a field with a wrong size: each such
rest gets a list of its own from the second one on. `clearTags()` removes the fields that TagLib
has a property for, and what cannot be read. Fields of other programs, such as `IKEY`, stay.

**Tests.** `tests/wav-info.test.ts` and `tests/riff-repeated-chunks.test.ts` ("the character set of
a WAV").

### AIFF: a save cuts old text chunks

**TagLib.** Old AIFF files can have a title, an author, a copyright and notes in chunks of their own.
TagLib 2.3.3 writes them anew with every save, each only up to a NUL. Where the first of several notes
is empty, it deletes all of them.

**TagLib-Wasm.** These chunks keep their bytes. No property shows them.

**Tests.** `tests/riff-repeated-chunks.test.ts` ("the text chunks of an AIFF").

### WAV and AIFF: an edit deletes a second tag or block of broadcast data

**TagLib.** Some programs write a tag to a chunk named `id3 `, others to one named `ID3 `, so a
file can have both. TagLib reads the first one and deletes both in a save. In a WAV, it reads the
last of several `bext` or iXML chunks and deletes the others. It also reads iXML that is not UTF-8
as empty, and then deletes it.

**TagLib-Wasm.** Several tags are read as one, by the rules for several ID3v2 tags at the start of
a file, whether they stand in one chunk or in more. An edit of the text writes one tag with all
that was shown. Bytes that could not be read stay behind it, and so does a second chunk that is no
ID3v2 tag. A save that edits only the `bext` or iXML data leaves ID3v2.4 tags as they were. Older
ones become one ID3v2.4 tag, as in any save, which throws `SAVE_REFUSED` for a frame that cannot be
converted, such as an encrypted one. All `bext` and iXML chunks keep their bytes, until
`setBextData()` or `setIxml()` replaces or removes all of that kind.

**Tests.** `tests/riff-repeated-chunks.test.ts`.

### WAV and AIFF: an edit changes what stands behind the file, or is not stored

**TagLib.** What another program put behind the last chunk, such as an ID3v1 tag, an APEv2 tag or
text, is one more chunk to TagLib where its first four bytes can be the name of one. The new tag
goes behind it or into the middle of it. TagLib-Wasm 3.0.0 also wrote a size into it: the ID3v1
title "Kiss me" became "Kx", three zero bytes and "me". A chunk whose name has a byte that is not
ASCII text, such as a NUL, ends the chunks for TagLib. Where it is the first one, a save writes
nothing and reports success.

TagLib 2.3.3 also ends the chunks at one that states more than the file has, unless it is the
audio. A tag there is not shown, and an edit writes a new one without the old fields.

**TagLib-Wasm.** Only what is whole counts as a chunk, and an ID3v1 tag never does. A new tag goes
behind the last chunk, and all that is behind it stays as it was. A last chunk that lacks up to 8
bytes counts too, and so does a tag that lacks more. A save corrects their size. In front of the
audio, a chunk with such a name counts as any other. Where no chunk can be read at all, a save throws `SAVE_REFUSED` and changes
nothing.

**Tests.** `tests/riff-sizes.test.ts` ("what is no chunk to TagLib").

## Matroska

### Matroska: the title in the header is not shown, and an edit leaves the old one

**TagLib.** FFmpeg and `mkvmerge` write the title of a file to its header, and not to its tags.
`tag()->title()` falls back to that title, but `properties()` leaves it out. TagLib cannot write it:
after an edit of the title, the tags have the new one, and MKVToolNix goes on showing the old one.

**TagLib-Wasm.** The title in the header counts like one in a further tag. It is shown where the
tags have none, and changes with the title, or goes with it. A header without a title gains none.
See [Files with multiple tags](./files-with-multiple-tags.md#the-title-in-the-header-of-a-matroska-file).

**Tests.** `tests/matroska-header-title.test.ts`.

### Matroska: the album is taken for a second title, and an edit deletes it

**TagLib.** In Matroska the album is a `TITLE` at level 50, and the title of the song one at level 30.
A level has a number and can have a name, `ALBUM`. The number 50 is the default, so `mkvmerge` and
`mkvpropedit` leave it out. TagLib doesn't apply the default, and shows the album and its artist as a
second title and artist. An edit of these then deletes the album. TagLib also writes the number
without the name, by which FFmpeg goes: it shows the album as the title, and `ffmpeg -c copy` writes
that to the new file.

**TagLib-Wasm.** The album is read where its level has the name alone, or neither the name nor the
number. New tags for an album have both, and an edit of the tags adds what is missing. In a file with
video, where level 50 can be a movie, it adds the name only if it changes the album or its artist, or
if the file also has a tag with a title for a song. A cover that FFmpeg copied from an MP3 counts as
video. In a copy by FFmpeg, where TagLib shows fields such as `ALBUM/TITLE`, the album is read too.
See [Files with multiple tags](./files-with-multiple-tags.md#the-album-in-a-matroska-file).

**Tests.** `tests/matroska-album.test.ts`.

### Matroska: an edit deletes nested chapters and tags

**TagLib.** Each save writes all chapters and tags anew, from what TagLib has read of them. It does
not read:

- chapters inside other chapters, and whether a chapter is switched off;
- tags inside other tags, such as `SORT_WITH` or `INSTRUMENTS` inside `ARTIST`, and a tag that
  holds others but no value of its own, such as `ORIGINAL`;
- languages such as `de-CH` (it keeps the older `ger`);
- more than one track, chapter or edition that a tag is for.

A new title, or a picture, deletes all of these. MKVToolNix writes them.

**TagLib-Wasm.** A save changes the fields that were edited. Chapters and all other tags keep their
bytes. A changed value keeps what stands inside its field, except for `SORT_WITH`, which would
sort the new value by the old name. A value that only moves takes along what stands inside it.
Removing all text, as `clearTags()` does, also removes a tag that has no value of its own.
`properties()` does not show nested tags.

**Tests.** `tests/matroska-nested-parts.test.ts`.

### Matroska: an edit deletes an attached file that cannot be read

**TagLib.** A save writes all attached files anew, such as covers, from what TagLib has read of
them. It does not read one without a name or without data. So where damage has hit the name of a
cover, an edit of the title deletes the cover.

**TagLib-Wasm.** Attached files keep their bytes unless they are edited, also those that TagLib does
not read. Only half an element at the end is cut off. When you remove or replace all pictures that
the file shows, one that cannot be read goes too, if it still says that it is a picture.

**Tests.** `tests/matroska-attachments.test.ts`.

### Matroska: a save reports success, but what is new cannot be read

**TagLib.** Without an index, TagLib reads a file from the start up to damage, or up to where the
file breaks off. New tags and pictures at the end of the file are not found again, but `save()`
returns true.

**TagLib-Wasm.** Where this can be told in advance, the save throws `SAVE_REFUSED` with the slug
`unreadable-parts` and changes nothing. After any other save, the tags and pictures are read again.
It fails with `SAVE_FAILED` if they are missing.

**Tests.** `tests/matroska-nested-parts.test.ts` ("a save is refused that would leave tags or
pictures that cannot be read").

### WebM recorded by a browser: the first second is lost, or the new title

**TagLib up to 2.3.2.** A program that writes a file while it records does not know how long it will
be. It states the size of the file, and of the clusters that hold the audio, as unknown. Firefox
does so, and Chrome where a page asks for the recording in pieces. So do GStreamer (`streamable`)
and the JavaScript libraries mediabunny (`appendOnly`) and webm-muxer (`streaming`).

- A save stated the size of the file, but not that of the clusters. Where the file has an index, as
  Firefox writes one, ffmpeg and Chrome then skip the first cluster: they play a recording without
  its first second. The audio is still in the file, and Firefox plays it.
- Without an index, as in the files of Chrome and the others, TagLib found no tags behind the
  audio. A new title was written there, but not shown when the file was opened again.

**TagLib-Wasm, and TagLib 2.3.3.** Tags behind such clusters are found, and a save leaves the size
of the file unknown, as it was.

**TagLib-Wasm.** Where an earlier version wrote several parts for tags, one for each save, they are
read as one (see the next section). A file that has lost its first second in this way is put right
by the next edit that is saved, unless another program has added something behind it.

Programs that look for tags only in front of the audio, or by the index, do not show those of a
file without one. ffmpeg is one of these.

**Tests.** `tests/matroska-live-recordings.test.ts`.

### Matroska: a removed title or picture comes back, and older tags are hidden

**TagLib.** A Matroska file can have several parts for tags. TagLib reads the last one alone, and
treats attachments, such as pictures, in the same way. A field that only an older part has is not
shown. Once the last part is removed, the older one shows again: a title that was replaced, or a
picture that was deleted. Such files are real: TagLib 2.3.2, and with it TagLib-Wasm up to 3.0.3,
add a new part with each save of a WebM recording that Chrome made in pieces.

**TagLib-Wasm.** The parts are read as one. Each field, and the pictures, come from the newest part
that has them. An edit leaves one part with all fields that were shown, and no old value stays
behind. See [Files with multiple tags](./files-with-multiple-tags.md#several-parts-in-a-matroska-file)
for the details.

**Tests.** `tests/matroska-several-tags.test.ts`.

### Matroska: after an edit, the index for seeking leads to the wrong places

**TagLib up to 2.3.2.** Some programs give the size of the file fewer than eight bytes. Where a new
size did not fit, TagLib made room for eight, and added as much to every position in the index for
seeking. These are counted from behind the size, so all of them were wrong then.

**TagLib-Wasm, and TagLib 2.3.3.** The positions stay right.

**Tests.** `tests/matroska-live-recordings.test.ts` ("an index for seeking
stays right where the size of the segment has no room").

### Matroska: a small file with many fields loses them all

**TagLib.** TagLib 2.3.3 reads at most 1,024 elements in a Matroska file, or one for each 32 bytes
of the file where that is more. A field takes five, so a file under 32 KB has room for about 200
fields. A file with more reads as one without tags or does not open, and a save reports success.

**TagLib-Wasm.** A save that would write more than can be read throws `SAVE_REFUSED` with the slug
`too-many-fields` and changes nothing. So does a save of a file that already has more.

**Tests.** `tests/thin2-property-parity.test.ts` ("a save fails that would leave a Matroska file
without tags").

### Matroska: an edit that leaves a tag 127 bytes long hides the next one

**TagLib.** In TagLib up to 2.3.2, a Matroska element whose size is exactly 127 bytes (or
16,383, and so on) gets a size field with every bit set. The format reserves that
value for "unknown size", so a reader takes the elements that follow into this one.
After an edit that leaves the track's tag at that size, the album's tag behind it is
read as part of the track's: the album is no longer shown, though it is still in the
file. The save reports success.

**TagLib-Wasm.** Built with the code of the coming TagLib 2.3.3, which writes such a size
in one more byte.

**Tests.** `tests/live-edit-model.test.ts` ("a Matroska tag of 127 bytes keeps the one
after it").
