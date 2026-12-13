/**
 * @fileoverview Pure C Boundary - WASI API Exports
 * 
 * Pure C implementation with no exceptions or RTTI.
 * Calls into C++ shim for TagLib operations.
 */

#include "taglib_shim.h"
#include "core/taglib_core.h" 
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

// Forward declarations
uint8_t* tl_read_tags_ex(const char* path, const uint8_t* buf, size_t len,
                         tl_format format, size_t* out_size);

// External error handling (from taglib_error.cpp, compiled as C++)
extern void tl_set_error(tl_error_code code, const char* message);
extern void tl_clear_error(void);

// Main read function with MessagePack
uint8_t* tl_read_tags(const char* path, const uint8_t* buf, size_t len, 
                      size_t* out_size) {
    return tl_read_tags_ex(path, buf, len, TL_FORMAT_AUTO, out_size);
}

// Extended read with format hint
uint8_t* tl_read_tags_ex(const char* path, const uint8_t* buf, size_t len,
                         tl_format format, size_t* out_size) {
    tl_clear_error();
    
    if (!out_size) {
        tl_set_error(TL_ERROR_INVALID_INPUT, "out_size cannot be NULL");
        return NULL;
    }
    
    *out_size = 0;
    
    uint8_t* result = NULL;
    tl_error_code status = taglib_read_shim(path, buf, len, format, &result, out_size);
    
    if (status != TL_SUCCESS) {
        const char* error_msg = "Failed to read tags";
        switch (status) {
            case TL_ERROR_INVALID_INPUT:
                error_msg = "Invalid input parameters";
                break;
            case TL_ERROR_IO_READ:
                error_msg = "Failed to open file for reading";
                break;
            case TL_ERROR_UNSUPPORTED_FORMAT:
                error_msg = "Unsupported audio format";
                break;
            case TL_ERROR_PARSE_FAILED:
                error_msg = "Failed to parse audio file";
                break;
            case TL_ERROR_MEMORY_ALLOCATION:
                error_msg = "Memory allocation failed";
                break;
            case TL_ERROR_SERIALIZE_FAILED:
                error_msg = "Failed to serialize tag data";
                break;
            case TL_ERROR_AMBIGUOUS_VALUE:
                error_msg = "Ambiguous numeric pair write";
                break;
            default:
                error_msg = "Unknown error occurred";
                break;
        }
        tl_set_error(status, error_msg);
        *out_size = 0;
        return NULL;
    }
    
    return result;
}

// Raw ID3v2 frame read (MP3 only). Returns msgpack [{id, data, flags}].
uint8_t* tl_read_id3v2_frames(const char* path, const uint8_t* buf,
                              size_t len, const char* id,
                              size_t* out_size) {
    tl_clear_error();

    if (!out_size) {
        tl_set_error(TL_ERROR_INVALID_INPUT, "out_size cannot be NULL");
        return NULL;
    }
    *out_size = 0;

    uint8_t* result = NULL;
    tl_error_code status =
        taglib_read_id3v2_frames_shim(path, buf, len, id, &result, out_size);

    if (status != TL_SUCCESS) {
        const char* error_msg = "Failed to read ID3v2 frames";
        if (status == TL_ERROR_UNSUPPORTED_FORMAT) {
            error_msg = "Raw ID3v2 frames are only supported for MP3 files";
        } else if (status == TL_ERROR_IO_READ) {
            error_msg = "Failed to open file for reading ID3v2 frames";
        } else if (status == TL_ERROR_PARSE_FAILED) {
            error_msg = "Failed to parse audio file for ID3v2 frames";
        }
        tl_set_error(status, error_msg);
        *out_size = 0;
        return NULL;
    }

    return result;
}

// Write tags implementation
int tl_write_tags(const char* path, const uint8_t* buf, size_t len,
                  const uint8_t* tags_data, size_t tags_size,
                  uint8_t** out_buf, size_t* out_size) {
    tl_clear_error();
    
    if (!tags_data || tags_size == 0) {
        tl_set_error(TL_ERROR_INVALID_INPUT, "No tag data provided");
        return TL_ERROR_INVALID_INPUT;
    }
    
    // Pass raw msgpack bytes to C++ shim for decoding via PropertyMap
    uint8_t* result_buf = NULL;
    size_t result_size = 0;
    tl_error_code status = taglib_write_shim(path, buf, len,
                                             tags_data, tags_size,
                                             &result_buf, &result_size);

    if (status != TL_SUCCESS) {
        const char* error_msg = "Failed to write tags";
        switch (status) {
            case TL_ERROR_INVALID_INPUT:
                error_msg = "Invalid input for writing";
                break;
            case TL_ERROR_IO_WRITE:
                error_msg = "Failed to write tags to file";
                break;
            case TL_ERROR_UNSUPPORTED_FORMAT:
                error_msg = "Unsupported format for writing";
                break;
            case TL_ERROR_PARSE_FAILED:
                error_msg = "Failed to access tags for writing";
                break;
            case TL_ERROR_MEMORY_ALLOCATION:
                error_msg = "Memory allocation failed during write";
                break;
            default:
                error_msg = "Unknown error during write";
                break;
        }
        tl_set_error(status, error_msg);
        return status;
    }

    if (out_buf) *out_buf = result_buf;
    if (out_size) *out_size = result_size;

    return TL_SUCCESS;
}

