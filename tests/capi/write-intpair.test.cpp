// Contract tests for the write-side int-pair normalization
// (src/capi/taglib_intpair.h).
//
// The pair (ID3v2 TRCK/TPOS, MP4 trkn/disk) is ONE stored value, so the
// caller's intent for the numerator decides the pair and the total is folded
// exactly once. These tests pin the pure PropertyMap rules a save relies on;
// no file is opened and no tag is mutated. The public save path is not wired
// to the intent model until a later task, so this binary is the contract the
// rebuilt Wasm must honor, not a statement about current end-to-end behavior.
//
// Build and run: bash tests/run-write-delta.sh

#include "taglib_intpair.h"

#include <tpropertymap.h>
#include <tstring.h>
#include <tstringlist.h>

#include <cstdio>
#include <initializer_list>
#include <string>
#include <utility>

using taglib_wasm::merge_intpair_properties;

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

TagLib::StringList list(std::initializer_list<const char *> values)
{
  TagLib::StringList out;
  for(const char *value : values)
    out.append(TagLib::String(value));
  return out;
}

TagLib::PropertyMap mapWith(
  std::initializer_list<std::pair<const char *, TagLib::StringList>> entries)
{
  TagLib::PropertyMap map;
  for(const auto &[key, values] : entries)
    map[TagLib::String(key)] = values;
  return map;
}

std::string dump(const TagLib::PropertyMap &map)
{
  std::string out = "{";
  for(const auto &[key, values] : map) {
    if(out.size() > 1)
      out += ", ";
    out += std::string(key.toCString(true)) + "=[";
    for(const auto &value : values)
      out += std::string(value.toCString(true)) + "|";
    out += "]";
  }
  return out + "}";
}

std::string valueOf(const TagLib::PropertyMap &map, const char *key)
{
  if(!map.contains(TagLib::String(key)))
    return "<absent>";
  return std::string(map[TagLib::String(key)].toString("|").toCString(true));
}

size_t countOf(const TagLib::PropertyMap &map, const char *key)
{
  if(!map.contains(TagLib::String(key)))
    return 0;
  return map[TagLib::String(key)].size();
}

// A numerator and its separate total fold into the pair once; re-sending the
// total against the already-folded value must not append a second denominator.
void testNumeratorAndTotalNormalizeOnce()
{
  TagLib::PropertyMap map = mapWith({
    {"TRACKNUMBER", list({"5"})},
    {"TRACKTOTAL", list({"12"})},
    {"DISCNUMBER", list({"1"})},
    {"DISCTOTAL", list({"2"})},
  });
  merge_intpair_properties(map);
  check(valueOf(map, "TRACKNUMBER") == "5/12",
        "track folds to 5/12, got " + dump(map));
  check(countOf(map, "TRACKNUMBER") == 1, "the track pair is one value");
  check(!map.contains("TRACKTOTAL"), "the separate track total is consumed");
  check(valueOf(map, "DISCNUMBER") == "1/2",
        "disc folds to 1/2, got " + dump(map));
  check(!map.contains("DISCTOTAL"), "the separate disc total is consumed");

  // The caller's own pair is authoritative; a different separate total must
  // neither overwrite it nor be appended.
  TagLib::PropertyMap stated = mapWith({
    {"TRACKNUMBER", list({"3/9"})},
    {"TRACKTOTAL", list({"12"})},
  });
  merge_intpair_properties(stated);
  check(valueOf(stated, "TRACKNUMBER") == "3/9",
        "a stated pair wins over the separate total, got " + dump(stated));
  check(!stated.contains("TRACKTOTAL"), "the redundant total is dropped");

  // A second pass over the function's own output changes nothing.
  merge_intpair_properties(map);
  check(valueOf(map, "TRACKNUMBER") == "5/12" &&
          countOf(map, "TRACKNUMBER") == 1,
        "normalizing the output is a no-op, got " + dump(map));
}

