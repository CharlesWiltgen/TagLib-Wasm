/**
 * @fileoverview Taking and freeing memory for the caller, in both backends.
 */

#include "core/taglib_core.h"
#include <stdlib.h>

// Simple memory management stubs (no pooling for now)
void* tl_malloc(size_t size) {
    return malloc(size);
}

void tl_free(void* ptr) {
    if (ptr) {
        free(ptr);
    }
}
