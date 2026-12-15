#ifndef TAGLIB_ASF_MULTI_VALUE_H
#define TAGLIB_ASF_MULTI_VALUE_H

#include <tfile.h>
#include <asfattribute.h>
#include <asffile.h>
#include <asftag.h>
#include <tbytevector.h>

#include <string>
#include <vector>

namespace taglib_wasm {

/*!
 * RAII guard compensating TagLib 2.3.1's ASF multi-value attribute rotation.
 *
 * WHY. ASF::Tag holds multi-value attributes in order, but the file render
 * (asffile.cpp:631-683) splits each attribute: the FIRST value eligible for
 * the Extended Content Description Object goes into ECDO, the FIRST value
 * eligible for the Metadata Object goes into Metadata, and every remaining
 * value goes into the Metadata Library Object (MLO). Parsing concatenates the
 * values in header-object order, so when the header extension (Metadata/MLO)
 * parses before ECDO, parse(render(L)) rotates L: [A,B,C] reads back as
 * [B,C,A]. When ECDO precedes the header extension the parse order matches the
 * render order and no rotation happens.
 *
 * The guard therefore reads the file's own header-object order (including the
 * objects TagLib::File::save() will create when absent) to learn the actual
 * parse order of the three buckets, partitions the caller's list exactly as
 * the serializer will, and reorders the in-memory values just before
 * `file->save()` renders it. The original lists are restored afterwards, so
 * parse(render(planned(L))) == L. If a requested order cannot be represented
 * under the file's bucket parse order (for example a fallback value first
 * when Metadata/MLO parse before ECDO), the list is left untouched.
 *
 * Files written by other taggers keep reading exactly as TagLib merges them —
 * the guard only stabilizes OUR writes and saves.
 *
 * KNOWN LIMITATION. This compensates for TagLib 2.3.1's render/parse
 * representation; it does not change the serializer. An order whose
 * ECDO/Metadata/MLO bucket sequence cannot parse back to the caller's list is
 * refused before any byte is written (a typed `FileOperationError`), rather
 * than silently reordered. Representable orders round-trip exactly. When
 * upstream fixes the rendering, tests/multi-value-tags.test.ts and
 * tests/asf-physical-records.test.ts go red and this guard must be DELETED,
 * not adjusted (taglib-ilrg).
 */
class ASFMultiValueRotationGuard {
public:
    explicit ASFMultiValueRotationGuard(TagLib::File* file) : m_file(file)
    {
        auto const* asf = dynamic_cast<TagLib::ASF::File*>(file);
        if (!asf) return;
        auto* tag = asf->tag();
        if (!tag) return;
        const std::vector<char> order = parseOrder(file);
        if (order.empty()) return;
        auto& map = tag->attributeListMap();
        for (auto& [name, attrs] : map) {
            if (attrs.size() < 2) continue;
            const TagLib::ASF::AttributeList original = attrs;
            TagLib::ASF::AttributeList planned;
            if (!planRotation(original, order, planned)) {
                // The serializer cannot produce a render order that parses
                // back to the caller's list under this file's header-object
                // order. Refuse the save instead of silently reordering it.
                if (m_error_.empty()) {
                    const std::string attr = name.to8Bit(true);
                    m_error_ =
                        "Cannot preserve the order of the multi-value ASF "
                        "attribute \"" +
                        attr +
                        "\": this file's header object order cannot represent "
                        "the list; nothing was written";
                }
                continue;
            }
            if (sameOrder(original, planned)) continue;
            m_saved[name] = original;
            attrs = planned;
        }
    }

    /** True when the planner could not represent an attribute's order. */
    bool failed() const { return !m_error_.empty(); }
    const std::string& error() const { return m_error_; }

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
    static const TagLib::ByteVector& ecdoGuid()
    {
        static const TagLib::ByteVector guid(
            "\x40\xa4\xd0\xd2\x07\xe3\xd2\x11\x97\xf0\x00\xa0\xc9\x5e\xa8"
            "\x50",
            16);
        return guid;
    }

    static const TagLib::ByteVector& extensionGuid()
    {
        static const TagLib::ByteVector guid(
            "\xb5\x03\xbf\x5f\x2e\xa9\xcf\x11\x8e\xe3\x00\xc0\x0c\x20\x53"
            "\x65",
            16);
        return guid;
    }