// A cleared numerator never resurrects a real number. With a pending nonempty
// total it re-pairs with the "0" sentinel (the same shape a total-only or
// pair-removal-then-total write produces); with no pending total it stays the
// bare clear and no pair is fabricated.
void testClearedNumeratorNeverReusesRealNumber()
{
  TagLib::PropertyMap map = mapWith({
    {"TRACKNUMBER", TagLib::StringList()},
    {"TRACKTOTAL", list({"12"})},
    {"DISCNUMBER", TagLib::StringList()},
    {"DISCTOTAL", list({"2"})},
  });
  merge_intpair_properties(map);
  check(valueOf(map, "TRACKNUMBER") == "0/12",
        "an empty track numerator pairs with the zero sentinel, got " +
          dump(map));
  check(countOf(map, "TRACKNUMBER") == 1, "the track pair is one value");
  check(!map.contains("TRACKTOTAL"),
        "the pending track total is consumed, got " + dump(map));
  check(valueOf(map, "DISCNUMBER") == "0/2",
        "an empty disc numerator pairs with the zero sentinel, got " +
          dump(map));
  check(!map.contains("DISCTOTAL"),
        "the pending disc total is consumed, got " + dump(map));

  // Without a pending total the clear stands alone: the empty entry stays so
  // the apply pass removes the field, and no "0/..." pair is invented.
  TagLib::PropertyMap cleared = mapWith({
    {"TRACKNUMBER", TagLib::StringList()},
    {"TRACKTOTAL", TagLib::StringList()},
  });
  merge_intpair_properties(cleared);
  check(valueOf(cleared, "TRACKNUMBER") == "",
        "a clear with an empty total stays a clear, got " + dump(cleared));
  check(!cleared.contains("TRACKTOTAL") ||
          cleared["TRACKTOTAL"].isEmpty(),
        "the empty total list is not a value, got " + dump(cleared));
}

// A total with no numerator pairs with the "0" sentinel: that is the
// established encoding for "a total without a stated number" (a pair removal
// followed by a total write must store "0/total", taglib-6ubi.19). It must
// never inject a previously carried real numerator -- a numerator key that is
// present is authoritative.
void testTotalOnlyUsesZeroSentinel()
{
  TagLib::PropertyMap map = mapWith({
    {"TRACKTOTAL", list({"12"})},
    {"DISCTOTAL", list({"2"})},
  });
  merge_intpair_properties(map);
  check(valueOf(map, "TRACKNUMBER") == "0/12",
        "a total-only track write stores the zero-sentinel pair, got " +
          dump(map));
  check(countOf(map, "TRACKNUMBER") == 1, "the track pair is one value");
  check(!map.contains("TRACKTOTAL"),
        "the separate track total is consumed, got " + dump(map));
  check(valueOf(map, "DISCNUMBER") == "0/2",
        "a total-only disc write stores the zero-sentinel pair, got " +
          dump(map));
  check(!map.contains("DISCTOTAL"),
        "the separate disc total is consumed, got " + dump(map));
}

// One handle, three successive writes: fold, renumber, then a merged map that
// carries the folded pair AND a re-sent total. Nothing may re-fold.
void testSuccessiveWritesDoNotRefold()
{
  TagLib::PropertyMap first = mapWith({
    {"TRACKNUMBER", list({"5"})},
    {"TRACKTOTAL", list({"12"})},
  });
  merge_intpair_properties(first);
  check(valueOf(first, "TRACKNUMBER") == "5/12",
        "the first write folds, got " + dump(first));

  TagLib::PropertyMap second = mapWith({
    {"TRACKNUMBER", list({"7"})},
    {"TRACKTOTAL", list({"12"})},
  });
  merge_intpair_properties(second);
  check(valueOf(second, "TRACKNUMBER") == "7/12",
        "the second write renumbers the pair, got " + dump(second));
  check(!second.contains("TRACKTOTAL"), "the second write consumes its total");

  TagLib::PropertyMap third = mapWith({
    {"TRACKNUMBER", list({"7/12"})},
    {"TRACKTOTAL", list({"12"})},
  });
  merge_intpair_properties(third);
  check(valueOf(third, "TRACKNUMBER") == "7/12",
        "a re-sent total does not append a second denominator, got " +
          dump(third));
  check(countOf(third, "TRACKNUMBER") == 1, "the pair stays one value");
}

struct Test {
  const char *name;
  void (*run)();
};

}  // namespace

int main()
{
  const Test tests[] = {
    {"a numerator and total normalize once", testNumeratorAndTotalNormalizeOnce},
    {"a cleared numerator never reuses a real number",
     testClearedNumeratorNeverReusesRealNumber},
    {"a total-only write pairs with the zero sentinel",
     testTotalOnlyUsesZeroSentinel},
    {"successive writes on one handle do not re-fold",
     testSuccessiveWritesDoNotRefold},
  };

  for(const auto &test : tests) {
    g_test = test.name;
    std::printf("RUN  %s\n", test.name);
    test.run();
  }

  if(g_failures == 0) {
    std::printf("ALL INTPAIR TESTS PASSED (%zu tests)\n",
                sizeof(tests) / sizeof(tests[0]));
    return 0;
  }
  std::printf("%d CHECK(S) FAILED\n", g_failures);
  return 1;
}
