# Native write-semantics matrix

Characterization of the pinned TagLib submodule, **not a product contract**.
These probes document how TagLib 2.3.2 behaves when it writes tags; they run
outside `pnpm exec vp test` and assert the library's behavior, not
taglib-wasm's API. Update a row only when the `lib/taglib` pin changes, and
say why in the commit.

| Item             | Value                                                                                                |
| ---------------- | ---------------------------------------------------------------------------------------------------- |
| Submodule commit | `deadc2990767dfbda0701e0ab35fdeea653db08f` (`git -C lib/taglib rev-parse --short HEAD` → `deadc299`) |
| Probe source     | `tests/capi/write-semantics.test.cpp` (19 probes)                                                    |
| Runner           | `bash tests/run-write-semantics.sh`                                                                  |
| Binary           | `build/taglib-native/write-semantics.test` (gitignored)                                              |
| Native TagLib    | `build/taglib-native/install/lib/libtag.a` (gitignored)                                              |

## Build recipe

The runner configures pinned TagLib into `build/taglib-native/`, installs it,
compiles the probe with C++17, and runs it. The exact commands:

```sh
cmake -S lib/taglib -B build/taglib-native/taglib \
  -DCMAKE_BUILD_TYPE=Release \
  -DCMAKE_INSTALL_PREFIX=build/taglib-native/install \
  -DBUILD_SHARED_LIBS=OFF -DWITH_ZLIB=OFF \
  -DBUILD_TESTING=OFF -DBUILD_EXAMPLES=OFF -DBUILD_BINDINGS=OFF
cmake --build build/taglib-native/taglib --parallel "$(nproc || sysctl -n hw.ncpu)"
cmake --install build/taglib-native/taglib
"$CXX" -std=c++17 -O2 -Wall -Wextra -Werror=return-type \
  -DTAGLIB_STATIC \
  -Ibuild/taglib-native/install/include/taglib \
  tests/capi/write-semantics.test.cpp \
  build/taglib-native/install/lib/libtag.a \
  -o build/taglib-native/write-semantics.test
```

Notes that the recipe depends on:

- `BUILD_BINDINGS=OFF` is required on a machine without the bindings
  toolchain; TagLib defaults it to `ON`.
- `BUILD_TESTING=OFF` avoids the CppUnit dependency; `WITH_ZLIB=OFF` removes
  the only external library.
- The probe compiles against the **install tree**, not the source tree: the
  headers include each other by bare name and need the generated
  `taglib_config.h`, which only the install step collects in one directory.
- `TAGLIB_STATIC` matches the static library's public compile definition.
- A stamp file (`build/taglib-native/taglib-rev`) holds the submodule commit.
  When it matches, the runner reuses the built library; when it changes, the
  cache directory is wiped and rebuilt.
- macOS (Apple clang) and ubuntu-24.04 (g++, or clang++ if present) both work;
  the probe uses no platform-specific code.

### Harness proof: an inverted expectation fails

In `probeApeAliasCoexistence`, `check(ape->track() == 3, ...)` was changed to
`check(ape->track() == 4, ...)`, then:

```console
$ bash tests/run-write-semantics.sh; echo $?
...
RUN  probeApeAliasCoexistence
FAIL [probeApeAliasCoexistence] track() reads only the TRACK item
...
1
```

After restoring `== 3`, the same command exits `0` with
`ALL PROBES PASSED (19 probes)`. The probe binary reflects the working-tree
source on every run, so a failing assertion is not masked by a stale binary.

### Harness proof: the second run reuses the built TagLib

With `build/taglib-native/` removed:

```console
$ /usr/bin/time -p bash tests/run-write-semantics.sh
==> Building TagLib deadc2990767dfbda0701e0ab35fdeea653db08f into build/taglib-native/
...
real 18.83
```

Immediately again:

