/**
 * @fileoverview One native file-class selection routine for both bindings.
 *
 * Content detection runs first over an extension-neutral stream (the caller
 * passes an IOStream whose name() is empty), so a mislabeled extension never
 * selects the writer ahead of recognizable content. The filename is consulted
 * only when content is inconclusive. The custom detector is restricted to
 * formats TagLib has no content detector for (tracker modules), with the
 * speculative ID3-prefix fallback kept strictly after every validated
 * container signature.
 */
#ifndef TAGLIB_SELECT_H
#define TAGLIB_SELECT_H

#include "core/taglib_core.h"

#include <cstddef>
#include <cstdint>
#include <memory>

namespace TagLib {
class FileRef;
class IOStream;
}  // namespace TagLib

namespace taglib_wasm {

/**
 * Select and parse the native TagLib file class for \a stream. \a filename_hint
 * is optional and used only when content detection is inconclusive. Returns
 * null when no valid file can be constructed; the caller keeps ownership of
 * \a stream.
 */
std::unique_ptr<TagLib::FileRef> select_file(TagLib::IOStream* stream,
                                             const char* filename_hint);

}  // namespace taglib_wasm

#endif  // TAGLIB_SELECT_H
