#ifndef TAGLIB_PICTURES_H
#define TAGLIB_PICTURES_H

#include "core/taglib_core.h"
#include <mpack/mpack.h>

#ifdef __cplusplus

#include <span>

namespace TagLib { class File; }

uint32_t count_pictures(TagLib::File* file);
void encode_pictures(mpack_writer_t* writer, TagLib::File* file);
// \a changed, if given, tells whether the write changed the file
// (taglib_wasm::set_pictures); an add or a replace always does.
tl_error_code apply_pictures_from_msgpack(
    TagLib::File* file, std::span<const uint8_t> data, bool* changed = nullptr);

#endif

#endif // TAGLIB_PICTURES_H
