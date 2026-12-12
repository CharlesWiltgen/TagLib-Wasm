// Contract tests for RIFF INFO targeted mutation (src/capi/taglib_info_delta.h).
//
// Each test builds a WAV fixture with a TagLib-written INFO tag, rounds it
// through bytes, applies one KeyDelta to the reparsed INFO tag, saves, and
// reparses again. Assertions are on the reparsed tag and on the INFO chunk
// bytes render() produces, never on the in-memory object alone.
//
// The four-byte IDs are measured against the pinned TagLib 2.3.2
// (lib/taglib/taglib/riff/wav/infotag.cpp): TITLE=INAM, ARTIST=IART,
// ALBUM=IPRD, COMMENT=ICMT, GENRE=IGNR, DATE=ICRD, TRACKNUMBER=IPRT.
//
// Build and run: bash tests/run-write-delta.sh

#include "taglib_info_delta.h"

#include <infotag.h>
#include <tbytevector.h>
#include <tbytevectorstream.h>
#include <tpropertymap.h>
#include <tstring.h>
#include <tstringlist.h>
#include <wavfile.h>

#include <cstdio>
#include <functional>
#include <initializer_list>
#include <string>
#include <vector>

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

TagLib::ByteVector makeWav(
  const std::function<void(TagLib::RIFF::Info::Tag *)> &build)
{
  TagLib::ByteVectorStream stream(wavAudio());
  {
    TagLib::RIFF::WAV::File file(&stream, false);
    build(file.InfoTag());
    file.save(TagLib::RIFF::WAV::File::Info);
  }
  return *stream.data();
}

// All seven mapped IDs plus ICMS, which has no property-map key: the target of
// any mapped edit must leave even the unmapped entry alone.
TagLib::ByteVector makeInfoFixture()
{
  return makeWav([](TagLib::RIFF::Info::Tag *info) {
    info->setFieldText("INAM", "Title");
    info->setFieldText("IART", "Artist");
    info->setFieldText("IPRD", "Album");
    info->setFieldText("ICMT", "Comment");
    info->setFieldText("IGNR", "Rock");
    info->setFieldText("ICRD", "1999");
    info->setFieldText("IPRT", "4");
    info->setFieldText("ICMS", "Commissioned");
  });
}

struct Applied {
  TagLib::ByteVector bytes;
  DeltaError error;
};

// Applies one delta entry to the fixture's reparsed INFO tag, saves, and
// returns the rendered bytes together with the helper's result.
Applied applyAndSave(const TagLib::ByteVector &fixture, const KeyDelta &delta)
{
  TagLib::ByteVectorStream stream(fixture);
  DeltaError error;
  {
    TagLib::RIFF::WAV::File file(&stream, false);
    TagLib::RIFF::Info::Tag *info = file.InfoTag();
    check(info != nullptr, "fixture has an INFO tag");
    if(info)
      error = taglib_wasm::apply_info_delta(*info, delta);
    file.save(TagLib::RIFF::WAV::File::Info);
  }
  return Applied{*stream.data(), error};
}

KeyDelta removeDelta(const char *key)
{
  return KeyDelta{TagKind::Info, TagLib::String(key), TagLib::StringList(),
                  true};
}

// An empty value list with remove=false: TagLib's own "nothing to write"
// shape, which must remove the target ID.
KeyDelta emptyDelta(const char *key)
{
  return KeyDelta{TagKind::Info, TagLib::String(key), TagLib::StringList(),
                  false};
}

KeyDelta writeDelta(const char *key,
                    std::initializer_list<const char *> values)
{
  KeyDelta delta{TagKind::Info, TagLib::String(key), TagLib::StringList(),
                 false};
  for(const char *value : values)
    delta.values.append(TagLib::String(value));
  return delta;
}

// --- INFO chunk rendering ---------------------------------------------------

struct InfoEntry {
  TagLib::ByteVector id;
  TagLib::ByteVector payload;
};

