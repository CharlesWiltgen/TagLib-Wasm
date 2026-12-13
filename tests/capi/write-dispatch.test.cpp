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

#include "taglib_asf_multi_value.h"
#include "taglib_asf_properties.h"
#include "taglib_delta_dispatch.h"
#include "taglib_id3_duplicate.h"
#include "taglib_matroska_delta.h"
#include "taglib_physical_plan.h"

#include <aifffile.h>
#include <apeitem.h>
#include <apetag.h>
#include <asfattribute.h>
#include <asffile.h>
#include <asftag.h>
#include <commentsframe.h>
#include <dsdifffile.h>
#include <dsffile.h>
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

#include <algorithm>
#include <cstdio>
#include <functional>
#include <initializer_list>
#include <memory>
#include <string>
#include <utility>
#include <vector>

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

TagLib::ByteVector wavAudio()
{
  TagLib::ByteVector data("RIFF");
  data.append(TagLib::ByteVector::fromUInt(36, false));
  data.append(TagLib::ByteVector("WAVE"));
  data.append(TagLib::ByteVector("fmt "));
  data.append(TagLib::ByteVector::fromUInt(16, false));
  data.append(TagLib::ByteVector::fromShort(1, false));
  data.append(TagLib::ByteVector::fromShort(1, false));
  data.append(TagLib::ByteVector::fromUInt(8000, false));
  data.append(TagLib::ByteVector::fromUInt(8000, false));
  data.append(TagLib::ByteVector::fromShort(1, false));
  data.append(TagLib::ByteVector::fromShort(8, false));
  data.append(TagLib::ByteVector("data"));
  data.append(TagLib::ByteVector::fromUInt(0, false));
  return data;
}

TagLib::ByteVector aiffAudio()
{
  TagLib::ByteVector data("FORM");
  data.append(TagLib::ByteVector::fromUInt(46, true));
  data.append(TagLib::ByteVector("AIFF"));
  data.append(TagLib::ByteVector("COMM"));
  data.append(TagLib::ByteVector::fromUInt(18, true));
  data.append(TagLib::ByteVector::fromShort(1, true));   // channels
  data.append(TagLib::ByteVector::fromUInt(0, true));    // frames
  data.append(TagLib::ByteVector::fromShort(16, true));  // bits
  data.append(TagLib::ByteVector(10, '\0'));             // 80-bit rate
  data.append(TagLib::ByteVector("SSND"));
  data.append(TagLib::ByteVector::fromUInt(8, true));
  data.append(TagLib::ByteVector(8, '\0'));
  return data;
}

TagLib::ByteVector dsfAudio()
{
  TagLib::ByteVector data("DSD ");
  data.append(TagLib::ByteVector::fromLongLong(28, false));
  const unsigned long long fileSize = 28 + 8 + 52;
  data.append(TagLib::ByteVector::fromLongLong(fileSize, false));
  data.append(TagLib::ByteVector::fromLongLong(0, false));  // no ID3v2 yet
  data.append(TagLib::ByteVector("fmt "));
  data.append(TagLib::ByteVector::fromLongLong(52, false));
  data.append(TagLib::ByteVector(52, '\0'));
  return data;
}

/** Author a multi-value Unicode ASF attribute in caller order. */
void setAsfMultiValue(TagLib::ASF::Tag *tag, const char *name,
                      std::initializer_list<const char *> values)
{
  TagLib::ASF::AttributeList list;
  for(const char *value : values)
    list.append(TagLib::ASF::Attribute(TagLib::String(value)));
  tag->setAttribute(name, list);
}


struct AsfObjectBlock {
  TagLib::ByteVector guid;
  TagLib::ByteVector block;
};

/** Split an ASF header into its top-level objects (header prefix excluded). */
std::vector<AsfObjectBlock> splitAsfObjects(const TagLib::ByteVector &bytes)
{
  std::vector<AsfObjectBlock> objects;
  if(bytes.size() < 30)
    return objects;
  const unsigned int count = bytes.mid(24, 4).toUInt(false);
  long long pos = 30;
  for(unsigned int i = 0; i < count; ++i) {
    if(pos + 24 > static_cast<long long>(bytes.size()))
      break;
    const TagLib::ByteVector guid = bytes.mid(pos, 16);
    const long long size = bytes.mid(pos + 16, 8).toLongLong(false);
    if(size < 24 || pos + size > static_cast<long long>(bytes.size()))
      break;
    objects.push_back({guid, bytes.mid(pos, size)});
    pos += size;
  }
  return objects;
}

/** Rebuild the header with the same prefix (count and total size unchanged). */
TagLib::ByteVector joinAsfObjects(
  const TagLib::ByteVector &written, std::vector<AsfObjectBlock> objects)
{
  TagLib::ByteVector out = written.mid(0, 30);
  for(const AsfObjectBlock &object : objects)
    out.append(object.block);
  return out;
}

const TagLib::ByteVector &asfEcdoGuid()
{
  static const TagLib::ByteVector guid(
    "\x40\xA4\xD0\xD2\x07\xE3\xD2\x11\x97\xF0\x00\xA0\xC9\x5E\xA8\x50", 16);
  return guid;
}

const TagLib::ByteVector &asfHeaderExtensionGuid()
{
  static const TagLib::ByteVector guid(
    "\xb5\x03\xbf_.\xa9\xcf\x11\x8e\xe3\x00\xc0\x0c Se", 16);
  return guid;
}

/**
 * A TagLib-written multi-value file in the requested top-level object order.
 * TagLib renders the ECDO before the header extension; `ecdoFirst == false`
 * swaps the two blocks so a fresh parse reads the metadata library first.
 */
TagLib::ByteVector asfWithObjectOrder(
  const char *name, std::initializer_list<const char *> values,
  bool ecdoFirst)
{
  TagLib::ByteVectorStream stream(asfAudio());
  {
    TagLib::ASF::File file(&stream, false);
    setAsfMultiValue(file.tag(), name, values);
    check(file.save(), "the ASF order fixture saves");
  }
  TagLib::ByteVector written = *stream.data();
  if(ecdoFirst)
    return written;
  std::vector<AsfObjectBlock> objects = splitAsfObjects(written);
  size_t ecdo = objects.size();
  size_t extension = objects.size();
  for(size_t i = 0; i < objects.size(); ++i) {
    if(objects[i].guid == asfEcdoGuid())
      ecdo = i;
    else if(objects[i].guid == asfHeaderExtensionGuid())
      extension = i;
  }
  check(ecdo < objects.size() && extension < objects.size(),
        "the fixture carries both the ECDO and the header extension");
  if(ecdo < objects.size() && extension < objects.size())
    std::swap(objects[ecdo], objects[extension]);
  return joinAsfObjects(written, objects);
}

/** The rendered text values of one attribute, in parsed order. */
TagLib::StringList asfTexts(const TagLib::ASF::AttributeList &attributes)
{
  TagLib::StringList texts;
  for(const auto &attribute : attributes)
    texts.append(attribute.toString());
  return texts;
}

TagLib::ByteVector makeFlacWithBothTags(
  const std::function<void(TagLib::FLAC::File *)> &build)
{
  TagLib::ByteVectorStream stream(flacAudio());
  {
    TagLib::FLAC::File file(&stream, false);
    build(&file);
    file.save();
  }
  return *stream.data();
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
                    std::initializer_list<const char *> values,
                    bool tagSet = false)
{
  KeyDelta entry{TagKind::Other, TagLib::String(key), TagLib::StringList(),
                 false};
  entry.tagSet = tagSet;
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
    ape->setItem("TITLE", TagLib::APE::Item("TITLE",
                                            TagLib::StringList{"Ape Title"}));
    ape->setItem("ARTIST",
                 TagLib::APE::Item("ARTIST",
                                   TagLib::StringList{"Bob", "Bea"}));
    ape->setItem("CUSTOM", TagLib::APE::Item("CUSTOM", cover, true));
  });

  const TagLib::ByteVector tpe1Before = mpegId3v2FrameBytes(fixture, "TPE1");
  check(!tpe1Before.isEmpty(), "the fixture has a rendered TPE1 frame");

  // A scalar tag() setter is a TagUnion broadcast: every union tag takes it.
  const Outcome outcome = applyAndSaveMpeg(
    fixture, deltaOf({writeEntry("TITLE", {"New Title"}, true)}));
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

