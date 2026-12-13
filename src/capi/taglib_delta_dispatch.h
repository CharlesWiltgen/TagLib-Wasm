#pragma once

/**
 * @fileoverview Native write-intent dispatcher.
 *
 * apply_delta() turns a caller's Delta (the ordered values they wrote or
 * cleared) into targeted mutations on the physical tags that own each key.
 * It replaces the merged read snapshot as a write instruction:
 * file->setProperties(effective) rewrote every tag from a projection that
 * never contained the fields living only in a secondary tag.
 *
 * The plan comes from physical_deltas() (taglib_write_delta.h), the single
 * home of the format table. Basic keys reach every owning union tag; nonbasic
 * keys reach the format's primary tag only, exactly as the removed snapshot
 * write did. A secondary tag that is not on disk is not fabricated: nothing
 * can read it, so there is nothing to update. A primary tag is created when
 * missing, matching each format's setProperties() behavior (MPEG/TrueAudio
 * create ID3v2, FLAC creates Xiph, APEv2 formats create APE).
 *
 * Two-phase: preflight_delta() walks every affected physical entry before
 * apply_delta() mutates anything, so a binary collision in the last tag can
 * never follow a write to the first. A format with no owner, an unrepresentable
 * key, or a binary collision is a DeltaError; never a silent no-op.
 *
 * FLAC no-Xiph-block compensation. TagLib's FLAC::File::save() calls
 * Tag::duplicate(&union, xiphComment(true), false) whenever no on-disk Xiph
 * block exists (lib/taglib/taglib/flac/flacfile.cpp). That copies all seven
 * basic scalars into the new Xiph block -- including untouched fields, which
 * must stay readable because the new Xiph block shadows the embedded ID3v2 in
 * TagUnion::properties() -- and it turns a DESCRIBED COMM frame into a plain
 * COMMENT through ID3v2::Tag::comment()'s fallback. No one-pass fix exists
 * without forking TagLib, so the save path records this state before the save
 * and calls reconcile_flac_no_xiph() on a reopen: every basic key that is not
 * in the post-delta intended snapshot (declared clears and keys that only
 * existed as described/nonbasic frames) is removed from Xiph, then the file is
 * saved again. The second save sees an on-disk Xiph block, so no duplicate
 * runs. This is bounded compensation, not a pattern for other formats.
 *
 * Plan §B7 adds the numeric-pair half: the duplicate pass also runs the
 * SCALAR track setter (Tag::duplicate -> Xiph setTrack), so a written raw
 * number that parses to 0 ("A1", "0") is deleted, and a total-only write lets
 * the pass invent a numerator from the secondary ID3v2. The pair planner
 * writes the intended physical Xiph pair fields before the save; that state
 * is captured (values AND intended absence) per touched family and restored
 * exactly after the duplicate pass, before the bounded second save. The pair
 * fields are never reconstructed from the merged basic snapshot.
 */

#include "taglib_write_delta.h"

#include <tpropertymap.h>

