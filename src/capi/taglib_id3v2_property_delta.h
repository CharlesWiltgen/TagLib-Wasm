/**
 * @fileoverview A property edit applied to one ID3v2 tag, frame by frame.
 *
 * THE TAGLIB BEHAVIOR. ID3v2::Tag::setProperties() compares every frame with
 * the map it is given and deletes each frame whose own projection is not an
 * exact subset of it (id3v2tag.cpp:427-470), then recreates the keys from the
 * map. A tag's own properties() merges frames, so a read-modify-write of an
 * unrelated key is not lossless: COMM[eng] + COMM[deu] project to one
 * two-value COMMENT and come back as a single COMM[XXX] plus a TXXX:COMMENT,
 * USLT[eng] + USLT[deu] become TXXX:LYRICS, TXXX:Mood + TXXX:MOOD become a TMOO,
 * and a TIPL frame holding an unknown role is replaced.
 *
 * TagLib-Wasm instead touches only the frames whose own projection carries an
 * edited key, and creates replacements through TagLib's FrameFactory, the
 * factory setProperties() itself uses. Frames for other keys keep their bytes.
 * TIPL/TMCL credits are edited pair by pair (Frame::splitProperties' rule,
 * using TextIdentificationFrame::involvedPeopleMap()).
 *
 * DELETE THIS when tests/live-edit-model.test.ts "a property write leaves
 * multilingual COMM frames intact" passes with a plain
 * ID3v2::Tag::setProperties() read-modify-write.
 */
#ifndef TAGLIB_ID3V2_PROPERTY_DELTA_H
#define TAGLIB_ID3V2_PROPERTY_DELTA_H

#include "taglib_id3v2_factory.h"
#include "taglib_property_spellings.h"

#include <id3v2framefactory.h>
#include <id3v2tag.h>
#include <mpeg/id3v2/frames/commentsframe.h>
#include <mpeg/id3v2/frames/privateframe.h>
#include <mpeg/id3v2/frames/textidentificationframe.h>
#include <mpeg/id3v2/frames/unsynchronizedlyricsframe.h>
#include <mpeg/id3v2/frames/unknownframe.h>
#include <mpeg/id3v2/id3v2header.h>
#include <mpeg/id3v2/id3v2synchdata.h>
#include <tpropertymap.h>
#include <tstring.h>

#include <map>
#include <memory>
#include <set>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace taglib_wasm {

/**
 * A scratch tag holding one frame, to ask TagLib about that frame alone. The
 * frame is lent, never owned: removeFrame(frame, false) returns it before the
 * scratch tag is destroyed.
 */
struct LentId3v2Frame {
    TagLib::ID3v2::Tag scratch;
    TagLib::ID3v2::Frame* frame;

    explicit LentId3v2Frame(TagLib::ID3v2::Frame* f) : frame(f) {
        scratch.addFrame(f);
    }
    ~LentId3v2Frame() { scratch.removeFrame(frame, false); }
    LentId3v2Frame(const LentId3v2Frame&) = delete;
    LentId3v2Frame& operator=(const LentId3v2Frame&) = delete;
};

/**
 * A frame's own property projection, asked of TagLib. Frame::asProperties()
 * is protected, but ID3v2::Tag::properties() is that call merged over the
 * tag's frames (id3v2tag.cpp:377-385).
 */
inline TagLib::PropertyMap id3v2_frame_properties(TagLib::ID3v2::Frame* frame) {
    if (frame == nullptr) return {};
    const LentId3v2Frame lent(frame);
    return lent.scratch.properties();
}

/** The picture one frame holds, as TagLib's "PICTURE" property describes it. */
inline TagLib::List<TagLib::VariantMap> id3v2_frame_pictures(
    TagLib::ID3v2::Frame* frame) {
    if (frame == nullptr) return {};
    const LentId3v2Frame lent(frame);
    return lent.scratch.complexProperties("PICTURE");
}

/**
 * The frame ID a property write creates, asked of TagLib's own factory so the
 * destination cannot drift (DATE -> TDRC, YEAR -> TXXX).
 */
