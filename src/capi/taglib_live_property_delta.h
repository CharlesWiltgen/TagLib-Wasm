/**
 * @fileoverview Live PropertyMap delta application, shared by both backends.
 *
 * A live property write names the fields it changes and nothing else. Applying
 * that delta must not go through a replace-style, file-level setProperties():
 * MPEG writes every existing tag from the union projection (mpegfile.cpp), so
 * an unrelated COMPOSER write rewrote ID3v1's artist from ID3v2's, and the
 * typed mirrors (tagunion.cpp setUnion) then rewrote APEv2's too.
 *
 * READ PRECEDENCE IS NOT WRITE OWNERSHIP. The tag a value happens to be read
 * from (the first non-empty union member) is not necessarily a tag that can
 * hold the key being written, and the file projection changes shape as the
 * write materializes tags. This header therefore picks the physical owner(s)
 * from TagLib's own property-map contract before any mutation, merges each
 * delta into THAT tag's own map, and replaces only that tag:
 *
 * Property-map owners (File::setProperties, cited per format):
 *   MPEG                -> ID3v2 (creates) + ID3v1 if present
 *                          (mpegfile.cpp:187-195; APEv2 is never written)
 *   FLAC                -> Xiph comment only (flacfile.cpp:158-160)
 *   WAV                 -> ID3v2 + RIFF INFO (wavfile.cpp:159-163)
 *   APE/MPC/WavPack     -> APEv2 (creates) + ID3v1 if present
 *   TrueAudio           -> ID3v2 (creates) + ID3v1 if present
 *   DSDIFF              -> ID3v2 only (dsdifffile.cpp:203-206; never DIIN)
 *   any other format    -> its single tag (file->properties())
 *   ASF                 -> per-physical-attribute delta (taglib_asf_delta.h):
 *                          untouched attributes keep their selectors and
 *                          multiplicity
 *
 * The first owner is the PRIMARY: non-basic keys have no meaning to a
 * secondary tag, so they go there (and a capable primary is created for them,
 * e.g. ID3v2 for an APEv2-only MP3). Basic keys follow the property-map owner
 * list, and an owner that cannot represent one omits it — ID3v1 stores one
 * value per fixed field (no COMPOSER, no lists), RIFF INFO only its four-byte
 * ID table. The key is carried by the owner that can hold it, never dropped.
 *
 * The owner's own map is also what preserves its untouched state: a described
 * COMM ("COMMENT:iTunNORM") and a hidden numeric TCON are fields the read
 * projection of the OWNER itself carries, so merging them back keeps the
 * frames that a projection of a DIFFERENT tag would erase.
 *
 * Header-inline so the WASI boundary (taglib_write.cpp) and the Embind binding
 * (build/taglib_embind.cpp) apply writes identically without linking the
 * WASI-only translation unit.
 */
#ifndef TAGLIB_LIVE_PROPERTY_DELTA_H
#define TAGLIB_LIVE_PROPERTY_DELTA_H

#include "taglib_asf_delta.h"
#include "taglib_id3_duplicate.h"
#include "taglib_id3v1_comment.h"
#include "taglib_id3v2_raw_ownership.h"
#include "taglib_intpair.h"
#include "taglib_matroska_delta.h"

#include <apefile.h>
#include <apetag.h>
#include <asffile.h>
#include <dsdifffile.h>
#include <flacfile.h>
#include <id3v1tag.h>
#include <id3v2tag.h>
#include <mpcfile.h>
#include <mpeg/id3v2/id3v2framefactory.h>
#include <mpeg/id3v2/frames/chapterframe.h>
#include <mpeg/id3v2/frames/commentsframe.h>
#include <mpeg/id3v2/frames/podcastframe.h>
#include <mpeg/id3v2/frames/tableofcontentsframe.h>
#include <mpeg/id3v2/frames/textidentificationframe.h>
#include <mpeg/id3v2/frames/uniquefileidentifierframe.h>
#include <mpeg/id3v2/frames/unknownframe.h>
#include <mpeg/id3v2/frames/unsynchronizedlyricsframe.h>
#include <mpeg/id3v2/frames/urllinkframe.h>
#include <mpegfile.h>
#include <tag.h>
#include <tfile.h>
#include <tpropertymap.h>
#include <trueaudiofile.h>
#include <wavfile.h>
#include <wavpackfile.h>

