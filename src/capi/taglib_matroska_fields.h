/**
 * @fileoverview The fields in the bytes of Matroska tags, each beside what TagLib reads of it.
 *
 * TagLib gives the fields of all tags as one list, without where each stands and what it does not
 * read. taglib_matroska_several.h (several parts for tags) and taglib_matroska_tags.h (a save)
 * need both.
 */
#ifndef TAGLIB_MATROSKA_FIELDS_H
#define TAGLIB_MATROSKA_FIELDS_H

#include "taglib_ebml.h"
#include "taglib_id3v2_layout.h"

#include <matroskaelement.h>
#include <matroskafile.h>
#include <matroskaproperties.h>
#include <matroskasimpletag.h>
#include <matroskatag.h>
#include <tbytevectorstream.h>
#include <tpropertymap.h>

#include <algorithm>
#include <map>
#include <optional>
#include <vector>

namespace taglib_wasm {

namespace matroska_detail {

using namespace ebml_detail;
using TagLib::ByteVector;
using TagLib::offset_t;
using TagLib::Matroska::SimpleTag;
using TagLib::Matroska::SimpleTagsList;

constexpr unsigned int kTag = 0x7373;
constexpr unsigned int kTargets = 0x63C0;
constexpr unsigned int kSimpleTag = 0x67C8;
constexpr unsigned int kTagName = 0x45A3;
constexpr unsigned int kTagString = 0x4487;
constexpr unsigned int kTagBinary = 0x4485;
constexpr unsigned int kAttachedFile = 0x61A7;
constexpr unsigned int kChecksum = 0xBF;
constexpr unsigned int kVoid = 0xEC;

/**
 * \a part as what TagLib writes. That base class is private to users of TagLib, which only a
 * cast in this style passes over ([expr.cast]).
 */
template <typename Part>
TagLib::Matroska::Element* as_element(Part* part) {
    return (TagLib::Matroska::Element*)part;
}

/** How many bytes state \a size. All bits set would state that it is unknown. */
inline unsigned int size_width(unsigned long long size) {
    unsigned int width = 1;
    while (size >= (1ULL << (7 * width)) - 1) ++width;
    return width;
}

/** An element with \a id around \a body. */
inline ByteVector element_around(unsigned int id, const ByteVector& body) {
    const ByteVector wide = ByteVector::fromUInt(id);
    unsigned int zeros = 0;
    while (zeros < 3 && wide[static_cast<int>(zeros)] == '\0') ++zeros;
    const unsigned int width = size_width(body.size());
    const ByteVector stated =
        ByteVector::fromULongLong(body.size() | 1ULL << (7 * width)).mid(8 - width);
    return wide.mid(zeros) + stated + body;
}

/** An element of \a size bytes, two or more, that holds nothing. */
inline ByteVector empty_space(unsigned int size) {
    constexpr unsigned int kShortHead = 2;
    constexpr unsigned int kWideHead = 9;
    ByteVector bytes(size, '\0');
    bytes[0] = static_cast<char>(kVoid);
    if (size < kWideHead) {
        bytes[1] = static_cast<char>(0x80 | (size - kShortHead));
    } else {
        const ByteVector stated = ByteVector::fromLongLong(size - kWideHead);
        std::copy(stated.begin(), stated.end(), bytes.begin() + 1);
        bytes[1] = 1;
    }
    return bytes;
}

/**
 * How many bytes to put into an element, which is \a empty bytes long without them, to make it as
 * long as \a whole. Those \a around the bytes, by the size of their content, state a larger size
 * then. The length can be one that this never has, where a size begins to take another byte: an
 * empty element then fills up \a whole.
 */
inline unsigned int length_within(ByteVector& whole, unsigned int empty,
                                  const std::vector<unsigned int>& around) {
    const auto size_of = [&](unsigned int length) {
        unsigned int more = length;
        for (const unsigned int size : around) more += size_width(size + more) - size_width(size);
        return empty + more;
    };
    const auto fill = [&](unsigned int bytes) {
        constexpr unsigned int kLeast = 2;
        whole.append(element_around(kVoid, ByteVector(std::max(bytes, kLeast) - kLeast, '\0')));
    };
    if (whole.size() < empty) fill(empty - whole.size());
    for (;;) {
        unsigned int length = whole.size() - empty;
        while (length > 0 && size_of(length) > whole.size()) --length;
        if (size_of(length) == whole.size()) return length;
        fill(0);
    }
}

struct Part {
    unsigned int id = 0;
    /** All of it, with its ID and size. */
    ByteVector whole;
    ByteVector body;
};

/** The elements that \a bytes are made of. What is none is a last part without an ID. */
inline std::vector<Part> parts_of(const ByteVector& bytes) {
    std::vector<Part> parts;
    TagLib::ByteVectorStream stream(bytes);
    id3v2_layout::BytesFile file(&stream);
    EbmlHeads heads(&file);
    const auto length = static_cast<offset_t>(bytes.size());
    for (offset_t at = 0; at < length;) {
        const auto found = ebml_element(heads, at);
        const auto from = static_cast<unsigned int>(at);
        if (!found || found->end.value_or(length) > length) {
            parts.push_back({0, bytes.mid(from), {}});
            break;
        }
        const offset_t end = found->end.value_or(length);
        const auto body = static_cast<unsigned int>(found->body);
        Part part{found->id, bytes.mid(from, static_cast<unsigned int>(end - at)),
                  bytes.mid(body, static_cast<unsigned int>(end - found->body))};
        // One that states no size would take in what is put behind it.
        if (!found->end) part.whole = element_around(part.id, part.body);
        parts.push_back(part);
        at = end;
    }
    return parts;
}

/**
 * \a tags, Tag or AttachedFile elements, without half an element at the end, on any level. What
 * TagLib makes of one depends on the bytes behind it, which a save can change.
 */
inline ByteVector with_whole_end(const ByteVector& tags, int depth = 0) {
    constexpr int kMaxDepth = 64;
    const auto parts = parts_of(tags);
    if (parts.empty()) return tags;
    const Part& last = parts.back();
    const auto before = [&] {
        ByteVector bytes;
        for (size_t i = 0; i + 1 < parts.size(); ++i) bytes.append(parts[i].whole);
        return bytes;
    };
    if (last.id == 0) return with_whole_end(before(), depth);
    if (last.id != kTag && last.id != kTargets && last.id != kSimpleTag &&
        last.id != kAttachedFile) {
        return tags;
    }
    if (depth >= kMaxDepth) return tags;
    const ByteVector body = with_whole_end(last.body, depth + 1);
    return body == last.body ? tags : before() + element_around(last.id, body);
}

/** The bytes that TagLib writes for \a fields. */
inline ByteVector rendered(const SimpleTagsList& fields) {
    TagLib::Matroska::Tag scratch;
    scratch.addSimpleTags(fields);
    auto* element = as_element(&scratch);
    element->render();
    return element->data();
}

/** The one field that TagLib writes for \a field, without the tag around it. */
inline ByteVector rendered_field(const SimpleTag& field) {
    SimpleTagsList one;
    one.append(field);
    const ByteVector tags = parts_of(rendered(one)).front().body;
    return parts_of(parts_of(tags).front().body).back().whole;
}

/**
 * A file that TagLib reads \a part of, one element, with the bytes \a behind it. TagLib reads more
 * elements in a longer file, one for each 32 bytes, so empty space makes it long enough.
 */
inline ByteVector file_around(const ByteVector& part, const ByteVector& behind = {}) {
    constexpr unsigned int kEbml = 0x1A45DFA3;
    constexpr unsigned long long kAlways = 1000;
    constexpr unsigned long long kMost = 1000000;
    TagLib::ByteVectorStream bytes(part);
    id3v2_layout::BytesFile counted(&bytes);
    EbmlHeads heads(&counted);
    const auto count = std::min(count_ebml(heads, *ebml_element(heads, 0)), kMost);
    ByteVector file = element_around(kEbml, {}) + element_around(kSegment, part + behind);
    if (count > kAlways) {
        file.append(element_around(kVoid, ByteVector(static_cast<unsigned int>(32 * count), '\0')));
    }
    return file;
}

/** What TagLib reads of \a tags, one or more Tag elements. */
inline SimpleTagsList read_tags(const ByteVector& tags) {
    TagLib::ByteVectorStream stream(file_around(element_around(kTags, tags)));
    const TagLib::Matroska::File read(&stream, false);
    const auto* tag = read.tag(false);
    return tag != nullptr ? tag->simpleTagsList() : SimpleTagsList();
}

/** The property that TagLib shows \a field as, or nothing where it shows none. */
inline TagLib::String shown_key(const SimpleTag& field) {
    TagLib::Matroska::Tag scratch;
    scratch.addSimpleTag(field);
    const TagLib::PropertyMap shown = scratch.properties();
    return shown.isEmpty() ? TagLib::String() : shown.begin()->first;
}

/** Whether properties() shows \a field, which it does not without a value. */
inline bool is_shown(const SimpleTag& field) {
    return !field.toString().isEmpty() && !shown_key(field).isEmpty();
}

/** What the order of \a field counts among: its property, or else others of its name. */
inline TagLib::String order_key(const SimpleTag& field) {
    const TagLib::String shown = shown_key(field);
    return shown.isEmpty() ? "=" + field.name() : shown;
}

/** The values that properties() shows of \a fields under \a key. */
inline TagLib::StringList shown_values(const SimpleTagsList& fields, const char* key) {
    TagLib::Matroska::Tag scratch;
    scratch.addSimpleTags(fields);
    TagLib::StringList values;
    for (const TagLib::String& value : scratch.properties().value(key)) {
        if (!value.isEmpty()) values.append(value);
    }
    return values;
}

inline TagLib::StringList titles_of(const SimpleTagsList& fields) {
    return shown_values(fields, "TITLE");
}

/** \a fields of the tags, and the \a title in the header of the file where they have none. */
inline SimpleTagsList with_header_title(SimpleTagsList fields, const TagLib::String& title) {
    if (!title.isEmpty() && titles_of(fields).isEmpty()) {
        fields.append(SimpleTag("TITLE", title, SimpleTag::TargetTypeValue::Track));
    }
    return fields;
}

/** The title in the header of \a file, as it was opened. */
inline TagLib::String header_title(const TagLib::Matroska::File& file) {
    const auto* properties = file.audioProperties();
    return properties != nullptr ? properties->title() : TagLib::String();
}

inline bool same_targets(const SimpleTag& a, const SimpleTag& b) {
    return a.targetTypeValue() == b.targetTypeValue() && a.trackUid() == b.trackUid() &&
           a.editionUid() == b.editionUid() && a.chapterUid() == b.chapterUid() &&
           a.attachmentUid() == b.attachmentUid();
}

/** Whether \a a and \a b are the same but for their values. */
inline bool same_field(const SimpleTag& a, const SimpleTag& b) {
    // TagLib writes "und" for a language that is not stated.
    const auto language_of = [](const SimpleTag& field) {
        return field.language().isEmpty() ? TagLib::String("und") : field.language();
    };
    return same_targets(a, b) && a.name() == b.name() && language_of(a) == language_of(b) &&
           a.defaultLanguageFlag() == b.defaultLanguageFlag();
}

inline bool same_whole(const SimpleTag& a, const SimpleTag& b) {
    return same_field(a, b) && a.type() == b.type() &&
           (a.type() == SimpleTag::StringType ? a.toString() == b.toString()
                                              : a.toByteVector() == b.toByteVector());
}

/** \a whole with the value of \a field, and without the name that sorted the old one. */
inline ByteVector with_value(const ByteVector& whole, const SimpleTag& field) {
    const auto is_value = [](const Part& part) {
        return part.id == kTagString || part.id == kTagBinary;
    };
    const auto is_sort_name = [](const Part& part) {
        if (part.id != kSimpleTag) return false;
        const auto inside = parts_of(part.body);
        return std::any_of(inside.begin(), inside.end(), [](const Part& name) {
            return name.id == kTagName && TagLib::String(name.body).upper() == "SORT_WITH";
        });
    };
    const auto written = parts_of(parts_of(rendered_field(field)).front().body);
    const auto value = std::find_if(written.begin(), written.end(), is_value);
    ByteVector body;
    for (const Part& part : parts_of(parts_of(whole).front().body)) {
        if (part.id == kChecksum || is_sort_name(part)) continue;
        body.append(is_value(part) ? value->whole : part.whole);
    }
    return element_around(kSimpleTag, body);
}

/** Whether \a a and \a b have the same values in the same order in each property. */
inline bool same_values(const SimpleTagsList& a, const SimpleTagsList& b) {
    const auto by_key = [](const SimpleTagsList& fields) {
        std::map<TagLib::String, std::vector<const SimpleTag*>> sorted;
        for (const SimpleTag& field : fields) sorted[order_key(field)].push_back(&field);
        return sorted;
    };
    const auto inA = by_key(a);
    const auto inB = by_key(b);
    return std::equal(inA.begin(), inA.end(), inB.begin(), inB.end(),
                      [](const auto& one, const auto& other) {
                          return one.first == other.first &&
                                 std::equal(one.second.begin(), one.second.end(),
                                            other.second.begin(), other.second.end(),
                                            [](const SimpleTag* x, const SimpleTag* y) {
                                                return same_whole(*x, *y);
                                            });
                      });
}

/** A field in the bytes of a file, and what a save makes of it. */
struct FieldInFile {
    ByteVector before;
    /** What TagLib reads of it, or nothing where it reads no field. */
    std::optional<SimpleTag> read;
    /** Its bytes after the save; empty where it was removed. */
    ByteVector after;
    /** Which of the tags it stands in. */
    size_t tag = 0;
    /** Whether a field of the edit has its bytes already. */
    bool isUsed = false;
};

/** One Tag element: fields, and what they are for. */
struct TagInFile {
    /** All of it, or nothing for a new one. */
    ByteVector before;
    std::vector<Part> inside;
    std::vector<FieldInFile> fields;
    /** One of its fields, for its targets as TagLib reads them. */
    std::optional<SimpleTag> like;
    /** Whether TagLib reads the tag; damage in one place can hide all of it. */
    bool isRead = true;
    ByteVector added;

