// Contract tests for APE targeted mutation (src/capi/taglib_ape_delta.h).
//
// Each test builds an MPEG fixture with a TagLib-written APE tag, rounds it
// through bytes, applies one KeyDelta to the reparsed APE tag, saves, and
// reparses again. Fixtures are separate for text and binary items because an
// APE tag holds at most one item per uppercase key.
//
// Build and run: bash tests/run-write-delta.sh

#include "taglib_ape_delta.h"

#include <apeitem.h>
#include <apetag.h>
#include <mpegfile.h>
#include <tbytevector.h>
#include <tbytevectorstream.h>
#include <tpropertymap.h>
#include <tstring.h>
#include <tstringlist.h>

#include <cstdio>
#include <functional>
#include <initializer_list>
#include <string>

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

TagLib::ByteVector makeMpegWithApe(
  const std::function<void(TagLib::APE::Tag *)> &build)
{
  TagLib::ByteVectorStream stream(mpegAudio());
  {
    TagLib::MPEG::File file(&stream, false);
    build(file.APETag(true));
    file.save(TagLib::MPEG::File::APE, TagLib::File::StripNone,
              TagLib::ID3v2::v4, TagLib::File::DoNotDuplicate);
  }
  return *stream.data();
}

struct Applied {
  TagLib::ByteVector bytes;
  DeltaError error;
};

// Applies one delta entry to the fixture's reparsed APE tag, saves, and
// returns the rendered bytes together with the helper's result.
Applied applyAndSave(const TagLib::ByteVector &fixture, const KeyDelta &delta)
{
  TagLib::ByteVectorStream stream(fixture);
  DeltaError error;
  {
    TagLib::MPEG::File file(&stream, false);
    TagLib::APE::Tag *tag = file.APETag(false);
    check(tag != nullptr, "fixture has an APE tag");
    if(tag)
      error = taglib_wasm::apply_ape_delta(*tag, delta);
    file.save(TagLib::MPEG::File::APE, TagLib::File::StripNone,
              TagLib::ID3v2::v4, TagLib::File::DoNotDuplicate);
  }
  return Applied{*stream.data(), error};
}

KeyDelta removeDelta(const char *key)
{
  return KeyDelta{TagKind::Ape, TagLib::String(key), TagLib::StringList(),
                  true};
}

KeyDelta writeDelta(const char *key,
                    std::initializer_list<const char *> values)
{
  KeyDelta delta{TagKind::Ape, TagLib::String(key), TagLib::StringList(),
                 false};
  for(const char *value : values)
    delta.values.append(TagLib::String(value));
  return delta;
}

void addBinary(TagLib::APE::Tag *ape, const char *key,
               const TagLib::ByteVector &payload)
{
  ape->setItem(TagLib::String(key), TagLib::APE::Item(TagLib::String(key),
                                                      payload, true));
}

void addLocator(TagLib::APE::Tag *ape, const char *key,
                const TagLib::ByteVector &payload)
{
  TagLib::APE::Item item(TagLib::String(key), payload, true);
  item.setType(TagLib::APE::Item::Locator);
  ape->setItem(TagLib::String(key), item);
}

// --- tests ------------------------------------------------------------------

void testClearArtistKeepsBinaryItem()
{
  const TagLib::ByteVector cover("\x01\x02\x00\xFE", 4);
  const TagLib::ByteVector locatorTarget("http://example.com/x", 20);
  const TagLib::ByteVector fixture = makeMpegWithApe(
    [&](TagLib::APE::Tag *ape) {
      ape->addValue("ARTIST", "Alice", true);
      ape->addValue("TITLE", "Title", true);
      addBinary(ape, "CUSTOM", cover);
      addLocator(ape, "LOCATOR", locatorTarget);
    });

  const Applied applied = applyAndSave(fixture, removeDelta("ARTIST"));
  check(applied.error.kind == DeltaError::None,
        "clearing a text ARTIST reports no error");

  TagLib::ByteVectorStream stream(applied.bytes);
  TagLib::MPEG::File file(&stream, false);
  TagLib::APE::Tag *tag = file.APETag(false);
  check(tag != nullptr, "result has an APE tag");
  if(!tag)
    return;
  check(!tag->itemListMap().contains("ARTIST"), "ARTIST is removed");
  check(equals(tag->itemListMap().value("TITLE").values(), {"Title"}),
        "the unrelated TITLE survives");
  const TagLib::APE::Item custom = tag->itemListMap().value("CUSTOM");
  check(custom.type() == TagLib::APE::Item::Binary,
        "the unrelated CUSTOM item stays Binary");
  check(custom.binaryData() == cover,
        "the unrelated CUSTOM payload is byte-identical");
  const TagLib::APE::Item locator = tag->itemListMap().value("LOCATOR");
  check(locator.type() == TagLib::APE::Item::Locator,
        "the LOCATOR item stays a Locator");
  check(locator.binaryData() == locatorTarget,
        "the LOCATOR target is byte-identical");
  check(tag->itemListMap().size() == 3, "only ARTIST was removed");
  check(!tag->properties().contains("ARTIST"),
        "nothing projects the plain ARTIST key");
}

