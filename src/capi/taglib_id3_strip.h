#ifndef TAGLIB_ID3_STRIP_H
#define TAGLIB_ID3_STRIP_H

#include <mpack/mpack.h>

#ifdef __cplusplus

namespace TagLib { class File; }

// Returns 1 if the file is a FLAC with any ID3v1/v2 tag attached, else 0.
// Used to size the top-level msgpack map for read output.
uint32_t count_id3_strip_keys(TagLib::File* file);

// Emits "id3Tags": { "v1": bool, "v2": bool } when the file is a FLAC with
// any ID3 tag attached to the live in-memory object (a pending strip() is
// reflected immediately). No-op otherwise.
void encode_id3_strip(mpack_writer_t* writer, TagLib::File* file);

#endif

#endif // TAGLIB_ID3_STRIP_H
