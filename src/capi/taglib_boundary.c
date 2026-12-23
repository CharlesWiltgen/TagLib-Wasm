/**
 * @fileoverview Pure C Boundary - WASI API Exports
 *
 * Memory allocation. Content detection / file-class selection and the
 * canonical file-type projection live in C++ and are shared by both bindings.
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
