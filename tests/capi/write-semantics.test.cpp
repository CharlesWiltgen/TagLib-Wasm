// Write-semantics characterization probes for the pinned TagLib submodule.
//
// These probes document how TagLib 2.3.2 (lib/taglib, see
// README-write-semantics.md for the exact commit) renders and reparses tag
// writes. They are NOT a product contract: the binary lives outside
// `pnpm exec vp test` and describes the pinned library only. Update an
// expectation only when the TagLib pin changes, and record the change in
// README-write-semantics.md.
//
// Every probe builds its own fixture with TagLib::ByteVectorStream, lets
// TagLib write the tag, then renders to bytes and REPARSES a fresh file
// object before asserting. Assertions are on reparsed tags or on the raw
// rendered bytes, never on the in-memory object alone.
//
// Build and run: bash tests/run-write-semantics.sh

#include <cstdio>
#include <functional>
#include <initializer_list>
#include <string>
#include <utility>

#include <apetag.h>
#include <apeitem.h>
#include <asfattribute.h>
#include <asffile.h>
#include <asftag.h>
#include <commentsframe.h>
#include <flacfile.h>
#include <id3v1tag.h>
#include <id3v2framefactory.h>
#include <id3v2tag.h>
#include <infotag.h>
#include <matroskafile.h>
#include <matroskasimpletag.h>
#include <matroskatag.h>
#include <mpegfile.h>
#include <tbytevector.h>
#include <tbytevectorstream.h>
#include <textidentificationframe.h>
#include <tpropertymap.h>
#include <tstring.h>
#include <tstringlist.h>
#include <wavfile.h>
#include <xiphcomment.h>

using namespace TagLib;
using namespace TagLib::ID3v2;

