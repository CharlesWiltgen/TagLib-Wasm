/**
 * @fileoverview Pending raw ID3v2 frame ownership (per parsed-file generation).
 *
 * An ID enters when `setId3v2Frames` writes a non-empty body list for it and
 * leaves on an explicit removal or when a save adopts a fresh parsed file.
 * While an ID is owned, the raw frame wins over every typed mutation of that
 * same ID (property writes, clears, and structured channels). A frame parsed
 * from disk that TagLib could not model (an encrypted/compressed UnknownFrame)
 * was never written raw and is NOT owned.
 */
#ifndef TAGLIB_ID3V2_RAW_OWNERSHIP_H
#define TAGLIB_ID3V2_RAW_OWNERSHIP_H

#include <algorithm>
#include <array>
#include <set>
#include <string>
#include <string_view>
#include <vector>

namespace taglib_wasm {

/** IDs whose typed ID3v2 getters participate in ID3v1<->ID3v2 sync. */
inline bool is_id3v1_mapped_frame_id(std::string_view id) {
    static constexpr std::array<std::string_view, 7> kIds = {
        "TIT2", "TPE1", "TALB", "COMM", "TCON", "TDRC", "TRCK"};
    return std::find(kIds.begin(), kIds.end(), id) != kIds.end();
}

class Id3v2RawOwnership {
public:
    void noteWritten(std::string_view id) { ids_.emplace(id); }
    void noteRemoved(std::string_view id) { ids_.erase(std::string(id)); }
    void reset() {
        ids_.clear();
        suppressed_ = false;
        applied_ = false;
        acceptedKeys_.clear();
    }

    bool owns(std::string_view id) const {
        return ids_.find(std::string(id)) != ids_.end();
    }

    /** Begin tracking whether the current top-level mutation was accepted. */
    void beginWrite() const {
        suppressed_ = false;
        applied_ = false;
        acceptedKeys_.clear();
    }

    /** The physical owner ignored some or all of this mutation. */
    void noteSuppressed() const { suppressed_ = true; }

    /** At least one part of this mutation was applied. */
    void noteApplied() const { applied_ = true; }

    /** False only when raw ownership suppressed the write and nothing applied. */
    bool writeAccepted() const { return !suppressed_ || applied_; }

    /** Record one property key the physical owner actually applied. */
    void noteAcceptedPropertyKey(std::string_view key) const {
        acceptedKeys_.emplace_back(key);
    }

    /** Property keys (TagLib spelling) accepted by the last write. */
    const std::vector<std::string>& acceptedPropertyKeys() const {
        return acceptedKeys_;
    }

    /** True when any owned ID would suppress the ID3v1<->ID3v2 Duplicate pass. */
    bool ownsMapped() const {
        for (const auto& id : ids_) {
            if (is_id3v1_mapped_frame_id(id)) return true;
        }
        return false;
    }

private:
    std::set<std::string> ids_;
    mutable bool suppressed_ = false;
    mutable bool applied_ = false;
    mutable std::vector<std::string> acceptedKeys_;
};

}  // namespace taglib_wasm

#endif  // TAGLIB_ID3V2_RAW_OWNERSHIP_H
