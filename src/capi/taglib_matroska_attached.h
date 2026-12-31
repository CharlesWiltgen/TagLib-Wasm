/**
 * @fileoverview A save of a Matroska file changes the attached files that were edited, such as
 * pictures, and no others.
 *
 * THE TAGLIB BEHAVIOR. Matroska::File::save() writes all attachments anew, from what it has read
 * of them. It does not read one without a name or data, as damage can have it, so an edit of the
 * title deleted that one.
 *
 * WHAT THIS DOES. Without an edit the attachments go back as they are. Else each attached file
 * that TagLib still has keeps its bytes, a new one is TagLib's own rendering, and those that it
 * does not read come last. Once an edit leaves no content of the pictures that were shown, one that
 * TagLib does not read goes too, if it states that it is a picture.
 *
 * Not kept: half an element at the end, which TagLib could take for a part of what follows. The
 * attachments are written anew then, and where they state no size, also without an edit.
 *
 * DELETE this when tests/matroska-attachments.test.ts passes without it.
 */
#ifndef TAGLIB_MATROSKA_ATTACHED_H
#define TAGLIB_MATROSKA_ATTACHED_H

#include "taglib_ebml.h"
#include "taglib_matroska_fields.h"
#include "taglib_matroska_several.h"

#include <matroskaattachedfile.h>
#include <matroskaattachments.h>
#include <matroskafile.h>

#include <algorithm>
#include <optional>
#include <vector>

namespace taglib_wasm {

namespace matroska_detail {

/** The bytes that TagLib writes for \a file, without the attachments around it. */
inline ByteVector rendered_attached(const AttachedFile& file) {
    Attachments scratch;
    scratch.addAttachedFile(file);
    auto* element = as_element(&scratch);
    element->render();
    return parts_of(parts_of(element->data()).front().body).front().whole;
}

/** Whether \a part, an attached file that TagLib does not read, states that it is a picture. */
inline bool states_picture(const ByteVector& part) {
    constexpr unsigned int kMediaType = 0x4660;
    const auto inside = parts_of(parts_of(part).front().body);
    return std::any_of(inside.begin(), inside.end(), [](const Part& each) {
        return each.id == kMediaType && each.body.startsWith("image/");
    });
}

/** The attachments of a file as a save has to leave them. */
struct AttachmentsPlan {
    /** The element and the empty space behind it; nothing where the file has none. */
    ByteVector before;
    /** The element after the save; empty without any, or where all are new. */
    ByteVector after;
    /** The files after an edit; those that were there share their content with \a before. */
    Attachments::AttachedFileList files;
    /** Whether TagLib does not get to write the files: a stand-in has their place. */
    bool isHeld = false;
    /** Older parts, which the save takes into the newest. */
    std::vector<EbmlElement> older;
};

inline AttachmentsPlan plan_attachments(TagLib::File* file, const MatroskaLayout& layout,
                                        Attachments* attachments) {
    AttachmentsPlan plan;
    if (attachments == nullptr || as_element(attachments)->size() == 0) return plan;
    const auto* element = as_element(attachments);
    const auto& now = attachments->attachedFileList();
    plan.before = read_at(file, element->offset(), static_cast<unsigned int>(element->size()));
    const Part newest = parts_of(plan.before).front();
    std::vector<AttachedInFile> had = attached_in(
        newest.body, plan.before.mid(newest.whole.size(), kNextHead) +
                         read_at(file, element->offset() + element->size(), kNextHead));
    Attachments::AttachedFileList were;
    for (const AttachedInFile& each : had) {
        if (each.read) were.append(*each.read);
    }
    const auto older = older_attachments(file, layout, attachments);
    for (const AttachedInFile& each : only_in_older(file, older, were)) {
        were.append(*each.read);
        had.push_back(each);
    }
    const bool isEdited =
        !std::equal(were.begin(), were.end(), now.begin(), now.end(), same_file);
    if (!isEdited && is_stated(file, *element) && with_whole_end(newest.body) == newest.body) {
        plan.after = plan.before;
        return plan;
    }
    plan.older = older;
    ByteVector body;
    for (const AttachedFile& each : now) {
        const auto from = std::find_if(had.begin(), had.end(), [&](const AttachedInFile& old) {
            return !old.isUsed && old.read && same_file(*old.read, each);
        });
        if (from != had.end()) from->isUsed = true;
        body.append(from != had.end() ? with_whole_end(from->whole) : rendered_attached(each));
        plan.files.append(from != had.end() ? *from->read : each);
    }
    const auto is_shown_picture = [](const AttachedInFile& each) {
        return each.read && is_picture(*each.read);
    };
    const bool removesAll =
        std::any_of(had.begin(), had.end(), is_shown_picture) &&
        std::none_of(had.begin(), had.end(), [&](const AttachedInFile& each) {
            return is_shown_picture(each) &&
                   std::any_of(now.begin(), now.end(), [&](const AttachedFile& other) {
                       return other.data() == each.read->data();
                   });
        });
    for (const AttachedInFile& each : had) {
        if (!each.read && !(removesAll && states_picture(each.whole))) body.append(each.whole);
    }
    if (!body.isEmpty()) plan.after = element_around(kAttachments, body);
    return plan;
}

/** A file that TagLib renders, in an Attachments element, to the size of \a attachments. */
inline AttachedFile attached_stand_in(ByteVector& attachments) {
    const auto file_of = [](unsigned int length) {
        return AttachedFile(ByteVector(length, '\0'), "X", "", 1);
    };
    const ByteVector file = rendered_attached(file_of(0));
    const ByteVector empty = element_around(kAttachments, file);
    return file_of(length_within(attachments, empty.size(),
                                 {0, parts_of(file).front().body.size(), file.size()}));
}

}  // namespace matroska_detail

}  // namespace taglib_wasm

#endif  // TAGLIB_MATROSKA_ATTACHED_H
