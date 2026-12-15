#ifndef TAGLIB_PICTURES_H
#define TAGLIB_PICTURES_H

#include "core/taglib_core.h"
#include "taglib_id3v2_raw_ownership.h"
#include <mpack/mpack.h>

#ifdef __cplusplus

#include <span>

namespace TagLib { class File; }

uint32_t count_pictures(const TagLib::File* file);
void encode_pictures(mpack_writer_t* writer, TagLib::File* file);
tl_error_code apply_pictures_from_msgpack(
    TagLib::File* file, std::span<const uint8_t> data,
    const taglib_wasm::Id3v2RawOwnership* rawOwnership = nullptr);

#endif

#endif // TAGLIB_PICTURES_H