    /** What it is for: the IDs of the elements that state it, in order. */
    [[nodiscard]] std::vector<unsigned int> targets() const {
        std::vector<unsigned int> ids;
        for (const Part& each : inside) {
            if (each.id != kTargets) continue;
            for (const Part& target : parts_of(each.body)) ids.push_back(target.id);
        }
        std::sort(ids.begin(), ids.end());
        return ids;
    }

    /** Whether \a field may join: not where the tag is for more than TagLib can state. */
    [[nodiscard]] bool takes(const SimpleTag& field) const {
        if (!like || !same_targets(*like, field)) return false;
        const auto ids = targets();
        return std::adjacent_find(ids.begin(), ids.end()) == ids.end();
    }

    /** Whether it states the name of its level without the number, which TagLib does not read. */
    [[nodiscard]] bool has_name_alone() const {
        const auto ids = targets();
        return std::binary_search(ids.begin(), ids.end(), 0x63CAU /* name */) &&
               !std::binary_search(ids.begin(), ids.end(), 0x68CAU /* number */);
    }

    /** Whether it is for the file or its music, not for one track, chapter or the like. */
    [[nodiscard]] bool is_for_all() const {
        const auto ids = targets();
        return std::none_of(ids.begin(), ids.end(), [](unsigned int id) {
            return id == 0x63C5 /* track */ || id == 0x63C9 /* edition */ ||
                   id == 0x63C4 /* chapter */ || id == 0x63C6 /* attachment */;
        });
    }

