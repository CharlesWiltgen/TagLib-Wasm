// Contract tests for the write-delta format table
// (src/capi/taglib_write_delta.h).
//
// These tests pin the model, not the pinned library's behavior: which logical
// basic fields are owned by which physical tags, that clear and write select
// the same owners, and that preflight reports a format with no writable owner
// without touching the file. Tag mutation lives in the per-tag helpers
// (Tasks 2-4) and the dispatcher (Task 5); this binary does not write tags.
//
// Build and run: bash tests/run-write-delta.sh

#include "taglib_write_delta.h"

#include <apefile.h>
#include <asffile.h>
#include <dsdifffile.h>
#include <flacfile.h>
#include <matroskafile.h>
#include <mp4file.h>
#include <mpcfile.h>
#include <mpegfile.h>
#include <tbytevector.h>
#include <tbytevectorstream.h>
#include <tpropertymap.h>
#include <trueaudiofile.h>
#include <wavfile.h>
#include <wavpackfile.h>

#include <cstdio>
#include <initializer_list>
#include <string>
#include <vector>

using taglib_wasm::Delta;
using taglib_wasm::DeltaError;
using taglib_wasm::KeyDelta;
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

std::string text(const TagLib::String &value)
{
  return std::string(value.toCString(true));
}

const char *kindName(TagKind kind)
{
  switch(kind) {
  case TagKind::Id3v2: return "Id3v2";
  case TagKind::Ape:   return "Ape";
  case TagKind::Id3v1: return "Id3v1";
  case TagKind::Xiph:  return "Xiph";
  case TagKind::Info:  return "Info";
  case TagKind::Diin:  return "Diin";
  case TagKind::Other: return "Other";
  }
  return "?";
}

std::string kindsText(const std::vector<KeyDelta> &physical)
{
  std::string out = "[";
  for(const auto &delta : physical) {
    if(out.size() > 1)
      out += ", ";
    out += kindName(delta.kind);
  }
  return out + "]";
}

std::vector<TagKind> kindsOf(const std::vector<KeyDelta> &physical)
{
  std::vector<TagKind> kinds;
  for(const auto &delta : physical)
    kinds.push_back(delta.kind);
  return kinds;
}

// The seven Tag interface fields a public write can reach.
const char *const BASIC_FIELDS[] = {
  "TITLE", "ARTIST", "ALBUM", "COMMENT", "GENRE", "DATE", "TRACKNUMBER",
};
constexpr size_t BASIC_FIELD_COUNT = sizeof(BASIC_FIELDS) / sizeof(BASIC_FIELDS[0]);

Delta fieldDelta(const char *key, std::initializer_list<const char *> values,
                 bool remove = false)
{
  KeyDelta entry{TagKind::Other, TagLib::String(key), TagLib::StringList(), remove};
  for(const char *value : values)
    entry.values.append(TagLib::String(value));
  Delta delta;
  delta.entries.push_back(entry);
  return delta;
}

Delta sevenFieldDelta()
{
  Delta delta;
  for(const char *field : BASIC_FIELDS) {
    KeyDelta entry{TagKind::Other, TagLib::String(field), TagLib::StringList(), false};
    entry.values.append(TagLib::String(std::string(field) + "-value"));
    delta.entries.push_back(entry);
  }
  return delta;
}

template<typename FileT>
std::vector<KeyDelta> physicalFor(const TagLib::ByteVector &bytes, const Delta &delta)
{
  TagLib::ByteVectorStream stream(bytes);
  FileT file(&stream, false);
  return taglib_wasm::physical_deltas(&file, delta);
}

template<typename FileT>
DeltaError preflightFor(const TagLib::ByteVector &bytes, const Delta &delta)
{
  TagLib::ByteVectorStream stream(bytes);
  FileT file(&stream, false);
  return taglib_wasm::preflight_delta(&file, delta);
}

// --- minimal fixtures, copied from tests/capi/write-semantics.test.cpp ------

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