// Parses the fields of an Info::Tag::render() chunk ("INFO" + ID/size/text
// entries). The payload is the exact rendered body, trailing NUL included.
std::vector<InfoEntry> parseInfo(const TagLib::ByteVector &chunk)
{
  std::vector<InfoEntry> entries;
  if(chunk.size() < 4 || chunk.mid(0, 4) != "INFO")
    return entries;
  unsigned int p = 4;
  while(p + 8 <= chunk.size()) {
    const unsigned int size = chunk.toUInt(p + 4, false);
    if(p + 8 + size > chunk.size())
      break;
    entries.push_back(InfoEntry{chunk.mid(p, 4), chunk.mid(p + 8, size)});
    p += 8 + size;
    if(p & 1)
      ++p;
  }
  return entries;
}

const InfoEntry *findEntry(const std::vector<InfoEntry> &entries,
                           const TagLib::ByteVector &id)
{
  for(const auto &entry : entries) {
    if(entry.id == id)
      return &entry;
  }
  return nullptr;
}

// True when every entry except target is present in both chunks with an
// identical ID and payload (so the entry's rendered bytes did not change).
bool sameEntriesExcept(const std::vector<InfoEntry> &before,
                       const std::vector<InfoEntry> &after,
                       const char *target)
{
  if(before.size() != after.size())
    return false;
  for(const auto &entry : before) {
    if(entry.id == target)
      continue;
    const InfoEntry *other = findEntry(after, entry.id);
    if(!other || !(other->payload == entry.payload))
      return false;
  }
  return true;
}

bool entryPayloadIs(const std::vector<InfoEntry> &entries,
                    const char *id, const TagLib::ByteVector &payload)
{
  const InfoEntry *entry = findEntry(entries, id);
  return entry && entry->payload == payload;
}

// --- tests ------------------------------------------------------------------

void testClearTitleKeepsIcrAndIprt()
{
  const TagLib::ByteVector fixture = makeInfoFixture();
  TagLib::ByteVector beforeChunk;
  {
    TagLib::ByteVectorStream stream(fixture);
    TagLib::RIFF::WAV::File file(&stream, false);
    TagLib::RIFF::Info::Tag *info = file.InfoTag();
    check(info != nullptr, "fixture has an INFO tag");
    if(!info)
      return;
    beforeChunk = info->render();
  }

  const Applied applied = applyAndSave(fixture, removeDelta("TITLE"));
  check(applied.error.kind == DeltaError::None,
        "clearing TITLE reports no error");

  TagLib::ByteVectorStream stream(applied.bytes);
  TagLib::RIFF::WAV::File file(&stream, false);
  TagLib::RIFF::Info::Tag *info = file.InfoTag();
  check(info != nullptr, "result has an INFO tag");
  if(!info)
    return;
  check(!info->fieldListMap().contains("INAM"), "INAM is removed");
  check(info->fieldText("ICRD") == TagLib::String("1999"), "ICRD is intact");
  check(info->fieldText("IPRT") == TagLib::String("4"), "IPRT is intact");
  check(info->fieldText("IART") == TagLib::String("Artist"), "IART is intact");
  check(info->fieldText("ICMT") == TagLib::String("Comment"),
        "ICMT is intact");
  check(info->fieldListMap().size() == 7, "only INAM was removed");
  check(!info->properties().contains("TITLE"), "nothing projects TITLE");

  // The surviving entries are byte-identical, not merely equal strings.
  const std::vector<InfoEntry> before = parseInfo(beforeChunk);
  const std::vector<InfoEntry> after = parseInfo(info->render());
  const InfoEntry *oldIcr = findEntry(before, "ICRD");
  const InfoEntry *oldIprt = findEntry(before, "IPRT");
  check(oldIcr && entryPayloadIs(after, "ICRD", oldIcr->payload),
        "the ICRD payload is byte-identical");
  check(oldIprt && entryPayloadIs(after, "IPRT", oldIprt->payload),
        "the IPRT payload is byte-identical");
}

