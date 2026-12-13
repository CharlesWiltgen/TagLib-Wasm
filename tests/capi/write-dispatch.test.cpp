// Contract tests for the native write-intent dispatcher
// (src/capi/taglib_delta_dispatch.cpp).
//
// Each test builds a TagLib-written fixture, renders it to bytes, reparses it,
// applies a Delta through apply_delta(), saves through the same explicit save
// call the public path will use, and reparses again. Assertions are per-tag
// physical payloads, never whole-file equality: the point is that a title-only
// write leaves every other tag's values byte-for-byte intact.
//
// The FLAC no-Xiph test exercises the save-path ordering in the harness
// (record -> apply -> save -> reopen -> reconcile -> save), not in the public
// save path, which is not cut over until Tasks 7-8.
//
// Build and run: bash tests/run-write-delta.sh

#include "taglib_asf_properties.h"
#include "taglib_delta_dispatch.h"
#include "taglib_matroska_delta.h"

#include <apeitem.h>
#include <apetag.h>
#include <asfattribute.h>
#include <asffile.h>
#include <asftag.h>
#include <commentsframe.h>
#include <dsdifffile.h>
#include <flacfile.h>
#include <id3v1tag.h>
#include <id3v2tag.h>
#include <matroskafile.h>
#include <matroskasimpletag.h>
#include <matroskatag.h>
#include <mp4file.h>
#include <mpegfile.h>
#include <tbytevector.h>
#include <tbytevectorstream.h>
#include <textidentificationframe.h>
#include <tpropertymap.h>
#include <trueaudiofile.h>
#include <wavfile.h>
#include <xiphcomment.h>

#include <cstdio>
#include <functional>
#include <initializer_list>
#include <string>

using taglib_wasm::ApplyResult;
using taglib_wasm::Delta;
using taglib_wasm::DeltaError;
using taglib_wasm::FlacNoXiphState;
using taglib_wasm::KeyDelta;
using taglib_wasm::PairSlotKind;
using taglib_wasm::TagKind;

