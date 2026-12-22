/**
 * @fileoverview The stream TagLib reads a file through, whatever holds its bytes.
 *
 * THE TAGLIB BEHAVIOR. An ID3v2 header can flag a footer: 10 bytes behind the tag
 * that the tag's size does not count. TagLib counts them wherever a header flags
 * them (id3v2header.cpp, completeTagSize) and does not look whether they are there.
 * Where they are not, it takes the first 10 bytes of audio for a part of the tag, or
 * the header of the next one: a save deletes them, a FLAC file's marker is not found,
 * and the length of the audio is read from the wrong place (taglib-mfmy.90).
 *
 * TagLib, and TagLib-Wasm, read the header of a tag as a block of its own. Such a
 * read gives the header without the flag where the footer is not there, so all that
 * is worked out from it is right. The bytes of the file stay as they are, and every
 * other read gives them as they are.
 *
 * DELETE this class when tests/id3v2-several-tags.test.ts ("whatever stands for the
 * flagged footer") passes without it.
 */
#pragma once

#include <tbytevector.h>
#include <tiostream.h>

#include "../taglib_id3v2_layout.h"

namespace taglib_wasm {

class LiveStream : public TagLib::IOStream {
public:
    TagLib::ByteVector readBlock(size_t length) final {
        using namespace id3v2_layout;
        const TagLib::offset_t at = tell();
        TagLib::ByteVector data = read(length);
        if (length != TagLib::ID3v2::Header::size() || !flags_footer(data)) return data;
        const TagLib::offset_t next = tell();
        seek(at + length + TagLib::ID3v2::Header(data).tagSize());
        if (!footer_follows(data, read(kBehindFrames))) {
            data[5] = static_cast<char>(data[5] & ~kFooter);
        }
        seek(next);
        return data;
    }

protected:
    /** The next \a length bytes, as they are. */
    virtual TagLib::ByteVector read(size_t length) = 0;
};

}  // namespace taglib_wasm