void testTrackAndLiteralTrackNumberBothHandled()
{
  const TagLib::ByteVector fixture = makeMpegWithApe(
    [](TagLib::APE::Tag *ape) {
      ape->addValue("TRACK", "3", true);
      ape->addValue("TRACKNUMBER", "9", true);
      ape->addValue("TITLE", "Title", true);
    });

  {
    TagLib::ByteVectorStream stream(fixture);
    TagLib::MPEG::File file(&stream, false);
    TagLib::APE::Tag *tag = file.APETag(false);
    check(tag && tag->itemListMap().contains("TRACK"),
          "fixture holds the canonical TRACK item");
    check(tag && tag->itemListMap().contains("TRACKNUMBER"),
          "fixture holds the literal TRACKNUMBER item");
    check(tag && tag->track() == 3, "track() reads the canonical TRACK item");
  }

  // A remove takes both physical items: both project TRACKNUMBER.
  const Applied removed = applyAndSave(fixture, removeDelta("TRACKNUMBER"));
  check(removed.error.kind == DeltaError::None,
        "clearing TRACKNUMBER reports no error");
  {
    TagLib::ByteVectorStream stream(removed.bytes);
    TagLib::MPEG::File file(&stream, false);
    TagLib::APE::Tag *tag = file.APETag(false);
    check(tag != nullptr, "clear result has an APE tag");
    if(!tag)
      return;
    check(!tag->itemListMap().contains("TRACK"),
          "the canonical TRACK item is removed");
    check(!tag->itemListMap().contains("TRACKNUMBER"),
          "the literal TRACKNUMBER item is removed");
    check(tag->track() == 0, "track() reports empty");
    check(!tag->properties().contains("TRACKNUMBER"),
          "nothing projects TRACKNUMBER");
    check(equals(tag->itemListMap().value("TITLE").values(), {"Title"}),
          "the unrelated TITLE survives the clear");
  }

  // A write targets the canonical physical key and collapses the literal.
  const Applied written = applyAndSave(fixture,
                                       writeDelta("TRACKNUMBER", {"7"}));
  check(written.error.kind == DeltaError::None,
        "writing TRACKNUMBER reports no error");
  {
    TagLib::ByteVectorStream stream(written.bytes);
    TagLib::MPEG::File file(&stream, false);
    TagLib::APE::Tag *tag = file.APETag(false);
    check(tag != nullptr, "write result has an APE tag");
    if(!tag)
      return;
    check(equals(tag->itemListMap().value("TRACK").values(), {"7"}),
          "the canonical TRACK item carries the written value");
    check(!tag->itemListMap().contains("TRACKNUMBER"),
          "the literal TRACKNUMBER item is collapsed");
    check(tag->track() == 7, "track() reads the written value");
    check(equals(tag->properties().value("TRACKNUMBER"), {"7"}),
          "TRACKNUMBER projects exactly the written value");
    check(equals(tag->itemListMap().value("TITLE").values(), {"Title"}),
          "the unrelated TITLE survives the write");
  }
}

void testNonemptyWriteOverBinaryReturnsCollision()
{
  const TagLib::ByteVector payload("\xFE\xED\xFA\xCE", 4);
  const TagLib::ByteVector fixture = makeMpegWithApe(
    [&](TagLib::APE::Tag *ape) {
      addBinary(ape, "ARTIST", payload);
      ape->addValue("TITLE", "Title", true);
    });

  TagLib::ByteVector mutated;
  {
    TagLib::ByteVectorStream stream(fixture);
    TagLib::MPEG::File file(&stream, false);
    TagLib::APE::Tag *tag = file.APETag(false);
    check(tag != nullptr, "fixture has an APE tag");
    if(!tag)
      return;
    check(tag->itemListMap().value("ARTIST").type() ==
            TagLib::APE::Item::Binary,
          "fixture ARTIST is Binary");

    const DeltaError error =
      taglib_wasm::apply_ape_delta(*tag, writeDelta("ARTIST", {"text value"}));
    check(error.kind == DeltaError::BinaryCollision,
          "the write reports BinaryCollision");
    check(error.tag == TagKind::Ape, "the error names the APE tag");
    check(error.key == TagLib::String("ARTIST"), "the error names ARTIST");

    const TagLib::APE::Item artist = tag->itemListMap().value("ARTIST");
    check(artist.type() == TagLib::APE::Item::Binary,
          "the colliding item is left Binary in memory");
    check(artist.binaryData() == payload,
          "the colliding item's payload is left intact in memory");
    check(equals(tag->itemListMap().value("TITLE").values(), {"Title"}),
          "the unrelated TITLE is untouched in memory");
    file.save(TagLib::MPEG::File::APE, TagLib::File::StripNone,
              TagLib::ID3v2::v4, TagLib::File::DoNotDuplicate);
    mutated = *stream.data();
  }

  TagLib::ByteVectorStream stream(mutated);
  TagLib::MPEG::File file(&stream, false);
  TagLib::APE::Tag *tag = file.APETag(false);
  check(tag != nullptr, "result has an APE tag");
  if(!tag)
    return;
  const TagLib::APE::Item artist = tag->itemListMap().value("ARTIST");
  check(artist.type() == TagLib::APE::Item::Binary,
        "the colliding item is still Binary after reparse");
  check(artist.binaryData() == payload,
        "the colliding item's payload is still byte-identical");
  check(equals(tag->itemListMap().value("TITLE").values(), {"Title"}),
        "the unrelated TITLE survives");
  check(!tag->properties().contains("ARTIST"),
        "no text value was written over the binary item");
}