namespace {

int g_failures = 0;
std::string g_test;

void check(bool condition, const std::string &what)
{
  if(!condition) {
    std::printf("FAIL [%s] %s\n", g_test.c_str(), what.c_str());
    ++g_failures;
  }
}

bool equals(const TagLib::StringList &actual,
            std::initializer_list<const char *> expected)
{
  if(actual.size() != expected.size())
    return false;
  unsigned int i = 0;
  for(const char *value : expected) {
    if(actual[i] != TagLib::String(value))
      return false;
    ++i;
  }
  return true;
}

// --- fixtures ---------------------------------------------------------------

TagLib::ByteVector mpegAudio()
{
  // Three MPEG-1 Layer III frames, 128 kbps, 44.1 kHz: 144 * 128000 / 44100.
  TagLib::ByteVector frame(417, '\0');
  frame[0] = static_cast<char>(0xFF);
  frame[1] = static_cast<char>(0xFB);
  frame[2] = static_cast<char>(0x90);
  frame[3] = '\0';
  TagLib::ByteVector audio;
  for(int i = 0; i < 3; ++i)
    audio.append(frame);
  return audio;
}

TagLib::ByteVector flacAudio()
{
  TagLib::ByteVector data("fLaC");
  data.append(static_cast<char>(0x80));  // last block + STREAMINFO
  data.append(TagLib::ByteVector("\x00\x00\x22", 3));
  TagLib::ByteVector info(34, '\0');
  info[0] = 0x10;
  info[1] = 0x00;
  info[2] = 0x10;
  info[3] = 0x00;
  constexpr unsigned long long packed =
    (44100ULL << 44) | (1ULL << 41) | (15ULL << 36);
  for(int i = 0; i < 8; ++i)
    info[10 + i] = static_cast<char>((packed >> (56 - 8 * i)) & 0xFF);
  data.append(info);
  return data;
}

TagLib::ByteVector asfAudio()
{
  const TagLib::ByteVector headerGuid(
    "\x30\x26\xB2\x75\x8E\x66\xCF\x11\xA6\xD9\x00\xAA\x00\x62\xCE\x6C", 16);
  const TagLib::ByteVector filePropertiesGuid(
    "\xA1\xDC\xAB\x8C\x47\xA9\xCF\x11\x8E\xE4\x00\xC0\x0C\x20\x53\x65", 16);
  const TagLib::ByteVector streamPropertiesGuid(
    "\x91\x07\xDC\xB7\xB7\xA9\xCF\x11\x8E\xE6\x00\xC0\x0C\x20\x53\x65", 16);

  TagLib::ByteVector data(headerGuid);
  data.append(TagLib::ByteVector::fromLongLong(30 + 88 + 94, false));
  data.append(TagLib::ByteVector::fromUInt(2, false));
  data.append(TagLib::ByteVector("\x01\x02", 2));
  data.append(filePropertiesGuid);
  data.append(TagLib::ByteVector::fromLongLong(88, false));
  data.append(TagLib::ByteVector(64, '\0'));
  data.append(streamPropertiesGuid);
  data.append(TagLib::ByteVector::fromLongLong(94, false));
  data.append(TagLib::ByteVector(70, '\0'));
  return data;
}

TagLib::ByteVector matroskaAudio()
{
  TagLib::ByteVector data("\x1A\x45\xDF\xA3", 4);
  data.append(TagLib::ByteVector("\x80", 1));
  data.append(TagLib::ByteVector("\x18\x53\x80\x67", 4));
  data.append(TagLib::ByteVector("\x01\xFF\xFF\xFF\xFF\xFF\xFF\xFF", 8));
  return data;
}

// A format the dispatcher excludes reads only the file type; the constructor
// never validates the payload with readProperties=false.
TagLib::ByteVector placeholderAudio()
{
  return TagLib::ByteVector("TAGLIB-WRITE-DELTA", 18);
}

TagLib::ByteVector makeMpegAllTags(
  const std::function<void(TagLib::MPEG::File *)> &build)
{
  TagLib::ByteVectorStream stream(mpegAudio());
  {
    TagLib::MPEG::File file(&stream, false);
    build(&file);
    file.save(TagLib::MPEG::File::AllTags, TagLib::File::StripNone,
              TagLib::ID3v2::v4, TagLib::File::DoNotDuplicate);
  }
  return *stream.data();
}

TagLib::ID3v2::TextIdentificationFrame *textFrame(
  const char *id, std::initializer_list<const char *> values)
{
  auto *frame = new TagLib::ID3v2::TextIdentificationFrame(
    TagLib::ByteVector(id), TagLib::String::UTF8);
  TagLib::StringList list;
  for(const char *value : values)
    list.append(TagLib::String(value));
  frame->setText(list);
  return frame;
}

TagLib::ID3v2::CommentsFrame *commentFrame(const char *description,
                                           const char *value)
{
  auto *frame = new TagLib::ID3v2::CommentsFrame(TagLib::String::UTF8);
  frame->setDescription(TagLib::String(description));
  frame->setText(TagLib::String(value));
  return frame;
}

TagLib::ByteVector flacWithHandRenderedId3v2(
  const std::function<void(TagLib::ID3v2::Tag *)> &build)
{
  // TagLib always writes a VorbisComment block on save, so a fixture that must
  // have an embedded ID3v2 tag and no Xiph comment is assembled by hand:
  // render the tag in memory and prepend it to a bare FLAC stream.
  TagLib::ID3v2::Tag tag;
  build(&tag);
  TagLib::ByteVector data = tag.render();
  data.append(flacAudio());
  return data;
}

TagLib::ByteVector makeTtaWithTags()
{
  TagLib::ByteVectorStream stream(placeholderAudio());
  {
    TagLib::TrueAudio::File file(&stream, false);
    file.ID3v2Tag(true)->setTitle("Old Title");
    file.ID3v2Tag(true)->setArtist("Old Artist");
    file.ID3v1Tag(true)->setTitle("Old Title");
    file.ID3v1Tag(true)->setArtist("Old Artist");
    file.save();
  }
  return *stream.data();
}

TagLib::ByteVector asfWithTitle()
{
  TagLib::ByteVectorStream stream(asfAudio());
  {
    TagLib::ASF::File file(&stream, false);
    file.tag()->setTitle("Original");
    file.save();
  }
  return *stream.data();
}

// --- delta helpers ----------------------------------------------------------

KeyDelta writeEntry(const char *key,
                    std::initializer_list<const char *> values)
{
  KeyDelta entry{TagKind::Other, TagLib::String(key), TagLib::StringList(),
                 false};
  for(const char *value : values)
    entry.values.append(TagLib::String(value));
  return entry;
}

Delta deltaOf(std::initializer_list<KeyDelta> entries)
{
  Delta delta;
  for(const KeyDelta &entry : entries)
    delta.entries.push_back(entry);
  return delta;
}

TagLib::ByteVector mpegId3v2FrameBytes(const TagLib::ByteVector &fixture,
                                       const char *frameID)
{
  TagLib::ByteVectorStream stream(fixture);
  TagLib::MPEG::File file(&stream, false);
  TagLib::ID3v2::Tag *tag = file.ID3v2Tag(false);
  if(!tag || tag->frameList(frameID).isEmpty())
    return TagLib::ByteVector();
  return tag->frameList(frameID).front()->render();
}

struct Outcome {
  ApplyResult result;
  TagLib::ByteVector bytes;
};

Outcome applyAndSaveMpeg(const TagLib::ByteVector &fixture, const Delta &delta)
{
  TagLib::ByteVectorStream stream(fixture);
  Outcome outcome;
  {
    TagLib::MPEG::File file(&stream, false);
    outcome.result = taglib_wasm::apply_delta(&file, delta);
    if(outcome.result.error.kind == DeltaError::None)
      file.save(TagLib::MPEG::File::AllTags, TagLib::File::StripNone,
                TagLib::ID3v2::v4, TagLib::File::DoNotDuplicate);
  }
  outcome.bytes = *stream.data();
  return outcome;
}

// --- tests ------------------------------------------------------------------

void testTitleOnlyPreservesSecondaryTags()
{
  const TagLib::ByteVector cover("\x01\x02\x00\xFE", 4);
  const TagLib::ByteVector fixture = makeMpegAllTags([&](TagLib::MPEG::File *file) {
    TagLib::ID3v2::Tag *v2 = file->ID3v2Tag(true);
    v2->setTitle("Old Title");
    v2->setArtist("Alice");
    file->ID3v1Tag(true)->setTitle("Old Title");
    file->ID3v1Tag(true)->setArtist("Carol");
    TagLib::APE::Tag *ape = file->APETag(true);
    ape->setItem("ARTIST",
                 TagLib::APE::Item("ARTIST",
                                   TagLib::StringList{"Bob", "Bea"}));
    ape->setItem("CUSTOM", TagLib::APE::Item("CUSTOM", cover, true));
  });

  const TagLib::ByteVector tpe1Before = mpegId3v2FrameBytes(fixture, "TPE1");
  check(!tpe1Before.isEmpty(), "the fixture has a rendered TPE1 frame");

  const Outcome outcome = applyAndSaveMpeg(
    fixture, deltaOf({writeEntry("TITLE", {"New Title"})}));
  check(outcome.result.error.kind == DeltaError::None,
        "the title-only delta is clean");
  check(outcome.result.applied.any, "the delta applied something");
  check(outcome.result.applied.apeDirty, "the APE tag is marked dirty");
  check(outcome.result.applied.id3v1Dirty, "the ID3v1 tag is marked dirty");

  TagLib::ByteVectorStream stream(outcome.bytes);
  TagLib::MPEG::File file(&stream, false);
  TagLib::ID3v2::Tag *v2 = file.ID3v2Tag(false);
  TagLib::APE::Tag *ape = file.APETag(false);
  TagLib::ID3v1::Tag *v1 = file.ID3v1Tag(false);
  check(v2 != nullptr, "result has an ID3v2 tag");
  check(ape != nullptr, "result has an APEv2 tag");
  check(v1 != nullptr, "result has an ID3v1 tag");
  if(!v2 || !ape || !v1)
    return;

  check(v2->title() == "New Title", "ID3v2 TITLE reports the delta value");
  check(v2->artist() == "Alice", "ID3v2 ARTIST is untouched");
  check(v2->frameList().size() == 2,
        "the ID3v2 frame set is TIT2 + TPE1, nothing fabricated");
  check(v2->frameList("TPE1").size() == 1,
        "the unrelated TPE1 frame still exists exactly once");
  if(v2->frameList("TPE1").size() == 1) {
    check(v2->frameList("TPE1").front()->render() == tpe1Before,
          "TPE1 renders byte-identically to the original");
  }

  check(ape->title() == "New Title", "APEv2 TITLE reports the delta value");
  check(equals(ape->itemListMap().value("ARTIST").values(), {"Bob", "Bea"}),
        "both APEv2 ARTIST values survive in one item");
  check(ape->itemListMap().size() == 3,
        "the APE tag still holds ARTIST, TITLE and CUSTOM only");
  const TagLib::APE::Item custom = ape->itemListMap().value("CUSTOM");
  check(custom.type() == TagLib::APE::Item::Binary,
        "the unrelated CUSTOM item is still Binary");
  check(custom.binaryData() == cover,
        "the unrelated CUSTOM payload is byte-identical");

  check(v1->title() == "New Title", "ID3v1 TITLE reports the delta value");
  check(v1->artist() == "Carol", "ID3v1 ARTIST is untouched");
}

void testPreflightCollisionDoesNotMutateEarlierTag()
{
  const TagLib::ByteVector payload("\xDE\xAD\xBE\xEF", 4);
  const TagLib::ByteVector fixture = makeMpegAllTags([&](TagLib::MPEG::File *file) {
    TagLib::ID3v2::Tag *v2 = file->ID3v2Tag(true);
    v2->setTitle("Old Title");
    v2->setArtist("Alice");
    file->APETag(true)->setItem(
      "ARTIST", TagLib::APE::Item("ARTIST", payload, true));
  });

  TagLib::ByteVectorStream stream(fixture);
  TagLib::MPEG::File file(&stream, false);
  const TagLib::ByteVector before = *stream.data();

  // No ID3v1 tag on disk, so the APE ARTIST collision is the last affected
  // physical entry: a preflight that skips the last tag would miss it.
  const Delta delta =
    deltaOf({writeEntry("TITLE", {"New Title"}),
             writeEntry("ARTIST", {"New Artist"})});
  const ApplyResult result = taglib_wasm::apply_delta(&file, delta);

  check(result.error.kind == DeltaError::BinaryCollision,
        "the later APE binary collision is reported");
  check(result.error.tag == TagKind::Ape, "the error names the APE tag");
  check(result.error.key == TagLib::String("ARTIST"),
        "the error names ARTIST");
  check(!result.applied.any, "no entry was applied");
  check(!result.applied.apeDirty, "APE is not marked dirty on error");
  check(!result.applied.id3v1Dirty, "ID3v1 is not marked dirty on error");

  TagLib::ID3v2::Tag *v2 = file.ID3v2Tag(false);
  check(v2 != nullptr, "the fixture has an in-memory ID3v2 tag");
  if(v2) {
    check(v2->title() == "Old Title",
          "the earlier ID3v2 TITLE is untouched on error");
    check(v2->artist() == "Alice",
          "the earlier ID3v2 ARTIST is untouched on error");
  }
  TagLib::APE::Tag *ape = file.APETag(false);
  check(ape != nullptr, "the fixture has an APE tag");
  if(ape) {
    const TagLib::APE::Item artist = ape->itemListMap().value("ARTIST");
    check(artist.type() == TagLib::APE::Item::Binary,
          "the colliding ARTIST is still Binary");
    check(artist.binaryData() == payload,
          "the colliding ARTIST payload is intact");
  }
  check(*stream.data() == before, "the stream bytes are untouched");
}

void testNonbasicKeyRoutesToPrimaryOnly()
{
  const TagLib::ByteVector fixture = makeMpegAllTags([](TagLib::MPEG::File *file) {
    file->ID3v2Tag(true)->setTitle("Title");
    file->ID3v2Tag(true)->setArtist("Alice");
    file->ID3v1Tag(true)->setArtist("Carol");
    file->APETag(true)->addValue("ARTIST", "Bob", true);
  });

  const Outcome outcome = applyAndSaveMpeg(
    fixture, deltaOf({writeEntry("CATALOGNUMBER", {"cat-1"})}));
  check(outcome.result.error.kind == DeltaError::None,
        "the nonbasic delta is clean");
  check(outcome.result.applied.any, "the nonbasic delta applied");
  check(!outcome.result.applied.apeDirty,
        "a nonbasic key never touches APEv2");
  check(!outcome.result.applied.id3v1Dirty,
        "a nonbasic key never touches ID3v1");

  TagLib::ByteVectorStream stream(outcome.bytes);
  TagLib::MPEG::File file(&stream, false);
  TagLib::ID3v2::Tag *v2 = file.ID3v2Tag(false);
  TagLib::APE::Tag *ape = file.APETag(false);
  TagLib::ID3v1::Tag *v1 = file.ID3v1Tag(false);
  check(v2 != nullptr, "result has an ID3v2 tag");
  if(v2) {
    check(equals(v2->properties().value("CATALOGNUMBER"), {"cat-1"}),
          "the nonbasic key lands on the primary ID3v2 tag");
  }
  check(ape != nullptr, "result has an APE tag");
  if(ape) {
    check(!ape->itemListMap().contains("CATALOGNUMBER"),
          "the secondary APE tag gained no frame");
    check(equals(ape->itemListMap().value("ARTIST").values(), {"Bob"}),
          "the secondary APE ARTIST is untouched");
  }
  check(v1 != nullptr, "result has an ID3v1 tag");
  if(v1)
    check(v1->artist() == "Carol", "the secondary ID3v1 is untouched");
}

void testTrueAudioTargetsId3v2AndId3v1()
{
  const TagLib::ByteVector fixture = makeTtaWithTags();
  const Delta delta = deltaOf({writeEntry("TITLE", {"New Title"})});

  TagLib::ByteVectorStream stream(fixture);
  ApplyResult result;
  {
    TagLib::TrueAudio::File file(&stream, false);
    result = taglib_wasm::apply_delta(&file, delta);
    check(result.error.kind == DeltaError::None,
          "the TrueAudio title delta is clean");
    check(result.applied.any, "the delta applied");
    check(result.applied.id3v1Dirty, "ID3v1 is marked dirty");
    check(!result.applied.apeDirty, "TrueAudio has no APE owner");
    file.save();
  }

  TagLib::ByteVectorStream reparsed(*stream.data());
  TagLib::TrueAudio::File file(&reparsed, false);
  TagLib::ID3v2::Tag *v2 = file.ID3v2Tag(false);
  TagLib::ID3v1::Tag *v1 = file.ID3v1Tag(false);
  check(v2 != nullptr, "result has an ID3v2 tag");
  check(v1 != nullptr, "result has an ID3v1 tag");
  if(v2) {
    check(v2->title() == "New Title", "ID3v2 TITLE carries the delta");
    check(v2->artist() == "Old Artist", "ID3v2 ARTIST is untouched");
  }
  if(v1) {
    check(v1->title() == "New Title", "ID3v1 TITLE carries the delta");
    check(v1->artist() == "Old Artist", "ID3v1 ARTIST is untouched");
  }
}

void testExcludedFormatsReturnNoWritableOwner()
{
  const TagLib::ByteVector fixture = asfWithTitle();
  TagLib::ByteVectorStream stream(fixture);
  TagLib::ASF::File file(&stream, false);
  const TagLib::PropertyMap propertiesBefore = file.properties();
  const TagLib::ByteVector bytesBefore = *stream.data();

  const ApplyResult result = taglib_wasm::apply_delta(
    &file, deltaOf({writeEntry("TITLE", {"New"})}));
  check(result.error.kind == DeltaError::NoWritableOwner,
        "ASF reports NoWritableOwner");
  check(result.error.key == TagLib::String("TITLE"),
        "the error names the logical key");
  check(!result.applied.any, "nothing is applied");
  check(file.tag()->title() == "Original", "the ASF title is unchanged");
  check(file.properties() == propertiesBefore,
        "the ASF properties are unchanged");
  check(*stream.data() == bytesBefore, "the ASF bytes are unchanged");

  // ASF and Matroska are single-tag formats applied by apply_single_tag_delta
  // (not this union dispatcher), and MP4 has its own written-fields primitive;
  // assert the union dispatcher reports each without touching the stream.
  const auto checkExcluded = [](const char *format,
                                const TagLib::ByteVector &bytes,
                                auto makeFile) {
    TagLib::ByteVectorStream excludedStream(bytes);
    auto excluded = makeFile(&excludedStream);
    const TagLib::ByteVector before = *excludedStream.data();
    const ApplyResult excludedResult = taglib_wasm::apply_delta(
      &excluded, deltaOf({writeEntry("TITLE", {"New"})}));
    check(excludedResult.error.kind == DeltaError::NoWritableOwner,
          std::string(format) + " reports NoWritableOwner");
    check(!excludedResult.applied.any,
          std::string(format) + " applies nothing");
    check(*excludedStream.data() == before,
          std::string(format) + " bytes are unchanged");
  };
  checkExcluded("Matroska", matroskaAudio(), [](TagLib::ByteVectorStream *s) {
    return TagLib::Matroska::File(s, false);
  });
  checkExcluded("MP4", placeholderAudio(), [](TagLib::ByteVectorStream *s) {
    return TagLib::MP4::File(s, false);
  });
}

void testFlacNoXiphReconciliation()
{
  const TagLib::ByteVector fixture = flacWithHandRenderedId3v2([](TagLib::ID3v2::Tag *tag) {
    tag->addFrame(textFrame("TPE1", {"Id3 Artist"}));
    tag->addFrame(commentFrame("iTunNORM", "00000NORM"));
  });
  const Delta delta = deltaOf({writeEntry("TITLE", {"Keep"})});

  TagLib::ByteVectorStream stream(fixture);
  FlacNoXiphState state;
  {
    TagLib::FLAC::File file(&stream, false);
    check(!file.hasXiphComment(), "the fixture has no on-disk Xiph block");
    state = taglib_wasm::record_flac_no_xiph(&file, delta);
    check(!state.hadXiph, "the state records the missing Xiph block");
    check(state.pre_save_basics.contains("ARTIST"),
          "the pre-save snapshot carries the untouched ID3v2 ARTIST");
    check(!state.pre_save_basics.contains("COMMENT"),
          "the described COMM does not project as a basic COMMENT");
    check(state.intended_basics.contains("TITLE"),
          "the intended snapshot carries the delta TITLE");
    check(!state.intended_basics.contains("COMMENT"),
          "the intended snapshot has no COMMENT");

    const ApplyResult result = taglib_wasm::apply_delta(&file, delta);
    check(result.error.kind == DeltaError::None,
          "the FLAC title delta is clean");
    check(file.save(), "the first FLAC save succeeds");
  }

  TagLib::ByteVectorStream reparsedStream(*stream.data());
  {
    TagLib::FLAC::File reparsed(&reparsedStream, false);
    check(reparsed.hasXiphComment(),
          "the first save creates the Xiph block via the duplicate pass");
    check(taglib_wasm::reconcile_flac_no_xiph(&reparsed, state),
          "the reconciliation save succeeds");
  }

  TagLib::ByteVectorStream finalStream(*reparsedStream.data());
  TagLib::FLAC::File finalFile(&finalStream, false);
  TagLib::Ogg::XiphComment *xiph = finalFile.xiphComment(false);
  check(xiph != nullptr, "the result has a Xiph comment");
  if(xiph) {
    check(equals(xiph->properties().value("TITLE"), {"Keep"}),
          "the written TITLE survives in Xiph");
    check(equals(xiph->properties().value("ARTIST"), {"Id3 Artist"}),
          "the duplicated untouched ARTIST stays readable in Xiph");
    check(!xiph->properties().contains("COMMENT"),
          "the described COMM did not become a plain Xiph COMMENT");
  }
  check(equals(finalFile.properties().value("TITLE"), {"Keep"}),
        "the read projection reports the written TITLE");
  check(equals(finalFile.properties().value("ARTIST"), {"Id3 Artist"}),
        "the read projection still reports the untouched ARTIST");
  check(!finalFile.properties().contains("COMMENT"),
        "the read projection has no leaked COMMENT");
  TagLib::ID3v2::Tag *v2 = finalFile.ID3v2Tag(false);
  check(v2 != nullptr, "the embedded ID3v2 tag survives");
  if(v2) {
    check(v2->frameList("COMM").size() == 1,
          "the described COMM frame is physically intact");
    if(v2->frameList("COMM").size() == 1) {
      auto *comm =
        dynamic_cast<TagLib::ID3v2::CommentsFrame *>(v2->frameList("COMM").front());
      check(comm != nullptr && comm->text() == "00000NORM",
            "the described frame keeps its iTunNORM payload");
    }
    check(v2->frameList("TPE1").size() == 1,
          "the untouched TPE1 frame is physically intact");
  }
}

// Plan §D row 2/8: a total-only pair write is owner-local. Each owner keeps
// its own numerator, APE keeps BOTH distinct physical keys (TRACK and a
// literal TRACKNUMBER item), and ID3v1 -- which has no total representation --
// is not touched at all (its 128-byte block stays byte-identical).
void testTotalOnlyPairWritePreservesOwners()
{
  const TagLib::ByteVector fixture =
    makeMpegAllTags([](TagLib::MPEG::File *file) {
      file->ID3v2Tag(true)->addFrame(textFrame("TRCK", {"3/12"}));
      TagLib::APE::Tag *ape = file->APETag(true);
      ape->setItem("TRACK",
                   TagLib::APE::Item("TRACK", TagLib::StringList{"7"}));
      ape->setItem(
        "TRACKNUMBER",
        TagLib::APE::Item("TRACKNUMBER", TagLib::StringList{"4"}));
      file->ID3v1Tag(true)->setTrack(9);
    });
  check(fixture.size() > 128, "the fixture has a trailing ID3v1 block");
  const TagLib::ByteVector id3v1Before =
    fixture.mid(fixture.size() - 128, 128);

  taglib_wasm::Delta delta;
  delta.pair_intent.track.total.kind = PairSlotKind::Values;
  delta.pair_intent.track.total.values = TagLib::StringList("15");
  delta.pair_intent.track.total.seq = 1;

  TagLib::ByteVectorStream stream(fixture);
  ApplyResult result;
  {
    TagLib::MPEG::File file(&stream, false);
    const DeltaError planned = taglib_wasm::plan_pairs(&file, delta);
    check(planned.kind == DeltaError::None,
          "the total-only pair plan is clean");
    result = taglib_wasm::apply_delta(&file, delta);
    check(result.error.kind == DeltaError::None,
          "the total-only pair delta is clean");
    check(result.applied.any, "the pair total applied");
    check(result.applied.apeDirty, "the APE total is marked dirty");
    check(!result.applied.id3v1Dirty,
          "a total-only write never mutates ID3v1");
    check(file.save(TagLib::MPEG::File::AllTags, TagLib::File::StripNone,
                    TagLib::ID3v2::v4, TagLib::File::DoNotDuplicate),
          "the total-only save succeeds");
  }

  TagLib::ByteVectorStream reparsed(*stream.data());
  TagLib::MPEG::File file(&reparsed, false);
  TagLib::ID3v2::Tag *v2 = file.ID3v2Tag(false);
  TagLib::APE::Tag *ape = file.APETag(false);
  TagLib::ID3v1::Tag *v1 = file.ID3v1Tag(false);
  check(v2 != nullptr, "result has an ID3v2 tag");
  if(v2) {
    TagLib::ID3v2::Frame *trck = v2->frameList("TRCK").isEmpty()
                                   ? nullptr
                                   : v2->frameList("TRCK").front();
    auto *text =
      dynamic_cast<TagLib::ID3v2::TextIdentificationFrame *>(trck);
    check(text != nullptr, "the result has a TRCK text frame");
    if(text) {
      check(text->toString() == "3/15",
            "ID3v2 keeps its own numerator and takes the new total");
    }
  }
  check(ape != nullptr, "result has an APE tag");
  if(ape) {
    check(equals(ape->itemListMap().value("TRACK").values(), {"7"}),
          "APE TRACK keeps its own numerator under its physical key");
    check(equals(ape->itemListMap().value("TRACKNUMBER").values(), {"4"}),
          "the literal TRACKNUMBER item is a distinct physical key");
    check(equals(ape->itemListMap().value("TRACKTOTAL").values(), {"15"}),
          "the independent APE total is written");
  }
  check(v1 != nullptr, "result has an ID3v1 tag");
  if(v1)
    check(v1->track() == 9, "the ID3v1 track byte is untouched");
  check(reparsed.data()->mid(reparsed.data()->size() - 128, 128) ==
          id3v1Before,
        "the trailing ID3v1 block is byte-identical");
}

// write-intent review #8 (second review round): a basic-field delta on ASF
// must mutate exactly that field through the PRODUCTION dispatcher. The old
// guard used WM/ArtistName, which is not in the pinned translation table, so a
// replace-style regression could not have failed it. WM/AlbumTitle IS
// translated (to ALBUM): the replace path erases it and recreates it without
// its language/stream ownership.
void testAsfBasicDeltaKeepsAttributeQualifiers()
{
  // Build a real ASF file carrying a qualified, translated album attribute.
  TagLib::ByteVectorStream built(asfAudio());
  {
    TagLib::ASF::File file(&built, false);
    TagLib::ASF::AttributeList albums;
    TagLib::ASF::Attribute album(TagLib::String("Old Album"));
    album.setLanguage(5);
    album.setStream(3);
    albums.append(album);
    file.tag()->setAttribute("WM/AlbumTitle", albums);
    file.tag()->setTitle("Original");
    file.save();
  }

  TagLib::ByteVectorStream stream(*built.data());
  {
    TagLib::ASF::File file(&stream, false);
    const Delta delta = deltaOf({writeEntry("TITLE", {"New Title"})});
    const ApplyResult result =
      taglib_wasm::apply_single_tag_delta(&file, delta);
    check(result.error.kind == DeltaError::None, "the ASF delta is clean");
    check(result.applied.any, "the ASF delta applied");
    check(file.tag()->title() == "New Title", "ASF title is written");
    check(file.save(), "the ASF save succeeds");
  }

  TagLib::ByteVectorStream reparsed(*stream.data());
  TagLib::ASF::File file(&reparsed, false);
  check(file.tag()->title() == "New Title", "the title survives the save");
  const TagLib::ASF::AttributeList preserved =
    file.tag()->attribute("WM/AlbumTitle");
  check(preserved.size() == 1,
        "the translated unrelated attribute survives");
  if(!preserved.isEmpty()) {
    check(preserved.front().toString() == "Old Album",
          "the unrelated album value survives");
    check(preserved.front().language() == 5,
          "the unrelated album language survives");
    check(preserved.front().stream() == 3,
          "the unrelated album stream survives");
  }
}

// write-intent review #8 (Matroska): the unrelated global ARTIST keeps its
// language and FALSE default-language flag through a TITLE write.
void testMatroskaBasicDeltaKeepsSimpleTagQualifiers()
{
  using namespace TagLib::Matroska;
  Tag tag;
  tag.addSimpleTag(SimpleTag(TagLib::String("ARTIST"),
                             TagLib::String("Alice"), SimpleTag::Track,
                             TagLib::String("fra"), false));
  tag.addSimpleTag(SimpleTag(TagLib::String("TITLE"),
                             TagLib::String("Old Title"),
                             SimpleTag::Track));

  const Delta delta = deltaOf({writeEntry("TITLE", {"New Title"})});
  check(taglib_wasm::apply_matroska_basic_delta(tag, delta.entries.front()),
        "Matroska helper owns TITLE");
  check(tag.title() == "New Title", "Matroska title is written");
  check(tag.artist() == "Alice", "the unrelated artist survives");

  bool sawQualifiedArtist = false;
  for(const auto &simple : tag.simpleTagsList()) {
    if(simple.name() != "ARTIST") continue;
    sawQualifiedArtist = true;
    check(simple.toString() == "Alice", "the artist value survives");
    check(simple.language() == "fra", "the artist language survives");
    check(!simple.defaultLanguageFlag(),
          "the artist FALSE default-language flag survives");
  }
  check(sawQualifiedArtist, "the artist simple tag is still present");
}

struct Test {
  const char *name;
  void (*run)();
};

}  // namespace

