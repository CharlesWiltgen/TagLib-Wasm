// Error handling for TagLib-Wasm - Pure C-style state to avoid std::string EH symbols
#include "taglib_core.h"
#include <string.h>
#include <stdlib.h>

// Simple C error state (no thread_local, no std::string).
// These are mutable by design; Sonar S5421 is not applicable.
static char g_last_error_message[256] = {0};
static tl_error_code g_last_error_code = TL_SUCCESS;

struct ErrorEntry {
    tl_error_code code;
    const char* message;
};

static const ErrorEntry ERROR_MESSAGES[] = {
    {TL_SUCCESS, "Success"},
    {TL_ERROR_INVALID_INPUT, "Invalid input: Null pointer or zero size"},
    {TL_ERROR_UNSUPPORTED_FORMAT, "Unsupported audio format"},
    {TL_ERROR_MEMORY_ALLOCATION, "Memory allocation failed"},
    {TL_ERROR_IO_READ, "Failed to read file"},
    {TL_ERROR_IO_WRITE, "Failed to write file"},
    {TL_ERROR_PARSE_FAILED, "Failed to parse audio file"},
    {TL_ERROR_SERIALIZE_FAILED, "Failed to serialize tag data"},
    {TL_ERROR_NOT_IMPLEMENTED, "Feature not yet implemented"},
};

static const char* error_message_for(tl_error_code code) {
    for (const auto& entry : ERROR_MESSAGES) {
        if (entry.code == code) return entry.message;
    }
    return "Unknown error";
}

/** Bounded copy into the fixed error buffer (S5816-safe, no strncpy). */
static void set_error_message(const char* message) {
    size_t len = 0;
    while (len + 1 < sizeof(g_last_error_message) && message[len] != '\0') {
        g_last_error_message[len] = message[len];
        len++;
    }
    g_last_error_message[len] = '\0';
}

extern "C" {

// Set error with message
void tl_set_error(tl_error_code code, const char* message) {
    g_last_error_code = code;
    set_error_message(message ? message : error_message_for(code));
}

// Get last error message
const char* tl_get_last_error(void) {
    return g_last_error_message[0] ? g_last_error_message : nullptr;
}

// Get last error code
int tl_get_last_error_code(void) {
    return g_last_error_code;
}

// Clear error state
void tl_clear_error(void) {
    g_last_error_code = TL_SUCCESS;
    g_last_error_message[0] = '\0';
}

// Version information — returns the TagLib version string
const char* tl_version(void) {
    #ifdef TAGLIB_VERSION
        return TAGLIB_VERSION;
    #else
        return "unknown";
    #endif
}

// API version
int tl_api_version(void) {
    return TAGLIB_WASM_API_VERSION;
}

// Capability detection - Pure C implementation
bool tl_has_capability(const char* capability) {
    if (!capability) return false;

    // List of supported capabilities - using strcmp instead of std::string
    if (strcmp(capability, "msgpack") == 0) return true;
    if (strcmp(capability, "json") == 0) return true;  // Legacy support
    if (strcmp(capability, "streaming") == 0) return true;
    if (strcmp(capability, "memory-pool") == 0) return true;
    if (strcmp(capability, "format-mp3") == 0) return true;
    if (strcmp(capability, "format-flac") == 0) return true;
    if (strcmp(capability, "format-m4a") == 0) return true;
    if (strcmp(capability, "format-ogg") == 0) return true;
    if (strcmp(capability, "format-wav") == 0) return true;
    if (strcmp(capability, "format-ape") == 0) return true;
    if (strcmp(capability, "format-wavpack") == 0) return true;
    if (strcmp(capability, "format-opus") == 0) return true;
    if (strcmp(capability, "format-aiff") == 0) return true;
    if (strcmp(capability, "format-asf") == 0) return true;
    if (strcmp(capability, "format-dsf") == 0) return true;
    if (strcmp(capability, "format-dsdiff") == 0) return true;
    if (strcmp(capability, "format-mpc") == 0) return true;
    if (strcmp(capability, "format-tta") == 0) return true;
    if (strcmp(capability, "format-shorten") == 0) return true;
    if (strcmp(capability, "format-mod") == 0) return true;
    if (strcmp(capability, "format-s3m") == 0) return true;
    if (strcmp(capability, "format-it") == 0) return true;
    if (strcmp(capability, "format-xm") == 0) return true;
    if (strcmp(capability, "format-speex") == 0) return true;
    if (strcmp(capability, "format-ogg-flac") == 0) return true;
    if (strcmp(capability, "wasi") == 0) {
        #ifdef __wasi__
        return true;
        #else
        return false;
        #endif
    }

    return false;
}

} // extern "C"
