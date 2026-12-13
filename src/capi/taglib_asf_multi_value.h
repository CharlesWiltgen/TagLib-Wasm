#ifndef TAGLIB_ASF_MULTI_VALUE_H
#define TAGLIB_ASF_MULTI_VALUE_H

#include <tfile.h>
#include <asffile.h>
#include <asftag.h>

#include "taglib_write_delta.h"

#include <algorithm>
#include <map>
#include <string>
#include <vector>

namespace taglib_wasm {

/*!
 * Whether a render+parse of THIS file rotates an attribute's value list.
 *
 * asffile.cpp:657-681 puts each attribute's first selector-free value in the
 * Extended Content Description Object and the rest in the Metadata Library
 * Object inside the Header Extension Object, and emits the top-level objects
 * in their existing order. A fresh parse reads them in file order, so the
 * list rotates only when the header extension (and thus its MLO) precedes the
 * ECDO. Extended-content-first files round-trip identically and must NOT be
 * rotated — rotating them produced the wrong reopened order (review Important
 * C, physical list order).
 */
inline bool asf_render_rotates_multi_values(TagLib::File* file)
{
    auto* asf = dynamic_cast<TagLib::ASF::File*>(file);
    if (!asf || !asf->isValid())
        return true; // Unknown layout: keep the historical compensation.
    static const TagLib::ByteVector kHeaderGuid(
        "\x30\x26\xB2\x75\x8E\x66\xCF\x11\xA6\xD9\x00\xAA\x00\x62\xCE\x6C",
        16);
    static const TagLib::ByteVector kEcdoGuid(
        "\x40\xA4\xD0\xD2\x07\xE3\xD2\x11\x97\xF0\x00\xA0\xC9\x5E\xA8\x50",
        16);
    static const TagLib::ByteVector kHeaderExtensionGuid(
        "\xb5\x03\xbf_.\xa9\xcf\x11\x8e\xe3\x00\xc0\x0c Se", 16);

    const auto restore = asf->tell();
    asf->seek(0, TagLib::File::Beginning);
    bool rotate = true;
    if(asf->readBlock(16) == kHeaderGuid) {
        const long long end = asf->length();
        // The header object is GUID(16) + size(8) + object count(4) +
        // reserved(2). Skipping only six bytes left the walk eight bytes
        // early, misreading every object GUID (the old multi-value tests
        // caught it as an uncompensated rotation).
        if(asf->readBlock(8).size() != 8) {
            asf->seek(restore, TagLib::File::Beginning);
            return true;
        }
        asf->seek(6, TagLib::File::Current); // object count + reserved
        rotate = false; // No ECDO/Header Extension found: ECDO is appended.
        while(asf->tell() + 24 <= end) {
            const TagLib::ByteVector guid = asf->readBlock(16);
            if(guid.size() != 16) {
                rotate = true;
                break;
            }
            if(guid == kEcdoGuid) break;         // ECDO parsed first.
            if(guid == kHeaderExtensionGuid) {   // The MLO's host parsed first.
                rotate = true;
                break;
            }
            const TagLib::ByteVector size = asf->readBlock(8);
            if(size.size() != 8) {
                rotate = true;
                break;
            }
            unsigned long long length = 0;
            for(int i = 0; i < 8; ++i) {
                length |= static_cast<unsigned long long>(
                              static_cast<unsigned char>(size[i]))
                          << (8 * i);
            }
            if(length < 24) {
                rotate = true;
                break;
            }
            asf->seek(static_cast<long long>(length) - 24,
                      TagLib::File::Current);
        }
    }
    asf->seek(restore, TagLib::File::Beginning);
    return rotate;
}

/**
 * RAII guard compensating TagLib 2.3.1's ASF multi-value attribute rotation.
 *
 * WHY. ASF::Tag holds multi-value attributes in order, but the file render
 * (asffile.cpp:565-583) splits each attribute: the FIRST value goes into the
 * Extended Content Description Object and the REST into the Metadata Library
 * Object. The header extension parses MLO before ECDO, so parse(render(L))
 * is a LEFT ROTATION by one: [A,B,C] reads back as [B,C,A]. Because the
 * split happens at RENDER time, even a no-op save flips the read order on
 * every write (parse followed by re-render is an involution), so a
 * compensation applied only at setProperties() was not idempotent.
 *
 * The guard right-rotates every multi-value attribute immediately before
 * file->save() renders the file, and restores the original lists afterwards,
 * so parse(render(rightRotate(L))) == L. That makes both fresh writes and
 * no-op saves round-trip in the caller's order and keeps the on-disk layout
 * stable across repeated saves.
 *
 * This is NOT a reversal: a naive reversal would be wrong for three or more
 * values ([A,B,C] would read back as [A,C,B]).
 *
 * Files written by other taggers keep reading exactly as TagLib merges them
 * (MLO first whenever MLO precedes ECDO) — the guard only stabilizes OUR
 * writes and saves. GUARD: tests/multi-value-tags.test.ts asserts exact-order
 * round-trips AND no-op-save stability for wma with 2 and 3 values on both
 * backends. If a TagLib bump ever fixes the render, those tests go red and
 * this guard must be DELETED, not adjusted (taglib-ilrg).
 */
/**
 * Whether TagLib's renderer can place this value in the Extended Content
 * Description Object: the first non-Guid, <=64 KiB, selector-free attribute of
 * a list goes there and the rest to the Metadata Library Object
 * (pinned asffile.cpp:657-681).
 */
inline bool asf_extended_content_eligible(
    const TagLib::ASF::Attribute& attribute)
{
    return attribute.type() != TagLib::ASF::Attribute::GuidType &&
           attribute.dataSize() <= 65535 && attribute.language() == 0 &&
           attribute.stream() == 0;
}

class ASFMultiValueRotationGuard {
public:
    /**
     * \a writes is the executor's physical record of the attribute lists this
     * save targeted, with how many trailing values the caller supplied. Only
     * those values are subject to the caller-order contract; a preserved
     * prefix value (a small binary sibling, a qualified attribute) may be
     * placed anywhere by the compensation.
     */
    ASFMultiValueRotationGuard(TagLib::File* file,
                               const std::vector<AsfAttributeWrite>& writes)
        : m_file(file)
    {
        auto const* asf = dynamic_cast<TagLib::ASF::File*>(file);
        if (!asf) return;
        auto* tag = asf->tag();
        if (!tag) return;
        // Order-aware: only the layouts whose fresh parse would rotate need
        // the compensation. Extended-content-first files must render exactly.
        if (!asf_render_rotates_multi_values(file)) return;

        std::map<std::string, unsigned int> targeted;
        for (const AsfAttributeWrite& write : writes)
            targeted[write.name] = write.targetedValues;

        auto& map = tag->attributeListMap();
        for (auto& [name, attrs] : map) {
            if (attrs.size() < 2) continue;
            // A stream-qualified value renders into the Metadata Object,
            // whose position in the header extension is a different order
            // question; leave such lists exactly as prepared.
            bool unmodeled = false;
            for (const auto& attribute : attrs) {
                if (attribute.stream() != 0) {
                    unmodeled = true;
                    break;
                }
            }
            if (unmodeled) continue;

            const auto found = targeted.find(name.to8Bit(true));
            const unsigned int count =
                found == targeted.end() ? 0 : found->second;
            const unsigned int firstTargeted =
                attrs.size() - std::min<unsigned int>(count, attrs.size());

            // The renderer puts the FIRST eligible value in the extended
            // content object and the rest in the MLO in list order; a fresh
            // header-extension-first parse therefore reopens
            // `list with its first eligible value moved to the end`.
            //
            // Choose the carrier x so the reopened list keeps the caller's
            // targeted values in order:
            //  1. an eligible LAST value is the identity (target list == L);
            //  2. otherwise an eligible PRESERVED value may carry the ECDO
            //     slot, leaving every targeted value in order (a preserved
            //     small binary first reopens the targeted values exactly);
            //  3. otherwise an eligible TARGETED value must move past the
            //     ineligible tail — the documented minimal displacement
            //     ([A,B,large] reopens [A,large,B]).
            unsigned int carrier = attrs.size();
            if (asf_extended_content_eligible(attrs.back())) {
                carrier = attrs.size() - 1;
            }
            else {
                for (unsigned int i = firstTargeted; i-- > 0;) {
                    if (asf_extended_content_eligible(attrs[i])) {
                        carrier = i;
                        break;
                    }
                }
                if (carrier == attrs.size()) {
                    for (unsigned int i = attrs.size(); i-- > firstTargeted;) {
                        if (asf_extended_content_eligible(attrs[i])) {
                            carrier = i;
                            break;
                        }
                    }
                }
            }
            // The identity pre-render list already reopens in that order.
            if (carrier == attrs.size() || carrier == 0)
                continue;
            m_saved[name] = attrs;
            TagLib::ASF::Attribute moved = attrs[carrier];
            TagLib::ASF::AttributeList rotated;
            rotated.append(moved);
            for (unsigned int i = 0; i < attrs.size(); ++i) {
                if (i != carrier) rotated.append(attrs[i]);
            }
            attrs = rotated;
        }
    }

    ~ASFMultiValueRotationGuard()
    {
        auto const* asf = dynamic_cast<TagLib::ASF::File*>(m_file);
        if (!asf) return;
        auto* tag = asf->tag();
        if (!tag) return;
        auto& map = tag->attributeListMap();
        for (const auto& [name, attrs] : m_saved)
            map[name] = attrs;
    }

    ASFMultiValueRotationGuard(const ASFMultiValueRotationGuard&) = delete;
    ASFMultiValueRotationGuard& operator=(const ASFMultiValueRotationGuard&) =
        delete;

private:
    TagLib::File* m_file;
    TagLib::Map<TagLib::String, TagLib::ASF::AttributeList> m_saved;
};

} // namespace taglib_wasm

#endif // TAGLIB_ASF_MULTI_VALUE_H
