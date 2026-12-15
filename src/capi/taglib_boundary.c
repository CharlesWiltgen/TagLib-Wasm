/**
 * @fileoverview Pure C Boundary - WASI API Exports
 *
 * Memory allocation and format naming. Content detection / file-class
 * selection lives in taglib_select.cpp so both bindings share one routine.
 */

#include "core/taglib_core.h"
#include <stdlib.h>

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