    static const TagLib::ByteVector& metadataGuid()
    {
        static const TagLib::ByteVector guid(
            "\xea\xcb\xf8\xc5\xaf\x5b\x77\x48\x84\x67\xaa\x8c\x44\xfa\x4c"
            "\xca",
            16);
        return guid;
    }

    static const TagLib::ByteVector& libraryGuid()
    {
        static const TagLib::ByteVector guid(
            "\x94\x1c\x23\x44\x98\x94\xd1\x49\xa1\x41\x1d\x13\x4e\x45\x70"
            "\x54",
            16);
        return guid;
    }

    static bool isEcdoEligible(const TagLib::ASF::Attribute& attr)
    {
        return attr.type() != TagLib::ASF::Attribute::GuidType &&
               attr.dataSize() <= 65535 && attr.language() == 0 &&
               attr.stream() == 0;
    }

    static bool isMetadataEligible(const TagLib::ASF::Attribute& attr)
    {
        return attr.type() != TagLib::ASF::Attribute::GuidType &&
               attr.dataSize() <= 65535 && attr.language() == 0 &&
               attr.stream() != 0;
    }

    /**
     * The bucket parse order after TagLib::File::save() renders the header.
     * Each top-level object is visited in its current stream order; missing
     * ECDO/header-extension objects are appended by save() in that order, and
     * missing Metadata/Metadata-Library children are appended to the header
     * extension in that order.
     */
    static std::vector<char> parseOrder(TagLib::File* file)
    {
        using TagLib::ByteVector;
        std::vector<char> order;
        if (file == nullptr) return order;
        const TagLib::offset_t position = file->tell();
        auto readAt = [file](TagLib::offset_t offset, size_t length) {
            file->seek(offset, TagLib::File::Beginning);
            return file->readBlock(length);
        };

        const ByteVector header = readAt(0, 30);
        if (header.size() != 30) {
            file->seek(position, TagLib::File::Beginning);
            return order;
        }
        const long long headerSize = header.toLongLong(16, false);
        const unsigned int count = header.toUInt(24, false);
        if (headerSize < 30 || count > 50000) {
            file->seek(position, TagLib::File::Beginning);
            return order;
        }

        std::vector<char> topLevel;
        std::vector<char> children;
        bool hasEcdo = false;
        bool hasExtension = false;
        bool hasMetadata = false;
        bool hasLibrary = false;

        long long offset = 30;
        for (unsigned int i = 0; i < count && offset + 24 <= headerSize;
             ++i) {
            const ByteVector objectHeader = readAt(offset, 24);
            if (objectHeader.size() != 24) break;
            const ByteVector guid = objectHeader.mid(0, 16);
            const long long objectSize = objectHeader.toLongLong(16, false);
            if (objectSize < 24 || offset + objectSize > headerSize) break;
            if (guid == ecdoGuid()) {
                hasEcdo = true;
                topLevel.push_back('E');
            } else if (guid == extensionGuid()) {
                hasExtension = true;
                topLevel.push_back('H');
                parseExtensionChildren(readAt, offset, objectSize, children,
                                       hasMetadata, hasLibrary);
            }
            offset += objectSize;
        }

        if (!hasEcdo) topLevel.push_back('E');
        if (!hasExtension) topLevel.push_back('H');
        if (!hasMetadata) children.push_back('M');
        if (!hasLibrary) children.push_back('L');

        for (char kind : topLevel) {
            if (kind == 'E') {
                order.push_back('E');
            } else {
                for (char child : children) order.push_back(child);
            }
        }
        file->seek(position, TagLib::File::Beginning);
        return order;
    }

    template <typename ReadAt>
    static void parseExtensionChildren(ReadAt readAt,
                                       TagLib::offset_t objectOffset,
                                       long long objectSize,
                                       std::vector<char>& children,
                                       bool& hasMetadata, bool& hasLibrary)
    {
        using TagLib::ByteVector;
        if (objectSize < 46) return;
        const ByteVector extensionHeader = readAt(objectOffset + 24, 22);
        if (extensionHeader.size() != 22) return;
        const unsigned int dataSize = extensionHeader.toUInt(18, false);
        const TagLib::offset_t dataStart = objectOffset + 46;
        const TagLib::offset_t dataEnd =
            dataStart + static_cast<TagLib::offset_t>(dataSize);
        if (dataEnd > objectOffset + objectSize) return;
        TagLib::offset_t childOffset = dataStart;
        while (childOffset + 24 <= dataEnd) {
            const ByteVector childHeader = readAt(childOffset, 24);
            if (childHeader.size() != 24) break;
            const ByteVector guid = childHeader.mid(0, 16);
            const long long childSize = childHeader.toLongLong(16, false);
            if (childSize < 24 || childOffset + childSize > dataEnd) break;
            if (guid == metadataGuid()) {
                hasMetadata = true;
                children.push_back('M');
            } else if (guid == libraryGuid()) {
                hasLibrary = true;
                children.push_back('L');
            }
            childOffset += static_cast<TagLib::offset_t>(childSize);
        }
    }

