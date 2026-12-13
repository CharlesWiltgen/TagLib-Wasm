/**
 * Reserved property-map key carrying exact MP4 atom names to the C++ write path.
 *
 * NOT a property: it is a write-time directive the handle's writes accumulate
 * in the pending-write record, and a reconstruct replays the captured set. Every
 * write site that builds a property map must add it, or MP4 freeform atoms get
 * TagLib's upper-cased name (taglib-bnhl). Sites: `BaseAudioFileImpl.setProperties`
 * /`setProperty` and the record replay in `write-record/replay.ts`.
 */
export const MP4_ITEM_NAMES_KEY = "_mp4ItemNames";
