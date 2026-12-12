#pragma once

/**
 * @fileoverview Targeted ID3v2 mutation for the write-intent delta model.
 *
 * apply_id3v2_delta() applies one logical KeyDelta entry (write or remove) to
 * an ID3v2 tag by editing only the frame instances whose concrete projection
 * is the target key. It is the ID3v2 half of the delta dispatcher: unlike
 * ID3v2::Tag::setProperties(), which replaces the whole frame set, it never
 * rewrites frames the caller did not target -- iTunNORM, iTunSMPB, unknown
 * frames, described COMM frames and TIPL/TMCL siblings keep their rendered
 * bytes.
 *
 * Invariants:
 *
 *  - Match frame instances by concrete projection, not by physical frame id:
 *      * TextIdentificationFrame: Frame::frameIDToKey(frameID()) equals the
 *        target key (the same mapping ID3v2::Tag::properties() consumes).
 *      * UserTextIdentificationFrame (TXXX): txxxToKey(description()) equals
 *        the target key, so a multi-value COMMENT TXXX and TXXX:ARTIST match
 *        while TXXX:iTunNORM and other descriptions never do.
 *      * CommentsFrame: its asProperties() key equals the target, i.e. the
 *        description case-folds to the plain key. For COMMENT that is the
 *        bare frame (empty description) and the COMMENTS whose description
 *        uppercases to "COMMENT" (bare, COMMENT, comment, Comment); frames
 *        with any other description project COMMENT:<DESCRIPTION> instead.
 *
 *  - Tag::frameList() returns a const reference. Matching pointers are
 *    collected into a std::vector first; removeFrame() is only called after
 *    the scan, never while iterating.
 *
 *  - A nonempty write removes every matching instance and then creates ONE
 *    frame carrying the full value list via
 *    FrameFactory::createFrameForProperty(const String&, const StringList&)
 *    (id3v2framefactory.h: `virtual Frame *createFrameForProperty(
 *    const String &key, const StringList &values) const;`).
 *
 *  - A frame that does not project to the target key is never removed.
 *
 *  - Empty-projection rule: when the incoming values are exactly [""] and
 *    every matching frame projects exactly [""], the frame set is unchanged;
 *    no frame is replaced and no new empty frame is created. A numeric TCON
 *    (e.g. "999") projects [""] because TextIdentificationFrame::asProperties()
 *    converts numeric genres through ID3v1::genre(); replacing it with a
 *    freshly created empty text frame would destroy the original raw value.
 *    [] (remove) and [""] are distinct: remove removes, while [""] with no
 *    matching frame creates one empty frame (the one-shot API contract).
 *
 *  - Grouped frames: TIPL and TMCL carry a field list of
 *    [member, comma-joined values, ...] pairs. They are edited per member:
 *    the target pair is replaced (or dropped on remove) and every other pair
 *    is copied verbatim, so untouched siblings survive and the frame is kept
 *    in place. If a candidate frame's pair list cannot be reconstructed (odd
 *    length) or its pinned projection is unsupported (unknown TIPL role,
 *    empty TMCL instrument) while it carries the target member, a partial
 *    edit cannot be represented without dropping siblings, so the function
 *    returns DeltaError::NoWritableOwner without mutating anything. A
 *    single-key frame that projects the same grouped key (a TXXX described
 *    with the member name) is a matching instance and is removed on either
 *    write or remove; a write with no grouped frame carrying the member
 *    creates one via createTIPLFrame()/createTMCLFrame().
 */

#include "taglib_write_delta.h"

#include <commentsframe.h>
#include <id3v2framefactory.h>
#include <id3v2tag.h>
#include <podcastframe.h>
#include <textidentificationframe.h>
#include <tpropertymap.h>
#include <tstring.h>
#include <tstringlist.h>
#include <uniquefileidentifierframe.h>
#include <unsynchronizedlyricsframe.h>
#include <urllinkframe.h>

#include <cstring>
#include <string>
#include <vector>