void testMultiValueWriteYieldsOneItem()
{
  const TagLib::ByteVector fixture = makeMpegWithApe(
    [](TagLib::APE::Tag *ape) {
      ape->addValue("ARTIST", "Old", true);
      ape->addValue("TITLE", "Title", true);
    });

  const Applied applied =
    applyAndSave(fixture, writeDelta("ARTIST", {"A", "B", "C"}));
  check(applied.error.kind == DeltaError::None,
        "the multi-value write reports no error");

  TagLib::ByteVectorStream stream(applied.bytes);
  TagLib::MPEG::File file(&stream, false);
  TagLib::APE::Tag *tag = file.APETag(false);
  check(tag != nullptr, "result has an APE tag");
  if(!tag)
    return;
  check(tag->itemListMap().contains("ARTIST"), "the ARTIST item exists");
  check(equals(tag->itemListMap().value("ARTIST").values(), {"A", "B", "C"}),
        "one item carries exactly the three written values");
  check(tag->itemListMap().size() == 2,
        "the replacement did not create extra items");
  check(equals(tag->properties().value("ARTIST"), {"A", "B", "C"}),
        "ARTIST projects the three values in order");
  check(tag->artist() == TagLib::String("A / B / C"),
        "artist() joins the values");
  check(equals(tag->itemListMap().value("TITLE").values(), {"Title"}),
        "the unrelated TITLE survives");
}

void testEmptyValueWriteIsNotRemoval()
{
  const TagLib::ByteVector fixture = makeMpegWithApe(
    [](TagLib::APE::Tag *ape) {
      ape->addValue("ARTIST", "Old", true);
      ape->addValue("TITLE", "Title", true);
    });

  TagLib::ByteVector mutated;
  {
    TagLib::ByteVectorStream stream(fixture);
    TagLib::MPEG::File file(&stream, false);
    TagLib::APE::Tag *tag = file.APETag(false);
    check(tag != nullptr, "fixture has an APE tag");
    if(!tag)
      return;

    const DeltaError error =
      taglib_wasm::apply_ape_delta(*tag, writeDelta("ARTIST", {""}));
    check(error.kind == DeltaError::None,
          "the empty value write reports no error");
    check(tag->itemListMap().contains("ARTIST"),
          "[\"\"] leaves a value: it is not a removal");
    check(tag->itemListMap().value("ARTIST").type() ==
            TagLib::APE::Item::Text,
          "the empty value item is Text");
    check(equals(tag->itemListMap().value("ARTIST").values(), {""}),
          "the item holds exactly one empty value");
    file.save(TagLib::MPEG::File::APE, TagLib::File::StripNone,
              TagLib::ID3v2::v4, TagLib::File::DoNotDuplicate);
    mutated = *stream.data();
  }

  // Measured on the pinned TagLib: Item::render() drops every item for which
  // Item::isEmpty() is true, and a lone empty text value is such an item. The
  // delta contract above keeps [""] distinct from []; persistence is bounded
  // by that upstream renderer (a positional empty value inside a multi-value
  // list does survive). This assertion pins the measured limitation.
  TagLib::ByteVectorStream stream(mutated);
  TagLib::MPEG::File file(&stream, false);
  TagLib::APE::Tag *tag = file.APETag(false);
  check(tag != nullptr, "result has an APE tag");
  if(!tag)
    return;
  check(!tag->itemListMap().contains("ARTIST"),
        "a lone empty text value is dropped by TagLib's renderer");
  check(equals(tag->itemListMap().value("TITLE").values(), {"Title"}),
        "the unrelated TITLE survives");
}

struct Test {
  const char *name;
  void (*run)();
};

} // namespace

int main()
{
  const Test tests[] = {
    {"clear of a text ARTIST preserves an unrelated binary item",
     testClearArtistKeepsBinaryItem},
    {"TRACK and a literal TRACKNUMBER item are both handled",
     testTrackAndLiteralTrackNumberBothHandled},
    {"nonempty write over a binary ARTIST returns BinaryCollision and leaves "
     "the item intact",
     testNonemptyWriteOverBinaryReturnsCollision},
    {"multi-value write yields N values in one item",
     testMultiValueWriteYieldsOneItem},
    {"[\"\"] write is a value, not a removal",
     testEmptyValueWriteIsNotRemoval},
  };

  for(const auto &test : tests) {
    g_test = test.name;
    test.run();
  }

  if(g_failures == 0) {
    std::printf("ALL APE DELTA TESTS PASSED (%zu tests)\n",
                sizeof(tests) / sizeof(tests[0]));
    return 0;
  }
  std::printf("%d CHECK(S) FAILED\n", g_failures);
  return 1;
}