namespace taglib_wasm {

/**
 * Pre-save FLAC state needed to undo the no-Xiph-block duplicate pass.
 *
 * pre_save_basics is the merged read projection (the union's first-tag map
 * plus the secondary-tag fallbacks the read path applies) restricted to the
 * seven basic fields, captured before any mutation. intended_basics is that
 * snapshot with the delta applied.
 *
 * trackPairs/discPairs record that the delta's pair intent touched that
 * family; intended_pairs then carries, for every pair field and Xiph alias of
 * a touched family, the exact values the pair planner wrote (a key absent
 * from the map means intended absence). Both are captured immediately before
 * the first save (see capture_flac_no_xiph_pairs).
 */
struct FlacNoXiphState {
    /** Whether this state belongs to a FLAC file that can need reconciling. */
    bool active = false;
    bool hadXiph = false;
    TagLib::PropertyMap pre_save_basics;
    TagLib::PropertyMap intended_basics;
    bool trackPairs = false;
    bool discPairs = false;
    TagLib::PropertyMap intended_pairs;
};

/**
 * Capture the pre-save state. Call before apply_delta()/save() on the file as
 * read; the state is inert when hadXiph is true.
 */
FlacNoXiphState record_flac_no_xiph(const TagLib::FLAC::File *file,
                                    const Delta &delta);

/**
 * Fold one more delta into a recorded state's intended snapshot and record
 * which pair families its intent touched. Embind applies writes immediately,
 * so it records the state once at load and updates the intent per successful
 * setDelta/setPairIntent; WASI records immediately before the save.
 */
void update_flac_no_xiph_intent(FlacNoXiphState &state, const Delta &delta);

/**
 * Capture the intended physical Xiph pair state (values and absence) for every
 * pair family the delta touched. Call after all in-memory mutations and
 * immediately before the first save: the pair planner has written the intended
 * physical fields by then. The state's hadXiph and touched-family flags decide
 * whether anything is captured.
 */
void capture_flac_no_xiph_pairs(FlacNoXiphState &state,
                                TagLib::FLAC::File *file);

/**
 * Remove basic Xiph keys absent from the post-delta intended snapshot, restore
 * the captured pair fields exactly (including intended absence), and save
 * again when anything changed. Call on a freshly reparsed FLAC file after its
 * first save; the state's hadXiph decides whether anything runs. Returns true
 * when no reconciliation was needed or the second save succeeded, false when
 * the first save did not materialize a Xiph block or the second save failed.
 */
bool reconcile_flac_no_xiph(TagLib::FLAC::File *file,
                            const FlacNoXiphState &state);

/**
 * Apply a delta after a clean preflight. Returns the aggregate dirty flags and
 * the first error; on error, preflight has established that nothing was
 * mutated (a helper error surfaced after mutation would be a dispatcher bug).
 */
ApplyResult apply_delta(TagLib::File *file, const Delta &delta);

/**
 * Resolve the staged pair intent into concrete per-owner mutations (plan §B3).
 * The ONLY pair planner: it reads each owner's own representations, applies
 * counterpart agreement (§B4), the ordered secondary rules (§B4a), raw/total
 * precedence (§B5) and the owner policy (§C), and appends PairMutations to
 * `delta`. Returns AmbiguousValue only for an unresolved PRIMARY owner
 * partial intent; a secondary owner is skipped instead. Call before
 * apply_delta()/apply_single_tag_delta(); nothing is mutated here.
 */
DeltaError plan_pairs(TagLib::File *file, Delta &delta);

/**
 * Preflight every concrete pair mutation (the APE BinaryCollision is the one
 * owner failure) before any mutation; used with plan_pairs() by the Embind
 * save-time commit for single-tag formats.
 */
DeltaError preflight_pair_mutations(TagLib::File *file, const Delta &delta);

/**
 * Apply the planned pair mutations after the ordinary typed delta. Returns
 * the owner's error instead of reporting a skipped mutation as success.
 */
ApplyResult apply_pair_mutations(TagLib::File *file, const Delta &delta);

/**
 * Apply a delta to a format whose PropertyMap surface is ONE tag object
 * (ASF, Matroska, Ogg Vorbis/Opus/FLAC/Speex, AIFF, DSF, DSDIFF, Mod, ...).
 * apply_delta() intentionally reports these as NoWritableOwner: the format
 * table covers union formats only, where a read projection can hide a sibling
 * tag's state. Nothing comparable can happen here, so the entries are applied
 * per tag type:
 *
 *  - ID3v2 and Xiph tags get the targeted per-key mutation (unknown frames,
 *    described frames and unmodeled fields survive).
 *  - Every other tag class keeps its own replace-style property map; the delta
 *    is merged into THAT map, so unchanged entries are rewritten from the same
 *    tag, never from a merged multi-tag projection.
 */
ApplyResult apply_single_tag_delta(TagLib::File *file, const Delta &delta);

} // namespace taglib_wasm
