/**
 * @fileoverview Text an ID3v2.3 save would lose, kept in TXXX frames
 * (taglib-ekbg).
 *
 * THE TAGLIB BEHAVIOR. Rendering a tag as ID3v2.3 converts the frames that
 * version lacks (id3v2tag.cpp downgradeFrames): TDRC and TDOR become a
 * four-character TYER/TORY ("1986-03" -> "1986", "unknown" -> "unkn", "n/a"
 * -> nothing), genres become one TCON that holds only the first without an
 * ID3v1 number, TMOO, TDRL, TDTG, TPRO and TSST are discarded, and of several
 * TMCL or TIPL frames only the last is converted.
 *
 * TagLib-Wasm adds a TXXX frame holding the whole value when, and only when,
 * TagLib would not read the same value back. The specification offers TXXX for
 * text without a frame of its own, but names no fallback for these; the names
 * follow other taggers: Picard writes "mood" and "RELEASEDATE" for this very
 * purpose, and Mp3tag, foobar2000 and TagLib name a TXXX after its field.
 * A standard frame TagLib would fill with a false value is left out.
 *
 * On open, such a TXXX goes back into its ID3v2.4 frame, so the pair reads as
 * one value and any save writes it properly again. That is done only where the
 * standard frame is exactly what this conversion leaves (missing, or holding
 * the shortened value), and the ID3v2.4 frame would read the same.
 *
 * A TXXX of that name can stand in front of the frame already. It then takes in the
 * values of the frame behind its own, and the standard frame still shows the frame's:
 * most programs read only that one. On open, the two are divided there again.
 *
 * OLDER FIELDS (taglib-mfmy.65). An ID3v2.3 tag gets its date, original date and
 * credits from the ID3v2.4 frames, and from nothing else. TagLib also writes the
 * TDAT, TIME, TORY and IPLS an ID3v2.4 tag still holds from an older version,
 * and readers join them to the new ones. They are not shown, so they go to a
 * PRIV frame. A TYER is shown, as one more date, and is one. A frame TagLib
 * converts whose text cannot be decoded goes to a PRIV frame too (taglib-mfmy.68).
 *
 * ORDER (taglib-mfmy.67). The frames of one property show their values in the order
 * of the tag, and apps show the first. All of this happens in the place of the frames
 * that it is about, and render_id3v23 keeps their places, where TagLib writes what it
 * converts behind all other frames.
 *
 * What survives a conversion is asked of TagLib (converted), never copied
 * from its rules. The frames it discards that are not text (RVA2, EQU2, ASPI,
 * SEEK, SIGN) are still lost.
 */
#ifndef TAGLIB_ID3V23_TEXT_H
#define TAGLIB_ID3V23_TEXT_H

#include "taglib_id3v2_frames.h"
#include "taglib_id3v2_layout.h"
#include "taglib_id3v2_property_delta.h"

#include <id3v2header.h>
#include <id3v2tag.h>
#include <mpeg/id3v2/frames/privateframe.h>
#include <mpeg/id3v2/frames/textidentificationframe.h>
#include <mpegfile.h>
#include <tbytevectorstream.h>
#include <tstring.h>
#include <tstringlist.h>

#include <algorithm>
#include <array>
#include <initializer_list>
#include <optional>
#include <set>
#include <utility>
#include <vector>

