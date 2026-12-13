#pragma once

/**
 * @fileoverview The ONE native render pipeline shared by the three save
 * routes: WASI path (`write_to_path`), WASI buffer (`write_to_buffer`) and
 * Embind (`save_with_id3_options`).
 *
 * Each route supplies the same two things: the already-mutated file and a
 * `SavedOutput` that can (a) provide a fresh parse of the just-saved bytes for
 * the bounded FLAC no-Xiph reconciliation and (b) restore the captured ID3v1
 * comment/track region. Everything else — the ASF multi-value render-order
 * compensation, the MPEG save mask and duplicate mode, the FLAC pair capture
 * and reconciliation, and the physical-mutation-gated ID3v1 restore — lives
 * here, driven only by `PhysicalEffects`.
 */

#include "taglib_id3_duplicate.h"
#include "taglib_physical_plan.h"

namespace taglib_wasm {

/** MP3 save controls carried as `_id3v2Version` / `_id3v1Mode` directives. */
struct Id3SaveOptions {
    int version = 4;     // 3 or 4
    int id3v1_mode = 0;  // 0=write, 1=keep, 2=remove
    bool explicit_version = false;
    bool explicit_id3v1 = false;

    bool explicit_any() const { return explicit_version || explicit_id3v1; }
};

/**
 * The just-saved destination, as the route can reach it.
 *
 * `flacForReconcile` returns a FLAC parse of the saved bytes (the path and
 * buffer routes reparse; the Embind route already holds the live file) or null
 * when no FLAC parse is available. `restoreId3v1Region` rewrites the captured
 * 30-byte region in the saved bytes.
 */
class SavedOutput {
public:
    virtual ~SavedOutput() = default;
    /**
     * Whether the COMMITTED destination still carries a physical ID3v1 block.
     * A path route must answer from a fresh open: its writing handle may still
     * hold buffered bytes until it is closed.
     */
    virtual bool id3v1Survived() = 0;
    virtual TagLib::FLAC::File *flacForReconcile() = 0;
    virtual bool restoreId3v1Region(const Id3v1CommentRegion &region) = 0;
};

struct RenderRequest {
    TagLib::File *file = nullptr;
    Id3SaveOptions id3;
    /** A raw write touched an ID3v1-mapped frame: skip the Duplicate pass. */
    bool rawFramesWritten = false;
    /** The physical effects of this save; null means "nothing structured". */
    const PhysicalEffects *effects = nullptr;
    /** Route-recorded FLAC no-Xiph state (inert when inactive/hadXiph). */
    FlacNoXiphState flac;
    /** Whether a physical ID3v1 tag was captured for restoration. */
    bool restoreId3v1Region = false;
    Id3v1CommentRegion id3v1Region;
};

/**
 * Phase 1: capture the FLAC pair state, apply the ASF render-order guard and
 * save with the effect-driven mask/duplicate decision. The route must close
 * (or otherwise make durable) its writing handle before phase 2; a path
 * route destroys its FileRef here so the committed bytes are flushed.
 */
bool render_save(RenderRequest &request);

/**
 * Phase 2: the bounded compensations on the committed destination — the FLAC
 * no-Xiph reconciliation and the physical-mutation-gated ID3v1 restore. It
 * never reads `request.file`, so the writing handle may already be gone.
 */
bool render_settle(const RenderRequest &request, SavedOutput &output);

/**
 * Both phases in order, for a route whose writes are immediately durable in
 * memory (the WASI buffer and Embind routes). The destination may be partially
 * written on a general I/O failure (documented contract).
 */
bool render_and_save(RenderRequest request, SavedOutput &output);

} // namespace taglib_wasm