void testClearDateRemovesIcrOnly()
{
  const Applied applied = applyAndSave(makeInfoFixture(), removeDelta("DATE"));
  check(applied.error.kind == DeltaError::None,
        "clearing DATE reports no error");

  TagLib::ByteVectorStream stream(applied.bytes);
  TagLib::RIFF::WAV::File file(&stream, false);
  TagLib::RIFF::Info::Tag *info = file.InfoTag();
  check(info != nullptr, "result has an INFO tag");
  if(!info)
    return;
  check(!info->fieldListMap().contains("ICRD"), "ICRD is removed");
  check(info->fieldText("INAM") == TagLib::String("Title"),
        "the unrelated INAM survives");
  check(info->fieldText("IART") == TagLib::String("Artist"),
        "the unrelated IART survives");
  check(info->fieldText("ICMT") == TagLib::String("Comment"),
        "the unrelated ICMT survives");
  check(info->fieldText("IGNR") == TagLib::String("Rock"),
        "the unrelated IGNR survives");
  check(info->fieldText("IPRT") == TagLib::String("4"),
        "the unrelated IPRT survives");
  check(info->fieldListMap().size() == 7, "only ICRD was removed");
  check(!info->properties().contains("DATE"), "nothing projects DATE");
}

void testWriteArtistLeavesOtherFieldsByteIdentical()
{
  const TagLib::ByteVector fixture = makeInfoFixture();
  TagLib::ByteVector beforeChunk;
  {
    TagLib::ByteVectorStream stream(fixture);
    TagLib::RIFF::WAV::File file(&stream, false);
    TagLib::RIFF::Info::Tag *info = file.InfoTag();
    check(info != nullptr, "fixture has an INFO tag");
    if(!info)
      return;
    beforeChunk = info->render();
  }

  const Applied applied =
    applyAndSave(fixture, writeDelta("ARTIST", {"Artist X"}));
  check(applied.error.kind == DeltaError::None,
        "writing ARTIST reports no error");

  TagLib::ByteVectorStream stream(applied.bytes);
  TagLib::RIFF::WAV::File file(&stream, false);
  TagLib::RIFF::Info::Tag *info = file.InfoTag();
  check(info != nullptr, "result has an INFO tag");
  if(!info)
    return;
  check(info->fieldText("IART") == TagLib::String("Artist X"),
        "IART carries the written value");
  check(equals(info->properties().value("ARTIST"), {"Artist X"}),
        "ARTIST projects exactly the written value");
  check(info->fieldListMap().size() == 8,
        "the write did not add or remove entries");

  const std::vector<InfoEntry> before = parseInfo(beforeChunk);
  const std::vector<InfoEntry> after = parseInfo(info->render());
  check(sameEntriesExcept(before, after, "IART"),
        "every other INFO field is byte-identical");
  check(findEntry(after, "IART") != nullptr, "IART is still present");
}

