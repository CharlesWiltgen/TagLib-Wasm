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
 */
struct FlacNoXiphState {
    bool hadXiph = false;
    TagLib::PropertyMap pre_save_basics;
    TagLib::PropertyMap intended_basics;
};

/**
 * Capture the pre-save state. Call before apply_delta()/save() on the file as
 * read; the state is inert when hadXiph is true.
 */
FlacNoXiphState record_flac_no_xiph(const TagLib::FLAC::File *file,
                                    const Delta &delta);

/**
 * Fold one more delta into a recorded state's intended snapshot. Embind applies
 * writes immediately, so it records the state once at load and updates the
 * intent per successful setDelta; WASI records immediately before the save.
 */
void update_flac_no_xiph_intent(FlacNoXiphState &state, const Delta &delta);

/**
 * Remove basic Xiph keys absent from the post-delta intended snapshot and save
 * again. Call on a freshly reparsed FLAC file after its first save; the state's
 * hadXiph decides whether anything runs. Returns true when no reconciliation
 * was needed or the second save succeeded, false when the first save did not
 * materialize a Xiph block or the second save failed.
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
 * Fold TRACKTOTAL/DISCTOTAL entries into their number entry, ONCE, with the
 * exact rules of merge_intpair_properties(): a stated numerator is
 * authoritative, a missing or empty numerator pairs with the "0" sentinel, and
 * every non-empty total is consumed so a second pass cannot append a second
 * denominator. Call before apply_delta() on a format whose pair is one stored
 * value (MPEG). The caller's intent must already be complete: an explicit
 * numerator clear that intends to remove the whole pair must carry the sibling
 * total clear (see tests/numeric-staging.test.ts).
 *
 * Returns AmbiguousValue without mutating when the fold would have to choose
 * between several numbers or totals (picking the first silently dropped the
 * rest; second review round).
 */
DeltaError merge_intpair_delta(Delta &delta);

/**
 * Turn a TOTAL-ONLY pair write/clear into a PHYSICAL pair mutation on the tag
 * that owns the visible pair (write-intent review #2).
 *
 * The total is not a field of its own: it lives inside one tag's "n/total"
 * value. Copying the MERGED read projection's numerator into the plan would
 * write that number into every other owner (an MPEG APEv2 TRACK, an ID3v1
 * track) even though the caller never touched it. This planner instead reads
 * the projection OWNER's own numerator and emits a targeted entry for that tag
 * only:
 *   - a nonempty total: "<owner numerator or 0>/<total>";
 *   - an empty total (clear): the bare numerator, stripping the denominator;
 *     with no numerator there is nothing to clear and the entry is dropped.
 *
 * A delta that names the numerator at all — including an explicit empty list,
 * which is a clear — is left alone: that is a basic-field write owned by every
 * tag, and merge_intpair_delta() folds it. Call before merge_intpair_delta().
 *
 * Ownership follows the ordinary physical table: TRACKNUMBER is one of the
 * seven basic fields, so it reaches every owning tag (ID3v1 has no total and
 * is skipped); DISCNUMBER is not, so a disc total targets the primary
 * property-map tag only. A literal total spelling (TXXX:TRACKTOTAL, an APE
 * TRACKTOTAL item) is removed from every owner it is consumed from. Returns
 * AmbiguousValue without mutating when an owner states several numerators or
 * the total list is multi-valued.
 */
DeltaError plan_pair_totals(TagLib::File *file, Delta &delta);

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
