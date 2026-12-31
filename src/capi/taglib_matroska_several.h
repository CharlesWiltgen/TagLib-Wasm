/**
 * @fileoverview Matroska files with several parts for tags, or for attachments such as pictures.
 *
 * THE TAGLIB BEHAVIOR. TagLib reads the last part of each kind alone. What only an older one has
 * is not shown, and comes back once the last is removed: a title that was replaced, or a picture
 * that was deleted. Such files are real: until 3.0.3, TagLib-Wasm did not find the tags that it
 * had added to a recording by Chrome, and each save added new ones (taglib_matroska_sizes.h).
 *
 * WHAT THIS DOES. The parts are read as one, like several ID3v2 tags (taglib_later_id3v2.h). Each
 * field comes from the newest part that has it, and so do the pictures, which are one field here.
 * Once an edit changes the tags, or the attachments, the newest part takes in the others of its
 * kind, and empty space takes their place. So nothing moves, and no old value stays behind.
 *
 * Not for a file with an index: TagLib reads the part that the index leads to. A damaged older part
 * is neither read nor written over. Of damage in the newest tags, a save can leave out what TagLib
 * does not read, as it does where there is one part (tags_after()).
 *
 * DELETE this when tests/matroska-several-tags.test.ts passes without it.
 */
#ifndef TAGLIB_MATROSKA_SEVERAL_H
#define TAGLIB_MATROSKA_SEVERAL_H

#include "taglib_ebml.h"
#include "taglib_matroska_fields.h"

#include <matroskaattachedfile.h>
#include <matroskaattachments.h>
#include <matroskafile.h>
#include <matroskatag.h>
#include <tbytevectorstream.h>

#include <algorithm>
#include <deque>
#include <map>
#include <optional>
#include <set>
#include <string>
#include <vector>

namespace taglib_wasm {

namespace matroska_detail {

using TagLib::Matroska::AttachedFile;
using TagLib::Matroska::Attachments;

/**
 * The parts of the same kind as \a newest, which TagLib has read, in front of it: the newest
 * comes first. Nothing in a file with an index.
 */
inline std::vector<EbmlElement> older_parts(const MatroskaLayout& layout,
                                            const TagLib::Matroska::Element* newest) {
    std::vector<EbmlElement> older;
    bool isFound = false;
    for (auto part = layout.parts.rbegin(); part != layout.parts.rend(); ++part) {
        if (part->id == kSeekHead) return {};
        if (part->id != newest->id()) continue;
        // One that states no size would take in what stands behind it.
        if (isFound && *part->end <= newest->offset()) older.push_back(*part);
        if (!isFound && part->start != newest->offset()) return {};
        isFound = true;
    }
    return older;
}

/** Whether \a element of \a file states its size. */
inline bool is_stated(TagLib::File* file, const TagLib::Matroska::Element& element) {
    EbmlHeads heads(file);
    const auto found = ebml_element(heads, element.offset());
    return found && found->end;
}

inline ByteVector bytes_of(TagLib::File* file, const EbmlElement& part) {
    return read_at(file, part.start, static_cast<unsigned int>(*part.end - part.start));
}

/** Put empty space in the place of \a part. */
inline void clear_part(TagLib::File* file, const EbmlElement& part) {
    constexpr offset_t kShortHead = 2;
    constexpr offset_t kWideHead = 9;
    const offset_t size = *part.end - part.start;
    ByteVector bytes(static_cast<unsigned int>(size), '\0');
    bytes[0] = static_cast<char>(kVoid);
    if (size < kWideHead) {
        bytes[1] = static_cast<char>(0x80 | (size - kShortHead));
    } else {
        const ByteVector stated = ByteVector::fromLongLong(size - kWideHead);
        std::copy(stated.begin(), stated.end(), bytes.begin() + 1);
        bytes[1] = 1;
    }
    file->seek(part.start);
    file->writeBlock(bytes);
}

/** Whether \a body, the content of an element, is undamaged, on all levels that TagLib reads. */
inline bool is_whole(const ByteVector& body, int depth = 0) {
    constexpr int kMaxDepth = 64;
    if (depth >= kMaxDepth) return false;
    unsigned int at = 0;
    for (const Part& part : parts_of(body)) {
        const bool holdsOthers = part.id == kTag || part.id == kTargets || part.id == kSimpleTag ||
                                 part.id == kAttachedFile;
        if (part.id == 0 || (holdsOthers && !is_whole(part.body, depth + 1))) return false;
        // One that states no size takes in what follows it; parts_of() gives it one.
        if (!body.containsAt(part.whole, at)) return false;
        at += part.whole.size();
    }
    return true;
}

/** The content of \a element of \a file. */
inline ByteVector body_of(TagLib::File* file, const TagLib::Matroska::Element& element) {
    const auto size = static_cast<unsigned int>(element.size());
    return parts_of(read_at(file, element.offset(), size)).front().body;
}

/** The fields of the tags in one part, by what makes two of them the same. */
struct FieldsOfPart {
    std::deque<TagInFile> tags;
    std::set<TagLib::String> keys;
    /** The number of the track or disc, by its property. */
    std::map<TagLib::String, int> numbers;
    /** What stands beside the tags. */
    ByteVector others;
    bool isWhole = true;

