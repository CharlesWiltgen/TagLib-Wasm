# ADR-002: The Wasm bridge, and what belongs in it

- **Status:** Accepted – 2027-01-01
- **Supersedes:** [ADR-001](./001-dual-backend-boundary-protocols.md)
- **Deciders:** Charles Wiltgen (repo owner)

## Context

ADR-001 kept two protocols between JavaScript and C++: Embind for browsers, and MessagePack
snapshots for WASI. Each feature was written twice, and the two differed in ways that caused bugs.
Both are gone:

- Since 2026-12-14, both backends hold one live parsed TagLib file as the state. Reads ask it, and
  writes change it at once.
- Since 2026-12-24, both are built from the same C++ sources and export the same `tl_*` functions.
  Embind was removed: it does not check the memory that it takes for a string, and with a full
  memory it wrote over other open files.

Two questions were still open.

**What is this code called?** The docs said "C++ shim", "C shim", "C boundary layer" and "C/C++
binding layer". It is more than a shim by now: much of it protects data that TagLib would lose or
damage in a save.

**What belongs in it?** Nothing said when code belongs there, and when in TypeScript.

## Decision

**The Wasm bridge** is our code inside the Wasm module (`src/capi`). It connects the TypeScript API
to TagLib, and protects data that TagLib would lose or damage in a save.

Code belongs in TypeScript, unless it has to be inside the Wasm module to work with TagLib's open
file or with the bytes around a save. Then it belongs in the Wasm bridge.

| It belongs in   | When                                                                 | Example                                                                                                  |
| --------------- | -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| The Wasm bridge | It needs TagLib's open file, such as details TagLib does not pass on | Telling the title of an album from that of a song in Matroska (`taglib_matroska_levels.h`)               |
| The Wasm bridge | It happens right before or after TagLib saves, on the file's bytes   | Keeping the order of several values in WMA files (`taglib_asf_value_order.h`)                            |
| TypeScript      | It is about what a developer sees: names, types, errors, defaults    | Matching the names of properties, and merging edits (`src/taglib/property-merge.ts`)                     |
| TypeScript      | It is about the platform                                             | Writing a save into its file, only if that is still the version that was opened (`src/utils/publish.ts`) |

Where both would work, TypeScript wins: it is easier to read, test and change.

TagLib comes first in both. What TagLib can do, we call, and do not write again.

## Considered names

- **Shim** – A thin piece that fills a gap. This is a structure of its own.
- **C++ layer** – Names the language, not the job. A part could be written in another one, and one
  small file is in C.
- **Wasm layer** – TagLib itself is in the Wasm module too.
- **Adapter** – Taken twice, by `src/runtime/wasi-adapter/` and by `BackendAdapter` in the tests.

## Consequences

- The docs, and comments about the present code, say "the Wasm bridge". The folder `src/capi` and
  the names of its files stay as they are (`taglib_shim_common.cpp` among them): the build scripts
  use them, and users would gain nothing from new ones.
- A review of new code in `src/capi` asks why it cannot be in TypeScript.
- The present code was not checked file by file against the rule. Parts of the Wasm bridge may turn
  out to belong in TypeScript. They move when they are worked on, not for the sake of the rule.
- Both backends still need the same scenario tested on both, as ADR-001 asked. They share the
  sources, but not the compiler, nor the way a file is read.