    /**
     * Choose a rendered order R whose serialized buckets parse back as \a
     * original. Bucket E holds the first ECDO-eligible value in R, bucket M
     * the first Metadata-eligible value, and bucket L (MLO) every other value
     * in R order. Returns false when \a original cannot be represented under
     * the file's bucket parse order.
     */
    static bool planRotation(
        const TagLib::ASF::AttributeList& original,
        const std::vector<char>& order,
        TagLib::ASF::AttributeList& planned)
    {
        bool hasEcdoCandidate = false;
        bool hasMetadataCandidate = false;
        for (const auto& attr : original) {
            if (isEcdoEligible(attr)) hasEcdoCandidate = true;
            if (isMetadataEligible(attr)) hasMetadataCandidate = true;
        }
        const size_t n = original.size();
        const size_t ecdoSize = hasEcdoCandidate ? 1 : 0;
        const size_t metadataSize = hasMetadataCandidate ? 1 : 0;
        const size_t librarySize =
            n - ecdoSize - metadataSize;

        int chosenEcdo = -1;
        int chosenMetadata = -1;
        size_t position = 0;
        for (char bucket : order) {
            const size_t size = bucket == 'E'   ? ecdoSize
                                : bucket == 'M' ? metadataSize
                                                : librarySize;
            if (size == 0) continue;
            if (bucket == 'E') {
                if (position >= n || !isEcdoEligible(original[position]))
                    return false;
                chosenEcdo = static_cast<int>(position);
                ++position;
            } else if (bucket == 'M') {
                if (position >= n ||
                    !isMetadataEligible(original[position]))
                    return false;
                chosenMetadata = static_cast<int>(position);
                ++position;
            } else {
                position += size;
                if (position > n) return false;
            }
        }
        if (position != n) return false;

        if (chosenEcdo >= 0) planned.append(original[chosenEcdo]);
        if (chosenMetadata >= 0) planned.append(original[chosenMetadata]);
        for (size_t i = 0; i < n; ++i) {
            if (static_cast<int>(i) == chosenEcdo ||
                static_cast<int>(i) == chosenMetadata)
                continue;
            planned.append(original[i]);
        }
        return true;
    }

    static bool sameOrder(const TagLib::ASF::AttributeList& a,
                          const TagLib::ASF::AttributeList& b)
    {
        if (a.size() != b.size()) return false;
        for (unsigned int i = 0; i < a.size(); ++i) {
            if (a[i].type() != b[i].type() || a[i].stream() != b[i].stream() ||
                a[i].language() != b[i].language() ||
                a[i].dataSize() != b[i].dataSize())
                return false;
            switch (a[i].type()) {
            case TagLib::ASF::Attribute::UnicodeType:
                if (a[i].toString() != b[i].toString()) return false;
                break;
            case TagLib::ASF::Attribute::BytesType:
            case TagLib::ASF::Attribute::GuidType:
                if (a[i].toByteVector() != b[i].toByteVector()) return false;
                break;
            case TagLib::ASF::Attribute::BoolType:
                if (a[i].toBool() != b[i].toBool()) return false;
                break;
            case TagLib::ASF::Attribute::WordType:
                if (a[i].toUShort() != b[i].toUShort()) return false;
                break;
            case TagLib::ASF::Attribute::DWordType:
                if (a[i].toUInt() != b[i].toUInt()) return false;
                break;
            case TagLib::ASF::Attribute::QWordType:
                if (a[i].toULongLong() != b[i].toULongLong()) return false;
                break;
            }
        }
        return true;
    }

    TagLib::File* m_file;
    TagLib::Map<TagLib::String, TagLib::ASF::AttributeList> m_saved;
    std::string m_error_;
};

} // namespace taglib_wasm

#endif // TAGLIB_ASF_MULTI_VALUE_H
