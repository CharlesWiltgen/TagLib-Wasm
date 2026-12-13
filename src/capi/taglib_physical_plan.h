#pragma once

/**
 * @fileoverview One prepared native write plan and the physical effects its
 * execution reports.
 *
 * The native write model is "reads project, writes delta". Owners prepare
 * validated mutations for their own physical records and the ONE executor
 * (`execute_physical_plan`) applies them, recording what physically changed.
 * Every save route (WASI path, WASI buffer, Embind) then hands that record to
 * the ONE render pipeline (`taglib_render_pipeline.h`), which alone decides
 * the MPEG duplicate mode, the save masks, the FLAC no-Xiph reconciliation
 * and the ID3v1 comment-region restore.
 *
 * Build the plan before any mutation: `build_physical_plan` expands the
 * concrete per-owner delta into physical entries and preflights the whole
 * result. `apply_delta`/`apply_single_tag_delta` are thin
 * build-and-execute wrappers, so there is exactly one planning path.
 */

#include "taglib_delta_dispatch.h"

#include <string>
#include <vector>

namespace taglib_wasm {

/**
 * What an executed plan physically changed.
 *
 * Derived only from applied physical mutations: a logical entry that an owner
 * excludes (multi-value ID3v1 comment, unrepresentable number, ...) leaves no
 * effect, so it can never authorize a layout change or a duplicate fill.
 */
struct PhysicalEffects {
    /** First non-preflight failure surfaced while applying (dispatcher bug). */
    DeltaError error;
    bool any = false;
    /** APE owner mutated: MPEG's save mask must include the APE bit. */
    bool apeDirty = false;
    /** ID3v1 owner mutated. */
    bool id3v1Dirty = false;
    /** A physical ID3v1 COMMENT/TRACKNUMBER mutation (comment-region owner). */
    bool id3v1CommentOrTrack = false;
    /** A physical ID3v1 track-byte mutation. */
    bool id3v1TrackMutation = false;
    /** ID3v2 frame IDs the v1 -> v2 duplicate fill must not overwrite. */
    std::vector<std::string> suppressedId3v2Fills;
    /** ASF attribute writes, for the multi-value render-order compensation. */
    std::vector<AsfAttributeWrite> asfWrites;
};

/** One prepared write: preflighted physical entries. */
struct PhysicalPlan {
    std::vector<TagKind> owners;
    std::vector<KeyDelta> entries;
    std::vector<std::string> rawFrameIds;

    bool empty() const { return entries.empty(); }
};

/**
 * Expand the logical delta into physical entries, then preflight every
 * mutation. Never mutates the file.
 */
DeltaError build_physical_plan(TagLib::File *file, Delta &delta,
                               PhysicalPlan &plan);

/** One concrete per-owner mutation computed by the JS structure diff. */
struct OwnerDelta {
    std::string owner;
    TagLib::String key;
    TagLib::StringList values;
};

/**
 * Apply a computed structure diff: for each named owner, exactly the changed
 * keys. The primary owner is created when missing; a secondary owner must
 * exist on disk. This is the write half of the snapshot model — the caller
 * compares its loaded structure with the edited one and sends only changes.
 */
PhysicalEffects apply_owner_deltas(
    TagLib::File *file, const std::vector<OwnerDelta> &deltas,
    const std::vector<std::string> &mp4Names = {});

/** Apply a preflighted plan and report its physical effects. */
PhysicalEffects execute_physical_plan(TagLib::File *file,
                                      const PhysicalPlan &plan);

/** Merge \a from into \a into (an eager route accumulates per operation). */
void absorb_effects(PhysicalEffects &into, const PhysicalEffects &from);

/**
 * The physical ID3v2 frame ID that backs a basic PropertyMap key, if any.
 * Used by the executor's duplicate-fill suppression and by the render
 * pipeline's ID3v1 decisions.
 */
const char *basic_key_frame_id(const TagLib::String &upperKey);

} // namespace taglib_wasm
