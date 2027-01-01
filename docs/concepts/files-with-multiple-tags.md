# Files with Multiple Tags

One audio file can hold several tags. An MP3 often has an ID3v2 tag at the start
and an ID3v1 tag at the end, and sometimes an APEv2 tag. A FLAC file has its own
tags, and may have an ID3v2 tag that another program added. Some files start with
two or more ID3v2 tags.

These tags can disagree. This page says which value you see, and what an edit does
to the others. The rules are the same in every format and on both backends.

## The rules

1. **You see one value for each field.** It comes from the first tag that has one.
   The format's own tag is first: ID3v2 in an MP3, FLAC's own tags in a FLAC file.
2. **An edit reaches every tag that has the field.** No old value stays behind for
   another program to show. A tag that never had the field doesn't gain it, with
   these exceptions, which always get the new value: the format's own tag, in a WAV
   file both ID3v2 and RIFF INFO, in a DSDIFF file the title and artist of its DIIN
   chunk, and an ID3v1 tag that the file has already.
3. **Clearing a field clears it in every tag.**
4. **Writing back what you read changes nothing.** The other tags keep their values,
   and nothing is copied between tags.
5. **Removing a tag keeps what you were shown.** What only that tag holds moves to
   the format's own tag first. [Remove a tag](#remove-a-tag) names what can't move.

They hold for text, pictures, ratings and lyrics, whichever call you use: `tag()`,
`setProperty()`, `setProperties()`, `applyTags()`, `setPictures()` and the others.

For example, take a FLAC file with these titles:

| Your call                             | FLAC's own title | ID3v2 title |
| ------------------------------------- | ---------------- | ----------- |
| before any edit (you read `"Blue"`)   | Blue             | Other       |
| `setProperty("title", "Blue")`        | Blue             | Other       |
| `setProperty("title", "Red")`         | Red              | Red         |
| `setProperty("title", "")`            | none             | none        |
| `setProperty("title", "")`, then Blue | Blue             | none        |

## Make every tag agree

To make every tag agree on the value you see, clear the field, then set it. You
don't need to save in between:

```typescript
const title = file.getProperty("title") ?? [];
file.setProperty("title", "");
file.setProperties({ title });
file.save();
```

The value is then stored in the format's own tag, and in the ID3v1 tag or RIFF INFO
of a file that has one. All of them agree.

`tag()` never deletes what it can't show you, such as a year that is not a number;
to delete it, use `setProperty()` or `applyTags()` with an empty string.

## Remove a tag

`stripId3Tags()` removes the ID3 tags of a FLAC file, and
`save({ id3v1: "remove" })` the ID3v1 tag of an MP3. Text, lyrics, pictures and
ratings that only the removed tag holds move to the format's own tag, so the file
shows the same values before and after. To drop a value along with the tag, clear
the field first.

A total may change its form, between `"3/12"` and a `totalTracks` of its own. The play
counter and email address of a rating can't move, because a FLAC comment has no room for
them. The rating itself moves.

TagLib also writes no FLAC field whose name has characters outside plain ASCII, or a `=` or
`~`, such as a custom `Größe`. When only the ID3v2 tag has a value for one,
`stripId3Tags()` throws `PROPERTY_NOT_STORED` and removes nothing. Store the value under
another name, or give it up, then remove the tag:

```typescript
file.setProperties({ GROESSE: ["XL"], Größe: [] });
file.stripId3Tags();
```

## Track and disc numbers

- **`"n/t"` is one value.** When either half is new, every tag that holds a number
  gets both. A number without a total keeps the total of each tag:

  | Your call                            | First tag | Second tag |
  | ------------------------------------ | --------- | ---------- |
  | before any edit                      | 3/12      | 5/14       |
  | `setProperty("trackNumber", "4/12")` | 4/12      | 4/12       |
  | `setProperty("trackNumber", "4")`    | 4/12      | 4/14       |

- **A total is shown only with its own number.** Track `3` in one tag beside `7/98`
  in another reads as track 3 with no total: the 98 belongs to track 7. A total in a
  tag without a number (or with a number of 0), or beside the same number (`03/98`),
  is shown. A total that is not shown stays in the file.
- A total of 0 is not set, so another tag's total for the same track is shown.