TagLib::ByteVector wavAudio()
{
  TagLib::ByteVector data("RIFF");
  data.append(TagLib::ByteVector::fromUInt(36, false));
  data.append(TagLib::ByteVector("WAVE"));
  data.append(TagLib::ByteVector("fmt "));
  data.append(TagLib::ByteVector::fromUInt(16, false));
  data.append(TagLib::ByteVector::fromShort(1, false));  // PCM
  data.append(TagLib::ByteVector::fromShort(1, false));  // mono
  data.append(TagLib::ByteVector::fromUInt(8000, false));
  data.append(TagLib::ByteVector::fromUInt(8000, false));
  data.append(TagLib::ByteVector::fromShort(1, false));
  data.append(TagLib::ByteVector::fromShort(8, false));
  data.append(TagLib::ByteVector("data"));
  data.append(TagLib::ByteVector::fromUInt(0, false));
  return data;
}

TagLib::ByteVector flacAudio()
{
  TagLib::ByteVector data("fLaC");
  data.append(static_cast<char>(0x80));  // last block + STREAMINFO
  data.append(TagLib::ByteVector("\x00\x00\x22", 3));
  TagLib::ByteVector info(34, '\0');
  info[0] = 0x10;
  info[1] = 0x00;  // min block size 4096
  info[2] = 0x10;
  info[3] = 0x00;  // max block size 4096
  constexpr unsigned long long packed =
    (44100ULL << 44) | (1ULL << 41) | (15ULL << 36);  // 44.1 kHz, mono, 16 bits
  for(int i = 0; i < 8; ++i)
    info[10 + i] = static_cast<char>((packed >> (56 - 8 * i)) & 0xFF);
  data.append(info);
  return data;
}

TagLib::ByteVector asfAudio()
{
  // Header object + the two mandatory header objects, nothing else.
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
  // EBML header (empty) + an empty Segment of unknown size.
  TagLib::ByteVector data("\x1A\x45\xDF\xA3", 4);
  data.append(TagLib::ByteVector("\x80", 1));
  data.append(TagLib::ByteVector("\x18\x53\x80\x67", 4));
  data.append(TagLib::ByteVector("\x01\xFF\xFF\xFF\xFF\xFF\xFF\xFF", 8));
  return data;
}

// For formats the table excludes, the file type is all the model reads, so a
// short placeholder is enough to construct the right class.
TagLib::ByteVector placeholderAudio()
{
  return TagLib::ByteVector("TAGLIB-WRITE-DELTA", 18);
}

// --- tests -----------------------------------------------------------------

void checkMapping(const char *format,
                  const std::vector<KeyDelta> &physical,
                  std::initializer_list<TagKind> owners)
{
  const std::vector<TagKind> ownerList(owners);
  const size_t expected = BASIC_FIELD_COUNT * ownerList.size();
  check(physical.size() == expected,
        std::string(format) + ": owner count, got " + kindsText(physical) +
          " for " + std::to_string(BASIC_FIELD_COUNT) + " fields");
  if(physical.size() != expected)
    return;
  for(size_t field = 0; field < BASIC_FIELD_COUNT; ++field) {
    for(size_t owner = 0; owner < ownerList.size(); ++owner) {
      const KeyDelta &delta = physical[field * ownerList.size() + owner];
      check(delta.kind == ownerList[owner],
            std::string(format) + ": " + BASIC_FIELDS[field] + " owner " +
              std::to_string(owner) + " is " + kindName(ownerList[owner]) +
              ", got " + kindName(delta.kind));
      check(text(delta.key) == BASIC_FIELDS[field],
            std::string(format) + ": " + BASIC_FIELDS[field] + " keeps its key");
      check(delta.values.size() == 1 &&
              text(delta.values.front()) == std::string(BASIC_FIELDS[field]) + "-value",
            std::string(format) + ": " + BASIC_FIELDS[field] + " keeps its values");
      check(!delta.remove, std::string(format) + ": write is not a remove");
    }
  }
}