namespace taglib_wasm {
namespace id3v2_delta_detail {

using TagLib::ID3v2::CommentsFrame;
using TagLib::ID3v2::Frame;
using TagLib::ID3v2::FrameFactory;
using TagLib::ID3v2::Tag;
using TagLib::ID3v2::TextIdentificationFrame;
using TagLib::ID3v2::UserTextIdentificationFrame;

inline DeltaError error_for(DeltaError::Kind kind, const TagLib::String &key)
{
    DeltaError error;
    error.kind = kind;
    error.tag = TagKind::Id3v2;
    error.key = key;
    return error;
}

inline bool is_grouped_key(const TagLib::String &key)
{
    return TextIdentificationFrame::involvedPeopleMap().contains(key) ||
           key.startsWith(TagLib::ID3v2::Frame::instrumentPrefix);
}

/**
 * Whether the same save replays a raw write/removal for \a frameID.
 *
 * A pending raw replacement or removal is the operation's final word for that
 * ID, so a grouped-frame mutation is not validated against (nor blocked by) a
 * physical frame the raw replay definitively replaces. Enforcing this in BOTH
 * preflight and apply keeps the two-phase contract: preflight cannot pass on a
 * frame the apply would then reject mid-plan.
 */
inline bool frame_id_pending(const std::vector<std::string> &raw_frame_ids,
                             const TagLib::ByteVector &frameID)
{
    for(const std::string &id : raw_frame_ids) {
        if(frameID.size() == id.size() &&
           std::memcmp(frameID.data(), id.data(), id.size()) == 0)
            return true;
    }
    return false;
}

/**
 * The frame's concrete PropertyMap projection. Frame::asProperties() itself is
 * protected; every subclass that projects a scalar key exposes its override
 * publicly, so the dispatch is explicit. UnknownFrame, ChapterFrame and
 * TableOfContentsFrame only report unsupportedData(), which contains() never
 * sees, so they project no key -- the empty map is their exact equivalent.
 */
inline TagLib::PropertyMap frame_properties(const Frame *frame)
{
    if(const auto *text = dynamic_cast<const TextIdentificationFrame *>(frame))
        return text->asProperties();
    if(const auto *comment = dynamic_cast<const CommentsFrame *>(frame))
        return comment->asProperties();
    if(const auto *lyrics =
           dynamic_cast<const TagLib::ID3v2::UnsynchronizedLyricsFrame *>(frame))
        return lyrics->asProperties();
    if(const auto *url =
           dynamic_cast<const TagLib::ID3v2::UrlLinkFrame *>(frame))
        return url->asProperties();
    if(const auto *ufid = dynamic_cast<
           const TagLib::ID3v2::UniqueFileIdentifierFrame *>(frame))
        return ufid->asProperties();
    if(const auto *podcast =
           dynamic_cast<const TagLib::ID3v2::PodcastFrame *>(frame))
        return podcast->asProperties();
    return TagLib::PropertyMap();
}

inline bool projects_only_empty(const Frame &frame, const TagLib::String &key)
{
    const TagLib::StringList values = frame_properties(&frame).value(key);
    return values.size() == 1 && values.front().isEmpty();
}

/**
 * Instances whose concrete projection contains key. TIPL/TMCL project a
 * member map instead of a single-key map and are handled by the grouped path.
 */
inline std::vector<Frame *> matching_frames(const Tag &tag,
                                            const TagLib::String &key)
{
    std::vector<Frame *> matches;
    for(Frame *frame : tag.frameList()) {
        if(frame->frameID() == "TIPL" || frame->frameID() == "TMCL")
            continue;
        if(frame_properties(frame).contains(key))
            matches.push_back(frame);
    }
    return matches;
}

inline DeltaError apply_single_key_delta(Tag &tag, const TagLib::String &key,
                                         const TagLib::StringList &values,
                                         bool remove)
{
    const std::vector<Frame *> matches = matching_frames(tag, key);

    const bool empty_write =
        !remove && values.size() == 1 && values.front().isEmpty();
    if(empty_write && !matches.empty()) {
        bool unchanged = true;
        for(const Frame *frame : matches) {
            if(!projects_only_empty(*frame, key)) {
                unchanged = false;
                break;
            }
        }
        if(unchanged)
            return DeltaError{};
    }

    for(Frame *frame : matches)
        tag.removeFrame(frame, true);

    if(remove)
        return DeltaError{};

    tag.addFrame(FrameFactory::instance()->createFrameForProperty(key, values));
    return DeltaError{};
}

// --- grouped frames (TIPL / TMCL) -------------------------------------------

struct GroupedFrameEdit {
    TextIdentificationFrame *frame;
    TagLib::StringList fields;
};

/** A TIPL role is valid when the pinned projection's role table knows it. */
inline bool is_tipl_role(const TagLib::String &role)
{
    const TagLib::String upper = role.upper();
    for(const auto &[property, knownRole] :
        TextIdentificationFrame::involvedPeopleMap()) {
        (void)property;
        if(knownRole == upper)
            return true;
    }
    return false;
}

/**
 * Mirrors TextIdentificationFrame::makeTIPLProperties(): odd lists and any
 * role outside involvedPeopleMap() make the whole frame unsupported.
 */
inline bool is_representable_tipl(const TagLib::StringList &fields)
{
    if(fields.size() % 2 != 0)
        return false;
    for(unsigned int i = 0; i < fields.size(); i += 2) {
        if(!is_tipl_role(fields[i]))
            return false;
    }
    return true;
}

/** Mirrors TextIdentificationFrame::makeTMCLProperties(). */
inline bool is_representable_tmcl(const TagLib::StringList &fields)
{
    if(fields.size() % 2 != 0)
        return false;
    for(unsigned int i = 0; i < fields.size(); i += 2) {
        if(fields[i].isEmpty())
            return false;
    }
    return true;
}

/** Even-index pair names that match the target member. */
inline bool carries_member(const TagLib::StringList &fields,
                           const TagLib::String &member)
{
    const unsigned int evenLimit =
        fields.size() % 2 == 0 ? fields.size() : fields.size() - 1;
    for(unsigned int i = 0; i < evenLimit; i += 2) {
        if(fields[i].upper() == member)
            return true;
    }
    return false;
}

/**
 * The rebuilt pair list for ONE frame. \a emitted is shared across the whole
 * matching frame set: the replacement value is written into the FIRST frame
 * that carries the member, and every later frame merely drops its member while
 * keeping its siblings. Per-frame replacement duplicated the value into every
 * frame a merged read then surfaced (review #15).
 */
inline TagLib::StringList rebuild_member_list(const TagLib::StringList &fields,
                                              const TagLib::String &member,
                                              const TagLib::StringList &values,
                                              bool remove,
                                              bool &emitted)
{
    TagLib::StringList rebuilt;
    for(unsigned int i = 0; i < fields.size(); i += 2) {
        if(fields[i].upper() != member) {
            rebuilt.append(fields[i]);
            rebuilt.append(fields[i + 1]);
        }
        else if(!remove && !emitted) {
            rebuilt.append(fields[i]);
            rebuilt.append(values.toString(","));
            emitted = true;
        }
    }
    return rebuilt;
}

inline DeltaError apply_grouped_delta(
    Tag &tag, const TagLib::String &key, const TagLib::StringList &values,
    bool remove, const std::vector<std::string> &raw_frame_ids = {})
{
    const bool tipl =
        TextIdentificationFrame::involvedPeopleMap().contains(key);
    const TagLib::ByteVector frameID =
        tipl ? TagLib::ByteVector("TIPL") : TagLib::ByteVector("TMCL");
    const TagLib::String member =
        (tipl ? TextIdentificationFrame::involvedPeopleMap().value(key)
              : key.substr(TagLib::ID3v2::Frame::instrumentPrefix.size()))
            .upper();

    std::vector<GroupedFrameEdit> edits;
    // A pending raw write/removal for this frame ID replaces the physical
    // frames after the delta, so this mutation must not be validated against
    // them (write-intent second review: TIPL with an unsupported role).
    if(!frame_id_pending(raw_frame_ids, frameID)) {
        for(Frame *frame : tag.frameList()) {
            if(frame->frameID() != frameID)
                continue;
            auto *text = dynamic_cast<TextIdentificationFrame *>(frame);
            if(!text)
                continue;
            const TagLib::StringList fields = text->fieldList();
            if(!carries_member(fields, member))
                continue;
            const bool representable =
                tipl ? is_representable_tipl(fields)
                     : is_representable_tmcl(fields);
            if(!representable)
                return error_for(DeltaError::NoWritableOwner, key);
            edits.push_back(GroupedFrameEdit{text, fields});
        }
    }

    // Single-key frames projecting the same logical key (e.g. TXXX:PRODUCER)
    // are alternate representations of the member; a write replaces them with
    // the grouped frame, a remove drops them.
    const std::vector<Frame *> singleKey = matching_frames(tag, key);
    for(Frame *frame : singleKey)
        tag.removeFrame(frame, true);

    bool emitted = false;
    for(const GroupedFrameEdit &edit : edits) {
        const TagLib::StringList rebuilt =
            rebuild_member_list(edit.fields, member, values, remove, emitted);
        if(rebuilt.isEmpty())
            tag.removeFrame(edit.frame, true);
        else
            edit.frame->setText(rebuilt);
    }

    if(!remove && edits.empty()) {
        TagLib::PropertyMap memberMap;
        memberMap.insert(key, values);
        tag.addFrame(tipl
                         ? TextIdentificationFrame::createTIPLFrame(memberMap)
                         : TextIdentificationFrame::createTMCLFrame(memberMap));
    }
    return DeltaError{};
}

} // namespace id3v2_delta_detail

/**
 * Apply one logical delta entry to an ID3v2 tag. Returns DeltaError::None on
 * success; on NoWritableOwner nothing has been mutated.
 */
inline DeltaError apply_id3v2_delta(
    TagLib::ID3v2::Tag &tag, const KeyDelta &delta,
    const std::vector<std::string> &raw_frame_ids = {})
{
    using namespace id3v2_delta_detail;
    const TagLib::String key = delta.key.upper();
    if(key.isEmpty())
        return error_for(DeltaError::NoWritableOwner, delta.key);
    const bool remove = delta.remove || delta.values.isEmpty();
    if(is_grouped_key(key))
        return apply_grouped_delta(tag, key, delta.values, remove,
                                   raw_frame_ids);
    return apply_single_key_delta(tag, key, delta.values, remove);
}

} // namespace taglib_wasm