```console
$ /usr/bin/time -p bash tests/run-write-semantics.sh
==> Reusing TagLib deadc2990767dfbda0701e0ab35fdeea653db08f already built in build/taglib-native/
...
real 1.17
```

The second run compiles only the probe; the configure/build/install steps are
skipped. CI caches `build/taglib-native` on the same submodule SHA.

## Fixtures

Every probe builds its own file with `TagLib::ByteVectorStream`, lets TagLib
write the tag, renders to bytes, and reparses a fresh file object. The base
streams are minimal valid files:

- **MPEG**: three 417-byte MPEG-1 Layer III frames (128 kbps, 44.1 kHz).
- **WAV**: `RIFF/WAVE` with a 16-byte PCM `fmt ` chunk and an empty `data`
  chunk.
- **ASF**: header object plus the two mandatory header objects (file
  properties, stream properties).
- **Matroska**: empty EBML header plus an empty Segment of unknown size; tags
  are added through `Matroska::File::tag(true)`.
- **FLAC**: `fLaC` plus a 34-byte STREAMINFO block. TagLib's FLAC save always
  writes a VorbisComment block (possibly zero-length), so a fixture that must
  present an embedded ID3v2 tag **and** no Xiph comment is assembled by hand:
  `ID3v2::Tag::render()` is prepended to the bare FLAC stream.
- **ID3v1**: a 128-byte `TAG` block appended to MPEG audio. A v1.0 fixture
  keeps a nonzero byte 28 so the parser takes the 30-byte-comment branch.

All writes use explicit save flags (`StripNone`, `DoNotDuplicate`, ID3v2 v4)
unless the question is about duplication.

## Matrix

The SHA column is the pinned submodule commit `deadc299` for every row.

