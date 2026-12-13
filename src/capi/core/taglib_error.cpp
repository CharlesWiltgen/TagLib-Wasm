// Error handling for TagLib-Wasm - Pure C-style state to avoid std::string EH symbols
#include "taglib_core.h"
#include <array>
#include <string.h>
#include <stdlib.h>

// Simple C error state (no thread_local, no std::string).
// These are mutable by design; Sonar S5421 is not applicable.
static std::array<char, 256> g_last_error_message{};
static tl_error_code g_last_error_code = TL_SUCCESS;

struct ErrorEntry {
    tl_error_code code;
    const char* message;
};

static const std::array<ErrorEntry, 10> ERROR_MESSAGES = {{
    {TL_SUCCESS, "Success"},
    {TL_ERROR_INVALID_INPUT, "Invalid input: Null pointer or zero size"},
    {TL_ERROR_UNSUPPORTED_FORMAT, "Unsupported audio format"},
    {TL_ERROR_MEMORY_ALLOCATION, "Memory allocation failed"},
    {TL_ERROR_IO_READ, "Failed to read file"},
    {TL_ERROR_IO_WRITE, "Failed to write file"},
    {TL_ERROR_PARSE_FAILED, "Failed to parse audio file"},
    {TL_ERROR_SERIALIZE_FAILED, "Failed to serialize tag data"},
    {TL_ERROR_AMBIGUOUS_VALUE,
     "Ambiguous numeric pair: a total would have to choose between numbers"},
    {TL_ERROR_NOT_IMPLEMENTED, "Feature not yet implemented"},
}};

static const char* error_message_for(tl_error_code code) {
    for (const auto& entry : ERROR_MESSAGES) {
        if (entry.code == code) return entry.message;
    }
    return "Unknown error";
}

/** Bounded copy into the fixed error buffer (S5816-safe, no strncpy). */
static void set_error_message(const char* message) {
    size_t len = 0;
    while (len + 1 < g_last_error_message.size() && message[len] != '\0') {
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
    return g_last_error_message[0] ? g_last_error_message.data() : nullptr;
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

// Write protocol version. The exported symbol is itself the capability: a
// binary built before the delta protocol does not have it, so the JS loader can
// fail fast instead of letting `_delta` be skipped as an unknown directive.
int tl_write_protocol(void) {
    return TAGLIB_WASM_WRITE_PROTOCOL;
}

// Capability detection - Pure C implementation
bool tl_has_capability(const char* capability) {
    if (!capability) return false;

    static const std::array<const char*, 25> CAPABILITIES = {{
        "msgpack", "json", "streaming", "memory-pool",
        "format-mp3", "format-flac", "format-m4a", "format-ogg",
        "format-wav", "format-ape", "format-wavpack", "format-opus",
        "format-aiff", "format-asf", "format-dsf", "format-dsdiff",
        "format-mpc", "format-tta", "format-shorten", "format-mod",
        "format-s3m", "format-it", "format-xm", "format-speex",
        "format-ogg-flac",
    }};
    for (const char* supported : CAPABILITIES) {
        if (strcmp(capability, supported) == 0) return true;
    }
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