inline std::string id3v2_property_frame_id(const TagLib::String& key,
                                           const TagLib::StringList& values) {
    using namespace TagLib::ID3v2;
    // A clear resolves the same frame; the factory's value-count branches
    // only need one probe value.
    TagLib::StringList probe = values;
    if (probe.isEmpty()) probe.append(TagLib::String("x"));
    Frame* frame = FrameFactory::instance()->createFrameForProperty(key, probe);
    if (frame == nullptr) return "";
    const TagLib::ByteVector id = frame->frameID();
    std::string result(id.data(), id.size());
    delete frame;
    return result;
}

/**
 * Whether an unreadable COMM frame proves its description is \a target. Only
 * a plaintext UnknownFrame carries a parseable description; an encrypted,
 * compressed or grouped COMM cannot say which property it belongs to, so it never
 * matches and a targeted write never deletes it.
 */
inline bool unreadable_comm_matches_description(
    const TagLib::ID3v2::Frame* frame, const TagLib::String& target) {
    if (frame == nullptr) return false;
    if (const auto* header = frame->header();
        header != nullptr &&
        (header->encryption() || header->compression() ||
         header->groupingIdentity())) {
        return false;
    }
    const auto* unknown =
        dynamic_cast<const TagLib::ID3v2::UnknownFrame*>(frame);
    if (unknown == nullptr) return false;
    const TagLib::ByteVector data = unknown->data();
    if (data.size() < 5) return false;
    const auto encoding = static_cast<unsigned char>(data[0]);
    // Only the single-byte-delimited encodings can be identified reliably.
    if (encoding != 0 && encoding != 3) return false;
    const int terminator = data.find(static_cast<char>(0), 4);
    if (terminator < 0) return false;
    const TagLib::ByteVector raw = data.mid(4, terminator - 4);
    const TagLib::String description(
        std::string(raw.data(), raw.size()),
        encoding == 0 ? TagLib::String::Latin1 : TagLib::String::UTF8);
    return description == target;
}

/**
 * The frames under \a frameId that TagLib could not model (an encrypted or
 * compressed UnknownFrame under TIT2, TCOM, COMM, ...), which an explicit write
 * or clear supersedes instead of leaving them beside the new frame. TXXX
 * is skipped: its description cannot be resolved per write. A COMM counts
 * only when its description is provably \a commDescription.
 */
inline std::vector<TagLib::ID3v2::Frame*> unreadable_id3v2_frames(
    const TagLib::ID3v2::Tag* tag, std::string_view frameId,
    const TagLib::String* commDescription = nullptr) {
    std::vector<TagLib::ID3v2::Frame*> dead;
    if (frameId.empty() || frameId == "TXXX") return dead;
    const bool textField = frameId[0] == 'T';
    const bool comment = frameId == "COMM";
    if (!textField && !comment) return dead;
    if (comment && commDescription == nullptr) return dead;
    const TagLib::ByteVector id(frameId.data(),
                                static_cast<unsigned int>(frameId.size()));
    for (TagLib::ID3v2::Frame* frame : tag->frameList(id)) {
        if (textField &&
            dynamic_cast<TagLib::ID3v2::TextIdentificationFrame*>(frame) !=
                nullptr) {
            continue;
        }
        if (comment &&
            (dynamic_cast<TagLib::ID3v2::CommentsFrame*>(frame) != nullptr ||
             !unreadable_comm_matches_description(frame, *commDescription))) {
            continue;
        }
        dead.push_back(frame);
    }
    return dead;
}

/** The owner, with the frame's ID behind it, of a PRIV that keeps another frame. */
inline constexpr const char* kKeptFrameOwner = "taglib-wasm:";

/**
 * The ID of \a frame when it is one of unknown content (taglib_id3v2_factory.h), or
 * of the one a PRIV keeps (taglib_id3v23_text.h). Else, and for an encrypted,
 * compressed or grouped frame, "".
 */
inline TagLib::ByteVector unread_id3v2_id(const TagLib::ID3v2::Frame* frame) {
    using namespace TagLib::ID3v2;
    if (const auto* kept = dynamic_cast<const PrivateFrame*>(frame)) {
        const TagLib::String owner(kKeptFrameOwner);
        if (!kept->owner().startsWith(owner)) return {};
        return kept->owner().substr(owner.size()).data(TagLib::String::Latin1);
    }
    const auto* header = frame->header();
    const bool unknown = dynamic_cast<const UnknownFrame*>(frame) != nullptr &&
                         !header->encryption() && !header->compression() &&
                         !header->groupingIdentity();
    return unknown ? frame->frameID() : TagLib::ByteVector();
}