| #   | Question                                                                    | Exact API call                                                                                                                             | Observed on the pin                                                                                                                                                                                                                                                                                                   | Probe                            | SHA      |
| --- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- | -------- |
| 1   | Does removing/replacing one APE text item touch other text items?           | `APE::Tag::removeItem("ARTIST")`; `APE::Tag::addValue("ARTIST","New Artist",true)`; `MPEG::File::save(APE, StripNone, v4, DoNotDuplicate)` | 3 items → 2; `TITLE` and `CUSTOM` intact; replacement holds exactly `["New Artist"]`.                                                                                                                                                                                                                                 | `probeApeTextRemoveReplace`      | deadc299 |
| 2   | Are APE binary/locator items removed by a text-item removal?                | Same `removeItem("ARTIST")` with `Item("COVER", bytes, true)` and a `Locator` item present                                                 | `COVER` keeps `Binary` type and bytes; `LOCATOR` keeps `Locator` type and value.                                                                                                                                                                                                                                      | `probeApeBinaryLocator`          | deadc299 |
| 3   | Does `APE::Tag::setProperties` preserve non-text items?                     | `setProperties({TITLE:["T"]})`                                                                                                             | Text items not in the map are removed; `Binary` and `Locator` items are preserved; result has 3 items (`TITLE`, `COVER`, `LOCATOR`).                                                                                                                                                                                  | `probeApeBinaryLocator`          | deadc299 |
| 4   | How do the canonical/legacy APE aliases project?                            | Read `year()`, `track()`, `properties()` on items `YEAR=1980`, `DATE=1990`, `TRACK=3`, `TRACKNUMBER=9`                                     | `year()` reads only `YEAR` (1980); `track()` reads only `TRACK` (3); `properties()["DATE"] == ["1990","1980"]`; `properties()["TRACKNUMBER"] == ["3","9"]`.                                                                                                                                                           | `probeApeAliasCoexistence`       | deadc299 |
| 5   | What does a canonical-key `setProperties` do to literal legacy items?       | `setProperties({DATE:["1999"], TRACKNUMBER:["7"]})` on the same fixture                                                                    | The map is converted to `YEAR`/`TRACK`; literal `DATE` and `TRACKNUMBER` text items are **deleted**; result is exactly `YEAR=1999`, `TRACK=7`.                                                                                                                                                                        | `probeApeAliasCoexistence`       | deadc299 |
| 6   | What happens when a text write collides with a binary item of the same key? | `setProperties({ARTIST:["text value"]})` over a `Binary` `ARTIST`                                                                          | The binary item is silently retyped to `Text`; its payload is lost; no error is reported.                                                                                                                                                                                                                             | `probeApeBinaryCollision`        | deadc299 |
| 7   | Does removing one mapped ID3v2 frame preserve the other frames?             | `ID3v2::Tag::removeFrames("TPE1")`; save (`ID3v2`, `StripNone`, v4, `DoNotDuplicate`)                                                      | 5 frames → 4; `TIT2`, `TALB`, `TXXX:iTunNORM`, `COMM:iTunSMPB` render byte-identically.                                                                                                                                                                                                                               | `probeId3RemoveOneFrame`         | deadc299 |
| 8   | Does `ID3v2::Tag::setProperties` replace the whole frame set?               | `setProperties({TITLE:["New Title"]})`                                                                                                     | 4 frames → 1; omitted `TPE1`, `TXXX:iTunNORM`, `COMM:iTunSMPB` are all deleted.                                                                                                                                                                                                                                       | `probeId3SetPropertiesReplace`   | deadc299 |
| 9   | How do duplicate `TPE1` frames project?                                     | Two `TPE1` frames (`First`, `Second`); read `artist()` and `properties()`                                                                  | `artist() == "First"` (first frame only); `properties()["ARTIST"] == ["First","Second"]` (both appended).                                                                                                                                                                                                             | `probeId3DuplicateTpe1`          | deadc299 |
| 10  | What does a two-value `ARTIST` write create?                                | `setProperties({ARTIST:["A","B"]})`                                                                                                        | One `TPE1` frame with two values; `artist()` returns `"A / B"`.                                                                                                                                                                                                                                                       | `probeId3DuplicateTpe1`          | deadc299 |
| 11  | Does `TXXX:ARTIST` participate in the projections?                          | Fixture `TPE1` + `TXXX` described `ARTIST`; read accessors, then `removeFrames("TPE1")`, then `setProperties({})`                          | `artist()` ignores `TXXX:ARTIST`; `properties()["ARTIST"] == ["Tpe1 Artist","Txxx Artist"]`. After removing `TPE1`, `artist()` is empty but `properties()` still reports `["Txxx Artist"]`; `setProperties({})` removes the `TXXX` frame too.                                                                         | `probeId3TxxxArtist`             | deadc299 |
| 12  | How do `COMM` descriptions project?                                         | Four `COMM` frames: bare, description `COMMENT`, description `comment`, description `iTunNORM`                                             | `comment() == "bare text"` (bare frame preferred); `properties()["COMMENT"] == ["bare text","upper","lower"]`; `properties()["COMMENT:ITUNNORM"] == ["norm"]`. Without the bare frame, `comment()` falls back to the first frame (`"upper"`).                                                                         | `probeId3CommDescriptions`       | deadc299 |
| 13  | What does a `COMMENT` write do to described frames?                         | `setProperties({COMMENT:["new"]})`                                                                                                         | All projecting `COMM` frames are replaced by one bare `COMM` frame with empty description and text `new`; the `iTunNORM` frame is deleted. Descriptions are lost.                                                                                                                                                     | `probeId3CommDescriptions`       | deadc299 |
| 14  | Which frame does the factory create for empty vs multi values?              | `ID3v2::FrameFactory::createFrameForProperty("COMMENT", values)`                                                                           | `[""]` → a `CommentsFrame` (frame ID `COMM`, empty description); `["a","b"]` → a `UserTextIdentificationFrame` (`TXXX` described `COMMENT`).                                                                                                                                                                          | `probeId3FactoryEmptyVsNonempty` | deadc299 |
| 15  | Does an explicit empty value create or remove a frame?                      | `setProperties({ARTIST:[""]})`, then `setProperties({})`                                                                                   | The empty value creates one `TPE1` frame whose render is 11 bytes (10-byte header + encoding byte); `artist()` is empty and `properties()["ARTIST"]` is an empty value list. An absent key removes the frame entirely.                                                                                                | `probeId3FactoryEmptyVsNonempty` | deadc299 |
| 16  | Does per-ID INFO write/remove touch other INFO entries?                     | `removeField("ICRD")`; `setFieldText("IART","Artist X")`; save (`Info`)                                                                    | 6 fields → 5; `INAM`, `ICMT`, `IPRT`, `ICMS` are unchanged.                                                                                                                                                                                                                                                           | `probeInfoPerId`                 | deadc299 |
| 17  | What does `Info::Tag::setProperties` remove?                                | `setProperties({TITLE:["New"]})` on `INAM/IART/ICRD/IPRT/ICMS`                                                                             | `INAM` is `New`; mapped siblings `IART`, `ICRD`, `IPRT` are removed; unmapped `ICMS` survives.                                                                                                                                                                                                                        | `probeInfoSetProperties`         | deadc299 |
| 18  | What does file-level WAV `setProperties` write?                             | `RIFF::WAV::File::setProperties({ALBUM:["Album"]})`; save (`AllTags`)                                                                      | Writes **both** the INFO tag and the ID3v2 tag with replacement semantics: `IPRD=Album`, INFO `INAM`/`IART` gone, `TPE1` gone, `TALB` written.                                                                                                                                                                        | `probeInfoSetProperties`         | deadc299 |
| 19  | Does `WM/Year` map to `DATE`?                                               | `setAttribute("WM/Year", ASF::Attribute("2020"))`; read `properties()`/`year()`                                                            | `properties()["DATE"] == ["2020"]`; `year() == 2020`.                                                                                                                                                                                                                                                                 | `probeAsfYearMapping`            | deadc299 |
| 20  | What is the difference between property removal and scalar `setYear(0)`?    | `removeItem("WM/Year")` vs `setYear(0)` vs `setProperties({})`                                                                             | `removeItem` and `setProperties({})` remove the attribute (`properties()` has no `DATE`, `year()==0`). `setYear(0)` keeps the attribute with the literal string `"0"`: `properties()["DATE"] == ["0"]` while `year() == 0`.                                                                                           | `probeAsfRemoveVsZero`           | deadc299 |
| 21  | Does a normal year write use `WM/Year`?                                     | `setYear(2021)`; save; reparse                                                                                                             | `WM/Year` attribute present; `DATE == ["2021"]`; `year() == 2021`.                                                                                                                                                                                                                                                    | `probeAsfYearMapping`            | deadc299 |
| 22  | Does property replacement preserve UID-targeted Matroska titles?            | `setProperties({TITLE:["New Global"]})` with a global `TITLE` and a track-UID-42 `TITLE`                                                   | UID-42 `TITLE` survives; the global title is replaced; 2 simple tags; `title() == "New Global"`.                                                                                                                                                                                                                      | `probeMatroskaUidTitle`          | deadc299 |
| 23  | Does the scalar title setter preserve UID-targeted Matroska titles?         | `setTitle("New Track Title")` on the same fixture                                                                                          | The UID-42 `TITLE` is **removed** (name + target-type match); the untouched global `TITLE` remains and still answers `title()` as `"Global Title"`; `properties()["TITLE"] == ["Global Title","New Track Title"]`.                                                                                                    | `probeMatroskaScalarTitle`       | deadc299 |
| 24  | Does a save with no on-disk Xiph block run the duplicate pass?              | Hand-built FLAC (rendered ID3v2 `TPE1`+`COMM:iTunNORM`, no Xiph block); `setProperties({TITLE:["Keep"]})`; save                            | `Tag::duplicate` copies the written `TITLE` and the **untouched** ID3v2 `ARTIST` into Xiph, and turns the described `COMM:iTunNORM` text into a plain Xiph `COMMENT`. After the save `TagUnion::properties()` reads from Xiph, so `COMMENT` now projects as `["00000NORM"]`. The ID3v2 frames stay physically intact. | `probeFlacNoXiphDuplicate`       | deadc299 |
| 25  | Does a post-save re-clear of the leaked key stick?                          | Reopen the result of row 24; `xiphComment(false)->removeFields("COMMENT")`; save                                                           | The second save does not refill `COMMENT` (`hasXiphComment()` is now true, so no duplicate runs); `TITLE` and the copied `ARTIST` survive; the ID3v2 `COMM` frame is still physically present.                                                                                                                        | `probeFlacNoXiphDuplicate`       | deadc299 |
| 26  | Does an existing Xiph block prevent the duplicate and the leak?             | FLAC with an on-disk Xiph block; add ID3v2 `COMM:iTunNORM`; `setProperties({TITLE:["Xiph Title 2"]})`; save                                | No duplicate runs: Xiph has no `COMMENT`; the ID3v2 `COMM` frame is untouched; the Xiph title is updated.                                                                                                                                                                                                             | `probeFlacExistingXiph`          | deadc299 |
| 27  | What does the ID3v1 renderer do with a 30-byte v1.0 comment?                | Unrelated ID3v2 title write; `save(AllTags, StripNone, v4, DoNotDuplicate)`                                                                | The ID3v1 block is rendered as the v1.1 layout: first 28 comment bytes, then `0x00`, then track byte `0x00`. The ID3v1 title is untouched; reparse yields a 28-byte comment and track 0 (the string stops at the first NUL).                                                                                          | `probeId3v1Comment30`            | deadc299 |
| 28  | Does a true v1.1 track survive the same save?                               | Fixture `comment28 + 0x00 + 0x05`; unrelated ID3v2 write; save                                                                             | The rendered block keeps `0x00` at comment byte 28 and track `0x05`; reparse returns track 5 and the 28-byte comment.                                                                                                                                                                                                 | `probeId3v1Comment30`            | deadc299 |

