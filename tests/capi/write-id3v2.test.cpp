// Contract tests for ID3v2 targeted mutation (src/capi/taglib_id3v2_delta.h).
//
// Each test builds an MPEG fixture with TagLib, writes and reparses it, applies
// one KeyDelta to the reparsed ID3v2 tag, saves, and reparses again. Every
// assertion is made against rendered-then-reparsed frames: the helper must
// change exactly the frame instances whose concrete projection is the target
// key and leave every other frame byte-identical.
//
// Build and run: bash tests/run-write-delta.sh

#include "taglib_id3v2_delta.h"

#include <commentsframe.h>
#include <id3v2framefactory.h>
#include <id3v2tag.h>
#include <mpegfile.h>
#include <tbytevector.h>
#include <tbytevectorstream.h>
#include <textidentificationframe.h>
#include <tpropertymap.h>
#include <tstring.h>
#include <tstringlist.h>
#include <unknownframe.h>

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

std::string text(const TagLib::String &value)
{
  return std::string(value.toCString(true));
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

TagLib::ID3v2::UserTextIdentificationFrame *userTextFrame(
  const char *description, std::initializer_list<const char *> values)
{
  TagLib::StringList list;
  for(const char *value : values)
    list.append(TagLib::String(value));
  return new TagLib::ID3v2::UserTextIdentificationFrame(
    TagLib::String(description), list, TagLib::String::UTF8);
}

TagLib::ID3v2::CommentsFrame *commentFrame(const char *description,
                                          const char *value)
{
  auto *frame = new TagLib::ID3v2::CommentsFrame(TagLib::String::UTF8);
  frame->setDescription(TagLib::String(description));
  frame->setText(TagLib::String(value));
  return frame;
}

TagLib::ByteVector rawUnknownFrame(const TagLib::ByteVector &body)
{
  TagLib::ByteVector raw("XYZW");
  raw.append(TagLib::ByteVector::fromUInt(body.size(), true)); // v2.4 size
  raw.append(TagLib::ByteVector("\0\0", 2));                   // flags
  raw.append(body);
  return raw;
}

TagLib::ByteVector makeMpegWithId3v2(
  const std::function<void(TagLib::ID3v2::Tag *)> &build)
{
  TagLib::ByteVectorStream stream(mpegAudio());
  {
    TagLib::MPEG::File file(&stream, false);
    build(file.ID3v2Tag(true));
    file.save(TagLib::MPEG::File::ID3v2, TagLib::File::StripNone,
              TagLib::ID3v2::v4, TagLib::File::DoNotDuplicate);
  }
  return *stream.data();
}

// Applies one delta entry to the fixture's reparsed ID3v2 tag, then saves and
// returns the rendered bytes.
TagLib::ByteVector saveWithDelta(const TagLib::ByteVector &fixture,
                                 const KeyDelta &delta)
{
  TagLib::ByteVectorStream stream(fixture);
  {
    TagLib::MPEG::File file(&stream, false);
    TagLib::ID3v2::Tag *tag = file.ID3v2Tag(false);
    check(tag != nullptr, "fixture has an ID3v2 tag");
    if(!tag)
      return *stream.data();
    const DeltaError error = taglib_wasm::apply_id3v2_delta(*tag, delta);
    check(error.kind == DeltaError::None, "apply reports no error");
    file.save(TagLib::MPEG::File::ID3v2, TagLib::File::StripNone,
              TagLib::ID3v2::v4, TagLib::File::DoNotDuplicate);
  }
  return *stream.data();
}

KeyDelta removeDelta(const char *key)
{
  return KeyDelta{TagKind::Id3v2, TagLib::String(key), TagLib::StringList(),
                  true};
}

KeyDelta writeDelta(const char *key,
                    std::initializer_list<const char *> values)
{
  KeyDelta delta{TagKind::Id3v2, TagLib::String(key), TagLib::StringList(),
                 false};
  for(const char *value : values)
    delta.values.append(TagLib::String(value));
  return delta;
}

// --- projection helpers -----------------------------------------------------

unsigned int txxxCount(const TagLib::ID3v2::Tag &tag, const char *description)
{
  unsigned int count = 0;
  for(TagLib::ID3v2::Frame *frame : tag.frameList("TXXX")) {
    const auto *txxx =
      dynamic_cast<const TagLib::ID3v2::UserTextIdentificationFrame *>(frame);
    if(txxx && txxx->description() == TagLib::String(description))
      ++count;
  }
  return count;
}

bool projectsPlainComment(const TagLib::ID3v2::Frame *frame)
{
  const auto *comment =
    dynamic_cast<const TagLib::ID3v2::CommentsFrame *>(frame);
  if(!comment)
    return false;
  const TagLib::String description = comment->description().upper();
  return description.isEmpty() || description == "COMMENT";
}

unsigned int plainCommentCount(const TagLib::ID3v2::Tag &tag)
{
  unsigned int count = 0;
  for(TagLib::ID3v2::Frame *frame : tag.frameList("COMM")) {
    if(projectsPlainComment(frame))
      ++count;
  }
  return count;
}

const TagLib::ID3v2::CommentsFrame *findComment(const TagLib::ID3v2::Tag &tag,
                                                const char *description)
{
  for(TagLib::ID3v2::Frame *frame : tag.frameList("COMM")) {
    const auto *comment =
      dynamic_cast<const TagLib::ID3v2::CommentsFrame *>(frame);
    if(comment && comment->description().upper() ==
                    TagLib::String(description).upper())
      return comment;
  }
  return nullptr;
}

// --- tests ------------------------------------------------------------------

void testClearArtistKeepsUnrelatedFrames()
{
  const TagLib::ByteVector fixture = makeMpegWithId3v2([](TagLib::ID3v2::Tag *tag) {
    tag->addFrame(textFrame("TPE1", {"Alice"}));
    tag->addFrame(userTextFrame("ARTIST", {"Alice TXXX"}));
    tag->addFrame(userTextFrame("iTunNORM", {"00000NORM"}));
    tag->addFrame(commentFrame("iTunSMPB", "SMPB"));
  });

  {
    TagLib::ByteVectorStream stream(fixture);
    TagLib::MPEG::File file(&stream, false);
    TagLib::ID3v2::Tag *tag = file.ID3v2Tag(false);
    check(tag && tag->frameList("TPE1").size() == 1, "fixture holds TPE1");
    check(tag && txxxCount(*tag, "ARTIST") == 1, "fixture holds TXXX:ARTIST");
    check(tag && txxxCount(*tag, "iTunNORM") == 1,
          "fixture holds TXXX:iTunNORM");
  }

  const TagLib::ByteVector mutated = saveWithDelta(fixture, removeDelta("ARTIST"));

  TagLib::ByteVectorStream stream(mutated);
  TagLib::MPEG::File file(&stream, false);
  TagLib::ID3v2::Tag *tag = file.ID3v2Tag(false);
  check(tag != nullptr, "result has an ID3v2 tag");
  if(!tag)
    return;
  check(tag->frameList("TPE1").isEmpty(), "TPE1 is removed");
  check(txxxCount(*tag, "ARTIST") == 0, "TXXX:ARTIST is removed");
  check(txxxCount(*tag, "iTunNORM") == 1, "TXXX:iTunNORM survives");
  check(tag->frameList("COMM").size() == 1, "COMM:iTunSMPB survives");
  check(tag->frameList().size() == 2, "only the two unrelated frames remain");
  const TagLib::PropertyMap properties = tag->properties();
  check(!properties.contains("ARTIST"), "nothing projects ARTIST");
  check(properties.contains("COMMENT:ITUNSMPB"),
        "the described comment still projects its own key");
}

void testClearCommentRemovesEveryPlainProjection()
{
  const TagLib::ByteVector fixture = makeMpegWithId3v2([](TagLib::ID3v2::Tag *tag) {
    tag->addFrame(commentFrame("", "bare text"));
    tag->addFrame(commentFrame("COMMENT", "upper"));
    tag->addFrame(commentFrame("comment", "lower"));
    tag->addFrame(commentFrame("iTunNORM", "norm"));
    tag->addFrame(userTextFrame("COMMENT", {"txxx comment"}));
  });

  {
    TagLib::ByteVectorStream stream(fixture);
    TagLib::MPEG::File file(&stream, false);
    TagLib::ID3v2::Tag *tag = file.ID3v2Tag(false);
    check(tag && plainCommentCount(*tag) == 3,
          "fixture holds bare, COMMENT and comment frames");
    check(tag && txxxCount(*tag, "COMMENT") == 1, "fixture holds TXXX:COMMENT");
    check(tag && findComment(*tag, "iTunNORM") != nullptr,
          "fixture holds COMM:iTunNORM");
  }

  const TagLib::ByteVector mutated = saveWithDelta(fixture, removeDelta("COMMENT"));

  TagLib::ByteVectorStream stream(mutated);
  TagLib::MPEG::File file(&stream, false);
  TagLib::ID3v2::Tag *tag = file.ID3v2Tag(false);
  check(tag != nullptr, "result has an ID3v2 tag");
  if(!tag)
    return;
  check(plainCommentCount(*tag) == 0,
        "bare, COMMENT and comment COMM frames are removed");
  check(txxxCount(*tag, "COMMENT") == 0, "TXXX:COMMENT is removed");
  const TagLib::ID3v2::CommentsFrame *norm = findComment(*tag, "iTunNORM");
  check(norm != nullptr, "COMM:iTunNORM survives");
  check(norm && text(norm->text()) == "norm", "COMM:iTunNORM keeps its text");
  check(tag->frameList("COMM").size() == 1, "only the described COMM remains");
  check(tag->frameList().size() == 1, "one frame remains in the tag");
  const TagLib::PropertyMap properties = tag->properties();
  check(!properties.contains("COMMENT"), "nothing projects the plain COMMENT key");
  check(properties.contains("COMMENT:ITUNNORM") &&
          equals(properties["COMMENT:ITUNNORM"], {"norm"}),
        "the described frame still projects COMMENT:ITUNNORM");
}

void testMultiValueWriteReplacesOneFrame()
{
  const TagLib::ByteVector fixture = makeMpegWithId3v2([](TagLib::ID3v2::Tag *tag) {
    tag->addFrame(textFrame("TPE1", {"Old"}));
    tag->addFrame(textFrame("TIT2", {"Title"}));
  });

  const TagLib::ByteVector mutated =
    saveWithDelta(fixture, writeDelta("ARTIST", {"A", "B"}));

  TagLib::ByteVectorStream stream(mutated);
  TagLib::MPEG::File file(&stream, false);
  TagLib::ID3v2::Tag *tag = file.ID3v2Tag(false);
  check(tag != nullptr, "result has an ID3v2 tag");
  if(!tag)
    return;
  check(tag->frameList("TPE1").size() == 1, "one TPE1 frame");
  const auto *tpe1 = dynamic_cast<const TagLib::ID3v2::TextIdentificationFrame *>(
    tag->frameList("TPE1").front());
  check(tpe1 && equals(tpe1->fieldList(), {"A", "B"}),
        "the single frame carries both values");
  const TagLib::PropertyMap properties = tag->properties();
  check(equals(properties["ARTIST"], {"A", "B"}),
        "ARTIST projects both values");
  check(text(tag->artist()) == "A / B", "artist() joins both values");
  check(tag->frameList("TIT2").size() == 1, "the unrelated TIT2 survives");
}

void testUnrelatedClearKeepsUnknownFrameBody()
{
  const TagLib::ByteVector body("unknown-frame-body", 18);
  const TagLib::ByteVector fixture =
    makeMpegWithId3v2([&body](TagLib::ID3v2::Tag *tag) {
      tag->addFrame(textFrame("TIT2", {"Title"}));
      TagLib::ID3v2::Frame *unknown =
        TagLib::ID3v2::FrameFactory::instance()->createFrame(
          rawUnknownFrame(body), tag->header());
      check(unknown != nullptr, "the unknown frame parses");
      if(unknown)
        tag->addFrame(unknown);
    });

  TagLib::ByteVector unknownBefore;
  {
    TagLib::ByteVectorStream stream(fixture);
    TagLib::MPEG::File file(&stream, false);
    TagLib::ID3v2::Tag *tag = file.ID3v2Tag(false);
    check(tag && tag->frameList("XYZW").size() == 1,
          "fixture holds the unknown frame");
    if(tag && !tag->frameList("XYZW").isEmpty()) {
      const auto *unknown = dynamic_cast<const TagLib::ID3v2::UnknownFrame *>(
        tag->frameList("XYZW").front());
      check(unknown && unknown->data() == body,
            "fixture holds the unknown frame body");
      unknownBefore = tag->frameList("XYZW").front()->render();
    }
  }

  const TagLib::ByteVector mutated = saveWithDelta(fixture, removeDelta("TITLE"));

  TagLib::ByteVectorStream stream(mutated);
  TagLib::MPEG::File file(&stream, false);
  TagLib::ID3v2::Tag *tag = file.ID3v2Tag(false);
  check(tag != nullptr, "result has an ID3v2 tag");
  if(!tag)
    return;
  check(tag->frameList("TIT2").isEmpty(), "TITLE is cleared");
  check(tag->frameList("XYZW").size() == 1, "the unknown frame survives");
  if(!tag->frameList("XYZW").isEmpty()) {
    const auto *unknown = dynamic_cast<const TagLib::ID3v2::UnknownFrame *>(
      tag->frameList("XYZW").front());
    check(unknown && unknown->data() == body,
          "the unknown frame body is byte-identical");
    check(tag->frameList("XYZW").front()->render() == unknownBefore,
          "the rendered unknown frame is byte-identical");
  }
}

void testNumericGenreEmptyProjectionIsUnchanged()
{
  const TagLib::ByteVector fixture = makeMpegWithId3v2([](TagLib::ID3v2::Tag *tag) {
    tag->addFrame(textFrame("TCON", {"999"}));
    tag->addFrame(textFrame("TIT2", {"Title"}));
  });

  TagLib::ByteVector tconBefore;
  {
    TagLib::ByteVectorStream stream(fixture);
    TagLib::MPEG::File file(&stream, false);
    TagLib::ID3v2::Tag *tag = file.ID3v2Tag(false);
    check(tag && tag->frameList("TCON").size() == 1, "fixture holds TCON");
    if(tag && !tag->frameList("TCON").isEmpty()) {
      const TagLib::PropertyMap properties = tag->properties();
      check(properties.contains("GENRE") && equals(properties["GENRE"], {""}),
            "the numeric TCON projects [\"\"]");
      // The scalar tag API reads the raw frame text; only the property
      // projection maps the numeric genre through ID3v1::genre().
      check(text(tag->genre()) == "999", "genre() keeps the raw text");
      tconBefore = tag->frameList("TCON").front()->render();
    }
  }

  const TagLib::ByteVector mutated = saveWithDelta(fixture, writeDelta("GENRE", {""}));

  TagLib::ByteVectorStream stream(mutated);
  TagLib::MPEG::File file(&stream, false);
  TagLib::ID3v2::Tag *tag = file.ID3v2Tag(false);
  check(tag != nullptr, "result has an ID3v2 tag");
  if(!tag)
    return;
  check(tag->frameList("TCON").size() == 1, "no second TCON frame is created");
  if(!tag->frameList("TCON").isEmpty())
    check(tag->frameList("TCON").front()->render() == tconBefore,
          "the numeric TCON is byte-identical");
  const TagLib::PropertyMap properties = tag->properties();
  check(properties.contains("GENRE") && equals(properties["GENRE"], {""}),
        "GENRE still projects [\"\"]");
  check(tag->frameList("TIT2").size() == 1, "the unrelated TIT2 survives");
}

void testTiplMemberReplacementKeepsSiblings()
{
  const TagLib::ByteVector fixture = makeMpegWithId3v2([](TagLib::ID3v2::Tag *tag) {
    TagLib::PropertyMap members;
    members.insert("ARRANGER", TagLib::StringList("Alice"));
    members.insert("PRODUCER", TagLib::StringList("Bob"));
    tag->addFrame(
      TagLib::ID3v2::TextIdentificationFrame::createTIPLFrame(members));
  });

  {
    TagLib::ByteVectorStream stream(fixture);
    TagLib::MPEG::File file(&stream, false);
    TagLib::ID3v2::Tag *tag = file.ID3v2Tag(false);
    check(tag && tag->frameList("TIPL").size() == 1, "fixture holds TIPL");
    if(tag) {
      const TagLib::PropertyMap properties = tag->properties();
      check(equals(properties["ARRANGER"], {"Alice"}), "fixture holds ARRANGER");
      check(equals(properties["PRODUCER"], {"Bob"}), "fixture holds PRODUCER");
    }
  }

  const TagLib::ByteVector mutated =
    saveWithDelta(fixture, writeDelta("PRODUCER", {"Carol"}));

  TagLib::ByteVectorStream stream(mutated);
  TagLib::MPEG::File file(&stream, false);
  TagLib::ID3v2::Tag *tag = file.ID3v2Tag(false);
  check(tag != nullptr, "result has an ID3v2 tag");
  if(!tag)
    return;
  check(tag->frameList("TIPL").size() == 1, "the TIPL frame is edited in place");
  check(tag->frameList("TXXX").isEmpty(),
        "no TXXX frame is created for a grouped member");
  const TagLib::PropertyMap properties = tag->properties();
  check(equals(properties["PRODUCER"], {"Carol"}),
        "the replaced member holds the new value");
  check(equals(properties["ARRANGER"], {"Alice"}),
        "the untouched member is preserved");
}

struct Test {
  const char *name;
  void (*run)();
};

} // namespace