/**
 * The property that \a frame is, when it is a text frame, comment, lyrics or named field
 * that shows no value (unread_id3v2_id), else "". TagLib is asked what a frame with its ID,
 * its description and a text would show.
 */
inline TagLib::String unread_id3v2_field(const TagLib::ID3v2::Frame* frame) {
    using namespace TagLib::ID3v2;
    const TagLib::ByteVector id = unread_id3v2_id(frame);
    if (id.size() != 4) return {};
    TagLib::ByteVector body("\0x", 2);
    if (const auto* unknown = dynamic_cast<const UnknownFrame*>(frame)) {
        const TagLib::ByteVector content = unknown->data();
        if (const auto parts = described_content(id, content); parts && id != "APIC") {
            constexpr auto kUtf8 = TagLib::String::UTF8;
            body = TagLib::ByteVector(1, static_cast<char>(kUtf8));
            if (id == "COMM" || id == "USLT") body.append(content.mid(1, 3));
            body.append(likely_text(parts->description, parts->encoding).data(kUtf8));
            body.append(TagLib::ByteVector("\0x", 2));
        }
    }
    const Header tagHeader;
    const std::unique_ptr<Frame> read(FrameFactory::instance()->createFrame(
        id + SynchData::fromUInt(body.size()) + TagLib::ByteVector(2, '\0') + body,
        &tagHeader));
    if (dynamic_cast<TextIdentificationFrame*>(read.get()) == nullptr &&
        dynamic_cast<CommentsFrame*>(read.get()) == nullptr &&
        dynamic_cast<UserUrlLinkFrame*>(read.get()) == nullptr &&
        dynamic_cast<UnsynchronizedLyricsFrame*>(read.get()) == nullptr) {
        return {};
    }
    const TagLib::PropertyMap shown = id3v2_frame_properties(read.get());
    return shown.isEmpty() ? TagLib::String() : shown.begin()->first;
}