#include <cstddef>
#include <set>
#include <vector>

namespace taglib_wasm {

namespace property_delta_detail {

/** The seven Tag interface scalars a basic-field write can reach. */
inline bool is_basic_field(const TagLib::String& key)
{
    static constexpr const char* kBasicFields[] = {
        "ALBUM", "ARTIST", "COMMENT", "DATE", "GENRE", "TITLE",
        "TRACKNUMBER",
    };
    for (const char* field : kBasicFields) {
        if (key == field) return true;
    }
    return false;
}

/** RIFF INFO's four-byte ID table (infotag.cpp:171-195). */
inline bool info_holds_key(const TagLib::String& key)
{
    static constexpr const char* kInfoKeys[] = {
        "ALBUM",          "ARRANGER",      "ARTIST",
        "ARTISTWEBPAGE",  "BPM",           "COMMENT",
        "COMPOSER",       "COPYRIGHT",     "DATE",
        "DISCSUBTITLE",   "ENCODEDBY",     "ENCODING",
        "ENCODINGTIME",   "GENRE",         "ISRC",
        "LABEL",          "LANGUAGE",      "LYRICIST",
        "MEDIA",          "PERFORMER",     "RELEASECOUNTRY",
        "REMIXER",        "TITLE",         "TRACKNUMBER",
    };
    for (const char* field : kInfoKeys) {
        if (key == field) return true;
    }
    return false;
}

/**
 * Whether \a tag deliberately omits this entry from a PropertyMap write.
 * Only secondary owners omit: the primary is the write's last resort.
 */
inline bool owner_omits_entry(const TagLib::Tag* tag,
                              const TagLib::String& key,
                              const TagLib::StringList& values)
{
    if (tag == nullptr) return true;
    if (dynamic_cast<const TagLib::ID3v1::Tag*>(tag) != nullptr) {
        // One value per fixed-width field; a multi-value write is carried by
        // the text owner.
        if (values.size() > 1) return true;
        const TagLib::String upper = key.upper();
        return !(upper == "TITLE" || upper == "ARTIST" ||
                 upper == "ALBUM" || upper == "COMMENT" ||
                 upper == "GENRE" || upper == "DATE" ||
                 upper == "TRACKNUMBER");
    }
    if (dynamic_cast<const TagLib::RIFF::Info::Tag*>(tag) != nullptr) {
        return !info_holds_key(key.upper());
    }
    return false;
}

/** The file's live ID3v2 tag, whichever union member it is. */
inline TagLib::ID3v2::Tag* id3v2_tag_of(TagLib::File* file)
{
    if (auto* mpeg = dynamic_cast<TagLib::MPEG::File*>(file))
        return mpeg->ID3v2Tag(false);
    if (auto* flac = dynamic_cast<TagLib::FLAC::File*>(file))
        return flac->ID3v2Tag(false);
    if (auto* wav = dynamic_cast<TagLib::RIFF::WAV::File*>(file))
        return wav->ID3v2Tag();
    if (auto* tta = dynamic_cast<TagLib::TrueAudio::File*>(file))
        return tta->ID3v2Tag(false);
    if (auto* dsd = dynamic_cast<TagLib::DSDIFF::File*>(file))
        return dsd->ID3v2Tag(false);
    return dynamic_cast<TagLib::ID3v2::Tag*>(file->tag());
}

} // namespace property_delta_detail

/** The file's live ID3v2 tag, whichever union member it is. */
inline TagLib::ID3v2::Tag* live_id3v2_tag(TagLib::File* file) {
    return property_delta_detail::id3v2_tag_of(file);
}

/**
 * Prepare a typed ID3v2 scalar write: replace unreadable physical frames for
 * the destination ID with the typed frame the setter will create/update.
 */
inline void prepare_typed_id3v2_frame(TagLib::File* file, const char* frameId) {
    drop_unreadable_id3v2_frames(live_id3v2_tag(file),
                                 frameId == nullptr ? "" : frameId);
}

/**
 * The physical property-map owners of \a file, TagLib's own order, primary
 * first. Owners that only exist on disk when present (ID3v1) are returned
 * only when present; the primary is created — a property write is what gives
 * an APEv2-only MP3 an ID3v2 tag for a key APEv2 cannot own.
 */
inline std::vector<TagLib::Tag*> live_property_owners(TagLib::File* file)
{
    using namespace property_delta_detail;
    std::vector<TagLib::Tag*> owners;
    if (file == nullptr) return owners;
    if (auto* mpeg = dynamic_cast<TagLib::MPEG::File*>(file)) {
        if (auto* v2 = mpeg->ID3v2Tag(true)) owners.push_back(v2);
        if (auto* v1 = mpeg->ID3v1Tag()) owners.push_back(v1);
    } else if (auto* flac = dynamic_cast<TagLib::FLAC::File*>(file)) {
        if (auto* xiph = flac->xiphComment(true)) owners.push_back(xiph);
    } else if (auto* wav = dynamic_cast<TagLib::RIFF::WAV::File*>(file)) {
        if (auto* v2 = wav->ID3v2Tag()) owners.push_back(v2);
        if (auto* info = wav->InfoTag()) owners.push_back(info);
    } else if (auto* ape = dynamic_cast<TagLib::APE::File*>(file)) {
        if (auto* tag = ape->APETag(true)) owners.push_back(tag);
        if (auto* v1 = ape->ID3v1Tag()) owners.push_back(v1);
    } else if (auto* mpc = dynamic_cast<TagLib::MPC::File*>(file)) {
        if (auto* tag = mpc->APETag(true)) owners.push_back(tag);
        if (auto* v1 = mpc->ID3v1Tag()) owners.push_back(v1);
    } else if (auto* wv = dynamic_cast<TagLib::WavPack::File*>(file)) {
        if (auto* tag = wv->APETag(true)) owners.push_back(tag);
        if (auto* v1 = wv->ID3v1Tag()) owners.push_back(v1);
    } else if (auto* tta = dynamic_cast<TagLib::TrueAudio::File*>(file)) {
        if (auto* v2 = tta->ID3v2Tag(true)) owners.push_back(v2);
        if (auto* v1 = tta->ID3v1Tag()) owners.push_back(v1);
    } else if (auto* dsd = dynamic_cast<TagLib::DSDIFF::File*>(file)) {
        if (auto* v2 = dsd->ID3v2Tag(true)) owners.push_back(v2);
    } else if (TagLib::Tag* tag = file->tag()) {
        owners.push_back(tag);
    }
    return owners;
}

/** A frame's own property projection, via its public concrete override. */
inline TagLib::PropertyMap frame_properties(TagLib::ID3v2::Frame* frame)
{
    using namespace TagLib::ID3v2;
    if (auto* f = dynamic_cast<PodcastFrame*>(frame)) return f->asProperties();
    if (auto* f = dynamic_cast<ChapterFrame*>(frame)) return f->asProperties();
    if (auto* f = dynamic_cast<TableOfContentsFrame*>(frame))
        return f->asProperties();
    if (auto* f = dynamic_cast<CommentsFrame*>(frame)) return f->asProperties();
    if (auto* f = dynamic_cast<UserTextIdentificationFrame*>(frame))
        return f->asProperties();
    if (auto* f = dynamic_cast<TextIdentificationFrame*>(frame))
        return f->asProperties();
    if (auto* f = dynamic_cast<UserUrlLinkFrame*>(frame))
        return f->asProperties();
    if (auto* f = dynamic_cast<UrlLinkFrame*>(frame)) return f->asProperties();
    if (auto* f = dynamic_cast<UnsynchronizedLyricsFrame*>(frame))
        return f->asProperties();
    if (auto* f = dynamic_cast<UniqueFileIdentifierFrame*>(frame))
        return f->asProperties();
    return {};
}

/**
 * The ID3v2 frame a typed property write/clear targets, resolved by TagLib's
 * own factory so the destination cannot drift (DATE -> TDRC, YEAR -> TXXX).
 * Pair totals are folded into their combined pair frame before frame routing,
 * and the TIPL/TMCL grouped-credit keys are handled separately by
 * apply_id3v2_delta.
 */
inline std::string id3v2_property_frame_id(const TagLib::String& key,
                                           const TagLib::StringList& values) {
    using namespace TagLib::ID3v2;
    const TagLib::String upper = key.upper();
    if (upper == "TRACKTOTAL") return "TRCK";
    if (upper == "DISCTOTAL") return "TPOS";
    if (TextIdentificationFrame::involvedPeopleMap().contains(key))
        return "TIPL";
    if (key.startsWith(Frame::instrumentPrefix)) return "TMCL";
    // A clear still resolves the dedicated frame the key maps to; the
    // factory's value-count branches only need a single probe value.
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
 * True when a typed property write/clear targets an ID written raw in this
 * parsed-file generation. Raw ownership is explicit; a frame parsed from disk
 * as an UnknownFrame (encrypted/compressed) is never owned.
 */
inline bool id3v2_raw_write_blocks_property(TagLib::File* file,
                                            const Id3v2RawOwnership* rawOwnership,
                                            const TagLib::String& key,
                                            const TagLib::StringList& values) {
    if (rawOwnership == nullptr) return false;
    if (dynamic_cast<TagLib::MPEG::File*>(file) == nullptr) return false;
    const std::string frame = id3v2_property_frame_id(key, values);
    return !frame.empty() && rawOwnership->owns(frame);
}

/** Apply only the named fields to an ID3v1 owner through its physical setters. */
inline void apply_id3v1_delta(TagLib::ID3v1::Tag* tag,
                              const TagLib::PropertyMap& delta,
                              Id3v1MutationTracker* id3v1Tracker = nullptr) {
    if (tag == nullptr) return;
    if (id3v1Tracker != nullptr &&
        (delta.contains("COMMENT") || delta.contains("TRACKNUMBER"))) {
        id3v1Tracker->noteCommentOrTrackMutation();
    }
    for (const auto& [rawKey, values] : delta) {
        const TagLib::String key = rawKey.upper();
        const TagLib::String value =
            values.isEmpty() ? TagLib::String() : values.front();
        if (key == "TITLE") tag->setTitle(value);
        else if (key == "ARTIST") tag->setArtist(value);
        else if (key == "ALBUM") tag->setAlbum(value);
        else if (key == "COMMENT") tag->setComment(value);
        else if (key == "GENRE") tag->setGenre(value);
        else if (key == "DATE") {
            bool ok = false;
            const int year = value.toInt(&ok);
            tag->setYear(ok ? static_cast<unsigned int>(year) : 0);
        } else if (key == "TRACKNUMBER") {
            bool ok = false;
            const int track = value.toInt(&ok);
            tag->setTrack(ok ? static_cast<unsigned int>(track) : 0);
        }
    }
}

/**
 * Apply \a delta to ID3v2 by touching only frames whose property keys the
 * delta names. Calling Tag::setProperties on the tag's merged map would
 * compare every frame against the merged projection (e.g. two language COMM
 * frames project to one two-value COMMENT list) and delete the frames that
 * disagree — an unrelated COMPOSER write would destroy multilingual comments.
 */
inline void apply_id3v2_delta(TagLib::ID3v2::Tag* tag,
                              const TagLib::PropertyMap& delta,
                              TagLib::File* file = nullptr,
                              bool typedDate = false)
{
    using namespace TagLib;
    using namespace TagLib::ID3v2;
    if (tag == nullptr) return;

    // A typed date edit supersedes the legacy YEAR property fallback,
    // including a standalone TXXX:YEAR frame. A raw DATE delta never touches
    // an omitted YEAR key.
    if (typedDate && delta.contains("DATE")) {
        remove_id3v2_txxx_key_frames(tag, "YEAR");
    }

    // Route track/disc totals to the physical TRCK/TPOS frame at this owner
    // before the generic per-key frame edit; a total-only write never reaches
    // secondary tags.
    PropertyMap effective = delta;
    fold_id3v2_pair_totals(tag, file, effective);
    if (effective.isEmpty()) return;

    // Mirror Frame::splitProperties using public data only.
    PropertyMap single;
    PropertyMap tipl;
    PropertyMap tmcl;
    const auto& involved = TextIdentificationFrame::involvedPeopleMap();
    for (const auto& [key, values] : effective) {
        if (involved.contains(key)) tipl[key] = values;
        else if (key.startsWith(Frame::instrumentPrefix)) tmcl[key] = values;
        else single[key] = values;
    }

    // An explicit supported write or clear supersedes a physical frame the
    // typed getters cannot read (encrypted/compressed UnknownFrame) for every
    // single-frame destination ID. COMM is description-keyed: only an
    // unreadable frame whose description is provably the targeted one is
    // dropped, never an unidentified encrypted COMM.
    for (const auto& [key, values] : single) {
        const std::string frameId = id3v2_property_frame_id(key, values);
        if (frameId == "COMM") {
            if (key == "COMMENT") {
                const String description;
                drop_unreadable_id3v2_frames(tag, frameId, &description);
            } else if (key.startsWith(Frame::commentPrefix)) {
                const String description =
                    key.substr(Frame::commentPrefix.size());
                drop_unreadable_id3v2_frames(tag, frameId, &description);
            }
            continue;
        }
        drop_unreadable_id3v2_frames(tag, frameId);
    }

    // Never copy tag->frameList(): its List has autoDelete set, so the copy's
    // destructor would delete frames the tag still owns. Hold raw pointers.
    std::vector<Frame*> frames;
    for (auto* frame : tag->frameList()) frames.push_back(frame);

    // TIPL/TMCL frames are edited by pair and never through the single-key
    // loop. A raw UnknownFrame with either ID is deliberately not a
    // TextIdentificationFrame: leave it untouched.
    std::set<Frame*> skip;
    for (auto* frame : frames) {
        if (frame->frameID() == "TIPL" || frame->frameID() == "TMCL")
            skip.insert(frame);
    }

    // TXXX frames are an alternate physical spelling of a grouped key (e.g.
    // TXXX description "PRODUCER" projects to PRODUCER). TagLib's own
    // PropertyMap write removes them for set and clear; collect them before
    // any frame is deleted so the other scans stay valid.
    std::vector<Frame*> txxxToRemove;
    for (auto* frame : frames) {
        auto* user = dynamic_cast<UserTextIdentificationFrame*>(frame);
        if (user == nullptr) continue;
        const String key =
            UserTextIdentificationFrame::txxxToKey(user->description());
        if (tipl.contains(key) || tmcl.contains(key)) {
            skip.insert(frame);
            txxxToRemove.push_back(frame);
        }
    }

    struct GroupFrame {
        TextIdentificationFrame* frame;
        StringList fields;
        bool changed = false;
        bool projectable = false;
    };
    std::set<Frame*> removed;

    const auto& involvedMap = TextIdentificationFrame::involvedPeopleMap();
    auto isKnownTiplRole = [&](const String& role) {
        for (const auto& [_, physical] : involvedMap) {
            if (role.upper() == physical.upper()) return true;
        }
        return false;
    };

    auto apply_group = [&](const PropertyMap& changes, const char* frameId,
                           bool isTipl) {
        if (changes.isEmpty()) return;
        std::vector<GroupFrame> group;
        for (auto* frame : frames) {
            // The TIPL group runs first and may remove an emptied frame; the
            // TMCL group must not dereference it here.
            if (removed.count(frame) != 0) continue;
            if (frame->frameID() != frameId) continue;
            if (auto* text = dynamic_cast<TextIdentificationFrame*>(frame)) {
                const StringList fields = text->fieldList();
                bool projectable = fields.size() % 2 == 0;
                for (unsigned int i = 0; projectable && i < fields.size();
                     i += 2) {
                    projectable = isTipl
                        ? isKnownTiplRole(fields[i])
                        : !fields[i].isEmpty();
                }
                group.push_back({text, fields, false, projectable});
            }
        }

        // Only a PROJECTABLE frame (even pairs of known roles/instruments)
        // is readable through the property API, so only its pairs are
        // matched and edited. Unprojectable/odd frames are left untouched;
        // a new valid frame carries a role no projectable frame holds.
        PropertyMap additions;
        for (const auto& [key, values] : changes) {
            StringList effective;
            for (const String& value : values) {
                if (!value.isEmpty()) effective.append(value);
            }
            const bool clearing = effective.isEmpty();
            const String targetRole = isTipl
                ? involved.value(key)
                : key.substr(Frame::instrumentPrefix.size());
            if (targetRole.isEmpty()) continue;
            const String folded = effective.toString(",");
            bool matched = false;
            for (auto& entry : group) {
                if (!entry.projectable) continue;
                const StringList& fields = entry.fields;
                StringList next;
                const unsigned int pairs = fields.size() / 2;
                bool touched = false;
                for (unsigned int i = 0; i < pairs; ++i) {
                    const String& role = fields[2 * i];
                    if (role.upper() != targetRole.upper()) {
                        next.append(role);
                        next.append(fields[2 * i + 1]);
                        continue;
                    }
                    touched = true;
                    if (clearing) continue;
                    if (!matched) {
                        // Keep the original role spelling; replace only the
                        // value of the first matching pair.
                        next.append(role);
                        next.append(folded);
                        matched = true;
                    }
                }
                if (fields.size() % 2 != 0) next.append(fields.back());
                if (touched) {
                    entry.fields = next;
                    entry.changed = true;
                }
            }
            if (!clearing && !matched) {
                GroupFrame* target = nullptr;
                for (auto& entry : group) {
                    if (entry.projectable) {
                        target = &entry;
                        break;
                    }
                }
                if (target != nullptr) {
                    target->fields.append(targetRole);
                    target->fields.append(folded);
                    target->changed = true;
                } else {
                    additions[key] = effective;
                }
            }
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
        if (!additions.isEmpty()) {
            Frame* created = isTipl
                ? static_cast<Frame*>(
                      TextIdentificationFrame::createTIPLFrame(additions))
                : static_cast<Frame*>(
                      TextIdentificationFrame::createTMCLFrame(additions));
            if (created != nullptr) tag->addFrame(created);
        }
    };
    apply_group(tipl, "TIPL", true);
    apply_group(tmcl, "TMCL", false);
    for (auto* frame : txxxToRemove) tag->removeFrame(frame);

    PropertyMap remaining = single;
    for (auto* frame : frames) {
        // Group frames and removed TXXX alternates are handled above; never
        // dereference them here.
        if (skip.count(frame) != 0) continue;
        const PropertyMap frameProps = frame_properties(frame);
        if (frameProps.isEmpty()) continue;
        bool touched = false;
        for (const auto& [key, _] : frameProps) {
            if (single.contains(key)) {
                touched = true;
                break;
            }
        }
        if (!touched) continue;
        // TagLib consumes a map entry on the first matching frame; a second
        // frame projecting the same key is removed (e.g. two DATE frames).
        if (remaining.contains(frameProps)) {
            remaining.erase(frameProps);
            continue;
        }
        tag->removeFrame(frame);
    }

    for (const auto& [key, values] : remaining) {
        if (values.isEmpty()) continue;
        Frame* created =
            FrameFactory::instance()->createFrameForProperty(key, values);
        if (created != nullptr) tag->addFrame(created);
    }
}

/** Whether \a file is one of the APEv2-owning containers. */
inline bool is_ape_family(TagLib::File* file)
{
    return dynamic_cast<TagLib::APE::File*>(file) != nullptr ||
           dynamic_cast<TagLib::MPC::File*>(file) != nullptr ||
           dynamic_cast<TagLib::WavPack::File*>(file) != nullptr;
}

/**
 * Apply a delta to one APEv2 tag item-by-item. TagLib's properties() merges
 * the physical TRACK and TRACKNUMBER spellings into one TRACKNUMBER list and
 * setProperties() rebuilds every item, losing item flags and collapsing the
 * aliases. Only the named property's physical item(s) change here; every
 * other item and its read-only flag stay untouched.
 */
inline void apply_ape_delta(TagLib::APE::Tag* tag,
                            const TagLib::PropertyMap& delta)
{
    using namespace TagLib;
    if (tag == nullptr) return;
    static constexpr const char* kConversions[][2] = {
        {"TRACKNUMBER", "TRACK"},
        {"DATE", "YEAR"},
        {"ALBUMARTIST", "ALBUM ARTIST"},
        {"DISCNUMBER", "DISC"},
        {"REMIXER", "MIXARTIST"},
        {"RELEASESTATUS", "MUSICBRAINZ_ALBUMSTATUS"},
        {"RELEASETYPE", "MUSICBRAINZ_ALBUMTYPE"},
    };
    for (const auto& [rawKey, values] : delta) {
        const String propertyKey = rawKey.upper();
        String target = propertyKey;
        bool converted = false;
        for (const auto& [usual, ape] : kConversions) {
            if (propertyKey == usual) {
                target = String(ape, String::UTF8);
                converted = true;
                break;
            }
        }
        const String targetUpper = target.upper();
        StringList removeKeys;
        bool canonicalFound = false;
        bool canonicalReadOnly = false;
        bool aliasReadOnly = false;
        for (const auto& [key, item] : tag->itemListMap()) {
            const String upper = key.upper();
            if (upper == targetUpper) {
                canonicalFound = true;
                canonicalReadOnly = item.isReadOnly();
                removeKeys.append(key);
            } else if (converted && upper == propertyKey) {
                aliasReadOnly = item.isReadOnly();
                removeKeys.append(key);
            }
        }
        StringList effective;
        for (const String& value : values) {
            if (!value.isEmpty()) effective.append(value);
        }
        if (effective.isEmpty()) {
            for (const String& key : removeKeys) tag->removeItem(key);
            continue;
        }
        if (!APE::Tag::checkKey(target)) continue;
        for (const String& key : removeKeys) tag->removeItem(key);
        APE::Item item(target, effective);
        item.setReadOnly(canonicalFound ? canonicalReadOnly : aliasReadOnly);
        tag->setItem(target, item);
    }
}

/** Merge \a delta into one tag's own map and replace THAT tag only. */
inline void apply_tag_delta(TagLib::Tag* tag, const TagLib::PropertyMap& delta,
                            TagLib::File* file = nullptr,
                            Id3v1MutationTracker* id3v1Tracker = nullptr,
                            bool typedDate = false)
{
    if (tag == nullptr) return;
    // ID3v2 is a frame list, not a map: apply only the keys the delta names
    // so frames for other keys keep their identity and payload.
    if (auto* id3v2 = dynamic_cast<TagLib::ID3v2::Tag*>(tag)) {
        apply_id3v2_delta(id3v2, delta, file, typedDate);
        return;
    }
    // ID3v1's fixed-width fields must keep their untouched bytes: a whole-map
    // replacement narrows a "19??" year to 19 and drops an out-of-list genre.
    if (auto* id3v1 = dynamic_cast<TagLib::ID3v1::Tag*>(tag)) {
        apply_id3v1_delta(id3v1, delta, id3v1Tracker);
        return;
    }
    // APEv2 items are physical records with flags: edit only the named
    // property's item(s) instead of rebuilding the whole tag.
    if (auto* ape = dynamic_cast<TagLib::APE::Tag*>(tag)) {
        reconcile_ape_pair_totals(ape, delta);
        apply_ape_delta(ape, delta);
        return;
    }
    // Matroska's setProperties() removes and recreates every SimpleTag, which
    // drops language/default-language/target-UID metadata of untouched tags.
    if (auto* matroska = dynamic_cast<TagLib::Matroska::Tag*>(tag)) {
        apply_matroska_delta(matroska, delta);
        return;
    }
    // The tag's own projection, never the file's: values that live in some
    // other union member must not be materialized here, and this tag's
    // described/unsupported shapes must survive.
    TagLib::PropertyMap merged = tag->properties();
    // DATE is canonical; only a typed date write supersedes a legacy YEAR
    // field on an owner that stores fields literally (Xiph). A raw property
    // delta must leave an omitted key untouched.
    if (typedDate && delta.contains("DATE") && !delta.contains("YEAR")) {
        merged.erase("YEAR");
    }
    // Separate-field owners (Xiph comment) keep the number and total as
    // distinct fields, but reconcile an embedded slash denominator.
    reconcile_separate_pair_totals(delta, merged);
    for (const auto& [key, values] : delta) {
        if (values.isEmpty()) merged.erase(key);
        else merged[key] = values;
    }
    tag->setProperties(merged);
}

/** Merge \a delta into the file's own projection (single-tag formats). */
inline void apply_file_delta(TagLib::File* file,
                             const TagLib::PropertyMap& delta,
                             bool typedDate = false)
{
    if (file == nullptr) return;
    TagLib::PropertyMap merged = file->properties();
    if (typedDate && delta.contains("DATE") && !delta.contains("YEAR")) {
        merged.erase("YEAR");
    }
    for (const auto& [key, values] : delta) {
        if (values.isEmpty()) merged.erase(key);
        else merged[key] = values;
    }
    file->setProperties(merged);
}

/**
 * Apply a live PropertyMap DELTA (taglib_live_bridge.h): the named fields
 * change and nothing else does.
 */
inline void apply_live_property_delta(
    TagLib::File* file, const TagLib::PropertyMap& delta,
    Id3v1MutationTracker* id3v1Tracker = nullptr,
    const Id3v2RawOwnership* rawOwnership = nullptr,
    bool typedDate = false)
{
    using namespace property_delta_detail;
    if (file == nullptr || delta.isEmpty()) return;

    // ASF attributes are edited per physical attribute: an unrelated write
    // must preserve the stream/language selectors and multiplicity of every
    // untouched attribute.
    if (auto* asf = dynamic_cast<TagLib::ASF::File*>(file)) {
        taglib_wasm::apply_asf_delta(asf, delta);
        if (rawOwnership != nullptr) {
            for (const auto& [key, _] : delta)
                rawOwnership->noteAcceptedPropertyKey(key.to8Bit(true));
        }
        return;
    }

    const std::vector<TagLib::Tag*> owners = live_property_owners(file);
    if (owners.empty()) {
        apply_file_delta(file, delta, typedDate);
        if (rawOwnership != nullptr) {
            for (const auto& [key, _] : delta)
                rawOwnership->noteAcceptedPropertyKey(key.to8Bit(true));
        }
        return;
    }

    // A typed write/clear to a raw-written ID3v2 frame ID is ignored until the
    // raw frame is removed or the file is saved. Filter before owner routing so
    // a secondary tag cannot receive a same-field edit either.
    TagLib::PropertyMap effective = delta;
    bool suppressed = false;
    for (const auto& [key, values] : delta) {
        if (id3v2_raw_write_blocks_property(file, rawOwnership, key, values)) {
            effective.erase(key);
            suppressed = true;
        }
    }
    if (suppressed && rawOwnership != nullptr) rawOwnership->noteSuppressed();
    if (effective.isEmpty()) return;
    if (rawOwnership != nullptr) rawOwnership->noteApplied();

    std::vector<TagLib::PropertyMap> ownerDeltas(owners.size());
    for (const auto& [key, values] : effective) {
        const bool basic = is_basic_field(key);
        // A hidden numeric TCON projects GENRE as [""]; writing that echo
        // back is not a clear — the frame and ID3v1's genre byte must
        // survive (taglib-yc1x/nvn5).
        if (key == "GENRE" && values.size() == 1 && values.front().isEmpty() &&
            taglib_wasm::id3v2_genre_is_hidden(id3v2_tag_of(file))) {
            continue;
        }
        for (std::size_t index = 0; index < owners.size(); ++index) {
            // Non-basic keys belong to the primary: applying one to a
            // secondary tag fabricates state the read path never had.
            if (!basic && index > 0) break;
            if (owner_omits_entry(owners[index], key, values)) continue;
            ownerDeltas[index][key] = values;
        }
        if (rawOwnership != nullptr)
            rawOwnership->noteAcceptedPropertyKey(key.to8Bit(true));
    }

    for (std::size_t index = 0; index < owners.size(); ++index) {
        if (ownerDeltas[index].isEmpty()) continue;
        apply_tag_delta(owners[index], ownerDeltas[index], file, id3v1Tracker,
                        typedDate);
    }
}

} // namespace taglib_wasm

#endif // TAGLIB_LIVE_PROPERTY_DELTA_H
