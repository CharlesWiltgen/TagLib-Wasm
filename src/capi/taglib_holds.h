/**
 * @fileoverview What a file holds that no getter can tell, shared by both
 * backends (taglib-mfmy.66).
 *
 * A removal that finds nothing is no edit, and the save then writes nothing. The
 * TypeScript layer decides that. A getter shows only what TagLib could read, while
 * a removal also takes what it could not: an encrypted picture, a rating such as
 * "3/5". So it asks here.
 */
#ifndef TAGLIB_HOLDS_H
#define TAGLIB_HOLDS_H

#include "taglib_pictures_support.h"
#include "taglib_rating_core.h"
#include "taglib_wav_file.h"

#include <flacfile.h>
#include <mp4file.h>
#include <mp4tag.h>
#include <tfile.h>
#include <wavfile.h>

#include <string>

namespace taglib_wasm {

/**
 * Broadcast data of a WAV or FLAC \a file. An empty chunk, and iXML that is no
 * valid text, read as nothing; TagLib still says that they are there.
 */
template <typename Format>
inline bool holds_broadcast(const Format* file, bool ixml) {
    if (file == nullptr) return false;
    return ixml ? file->hasiXMLData() || !file->iXMLData().isEmpty()
                : file->hasBEXTData() || !file->BEXTData().isEmpty();
}

/**
 * Whether \a file holds \a what: "pictures", "ratings", "bext", "ixml",
 * "otherComments" (a FLAC's behind the first, or a WAV's INFO text that no read shows) or
 * "mp4:" and the name of an MP4 atom.
 */
inline bool file_holds(TagLib::File* file, const std::string& what) {
    if (file == nullptr) return false;
    if (what == "pictures") return holds_pictures(file);
    if (what == "ratings") return holds_ratings(file);
    if (what == "otherComments") {
        const auto* flac = dynamic_cast<const FlacFile*>(file);
        const auto* wav = dynamic_cast<const WavFile*>(file);
        return (flac != nullptr && flac->holds_other_comments()) ||
               (wav != nullptr && wav->holds_unread_info());
    }
    if (what == "bext" || what == "ixml") {
        const bool ixml = what == "ixml";
        return holds_broadcast(
                   dynamic_cast<const TagLib::RIFF::WAV::File*>(file), ixml) ||
               holds_broadcast(dynamic_cast<const TagLib::FLAC::File*>(file), ixml);
    }
    const auto* mp4 = dynamic_cast<const TagLib::MP4::File*>(file);
    return what.starts_with("mp4:") && mp4 != nullptr && mp4->tag() != nullptr &&
           mp4->tag()->contains(TagLib::String(what.substr(4), TagLib::String::UTF8));
}

}  // namespace taglib_wasm

#endif  // TAGLIB_HOLDS_H
