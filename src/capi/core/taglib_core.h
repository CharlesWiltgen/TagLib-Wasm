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

// Error codes
typedef enum {
    TL_SUCCESS = 0,
    TL_ERROR_INVALID_INPUT = -1,
    TL_ERROR_UNSUPPORTED_FORMAT = -2,
    TL_ERROR_MEMORY_ALLOCATION = -3,
    TL_ERROR_IO_READ = -4,
    TL_ERROR_IO_WRITE = -5,
    TL_ERROR_PARSE_FAILED = -6,
    TL_ERROR_SERIALIZE_FAILED = -7,
    TL_ERROR_AMBIGUOUS_FORMAT = -8,
    TL_ERROR_SAVE_REFUSED = -9,
    TL_ERROR_NOT_IMPLEMENTED = -99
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

// Error handling
const char* tl_get_last_error(void);
int tl_get_last_error_code(void);
void tl_clear_error(void);

// Version and capability detection
const char* tl_version(void);
int tl_api_version(void);
bool tl_has_capability(const char* capability);

#ifdef __cplusplus
}
#endif

#endif // TAGLIB_CORE_H