// Forward declaration for recursive call after ID3 skip
static tl_format detect_format_at(const uint8_t* buf, size_t len);

// Pair validation capability, answered by the SAME native detector the open
// path uses: 0 = separate-field owner (no intrinsic pair rejection), 1 = MP4
// (atom grammar/multiplicity), 2 = a folding primary ID3v2 owner. The JS
// adapters query this instead of classifying formats by string (plan §C:
// "do not add another format classifier in TypeScript").
#define TAGLIB_PAIR_VALIDATION_SEPARATE 0
#define TAGLIB_PAIR_VALIDATION_MP4 1
#define TAGLIB_PAIR_VALIDATION_FOLDING 2

int tl_pair_validation_kind(const char* path, const uint8_t* buf, size_t len) {
    uint8_t header[4096];
    const uint8_t* data = buf;
    size_t size = len;
    if ((!data || size == 0) && path && path[0] != '\0') {
        FILE* file = fopen(path, "rb");
        if (!file) return -1;
        size = fread(header, 1, sizeof header, file);
        fclose(file);
        data = header;
    }
    if (!data) return -1;
    switch (tl_detect_format(data, size)) {
    case TL_FORMAT_M4A:
        return TAGLIB_PAIR_VALIDATION_MP4;
    case TL_FORMAT_MP3:
    case TL_FORMAT_TTA:
    case TL_FORMAT_DSF:
    case TL_FORMAT_DSDIFF:
        return TAGLIB_PAIR_VALIDATION_FOLDING;
    default:
        return TAGLIB_PAIR_VALIDATION_SEPARATE;
    }
}

// Format detection
tl_format tl_detect_format(const uint8_t* buf, size_t len) {
    if (len < 12) return TL_FORMAT_AUTO;

    // ID3v2 header: skip past it to detect the actual audio format.
    // Many formats (MP3, FLAC, TTA, AIFF) can be prepended with ID3 tags.
    if (buf[0] == 'I' && buf[1] == 'D' && buf[2] == '3' && len >= 10) {
        uint32_t id3_size = ((uint32_t)(buf[6] & 0x7F) << 21) |
                            ((uint32_t)(buf[7] & 0x7F) << 14) |
                            ((uint32_t)(buf[8] & 0x7F) << 7) |
                            ((uint32_t)(buf[9] & 0x7F));
        uint32_t offset = 10 + id3_size;
        if (buf[5] & 0x10) offset += 10;
        if (offset + 12 <= len) {
            tl_format inner = detect_format_at(buf + offset, len - offset);
            if (inner != TL_FORMAT_AUTO) return inner;
        }
        return TL_FORMAT_MP3;
    }

    return detect_format_at(buf, len);
}