namespace {

int g_failures = 0;
std::string g_probe;

void check(bool condition, const std::string &what)
{
  if(!condition) {
    std::printf("FAIL [%s] %s\n", g_probe.c_str(), what.c_str());
    ++g_failures;
  }
}

void note(const std::string &message)
{
  std::printf("    [%s] %s\n", g_probe.c_str(), message.c_str());
}

std::string text(const String &s)
{
  return std::string(s.toCString(true));
}

std::string text(const StringList &list)
{
  std::string out = "[";
  for(unsigned int i = 0; i < list.size(); ++i) {
    if(i > 0)
      out += ", ";
    out += "\"" + text(list[i]) + "\"";
  }
  return out + "]";
}

PropertyMap propertyMap(std::initializer_list<std::pair<const char *, StringList>> entries)
{
  PropertyMap map;
  for(const auto &[key, values] : entries)
    map.insert(key, values);
  return map;
}

bool equals(const StringList &actual, std::initializer_list<const char *> expected)
{
  if(actual.size() != expected.size())
    return false;
  unsigned int i = 0;
  for(const char *value : expected) {
    if(actual[i] != String(value))
      return false;
    ++i;
  }
  return true;
}

ByteVector fixedBytes(const std::string &value, int width)
{
  ByteVector bytes(value.c_str(), static_cast<unsigned int>(value.size()));
  bytes.resize(width);
  return bytes;
}

ByteVector mpegAudio()
{
  // Three MPEG-1 Layer III frames, 128 kbps, 44.1 kHz: 144 * 128000 / 44100.
  ByteVector frame(417, '\0');
  frame[0] = static_cast<char>(0xFF);
  frame[1] = static_cast<char>(0xFB);
  frame[2] = static_cast<char>(0x90);
  frame[3] = '\0';
  ByteVector audio;
  for(int i = 0; i < 3; ++i)
    audio.append(frame);
  return audio;
}

ByteVector wavAudio()
{
  ByteVector data("RIFF");
  data.append(ByteVector::fromUInt(36, false));
  data.append(ByteVector("WAVE"));
  data.append(ByteVector("fmt "));
  data.append(ByteVector::fromUInt(16, false));
  data.append(ByteVector::fromShort(1, false));  // PCM
  data.append(ByteVector::fromShort(1, false));  // mono
  data.append(ByteVector::fromUInt(8000, false));
  data.append(ByteVector::fromUInt(8000, false));
  data.append(ByteVector::fromShort(1, false));
  data.append(ByteVector::fromShort(8, false));
  data.append(ByteVector("data"));
  data.append(ByteVector::fromUInt(0, false));
  return data;
}

ByteVector asfAudio()
{
  // Header object + the two mandatory header objects, nothing else.
  const ByteVector headerGuid(
    "\x30\x26\xB2\x75\x8E\x66\xCF\x11\xA6\xD9\x00\xAA\x00\x62\xCE\x6C", 16);
  const ByteVector filePropertiesGuid(
    "\xA1\xDC\xAB\x8C\x47\xA9\xCF\x11\x8E\xE4\x00\xC0\x0C\x20\x53\x65", 16);
  const ByteVector streamPropertiesGuid(
    "\x91\x07\xDC\xB7\xB7\xA9\xCF\x11\x8E\xE6\x00\xC0\x0C\x20\x53\x65", 16);

  ByteVector data(headerGuid);
  data.append(ByteVector::fromLongLong(30 + 88 + 94, false));
  data.append(ByteVector::fromUInt(2, false));
  data.append(ByteVector("\x01\x02", 2));

  data.append(filePropertiesGuid);
  data.append(ByteVector::fromLongLong(88, false));
  data.append(ByteVector(64, '\0'));

  data.append(streamPropertiesGuid);
  data.append(ByteVector::fromLongLong(94, false));
  data.append(ByteVector(70, '\0'));
  return data;
}

ByteVector matroskaAudio()
{
  // EBML header (empty) + an empty Segment of unknown size.
  ByteVector data("\x1A\x45\xDF\xA3", 4);
  data.append(ByteVector("\x80", 1));
  data.append(ByteVector("\x18\x53\x80\x67", 4));
  data.append(ByteVector("\x01\xFF\xFF\xFF\xFF\xFF\xFF\xFF", 8));
  return data;
}

ByteVector flacAudio()
{
  ByteVector data("fLaC");
  data.append(static_cast<char>(0x80));  // last block + STREAMINFO
  data.append(ByteVector("\x00\x00\x22", 3));
  ByteVector info(34, '\0');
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

ByteVector id3v1Block(const std::string &title, const std::string &artist,
                      const std::string &album, const std::string &year,
                      const ByteVector &comment30, unsigned char genre = 12)
{
  ByteVector data("TAG");
  data.append(fixedBytes(title, 30));
  data.append(fixedBytes(artist, 30));
  data.append(fixedBytes(album, 30));
  data.append(fixedBytes(year, 4));
  data.append(comment30);
  data.append(static_cast<char>(genre));
  return data;
}

TextIdentificationFrame *textFrame(const char *id, const StringList &values)
{
  auto *frame = new TextIdentificationFrame(ByteVector(id), String::UTF8);
  frame->setText(values);
  return frame;
}

CommentsFrame *commentFrame(const char *description, const char *value)
{
  auto *frame = new CommentsFrame(String::UTF8);
  frame->setDescription(String(description));
  frame->setText(String(value));
  return frame;
}

UserTextIdentificationFrame *userTextFrame(const char *description, const StringList &values)
{
  return new UserTextIdentificationFrame(String(description), values, String::UTF8);
}

ByteVector makeMpegWithId3v2(const std::function<void(ID3v2::Tag *)> &build)
{
  ByteVectorStream stream(mpegAudio());
  {
    MPEG::File file(&stream, false);
    build(file.ID3v2Tag(true));
    file.save(MPEG::File::ID3v2, File::StripNone, ID3v2::v4, File::DoNotDuplicate);
  }
  return *stream.data();
}

ByteVector makeMpegWithApe(const std::function<void(APE::Tag *)> &build)
{
  ByteVectorStream stream(mpegAudio());
  {
    MPEG::File file(&stream, false);
    build(file.APETag(true));
    file.save(MPEG::File::APE, File::StripNone, ID3v2::v4, File::DoNotDuplicate);
  }
  return *stream.data();
}

ByteVector makeWav(const std::function<void(RIFF::Info::Tag *)> &build)
{
  ByteVectorStream stream(wavAudio());
  {
    RIFF::WAV::File file(&stream, false);
    build(file.InfoTag());
    file.save(RIFF::WAV::File::Info);
  }
  return *stream.data();
}

ByteVector makeAsf(const std::function<void(ASF::Tag *)> &build)
{
  ByteVectorStream stream(asfAudio());
  {
    ASF::File file(&stream, false);
    build(file.tag());
    file.save();
  }
  return *stream.data();
}

ByteVector flacWithHandRenderedId3v2(const std::function<void(ID3v2::Tag *)> &build)
{
  // TagLib always writes a VorbisComment block on save, so a fixture that must
  // have an ID3v2 tag and no Xiph comment has to be assembled by hand: render
  // the ID3v2 tag in memory and prepend it to a bare FLAC stream.
  ID3v2::Tag tag;
  build(&tag);
  ByteVector data = tag.render();
  data.append(flacAudio());
  return data;
}

// ---------------------------------------------------------------------------
// APE
// ---------------------------------------------------------------------------

void probeApeTextRemoveReplace()
{
  const ByteVector fixture = makeMpegWithApe([](APE::Tag *ape) {
    ape->addValue("TITLE", "Title", true);
    ape->addValue("ARTIST", "Artist", true);
    ape->addValue("CUSTOM", "Custom", true);
  });

  ByteVectorStream stream(fixture);
  MPEG::File file(&stream, false);
  APE::Tag *ape = file.APETag(false);
  check(ape && ape->itemListMap().size() == 3, "fixture holds three text items");
  ape->removeItem("ARTIST");
  file.save(MPEG::File::APE, File::StripNone, ID3v2::v4, File::DoNotDuplicate);
  const ByteVector afterRemove = *stream.data();

  ByteVectorStream removed(afterRemove);
  MPEG::File removedFile(&removed, false);
  APE::Tag *removedApe = removedFile.APETag(false);
  check(removedApe && removedApe->itemListMap().size() == 2, "removeItem drops exactly one item");
  check(removedApe->itemListMap().contains("TITLE"), "untouched TITLE survives removeItem");
  check(removedApe->itemListMap().contains("CUSTOM"), "untouched CUSTOM survives removeItem");
  check(!removedApe->itemListMap().contains("ARTIST"), "removed ARTIST is absent after reparse");
  note("removeItem: 3 text items -> " +
       std::to_string(removedApe->itemListMap().size()) + " items");

  removedApe->addValue("ARTIST", "New Artist", true);
  removedFile.save(MPEG::File::APE, File::StripNone, ID3v2::v4, File::DoNotDuplicate);
  const ByteVector afterReplace = *removed.data();

  ByteVectorStream replaced(afterReplace);
  MPEG::File replacedFile(&replaced, false);
  APE::Tag *replacedApe = replacedFile.APETag(false);
  check(replacedApe && replacedApe->itemListMap().contains("ARTIST"),
        "replacement creates the text item");
  check(equals(replacedApe->itemListMap().value("ARTIST").values(), {"New Artist"}),
        "replacement holds exactly the new value");
  note("addValue(replace=true): ARTIST = " +
       text(replacedApe->itemListMap().value("ARTIST").values()));
}

void probeApeBinaryLocator()
{
  const ByteVector cover("\x01\x02\x03", 3);
  const ByteVector fixture = makeMpegWithApe([&](APE::Tag *ape) {
    ape->addValue("ARTIST", "Artist", true);
    ape->setItem("COVER", APE::Item("COVER", cover, true));
    APE::Item locator("LOCATOR", ByteVector("http://example.com/x", 20), true);
    locator.setType(APE::Item::Locator);
    ape->setItem("LOCATOR", locator);
  });

  ByteVectorStream stream(fixture);
  MPEG::File file(&stream, false);
  APE::Tag *ape = file.APETag(false);
  check(ape && ape->itemListMap().value("COVER").type() == APE::Item::Binary,
        "fixture COVER is Binary");
  check(ape->itemListMap().value("LOCATOR").type() == APE::Item::Locator,
        "fixture LOCATOR is Locator");

  ape->removeItem("ARTIST");
  file.save(MPEG::File::APE, File::StripNone, ID3v2::v4, File::DoNotDuplicate);

  ByteVectorStream reparsed(*stream.data());
  MPEG::File reparsedFile(&reparsed, false);
  APE::Tag *after = reparsedFile.APETag(false);
  check(after && !after->itemListMap().contains("ARTIST"), "text item removed");
  check(after->itemListMap().value("COVER").type() == APE::Item::Binary,
        "binary item keeps its type");
  check(after->itemListMap().value("COVER").binaryData() == cover,
        "binary item keeps its bytes");
  check(after->itemListMap().value("LOCATOR").type() == APE::Item::Locator,
        "locator item keeps its type");
  check(after->itemListMap().value("LOCATOR").binaryData() == ByteVector("http://example.com/x", 20),
        "locator item keeps its value");
  note("removeItem(text): binary and locator items survive");

  // Tag::setProperties is text-only in its removal pass.
  after->setProperties(propertyMap({{"TITLE", StringList{"T"}}}));
  reparsedFile.save(MPEG::File::APE, File::StripNone, ID3v2::v4, File::DoNotDuplicate);

  ByteVectorStream second(*reparsed.data());
  MPEG::File secondFile(&second, false);
  APE::Tag *final = secondFile.APETag(false);
  check(final->itemListMap().contains("TITLE"), "setProperties writes TITLE");
  check(final->itemListMap().contains("COVER"), "setProperties preserves the binary item");
  check(final->itemListMap().contains("LOCATOR"), "setProperties preserves the locator item");
  check(final->itemListMap().size() == 3, "setProperties drops only untargeted text items");
  note("setProperties({TITLE}): items = " +
       std::to_string(final->itemListMap().size()) + " (TITLE, COVER, LOCATOR)");
}

void probeApeAliasCoexistence()
{
  const ByteVector fixture = makeMpegWithApe([](APE::Tag *ape) {
    ape->addValue("YEAR", "1980", true);
    ape->addValue("DATE", "1990", true);
    ape->addValue("TRACK", "3", true);
    ape->addValue("TRACKNUMBER", "9", true);
  });

  ByteVectorStream stream(fixture);
  MPEG::File file(&stream, false);
  APE::Tag *ape = file.APETag(false);
  check(ape->itemListMap().size() == 4, "fixture stores YEAR, DATE, TRACK, TRACKNUMBER");
  check(ape->year() == 1980, "year() reads only the YEAR item");
  check(ape->track() == 3, "track() reads only the TRACK item");
  check(equals(ape->properties().value("DATE"), {"1990", "1980"}),
        "properties() DATE merges literal DATE then YEAR");
  check(equals(ape->properties().value("TRACKNUMBER"), {"3", "9"}),
        "properties() TRACKNUMBER merges TRACK then literal TRACKNUMBER");
  note("year()=" + std::to_string(ape->year()) + " track()=" + std::to_string(ape->track()));
  note("properties() DATE=" + text(ape->properties().value("DATE")) +
       " TRACKNUMBER=" + text(ape->properties().value("TRACKNUMBER")));

  ape->setProperties(propertyMap({{"DATE", StringList{"1999"}},
                                  {"TRACKNUMBER", StringList{"7"}}}));
  file.save(MPEG::File::APE, File::StripNone, ID3v2::v4, File::DoNotDuplicate);

  ByteVectorStream reparsed(*stream.data());
  MPEG::File reparsedFile(&reparsed, false);
  APE::Tag *after = reparsedFile.APETag(false);
  check(after->itemListMap().size() == 2, "setProperties collapses the alias pairs");
  check(!after->itemListMap().contains("DATE"),
        "legacy DATE item is removed by the alias rewrite");
  check(after->itemListMap().value("YEAR").values() == StringList{"1999"},
        "canonical YEAR receives the DATE write");
  check(after->itemListMap().value("TRACK").values() == StringList{"7"},
        "canonical TRACK receives the TRACKNUMBER write");
  check(!after->itemListMap().contains("TRACKNUMBER"),
        "literal TRACKNUMBER item is removed by the alias rewrite");
  note("setProperties({DATE,TRACKNUMBER}) leaves items: " +
       std::string(after->itemListMap().contains("YEAR") ? "YEAR " : "") +
       std::string(after->itemListMap().contains("TRACK") ? "TRACK" : ""));
}

void probeApeBinaryCollision()
{
  const ByteVector fixture = makeMpegWithApe([](APE::Tag *ape) {
    ape->setItem("ARTIST", APE::Item("ARTIST", ByteVector("\xFE\xED\xFA\xCE", 4), true));
  });

  ByteVectorStream stream(fixture);
  MPEG::File file(&stream, false);
  APE::Tag *ape = file.APETag(false);
  check(ape->itemListMap().value("ARTIST").type() == APE::Item::Binary,
        "fixture ARTIST is Binary");
  ape->setProperties(propertyMap({{"ARTIST", StringList{"text value"}}}));
  file.save(MPEG::File::APE, File::StripNone, ID3v2::v4, File::DoNotDuplicate);

  ByteVectorStream reparsed(*stream.data());
  MPEG::File reparsedFile(&reparsed, false);
  APE::Tag *after = reparsedFile.APETag(false);
  check(after->itemListMap().value("ARTIST").type() == APE::Item::Text,
        "a text write silently retypes the binary item as Text");
  check(after->itemListMap().value("ARTIST").binaryData().isEmpty(),
        "the binary payload is gone");
  check(equals(after->itemListMap().value("ARTIST").values(), {"text value"}),
        "the text value replaced the binary payload");
  note("binary ARTIST + text write -> type Text, payload lost, no error");
}

// ---------------------------------------------------------------------------
// ID3v2
// ---------------------------------------------------------------------------

void probeId3RemoveOneFrame()
{
  const ByteVector fixture = makeMpegWithId3v2([](ID3v2::Tag *tag) {
    tag->addFrame(textFrame("TIT2", {"Title"}));
    tag->addFrame(textFrame("TPE1", {"Artist"}));
    tag->addFrame(textFrame("TALB", {"Album"}));
    tag->addFrame(userTextFrame("iTunNORM", {"NORM"}));
    tag->addFrame(commentFrame("iTunSMPB", "SMPB"));
  });

  ByteVectorStream stream(fixture);
  MPEG::File file(&stream, false);
  ID3v2::Tag *tag = file.ID3v2Tag(false);
  check(tag && tag->frameList().size() == 5, "fixture holds five frames");

  const ByteVector tit2 = tag->frameList("TIT2").front()->render();
  const ByteVector talb = tag->frameList("TALB").front()->render();
  const ByteVector txxx = tag->frameList("TXXX").front()->render();
  const ByteVector comm = tag->frameList("COMM").front()->render();

  tag->removeFrames("TPE1");
  file.save(MPEG::File::ID3v2, File::StripNone, ID3v2::v4, File::DoNotDuplicate);

  ByteVectorStream reparsed(*stream.data());
  MPEG::File reparsedFile(&reparsed, false);
  ID3v2::Tag *after = reparsedFile.ID3v2Tag(false);
  check(after && after->frameList("TPE1").isEmpty(), "TPE1 is removed");
  check(after->frameList().size() == 4, "four frames remain");
  check(after->frameList("TIT2").front()->render() == tit2, "TIT2 payload is unchanged");
  check(after->frameList("TALB").front()->render() == talb, "TALB payload is unchanged");
  check(after->frameList("TXXX").front()->render() == txxx,
        "TXXX:iTunNORM payload is unchanged");
  check(after->frameList("COMM").front()->render() == comm,
        "COMM:iTunSMPB payload is unchanged");
  note("removeFrames(TPE1): 5 frames -> " + std::to_string(after->frameList().size()) +
       ", other frame payloads byte-identical");
}

void probeId3SetPropertiesReplace()
{
  const ByteVector fixture = makeMpegWithId3v2([](ID3v2::Tag *tag) {
    tag->addFrame(textFrame("TIT2", {"Title"}));
    tag->addFrame(textFrame("TPE1", {"Artist"}));
    tag->addFrame(userTextFrame("iTunNORM", {"NORM"}));
    tag->addFrame(commentFrame("iTunSMPB", "SMPB"));
  });

  ByteVectorStream stream(fixture);
  MPEG::File file(&stream, false);
  ID3v2::Tag *tag = file.ID3v2Tag(false);
  check(tag && tag->frameList().size() == 4, "fixture holds four frames");
  tag->setProperties(propertyMap({{"TITLE", StringList{"New Title"}}}));
  file.save(MPEG::File::ID3v2, File::StripNone, ID3v2::v4, File::DoNotDuplicate);

  ByteVectorStream reparsed(*stream.data());
  MPEG::File reparsedFile(&reparsed, false);
  ID3v2::Tag *after = reparsedFile.ID3v2Tag(false);
  check(after->frameList().size() == 1, "setProperties leaves exactly the mapped frame");
  check(equals(after->frameList("TIT2").front()->toStringList(), {"New Title"}),
        "TIT2 carries the new title");
  check(after->frameList("TPE1").isEmpty(), "omitted TPE1 is deleted");
  check(after->frameList("TXXX").isEmpty(), "omitted TXXX:iTunNORM is deleted");
  check(after->frameList("COMM").isEmpty(), "omitted COMM:iTunSMPB is deleted");
  note("setProperties({TITLE}): 4 frames -> " + std::to_string(after->frameList().size()));
}

void probeId3DuplicateTpe1()
{
  const ByteVector fixture = makeMpegWithId3v2([](ID3v2::Tag *tag) {
    tag->addFrame(textFrame("TPE1", {"First"}));
    tag->addFrame(textFrame("TPE1", {"Second"}));
  });

  ByteVectorStream stream(fixture);
  MPEG::File file(&stream, false);
  ID3v2::Tag *tag = file.ID3v2Tag(false);
  check(tag && tag->frameList("TPE1").size() == 2, "fixture holds two TPE1 frames");
  check(tag->artist() == "First", "artist() reads the first TPE1 frame only");
  check(equals(tag->properties().value("ARTIST"), {"First", "Second"}),
        "properties() appends both TPE1 projections");
  note("duplicate TPE1: artist()=\"" + text(tag->artist()) + "\" properties() ARTIST=" +
       text(tag->properties().value("ARTIST")));

  tag->setProperties(propertyMap({{"ARTIST", StringList{"A", "B"}}}));
  file.save(MPEG::File::ID3v2, File::StripNone, ID3v2::v4, File::DoNotDuplicate);

  ByteVectorStream reparsed(*stream.data());
  MPEG::File reparsedFile(&reparsed, false);
  ID3v2::Tag *after = reparsedFile.ID3v2Tag(false);
  check(after->frameList("TPE1").size() == 1,
        "a two-value write creates one TPE1 frame");
  check(equals(after->frameList("TPE1").front()->toStringList(), {"A", "B"}),
        "the single frame carries both values");
  check(after->artist() == "A / B", "artist() joins the frame values with \" / \"");
  note("setProperties({ARTIST:[A,B]}): one frame, artist()=\"" +
       text(after->artist()) + "\"");
}

void probeId3TxxxArtist()
{
  const ByteVector fixture = makeMpegWithId3v2([](ID3v2::Tag *tag) {
    tag->addFrame(textFrame("TPE1", {"Tpe1 Artist"}));
    tag->addFrame(userTextFrame("ARTIST", {"Txxx Artist"}));
  });

  ByteVectorStream stream(fixture);
  MPEG::File file(&stream, false);
  ID3v2::Tag *tag = file.ID3v2Tag(false);
  check(tag->artist() == "Tpe1 Artist", "artist() ignores TXXX:ARTIST");
  check(equals(tag->properties().value("ARTIST"), {"Tpe1 Artist", "Txxx Artist"}),
        "properties() ARTIST appends both TPE1 and TXXX:ARTIST");
  note("TPE1 + TXXX:ARTIST -> artist()=\"" + text(tag->artist()) +
       "\" properties() ARTIST=" + text(tag->properties().value("ARTIST")));

  tag->removeFrames("TPE1");
  file.save(MPEG::File::ID3v2, File::StripNone, ID3v2::v4, File::DoNotDuplicate);

  ByteVectorStream reparsed(*stream.data());
  MPEG::File reparsedFile(&reparsed, false);
  ID3v2::Tag *after = reparsedFile.ID3v2Tag(false);
  check(after->artist().isEmpty(), "artist() is empty with only TXXX:ARTIST");
  check(equals(after->properties().value("ARTIST"), {"Txxx Artist"}),
        "properties() still reports ARTIST from TXXX");
  note("after removeFrames(TPE1): artist()=\"\" properties() ARTIST=" +
       text(after->properties().value("ARTIST")));

  after->setProperties(PropertyMap());
  reparsedFile.save(MPEG::File::ID3v2, File::StripNone, ID3v2::v4, File::DoNotDuplicate);

  ByteVectorStream cleared(*reparsed.data());
  MPEG::File clearedFile(&cleared, false);
  ID3v2::Tag *final = clearedFile.ID3v2Tag(false);
  check(final->frameList("TXXX").isEmpty(), "setProperties({}) removes TXXX:ARTIST");
  check(final->frameList().isEmpty(), "setProperties({}) leaves no frames");
}

void probeId3CommDescriptions()
{
  const ByteVector fixture = makeMpegWithId3v2([](ID3v2::Tag *tag) {
    tag->addFrame(commentFrame("", "bare text"));
    tag->addFrame(commentFrame("COMMENT", "upper"));
    tag->addFrame(commentFrame("comment", "lower"));
    tag->addFrame(commentFrame("iTunNORM", "norm"));
  });

  ByteVectorStream stream(fixture);
  MPEG::File file(&stream, false);
  ID3v2::Tag *tag = file.ID3v2Tag(false);
  check(tag->frameList("COMM").size() == 4, "fixture holds four COMM frames");
  check(tag->comment() == "bare text", "comment() prefers the empty-description frame");
  check(equals(tag->properties().value("COMMENT"), {"bare text", "upper", "lower"}),
        "COMMENT appends bare/COMMENT/comment projections");
  check(equals(tag->properties().value("COMMENT:ITUNNORM"), {"norm"}),
        "COMMENT:ITUNNORM is a distinct property");
  note("COMM frames -> comment()=\"" + text(tag->comment()) +
       "\" properties() COMMENT=" + text(tag->properties().value("COMMENT")) +
       " COMMENT:ITUNNORM=" + text(tag->properties().value("COMMENT:ITUNNORM")));

  tag->removeFrame(tag->frameList("COMM").front());
  file.save(MPEG::File::ID3v2, File::StripNone, ID3v2::v4, File::DoNotDuplicate);

  ByteVectorStream reparsed(*stream.data());
  MPEG::File reparsedFile(&reparsed, false);
  ID3v2::Tag *after = reparsedFile.ID3v2Tag(false);
  check(after->comment() == "upper",
        "without a bare frame comment() falls back to the first COMM frame");
  note("after removing the bare COMM: comment()=\"" + text(after->comment()) + "\"");

  after->setProperties(propertyMap({{"COMMENT", StringList{"new"}}}));
  reparsedFile.save(MPEG::File::ID3v2, File::StripNone, ID3v2::v4, File::DoNotDuplicate);

  ByteVectorStream replaced(*reparsed.data());
  MPEG::File replacedFile(&replaced, false);
  ID3v2::Tag *final = replacedFile.ID3v2Tag(false);
  check(final->frameList("COMM").size() == 1,
        "a COMMENT write replaces all projecting COMM frames with one");
  check(final->frameList("COMM").front()->toString() == "new",
        "the replacement frame carries the new text");
  auto *comments = dynamic_cast<CommentsFrame *>(final->frameList("COMM").front());
  check(comments && comments->description().isEmpty(),
        "the replacement frame has an empty description (descriptions are lost)");
  note("setProperties({COMMENT:new}): one bare COMM frame, iTunNORM frame gone");
}

void probeId3FactoryEmptyVsNonempty()
{
  ID3v2::FrameFactory *factory = ID3v2::FrameFactory::instance();

  Frame *empty = factory->createFrameForProperty(
    "COMMENT", StringList{String("")});
  check(empty->frameID() == "COMM", "factory maps one empty value to COMM");
  check(dynamic_cast<CommentsFrame *>(empty) != nullptr,
        "the one-empty-value frame is a CommentsFrame");
  delete empty;

  Frame *multi = factory->createFrameForProperty(
    "COMMENT", StringList{"a", "b"});
  check(multi->frameID() == "TXXX", "factory maps two values to TXXX");
  auto *user = dynamic_cast<UserTextIdentificationFrame *>(multi);
  check(user != nullptr && user->description() == "COMMENT",
        "the TXXX frame is described COMMENT");
  delete multi;
  note("createFrameForProperty(COMMENT): [\"\"] -> COMM; [a,b] -> TXXX:COMMENT");

  const ByteVector fixture = makeMpegWithId3v2([](ID3v2::Tag *tag) {
    tag->addFrame(textFrame("TPE1", {"Old"}));
  });
  ByteVectorStream stream(fixture);
  MPEG::File file(&stream, false);
  ID3v2::Tag *tag = file.ID3v2Tag(false);
  tag->setProperties(propertyMap({{"ARTIST", StringList{String("")}}}));
  file.save(MPEG::File::ID3v2, File::StripNone, ID3v2::v4, File::DoNotDuplicate);

  ByteVectorStream reparsed(*stream.data());
  MPEG::File reparsedFile(&reparsed, false);
  ID3v2::Tag *after = reparsedFile.ID3v2Tag(false);
  check(after->frameList("TPE1").size() == 1,
        "an explicit empty value still creates a TPE1 frame");
  check(after->frameList("TPE1").front()->render().size() == 11,
        "the empty frame renders as header + one encoding byte");
  check(after->artist().isEmpty(), "artist() reads empty");
  check(after->properties().value("ARTIST").isEmpty(),
        "the empty frame projects an empty value list, not a missing key");
  note("setProperties({ARTIST:[\"\"]}): one 11-byte TPE1 frame remains on disk");

  after->setProperties(PropertyMap());
  reparsedFile.save(MPEG::File::ID3v2, File::StripNone, ID3v2::v4, File::DoNotDuplicate);
  ByteVectorStream cleared(*reparsed.data());
  MPEG::File clearedFile(&cleared, false);
  ID3v2::Tag *final = clearedFile.ID3v2Tag(false);
  check(final->frameList("TPE1").isEmpty(), "setProperties({}) removes the empty frame");
  note("an absent ARTIST key removes the frame; an explicit \"\" keeps it");
}

// ---------------------------------------------------------------------------
// RIFF INFO
// ---------------------------------------------------------------------------

void probeInfoPerId()
{
  const ByteVector fixture = makeWav([](RIFF::Info::Tag *info) {
    info->setFieldText("INAM", "Title");
    info->setFieldText("IART", "Artist");
    info->setFieldText("ICMT", "Comment");
    info->setFieldText("ICRD", "1999");
    info->setFieldText("IPRT", "4");
    info->setFieldText("ICMS", "Commissioned");  // not in the property map
  });

  ByteVectorStream stream(fixture);
  RIFF::WAV::File file(&stream, false);
  RIFF::Info::Tag *info = file.InfoTag();
  check(info && info->fieldListMap().size() == 6, "fixture holds six INFO fields");

  info->removeField("ICRD");
  info->setFieldText("IART", "Artist X");
  file.save(RIFF::WAV::File::Info);

  ByteVectorStream reparsed(*stream.data());
  RIFF::WAV::File reparsedFile(&reparsed, false);
  RIFF::Info::Tag *after = reparsedFile.InfoTag();
  check(!after->fieldListMap().contains("ICRD"), "removeField drops ICRD");
  check(after->fieldText("IART") == "Artist X", "setFieldText replaces IART");
  check(after->fieldText("INAM") == "Title", "INAM is unchanged");
  check(after->fieldText("ICMT") == "Comment", "ICMT is unchanged");
  check(after->fieldText("IPRT") == "4", "IPRT is unchanged");
  check(after->fieldText("ICMS") == "Commissioned", "ICMS is unchanged");
  check(after->fieldListMap().size() == 5, "exactly one field was removed");
  note("removeField(ICRD) + setFieldText(IART): 6 fields -> 5, all others identical");
}

void probeInfoSetProperties()
{
  const ByteVector fixture = makeWav([](RIFF::Info::Tag *info) {
    info->setFieldText("INAM", "Title");
    info->setFieldText("IART", "Artist");
    info->setFieldText("ICRD", "1999");
    info->setFieldText("IPRT", "4");
    info->setFieldText("ICMS", "Commissioned");
  });

  ByteVectorStream stream(fixture);
  RIFF::WAV::File file(&stream, false);
  RIFF::Info::Tag *info = file.InfoTag();
  info->setProperties(propertyMap({{"TITLE", StringList{"New"}}}));
  file.save(RIFF::WAV::File::Info);

  ByteVectorStream reparsed(*stream.data());
  RIFF::WAV::File reparsedFile(&reparsed, false);
  RIFF::Info::Tag *after = reparsedFile.InfoTag();
  check(after->fieldText("INAM") == "New", "setProperties writes INAM");
  check(!after->fieldListMap().contains("IART"), "omitted IART is removed");
  check(!after->fieldListMap().contains("ICRD"), "omitted ICRD is removed");
  check(!after->fieldListMap().contains("IPRT"), "omitted IPRT is removed");
  check(after->fieldText("ICMS") == "Commissioned",
        "the unmapped ICMS entry survives setProperties");
  note("Info::setProperties({TITLE}): mapped siblings removed, unmapped ICMS kept");

  // File-level WAV setProperties writes both the INFO and the ID3v2 tag.
  ByteVectorStream bothStream(wavAudio());
  {
    RIFF::WAV::File both(&bothStream, false);
    both.InfoTag()->setFieldText("INAM", "Info Title");
    both.InfoTag()->setFieldText("IART", "Info Artist");
    both.ID3v2Tag()->addFrame(textFrame("TPE1", {"Id3 Artist"}));
    both.save(RIFF::WAV::File::AllTags);
  }
  ByteVectorStream bothRead(*bothStream.data());
  RIFF::WAV::File bothFile(&bothRead, false);
  bothFile.setProperties(propertyMap({{"ALBUM", StringList{"Album"}}}));
  bothFile.save(RIFF::WAV::File::AllTags);

  ByteVectorStream bothReparsed(*bothRead.data());
  RIFF::WAV::File afterBoth(&bothReparsed, false);
  check(afterBoth.InfoTag()->fieldText("IPRD") == "Album",
        "file-level setProperties writes IPRD into INFO");
  check(!afterBoth.InfoTag()->fieldListMap().contains("INAM"),
        "file-level setProperties clears INFO INAM");
  check(!afterBoth.InfoTag()->fieldListMap().contains("IART"),
        "file-level setProperties clears INFO IART");
  check(afterBoth.ID3v2Tag()->frameList("TPE1").isEmpty(),
        "file-level setProperties clears ID3v2 TPE1");
  check(afterBoth.ID3v2Tag()->frameList("TALB").size() == 1,
        "file-level setProperties writes ID3v2 TALB");
  note("WAV::File::setProperties writes both INFO and ID3v2 with replacement semantics");
}

// ---------------------------------------------------------------------------
// ASF
// ---------------------------------------------------------------------------

void probeAsfYearMapping()
{
  const ByteVector fixture = makeAsf([](ASF::Tag *tag) {
    tag->setAttribute("WM/Year", ASF::Attribute(String("2020")));
  });

  ByteVectorStream stream(fixture);
  ASF::File file(&stream, false);
  ASF::Tag *tag = file.tag();
  check(equals(tag->properties().value("DATE"), {"2020"}),
        "WM/Year projects as DATE");
  note("WM/Year=\"2020\" -> properties() DATE=" + text(tag->properties().value("DATE")) +
       " year()=" + std::to_string(tag->year()));

  tag->setYear(2021);
  file.save();

  ByteVectorStream reparsed(*stream.data());
  ASF::File reparsedFile(&reparsed, false);
  ASF::Tag *after = reparsedFile.tag();
  check(equals(after->properties().value("DATE"), {"2021"}), "setYear writes WM/Year");
  check(after->year() == 2021, "year() reads WM/Year back");
  check(after->attributeListMap().contains("WM/Year"), "WM/Year is the physical name");
  note("setYear(2021) -> WM/Year attribute, DATE=2021");
}

void probeAsfRemoveVsZero()
{
  const ByteVector fixture = makeAsf([](ASF::Tag *tag) {
    tag->setYear(1999);
  });

  {
    ByteVectorStream stream(fixture);
    ASF::File file(&stream, false);
    ASF::Tag *tag = file.tag();
    check(equals(tag->properties().value("DATE"), {"1999"}), "fixture year is 1999");
    tag->removeItem("WM/Year");
    file.save();

    ByteVectorStream reparsed(*stream.data());
    ASF::File reparsedFile(&reparsed, false);
    ASF::Tag *after = reparsedFile.tag();
    check(!after->attributeListMap().contains("WM/Year"),
          "removeItem removes the attribute");
    check(!after->properties().contains("DATE"), "DATE is absent after removal");
    check(after->year() == 0, "year() is 0 after removal");
    note("removeItem(WM/Year): attribute absent, year()=0");
  }

  {
    ByteVectorStream stream(fixture);
    ASF::File file(&stream, false);
    ASF::Tag *tag = file.tag();
    tag->setYear(0);
    file.save();

    ByteVectorStream reparsed(*stream.data());
    ASF::File reparsedFile(&reparsed, false);
    ASF::Tag *after = reparsedFile.tag();
    check(after->attributeListMap().contains("WM/Year"),
          "setYear(0) keeps the attribute");
    check(after->attributeListMap().value("WM/Year").front().toString() == "0",
          "setYear(0) stores the literal string \"0\"");
    check(equals(after->properties().value("DATE"), {"0"}),
          "the literal \"0\" projects as DATE value \"0\"");
    check(after->year() == 0, "year() reads 0");
    note("setYear(0): WM/Year attribute present with value \"0\", "
         "properties() DATE=[\"0\"], year()=0");
  }

  {
    ByteVectorStream stream(fixture);
    ASF::File file(&stream, false);
    file.tag()->setProperties(PropertyMap());
    file.save();

    ByteVectorStream reparsed(*stream.data());
    ASF::File reparsedFile(&reparsed, false);
    ASF::Tag *after = reparsedFile.tag();
    check(!after->attributeListMap().contains("WM/Year"),
          "setProperties({}) removes WM/Year");
    check(after->year() == 0, "setProperties({}) leaves year 0");
    note("setProperties({}): attribute removed (unlike setYear(0))");
  }
}

// ---------------------------------------------------------------------------
// Matroska
// ---------------------------------------------------------------------------

ByteVector makeMatroska()
{
  ByteVectorStream stream(matroskaAudio());
  {
    Matroska::File file(&stream, false);
    Matroska::Tag *tag = file.tag(true);
    tag->addSimpleTag(Matroska::SimpleTag(
      String("TITLE"), String("Global Title"),
      Matroska::SimpleTag::TargetTypeValue::None));
    tag->addSimpleTag(Matroska::SimpleTag(
      String("TITLE"), String("Track Title"),
      Matroska::SimpleTag::TargetTypeValue::Track, String(), true, 42));
    file.save();
  }
  return *stream.data();
}

bool hasTrackTitle(const Matroska::Tag *tag, const char *value)
{
  for(const auto &simple : tag->simpleTagsList()) {
    if(simple.name() == "TITLE" && simple.trackUid() == 42 && simple.toString() == value)
      return true;
  }
  return false;
}

void probeMatroskaUidTitle()
{
  ByteVectorStream stream(makeMatroska());
  Matroska::File file(&stream, false);
  Matroska::Tag *tag = file.tag(true);
  check(tag && tag->simpleTagsList().size() == 2, "fixture holds two simple tags");
  check(tag->title() == "Global Title", "title() reads the non-UID tag");
  check(equals(tag->properties().value("TITLE"), {"Global Title"}),
        "properties() ignores the UID-targeted tag");
  note("global TITLE + track UID 42 TITLE: title()=\"" + text(tag->title()) +
       "\" properties() TITLE=" + text(tag->properties().value("TITLE")));

  tag->setProperties(propertyMap({{"TITLE", StringList{"New Global"}}}));
  file.save();

  ByteVectorStream reparsed(*stream.data());
  Matroska::File reparsedFile(&reparsed, false);
  Matroska::Tag *after = reparsedFile.tag(true);
  check(after->title() == "New Global", "title() reads the new global tag");
  check(hasTrackTitle(after, "Track Title"),
        "the UID-targeted TITLE survives setProperties");
  check(after->simpleTagsList().size() == 2, "the UID tag is not duplicated or reordered");
  note("setProperties({TITLE}): UID 42 title preserved");
}

void probeMatroskaScalarTitle()
{
  ByteVectorStream stream(makeMatroska());
  Matroska::File file(&stream, false);
  Matroska::Tag *tag = file.tag(true);
  tag->setTitle("New Track Title");
  file.save();

  ByteVectorStream reparsed(*stream.data());
  Matroska::File reparsedFile(&reparsed, false);
  Matroska::Tag *after = reparsedFile.tag(true);
  check(!hasTrackTitle(after, "Track Title"),
        "setTitle removes the UID-targeted TITLE (name+target match)");
  check(after->title() == "Global Title",
        "title() still reads the untouched global TITLE");
  check(equals(after->properties().value("TITLE"),
               {"Global Title", "New Track Title"}),
        "properties() holds the stale global and the new track-level TITLE");
  int uidTitles = 0;
  for(const auto &simple : after->simpleTagsList())
    if(simple.name() == "TITLE" && simple.trackUid() != 0)
      ++uidTitles;
  check(uidTitles == 0, "no UID-targeted TITLE remains");
  note("setTitle(\"New Track Title\"): UID 42 title destroyed, stale global TITLE "
       "still answers title(); entry count=" +
       std::to_string(after->simpleTagsList().size()));
}

// ---------------------------------------------------------------------------
// FLAC
// ---------------------------------------------------------------------------

void probeFlacNoXiphDuplicate()
{
  const ByteVector fixture = flacWithHandRenderedId3v2([](ID3v2::Tag *tag) {
    tag->addFrame(textFrame("TPE1", {"Id3 Artist"}));
    tag->addFrame(commentFrame("iTunNORM", "00000NORM"));
  });

  ByteVectorStream stream(fixture);
  FLAC::File file(&stream, false);
  check(!file.hasXiphComment(), "fixture has no on-disk Xiph comment");
  check(file.ID3v2Tag(false) &&
        file.ID3v2Tag(false)->frameList("COMM").size() == 1,
        "the described COMM frame is on disk");

  file.setProperties(propertyMap({{"TITLE", StringList{"Keep"}}}));
  file.save();

  ByteVectorStream finalStream(*stream.data());
  FLAC::File finalFile(&finalStream, false);
  check(finalFile.hasXiphComment(),
        "save created a Xiph comment from the file tag");
  Ogg::XiphComment *xiph = finalFile.xiphComment(false);
  check(xiph && equals(xiph->properties().value("TITLE"), {"Keep"}),
        "the written TITLE lands in Xiph");
  check(xiph && equals(xiph->properties().value("ARTIST"), {"Id3 Artist"}),
        "an untouched ID3v2 ARTIST is copied into Xiph by the duplicate pass");
  check(xiph && equals(xiph->properties().value("COMMENT"), {"00000NORM"}),
        "the described COMM text leaks into Xiph COMMENT");
  check(equals(finalFile.properties().value("COMMENT"), {"00000NORM"}),
        "TagUnion reads now come from Xiph: the described frame projects as COMMENT");
  check(finalFile.ID3v2Tag(false) &&
        finalFile.ID3v2Tag(false)->frameList("COMM").size() == 1,
        "the described COMM frame survives the save");
  if(xiph && xiph->properties().contains("COMMENT")) {
    note("FLAC no Xiph block + setProperties({TITLE}) + save: Xiph has "
         "TITLE[\"Keep\"] ARTIST[\"Id3 Artist\"] COMMENT=\"" +
         text(xiph->properties().value("COMMENT").front()) +
         "\" (COMM:iTunNORM); TagUnion COMMENT now projects");
  }

  // A post-save re-clear of the leaked key survives the next save because the
  // Xiph comment now exists and the duplicate pass no longer runs.
  ByteVectorStream clearedStream(*stream.data());
  FLAC::File cleared(&clearedStream, false);
  check(cleared.hasXiphComment(), "the first save created an on-disk Xiph comment");
  cleared.xiphComment(false)->removeFields("COMMENT");
  cleared.save();

  ByteVectorStream clearedFinalStream(*clearedStream.data());
  FLAC::File clearedFinal(&clearedFinalStream, false);
  check(!clearedFinal.properties().contains("COMMENT"),
        "the post-save re-clear removes the leaked COMMENT");
  check(equals(clearedFinal.properties().value("TITLE"), {"Keep"}),
        "the written TITLE survives the re-clear");
  check(equals(clearedFinal.properties().value("ARTIST"), {"Id3 Artist"}),
        "the shadowing ARTIST copy survives the re-clear");
  check(clearedFinal.ID3v2Tag(false) &&
        clearedFinal.ID3v2Tag(false)->frameList("COMM").size() == 1,
        "the ID3v2 described frame is still physically present");
  note("post-save removeFields(COMMENT): no refill on the second save, "
       "TITLE/ARTIST preserved");
}

void probeFlacExistingXiph()
{
  ByteVectorStream stream(flacAudio());
  {
    FLAC::File file(&stream, false);
    file.setProperties(propertyMap({{"TITLE", StringList{"Xiph Title"}}}));
    file.save();
  }

  ByteVectorStream fixture(*stream.data());
  FLAC::File file(&fixture, false);
  check(file.hasXiphComment(), "fixture has an on-disk Xiph comment");
  file.ID3v2Tag(true)->addFrame(commentFrame("iTunNORM", "00000NORM"));
  file.save();

  ByteVectorStream reparsed(*fixture.data());
  FLAC::File second(&reparsed, false);
  check(second.hasXiphComment(), "Xiph comment persists");
  second.setProperties(propertyMap({{"TITLE", StringList{"Xiph Title 2"}}}));
  second.save();

  ByteVectorStream finalStream(*reparsed.data());
  FLAC::File finalFile(&finalStream, false);
  Ogg::XiphComment *xiph = finalFile.xiphComment(false);
  check(xiph->title() == "Xiph Title 2", "the Xiph title is updated");
  check(!xiph->properties().contains("COMMENT"),
        "no duplicate pass runs when a Xiph comment exists");
  check(finalFile.ID3v2Tag(false) &&
        finalFile.ID3v2Tag(false)->frameList("COMM").size() == 1,
        "the described COMM frame is untouched");
  note("existing Xiph block: COMM:iTunNORM does not leak; Xiph COMMENT stays absent");
}

// ---------------------------------------------------------------------------
// ID3v1
// ---------------------------------------------------------------------------

void probeId3v1Comment30()
{
  const std::string comment30 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ1234";
  check(comment30.size() == 30, "fixture comment is exactly 30 bytes");
  ByteVector audio = mpegAudio();
  audio.append(id3v1Block("Old Title", "Old Artist", "Old Album", "1999",
                          fixedBytes(comment30, 30)));

  ByteVectorStream stream(audio);
  MPEG::File file(&stream, false);
  ID3v1::Tag *v1 = file.ID3v1Tag(false);
  check(v1 != nullptr, "fixture ID3v1 tag parses");
  check(v1->comment().substr(0, 28) == String("ABCDEFGHIJKLMNOPQRSTUVWXYZ12"),
        "v1.0 parse keeps the first 28 comment bytes");
  check(v1->comment().size() == 30, "v1.0 parse keeps all 30 comment bytes");
  check(v1->track() == 0, "v1.0 parse has no track");
  note("v1.0 fixture: comment() length " + std::to_string(v1->comment().size()) +
       ", track()=0");

  // Change only ID3v2; the unrelated ID3v1 save must not reserialize the comment.
  file.ID3v2Tag(true)->setTitle("New Title");
  file.save(MPEG::File::AllTags, File::StripNone, ID3v2::v4, File::DoNotDuplicate);

  const ByteVector bytes = *stream.data();
  const ByteVector raw = bytes.mid(bytes.size() - 128, 128);
  check(raw.startsWith("TAG"), "rendered block is a TAG block");
  check(raw.mid(97, 28) == fixedBytes(comment30, 30).mid(0, 28),
        "the first 28 comment bytes survive an unrelated save");
  check(raw[125] == '\0', "the v1.1 layout zeroes comment byte 29");
  check(raw[126] == '\0', "the v1.1 layout writes track 0");
  check(raw.mid(3, 30) == fixedBytes("Old Title", 30),
        "the ID3v1 title is untouched by the ID3v2-only edit");
  note("unrelated save renders the v1.1 layout: 28 comment bytes + 0x00 + track 0x00");

  ByteVectorStream reparsed(bytes.mid(0, bytes.size()));
  MPEG::File reparsedFile(&reparsed, false);
  ID3v1::Tag *after = reparsedFile.ID3v1Tag(false);
  check(after->comment().substr(0, 28) == String("ABCDEFGHIJKLMNOPQRSTUVWXYZ12"),
        "reparsed comment starts with the surviving 28 bytes");
  check(after->track() == 0, "reparsed track is 0");
  note("reparsed v1.0 comment length " + std::to_string(after->comment().size()) +
       " (String stops at the first NUL; the v1.1 track byte is 0); track 0");

  // A true v1.1 fixture (28-byte comment + 0x00 + track 5) keeps its track.
  ByteVector v11 = mpegAudio();
  ByteVector comment28 = fixedBytes("TwentyEightByteComment", 28);
  comment28.append('\0');
  comment28.append(static_cast<char>(5));
  ByteVector block = id3v1Block("Title", "Artist", "Album", "2000", comment28);
  v11.append(block);
  ByteVectorStream v11Stream(v11);
  MPEG::File v11File(&v11Stream, false);
  v11File.ID3v2Tag(true)->setTitle("Another Title");
  v11File.save(MPEG::File::AllTags, File::StripNone, ID3v2::v4, File::DoNotDuplicate);
  const ByteVector v11Bytes = *v11Stream.data();
  const ByteVector v11Raw = v11Bytes.mid(v11Bytes.size() - 128, 128);
  check(v11Raw[125] == '\0' && v11Raw[126] == 5,
        "a v1.1 track byte is preserved by the renderer");

  ByteVectorStream v11Reparsed(v11Bytes.mid(0, v11Bytes.size()));
  MPEG::File v11Read(&v11Reparsed, false);
  ID3v1::Tag *v11Tag = v11Read.ID3v1Tag(false);
  check(v11Tag->track() == 5, "reparsed v1.1 track is 5");
  check(v11Tag->comment() == "TwentyEightByteComment", "v1.1 comment is 28 bytes");
  note("v1.1 fixture: render preserves track 5 and the 28-byte comment");
}

// ---------------------------------------------------------------------------

struct Probe {
  const char *name;
  void (*run)();
};

}  // namespace

int main()
{
  const Probe probes[] = {
    {"probeApeTextRemoveReplace", probeApeTextRemoveReplace},
    {"probeApeBinaryLocator", probeApeBinaryLocator},
    {"probeApeAliasCoexistence", probeApeAliasCoexistence},
    {"probeApeBinaryCollision", probeApeBinaryCollision},
    {"probeId3RemoveOneFrame", probeId3RemoveOneFrame},
    {"probeId3SetPropertiesReplace", probeId3SetPropertiesReplace},
    {"probeId3DuplicateTpe1", probeId3DuplicateTpe1},
    {"probeId3TxxxArtist", probeId3TxxxArtist},
    {"probeId3CommDescriptions", probeId3CommDescriptions},
    {"probeId3FactoryEmptyVsNonempty", probeId3FactoryEmptyVsNonempty},
    {"probeInfoPerId", probeInfoPerId},
    {"probeInfoSetProperties", probeInfoSetProperties},
    {"probeAsfYearMapping", probeAsfYearMapping},
    {"probeAsfRemoveVsZero", probeAsfRemoveVsZero},
    {"probeMatroskaUidTitle", probeMatroskaUidTitle},
    {"probeMatroskaScalarTitle", probeMatroskaScalarTitle},
    {"probeFlacNoXiphDuplicate", probeFlacNoXiphDuplicate},
    {"probeFlacExistingXiph", probeFlacExistingXiph},
    {"probeId3v1Comment30", probeId3v1Comment30},
  };

  for(const auto &probe : probes) {
    g_probe = probe.name;
    std::printf("RUN  %s\n", probe.name);
    probe.run();
  }

  if(g_failures == 0) {
    std::printf("ALL PROBES PASSED (%zu probes)\n",
                sizeof(probes) / sizeof(probes[0]));
    return 0;
  }
  std::printf("%d CHECK(S) FAILED\n", g_failures);
  return 1;
}
