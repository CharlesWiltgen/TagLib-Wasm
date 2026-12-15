#ifndef TAGLIB_RATINGS_H
#define TAGLIB_RATINGS_H

#include "core/taglib_core.h"
#include <mpack/mpack.h>

#ifdef __cplusplus

#include <span>

namespace TagLib { class File; }

uint32_t count_ratings(TagLib::File* file);
void encode_ratings(mpack_writer_t* writer, TagLib::File* file);
tl_error_code apply_ratings_from_msgpack(
    TagLib::File* file, std::span<const uint8_t> data);

#endif

#endif // TAGLIB_RATINGS_H
