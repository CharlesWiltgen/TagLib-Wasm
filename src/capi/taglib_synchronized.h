#ifndef TAGLIB_SYNCHRONIZED_H
#define TAGLIB_SYNCHRONIZED_H

#include "core/taglib_core.h"
#include "taglib_id3v2_raw_ownership.h"
#include <mpack/mpack.h>

#ifdef __cplusplus

#include <cstdint>
#include <span>

namespace TagLib { class File; }

uint32_t count_synchronized_keys(TagLib::File* file);
void encode_synchronized_keys(mpack_writer_t* writer, TagLib::File* file);
tl_error_code apply_synchronized_from_msgpack(
    TagLib::File* file, std::span<const uint8_t> data,
    const taglib_wasm::Id3v2RawOwnership* rawOwnership = nullptr);

#endif

#endif // TAGLIB_SYNCHRONIZED_H