void testEmptyListRemovesButEmptyValueDoesNot()
{
  // [] (an empty value list) removes the target entry and nothing else.
  {
    const Applied cleared =
      applyAndSave(makeInfoFixture(), emptyDelta("TITLE"));
    check(cleared.error.kind == DeltaError::None,
          "the empty list reports no error");

    TagLib::ByteVectorStream stream(cleared.bytes);
    TagLib::RIFF::WAV::File file(&stream, false);
    TagLib::RIFF::Info::Tag *info = file.InfoTag();
    check(info != nullptr, "clear result has an INFO tag");
    if(!info)
      return;
    check(!info->fieldListMap().contains("INAM"), "[] removes INAM");
    check(info->fieldText("IART") == TagLib::String("Artist"),
          "[] leaves IART intact");
    check(info->fieldText("IPRT") == TagLib::String("4"),
          "[] leaves IPRT intact");
  }

  // [""] is a value, not a removal. The pinned INFO API cannot hold an empty
  // value: setFieldText(id, "") calls removeField(id), and render() skips
  // every field whose text renders empty. The helper therefore must leave the
  // target entry exactly as it was instead of deleting it.
  {
    const Applied written =
      applyAndSave(makeInfoFixture(), writeDelta("ARTIST", {""}));
    check(written.error.kind == DeltaError::None,
          "[\"\"] reports no error");

    TagLib::ByteVectorStream stream(written.bytes);
    TagLib::RIFF::WAV::File file(&stream, false);
    TagLib::RIFF::Info::Tag *info = file.InfoTag();
    check(info != nullptr, "[\"\"] result has an INFO tag");
    if(!info)
      return;
    check(info->fieldListMap().contains("IART"),
          "[\"\"] does not remove IART");
    check(info->fieldText("IART") == TagLib::String("Artist"),
          "[\"\"] leaves the existing value in place");
    check(equals(info->properties().value("ARTIST"), {"Artist"}),
          "the projection still reports the existing value");
    check(info->fieldText("INAM") == TagLib::String("Title"),
          "the unrelated INAM survives");
    check(info->fieldText("IPRT") == TagLib::String("4"),
          "the unrelated IPRT survives");
  }
}

void testUnknownLogicalKeyMutatesNothing()
{
  const TagLib::ByteVector fixture = makeInfoFixture();
  TagLib::ByteVector beforeChunk;
  TagLib::ByteVector mutated;
  {
    TagLib::ByteVectorStream stream(fixture);
    TagLib::RIFF::WAV::File file(&stream, false);
    TagLib::RIFF::Info::Tag *info = file.InfoTag();
    check(info != nullptr, "fixture has an INFO tag");
    if(!info)
      return;
    beforeChunk = info->render();
    const TagLib::RIFF::Info::FieldListMap before = info->fieldListMap();

    const DeltaError error =
      taglib_wasm::apply_info_delta(*info,
                                    writeDelta("ALBUMARTIST", {"Someone"}));
    check(error.kind == DeltaError::NoWritableOwner,
          "the write reports NoWritableOwner");
    check(error.tag == TagKind::Info, "the error names the INFO tag");
    check(error.key == TagLib::String("ALBUMARTIST"),
          "the error names the key");
    check(info->fieldListMap() == before, "nothing changed in memory");

    file.save(TagLib::RIFF::WAV::File::Info);
    mutated = *stream.data();
  }

  TagLib::ByteVectorStream stream(mutated);
  TagLib::RIFF::WAV::File file(&stream, false);
  TagLib::RIFF::Info::Tag *info = file.InfoTag();
  check(info != nullptr, "result has an INFO tag");
  if(!info)
    return;
  check(info->render() == beforeChunk,
        "nothing changed after save and reparse");
  check(info->fieldText("INAM") == TagLib::String("Title"),
        "the unrelated INAM survives");
}

struct Test {
  const char *name;
  void (*run)();
};

} // namespace

int main()
{
  const Test tests[] = {
    {"clear TITLE leaves ICRD and IPRT intact", testClearTitleKeepsIcrAndIprt},
    {"clear DATE removes ICRD only", testClearDateRemovesIcrOnly},
    {"write ARTIST leaves every other INFO field byte-identical",
     testWriteArtistLeavesOtherFieldsByteIdentical},
    {"[] removes the entry, [\"\"] does not",
     testEmptyListRemovesButEmptyValueDoesNot},
    {"an unknown logical key returns NoWritableOwner and mutates nothing",
     testUnknownLogicalKeyMutatesNothing},
  };

  for(const auto &test : tests) {
    g_test = test.name;
    test.run();
  }

  if(g_failures == 0) {
    std::printf("ALL INFO DELTA TESTS PASSED (%zu tests)\n",
                sizeof(tests) / sizeof(tests[0]));
    return 0;
  }
  std::printf("%d CHECK(S) FAILED\n", g_failures);
  return 1;
}