    [[nodiscard]] ByteVector after() const {
        ByteVector body;
        bool isChanged = !added.isEmpty();
        bool holdsField = isChanged;
        auto field = fields.begin();
        for (const Part& each : inside) {
            if (each.id == kChecksum) continue;
            if (each.id != kSimpleTag) {
                body.append(each.whole);
                continue;
            }
            body.append(field->after);
            isChanged = isChanged || field->after != field->before;
            holdsField = holdsField || !field->after.isEmpty();
            ++field;
        }
        if (!isChanged) return before;
        return holdsField ? element_around(kTag, body + added) : ByteVector();
    }
};

inline TagInFile tag_in_file(const Part& part) {
    TagInFile tag;
    tag.before = part.whole;
    tag.inside = parts_of(part.body);
    ByteVector targets;
    for (const Part& each : tag.inside) {
        if (each.id == kTargets && targets.isEmpty()) targets = each.whole;
    }
    size_t count = 0;
    for (const Part& each : tag.inside) {
        if (each.id != kSimpleTag) continue;
        const auto read = read_tags(element_around(kTag, targets + each.whole));
        FieldInFile field;
        field.before = field.after = each.whole;
        if (read.size() == 1) field.read = read.front();
        count += read.size();
        tag.fields.push_back(field);
    }
    tag.isRead = read_tags(part.whole).size() == count;
    for (FieldInFile& field : tag.fields) {
        if (!tag.isRead) field.read.reset();
        else if (field.read && !tag.like) tag.like = field.read;
    }
    return tag;
}

}  // namespace matroska_detail

/** Once \a file is read with its tags: show the title in its header where these have none. */
inline void read_header_title(TagLib::File* file) {
    using namespace matroska_detail;
    auto* matroska = dynamic_cast<TagLib::Matroska::File*>(file);
    if (matroska == nullptr) return;
    const auto* tag = matroska->tag(false);
    const SimpleTagsList fields = tag != nullptr ? tag->simpleTagsList() : SimpleTagsList();
    const SimpleTagsList shown = with_header_title(fields, header_title(*matroska));
    if (shown.size() > fields.size()) matroska->tag(true)->addSimpleTag(shown.back());
}

}  // namespace taglib_wasm

#endif  // TAGLIB_MATROSKA_FIELDS_H