// A PROPERTY-MAP title write is File::setProperties on MPEG: ID3v2 (and the
// existing ID3v1), never the APEv2 tag (mpegfile.cpp:187-194).
void testPropertyTitleLeavesApeAlone()
{
  const TagLib::ByteVector fixture = makeMpegAllTags([](TagLib::MPEG::File *file) {
    file->ID3v2Tag(true)->setTitle("Old Title");
    file->ID3v2Tag(true)->setArtist("Alice");
    file->ID3v1Tag(true)->setTitle("Old Title");
    file->APETag(true)->setItem(
      "TITLE", TagLib::APE::Item("TITLE", TagLib::StringList{"Ape Title"}));
  });

  const Outcome outcome = applyAndSaveMpeg(
    fixture, deltaOf({writeEntry("TITLE", {"New Title"})}));
  check(outcome.result.error.kind == DeltaError::None,
        "the property title delta is clean");
  check(outcome.result.applied.any, "the property delta applied");
  check(!outcome.result.applied.apeDirty,
        "a property write never marks APE dirty");
  check(outcome.result.applied.id3v1Dirty,
        "the existing ID3v1 tag is written");

  TagLib::ByteVectorStream stream(outcome.bytes);
  TagLib::MPEG::File file(&stream, false);
  TagLib::ID3v2::Tag *v2 = file.ID3v2Tag(false);
  TagLib::APE::Tag *ape = file.APETag(false);
  TagLib::ID3v1::Tag *v1 = file.ID3v1Tag(false);
  check(v2 != nullptr && v2->title() == "New Title",
        "ID3v2 takes the property write");
  check(v1 != nullptr && v1->title() == "New Title",
        "the existing ID3v1 takes the property write");
  check(ape != nullptr, "the APE tag survives");
  if(ape) {
    check(equals(ape->itemListMap().value("TITLE").values(), {"Ape Title"}),
          "the APEv2 TITLE is untouched by the property write");
  }
}

