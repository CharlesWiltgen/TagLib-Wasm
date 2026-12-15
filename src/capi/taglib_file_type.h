/**
 * @fileoverview One canonical native file-type projection for both bindings.
 *
 * Both the Embind handle and the WASI live projection report the file type of
 * the established TagLib file object through this routine, so the backends
 * cannot drift in their declared FileType spelling (including the MPEG/ADTS
 * distinction).
 */
#ifndef TAGLIB_FILE_TYPE_H
#define TAGLIB_FILE_TYPE_H

namespace TagLib {
class File;
}

namespace taglib_wasm {

/** Canonical declared FileType for the established native file object. */
const char* native_file_type(const TagLib::File* file);

}  // namespace taglib_wasm

#endif  // TAGLIB_FILE_TYPE_H
