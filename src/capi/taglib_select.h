/**
 * @fileoverview One native file-class selection routine for both bindings.
 *
 * Content detection is TagLib's own: TagLib::FileRef's detectByContent runs
 * over the stream as-is (the wrapper's streams carry no filename, so FileRef
 * skips its extension step). Tracker modules are the only classes TagLib has
 * no content detector for: they are recognized by the filename hint's
 * extension.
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

/** A parsed selection and the native class that owns it. */
struct SelectedFile {
    std::unique_ptr<TagLib::FileRef> ref;
    tl_format format = TL_FORMAT_AUTO;
};

/**
 * Select and parse the native TagLib file class for \a stream. \a filename_hint
 * is optional and used only when content detection is inconclusive. Returns an
 * empty result when no valid file can be constructed; the caller keeps
 * ownership of \a stream.
 */
SelectedFile select_file(TagLib::IOStream* stream, const char* filename_hint);

/**
 * Reparse \a stream with the established native class \a format. A metadata
 * edit must keep the parser that owns the writer: selection is not re-run over
 * the rendered bytes.
 */
std::unique_ptr<TagLib::FileRef> reselect_file(TagLib::IOStream* stream,
                                               tl_format format);

}  // namespace taglib_wasm

#endif  // TAGLIB_SELECT_H