## Consequences for the write-intent plan

The probes confirm Tasks 2–5's direction and sharpen four points. Task 5's
FLAC workaround was amended in `.claude/plans/2026-12-12-write-intent.md`
(not committed; the plan is local).

1. **`APE::Tag::setProperties` cannot be the mutation primitive.** It
   converts `TRACKNUMBER`→`TRACK` and `DATE`→`YEAR` before the removal pass,
   so it deletes literal legacy-named items (rows 4–5), and a text write over
   a binary item silently drops the payload (row 6). Task 3's targeted
   mutation and collision preflight are required.
2. **`ID3v2::Tag::setProperties` is a full replacement.** It deletes every
   frame not represented in the new map (row 8), including `TXXX:iTunNORM` and
   described `COMM` frames. Task 2's targeted removal must not use it.
3. **`COMMENT` is order-sensitive and description-losing.** Multiple `COMM`
   frames project to one `COMMENT` value list in frame order (row 12), while
   `comment()` prefers the bare frame and otherwise returns the first frame's
   text. A typed write via the factory creates a _bare_ frame (row 13), so
   descriptions are lost — the delta must choose matching frames by the same
   projection rules Task 2 specifies.
4. **The FLAC duplicate pass is broader than "refill a cleared key".** It
   runs on any save with no on-disk Xiph block, copies untouched basic fields
   into Xiph, and leaks a described `COMM` as a plain `COMMENT` even when
   `COMMENT` was never written (row 24). Post-save re-clearing must remove
   keys absent from the intended basic snapshot, not only declared clears,
   and must keep the duplicate's copies of untouched basic keys or
   `properties()` loses them once Xiph shadows ID3v2 (row 25).