int main()
{
  const Test tests[] = {
    {"a title-only delta leaves every other tag's values intact",
     testTitleOnlyPreservesSecondaryTags},
    {"preflight reports a collision in a later tag without mutating the earlier one",
     testPreflightCollisionDoesNotMutateEarlierTag},
    {"nonbasic keys route to the primary tag only",
     testNonbasicKeyRoutesToPrimaryOnly},
    {"TrueAudio delta targets ID3v2 and ID3v1",
     testTrueAudioTargetsId3v2AndId3v1},
    {"excluded formats return NoWritableOwner and mutate nothing",
     testExcludedFormatsReturnNoWritableOwner},
    {"FLAC no-Xiph reconciliation keeps duplicated basics and drops leaked keys",
     testFlacNoXiphReconciliation},
    {"a total-only pair write preserves each owner's number and ID3v1 bytes",
     testTotalOnlyPairWritePreservesOwners},
    {"ASF basic delta keeps unrelated attribute qualifiers",
     testAsfBasicDeltaKeepsAttributeQualifiers},
    {"Matroska basic delta keeps unrelated simple-tag qualifiers",
     testMatroskaBasicDeltaKeepsSimpleTagQualifiers},
  };

  for(const auto &test : tests) {
    g_test = test.name;
    std::printf("RUN  %s\n", test.name);
    test.run();
  }

  if(g_failures == 0) {
    std::printf("ALL DISPATCH TESTS PASSED (%zu tests)\n",
                sizeof(tests) / sizeof(tests[0]));
    return 0;
  }
  std::printf("%d CHECK(S) FAILED\n", g_failures);
  return 1;
}