    void add(const TagLib::String& key, const SimpleTag& field) {
        keys.insert(key);
        if (key == "TRACKNUMBER" || key == "DISCNUMBER") {
            numbers.emplace(key, field.toString().toInt());
        }
    }
};

/** What \a field of \a tag counts as: its property, or else its name and all that it is for. */
inline TagLib::String part_key(const TagInFile& tag, const SimpleTag& field) {
    if (is_shown(field)) return shown_key(field);
    TagLib::String key = "=" + field.name();
    for (const Part& each : tag.inside) {
        if (each.id != kTargets) continue;
        for (const Part& target : parts_of(each.body)) {
            // A number can have zeros in front.
            unsigned int from = 0;
            while (from < target.body.size() && target.body[from] == '\0') ++from;
            key += "/" + TagLib::String(std::to_string(target.id)) + "=" +
                   TagLib::String(target.body.mid(from).toHex());
        }
    }
    return key;
}

/** A total is shown with its own number only. */
inline TagLib::String number_of_total(const TagLib::String& key) {
    if (key == "TRACKTOTAL") return "TRACKNUMBER";
    return key == "DISCTOTAL" ? "DISCNUMBER" : "";
}

/** What \a body, the content of a Tags element, has. */
inline FieldsOfPart fields_of_part(const ByteVector& body) {
    FieldsOfPart fields;
    fields.isWhole = is_whole(body);
    for (const Part& part : parts_of(body)) {
        if (part.id != kTag) {
            if (part.id != kChecksum && part.id != kVoid) fields.others.append(part.whole);
            continue;
        }
        const TagInFile tag = tag_in_file(part);
        // TagLib can read a damaged tag alone, and not where it stands.
        const bool isTagWhole = is_whole(part.body);
        fields.isWhole = fields.isWhole && tag.isRead;
        for (const FieldInFile& field : tag.fields) {
            if (field.read && isTagWhole) fields.add(part_key(tag, *field.read), *field.read);
        }
        fields.tags.push_back(tag);
    }
    return fields;
}

/** Tags from several parts as those of one. */
struct MergedTags {
    /** The content of a Tags element. */
    ByteVector body;
    /** The parts it is from, without the newest. */
    std::vector<EbmlElement> older;
    /** Whether the newest is damaged at its end, so that a save has to write the tags anyway. */
    bool isRepaired = false;
};

/**
 * Add the tags of the \a older parts of \a file to \a newest, the content of the newest part.
 * Nothing where TagLib would not read all of them from the one part.
 */
inline MergedTags merged_into(const ByteVector& newest, TagLib::File* file,
                              const std::vector<EbmlElement>& older) {
    MergedTags merged;
    for (const Part& part : parts_of(newest)) {
        if (part.id != kChecksum) merged.body.append(part.whole);
    }
    FieldsOfPart held = fields_of_part(merged.body);
    const SimpleTagsList shown = read_tags(newest);
    for (const SimpleTag& field : shown) {
        if (is_shown(field)) held.add(shown_key(field), field);
    }
    unsigned int count = shown.size();
    for (const EbmlElement& part : older) {
        FieldsOfPart fields = fields_of_part(parts_of(bytes_of(file, part)).front().body);
        if (!fields.isWhole) continue;
        const auto is_held = [&](const TagLib::String& key) {
            const TagLib::String number = number_of_total(key);
            const auto near = held.numbers.find(number);
            const auto own = fields.numbers.find(number);
            const bool isOfAnother = near != held.numbers.end() && own != fields.numbers.end() &&
                                     own->second != 0 && own->second != near->second;
            return held.keys.count(key) != 0 || isOfAnother;
        };
        std::set<TagLib::String> added;
        for (TagInFile& tag : fields.tags) {
            for (FieldInFile& field : tag.fields) {
                if (!field.read) continue;
                const TagLib::String key = part_key(tag, *field.read);
                if (is_held(key)) {
                    field.after.clear();
                } else {
                    added.insert(key);
                    ++count;
                }
            }
            merged.body.append(tag.after());
        }
        merged.body.append(fields.others);
        held.keys.insert(added.begin(), added.end());
        held.numbers.insert(fields.numbers.begin(), fields.numbers.end());
        merged.older.push_back(part);
    }
    if (merged.older.empty() || read_tags(merged.body).size() != count) return {};
    return merged;
}

/** The tags of \a file as one part, where it has some in front of \a newest. */
inline MergedTags merged_tags(TagLib::File* file, const MatroskaLayout& layout,
                              TagLib::Matroska::Tag* newest) {
    const auto* element = as_element(newest);
    const auto older = older_parts(layout, element);
    if (older.empty()) return {};
    const ByteVector body = body_of(file, *element);
    // Damage at the end can hide what is put behind it.
    const ByteVector ended = with_whole_end(body);
    MergedTags merged = merged_into(body, file, older);
    if (merged.older.empty()) merged = merged_into(ended, file, older);
    // A size that is not stated ends with the file.
    merged.isRepaired = ended != body || !is_stated(file, *element);
    return merged;
}

/**
 * What TagLib reads of \a file, an AttachedFile element, or nothing where it reads none. That can
 * depend on the bytes \a behind it. TagLib gets a number for each content, which can be large.
 */
inline std::optional<AttachedFile> read_attached(const Part& file, const ByteVector& behind) {
    constexpr unsigned int kFileData = 0x465C;
    std::vector<ByteVector> contents;
    ByteVector body;
    for (const Part& part : parts_of(file.body)) {
        if (part.id != kFileData) {
            body.append(part.whole);
            continue;
        }
        body.append(element_around(kFileData, ByteVector::fromUInt(contents.size())));
        contents.push_back(part.body);
    }
    const ByteVector part = element_around(kAttachments, element_around(kAttachedFile, body));
    TagLib::ByteVectorStream stream(file_around(part, behind));
    const TagLib::Matroska::File read(&stream, false);
    const auto* attachments = read.attachments(false);
    if (attachments == nullptr || attachments->attachedFileList().isEmpty()) return {};
    const AttachedFile& found = attachments->attachedFileList().front();
    const unsigned int number = found.data().toUInt();
    if (number >= contents.size()) return {};
    return AttachedFile(contents[number], found.fileName(), found.mediaType(), found.uid(),
                        found.description());
}

/** How many bytes the ID and the size of an element take at most. */
constexpr unsigned int kNextHead = 12;

/** An attached file, or what else stands among them, in the bytes of a file. */
struct AttachedInFile {
    ByteVector whole;
    /** What TagLib reads of it, or nothing where it reads no file. */
    std::optional<AttachedFile> read;
    bool isUsed = false;
};

/**
 * What \a body, the content of an Attachments element, has. Whether TagLib reads a file with half
 * an element at its end depends on the next bytes, which are those \a behind the last one.
 */
inline std::vector<AttachedInFile> attached_in(const ByteVector& body, const ByteVector& behind) {
    std::vector<AttachedInFile> files;
    unsigned int at = 0;
    for (const Part& part : parts_of(body)) {
        at += part.whole.size();
        if (part.id == 0 || part.id == kChecksum || part.id == kVoid) continue;
        files.push_back({part.whole, std::nullopt});
        if (part.id != kAttachedFile) continue;
        files.back().read = read_attached(part, body.mid(at, kNextHead) + behind);
    }
    return files;
}

/** The files in \a part, an Attachments element; nothing where TagLib does not read all of it. */
inline std::vector<AttachedInFile> whole_attached_in(const ByteVector& part) {
    const ByteVector body = parts_of(part).front().body;
    if (!is_whole(body)) return {};
    auto files = attached_in(body, {});
    const bool isRead = std::all_of(files.begin(), files.end(),
                                    [](const AttachedInFile& each) { return each.read; });
    return isRead ? files : std::vector<AttachedInFile>();
}

/** The parts for attachments in front of \a newest, which can be null, that can be read. */
inline std::vector<EbmlElement> older_attachments(TagLib::File* file, const MatroskaLayout& layout,
                                                  Attachments* newest) {
    if (newest == nullptr) return {};
    auto older = older_parts(layout, as_element(newest));
    older.erase(std::remove_if(older.begin(), older.end(),
                               [&](const EbmlElement& part) {
                                   return whole_attached_in(bytes_of(file, part)).empty();
                               }),
                older.end());
    return older;
}

inline bool is_picture(const AttachedFile& file) {
    return file.mediaType().startsWith("image/");
}

/** Two files can have one UID, against the format. */
inline bool same_file(const AttachedFile& a, const AttachedFile& b) {
    return a.uid() == b.uid() && a.fileName() == b.fileName() && a.mediaType() == b.mediaType() &&
           a.description() == b.description() && a.data() == b.data();
}

/** Whether \a file, of an older part, is hidden by \a held: the pictures count as one field. */
inline bool is_held(const Attachments::AttachedFileList& held, const AttachedFile& file) {
    return std::any_of(held.begin(), held.end(), [&](const AttachedFile& other) {
        return is_picture(file) ? is_picture(other) : same_file(other, file);
    });
}

/** What only the \a older parts of \a file hold, and not \a held, the files of the newest. */
inline std::vector<AttachedInFile> only_in_older(TagLib::File* file,
                                                 const std::vector<EbmlElement>& older,
                                                 Attachments::AttachedFileList held) {
    std::vector<AttachedInFile> files;
    for (const EbmlElement& part : older) {
        // Those of one part do not hide each other.
        const Attachments::AttachedFileList before = held;
        for (const AttachedInFile& each : whole_attached_in(bytes_of(file, part))) {
            if (is_held(before, *each.read)) continue;
            held.append(*each.read);
            files.push_back(each);
        }
    }
    return files;
}

/** Add to \a newest what only the parts in front of it hold. */
inline void read_older_attachments(TagLib::File* file, const MatroskaLayout& layout,
                                   Attachments* newest) {
    const auto older = older_attachments(file, layout, newest);
    if (older.empty()) return;
    for (const auto& each : only_in_older(file, older, newest->attachedFileList())) {
        newest->addAttachedFile(*each.read);
    }
}

}  // namespace matroska_detail

/** Once \a file is read, which has this \a layout: read its other tags and attachments. */
inline void read_older_matroska_parts(TagLib::File* file,
                                      const ebml_detail::MatroskaLayout& layout) {
    using namespace matroska_detail;
    auto* matroska = dynamic_cast<TagLib::Matroska::File*>(file);
    const auto has_several = [&layout](unsigned int id) {
        return std::count_if(layout.parts.begin(), layout.parts.end(),
                             [id](const EbmlElement& part) { return part.id == id; }) > 1;
    };
    if (matroska == nullptr) return;
    if (auto* tag = matroska->tag(false); tag != nullptr && has_several(kTags)) {
        if (const MergedTags merged = merged_tags(file, layout, tag); !merged.older.empty()) {
            const SimpleTagsList fields = read_tags(merged.body);
            tag->clearSimpleTags();
            tag->addSimpleTags(fields);
        }
    }
    // This loads all pictures, so not where there is one part.
    if (has_several(kAttachments)) {
        read_older_attachments(file, layout, matroska->attachments(false));
    }
}

}  // namespace taglib_wasm

#endif  // TAGLIB_MATROSKA_SEVERAL_H
