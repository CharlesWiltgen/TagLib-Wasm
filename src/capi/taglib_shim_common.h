/**
 * @fileoverview Shared declarations for the WASI C++ shim.
 *
 * Split out of taglib_shim.cpp (taglib-1zc.b6d): the buffer-mode file factory
 * is used by both the read and write halves.
 */
#ifndef TAGLIB_SHIM_COMMON_H
#define TAGLIB_SHIM_COMMON_H

#include <tfile.h>
#include <tiostream.h>

#include "core/taglib_core.h"

/** Construct the TagLib file class for a detected format over a stream. */
TagLib::File* create_file_for_format(tl_format format, TagLib::IOStream* stream);

#endif // TAGLIB_SHIM_COMMON_H
