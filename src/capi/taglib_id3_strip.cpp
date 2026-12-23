#include "taglib_id3_strip.h"

#include <tfile.h>
#include <flac/flacfile.h>
#include <mpack/mpack.h>

namespace {

TagLib::FLAC::File* as_flac(TagLib::File* file) {
    return dynamic_cast<TagLib::FLAC::File*>(file);
}

/**
 * The in-memory tag pointers, not the on-disk location flags: a pending
 * strip() clears the pointers immediately while hasID3v1Tag()/hasID3v2Tag()
 * still report the locations until save() runs.
 */
bool has_any_id3(TagLib::FLAC::File* flac) {
    return flac->ID3v1Tag() != nullptr || flac->ID3v2Tag() != nullptr;
}

} // namespace

uint32_t count_id3_strip_keys(TagLib::File* file) {
    auto* flac = as_flac(file);
    if (!flac) return 0;
    return has_any_id3(flac) ? 1 : 0;
}

void encode_id3_strip(mpack_writer_t* writer, TagLib::File* file) {
    auto* flac = as_flac(file);
    if (!flac || !has_any_id3(flac)) return;
    mpack_write_cstr(writer, "id3Tags");
    mpack_start_map(writer, 2);
    mpack_write_cstr(writer, "v1");
    mpack_write_bool(writer, flac->ID3v1Tag() != nullptr);
    mpack_write_cstr(writer, "v2");
    mpack_write_bool(writer, flac->ID3v2Tag() != nullptr);
    mpack_finish_map(writer);
}