void testFormatTable()
{
  const Delta delta = sevenFieldDelta();
  checkMapping("MPEG",
               physicalFor<TagLib::MPEG::File>(mpegAudio(), delta),
               {TagKind::Id3v2, TagKind::Ape, TagKind::Id3v1});
  checkMapping("FLAC",
               physicalFor<TagLib::FLAC::File>(flacAudio(), delta),
               {TagKind::Xiph, TagKind::Id3v2, TagKind::Id3v1});
  checkMapping("WAV",
               physicalFor<TagLib::RIFF::WAV::File>(wavAudio(), delta),
               {TagKind::Id3v2, TagKind::Info});
  checkMapping("APE",
               physicalFor<TagLib::APE::File>(placeholderAudio(), delta),
               {TagKind::Ape, TagKind::Id3v1});
  checkMapping("MPC",
               physicalFor<TagLib::MPC::File>(placeholderAudio(), delta),
               {TagKind::Ape, TagKind::Id3v1});
  checkMapping("WavPack",
               physicalFor<TagLib::WavPack::File>(placeholderAudio(), delta),
               {TagKind::Ape, TagKind::Id3v1});
  checkMapping("TrueAudio",
               physicalFor<TagLib::TrueAudio::File>(placeholderAudio(), delta),
               {TagKind::Id3v2, TagKind::Id3v1});

  // DSDIFF is a union too, but DIIN carries only a title and an artist, so the
  // physical set is per-field rather than seven-times-N (write-intent review
  // #9): every basic key reaches ID3v2; TITLE and ARTIST also reach DIIN.
  const std::vector<KeyDelta> dsdiff =
    physicalFor<TagLib::DSDIFF::File>(placeholderAudio(), delta);
  check(kindsOf(dsdiff) == std::vector<TagKind>{
          TagKind::Id3v2, TagKind::Diin,  // TITLE
          TagKind::Id3v2, TagKind::Diin,  // ARTIST
          TagKind::Id3v2,                 // ALBUM
          TagKind::Id3v2,                 // COMMENT
          TagKind::Id3v2,                 // GENRE
          TagKind::Id3v2,                 // DATE
          TagKind::Id3v2,                 // TRACKNUMBER
        },
        "DSDIFF owners are per-field, got " + kindsText(dsdiff));

  // Nonbasic properties go to the format's primary tag only (Task 5 routes
  // them there so a write never fabricates a frame on a secondary tag).
  const Delta nonbasic = fieldDelta("MUSICBRAINZ_TRACKID", {"id"});
  check(kindsOf(physicalFor<TagLib::MPEG::File>(mpegAudio(), nonbasic)) ==
          std::vector<TagKind>{TagKind::Id3v2},
        "MPEG nonbasic key goes to ID3v2 only");
  check(kindsOf(physicalFor<TagLib::FLAC::File>(flacAudio(), nonbasic)) ==
          std::vector<TagKind>{TagKind::Xiph},
        "FLAC nonbasic key goes to Xiph only");
  check(kindsOf(physicalFor<TagLib::RIFF::WAV::File>(wavAudio(), nonbasic)) ==
          std::vector<TagKind>{TagKind::Id3v2},
        "WAV nonbasic key goes to ID3v2 only");
  check(kindsOf(physicalFor<TagLib::APE::File>(placeholderAudio(), nonbasic)) ==
          std::vector<TagKind>{TagKind::Ape},
        "APE nonbasic key goes to APEv2 only");
  check(kindsOf(physicalFor<TagLib::DSDIFF::File>(placeholderAudio(), nonbasic)) ==
          std::vector<TagKind>{TagKind::Id3v2},
        "DSDIFF nonbasic key goes to ID3v2 only");
}

