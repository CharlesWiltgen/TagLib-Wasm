// Error handling for TagLib-Wasm - Pure C-style state to avoid std::string EH symbols
#include "taglib_core.h"
#include <array>

// Simple C error state (no thread_local, no std::string).
// These are mutable by design; Sonar S5421 is not applicable.
static std::array<char, 256> g_last_error_message{};
static tl_error_code g_last_error_code = TL_SUCCESS;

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

// Set the error; the message is what the code alone does not say, or null
void tl_set_error(tl_error_code code, const char* message) {
    g_last_error_code = code;
    set_error_message(message ? message : "");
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

} // extern "C"