namespace id3v2_delta_detail {

/** One TIPL or TMCL frame and its pending field list. */
struct GroupFrame {
    TagLib::ID3v2::TextIdentificationFrame* frame;
    TagLib::StringList fields;
    bool changed = false;
    bool projectable = false;
};

/**
 * Whether TagLib's property read can see this TIPL/TMCL frame's pairs: its
 * projection reports no unsupported data. TagLib marks a whole frame
 * unsupported for an odd field count, an unknown TIPL role or an empty TMCL
 * instrument (textidentificationframe.cpp makeTIPLProperties/makeTMCLProperties).
 */
inline bool group_is_projectable(TagLib::ID3v2::Frame* frame) {
    return id3v2_frame_properties(frame).unsupportedData().isEmpty();
}

/** Replace or remove \a role's pair in \a entry; false when it holds none. */
inline bool edit_group_pair(GroupFrame& entry, const TagLib::String& role,
                            const TagLib::String& folded, bool clearing,
                            bool& matched) {
    const TagLib::StringList& fields = entry.fields;
    TagLib::StringList next;
    bool touched = false;
    for (unsigned int i = 0; i + 1 < fields.size(); i += 2) {
        if (fields[i].upper() != role.upper()) {
            next.append(fields[i]);
            next.append(fields[i + 1]);
            continue;
        }
        touched = true;
        if (clearing || matched) continue;
        // Keep the stored role spelling; replace the first matching value.
        next.append(fields[i]);
        next.append(folded);
        matched = true;
    }
    if (touched) {
        entry.fields = next;
        entry.changed = true;
    }
    return touched;
}

/** The pair role a TIPL/TMCL property key names. */
inline TagLib::String group_role(const TagLib::String& key, bool isTipl) {
    using TagLib::ID3v2::Frame;
    using TagLib::ID3v2::TextIdentificationFrame;
    return isTipl ? TextIdentificationFrame::involvedPeopleMap().value(key)
                  : key.substr(Frame::instrumentPrefix.size());
}

/**
 * Apply grouped-credit \a changes to the \a frameId frames. Only a projectable
 * frame's pairs are matched and edited; an unprojectable or odd frame is left
 * as it is, and a role no projectable frame holds goes to a new valid frame.
 */
inline void apply_group(TagLib::ID3v2::Tag* tag,
                        const std::vector<TagLib::ID3v2::Frame*>& frames,
                        std::set<TagLib::ID3v2::Frame*>& removed,
                        const TagLib::PropertyMap& changes,
                        const char* frameId, bool isTipl) {
    using namespace TagLib;
    using namespace TagLib::ID3v2;
    if (changes.isEmpty()) return;
    std::vector<GroupFrame> group;
    for (auto* frame : frames) {
        if (removed.count(frame) != 0 || frame->frameID() != frameId) continue;
        if (auto* text = dynamic_cast<TextIdentificationFrame*>(frame)) {
            group.push_back(
                {text, text->fieldList(), false, group_is_projectable(frame)});
        }
    }

    PropertyMap additions;
    for (const auto& [key, values] : changes) {
        StringList effective;
        for (const String& value : values) {
            if (!value.isEmpty()) effective.append(value);
        }
        const bool clearing = effective.isEmpty();
        const String role = group_role(key, isTipl);
        if (role.isEmpty()) continue;
        const String folded = effective.toString(",");
        bool matched = false;
        for (auto& entry : group) {
            if (entry.projectable) {
                edit_group_pair(entry, role, folded, clearing, matched);
            }
        }
        if (clearing || matched) continue;
        GroupFrame* target = nullptr;
        for (auto& entry : group) {
            if (entry.projectable) {
                target = &entry;
                break;
            }
        }
        if (target == nullptr) {
            additions[key] = effective;
            continue;
        }
        target->fields.append(role);
        target->fields.append(folded);
        target->changed = true;
    }

    for (auto& entry : group) {
        if (!entry.changed) continue;
        if (entry.fields.isEmpty()) {
            tag->removeFrame(entry.frame);
            removed.insert(entry.frame);
        } else {
            entry.frame->setText(entry.fields);
        }
    }
    if (additions.isEmpty()) return;
    Frame* created =
        isTipl ? TextIdentificationFrame::createTIPLFrame(additions)
               : TextIdentificationFrame::createTMCLFrame(additions);
    if (created != nullptr) tag->addFrame(created);
}

/** A delta by the way its keys are written: Frame::splitProperties' rule. */
struct SplitDelta {
    TagLib::PropertyMap single;
    TagLib::PropertyMap tipl;
    TagLib::PropertyMap tmcl;
};

inline SplitDelta split_delta(const TagLib::PropertyMap& delta) {
    using namespace TagLib::ID3v2;
    SplitDelta split;
    for (const auto& [key, values] : delta) {
        if (TextIdentificationFrame::involvedPeopleMap().contains(key)) {
            split.tipl[key] = values;
        } else if (key.startsWith(Frame::instrumentPrefix)) {
            split.tmcl[key] = values;
        } else if (key == "PODCAST") {
            // PCST is the flag itself and holds no value: there for yes, absent
            // for no.
            const bool yes = !values.isEmpty() && flag_value(values.front());
            split.single[key] = yes ? values : TagLib::StringList();
        } else {
            split.single[key] = values;
        }
    }
    return split;
}

/** True when \a delta removes any key \a frameProps projects. */
inline bool removes_any(const TagLib::PropertyMap& delta,
                        const TagLib::PropertyMap& frameProps) {
    for (const auto& [key, _] : frameProps) {
        const auto it = delta.find(key);
        if (it != delta.end() && it->second.isEmpty()) return true;
    }
    return false;
}

/** The language and description a comment or lyrics frame is found by. */
struct FrameIdentity {
    TagLib::ByteVector language;
    TagLib::String description;
};

/** \a frame's identity, or false for a frame that is neither COMM nor USLT. */
inline bool frame_identity(const TagLib::ID3v2::Frame* frame,
                           FrameIdentity* identity) {
    using namespace TagLib::ID3v2;
    if (const auto* comm = dynamic_cast<const CommentsFrame*>(frame)) {
        *identity = {comm->language(), comm->description()};
        return true;
    }
    if (const auto* uslt = dynamic_cast<const UnsynchronizedLyricsFrame*>(frame)) {
        *identity = {uslt->language(), uslt->description()};
        return true;
    }
    return false;
}

/** The same of a comment or lyrics \a frame whose text cannot be decoded. */
inline bool unread_frame_identity(const TagLib::ID3v2::Frame* frame,
                                  FrameIdentity* identity) {
    const auto* unknown = dynamic_cast<const TagLib::ID3v2::UnknownFrame*>(frame);
    const TagLib::ByteVector id = unread_id3v2_id(frame);
    if (unknown == nullptr || (id != "COMM" && id != "USLT")) return false;
    const auto parts = described_content(id, unknown->data());
    if (!parts) return false;
    *identity = {unknown->data().mid(1, 3), likely_text(parts->description, parts->encoding)};
    return true;
}

/**
 * Give a new comment or lyrics frame the language and description of the
 * frame it replaces. FrameFactory creates one in "XXX" (unknown) and names it
 * after its key: a LYRICS write is described "LYRICS" and a COMMENT:ITUNNORM
 * write "ITUNNORM", where the replaced frame was undescribed or "iTunNORM",
 * the spellings readers match on. Both project to the same key, so the edit
 * still reads back.
 */
inline void inherit_identity(TagLib::ID3v2::Frame* created,
                             const FrameIdentity& identity) {
    using namespace TagLib::ID3v2;
    if (auto* comm = dynamic_cast<CommentsFrame*>(created)) {
        if (!identity.language.isEmpty()) comm->setLanguage(identity.language);
        comm->setDescription(identity.description);
    } else if (auto* uslt = dynamic_cast<UnsynchronizedLyricsFrame*>(created)) {
        if (!identity.language.isEmpty()) uslt->setLanguage(identity.language);
        uslt->setDescription(identity.description);
    }
}

/** A new English Latin-1 comment \a description; TagLib widens a text that needs it. */
inline TagLib::ID3v2::Frame* described_comment(const std::string& description,
                                               const TagLib::String& text) {
    auto* comment = new TagLib::ID3v2::CommentsFrame(TagLib::String::Latin1);
    comment->setLanguage("eng");
    comment->setDescription(description);
    comment->setText(text);
    return comment;
}

}  // namespace id3v2_delta_detail

