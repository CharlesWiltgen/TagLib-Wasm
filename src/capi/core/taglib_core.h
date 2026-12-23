// TagLib-Wasm Core Types and Definitions
// Provides core types, memory management, and error handling
#ifndef TAGLIB_CORE_H
#define TAGLIB_CORE_H

#include <stdint.h>
#include <stddef.h>
#include <stdbool.h>

#ifdef __cplusplus
extern "C" {
#endif

// API version
#define TAGLIB_WASM_API_VERSION 3

// Error codes, each with one meaning; src/runtime/native-error.ts has the public
// error of each (ADR-011).
typedef enum {
    TL_SUCCESS = 0,
    // Our own mistake: a null pointer, a malformed payload, a failed encoding.
    TL_ERROR_INTERNAL = -1,
    // The content is no audio that TagLib can read.
    TL_ERROR_NOT_AUDIO = -2,
    TL_ERROR_OUT_OF_MEMORY = -3,
    // The file could not be read; the WASI host has the error of the system.
    TL_ERROR_READ_FAILED = -4,
    // Part of the file may have been written.
    TL_ERROR_SAVE_FAILED = -5,
    // The format of the file does not have what was asked for.
    TL_ERROR_WRONG_FORMAT = -6,
    // The payload is well-formed, but the file cannot take a value of it.
    TL_ERROR_INVALID_VALUE = -7,
    TL_ERROR_AMBIGUOUS_FORMAT = -8,
    // Nothing was written.
    TL_ERROR_SAVE_REFUSED = -9,
    // A failed save dropped the parsed file, or the handle was disposed of.
    TL_ERROR_DEAD_HANDLE = -10
} tl_error_code;

// Format hint for optimized paths
typedef enum {
    TL_FORMAT_AUTO = 0,
    TL_FORMAT_MP3,
    TL_FORMAT_FLAC,
    TL_FORMAT_M4A,
    TL_FORMAT_OGG,
    TL_FORMAT_WAV,
    TL_FORMAT_APE,
    TL_FORMAT_WV,
    TL_FORMAT_OPUS,
    TL_FORMAT_AIFF,
    TL_FORMAT_ASF,
    TL_FORMAT_DSF,
    TL_FORMAT_DSDIFF,
    TL_FORMAT_MPC,
    TL_FORMAT_TTA,
    TL_FORMAT_SHN,
    TL_FORMAT_MOD,
    TL_FORMAT_S3M,
    TL_FORMAT_IT,
    TL_FORMAT_XM,
    TL_FORMAT_OGG_FLAC,
    TL_FORMAT_SPEEX,
    TL_FORMAT_MATROSKA
} tl_format;

// Global memory management
void* tl_malloc(size_t size);
void tl_free(void* ptr);

// Error handling: the code, and what it does not say itself (null for nothing)
const char* tl_get_last_error(void);
int tl_get_last_error_code(void);
void tl_clear_error(void);

// Version and capability detection
const char* tl_version(void);
int tl_api_version(void);
bool tl_has_capability(const char* capability);

#ifdef __cplusplus
}

#include <exception>
#include <new>

namespace taglib_wasm {

/** The code of a caught exception: `otherwise`, unless memory ran out. */
inline tl_error_code exception_code(const std::exception& error,
                                    tl_error_code otherwise) {
    return dynamic_cast<const std::bad_alloc*>(&error) != nullptr
               ? TL_ERROR_OUT_OF_MEMORY
               : otherwise;
}

} // namespace taglib_wasm
#endif

#endif // TAGLIB_CORE_H