namespace taglib_wasm {

namespace id3v23_text_detail {

using TagLib::StringList;
using TagLib::ID3v2::Frame;
using TextFrame = TagLib::ID3v2::TextIdentificationFrame;
using UserTextFrame = TagLib::ID3v2::UserTextIdentificationFrame;

/** An ID3v2.4 text frame a v2.3 save can damage, and the TXXX that keeps it. */
struct KeptFrame {
    const char* id;
    const char* description;
    /** TagLib fills TYER/TORY with the first four characters of anything. */
    bool yearOnly;
};

inline constexpr std::array kKeptFrames{
    KeptFrame{"TDRC", "DATE", true},
    KeptFrame{"TDOR", "ORIGINALDATE", true},
    KeptFrame{"TCON", "GENRE", false},
    KeptFrame{"TMOO", "mood", false},
    KeptFrame{"TDRL", "RELEASEDATE", false},
    KeptFrame{"TDTG", "TAGGINGDATE", false},
    KeptFrame{"TPRO", "PRODUCEDNOTICE", false},
    KeptFrame{"TSST", "DISCSUBTITLE", false},
};

inline bool has_text(const StringList& values) {
    return std::any_of(values.begin(), values.end(),
                       [](const auto& value) { return !value.isEmpty(); });
}

inline bool all_text(const StringList& values) {
    return std::none_of(values.begin(), values.end(),
                        [](const auto& value) { return value.isEmpty(); });
}

/** The values of every \a id text frame in \a tag, in order. */
inline StringList text_of(const TagLib::ID3v2::Tag* tag, const char* id) {
    StringList values;
    for (const auto* frame : tag->frameList(id)) {
        if (const auto* text = dynamic_cast<const TextFrame*>(frame)) {
            values.append(text->fieldList());
        }
    }
    return values;
}

/** \a values as properties() reports them from an \a id frame. */
inline StringList projected(const char* id, const StringList& values) {
    TextFrame frame(id, TagLib::String::UTF8);
    frame.setText(values);
    const TagLib::PropertyMap props = id3v2_frame_properties(&frame);
    return props.isEmpty() ? StringList() : props.begin()->second;
}

/** Whether two stored values of an \a id frame read the same. */
inline bool reads_same(const char* id, const StringList& a, const StringList& b) {
    if (a == b) return true;
    const StringList left = projected(id, a);
    return has_text(left) && left == projected(id, b);
}

/** \a values without the "T" between a day and a time, as a date is shown. */
inline StringList without_time_mark(StringList values) {
    constexpr unsigned int kMark = 10;
    const auto digit = [](wchar_t c) { return c >= L'0' && c <= L'9'; };
    for (auto& value : values) {
        if (value.size() > kMark + 1 && value[kMark] == L'T' &&
            digit(value[kMark - 1]) && digit(value[kMark + 1])) {
            value[kMark] = L' ';
        }
    }
    return values;
}

inline Frame* text_frame(const char* id, const StringList& values) {
    auto* frame = new TextFrame(id, TagLib::String::UTF8);
    frame->setText(values);
    return frame;
}

/** Put \a fresh in \a tag, in the place of the first of the \a old frames, which go. */
inline void replace_frames(TagLib::ID3v2::Tag* tag, const std::set<const Frame*>& old,
                           const std::vector<Frame*>& fresh) {
    bool isPlaced = false;
    for (Frame* frame : frames_of(tag)) {
        tag->removeFrame(frame, false);
        if (!old.contains(frame)) {
            tag->addFrame(frame);
            continue;
        }
        delete frame;
        if (std::exchange(isPlaced, true)) continue;
        for (Frame* each : fresh) tag->addFrame(each);
    }
}

/** Make one frame of the text in all \a id frames of \a tag, with \a values. */
inline void set_text_frame(TagLib::ID3v2::Tag* tag, const char* id,
                           const StringList& values) {
    const TagLib::ID3v2::FrameList& old = tag->frameList(id);
    replace_frames(tag, {old.begin(), old.end()}, {text_frame(id, values)});
}

/** \a values as a frame must hold them for TagLib's ID3v2.3 render. */
inline StringList before_render(const char* id, const StringList& values) {
    if (TagLib::ByteVector(id) != "TCON") return values;
    StringList escaped;
    for (const auto& genre : values) escaped.append(escape_genre_text(genre));
    return escaped;
}

/** What is read back after writing \a values as ID3v2.3. */
inline StringList converted(const char* id, const StringList& values) {
    TagLib::ID3v2::Tag tag;
    tag.addFrame(text_frame(id, before_render(id, values)));
    TagLib::ByteVectorStream stream(tag.render(TagLib::ID3v2::v3));
    Id3v2FrameFactory factory;
    TagLib::MPEG::File file(&stream, false, TagLib::AudioProperties::Average,
                            &factory);
    const TagLib::ID3v2::Tag* reread = file.ID3v2Tag();
    return reread == nullptr ? StringList() : text_of(reread, id);
}

/**
 * What a v2.3 save leaves in the standard frame for \a values: what TagLib
 * reads back, or nothing when that is not a year, or not a readable genre.
 */
inline StringList kept_in_frame(const KeptFrame& kept, const StringList& values) {
    const StringList reread = converted(kept.id, values);
    if (reads_same(kept.id, reread, values)) return reread;
    if (!has_text(projected(kept.id, reread))) return {};
    if (kept.yearOnly) {
        const TagLib::String year = reread.front().substr(0, 4);
        const bool digits =
            year.size() == 4 && std::all_of(year.begin(), year.end(), [](auto c) {
                return c >= '0' && c <= '9';
            });
        if (!digits) return {};
    }
    return reread;
}

/** \a values from the one at \a first on. */
inline StringList values_from(const StringList& values, unsigned int first) {
    StringList rest;
    unsigned int at = 0;
    for (const auto& value : values) {
        if (at++ >= first) rest.append(value);
    }
    return rest;
}

/**
 * Where in \a values, those of a TXXX, the values begin that \a standard, the text of
 * the standard frame, is made from. Nothing when it is not made from them, or when those
 * behind the first would read otherwise there. \a whole is what a save leaves in the
 * standard frame for all \a values.
 */
inline std::optional<unsigned int> standard_begins(const KeptFrame& kept,
                                                   const StringList& values,
                                                   const StringList& whole,
                                                   const StringList& standard) {
    if (whole == standard) return 0;
    // A TCON holds a genre as a number or as text.
    const StringList texts = projected(kept.id, standard);
    const std::set<TagLib::String> shown(texts.begin(), texts.end());
    if (!has_text(texts)) return std::nullopt;
    // Each try takes as long as the list.
    int tries = 10;
    unsigned int at = 0;
    for (const auto& value : values) {
        const unsigned int here = at++;
        if (here == 0) continue;
        const StringList alone = projected(kept.id, kept_in_frame(kept, StringList(value)));
        if (!has_text(alone)) continue;
        // Beside others, a date leaves its year only.
        const bool isShown = kept.yearOnly ? alone.front().startsWith(texts.front())
                                           : alone.front() == value &&
                                                 shown.contains(value);
        if (!isShown) continue;
        const StringList rest = values_from(values, here);
        const StringList read = projected(kept.id, rest);
        if ((read == rest || read == without_time_mark(rest)) &&
            kept_in_frame(kept, rest) == standard) {
            return here;
        }
        if (--tries == 0) break;
    }
    return std::nullopt;
}

/** Join \a tag's \a id frames: TagLib converts only the last of them. */
inline void join_credits(TagLib::ID3v2::Tag* tag, const char* id) {
    if (tag->frameList(id).size() > 1) set_text_frame(tag, id, text_of(tag, id));
}

/** The TXXX frames named exactly \a description, without protected ones. */
inline std::vector<UserTextFrame*> user_frames(TagLib::ID3v2::Tag* tag,
                                               const char* description) {
    std::vector<UserTextFrame*> found;
    for (auto* frame : tag->frameList("TXXX")) {
        auto* user = dynamic_cast<UserTextFrame*>(frame);
        if (user != nullptr && user->description() == description &&
            opaque_id3v2_frame(user) == nullptr) {
            found.push_back(user);
        }
    }
    return found;
}

/** A TXXX frame's values; its field list starts with the description. */
inline StringList user_values(const UserTextFrame* frame) {
    StringList values = frame->fieldList();
    if (!values.isEmpty()) values.erase(values.begin());
    return values;
}

/** Make a TYER beside a TDRC one too. */
inline void join_years(TagLib::ID3v2::Tag* tag) {
    if (tag->frameList("TYER").isEmpty() || tag->frameList("TDRC").isEmpty()) {
        return;
    }
    // All are taken out and put back, to keep their order.
    for (Frame* frame : frames_of(tag)) {
        tag->removeFrame(frame, false);
        if (frame->frameID() == "TYER") frame->header()->setFrameID("TDRC");
        tag->addFrame(frame);
    }
}

/** Keep the content of \a frame, one of \a tag, in a PRIV frame instead. */
inline void set_apart(TagLib::ID3v2::Tag* tag, TagLib::ID3v2::Frame* frame) {
    // TagLib does not write a part that the date took in.
    if (!frame->header()->tagAlterPreservation()) {
        frame->header()->setVersion(4);
        auto* kept = new TagLib::ID3v2::PrivateFrame;
        kept->setOwner(TagLib::String(kKeptFrameOwner) +
                       TagLib::String(frame->frameID()));
        kept->setData(frame->render().mid(frame->headerSize()));
        tag->addFrame(kept);
    }
    tag->removeFrame(frame);
}

/** Keep the older fields \a ids of \a tag in PRIV frames. */
inline void set_older_fields_apart(TagLib::ID3v2::Tag* tag,
                                   std::initializer_list<const char*> ids) {
    for (const char* id : ids) {
        // A copy: the tag's own list changes.
        const TagLib::ID3v2::FrameList frames = tag->frameList(id);
        for (auto* frame : frames) set_apart(tag, frame);
    }
}

/**
 * Keep the \a id frames of \a tag whose text cannot be decoded in PRIV frames:
 * TagLib converts what it reads of a frame, and leaves these out.
 */
inline void set_undecoded_apart(TagLib::ID3v2::Tag* tag, const char* id) {
    const TagLib::ID3v2::FrameList frames = tag->frameList(id);
    for (auto* frame : frames) {
        if (dynamic_cast<TextFrame*>(frame) == nullptr) set_apart(tag, frame);
    }
}

}  // namespace id3v23_text_detail

/**
 * Before an ID3v2.3 render of \a tag: add the TXXX frames that keep what the
 * conversion loses. The save's reparse turns them back (restore_id3v23_text).
 */
inline void keep_id3v23_text(TagLib::ID3v2::Tag* tag) {
    using namespace id3v23_text_detail;
    if (tag == nullptr) return;
    for (const char* id : {"TYER", "TMCL", "TIPL"}) set_undecoded_apart(tag, id);
    for (const KeptFrame& kept : kKeptFrames) set_undecoded_apart(tag, kept.id);
    join_credits(tag, "TMCL");
    join_credits(tag, "TIPL");
    join_years(tag);
    // TagLib makes these itself.
    set_older_fields_apart(tag, {"TDAT", "TIME", "TORY", "IPLS"});
    for (const KeptFrame& kept : kKeptFrames) {
        const StringList held = text_of(tag, kept.id);
        if (!has_text(held)) continue;
        // One without text, in front of a year, would pass for the year.
        StringList values;
        for (const auto& value : held) {
            if (!value.isEmpty()) values.append(value);
        }
        if (reads_same(kept.id, kept_in_frame(kept, values), values)) {
            const StringList ready = before_render(kept.id, values);
            // TagLib converts only the last of several frames with one ID.
            if (ready != held || tag->frameList(kept.id).size() > 1) {
                set_text_frame(tag, kept.id, ready);
            }
            continue;
        }
        // One TXXX per description (ID3v2.3 4.2.2): take in an existing one.
        const std::vector<UserTextFrame*> users = user_frames(tag, kept.description);
        std::set<const Frame*> old(users.begin(), users.end());
        values.clear();
        std::optional<unsigned int> own;
        for (const Frame* frame : frames_of(tag)) {
            if (const auto* user = dynamic_cast<const UserTextFrame*>(frame)) {
                if (old.contains(user)) values.append(user_values(user));
            } else if (const auto* text = dynamic_cast<const TextFrame*>(frame);
                       text != nullptr && text->frameID() == kept.id) {
                old.insert(text);
                for (const auto& value : text->fieldList()) {
                    if (value.isEmpty()) continue;
                    if (!own) own = values.size();
                    values.append(value);
                }
            }
        }
        // "Rock", not the "17" a TCON may hold for it.
        if (const StringList shown = projected(kept.id, values);
            TagLib::ByteVector(kept.id) == "TCON" &&
            shown.size() == values.size() && all_text(shown)) {
            values = shown;
        }
        std::vector<Frame*> fresh{new UserTextFrame(kept.description, values,
                                                    TagLib::String::UTF8)};
        // The standard frame shows its own values, or else the first of all.
        const StringList whole = kept_in_frame(kept, values);
        const unsigned int first = own.value_or(0);
        const StringList standard = values_from(values, first);
        const StringList left = first == 0 ? whole : kept_in_frame(kept, standard);
        const bool showsOwn = has_text(left);
        if (showsOwn || has_text(whole)) {
            fresh.push_back(text_frame(
                kept.id, before_render(kept.id, showsOwn ? standard : values)));
        }
        replace_frames(tag, old, fresh);
    }
}

/**
 * The frames that TagLib writes for \a tag as ID3v2.3, each in the place of the one it
 * is made from. Takes them out of \a tag.
 */
inline TagLib::ByteVector render_id3v23(TagLib::ID3v2::Tag* tag) {
    using namespace id3v23_text_detail;
    keep_id3v23_text(tag);
    TagLib::ByteVector bytes;
    while (!tag->frameList().isEmpty()) {
        Frame* next = tag->frameList().front();
        tag->removeFrame(next, false);
        // TagLib makes one frame of all credits, which stands where the TIPL does.
        if (next->frameID() == "TMCL" && !tag->frameList("TIPL").isEmpty()) {
            tag->addFrame(next);
            continue;
        }
        TagLib::ID3v2::Tag alone;
        alone.addFrame(next);
        if (next->frameID() == "TIPL" && !tag->frameList("TMCL").isEmpty()) {
            Frame* musicians = tag->frameList("TMCL").front();
            tag->removeFrame(musicians, false);
            alone.addFrame(musicians);
        }
        if (const auto plain = id3v2_layout::plain_form(alone.render(TagLib::ID3v2::v3))) {
            for (const TagLib::ByteVector& frame : plain->frames) bytes.append(frame);
        }
    }
    return bytes;
}

/** Put the TXXX frames keep_id3v23_text wrote back in their own frames. */
inline void restore_id3v23_text(TagLib::File* file) {
    using namespace id3v23_text_detail;
    auto* mpeg = dynamic_cast<TagLib::MPEG::File*>(file);
    if (mpeg == nullptr || !mpeg->hasID3v2Tag()) return;
    TagLib::ID3v2::Tag* tag = mpeg->ID3v2Tag();
    if (tag->header()->majorVersion() != 3) return;
    for (const KeptFrame& kept : kKeptFrames) {
        const std::vector<UserTextFrame*> users =
            user_frames(tag, kept.description);
        if (users.size() != 1) continue;
        const StringList values = user_values(users.front());
        if (!has_text(values)) continue;
        const StringList whole = kept_in_frame(kept, values);
        if (reads_same(kept.id, whole, values)) continue;
        const StringList left = text_of(tag, kept.id);
        const auto first = standard_begins(kept, values, whole, left);
        if (!first) continue;
        // A genre of "255" shows in a TXXX and not in a TCON, and a date of "TBA"
        // as " BA" in a TDRC: it stays, unless it would then stand beside a second
        // copy of the other values.
        const StringList shown = projected(kept.id, values);
        if (!has_text(left) && shown != values && shown != without_time_mark(values)) {
            continue;
        }
        // keep_id3v23_text puts the standard frame behind the TXXX.
        const std::vector<Frame*> frames = frames_of(tag);
        const auto isPart = [&](const Frame* frame) {
            return frame == users.front() || frame->frameID() == kept.id;
        };
        if (*first > 0 &&
            *std::find_if(frames.begin(), frames.end(), isPart) != users.front()) {
            continue;
        }
        const TagLib::ID3v2::FrameList& standard = tag->frameList(kept.id);
        std::set<const Frame*> old(standard.begin(), standard.end());
        old.insert(users.front());
        std::vector<Frame*> fresh;
        if (*first > 0) {
            StringList before;
            for (const auto& value : values) {
                if (before.size() < *first) before.append(value);
            }
            fresh.push_back(new UserTextFrame(kept.description, before,
                                              TagLib::String::UTF8));
        }
        fresh.push_back(text_frame(kept.id, values_from(values, *first)));
        replace_frames(tag, old, fresh);
    }
}

}  // namespace taglib_wasm

#endif  // TAGLIB_ID3V23_TEXT_H