template<typename FileT>
void checkExcluded(const char *format, const TagLib::ByteVector &bytes)
{
  const Delta delta = sevenFieldDelta();
  const std::vector<KeyDelta> physical = physicalFor<FileT>(bytes, delta);
  check(physical.empty(), std::string(format) + ": physical_deltas is empty, got " +
                            kindsText(physical));
  const std::vector<KeyDelta> nonbasic =
    physicalFor<FileT>(bytes, fieldDelta("MUSICBRAINZ_TRACKID", {"id"}));
  check(nonbasic.empty(),
        std::string(format) + ": a nonbasic key has no owner, got " +
          kindsText(nonbasic));
  const DeltaError error = preflightFor<FileT>(bytes, delta);
  check(error.kind == DeltaError::NoWritableOwner,
        std::string(format) + ": preflight reports NoWritableOwner");
  check(text(error.key) == "TITLE",
        std::string(format) + ": preflight names the first logical key, got \"" +
          text(error.key) + "\"");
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

void testExcludedPreflightDoesNotMutate()
{
  checkExcluded<TagLib::ASF::File>("ASF", asfAudio());
  checkExcluded<TagLib::Matroska::File>("Matroska", matroskaAudio());
  checkExcluded<TagLib::MP4::File>("MP4", placeholderAudio());

  const TagLib::ByteVector fixture = asfWithTitle();
  TagLib::ByteVectorStream stream(fixture);
  TagLib::ASF::File file(&stream, false);
  check(text(file.tag()->title()) == "Original", "ASF fixture starts with a title");
  const TagLib::PropertyMap propertiesBefore = file.properties();
  const TagLib::ByteVector bytesBefore = *stream.data();

  const DeltaError error =
    taglib_wasm::preflight_delta(&file, fieldDelta("TITLE", {"New"}));
  check(error.kind == DeltaError::NoWritableOwner, "ASF has no writable owner");
  check(file.tag()->title() == "Original", "ASF title is unchanged");
  check(file.properties() == propertiesBefore, "ASF properties are unchanged");
  check(*stream.data() == bytesBefore, "ASF bytes are unchanged");

  TagLib::ByteVectorStream mpegStream(mpegAudio());
  TagLib::MPEG::File mpeg(&mpegStream, false);
  const TagLib::ByteVector mpegBefore = *mpegStream.data();
  const DeltaError clean =
    taglib_wasm::preflight_delta(&mpeg, fieldDelta("TITLE", {"New"}));
  check(clean.kind == DeltaError::None, "MPEG preflight is clean");
  check(*mpegStream.data() == mpegBefore, "a clean preflight writes nothing");
}

void checkWriteVsClear(const char *format,
                       const std::vector<KeyDelta> &write,
                       const std::vector<KeyDelta> &clear,
                       std::initializer_list<TagKind> owners)
{
  const std::vector<TagKind> ownerList(owners);
  check(write.size() == ownerList.size() && clear.size() == ownerList.size(),
        std::string(format) + ": write and clear both hit every owner");
  if(write.size() != clear.size())
    return;
  check(kindsOf(write) == kindsOf(clear),
        std::string(format) + ": same owner set, got " + kindsText(write) +
          " vs " + kindsText(clear));
  for(size_t i = 0; i < write.size(); ++i) {
    check(text(write[i].key) == text(clear[i].key),
          std::string(format) + ": same key at " + std::to_string(i));
    check(write[i].values.size() == 1 && text(write[i].values.front()) == "New Artist",
          std::string(format) + ": write carries the value at " + std::to_string(i));
    check(!write[i].remove && clear[i].remove,
          std::string(format) + ": only the remove flag differs at " + std::to_string(i));
    check(clear[i].values.isEmpty(),
          std::string(format) + ": clear carries no values at " + std::to_string(i));
  }
}

void testClearAndWriteOwnerSets()
{
  const Delta write = fieldDelta("ARTIST", {"New Artist"});
  const Delta clear = fieldDelta("ARTIST", {}, true);
  checkWriteVsClear("MPEG",
                    physicalFor<TagLib::MPEG::File>(mpegAudio(), write),
                    physicalFor<TagLib::MPEG::File>(mpegAudio(), clear),
                    {TagKind::Id3v2, TagKind::Ape, TagKind::Id3v1});
  checkWriteVsClear("FLAC",
                    physicalFor<TagLib::FLAC::File>(flacAudio(), write),
                    physicalFor<TagLib::FLAC::File>(flacAudio(), clear),
                    {TagKind::Xiph, TagKind::Id3v2, TagKind::Id3v1});
  checkWriteVsClear("WAV",
                    physicalFor<TagLib::RIFF::WAV::File>(wavAudio(), write),
                    physicalFor<TagLib::RIFF::WAV::File>(wavAudio(), clear),
                    {TagKind::Id3v2, TagKind::Info});
  checkWriteVsClear("APE",
                    physicalFor<TagLib::APE::File>(placeholderAudio(), write),
                    physicalFor<TagLib::APE::File>(placeholderAudio(), clear),
                    {TagKind::Ape, TagKind::Id3v1});
  checkWriteVsClear("TrueAudio",
                    physicalFor<TagLib::TrueAudio::File>(placeholderAudio(), write),
                    physicalFor<TagLib::TrueAudio::File>(placeholderAudio(), clear),
                    {TagKind::Id3v2, TagKind::Id3v1});
}

void testId3v1ExcludedForMultiValue()
{
  const Delta multi = fieldDelta("ARTIST", {"A", "B"});
  const std::vector<KeyDelta> mpeg =
    physicalFor<TagLib::MPEG::File>(mpegAudio(), multi);
  check(kindsOf(mpeg) == std::vector<TagKind>{TagKind::Id3v2, TagKind::Ape},
        "MPEG multi-value write skips ID3v1, got " + kindsText(mpeg));
  for(const auto &delta : mpeg)
    check(delta.values.size() == 2, "MPEG multi-value owner keeps both values");

  const std::vector<KeyDelta> flac =
    physicalFor<TagLib::FLAC::File>(flacAudio(), multi);
  check(kindsOf(flac) == std::vector<TagKind>{TagKind::Xiph, TagKind::Id3v2},
        "FLAC multi-value write skips ID3v1, got " + kindsText(flac));

  const std::vector<KeyDelta> tta =
    physicalFor<TagLib::TrueAudio::File>(placeholderAudio(), multi);
  check(kindsOf(tta) == std::vector<TagKind>{TagKind::Id3v2},
        "TrueAudio multi-value write skips ID3v1, got " + kindsText(tta));

  const std::vector<KeyDelta> ape =
    physicalFor<TagLib::APE::File>(placeholderAudio(), multi);
  check(kindsOf(ape) == std::vector<TagKind>{TagKind::Ape},
        "APE multi-value write skips ID3v1, got " + kindsText(ape));

  const Delta single = fieldDelta("ARTIST", {"A"});
  const std::vector<KeyDelta> singleMpeg =
    physicalFor<TagLib::MPEG::File>(mpegAudio(), single);
  check(kindsOf(singleMpeg) ==
          std::vector<TagKind>{TagKind::Id3v2, TagKind::Ape, TagKind::Id3v1},
        "a single value still reaches ID3v1, got " + kindsText(singleMpeg));
}

struct Test {
  const char *name;
  void (*run)();
};

}  // namespace

int main()
{
  const Test tests[] = {
    {"physical_deltas maps the seven fields to the correct owning tags for every format",
     testFormatTable},
    {"an excluded format reports NoWritableOwner and preflight mutates nothing",
     testExcludedPreflightDoesNotMutate},
    {"a clear and a write produce the same owner set", testClearAndWriteOwnerSets},
    {"ID3v1 is excluded for multi-value writes", testId3v1ExcludedForMultiValue},
  };

  for(const auto &test : tests) {
    g_test = test.name;
    std::printf("RUN  %s\n", test.name);
    test.run();
  }

  if(g_failures == 0) {
    std::printf("ALL CONTRACT TESTS PASSED (%zu tests)\n",
                sizeof(tests) / sizeof(tests[0]));
    return 0;
  }
  std::printf("%d CHECK(S) FAILED\n", g_failures);
  return 1;
}