static tl_format detect_format_at(const uint8_t* buf, size_t len) {
    if (len < 4) return TL_FORMAT_AUTO;

    // MPEG sync word
    if (buf[0] == 0xFF && (buf[1] & 0xE0) == 0xE0) {
        return TL_FORMAT_MP3;
    }

    // FLAC: "fLaC" signature
    if (memcmp(buf, "fLaC", 4) == 0) {
        return TL_FORMAT_FLAC;
    }

    // M4A/MP4: "ftyp" at offset 4
    if (len > 8 && memcmp(buf + 4, "ftyp", 4) == 0) {
        return TL_FORMAT_M4A;
    }

    // OGG: "OggS" signature (could be Vorbis, Opus, FLAC, or Speex)
    if (memcmp(buf, "OggS", 4) == 0) {
        for (size_t i = 0; i + 8 < len && i < 200; i++) {
            if (memcmp(buf + i, "OpusHead", 8) == 0) {
                return TL_FORMAT_OPUS;
            }
            if (i + 9 < len && memcmp(buf + i, "\x7f" "FLAC", 5) == 0) {
                return TL_FORMAT_OGG_FLAC;
            }
            if (i + 8 < len && memcmp(buf + i, "Speex   ", 8) == 0) {
                return TL_FORMAT_SPEEX;
            }
        }
        return TL_FORMAT_OGG;
    }

    // WAV: "RIFF" and "WAVE"
    if (len > 12 && memcmp(buf, "RIFF", 4) == 0 && memcmp(buf + 8, "WAVE", 4) == 0) {
        return TL_FORMAT_WAV;
    }

    // AIFF: "FORM" + "AIFF" or "AIFC" at offset 8
    if (memcmp(buf, "FORM", 4) == 0 &&
        (memcmp(buf + 8, "AIFF", 4) == 0 || memcmp(buf + 8, "AIFC", 4) == 0)) {
        return TL_FORMAT_AIFF;
    }

    // ASF/WMA: ASF header GUID (30 26 B2 75 8E 66 CF 11)
    if (len >= 16 &&
        buf[0] == 0x30 && buf[1] == 0x26 && buf[2] == 0xB2 && buf[3] == 0x75 &&
        buf[4] == 0x8E && buf[5] == 0x66 && buf[6] == 0xCF && buf[7] == 0x11) {
        return TL_FORMAT_ASF;
    }

    // DSF: "DSD " signature
    if (memcmp(buf, "DSD ", 4) == 0) {
        return TL_FORMAT_DSF;
    }

    // DSDIFF: "FRM8" + "DSD " at offset 12
    if (len >= 16 && memcmp(buf, "FRM8", 4) == 0 && memcmp(buf + 12, "DSD ", 4) == 0) {
        return TL_FORMAT_DSDIFF;
    }

    // APE (Monkey's Audio): "MAC " signature
    if (memcmp(buf, "MAC ", 4) == 0) {
        return TL_FORMAT_APE;
    }

    // WavPack: "wvpk" signature
    if (memcmp(buf, "wvpk", 4) == 0) {
        return TL_FORMAT_WV;
    }

    // MPC: "MP+" (SV7) or "MPCK" (SV8) signature
    if (memcmp(buf, "MP+", 3) == 0 || memcmp(buf, "MPCK", 4) == 0) {
        return TL_FORMAT_MPC;
    }

    // TrueAudio: "TTA1" signature
    if (memcmp(buf, "TTA1", 4) == 0) {
        return TL_FORMAT_TTA;
    }

    // Shorten: "ajkg" signature
    if (memcmp(buf, "ajkg", 4) == 0) {
        return TL_FORMAT_SHN;
    }

    // Matroska/WebM: EBML signature (0x1A 0x45 0xDF 0xA3)
    if (buf[0] == 0x1A && buf[1] == 0x45 && buf[2] == 0xDF && buf[3] == 0xA3) {
        return TL_FORMAT_MATROSKA;
    }

    // IT (Impulse Tracker): "IMPM" signature
    if (memcmp(buf, "IMPM", 4) == 0) {
        return TL_FORMAT_IT;
    }

    // XM (Extended Module): "Extended Module:" signature
    if (len >= 17 && memcmp(buf, "Extended Module:", 16) == 0) {
        return TL_FORMAT_XM;
    }

    // S3M (Scream Tracker): "SCRM" signature at offset 44
    if (len >= 48 && memcmp(buf + 44, "SCRM", 4) == 0) {
        return TL_FORMAT_S3M;
    }

    // MOD: Check for M.K./M!K!/FLT4/FLT8/4CHN/6CHN/8CHN at offset 1080
    if (len >= 1084) {
        const uint8_t* sig = buf + 1080;
        if (memcmp(sig, "M.K.", 4) == 0 || memcmp(sig, "M!K!", 4) == 0 ||
            memcmp(sig, "FLT4", 4) == 0 || memcmp(sig, "FLT8", 4) == 0 ||
            memcmp(sig, "4CHN", 4) == 0 || memcmp(sig, "6CHN", 4) == 0 ||
            memcmp(sig, "8CHN", 4) == 0) {
            return TL_FORMAT_MOD;
        }
    }

    return TL_FORMAT_AUTO;
}

// Format name
const char* tl_format_name(tl_format format) {
    switch (format) {
        case TL_FORMAT_MP3: return "MP3";
        case TL_FORMAT_FLAC: return "FLAC";
        case TL_FORMAT_M4A: return "M4A/MP4";
        case TL_FORMAT_OGG: return "Ogg Vorbis";
        case TL_FORMAT_WAV: return "WAV";
        case TL_FORMAT_APE: return "Monkey's Audio";
        case TL_FORMAT_WV: return "WavPack";
        case TL_FORMAT_OPUS: return "Opus";
        case TL_FORMAT_AIFF: return "AIFF";
        case TL_FORMAT_ASF: return "ASF/WMA";
        case TL_FORMAT_DSF: return "DSF (DSD)";
        case TL_FORMAT_DSDIFF: return "DSDIFF (DSD)";
        case TL_FORMAT_MPC: return "Musepack";
        case TL_FORMAT_TTA: return "TrueAudio";
        case TL_FORMAT_SHN: return "Shorten";
        case TL_FORMAT_MOD: return "ProTracker Module";
        case TL_FORMAT_S3M: return "Scream Tracker";
        case TL_FORMAT_IT: return "Impulse Tracker";
        case TL_FORMAT_XM: return "Extended Module";
        case TL_FORMAT_OGG_FLAC: return "Ogg FLAC";
        case TL_FORMAT_SPEEX: return "Speex";
        case TL_FORMAT_MATROSKA: return "Matroska";
        case TL_FORMAT_AUTO: return "Auto-detect";
        default: return "Unknown";
    }
}

// Simple memory management stubs (no pooling for now)
void* tl_malloc(size_t size) {
    return malloc(size);
}

void tl_free(void* ptr) {
    if (ptr) {
        free(ptr);
    }
}