/**
 * The frames of \a tag that apply_id3v2_delta() drops for \a delta without having
 * read them: those that cannot be read, and the day and time a date replaces.
 */
inline std::set<TagLib::ID3v2::Frame*> superseded_id3v2_frames(
    const TagLib::ID3v2::Tag* tag, const TagLib::PropertyMap& delta) {
    using TagLib::ID3v2::Frame;
    std::set<Frame*> superseded;
    const auto add = [&](const auto& frames) {
        superseded.insert(frames.begin(), frames.end());
    };
    for (const auto& [key, values] : id3v2_delta_detail::split_delta(delta).single) {
        const std::string frameId = id3v2_property_frame_id(key, values);
        if (frameId == "TDRC") {
            // Kept from an older tag, a day and time would join the new date.
            add(tag->frameList("TDAT"));
            add(tag->frameList("TIME"));
        }
        if (frameId != "COMM") {
            add(unreadable_id3v2_frames(tag, frameId));
        } else if (key == "COMMENT" || key.startsWith(Frame::commentPrefix)) {
            const TagLib::String description =
                key == "COMMENT" ? TagLib::String()
                                 : key.substr(Frame::commentPrefix.size());
            add(unreadable_id3v2_frames(tag, frameId, &description));
        }
    }
    for (auto* frame : tag->frameList()) {
        const auto edit = delta.find(unread_id3v2_field(frame));
        if (edit == delta.end()) continue;
        // A day or time kept in a PRIV joins no date, so a new date leaves it.
        const TagLib::ByteVector id = unread_id3v2_id(frame);
        const bool isPart = id == "TDAT" || id == "TIME";
        if (!isPart || edit->second.isEmpty()) superseded.insert(frame);
    }
    return superseded;
}

/** Per-key comment descriptions a property edit names (PropertyEdit::id3v2Comment). */
using Id3v2CommentNames = std::map<TagLib::String, std::string>;

/**
 * Apply \a delta (an empty list removes the key) to \a tag, touching only the
 * frames whose own projection carries an edited key. A new value of a key in
 * \a comments goes to a comment with that description, as Apple's programs keep
 * their own data: in Latin-1, because iTunes is reported not to read it in Unicode.
 */
