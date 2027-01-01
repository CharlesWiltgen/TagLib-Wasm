# Implementation Guide

Technical details about the TagLib-Wasm architecture.

## Architecture Overview

TagLib-Wasm has a dual-backend architecture:

| Layer               | Emscripten (browser)                                            | WASI (server)                                          |
| ------------------- | --------------------------------------------------------------- | ------------------------------------------------------ |
| **The Wasm bridge** | The same C++ sources and functions                              | The same                                               |
| **I/O model**       | Bytes in Wasm memory: the whole file, or only its start and end | By path: reads only what TagLib asks for. Or by buffer |
| **Binary**          | `taglib-web.wasm` (1.0 MB)                                      | `taglib-wasi.wasm` (1.1 MB)                            |
| **Selection**       | Auto for browsers, Workers                                      | Auto for Node.js, Bun, Deno                            |

A unified loader (`src/runtime/unified-loader/`) auto-selects the backend
based on runtime detection. Users can override with `forceWasmType: "emscripten" | "wasi"`.

## The Wasm Bridge

**The Wasm bridge** is our code inside the Wasm module (`src/capi`, in C++). It connects the
TypeScript API to TagLib, and protects data that TagLib would lose or damage in a save.

Code belongs in TypeScript, unless it has to be inside the Wasm module to work with TagLib's
open file or with the bytes around a save. Where both would work, TypeScript wins. The examples
and the reasons are in [ADR-002](/adr/002-the-wasm-bridge).

An open file is one parsed TagLib object, which TypeScript knows by a number. Reads ask that
object, writes change it at once, and a save has TagLib save it. Values that are more than a
number or a string cross the bridge as MessagePack.

Key components:

- **`src/capi/taglib_live_wasi.cpp`** – The `tl_*` functions that TypeScript calls, in both backends
- **`src/capi/taglib_live.cpp`** – The open file: opening, editing and saving it
- **`src/capi/taglib_select.cpp`** – Which TagLib class opens a file
- **`src/capi/taglib_read.cpp`** / **`src/capi/taglib_write.cpp`** – What a read returns, and what a write changes
- **`src/runtime/guest-functions.ts`** – The same functions as TypeScript calls them

## Emscripten Backend

Used in browsers and as a fallback. It has no files, so it opens bytes only:

```
Audio buffer (JS) → Wasm memory → TagLib → MessagePack result
```

The bytes are copied into Wasm memory, and TagLib reads them there. Of a large `File` or path, only
the start and the end are copied, where they hold all metadata (`partial`, on by default).

## WASI Backend

Used on Node.js, Bun and Deno. It opens bytes in the same way, and also files by their path:

```
File path (JS) → WASI fd_read/fd_seek calls → TagLib → MessagePack result
```

The file is read where it is, and only the parts that TagLib asks for. What a save writes is held
in memory (`src/capi/core/overlay_stream.h`) until TypeScript writes it to the file.

Key components:

- **`src/runtime/wasi-host.ts`** – The WASI functions that the Wasm module imports
- **`src/runtime/wasi-host-loader.ts`** – Loads the Wasm file and connects it to the file system

### EH-Enabled Sysroot

TagLib uses `dynamic_cast`/RTTI which requires exception handling support.
The WASI binary is built with an EH-enabled sysroot — the pinned WASI SDK's
stock `eh/` multilib provides libc++/libc++abi/libunwind compiled with
exceptions, selected automatically by `-fwasm-exceptions`. Every translation
unit must use the same EH model: mixing `-fwasm-exceptions` with `-fexceptions`
fails to link with undefined `__cxa_*` symbols.

### Build Flags

These are the flags of the WASI build (`build/build-wasi.sh`). Both builds are made for the
smallest size (`-Oz`).

- C++ files: `-fwasm-exceptions -mllvm -wasm-use-legacy-eh=false`
- C files: `-fwasm-exceptions` (for target_features consistency)
- Linker: `-fwasm-exceptions -lunwind -mexec-model=reactor` — `-fwasm-exceptions` auto-selects the stock WASI SDK `eh/` multilib (introduced in SDK 33; the pinned SDK is 34, which also provides the `__cpp_exception` tag, so no `wasm_eh_tag.S` shim is needed)

The `-mexec-model=reactor` flag is critical — it exports `_initialize`
instead of `_start`, enabling the host to call it for static constructor
initialization.

## TypeScript API Layers

1. **`src/taglib.ts`** – Core `TagLib` class and `AudioFile` interface
2. **`src/simple.ts`** – Simple API (`readTags`, `applyTags`, `applyTagsToFile`)
3. **`src/folder-api/`** – Batch folder operations (`scanFolder`,
   `findDuplicates`)
4. **`src/runtime/unified-loader/`** – Backend auto-selection and loading

## Build System

```bash
# Emscripten binary (requires the emsdk)
pnpm run build:wasm:emscripten

# WASI binary (requires WASI SDK 34 — stock sysroot ships C++ exceptions)
bash build/setup-wasi-sdk.sh        # One-time: download WASI SDK 34
pnpm run build:wasm:wasi            # Build the WASI binary
```

## Testing

Tests use a `forEachBackend` pattern to run against both WASI and Emscripten:

```bash
pnpm exec vp test                                 # Full Vitest suite (tests/ + src/)
pnpm run test:deno                                # Deno-gated tests (requires Deno)
pnpm exec vp test tests/wasi-host.test.ts         # WASI-specific tests
pnpm run bench                                    # WASI vs Emscripten benchmarks
```