int main()
{
  const Test tests[] = {
    {"clearing ARTIST removes TPE1 and TXXX:ARTIST but keeps TXXX:iTunNORM",
     testClearArtistKeepsUnrelatedFrames},
    {"clearing COMMENT removes bare, COMMENT, comment and TXXX:COMMENT frames "
     "but keeps described frames",
     testClearCommentRemovesEveryPlainProjection},
    {"a two-value write over one existing frame yields one frame with two "
     "values",
     testMultiValueWriteReplacesOneFrame},
    {"an unrelated clear leaves an unknown frame body byte-identical",
     testUnrelatedClearKeepsUnknownFrameBody},
    {"a numeric TCON projecting [\"\"] survives a [\"\"] write unchanged",
     testNumericGenreEmptyProjectionIsUnchanged},
    {"replacing one TIPL member preserves the other members",
     testTiplMemberReplacementKeepsSiblings},
  };

  for(const auto &test : tests) {
    g_test = test.name;
    test.run();
  }

  if(g_failures == 0) {
    std::printf("ALL ID3V2 DELTA TESTS PASSED (%zu tests)\n",
                sizeof(tests) / sizeof(tests[0]));
    return 0;
  }
  std::printf("%d CHECK(S) FAILED\n", g_failures);
  return 1;
}
