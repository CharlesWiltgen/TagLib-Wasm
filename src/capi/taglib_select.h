/**
 * @fileoverview One native file-class selection routine for both bindings.
 *
 * Content decides by weighing evidence (owner decision D1), using TagLib's own
 * probes and parsers: anchored container magic and self-validating tracker
 * parses first, then a MOD whose signature names a tracker and whose patterns
 * fit, then TagLib's unanchored probes. The filename hint breaks a tie and is
 * the fallback when content carries no evidence. A nameless tie is reported,
 * never settled by a fixed preference.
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
 * is optional: its extension breaks a tie among anchored content evidence,
 * outranks weaker evidence, and is the fallback when content has none. Returns an
 * empty result when no valid file can be constructed; the caller keeps
 * ownership of \a stream.
 */
SelectedFile select_file(TagLib::IOStream* stream, const char* filename_hint);

/**
 * Why the last select_file call selected nothing because the content is a
 * valid file of several formats and no filename broke the tie (owner decision
 * D1), or "" when it was not a tie. The message names the formats and the
 * `{ name, data }` remedy; the bindings report it as a typed error.
 */
const char* last_selection_ambiguity();

/** Forget the last tie, before an open that may fail ahead of selection. */
void reset_selection_ambiguity();

/**
 * Reparse \a stream with the established native class \a format. A metadata
 * edit must keep the parser that owns the writer: selection is not re-run over
 * the rendered bytes.
 */
std::unique_ptr<TagLib::FileRef> reselect_file(TagLib::IOStream* stream,
                                               tl_format format);

}  // namespace taglib_wasm

#endif  // TAGLIB_SELECT_H