inline void apply_id3v2_delta(TagLib::ID3v2::Tag* tag,
                              const TagLib::PropertyMap& delta,
                              const Id3v2CommentNames& comments = {}) {
    using namespace TagLib;
    using namespace TagLib::ID3v2;
    using namespace id3v2_delta_detail;
    if (tag == nullptr || delta.isEmpty()) return;

    const auto& [single, tipl, tmcl] = split_delta(delta);
    // The identity of the first comment/lyrics frame each key replaces, and its place.
    std::map<String, std::pair<size_t, FrameIdentity>> replacedIdentity;
    std::map<const Frame*, size_t> places;
    const auto note_identity = [&](const Frame* frame, const String& key,
                                   const FrameIdentity& identity) {
        const auto [it, isNew] = replacedIdentity.emplace(key, std::pair{places[frame], identity});
        if (!isNew && places[frame] < it->second.first) it->second = {places[frame], identity};
    };
    const std::set<Frame*> superseded = superseded_id3v2_frames(tag, delta);
    for (auto* frame : tag->frameList()) {
        places.emplace(frame, places.size());
        FrameIdentity identity;
        if (superseded.count(frame) != 0 && unread_frame_identity(frame, &identity)) {
            note_identity(frame, unread_id3v2_field(frame), identity);
        }
    }
    for (Frame* frame : superseded) tag->removeFrame(frame);

    // Never copy tag->frameList(): its List deletes the frames it holds.
    std::vector<Frame*> frames;
    for (auto* frame : tag->frameList()) frames.push_back(frame);

    // TIPL/TMCL frames are edited by pair below, never by the single-key
    // loop; a TXXX spelling of a grouped key ("PRODUCER") is removed for a
    // set and a clear alike, as TagLib's own write does.
    std::set<Frame*> skip;
    std::vector<Frame*> txxxToRemove;
    for (auto* frame : frames) {
        if (frame->frameID() == "TIPL" || frame->frameID() == "TMCL") {
            skip.insert(frame);
            continue;
        }
        auto* user = dynamic_cast<UserTextIdentificationFrame*>(frame);
        if (user == nullptr) continue;
        const String key =
            UserTextIdentificationFrame::txxxToKey(user->description());
        if (tipl.contains(key) || tmcl.contains(key)) {
            skip.insert(frame);
            txxxToRemove.push_back(frame);
        }
    }

    std::set<Frame*> removed;
    apply_group(tag, frames, removed, tipl, "TIPL", true);
    apply_group(tag, frames, removed, tmcl, "TMCL", false);
    for (auto* frame : txxxToRemove) tag->removeFrame(frame);

    PropertyMap remaining = single;
    for (auto* frame : frames) {
        if (skip.count(frame) != 0) continue;
        const PropertyMap frameProps = id3v2_frame_properties(frame);
        bool touched = false;
        for (const auto& [key, _] : frameProps) {
            if (single.contains(key)) {
                touched = true;
                break;
            }
        }
        if (!touched) continue;
        if (frame->frameID() == "PCST" && has_text_value(remaining["PODCAST"])) {
            remaining.erase("PODCAST");
            continue;
        }
        // A frame that already holds exactly the edited value stays; TagLib
        // consumes a map entry on the first such frame, so a second frame
        // projecting the same key is removed. A removal keeps nothing, even a
        // frame whose own projection is an empty list (PCST, an empty TPE1).
        if (!removes_any(single, frameProps) &&
            remaining.contains(frameProps)) {
            remaining.erase(frameProps);
            continue;
        }
        if (FrameIdentity identity; frame_identity(frame, &identity)) {
            for (const auto& [key, _] : frameProps) {
                note_identity(frame, key, identity);
            }
        }
        tag->removeFrame(frame);
    }

    for (const auto& [key, values] : remaining) {
        if (values.isEmpty()) continue;
        // A comment has one text; TagLib has a frame for several.
        const auto comment = values.size() == 1 ? comments.find(key) : comments.end();
        Frame* created =
            comment != comments.end()
                ? described_comment(comment->second, values.front())
                : FrameFactory::instance()->createFrameForProperty(key, values);
        if (created == nullptr) continue;
        if (const auto it = replacedIdentity.find(key);
            it != replacedIdentity.end()) {
            inherit_identity(created, it->second.second);
        }
        tag->addFrame(created);
    }
}

}  // namespace taglib_wasm

#endif  // TAGLIB_ID3V2_PROPERTY_DELTA_H