[Differences from TagLib](./differences-from-taglib.md#track-and-disc-totals-a-number-edit-drops-the-total)
has the rules for a number and its total within one tag.

## Pictures and ratings

- **Each picture type counts as one field.** So removing the front cover removes it
  from every tag, also where a second tag holds a different front cover that you
  weren't shown. Adding, changing or removing a picture of another type leaves
  it alone.
- Of each type, you see the pictures of the first tag that holds it. In a FLAC file
  the order is its picture blocks, its Vorbis comment, then ID3v2. In an Ogg FLAC it is
  the Vorbis comment, then its picture blocks. In an MP3 it is ID3v2, then APEv2.
- FLAC's own pictures are always listed first. A `setPictures()` that only puts
  another tag's picture in front of them is no edit.
- Ratings are one field. A FLAC file's are in its Vorbis comment or, where that has
  none, in its ID3v2 tag. An edit reaches both.

## Genres and years without a plain value

- A genre number that has no name (`200`) is shown as the number, but a genre with a
  name in another tag comes first. Writing that name back keeps the number; a new
  genre replaces both.
- An ID3v1 year that is not a number (`????`, `199?`) is shown as it is stored when no
  other tag has a date, and `tag().year` is then 0.

## Several ID3v2 tags

An MP3, TrueAudio or FLAC file can start with two or more ID3v2 tags, usually
because a program added one without removing the old one. There is no standard for
this. ID3v2.4 says a later tag updates an earlier one, but most software shows the
first: Mutagen, eyeD3, Kid3 and ExifTool show it alone, and FFmpeg fills in from the
others, as TagLib-Wasm does.

The tags are read as one:

- Where two tags disagree, the first one's value wins, whichever name a program gave
  the field: an album artist can be `TPE2` or a custom `ALBUM ARTIST` frame. A track
  number in one tag and its total in the other read as one pair.
- The first tag that has chapters owns the chapter list. A later copy of one of its
  chapters, told by ID, is the same chapter: what only the copy holds, such as a
  subtitle, a picture or a link, is added to it.
- A save without an edit writes nothing. A save that changes nothing in these tags,
  such as an edit of only a FLAC file's own comment, writes them back byte for byte
  when the first one has the version the save writes (ID3v2.4, unless you ask for
  2.3).
- **Once an edit changes them, one tag is written.** Values the read didn't show (an
  older title, a later tag's front cover behind the first tag's) are then gone.
  Frames the standard allows several of, told apart by an identification (volume
  adjustments, `RVA2`, and the like), are each a field of their own and stay.
- A frame TagLib can't represent, such as an encrypted one, moves into the one tag
  with its bytes. From a later tag of another version it can't be written there, so
  `save()` throws a `SAVE_REFUSED` error that names it, and writes nothing.
  `removeId3v2Frames()` removes it, with every other frame of that ID.
- Of a damaged later tag, what can be read is used, and the other bytes stay right
  behind the one tag, so no audio is overwritten. TrueAudio needs its audio right
  behind its tags, so there a damaged later tag stays whole and is not read. So does a
  later tag of which nothing can be told, such as a compressed ID3v2.2 tag.
- Up to 16 later tags, with 2,000 frames in all, are read. Any more stay behind the
  one tag; once a save has made one tag of those in front of them, the next open
  reads them.
- ID3v2 tags at the end of a file are not read, as in TagLib.

## The title in the header of a Matroska file

A Matroska or WebM file can have a title in its header, besides its tags. FFmpeg and `mkvmerge` write
it there and nowhere else. It counts like a title in a further tag:

- It is shown where the tags have no title.
- When you change the title, the tags and the header both get the new one. Of several titles, the
  header gets the first. When you remove the title, or call `clearTags()`, it goes from both.
- Any other edit leaves it as it is, and does not copy it to the tags.
- A header without a title gains none.

## The album in a Matroska file

A Matroska or WebM file can have one tag for the album and one for the song, with the same names for
their fields: a `TITLE` for the album is its name. Not every program states which tag is which:

- A tag with the name `ALBUM`, `OPERA` or `CONCERT` for its level is for the album.
- A tag that states nothing is for the album if it has a title, and a tag for the song has one too.
  Without a second title it can't be told, and the fields are shown as those of the song. FFmpeg
  writes everything to one tag like that, without a title. A tag with a field named `ALBUM` is
  never taken for the album's: its title is another.
- The same goes for a tag that is only named `MOVIE` or `EPISODE`: its title is shown as the title,
  unless the file also has one for a song.
- FFmpeg copies all tags to one, and puts the name of the level in front of each field, such as
  `ALBUM/TITLE`, `TRACK/TITLE` or `MOVIE/TITLE`. Those for an album, a song or a movie are shown
  without it, each as what it is. If an album was set after the copy, both are shown, the newer one
  first, and an edit reaches both. The fields of a movie keep names such as `MOVIE/TITLE` if the file
  also has another title, artist or number without such a name, which can be those of a song.
- Fields that TagLib only knows for a song, such as the genre, are shown from either tag.
- An edit of the tags writes down what was missing. In a file with video, it adds the name `ALBUM`
  only if it changes the album or its artist, or if a tag for the song has a title too. Without an
  edit, the tags stay as they are.

If a program wrote two titles of one song to two such tags, the first is shown as the album, unless
that tag has a field named `ALBUM`.

## Several parts in a Matroska file

A Matroska or WebM file can have several parts for tags, and a damaged one several parts for
attachments, which hold its pictures. TagLib-Wasm up to 3.0.3 made such files itself: each save of a
WebM recording that Chrome made in pieces added new parts. The parts are read as one:

- The newest part, which is the last in the file, comes first. A field that it doesn't have
  comes from the next one that does. All pictures count as one field.
- **Once an edit changes the tags, one part for tags is written.** Values you weren't shown,
  such as an older title, are then gone. A field for a single track, which isn't shown, stays
  unless a newer part has the same one. Pictures and the parts for attachments work in the
  same way. Attached files that are no pictures, such as fonts, stay.
- An edit of only the text leaves the attachments as they are, and an edit of only the
  pictures leaves the tags. If the newest part is damaged, though, a save can write it
  anew, from what can be read of it and of the older ones.
- A damaged older part stays as it is. It is not read while there is a newer one.
- In a file with an index, one part is read: the last that the index leads to. An edit
  leaves the others as they are.
