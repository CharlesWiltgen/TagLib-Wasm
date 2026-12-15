/**
 * @fileoverview Save support for the live TagLib handle.
 *
 * A save calls TagLib's own File::save() (or, for MPEG, the TagLib save mask
 * selected by SaveOptions) and reparses the rendered bytes so the handle
 * reflects what a reopen would read. No preservation passes or refusals are
 * layered on top: TagLib's save semantics are the library's save semantics.
 */
#pragma once

#include <fileref.h>
#include <mpegfile.h>
#include <tfile.h>

#include <memory>
#include <typeinfo>

namespace taglib_live {

/** Save controls (MP3/ID3 only; ignored by every other format). */
struct SaveOptions {
    int id3v2Version = 4;   // 3 or 4
    int id3v1Mode = 0;      // 0=write, 1=keep, 2=remove
    bool explicitVersion = false;
    bool explicitId3v1 = false;

    bool explicitAny() const { return explicitVersion || explicitId3v1; }
};

enum class LiveSaveStatus {
    Saved,
    Failed,
};

struct LiveSaveOutcome {
    LiveSaveStatus status = LiveSaveStatus::Failed;
};

/** Save through TagLib, mapping SaveOptions onto MPEG::File::save(). */
inline bool save_with_options(TagLib::FileRef& ref, const SaveOptions& options) {
    TagLib::File* file = ref.file();
    if (file == nullptr) return false;
    auto* mpeg = dynamic_cast<TagLib::MPEG::File*>(file);
    if (mpeg == nullptr) return ref.save();

    const bool defaults = options.id3v2Version == 4 &&
                          options.id3v1Mode == 0 && !options.explicitAny();
    if (defaults) return ref.save();

    const auto version = options.id3v2Version == 3 ? TagLib::ID3v2::v3
                                                   : TagLib::ID3v2::v4;
    if (options.id3v1Mode == 2) {
        mpeg->strip(TagLib::MPEG::File::ID3v1);
        return mpeg->save(TagLib::MPEG::File::ID3v2,
                          TagLib::File::StripNone, version,
                          TagLib::File::Duplicate);
    }
    if (options.id3v1Mode == 1) {
        return mpeg->save(TagLib::MPEG::File::ID3v2,
                          TagLib::File::StripNone, version,
                          TagLib::File::Duplicate);
    }
    return mpeg->save(TagLib::MPEG::File::AllTags,
                      TagLib::File::StripOthers, version,
                      TagLib::File::Duplicate);
}

/**
 * Save \a ref and reparse the rendered bytes through \a reparse.
 */
template <typename Reparse>
inline LiveSaveOutcome save_live_file(std::unique_ptr<TagLib::FileRef>& ref,
                                      const SaveOptions& options,
                                      Reparse&& reparse) {
    LiveSaveOutcome outcome;
    if (ref == nullptr) return outcome;
    TagLib::File* established = ref->file();
    if (established == nullptr) return outcome;
    const std::type_info& establishedClass = typeid(*established);
    if (!save_with_options(*ref, options)) return outcome;
    if (!reparse()) return outcome;
    if (ref == nullptr) return outcome;
    TagLib::File* reparsed = ref->file();
    if (reparsed == nullptr || !reparsed->isValid()) return outcome;
    // A metadata edit must never change the native class that owns the
    // writer: an ambiguous reparse is a failed save, not a silent switch.
    if (typeid(*reparsed) != establishedClass) return outcome;
    outcome.status = LiveSaveStatus::Saved;
    return outcome;
}

}  // namespace taglib_live