// The same scope rule applies to the numeric pair: a property-map TRACKNUMBER
// write is File::setProperties (ID3v2 + ID3v1), while a typed setTrack() is a
// TagUnion write and also reaches APEv2.
void testPropertyPairWriteLeavesApeAlone()
{
  const TagLib::ByteVector fixture = makeMpegAllTags([](TagLib::MPEG::File *file) {
    file->ID3v2Tag(true)->addFrame(textFrame("TRCK", {"3/12"}));
    file->ID3v1Tag(true)->setTrack(9);
    file->APETag(true)->setItem(
      "TRACK", TagLib::APE::Item("TRACK", TagLib::StringList{"7"}));
  });

  auto pairDelta = [](bool tagSet) {
    Delta delta;
    delta.pair_intent.track.raw.kind = PairSlotKind::Values;
    delta.pair_intent.track.raw.values = TagLib::StringList("5");
    delta.pair_intent.track.raw.seq = 1;
    delta.pair_intent.track.raw.tagSet = tagSet;
    return delta;
  };

  TagLib::ByteVectorStream stream(fixture);
  {
    TagLib::MPEG::File file(&stream, false);
    const ApplyResult result =
      taglib_wasm::apply_delta(&file, pairDelta(false));
    check(result.error.kind == DeltaError::None,
          "the property pair delta is clean");
    check(!result.applied.apeDirty,
          "a property pair write never marks APE dirty");
    check(result.applied.id3v1Dirty, "ID3v1 is in the property subset");
    check(file.save(), "the property pair save succeeds");
  }
  TagLib::ByteVectorStream reparsed(*stream.data());
  TagLib::MPEG::File property(&reparsed, false);
  check(property.APETag(false) != nullptr &&
          equals(property.APETag(false)->itemListMap().value("TRACK").values(),
                 {"7"}),
        "the property pair write leaves APE TRACK untouched");
  TagLib::ID3v2::Tag *v2 = property.ID3v2Tag(false);
  check(v2 != nullptr && v2->frameList("TRCK").size() == 1 &&
          v2->frameList("TRCK").front()->toString() == "5",
        "ID3v2 takes the property numerator");
  check(property.ID3v1Tag(false) != nullptr &&
          property.ID3v1Tag(false)->track() == 5,
        "the existing ID3v1 track byte takes the property numerator");

  TagLib::ByteVectorStream typedStream(fixture);
  {
    TagLib::MPEG::File file(&typedStream, false);
    const ApplyResult result =
      taglib_wasm::apply_delta(&file, pairDelta(true));
    check(result.error.kind == DeltaError::None,
          "the typed pair delta is clean");
    check(result.applied.apeDirty, "the typed setTrack reaches APE");
    check(file.save(), "the typed pair save succeeds");
  }
  TagLib::ByteVectorStream typedReparsed(*typedStream.data());
  TagLib::MPEG::File typed(&typedReparsed, false);
  check(typed.APETag(false) != nullptr &&
          equals(typed.APETag(false)->itemListMap().value("TRACK").values(),
                 {"5"}),
        "the typed setTrack broadcasts to APE TRACK");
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
  // A typed (TagUnion) write reaches APE, so its binary collision is a
  // last-entry preflight failure.
  const Delta delta =
    deltaOf({writeEntry("TITLE", {"New Title"}, true),
             writeEntry("ARTIST", {"New Artist"}, true)});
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

  // Plan §D row 2/8, TYPED scope: a setTrack() total is a TagUnion write, so
  // it is owner-local across the whole union. Each owner keeps its own
  // numerator, APE keeps BOTH distinct physical keys (TRACK and a literal
  // TRACKNUMBER item), and ID3v1 -- which has no total representation -- is
  // not touched at all (its 128-byte block stays byte-identical).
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
  delta.pair_intent.track.total.tagSet = true;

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
  check(taglib_wasm::apply_matroska_delta(tag, delta.entries.front()),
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

// ---------------------------------------------------------------------------
// Write-intent implementation review closure (2026-12-12).
// ---------------------------------------------------------------------------

// Critical B3.3/C/D8: a concrete pair mutation over a binary APE canonical
// item must reject the WHOLE save in preflight; it may never apply the title
// and silently skip the pair write.
void testPairApeCollisionRejectsWholeSave()
{
  const TagLib::ByteVector payload("\xDE\xAD\xBE\xEF", 4);
  const TagLib::ByteVector fixture =
    makeMpegAllTags([&](TagLib::MPEG::File *file) {
      file->ID3v2Tag(true)->addFrame(textFrame("TRCK", {"3/12"}));
      file->ID3v2Tag(true)->setTitle("Original");
      file->APETag(true)->setItem(
        "TRACK", TagLib::APE::Item("TRACK", payload, true));
    });

  TagLib::ByteVectorStream stream(fixture);
  TagLib::MPEG::File file(&stream, false);
  Delta delta = deltaOf({writeEntry("TITLE", {"Changed"})});
  delta.pair_intent.track.number.kind = PairSlotKind::Values;
  delta.pair_intent.track.number.values = TagLib::StringList("4");
  delta.pair_intent.track.number.seq = 1;
  delta.pair_intent.track.number.tagSet = true;
  check(taglib_wasm::plan_pairs(&file, delta).kind == DeltaError::None,
        "the pair plan itself is clean");

  const ApplyResult collided = taglib_wasm::apply_delta(&file, delta);
  check(collided.error.kind == DeltaError::BinaryCollision,
        "the pair mutation's binary collision rejects the whole save");
  check(collided.error.tag == TagKind::Ape,
        "the collision names the APE owner");
  check(!collided.applied.any, "no ordinary entry was applied");
  check(file.ID3v2Tag(false) != nullptr &&
          file.ID3v2Tag(false)->title() == "Original",
        "the ID3v2 title is untouched");
  check(*stream.data() == fixture, "the stream bytes are untouched");

  // Corrected retry: the number becomes a clear and the title commits.
  Delta retry = deltaOf({writeEntry("TITLE", {"Changed"})});
  retry.pair_intent.track.number.kind = PairSlotKind::Clear;
  retry.pair_intent.track.number.seq = 2;
  retry.pair_intent.track.number.tagSet = true;
  check(taglib_wasm::plan_pairs(&file, retry).kind == DeltaError::None,
        "the corrected plan is clean");
  const ApplyResult applied = taglib_wasm::apply_delta(&file, retry);
  check(applied.error.kind == DeltaError::None,
        "the corrected delta applies");
  check(file.save(TagLib::MPEG::File::AllTags, TagLib::File::StripNone,
                  TagLib::ID3v2::v4, TagLib::File::DoNotDuplicate),
        "the corrected retry saves");

  TagLib::ByteVectorStream reparsed(*stream.data());
  TagLib::MPEG::File reopened(&reparsed, false);
  check(reopened.ID3v2Tag(false) != nullptr &&
          reopened.ID3v2Tag(false)->title() == "Changed",
        "the retained title commits on retry");
  check(reopened.ID3v2Tag(false) != nullptr &&
          reopened.ID3v2Tag(false)->frameList("TRCK").isEmpty(),
        "the number clear removed TRCK");
  const TagLib::APE::Item track =
    reopened.APETag(false) ? reopened.APETag(false)->itemListMap().value("TRACK")
                           : TagLib::APE::Item();
  check(track.type() == TagLib::APE::Item::Binary,
        "the binary APE TRACK is still Binary");
  check(track.binaryData() == payload, "its payload is intact");
}

// The same discriminator on a reconstruction target: the collision must be
// detected there too, before the destination is touched.
void testPairApeCollisionOnReconstruction()
{
  const TagLib::ByteVector payload("\xDE\xAD\xBE\xEF", 4);
  const TagLib::ByteVector fixture =
    makeMpegAllTags([&](TagLib::MPEG::File *file) {
      file->ID3v2Tag(true)->setTitle("Original");
      file->APETag(true)->setItem(
        "TRACK", TagLib::APE::Item("TRACK", payload, true));
    });

  TagLib::ByteVectorStream stream(fixture);
  TagLib::MPEG::File file(&stream, false);
  Delta delta = deltaOf({writeEntry("TITLE", {"Changed"})});
  delta.pair_intent.track.raw.kind = PairSlotKind::Values;
  delta.pair_intent.track.raw.values = TagLib::StringList("5");
  delta.pair_intent.track.raw.seq = 1;
  delta.pair_intent.track.raw.tagSet = true;
  check(taglib_wasm::plan_pairs(&file, delta).kind == DeltaError::None,
        "the reconstruction plan is clean");
  const ApplyResult result = taglib_wasm::apply_delta(&file, delta);
  check(result.error.kind == DeltaError::BinaryCollision,
        "the reconstruction reports the same collision");
  check(!result.applied.any, "the reconstruction applies nothing");
  check(*stream.data() == fixture, "the reconstruction source is untouched");
}

// Critical C/E: an unrelated nonbasic ASF edit must not erase, requalify or
// reconstruct pair-owned attributes.
void testAsfNonbasicEditKeepsPairRecords()
{
  TagLib::ByteVectorStream built(asfAudio());
  {
    TagLib::ASF::File file(&built, false);
    TagLib::ASF::Tag *tag = file.tag();
    TagLib::ASF::AttributeList numbers;
    numbers.append(TagLib::ASF::Attribute(TagLib::String("3/12")));
    TagLib::ASF::Attribute streamed(TagLib::String("9"));
    streamed.setStream(4);
    numbers.append(streamed);
    tag->setAttribute("WM/TrackNumber", numbers);
    TagLib::ASF::AttributeList parts;
    TagLib::ASF::Attribute qualified(TagLib::String("12"));
    qualified.setLanguage(5);
    parts.append(qualified);
    tag->setAttribute("WM/PartOfSet", parts);
    TagLib::ASF::AttributeList totals;
    totals.append(TagLib::ASF::Attribute(TagLib::String("15")));
    totals.append(TagLib::ASF::Attribute(TagLib::ByteVector("\x01\x02", 2)));
    tag->setAttribute("TRACKTOTAL", totals);
    check(file.save(), "the ASF pair fixture saves");
  }

  TagLib::ByteVectorStream stream(*built.data());
  TagLib::ASF::File file(&stream, false);
  // The individual Unicode projection reports the literal total even with a
  // binary same-name attribute beside it.
  TagLib::PropertyMap props = file.properties();
  taglib_wasm::merge_asf_unsupported_properties(&file, props);
  check(equals(props.value("TRACKTOTAL"), {"15"}),
        "the Unicode TRACKTOTAL projects beside the binary twin");

  const Delta delta =
    deltaOf({writeEntry("REPLAYGAIN_TRACK_GAIN", {"-7.0 dB"})});
  const ApplyResult result = taglib_wasm::apply_single_tag_delta(&file, delta);
  check(result.error.kind == DeltaError::None,
        "the nonbasic ASF delta is clean");
  check(result.applied.any, "the nonbasic ASF delta applied");
  const TagLib::ASF::AttributeList numbers =
    file.tag()->attribute("WM/TrackNumber");
  check(numbers.size() == 2, "both TM/TrackNumber attributes survive");
  if(numbers.size() == 2)
    check(numbers[1].stream() == 4, "the stream selector survives");
  const TagLib::ASF::AttributeList parts =
    file.tag()->attribute("WM/PartOfSet");
  check(parts.size() == 1, "the translated pair part survives");
  if(!parts.isEmpty())
    check(parts.front().language() == 5, "its language selector survives");
  const TagLib::ASF::AttributeList totals =
    file.tag()->attribute("TRACKTOTAL");
  check(totals.size() == 2, "the total list keeps both attributes");
  if(totals.size() == 2) {
    check(totals[0].type() == TagLib::ASF::Attribute::UnicodeType,
          "the Unicode total survives");
    check(totals[1].type() == TagLib::ASF::Attribute::BytesType,
          "the binary total survives");
  }
  check(file.save(), "the nonbasic edit saves");
  TagLib::ByteVectorStream reparsed(*stream.data());
  TagLib::ASF::File reopened(&reparsed, false);
  const TagLib::ASF::AttributeList reread =
    reopened.tag()->attribute("WM/TrackNumber");
  check(reread.size() == 2, "both number attributes survive the save");
  if(reread.size() == 2)
    check(reread[1].stream() == 4, "the stream selector survives the save");
  const TagLib::ASF::AttributeList retotals =
    reopened.tag()->attribute("TRACKTOTAL");
  check(retotals.size() == 2, "the total list survives the save");
  if(retotals.size() == 2)
    check(retotals[1].type() == TagLib::ASF::Attribute::BytesType,
          "the binary total survives the save");
}

// Critical C/E: the same isolation for Matroska, including language and
// default-language flags, literal property-name records and duplicates.
void testMatroskaNonbasicEditKeepsPairRecords()
{
  using namespace TagLib::Matroska;
  TagLib::ByteVectorStream built(matroskaAudio());
  {
    TagLib::Matroska::File file(&built, false);
    TagLib::Matroska::Tag *tag =
      dynamic_cast<TagLib::Matroska::Tag *>(file.tag());
    check(tag != nullptr, "the Matroska fixture exposes a Tag");
    if(!tag) return;
    tag->addSimpleTag(SimpleTag(TagLib::String("PART_NUMBER"),
                                TagLib::String("3"), SimpleTag::Track,
                                TagLib::String("fra"), false));
    tag->addSimpleTag(SimpleTag(TagLib::String("TOTAL_PARTS"),
                                TagLib::String("12"), SimpleTag::Track,
                                TagLib::String("deu"), false));
    tag->addSimpleTag(SimpleTag(TagLib::String("TRACKNUMBER"),
                                TagLib::String("7"), SimpleTag::None,
                                TagLib::String("eng"), false));
    tag->addSimpleTag(SimpleTag(TagLib::String("TOTAL_PARTS"),
                                TagLib::String("13"), SimpleTag::None,
                                TagLib::String("ita"), false));
    tag->addSimpleTag(SimpleTag(TagLib::String("ARTIST"),
                                TagLib::String("Alice"), SimpleTag::Track,
                                TagLib::String("fra"), false));
    // Review Critical: a UID-qualified twin of the same name/text is NOT a
    // pair-owned or replaceable record. The restore's match must include the
    // four UIDs or it can delete this record and duplicate the global one.
    tag->addSimpleTag(SimpleTag(TagLib::String("ARTIST"),
                                TagLib::String("Alice"), SimpleTag::Track,
                                TagLib::String("jpn"), false, 42ULL));
    // Review Critical: an unrelated None-target record is recreated at Track
    // by setProperties; the restore must replace that record, not append a
    // duplicate.
    tag->addSimpleTag(SimpleTag(TagLib::String("ARTIST"),
                                TagLib::String("Bob"), SimpleTag::None,
                                TagLib::String("eng"), false));
    // A UID-qualified record whose NAME is pair-owned is still out of scope.
    tag->addSimpleTag(SimpleTag(TagLib::String("PART_NUMBER"),
                                TagLib::String("9"), SimpleTag::Track,
                                TagLib::String("spa"), false, 7ULL));
    check(file.save(), "the Matroska pair fixture saves");
  }

  TagLib::ByteVectorStream stream(*built.data());
  TagLib::Matroska::File file(&stream, false);
  const Delta delta =
    deltaOf({writeEntry("REPLAYGAIN_TRACK_GAIN", {"-7.0 dB"})});
  const ApplyResult result = taglib_wasm::apply_single_tag_delta(&file, delta);
  check(result.error.kind == DeltaError::None,
        "the nonbasic Matroska delta is clean");
  check(result.applied.any, "the nonbasic Matroska delta applied");

  auto inspect = [](const TagLib::Matroska::Tag &tag, const char *phase) {
    int partNumber = 0;
    int totalParts = 0;
    int literalNumber = 0;
    bool artistQualified = false;
    bool uidArtist = false;
    bool uidPart = false;
    int bobNone = 0;
    int bobTrack = 0;
    for(const SimpleTag &simple : tag.simpleTagsList()) {
      if(simple.name() == "PART_NUMBER" && simple.toString() == "3") {
        ++partNumber;
        check(simple.language() == "fra",
              std::string(phase) + ": PART_NUMBER keeps language");
        check(!simple.defaultLanguageFlag(),
              std::string(phase) + ": PART_NUMBER keeps FALSE default");
      }
      if(simple.name() == "TOTAL_PARTS" && simple.toString() == "12") {
        ++totalParts;
        check(simple.language() == "deu",
              std::string(phase) + ": the Track total keeps language");
      }
      if(simple.name() == "TOTAL_PARTS" && simple.toString() == "13") {
        ++totalParts;
        check(simple.language() == "ita",
              std::string(phase) + ": the None total keeps language");
      }
      if(simple.name() == "TRACKNUMBER" && simple.toString() == "7") {
        ++literalNumber;
        check(simple.targetTypeValue() == SimpleTag::None,
              std::string(phase) + ": the literal record keeps its None target");
      }
      if(simple.name() == "ARTIST" && simple.toString() == "Alice" &&
         simple.trackUid() == 0)
        artistQualified = simple.language() == "fra";
      if(simple.name() == "ARTIST" && simple.toString() == "Alice" &&
         simple.trackUid() == 42ULL)
        uidArtist = simple.language() == "jpn";
      if(simple.name() == "PART_NUMBER" && simple.toString() == "9")
        uidPart = simple.trackUid() == 7ULL;
      if(simple.name() == "ARTIST" && simple.toString() == "Bob") {
        if(simple.targetTypeValue() == SimpleTag::None)
          ++bobNone;
        else if(simple.targetTypeValue() == SimpleTag::Track)
          ++bobTrack;
      }
    }
    check(partNumber == 1,
          std::string(phase) + ": the translated number record survives");
    check(totalParts == 2,
          std::string(phase) + ": both translated total records survive");
    check(literalNumber == 1,
          std::string(phase) + ": the literal property-name record survives");
    check(artistQualified,
          std::string(phase) + ": the unrelated artist keeps its language");
    check(uidArtist,
          std::string(phase) + ": the UID-qualified ARTIST twin survives");
    check(uidPart,
          std::string(phase) + ": the UID-qualified PART_NUMBER is untouched");
    check(bobNone == 1 && bobTrack == 0,
          std::string(phase) +
            ": the None-target ARTIST is restored without a Track duplicate");
  };
  auto *pairTag =
    dynamic_cast<TagLib::Matroska::Tag *>(file.tag());
  check(pairTag != nullptr, "the parsed Matroska tag is typed");
  if(!pairTag) return;
  inspect(*pairTag, "applied");

  // The replace-style restore must survive the render+reparse too.
  check(file.save(), "the nonbasic Matroska edit saves");
  TagLib::ByteVectorStream reparsed(*stream.data());
  TagLib::Matroska::File reopened(&reparsed, false);
  auto *reopenedTag =
    dynamic_cast<TagLib::Matroska::Tag *>(reopened.tag());
  check(reopenedTag != nullptr, "the reopened Matroska tag is typed");
  if(reopenedTag)
    inspect(*reopenedTag, "reopened");
}

// Critical C: an ASF pair replacement keeps the canonical list's preserved
// (out-of-scope) attributes and does not merge a case-variant twin.
void testAsfReplacementKeepsPreservedAttributes()
{
  TagLib::ByteVectorStream built(asfAudio());
  {
    TagLib::ASF::File file(&built, false);
    TagLib::ASF::Tag *tag = file.tag();
    TagLib::ASF::AttributeList totals;
    totals.append(TagLib::ASF::Attribute(TagLib::String("12")));
    TagLib::ASF::Attribute qualified(TagLib::String("99"));
    qualified.setLanguage(5);
    totals.append(qualified);
    totals.append(TagLib::ASF::Attribute(TagLib::ByteVector("\x07\x08", 2)));
    tag->setAttribute("TRACKTOTAL", totals);
    TagLib::ASF::AttributeList variant;
    TagLib::ASF::Attribute variantValue(TagLib::String("77"));
    variantValue.setLanguage(6);
    variant.append(variantValue);
    tag->setAttribute("tracktotal", variant);
    check(file.save(), "the ASF preserved-attribute fixture saves");
  }

  TagLib::ByteVectorStream stream(*built.data());
  TagLib::ASF::File file(&stream, false);
  Delta delta;
  delta.pair_intent.track.total.kind = PairSlotKind::Values;
  delta.pair_intent.track.total.values = TagLib::StringList("15");
  delta.pair_intent.track.total.seq = 1;
  check(taglib_wasm::plan_pairs(&file, delta).kind == DeltaError::None,
        "the ASF total plan is clean");
  const ApplyResult result = taglib_wasm::apply_single_tag_delta(&file, delta);
  check(result.error.kind == DeltaError::None, "the ASF total applies");

  const TagLib::ASF::AttributeList totals =
    file.tag()->attribute("TRACKTOTAL");
  int unicodeCount = 0;
  int qualifiedCount = 0;
  int binaryCount = 0;
  bool replacement = false;
  for(const auto &attribute : totals) {
    if(attribute.type() == TagLib::ASF::Attribute::UnicodeType) {
      ++unicodeCount;
      if(attribute.language() == 5 && attribute.toString() == "99")
        ++qualifiedCount;
      if(attribute.toString() == "15") replacement = true;
    }
    if(attribute.type() == TagLib::ASF::Attribute::BytesType) ++binaryCount;
  }
  check(unicodeCount == 2,
        "the canonical list keeps the preserved Unicode value and adds one");
  check(qualifiedCount == 1, "the preserved qualified value keeps its language");
  check(binaryCount == 1, "the preserved binary value survives");
  check(replacement, "the replacement value is present");
  const TagLib::ASF::AttributeList variant =
    file.tag()->attribute("tracktotal");
  check(variant.size() == 1 && variant.front().language() == 6,
        "the case-variant out-of-scope record stays under its own name");
}

// Important C: a Matroska number edit must not delete or requalify the
// independent total records.
void testMatroskaNumberEditKeepsIndependentTotals()
{
  using namespace TagLib::Matroska;
  TagLib::ByteVectorStream built(matroskaAudio());
  {
    TagLib::Matroska::File file(&built, false);
    TagLib::Matroska::Tag *tag =
      dynamic_cast<TagLib::Matroska::Tag *>(file.tag());
    check(tag != nullptr, "the Matroska fixture exposes a Tag");
    if(!tag) return;
    tag->addSimpleTag(SimpleTag(TagLib::String("PART_NUMBER"),
                                TagLib::String("3"), SimpleTag::Track,
                                TagLib::String("fra"), false));
    tag->addSimpleTag(SimpleTag(TagLib::String("TOTAL_PARTS"),
                                TagLib::String("12"), SimpleTag::Track,
                                TagLib::String("deu"), false));
    tag->addSimpleTag(SimpleTag(TagLib::String("TOTALTRACKS"),
                                TagLib::String("13"), SimpleTag::None,
                                TagLib::String("ita"), false));
    check(file.save(), "the Matroska number/total fixture saves");
  }
  TagLib::ByteVectorStream stream(*built.data());
  TagLib::Matroska::File file(&stream, false);
  Delta delta;
  delta.pair_intent.track.number.kind = PairSlotKind::Values;
  delta.pair_intent.track.number.values = TagLib::StringList("4");
  delta.pair_intent.track.number.seq = 1;
  check(taglib_wasm::plan_pairs(&file, delta).kind == DeltaError::None,
        "the Matroska number plan is clean");
  const ApplyResult result = taglib_wasm::apply_single_tag_delta(&file, delta);
  check(result.error.kind == DeltaError::None,
        "the Matroska number applies");

  auto *numberTag =
    dynamic_cast<TagLib::Matroska::Tag *>(file.tag());
  check(numberTag != nullptr, "the parsed Matroska tag is typed");
  if(!numberTag) return;
  bool number4 = false;
  bool total12 = false;
  bool literal13 = false;
  for(const SimpleTag &simple : numberTag->simpleTagsList()) {
    if(simple.name() == "PART_NUMBER" && simple.toString() == "4") {
      number4 = true;
      check(simple.language() == "fra",
            "the number takes no total record's language");
    }
    if(simple.name() == "TOTAL_PARTS" && simple.toString() == "12") {
      total12 = true;
      check(simple.language() == "deu", "the translated total keeps language");
    }
    if(simple.name() == "TOTALTRACKS" && simple.toString() == "13") {
      literal13 = true;
      check(simple.language() == "ita", "the literal total keeps language");
    }
  }
  check(number4, "the number replacement is present");
  check(total12, "the independent translated total survives");
  check(literal13, "the independent literal total survives");
}

// Important A2a/B4/D10: an excluded supplied total must preserve the existing
// joined ID3v2 pair instead of writing a bare numerator.
void testExcludedId3v2TotalPreservesJoinedPair()
{
  const TagLib::ByteVector fixture =
    makeMpegAllTags([](TagLib::MPEG::File *file) {
      file->ID3v2Tag(true)->addFrame(textFrame("TRCK", {"3/12"}));
    });
  TagLib::ByteVectorStream stream(fixture);
  TagLib::MPEG::File file(&stream, false);
  Delta delta;
  delta.pair_intent.track.raw.kind = PairSlotKind::Values;
  delta.pair_intent.track.raw.values = TagLib::StringList("4");
  delta.pair_intent.track.raw.seq = 1;
  delta.pair_intent.track.total.kind = PairSlotKind::Values;
  delta.pair_intent.track.total.values = TagLib::StringList("");
  delta.pair_intent.track.total.seq = 1;
  check(taglib_wasm::plan_pairs(&file, delta).kind == DeltaError::None,
        "the excluded-total plan is clean");
  const ApplyResult result = taglib_wasm::apply_delta(&file, delta);
  check(result.error.kind == DeltaError::None, "the excluded total is not a failure");
  check(result.applied.any == false,
        "the excluded joined mutation writes nothing");
  check(file.save(TagLib::MPEG::File::AllTags, TagLib::File::StripNone,
                  TagLib::ID3v2::v4, TagLib::File::DoNotDuplicate),
        "the excluded total saves");
  TagLib::ByteVectorStream reparsed(*stream.data());
  TagLib::MPEG::File reopened(&reparsed, false);
  TagLib::ID3v2::Tag *v2 = reopened.ID3v2Tag(false);
  check(v2 != nullptr && v2->frameList("TRCK").size() == 1,
        "the existing joined pair survives");
  if(v2 && v2->frameList("TRCK").size() == 1)
    check(v2->frameList("TRCK").front()->toString() == "3/12",
          "the joined value is preserved literally");
}

// Important B4a: a strictly later unrepresentable total list on a folding
// SECONDARY owner leaves the supplied numerator bare, never the stale value.
void testSecondaryLaterTotalListLeavesRawPairBare()
{
  const TagLib::ByteVector fixture =
    makeFlacWithBothTags([](TagLib::FLAC::File *file) {
      file->xiphComment(true)->addField("ARTIST", "Alice", false);
      auto *frame = new TagLib::ID3v2::TextIdentificationFrame(
        TagLib::ByteVector("TRCK"), TagLib::String::UTF8);
      frame->setText("7/10");
      file->ID3v2Tag(true)->addFrame(frame);
    });
  TagLib::ByteVectorStream stream(fixture);
  TagLib::FLAC::File file(&stream, false);
  Delta delta;
  delta.pair_intent.track.raw.kind = PairSlotKind::Values;
  delta.pair_intent.track.raw.values = TagLib::StringList("3/12");
  delta.pair_intent.track.raw.seq = 1;
  delta.pair_intent.track.raw.tagSet = true;
  delta.pair_intent.track.total.kind = PairSlotKind::Values;
  delta.pair_intent.track.total.values = TagLib::StringList({"15", "16"});
  delta.pair_intent.track.total.seq = 2;
  delta.pair_intent.track.total.tagSet = true;
  check(taglib_wasm::plan_pairs(&file, delta).kind == DeltaError::None,
        "the secondary total-list plan is clean");
  const ApplyResult result = taglib_wasm::apply_delta(&file, delta);
  check(result.error.kind == DeltaError::None, "the secondary plan applies");
  check(file.save(), "the secondary fixture saves");
  TagLib::ByteVectorStream reparsed(*stream.data());
  TagLib::FLAC::File reopened(&reparsed, false);
  TagLib::ID3v2::Tag *v2 = reopened.ID3v2Tag(false);
  check(v2 != nullptr, "the embedded ID3v2 tag survives");
  if(v2) {
    check(v2->frameList("TRCK").size() == 1,
          "the embedded number has one frame");
    if(v2->frameList("TRCK").size() == 1)
      check(v2->frameList("TRCK").front()->toString() == "3",
            "the later unrepresentable total leaves the numerator bare");
  }
  TagLib::Ogg::XiphComment *xiph = reopened.xiphComment(false);
  check(xiph != nullptr, "the Xiph owner survives");
  if(xiph) {
    check(equals(xiph->fieldListMap().value("TRACKNUMBER"), {"3/12"}),
          "the primary keeps the raw pair literally");
    check(equals(xiph->fieldListMap().value("TRACKTOTAL"), {"15", "16"}),
          "the primary keeps the total list");
  }
}

// Important B4/C: a WAV number write removes the matching TXXX number
// description but leaves an independent TXXX total alone.
void testWavNumberWriteCleansTxxxNumberOnly()
{
  TagLib::ByteVectorStream built(wavAudio());
  {
    TagLib::RIFF::WAV::File file(&built, false);
    TagLib::ID3v2::Tag *v2 = file.ID3v2Tag();
    v2->addFrame(textFrame("TRCK", {"7/12"}));
    auto *number = new TagLib::ID3v2::UserTextIdentificationFrame(
      TagLib::String::UTF8);
    number->setDescription("TRACKNUMBER");
    number->setText("7");
    v2->addFrame(number);
    auto *total = new TagLib::ID3v2::UserTextIdentificationFrame(
      TagLib::String::UTF8);
    total->setDescription("TRACKTOTAL");
    total->setText("12");
    v2->addFrame(total);
    check(file.save(), "the WAV TXXX fixture saves");
  }
  TagLib::ByteVectorStream stream(*built.data());
  TagLib::RIFF::WAV::File file(&stream, false);
  Delta delta;
  delta.pair_intent.track.raw.kind = PairSlotKind::Values;
  delta.pair_intent.track.raw.values = TagLib::StringList("5");
  delta.pair_intent.track.raw.seq = 1;
  check(taglib_wasm::plan_pairs(&file, delta).kind == DeltaError::None,
        "the WAV number plan is clean");
  const ApplyResult result = taglib_wasm::apply_delta(&file, delta);
  check(result.error.kind == DeltaError::None, "the WAV number applies");
  check(file.save(), "the WAV number saves");
  TagLib::ByteVectorStream reparsed(*stream.data());
  TagLib::RIFF::WAV::File reopened(&reparsed, false);
  TagLib::ID3v2::Tag *v2 = reopened.ID3v2Tag();
  int numberDescriptions = 0;
  int totalDescriptions = 0;
  bool trck = false;
  for(const TagLib::ID3v2::Frame *frame : v2->frameList()) {
    if(frame->frameID() == "TRCK" && frame->toString() == "5") trck = true;
    const auto *user =
      dynamic_cast<const TagLib::ID3v2::UserTextIdentificationFrame *>(frame);
    if(!user) continue;
    if(user->description() == "TRACKNUMBER") ++numberDescriptions;
    if(user->description() == "TRACKTOTAL") ++totalDescriptions;
  }
  check(trck, "the TRCK write lands");
  check(numberDescriptions == 0,
        "the matching TXXX number description is removed");
  check(totalDescriptions == 1,
        "the independent TXXX total description survives");
}

// Important C: a Xiph disc edit must not remove the track's TRACKNUM alias.
void testXiphDiscEditKeepsTrackNumAlias()
{
  const TagLib::ByteVector fixture =
    makeFlacWithBothTags([](TagLib::FLAC::File *file) {
      file->xiphComment(true)->addField("TRACKNUM", "7", false);
    });
  TagLib::ByteVectorStream stream(fixture);
  TagLib::FLAC::File file(&stream, false);
  Delta delta;
  delta.pair_intent.disc.number.kind = PairSlotKind::Values;
  delta.pair_intent.disc.number.values = TagLib::StringList("5");
  delta.pair_intent.disc.number.seq = 1;
  check(taglib_wasm::plan_pairs(&file, delta).kind == DeltaError::None,
        "the disc plan is clean");
  const ApplyResult result = taglib_wasm::apply_delta(&file, delta);
  check(result.error.kind == DeltaError::None, "the disc edit applies");
  check(file.save(), "the disc edit saves");
  TagLib::ByteVectorStream reparsed(*stream.data());
  TagLib::FLAC::File reopened(&reparsed, false);
  TagLib::Ogg::XiphComment *xiph = reopened.xiphComment(false);
  check(xiph != nullptr, "the Xiph owner survives");
  if(xiph) {
    check(equals(xiph->fieldListMap().value("TRACKNUM"), {"7"}),
          "the track alias is untouched by a disc edit");
    check(equals(xiph->fieldListMap().value("DISCNUMBER"), {"5"}),
          "the disc number is written");
  }
}

// Important B3.6/B6: an excluded ID3v1 number must not be filled by the
// reverse duplicate pass.
void testId3v1ExclusionSurvivesReverseSync()
{
  const TagLib::ByteVector fixture =
    makeMpegAllTags([](TagLib::MPEG::File *file) {
      file->ID3v2Tag(true)->addFrame(
        textFrame("TRCK", {"4/12", "5/12"}));
      file->ID3v1Tag(true)->setTitle("V1Title");
      file->ID3v1Tag(true)->setTrack(0);
    });
  TagLib::ByteVectorStream stream(fixture);
  TagLib::MPEG::File file(&stream, false);
  Delta delta = deltaOf({writeEntry("COMMENT", {"New comment"})});
  delta.pair_intent.track.raw.kind = PairSlotKind::Values;
  delta.pair_intent.track.raw.values =
    TagLib::StringList({"4/12", "5/12"});
  delta.pair_intent.track.raw.seq = 1;
  taglib_wasm::PhysicalPlan plan;
  check(taglib_wasm::build_physical_plan(&file, delta, plan).kind ==
          DeltaError::None,
        "the excluded-track plan is clean");
  const taglib_wasm::PhysicalEffects effects =
    taglib_wasm::execute_physical_plan(&file, plan);
  check(effects.error.kind == DeltaError::None, "the mixed edit applies");
  check(effects.pairTouched && !effects.pairId3v1TrackMutated,
        "the excluded track suppresses the reverse fill");
  taglib_wasm::duplicate_id3_tags_losslessly(&file, {"COMM", "TRCK"}, true);
  check(file.save(TagLib::MPEG::File::AllTags, TagLib::File::StripNone,
                  TagLib::ID3v2::v4, TagLib::File::DoNotDuplicate),
        "the mixed edit saves");
  TagLib::ByteVectorStream reparsed(*stream.data());
  TagLib::MPEG::File reopened(&reparsed, false);
  check(reopened.ID3v1Tag(false) != nullptr, "ID3v1 survives");
  if(reopened.ID3v1Tag(false))
    check(reopened.ID3v1Tag(false)->track() == 0,
          "the reverse sync did not fill the excluded track");
  check(reopened.ID3v2Tag(false) != nullptr &&
          equals(reopened.ID3v2Tag(false)->properties().value("TRACKNUMBER"),
                 {"4/12", "5/12"}),
        "the ID3v2 number list is intact");
}

// Important B4/C/D5: AIFF and DSF expose their ID3v2 tag through tag(); the
// pair planner must enumerate and mutate that same physical owner.
void testAiffAndDsfPairOwners()
{
  TagLib::ByteVectorStream aiffBuilt(aiffAudio());
  {
    TagLib::RIFF::AIFF::File file(&aiffBuilt, false);
    auto *frame = new TagLib::ID3v2::TextIdentificationFrame(
      TagLib::ByteVector("TRCK"), TagLib::String::UTF8);
    frame->setText("3/12");
    file.tag()->addFrame(frame);
    check(file.save(), "the AIFF fixture saves");
  }
  TagLib::ByteVectorStream aiffStream(*aiffBuilt.data());
  {
    TagLib::RIFF::AIFF::File file(&aiffStream, false);
    Delta delta;
    delta.pair_intent.track.number.kind = PairSlotKind::Values;
    delta.pair_intent.track.number.values = TagLib::StringList("5");
    delta.pair_intent.track.number.seq = 1;
    check(taglib_wasm::plan_pairs(&file, delta).kind == DeltaError::None,
          "the AIFF plan is clean");
    const ApplyResult result = taglib_wasm::apply_delta(&file, delta);
    check(result.error.kind == DeltaError::None, "the AIFF pair applies");
    check(file.save(), "the AIFF pair saves");
  }
  TagLib::ByteVectorStream aiffReparsed(*aiffStream.data());
  TagLib::RIFF::AIFF::File aiff(&aiffReparsed, false);
  check(aiff.tag() != nullptr, "the AIFF exposes its ID3v2 tag");
  if(aiff.tag())
    check(aiff.tag()->frameList("TRCK").size() == 1 &&
            aiff.tag()->frameList("TRCK").front()->toString() == "5/12",
          "the typed number inherits the AIFF TRCK slash");

  TagLib::ByteVectorStream dsfBuilt(dsfAudio());
  {
    TagLib::DSF::File file(&dsfBuilt, false);
    auto *frame = new TagLib::ID3v2::TextIdentificationFrame(
      TagLib::ByteVector("TRCK"), TagLib::String::UTF8);
    frame->setText("3/12");
    file.tag()->addFrame(frame);
    check(file.save(), "the DSF fixture saves");
  }
  TagLib::ByteVectorStream dsfStream(*dsfBuilt.data());
  {
    TagLib::DSF::File file(&dsfStream, false);
    Delta delta;
    delta.pair_intent.track.total.kind = PairSlotKind::Values;
    delta.pair_intent.track.total.values = TagLib::StringList("15");
    delta.pair_intent.track.total.seq = 1;
    check(taglib_wasm::plan_pairs(&file, delta).kind == DeltaError::None,
          "the DSF plan is clean");
    const ApplyResult result = taglib_wasm::apply_delta(&file, delta);
    check(result.error.kind == DeltaError::None, "the DSF pair applies");
    check(file.save(), "the DSF pair saves");
  }
  TagLib::ByteVectorStream dsfReparsed(*dsfStream.data());
  TagLib::DSF::File dsf(&dsfReparsed, false);
  check(dsf.tag() != nullptr, "the DSF exposes its ID3v2 tag");
  if(dsf.tag())
    check(dsf.tag()->frameList("TRCK").size() == 1 &&
            dsf.tag()->frameList("TRCK").front()->toString() == "3/15",
          "the DSF total-only write folds the existing numerator");
}

// Important C: the ASF multi-value compensation is order-aware AND derives
// its rotation target from the renderer's extended-content eligibility (pinned
// asffile.cpp:657-681: the first non-Guid, <=64 KiB, selector-free Unicode
// value is the ECDO slot; every other value is written to the MLO in list
// order). The test constructs the production guard, or deleting the detector
// could not fail it.
void testAsfMultiValueOrderAwareness()
{
  for(const bool ecdoFirst : {true, false}) {
    const char *layout = ecdoFirst ? "ECDO-first" : "header-extension-first";
    TagLib::ByteVectorStream stream(
      asfWithObjectOrder("TRACKTOTAL", {"1", "2", "3"}, ecdoFirst));
    TagLib::ASF::File file(&stream, false);
    check(file.isValid(), std::string(layout) + ": the fixture parses");
    check(asfTexts(file.tag()->attribute("TRACKTOTAL")).size() == 3,
          std::string(layout) + ": the fixture holds three values");
    // Set the CALLER order in memory, then save through the production guard.
    setAsfMultiValue(file.tag(), "TRACKTOTAL", {"A", "B", "C"});
    {
      taglib_wasm::ASFMultiValueRotationGuard guard(&file, {});
      check(file.save(), std::string(layout) + ": the guarded save succeeds");
    }
    TagLib::ByteVectorStream reparsed(*stream.data());
    TagLib::ASF::File reopened(&reparsed, false);
    check(equals(asfTexts(reopened.tag()->attribute("TRACKTOTAL")),
                 {"A", "B", "C"}),
          std::string(layout) + ": caller order round-trips");
  }

  // An ineligible (>64 KiB encoded) value cannot occupy the ECDO slot (pinned
  // asffile.cpp:657-681). Exact caller order is therefore physically possible
  // only when the layout's extended-content position lands on an eligible
  // value: the ECDO value parses first on an ECDO-first file, and last on a
  // header-extension-first file. The guard must move the LAST ELIGIBLE value
  // (not the last value) on the latter, and must leave the former alone.
  const std::string large(40000, 'x');
  struct LargeCase {
    bool ecdoFirst;
    std::vector<const char *> supplied;
    std::vector<const char *> expected;
    const char *why;
  };
  const LargeCase largeCases[] = {
    {true, {"A", "B", large.c_str()}, {"A", "B", large.c_str()},
     "ECDO-first: an eligible head occupies the ECDO and order is exact"},
    {true, {large.c_str(), "A", "B"}, {"A", large.c_str(), "B"},
     "ECDO-first: the first eligible value parses first"},
    {false, {"A", "B", large.c_str()}, {"A", large.c_str(), "B"},
     "header-extension-first: the last eligible value moves past the tail"},
    {false, {large.c_str(), "A", "B"}, {large.c_str(), "A", "B"},
     "header-extension-first: an eligible tail makes order exact"},
  };
  auto asList = [](const std::vector<const char *> &values) {
    TagLib::StringList list;
    for(const char *value : values)
      list.append(TagLib::String(value));
    return list;
  };
  auto setValues = [](TagLib::ASF::Tag *tag, const char *name,
                      const std::vector<const char *> &values) {
    TagLib::ASF::AttributeList list;
    for(const char *value : values)
      list.append(TagLib::ASF::Attribute(TagLib::String(value)));
    tag->setAttribute(name, list);
  };
  for(const LargeCase &test : largeCases) {
    const char *layout = test.ecdoFirst ? "ECDO-first"
                                        : "header-extension-first";
    TagLib::ByteVectorStream stream(
      asfWithObjectOrder("TRACKTOTAL", {"1", "2", "3"}, test.ecdoFirst));
    TagLib::ASF::File file(&stream, false);
    check(file.isValid(), std::string(layout) + ": the large fixture parses");
    setValues(file.tag(), "TRACKTOTAL", test.supplied);
    {
      taglib_wasm::ASFMultiValueRotationGuard guard(&file, {});
      check(file.save(),
            std::string(layout) + ": the large-value save succeeds");
    }
    TagLib::ByteVectorStream reparsed(*stream.data());
    TagLib::ASF::File reopened(&reparsed, false);
    const TagLib::StringList texts =
      asfTexts(reopened.tag()->attribute("TRACKTOTAL"));
    check(texts.size() == 3,
          std::string(layout) + ": all three large-list values survive");
    if(texts.size() == 3)
      check(texts == asList(test.expected),
            std::string(layout) + ": " + test.why);
  }
}

// Critical: a nonbasic edit must not restore an unrelated pair record by
// matching name/text/UIDs while ignoring the target level. A global Track
// ARTIST is a different physical record from the Album ARTIST that an
// ALBUMARTIST write creates (pinned matroskatag.cpp:390-400,519-545).
void testMatroskaNonbasicKeepsOtherTargetLevels()
{
  using namespace TagLib::Matroska;
  TagLib::ByteVectorStream built(matroskaAudio());
  {
    TagLib::Matroska::File file(&built, false);
    TagLib::Matroska::Tag *tag =
      dynamic_cast<TagLib::Matroska::Tag *>(file.tag());
    check(tag != nullptr, "the Matroska fixture exposes a Tag");
    if(!tag) return;
    tag->addSimpleTag(SimpleTag(TagLib::String("ARTIST"),
                                TagLib::String("Alice"), SimpleTag::Track,
                                TagLib::String("eng"), false));
    check(file.save(), "the Matroska artist fixture saves");
  }

  TagLib::ByteVectorStream stream(*built.data());
  TagLib::Matroska::File file(&stream, false);
  const Delta delta = deltaOf({writeEntry("ALBUMARTIST", {"Alice"})});
  const ApplyResult result = taglib_wasm::apply_single_tag_delta(&file, delta);
  check(result.error.kind == DeltaError::None,
        "the ALBUMARTIST delta is clean");

  auto inspect = [](const TagLib::Matroska::Tag &tag, const char *phase) {
    int albumArtist = 0;
    int trackArtist = 0;
    for(const SimpleTag &simple : tag.simpleTagsList()) {
      if(simple.name() != "ARTIST" || simple.toString() != "Alice")
        continue;
      if(simple.targetTypeValue() == SimpleTag::Album)
        ++albumArtist;
      else if(simple.targetTypeValue() == SimpleTag::Track)
        ++trackArtist;
    }
    check(albumArtist == 1,
          std::string(phase) + ": the requested Album artist survives");
    check(trackArtist == 1,
          std::string(phase) + ": the unrelated Track artist is untouched");
  };
  auto *applied = dynamic_cast<TagLib::Matroska::Tag *>(file.tag());
  check(applied != nullptr, "the applied Matroska tag is typed");
  if(applied) inspect(*applied, "applied");

  check(file.save(), "the ALBUMARTIST edit saves");
  TagLib::ByteVectorStream reparsed(*stream.data());
  TagLib::Matroska::File reopened(&reparsed, false);
  auto *reopenedTag = dynamic_cast<TagLib::Matroska::Tag *>(reopened.tag());
  check(reopenedTag != nullptr, "the reopened Matroska tag is typed");
  if(reopenedTag) inspect(*reopenedTag, "reopened");
}

// Important: caller order is defined over the TARGETED Unicode values. A
// preserved eligible attribute (here a small binary) can occupy the extended
// content slot, so leaving it first lets the targeted values reopen exactly;
// the compensation must not rotate them past the ineligible tail.
void testAsfPreservedAttributeKeepsCallerOrder()
{
  const std::string large(40000, 'x');
  TagLib::ByteVectorStream stream(
    asfWithObjectOrder("TRACKTOTAL", {"1"}, false));
  TagLib::ASF::File file(&stream, false);
  check(file.isValid(), "the header-extension-first fixture parses");

  TagLib::ASF::AttributeList totals = file.tag()->attribute("TRACKTOTAL");
  totals.append(TagLib::ASF::Attribute(TagLib::ByteVector("\x01\x02", 2)));
  file.tag()->setAttribute("TRACKTOTAL", totals);

  Delta delta;
  delta.pair_intent.track.total.kind = PairSlotKind::Values;
  delta.pair_intent.track.total.values =
    TagLib::StringList({"A", "B", large.c_str()});
  delta.pair_intent.track.total.seq = 1;
  taglib_wasm::PhysicalPlan plan;
  check(taglib_wasm::build_physical_plan(&file, delta, plan).kind ==
          DeltaError::None,
        "the preserved-attribute plan is clean");
  const taglib_wasm::PhysicalEffects effects =
    taglib_wasm::execute_physical_plan(&file, plan);
  check(effects.error.kind == DeltaError::None,
        "the preserved-attribute total applies");
  check(effects.asfWrites.size() == 1 &&
          effects.asfWrites.front().targetedValues == 3,
        "the executor reports the three caller-supplied values");

  {
    taglib_wasm::ASFMultiValueRotationGuard guard(&file, effects.asfWrites);
    check(file.save(), "the preserved-attribute save succeeds");
  }
  TagLib::ByteVectorStream reparsed(*stream.data());
  TagLib::ASF::File reopened(&reparsed, false);
  const TagLib::ASF::AttributeList reread =
    reopened.tag()->attribute("TRACKTOTAL");
  TagLib::StringList unicode;
  bool binarySurvived = false;
  for(const auto &attribute : reread) {
    if(attribute.type() == TagLib::ASF::Attribute::BytesType)
      binarySurvived = true;
    else if(attribute.type() == TagLib::ASF::Attribute::UnicodeType)
      unicode.append(attribute.toString());
  }
  check(binarySurvived, "the preserved binary attribute survives");
  check(equals(unicode, {"A", "B", large.c_str()}),
        "the targeted Unicode values keep caller order");
}

// The owner taxonomy is ONE registration point. A fake row prepended to the
// same table feeds the union dispatcher's owner list, the WASI read snapshot's
// `_pairValidation` wire name and Embind's capability classifier, so adding a
// format is exactly one row and no consumer can drift.
void testOwnerTaxonomySingleRegistration()
{
  using namespace taglib_wasm;
  struct Fixture {
    const char *name;
    TagLib::ByteVector bytes;
    TagLib::File *(*open)(TagLib::IOStream *);
    std::vector<TagKind> owners;
    PairValidationKind kind;
    const char *wire;
  };
  const std::vector<Fixture> fixtures = {
    {"MPEG", mpegAudio(),
     [](TagLib::IOStream *s) -> TagLib::File * {
       return new TagLib::MPEG::File(s, false);
     },
     {TagKind::Id3v2, TagKind::Ape, TagKind::Id3v1},
     PairValidationKind::Folding, "folding"},
    {"FLAC", flacAudio(),
     [](TagLib::IOStream *s) -> TagLib::File * {
       return new TagLib::FLAC::File(s, false);
     },
     {TagKind::Xiph, TagKind::Id3v2, TagKind::Id3v1},
     PairValidationKind::Separate, "separate"},
    {"WAV", wavAudio(),
     [](TagLib::IOStream *s) -> TagLib::File * {
       return new TagLib::RIFF::WAV::File(s, false);
     },
     {TagKind::Id3v2, TagKind::Info}, PairValidationKind::Separate,
     "separate"},
    {"AIFF", aiffAudio(),
     [](TagLib::IOStream *s) -> TagLib::File * {
       return new TagLib::RIFF::AIFF::File(s, false);
     },
     {}, PairValidationKind::Separate, "separate"},
    {"APE", placeholderAudio(),
     [](TagLib::IOStream *s) -> TagLib::File * {
       return new TagLib::APE::File(s, false);
     },
     {TagKind::Ape, TagKind::Id3v1}, PairValidationKind::Separate,
     "separate"},
    {"MPC", placeholderAudio(),
     [](TagLib::IOStream *s) -> TagLib::File * {
       return new TagLib::MPC::File(s, false);
     },
     {TagKind::Ape, TagKind::Id3v1}, PairValidationKind::Separate,
     "separate"},
    {"WavPack", placeholderAudio(),
     [](TagLib::IOStream *s) -> TagLib::File * {
       return new TagLib::WavPack::File(s, false);
     },
     {TagKind::Ape, TagKind::Id3v1}, PairValidationKind::Separate,
     "separate"},
    {"TrueAudio", placeholderAudio(),
     [](TagLib::IOStream *s) -> TagLib::File * {
       return new TagLib::TrueAudio::File(s, false);
     },
     {TagKind::Id3v2, TagKind::Id3v1}, PairValidationKind::Folding,
     "folding"},
    {"DSDIFF", placeholderAudio(),
     [](TagLib::IOStream *s) -> TagLib::File * {
       return new TagLib::DSDIFF::File(s, false);
     },
     {TagKind::Id3v2, TagKind::Diin}, PairValidationKind::Folding,
     "folding"},
    {"DSF", dsfAudio(),
     [](TagLib::IOStream *s) -> TagLib::File * {
       return new TagLib::DSF::File(s, false);
     },
     {}, PairValidationKind::Folding, "folding"},
    {"MP4", placeholderAudio(),
     [](TagLib::IOStream *s) -> TagLib::File * {
       return new TagLib::MP4::File(s, false);
     },
     {}, PairValidationKind::Mp4, "mp4"},
    {"ASF", asfAudio(),
     [](TagLib::IOStream *s) -> TagLib::File * {
       return new TagLib::ASF::File(s, false);
     },
     {}, PairValidationKind::Separate, "separate"},
    {"Matroska", matroskaAudio(),
     [](TagLib::IOStream *s) -> TagLib::File * {
       return new TagLib::Matroska::File(s, false);
     },
     {}, PairValidationKind::Separate, "separate"},
  };
  for(const Fixture &fixture : fixtures) {
    TagLib::ByteVectorStream stream(fixture.bytes);
    std::unique_ptr<TagLib::File> file(fixture.open(&stream));
    const FormatPolicy policy = format_policy(file.get());
    check(policy.owners == fixture.owners,
          std::string(fixture.name) + ": the taxonomy owns its tag list");
    check(policy.pairValidation == fixture.kind,
          std::string(fixture.name) + ": the taxonomy owns the pair kind");
    check(owning_tags(file.get()) == fixture.owners,
          std::string(fixture.name) + ": the dispatcher consumes it");
    check(pair_validation_kind(file.get()) == fixture.kind,
          std::string(fixture.name) + ": the pair classifier consumes it");
    check(std::string(pair_validation_name(file.get())) == fixture.wire,
          std::string(fixture.name) +
              ": the wire name derives from the same taxonomy");
  }

  // Mutation probe: prepend a fake owner row and classify an MPEG file. The
  // SAME function that feeds both consumers returns the fake policy.
  std::vector<FormatRow> rows = {
    {[](const TagLib::File *file) {
       return dynamic_cast<const TagLib::MPEG::File *>(file) != nullptr;
     },
     {TagKind::Xiph, TagKind::Info}, PairValidationKind::Mp4,
     {TagKind::Xiph}}};
  rows.insert(rows.end(), format_rows().begin(), format_rows().end());
  TagLib::ByteVectorStream stream(mpegAudio());
  TagLib::MPEG::File mpeg(&stream, false);
  const FormatPolicy fake = classify_table(rows, &mpeg);
  check(fake.owners == std::vector<TagKind>{TagKind::Xiph, TagKind::Info},
        "a new row is the single owner registration");
  check(fake.propertyOwners == std::vector<TagKind>{TagKind::Xiph},
        "the same row is the single property-owner registration");
  check(fake.pairValidation == PairValidationKind::Mp4,
        "the same row is the single pair-kind registration");
  check(std::string(pair_validation_kind_name(fake.pairValidation)) == "mp4",
        "the wire name derives from the injected row");
}

struct Test {
  const char *name;
  void (*run)();
};

}  // namespace

int main()
{
  const Test tests[] = {
    {"a typed title delta broadcasts to every union tag",
     testTitleOnlyPreservesSecondaryTags},
    {"a property title delta never reaches the APEv2 tag",
     testPropertyTitleLeavesApeAlone},
    {"a property pair write never reaches the APEv2 tag",
     testPropertyPairWriteLeavesApeAlone},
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
    {"a pair mutation's APE binary collision rejects the whole save",
     testPairApeCollisionRejectsWholeSave},
    {"the pair collision is detected on a reconstruction target",
     testPairApeCollisionOnReconstruction},
    {"a nonbasic ASF edit keeps pair-owned attributes",
     testAsfNonbasicEditKeepsPairRecords},
    {"a nonbasic Matroska edit keeps pair-owned simple tags",
     testMatroskaNonbasicEditKeepsPairRecords},
    {"an ASF pair replacement keeps preserved same-name attributes",
     testAsfReplacementKeepsPreservedAttributes},
    {"a Matroska number edit keeps independent total records",
     testMatroskaNumberEditKeepsIndependentTotals},
    {"an excluded ID3v2 total preserves the joined pair",
     testExcludedId3v2TotalPreservesJoinedPair},
    {"a later secondary total list leaves the raw pair bare",
     testSecondaryLaterTotalListLeavesRawPairBare},
    {"a WAV number write cleans only the TXXX number description",
     testWavNumberWriteCleansTxxxNumberOnly},
    {"a Xiph disc edit keeps the track's TRACKNUM alias",
     testXiphDiscEditKeepsTrackNumAlias},
    {"an excluded ID3v1 track survives the reverse sync",
     testId3v1ExclusionSurvivesReverseSync},
    {"AIFF and DSF enumerate and mutate their own ID3v2 tag",
     testAiffAndDsfPairOwners},
    {"the ASF multi-value compensation is order-aware",
     testAsfMultiValueOrderAwareness},
    {"a preserved ASF attribute lets caller order reopen exactly",
     testAsfPreservedAttributeKeepsCallerOrder},
    {"a Matroska nonbasic edit keeps other target levels",
     testMatroskaNonbasicKeepsOtherTargetLevels},
    {"the owner taxonomy has one registration point",
     testOwnerTaxonomySingleRegistration},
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
