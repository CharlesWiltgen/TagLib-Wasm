/**
 * @fileoverview Native map-vs-map diff of two live TagLib files.
 *
 * A partial load holds only the file's head and tail, so a save cannot publish
 * that image. Instead the save re-reads the complete source, diffs the edited
 * object against the original image, and applies ONLY those differences to a
 * fresh handle over the complete file.
 *
 * The diff is computed from each physical owner's OWN collection — ID3v2 frame
 * list, APEv2 item map, Xiph fields, RIFF INFO fields, MP4 itemMap(), ID3v1's
 * fixed fields — never from File::properties(), whose union projection mixes
 * owners and cannot represent an item's type or multiplicity. Keys that did
 * not change are omitted; an owner present in A but absent from B reports
 * nothing (an incomplete image is not a licence to delete a tag).
 *
 * Wire shape (MessagePack), one complete value:
 *
 *   [ { "owner": "id3v2",
 *       "entries": [ { "key": "TIT2", "values": [ <bin>, ... ] } ] },
 *     ... ]
 *
 * `values` is always an array. Its element encoding is the owner's:
 *   id3v2          bin frame bodies (empty array removes every frame with the ID)
 *   id3v1/xiph/info/tag  str values (empty array clears the key)
 *   ape            [int type, ...values] (text/locator: str, binary: bin)
 *   mp4            one map: {type, dataType, ...typed value}
 *   strip          str "1"
 *   chapters       map {title, start} per chapter
 *   bwf            bin (bext) or str (ixml)
 *
 * File-level records exist only for state that is not owned by a tag: MP4's
 * qt/nero chapter lists (ID3 chapters are CHAP frames), FLAC's prepended ID3
 * tags (a strip is the disappearance of an owner, which the per-owner rule
 * deliberately does not report), and the WAV/FLAC BWF chunks.
 *
 * Header-inline so the WASI boundary and the Embind binding share one
 * implementation, like taglib_live_property_delta.h.
 */
#pragma once

#include "core/taglib_core.h"
#include "core/taglib_msgpack_safe.h"
#include "taglib_live_property_delta.h"

#include <apefile.h>
#include <apetag.h>
#include <asffile.h>
#include <dsdifffile.h>
#include <flacfile.h>
#include <id3v1tag.h>
#include <id3v2framefactory.h>
#include <id3v2synchdata.h>
#include <id3v2tag.h>
#include <infotag.h>
#include <mp4file.h>
#include <mp4tag.h>
#include <mpcfile.h>
#include <mpegfile.h>
#include <oggflacfile.h>
#include <opusfile.h>
#include <speexfile.h>
#include <tfile.h>
#include <trueaudiofile.h>
#include <unknownframe.h>
#include <vorbisfile.h>
#include <wavfile.h>
#include <wavpackfile.h>
#include <xiphcomment.h>

#include <algorithm>
#include <array>
#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <map>
#include <span>
#include <string>
#include <string_view>
#include <tuple>
#include <vector>

namespace taglib_wasm {
namespace live_diff {

/* ------------------------------------------------------------------------- */
/* Owner enumeration                                                         */
/* ------------------------------------------------------------------------- */

/** Bits reporting which physical owners a diff touched (MPEG save mask). */
inline constexpr uint32_t kTouchedId3v2 = 1u << 0;
inline constexpr uint32_t kTouchedId3v1 = 1u << 1;
inline constexpr uint32_t kTouchedApe = 1u << 2;

enum class OwnerKind : uint8_t {
    Id3v2,
    Id3v1,
    Ape,
    Xiph,
    Info,
    Mp4,
    Generic,
    Strip,
    Chapters,
    Bwf,
};

inline const char* owner_name(OwnerKind kind) {
    switch (kind) {
    case OwnerKind::Id3v2: return "id3v2";
    case OwnerKind::Id3v1: return "id3v1";
    case OwnerKind::Ape: return "ape";
    case OwnerKind::Xiph: return "xiph";
    case OwnerKind::Info: return "info";
    case OwnerKind::Mp4: return "mp4";
    case OwnerKind::Generic: return "tag";
    case OwnerKind::Strip: return "strip";
    case OwnerKind::Chapters: return "chapters";
    case OwnerKind::Bwf: return "bwf";
    }
    return "tag";
}

/** The live ID3v2 tag of any format that has one; `create` makes it. */
inline TagLib::ID3v2::Tag* id3v2_of(TagLib::File* file, bool create = false) {
    if (auto* mpeg = dynamic_cast<TagLib::MPEG::File*>(file))
        return mpeg->ID3v2Tag(create);
    if (auto* flac = dynamic_cast<TagLib::FLAC::File*>(file))
        return flac->ID3v2Tag(create);
    if (auto* wav = dynamic_cast<TagLib::RIFF::WAV::File*>(file))
        return wav->ID3v2Tag();
    if (auto* tta = dynamic_cast<TagLib::TrueAudio::File*>(file))
        return tta->ID3v2Tag(create);
    if (auto* dsd = dynamic_cast<TagLib::DSDIFF::File*>(file))
        return dsd->ID3v2Tag(create);
    return dynamic_cast<TagLib::ID3v2::Tag*>(file->tag());
}

inline TagLib::ID3v1::Tag* id3v1_of(TagLib::File* file, bool create = false) {
    if (auto* mpeg = dynamic_cast<TagLib::MPEG::File*>(file))
        return mpeg->ID3v1Tag(create);
    if (auto* flac = dynamic_cast<TagLib::FLAC::File*>(file))
        return flac->ID3v1Tag(create);
    if (auto* ape = dynamic_cast<TagLib::APE::File*>(file))
        return ape->ID3v1Tag(create);
    if (auto* mpc = dynamic_cast<TagLib::MPC::File*>(file))
        return mpc->ID3v1Tag(create);
    if (auto* wv = dynamic_cast<TagLib::WavPack::File*>(file))
        return wv->ID3v1Tag(create);
    if (auto* tta = dynamic_cast<TagLib::TrueAudio::File*>(file))
        return tta->ID3v1Tag(create);
    return nullptr;
}

inline TagLib::APE::Tag* ape_of(TagLib::File* file, bool create = false) {
    if (auto* mpeg = dynamic_cast<TagLib::MPEG::File*>(file))
        return mpeg->APETag(create);
    if (auto* ape = dynamic_cast<TagLib::APE::File*>(file))
        return ape->APETag(create);
    if (auto* mpc = dynamic_cast<TagLib::MPC::File*>(file))
        return mpc->APETag(create);
    if (auto* wv = dynamic_cast<TagLib::WavPack::File*>(file))
        return wv->APETag(create);
    return nullptr;
}

inline TagLib::Ogg::XiphComment* xiph_of(TagLib::File* file,
                                          bool create = false) {
    if (auto* flac = dynamic_cast<TagLib::FLAC::File*>(file))
        return flac->xiphComment(create);
    return dynamic_cast<TagLib::Ogg::XiphComment*>(file->tag());
}

inline TagLib::RIFF::Info::Tag* info_of(TagLib::File* file) {
    if (auto* wav = dynamic_cast<TagLib::RIFF::WAV::File*>(file))
        return wav->InfoTag();
    return nullptr;
}

inline TagLib::MP4::Tag* mp4_of(TagLib::File* file) {
    if (auto* mp4 = dynamic_cast<TagLib::MP4::File*>(file)) return mp4->tag();
    return nullptr;
}

struct Owner {
    OwnerKind kind;
    TagLib::Tag* tag;
};

/** The physical owners of `file`, one entry per tag object that exists. */
inline std::vector<Owner> owners_of(TagLib::File* file) {
    std::vector<Owner> owners;
    if (file == nullptr) return owners;
    const bool container =
        dynamic_cast<TagLib::MPEG::File*>(file) != nullptr ||
        dynamic_cast<TagLib::FLAC::File*>(file) != nullptr ||
        dynamic_cast<TagLib::RIFF::WAV::File*>(file) != nullptr ||
        dynamic_cast<TagLib::APE::File*>(file) != nullptr ||
        dynamic_cast<TagLib::MPC::File*>(file) != nullptr ||
        dynamic_cast<TagLib::WavPack::File*>(file) != nullptr ||
        dynamic_cast<TagLib::TrueAudio::File*>(file) != nullptr ||
        dynamic_cast<TagLib::DSDIFF::File*>(file) != nullptr ||
        dynamic_cast<TagLib::MP4::File*>(file) != nullptr;
    if (container) {
        if (auto* tag = id3v2_of(file)) owners.push_back({OwnerKind::Id3v2, tag});
        if (auto* tag = id3v1_of(file)) owners.push_back({OwnerKind::Id3v1, tag});
        if (auto* tag = ape_of(file)) owners.push_back({OwnerKind::Ape, tag});
        if (auto* tag = xiph_of(file)) owners.push_back({OwnerKind::Xiph, tag});
        if (auto* tag = info_of(file)) owners.push_back({OwnerKind::Info, tag});
        if (auto* tag = mp4_of(file)) owners.push_back({OwnerKind::Mp4, tag});
        return owners;
    }
    if (auto* tag = xiph_of(file)) {
        owners.push_back({OwnerKind::Xiph, tag});
        return owners;
    }
    if (auto* tag = dynamic_cast<TagLib::ID3v2::Tag*>(file->tag())) {
        owners.push_back({OwnerKind::Id3v2, tag});
        return owners;
    }
    if (auto* tag = file->tag()) owners.push_back({OwnerKind::Generic, tag});
    return owners;
}

/* ------------------------------------------------------------------------- */
/* Per-key values, encoded into a self-contained MessagePack array           */
/* ------------------------------------------------------------------------- */

struct Entry {
    std::string key;
    std::string values;  // a complete MessagePack array value
};
using Collection = std::vector<Entry>;

struct OwnerRecord {
    OwnerKind kind;
    Collection entries;
};

/** Every encode_* helper below shares this growable-writer lifecycle. */
class ValueWriter {
public:
    ValueWriter() {
        mpack_writer_init_growable(&writer_, &data_, &size_);
    }
    mpack_writer_t* get() { return &writer_; }
    /** Finish; false leaves `out` empty. */
    bool finish(std::string* out) {
        const bool ok = mpack_writer_destroy(&writer_) == mpack_ok;
        if (!ok) {
            if (data_ != nullptr) std::free(data_);
            return false;
        }
        out->assign(data_ != nullptr ? data_ : "", size_);
        std::free(data_);
        return true;
    }

private:
    mpack_writer_t writer_{};
    char* data_ = nullptr;
    size_t size_ = 0;
};

inline std::string utf8(const TagLib::String& value) {
    return value.to8Bit(true);
}

inline std::string bytes_of(const TagLib::ByteVector& value) {
    return std::string(value.data(), value.size());
}

inline TagLib::String tag_string(const std::string& value) {
    return TagLib::String(value, TagLib::String::UTF8);
}

/* --- id3v2: frame ID -> ordered frame bodies ----------------------------- */

inline Collection id3v2_collection(TagLib::ID3v2::Tag* tag) {
    std::map<std::string, std::vector<std::string>, std::less<>> by_id;
    if (tag != nullptr) {
        for (const auto* frame : tag->frameList()) {
            const TagLib::ByteVector rendered = frame->render();
            const TagLib::ByteVector body = rendered.mid(frame->headerSize());
            by_id[bytes_of(frame->frameID())].push_back(bytes_of(body));
        }
    }
    Collection out;
    for (const auto& [id, bodies] : by_id) {
        ValueWriter writer;
        mpack_start_array(writer.get(), static_cast<uint32_t>(bodies.size()));
        for (const auto& body : bodies) {
            mpack_write_bin(writer.get(), body.data(),
                            static_cast<uint32_t>(body.size()));
        }
        mpack_finish_array(writer.get());
        Entry entry{id, {}};
        if (writer.finish(&entry.values)) out.push_back(std::move(entry));
    }
    return out;
}

/** One ID3v2 frame rebuilt through the tag's own frame factory. */
inline TagLib::ID3v2::Frame* make_id3v2_frame(TagLib::ID3v2::Tag* tag,
                                              const std::string& id,
                                              const std::string& body) {
    TagLib::ID3v2::Header* header = tag->header();
    const int version = header != nullptr ? header->majorVersion() : 4;
    TagLib::ByteVector full(id.data(), static_cast<unsigned int>(id.size()));
    const uint32_t size = static_cast<uint32_t>(body.size());
    if (version >= 4) {
        full.append(TagLib::ID3v2::SynchData::fromUInt(size));
    } else if (version == 3) {
        full.append(static_cast<char>((size >> 24) & 0xff));
        full.append(static_cast<char>((size >> 16) & 0xff));
        full.append(static_cast<char>((size >> 8) & 0xff));
        full.append(static_cast<char>(size & 0xff));
    } else {
        // A v2.2 frame has a 3-byte ID; the diff's IDs are 4 characters. The
        // unknown-frame route preserves the body, and TagLib upgrades the tag.
        full.append(TagLib::ID3v2::SynchData::fromUInt(size));
    }
    full.append(TagLib::ByteVector("\0\0", 2));
    full.append(TagLib::ByteVector(body.data(),
                                   static_cast<unsigned int>(body.size())));
    TagLib::ID3v2::Frame* frame =
        TagLib::ID3v2::FrameFactory::instance()->createFrame(full, header);
    if (frame == nullptr) frame = new TagLib::ID3v2::UnknownFrame(full);
    return frame;
}

/* --- id3v1: the seven fixed fields -------------------------------------- */

inline Collection id3v1_collection(TagLib::ID3v1::Tag* tag) {
    if (tag == nullptr) return {};
    const std::array<std::pair<const char*, std::string>, 7> fields{{
        {"TITLE", utf8(tag->title())},
        {"ARTIST", utf8(tag->artist())},
        {"ALBUM", utf8(tag->album())},
        {"COMMENT", utf8(tag->comment())},
        {"GENRE", utf8(tag->genre())},
        {"DATE", tag->year() == 0 ? std::string() : std::to_string(tag->year())},
        {"TRACKNUMBER",
         tag->track() == 0 ? std::string() : std::to_string(tag->track())},
    }};
    Collection out;
    for (const auto& [key, value] : fields) {
        if (value.empty()) continue;
        ValueWriter writer;
        mpack_start_array(writer.get(), 1);
        mpack_write_str(writer.get(), value.data(),
                        static_cast<uint32_t>(value.size()));
        mpack_finish_array(writer.get());
        Entry entry{key, {}};
        if (writer.finish(&entry.values)) out.push_back(std::move(entry));
    }
    return out;
}

/* --- ape: item key -> type + values ------------------------------------- */

inline Collection ape_collection(TagLib::APE::Tag* tag) {
    Collection out;
    if (tag == nullptr) return out;
    for (const auto& [key, item] : tag->itemListMap()) {
        ValueWriter writer;
        const auto type = static_cast<uint32_t>(item.type());
        if (item.type() == TagLib::APE::Item::Binary) {
            const TagLib::ByteVector data = item.binaryData();
            mpack_start_array(writer.get(), 2);
            mpack_write_u32(writer.get(), type);
            mpack_write_bin(writer.get(), data.data(),
                            static_cast<uint32_t>(data.size()));
        } else {
            const TagLib::StringList values = item.values();
            mpack_start_array(writer.get(),
                              static_cast<uint32_t>(values.size() + 1));
            mpack_write_u32(writer.get(), type);
            for (const auto& value : values) {
                const std::string text = utf8(value);
                mpack_write_str(writer.get(), text.data(),
                                static_cast<uint32_t>(text.size()));
            }
        }
        mpack_finish_array(writer.get());
        Entry entry{utf8(key), {}};
        if (writer.finish(&entry.values)) out.push_back(std::move(entry));
    }
    return out;
}

/* --- xiph / info / generic ---------------------------------------------- */

inline Collection string_list_collection(
    const std::vector<std::pair<std::string, std::vector<std::string>>>& rows) {
    Collection out;
    for (const auto& [key, values] : rows) {
        ValueWriter writer;
        mpack_start_array(writer.get(), static_cast<uint32_t>(values.size()));
        for (const auto& value : values) {
            mpack_write_str(writer.get(), value.data(),
                            static_cast<uint32_t>(value.size()));
        }
        mpack_finish_array(writer.get());
        Entry entry{key, {}};
        if (writer.finish(&entry.values)) out.push_back(std::move(entry));
    }
    return out;
}

inline Collection xiph_collection(TagLib::Ogg::XiphComment* tag) {
    std::vector<std::pair<std::string, std::vector<std::string>>> rows;
    if (tag != nullptr) {
        for (const auto& [key, values] : tag->fieldListMap()) {
            std::vector<std::string> texts;
            for (const auto& value : values) texts.push_back(utf8(value));
            rows.emplace_back(utf8(key), std::move(texts));
        }
    }
    return string_list_collection(rows);
}

inline Collection info_collection(TagLib::RIFF::Info::Tag* tag) {
    std::vector<std::pair<std::string, std::vector<std::string>>> rows;
    if (tag != nullptr) {
        for (const auto& [key, value] : tag->fieldListMap())
            rows.emplace_back(bytes_of(key), std::vector<std::string>{utf8(value)});
    }
    return string_list_collection(rows);
}

inline Collection property_collection(TagLib::Tag* tag) {
    std::vector<std::pair<std::string, std::vector<std::string>>> rows;
    if (tag != nullptr) {
        for (const auto& [key, values] : tag->properties()) {
            std::vector<std::string> texts;
            for (const auto& value : values) texts.push_back(utf8(value));
            rows.emplace_back(utf8(key), std::move(texts));
        }
    }
    return string_list_collection(rows);
}

/* --- mp4: itemMap atom -> typed item ------------------------------------ */

/** Serialize one MP4 item into a MessagePack map that preserves its type. */
inline void write_mp4_item_value(mpack_writer_t* writer,
                                 const TagLib::MP4::Item& item) {
    using enum TagLib::MP4::Item::Type;
    const auto type = static_cast<uint32_t>(item.type());
    mpack_start_map(writer, 3);
    mpack_write_cstr(writer, "type");
    mpack_write_u32(writer, type);
    mpack_write_cstr(writer, "dataType");
    mpack_write_u32(writer, static_cast<uint32_t>(item.atomDataType()));
    mpack_write_cstr(writer, "value");
    switch (item.type()) {
    case Bool:
        mpack_write_bool(writer, item.toBool());
        break;
    case Int:
        mpack_write_i32(writer, item.toInt());
        break;
    case Byte:
        mpack_write_u32(writer, item.toByte());
        break;
    case UInt:
        mpack_write_u32(writer, item.toUInt());
        break;
    case LongLong:
        mpack_write_i64(writer, item.toLongLong());
        break;
    case IntPair: {
        const TagLib::MP4::Item::IntPair pair = item.toIntPair();
        mpack_start_array(writer, 2);
        mpack_write_i32(writer, pair.first);
        mpack_write_i32(writer, pair.second);
        mpack_finish_array(writer);
        break;
    }
    case StringList: {
        const TagLib::StringList values = item.toStringList();
        mpack_start_array(writer, static_cast<uint32_t>(values.size()));
        for (const auto& value : values) {
            const std::string text = utf8(value);
            mpack_write_str(writer, text.data(),
                            static_cast<uint32_t>(text.size()));
        }
        mpack_finish_array(writer);
        break;
    }
    case ByteVectorList: {
        const TagLib::ByteVectorList values = item.toByteVectorList();
        mpack_start_array(writer, static_cast<uint32_t>(values.size()));
        for (const auto& value : values) {
            mpack_write_bin(writer, value.data(),
                            static_cast<uint32_t>(value.size()));
        }
        mpack_finish_array(writer);
        break;
    }
    case CoverArtList: {
        const TagLib::MP4::CoverArtList covers = item.toCoverArtList();
        mpack_start_array(writer, static_cast<uint32_t>(covers.size()));
        for (const auto& cover : covers) {
            const TagLib::ByteVector data = cover.data();
            mpack_start_map(writer, 2);
            mpack_write_cstr(writer, "format");
            mpack_write_u32(writer, static_cast<uint32_t>(cover.format()));
            mpack_write_cstr(writer, "data");
            mpack_write_bin(writer, data.data(),
                            static_cast<uint32_t>(data.size()));
            mpack_finish_map(writer);
        }
        mpack_finish_array(writer);
        break;
    }
    case Stem: {
        const TagLib::ByteVector data = item.toStem().data();
        mpack_write_bin(writer, data.data(), static_cast<uint32_t>(data.size()));
        break;
    }
    default:
        mpack_write_nil(writer);
        break;
    }
    mpack_finish_map(writer);
}

inline Collection mp4_collection(TagLib::MP4::Tag* tag) {
    Collection out;
    if (tag == nullptr) return out;
    for (const auto& [key, item] : tag->itemMap()) {
        ValueWriter writer;
        mpack_start_array(writer.get(), 1);
        write_mp4_item_value(writer.get(), item);
        mpack_finish_array(writer.get());
        Entry entry{utf8(key), {}};
        if (writer.finish(&entry.values)) out.push_back(std::move(entry));
    }
    return out;
}

inline Collection collection_of(OwnerKind kind, TagLib::Tag* tag) {
    switch (kind) {
    case OwnerKind::Id3v2:
        return id3v2_collection(dynamic_cast<TagLib::ID3v2::Tag*>(tag));
    case OwnerKind::Id3v1:
        return id3v1_collection(dynamic_cast<TagLib::ID3v1::Tag*>(tag));
    case OwnerKind::Ape:
        return ape_collection(dynamic_cast<TagLib::APE::Tag*>(tag));
    case OwnerKind::Xiph:
        return xiph_collection(dynamic_cast<TagLib::Ogg::XiphComment*>(tag));
    case OwnerKind::Info:
        return info_collection(dynamic_cast<TagLib::RIFF::Info::Tag*>(tag));
    case OwnerKind::Mp4:
        return mp4_collection(dynamic_cast<TagLib::MP4::Tag*>(tag));
    default:
        return property_collection(tag);
    }
}

/* ------------------------------------------------------------------------- */
/* File-level records                                                        */
/* ------------------------------------------------------------------------- */

inline Collection strip_collection(TagLib::File* a, TagLib::File* b) {
    Collection out;
    auto* fa = dynamic_cast<TagLib::FLAC::File*>(a);
    auto* fb = dynamic_cast<TagLib::FLAC::File*>(b);
    if (fa == nullptr || fb == nullptr) return out;
    const std::array<std::pair<const char*, bool>, 2> removed{{
        {"id3v2", fa->ID3v2Tag(false) != nullptr && fb->ID3v2Tag(false) == nullptr},
        {"id3v1", fa->ID3v1Tag(false) != nullptr && fb->ID3v1Tag(false) == nullptr},
    }};
    for (const auto& [key, gone] : removed) {
        if (!gone) continue;
        Entry entry{key, {}};
        ValueWriter writer;
        mpack_start_array(writer.get(), 1);
        mpack_write_cstr(writer.get(), "1");
        mpack_finish_array(writer.get());
        if (writer.finish(&entry.values)) out.push_back(std::move(entry));
    }
    return out;
}

inline void write_chapter_list(mpack_writer_t* writer,
                               const TagLib::MP4::ChapterList& list) {
    mpack_start_array(writer, static_cast<uint32_t>(list.size()));
    for (const auto& chapter : list) {
        const std::string title = utf8(chapter.title());
        mpack_start_map(writer, 2);
        mpack_write_cstr(writer, "title");
        mpack_write_str(writer, title.data(),
                        static_cast<uint32_t>(title.size()));
        mpack_write_cstr(writer, "start");
        mpack_write_i64(writer, chapter.startTime());
        mpack_finish_map(writer);
    }
    mpack_finish_array(writer);
}

inline Collection chapter_collection(TagLib::File* a, TagLib::File* b) {
    Collection out;
    auto* fa = dynamic_cast<TagLib::MP4::File*>(a);
    auto* fb = dynamic_cast<TagLib::MP4::File*>(b);
    if (fa == nullptr || fb == nullptr) return out;
    const TagLib::MP4::ChapterList qtA = fa->qtChapters();
    const TagLib::MP4::ChapterList qtB = fb->qtChapters();
    const TagLib::MP4::ChapterList neroA = fa->neroChapters();
    const TagLib::MP4::ChapterList neroB = fb->neroChapters();
    const std::array<std::tuple<const char*, TagLib::MP4::ChapterList,
                                TagLib::MP4::ChapterList>,
                     2>
        lists{{{"qtChapters", qtA, qtB}, {"neroChapters", neroA, neroB}}};
    for (const auto& [key, before, after] : lists) {
        ValueWriter writer;
        write_chapter_list(writer.get(), before);
        std::string encodedBefore;
        writer.finish(&encodedBefore);
        ValueWriter next;
        write_chapter_list(next.get(), after);
        Entry entry{key, {}};
        if (!next.finish(&entry.values)) continue;
        std::string encodedAfter = entry.values;
        if (encodedAfter == encodedBefore) continue;
        out.push_back(std::move(entry));
    }
    return out;
}

inline bool bext_of(TagLib::File* file, TagLib::ByteVector* out) {
    if (auto* wav = dynamic_cast<TagLib::RIFF::WAV::File*>(file)) {
        if (!wav->hasBEXTData()) return false;
        *out = wav->BEXTData();
        return true;
    }
    if (auto* flac = dynamic_cast<TagLib::FLAC::File*>(file)) {
        if (!flac->hasBEXTData()) return false;
        *out = flac->BEXTData();
        return true;
    }
    return false;
}

inline bool ixml_of(TagLib::File* file, TagLib::String* out) {
    if (auto* wav = dynamic_cast<TagLib::RIFF::WAV::File*>(file)) {
        if (!wav->hasiXMLData()) return false;
        *out = wav->iXMLData();
        return true;
    }
    if (auto* flac = dynamic_cast<TagLib::FLAC::File*>(file)) {
        if (!flac->hasiXMLData()) return false;
        *out = flac->iXMLData();
        return true;
    }
    return false;
}

inline Collection bwf_collection(TagLib::File* a, TagLib::File* b) {
    Collection out;
    const bool bwf = (dynamic_cast<TagLib::RIFF::WAV::File*>(a) != nullptr ||
                      dynamic_cast<TagLib::FLAC::File*>(a) != nullptr) &&
                     (dynamic_cast<TagLib::RIFF::WAV::File*>(b) != nullptr ||
                      dynamic_cast<TagLib::FLAC::File*>(b) != nullptr);
    if (!bwf) return out;
    TagLib::ByteVector bextA;
    TagLib::ByteVector bextB;
    if (bext_of(a, &bextA) != bext_of(b, &bextB) || bextA != bextB) {
        ValueWriter writer;
        if (bext_of(b, &bextB)) {
            mpack_start_array(writer.get(), 1);
            mpack_write_bin(writer.get(), bextB.data(),
                            static_cast<uint32_t>(bextB.size()));
        } else {
            mpack_start_array(writer.get(), 0);
        }
        mpack_finish_array(writer.get());
        Entry entry{"bext", {}};
        if (writer.finish(&entry.values)) out.push_back(std::move(entry));
    }
    TagLib::String ixmlA;
    TagLib::String ixmlB;
    const bool hasA = ixml_of(a, &ixmlA);
    const bool hasB = ixml_of(b, &ixmlB);
    if (hasA != hasB || (hasA && ixmlA != ixmlB)) {
        const std::string text = hasB ? utf8(ixmlB) : std::string();
        ValueWriter writer;
        mpack_start_array(writer.get(), hasB ? 1 : 0);
        if (hasB)
            mpack_write_str(writer.get(), text.data(),
                            static_cast<uint32_t>(text.size()));
        mpack_finish_array(writer.get());
        Entry entry{"ixml", {}};
        if (writer.finish(&entry.values)) out.push_back(std::move(entry));
    }
    return out;
}

/* ------------------------------------------------------------------------- */
/* Diff                                                                      */
/* ------------------------------------------------------------------------- */

inline bool same_entry(const Entry& a, const Entry& b) {
    return a.key == b.key && a.values == b.values;
}

inline void append_changed_entries(Collection* out, const Collection& before,
                                   const Collection& after) {
    for (const auto& entry : after) {
        const auto mine = std::find_if(
            before.begin(), before.end(),
            [&](const Entry& other) { return other.key == entry.key; });
        if (mine != before.end() && same_entry(*mine, entry)) continue;
        out->push_back(entry);
    }
    // Keys present in A but absent from B are explicit removals in B — UNLESS
    // the whole owner is absent from B, which the caller treats as "not
    // loaded" and reports nothing. Within an owner that exists on both sides,
    // a vanished key is a clear (empty values).
    for (const auto& entry : before) {
        const auto theirs = std::find_if(
            after.begin(), after.end(),
            [&](const Entry& other) { return other.key == entry.key; });
        if (theirs != after.end()) continue;
        Entry cleared{entry.key, {}};
        ValueWriter writer;
        mpack_start_array(writer.get(), 0);
        mpack_finish_array(writer.get());
        if (writer.finish(&cleared.values)) out->push_back(std::move(cleared));
    }
}

/** Record every owner whose collection changed, then file-level records. */
inline void collect_diff(TagLib::File* a, TagLib::File* b,
                         std::vector<OwnerRecord>* records) {
    const std::vector<Owner> ownersA = owners_of(a);
    const std::vector<Owner> ownersB = owners_of(b);
    for (const auto& ownerB : ownersB) {
        const auto ownerA = std::find_if(
            ownersA.begin(), ownersA.end(),
            [&](const Owner& other) { return other.kind == ownerB.kind; });
        Collection after = collection_of(ownerB.kind, ownerB.tag);
        Collection changed;
        if (ownerA == ownersA.end()) {
            changed = std::move(after);
        } else {
            Collection before = collection_of(ownerA->kind, ownerA->tag);
            append_changed_entries(&changed, before, after);
        }
        if (!changed.empty())
            records->push_back({ownerB.kind, std::move(changed)});
    }
    Collection strip = strip_collection(a, b);
    if (!strip.empty()) records->push_back({OwnerKind::Strip, std::move(strip)});
    Collection chapters = chapter_collection(a, b);
    if (!chapters.empty())
        records->push_back({OwnerKind::Chapters, std::move(chapters)});
    Collection bwf = bwf_collection(a, b);
    if (!bwf.empty()) records->push_back({OwnerKind::Bwf, std::move(bwf)});
}

/** Append an already-encoded values array to the output as one value. */
inline void write_encoded_values(mpack_writer_t* writer,
                                 const std::string& values) {
    mpack_write_bytes(writer, values.data(), values.size());
}

inline tl_error_code encode_diff(TagLib::File* a, TagLib::File* b,
                                 uint8_t** outBuf, size_t* outSize) {
    if (a == nullptr || b == nullptr || outBuf == nullptr || outSize == nullptr)
        return TL_ERROR_INVALID_INPUT;
    std::vector<OwnerRecord> records;
    collect_diff(a, b, &records);

    ValueWriter writer;
    mpack_writer_t* w = writer.get();
    mpack_start_array(w, static_cast<uint32_t>(records.size()));
    for (const auto& record : records) {
        mpack_start_map(w, 2);
        mpack_write_cstr(w, "owner");
        const char* name = owner_name(record.kind);
        mpack_write_cstr(w, name);
        mpack_write_cstr(w, "entries");
        mpack_start_array(w, static_cast<uint32_t>(record.entries.size()));
        for (const auto& entry : record.entries) {
            mpack_start_map(w, 2);
            mpack_write_cstr(w, "key");
            mpack_write_str(w, entry.key.data(),
                            static_cast<uint32_t>(entry.key.size()));
            mpack_write_cstr(w, "values");
            write_encoded_values(w, entry.values);
            mpack_finish_map(w);
        }
        mpack_finish_array(w);
        mpack_finish_map(w);
    }
    mpack_finish_array(w);

    std::string encoded;
    if (!writer.finish(&encoded)) return TL_ERROR_SERIALIZE_FAILED;
    auto* copy = static_cast<uint8_t*>(std::malloc(encoded.size()));
    if (copy == nullptr) return TL_ERROR_MEMORY_ALLOCATION;
    std::memcpy(copy, encoded.data(), encoded.size());
    *outBuf = copy;
    *outSize = encoded.size();
    return TL_SUCCESS;
}

/* ------------------------------------------------------------------------- */
/* Apply                                                                     */
/* ------------------------------------------------------------------------- */

inline bool read_mp4_item_value(mpack_reader_t* reader, uint32_t type,
                                TagLib::MP4::Item* item);

inline bool read_str(mpack_reader_t* reader, std::string* out) {
    const uint32_t len = mpack_expect_str(reader);
    if (mpack_reader_error(reader) != mpack_ok) return false;
    if (!msgpack_has_remaining(reader, len)) {
        msgpack_flag_malformed(reader);
        return false;
    }
    out->resize(len);
    if (len > 0) mpack_read_bytes(reader, out->data(), len);
    mpack_done_str(reader);
    return mpack_reader_error(reader) == mpack_ok;
}

inline bool read_bin(mpack_reader_t* reader, std::string* out) {
    const uint32_t len = mpack_expect_bin(reader);
    if (mpack_reader_error(reader) != mpack_ok) return false;
    if (!msgpack_has_remaining(reader, len)) {
        msgpack_flag_malformed(reader);
        return false;
    }
    out->resize(len);
    if (len > 0) mpack_read_bytes(reader, out->data(), len);
    mpack_done_bin(reader);
    return mpack_reader_error(reader) == mpack_ok;
}

inline bool read_string_array(mpack_reader_t* reader,
                              std::vector<std::string>* out) {
    const uint32_t count = mpack_expect_array(reader);
    if (mpack_reader_error(reader) != mpack_ok) return false;
    if (count > mpack_reader_remaining(reader, nullptr)) {
        msgpack_flag_malformed(reader);
        return false;
    }
    for (uint32_t i = 0; i < count; ++i) {
        std::string value;
        if (!read_str(reader, &value)) return false;
        out->push_back(std::move(value));
    }
    mpack_done_array(reader);
    return mpack_reader_error(reader) == mpack_ok;
}

inline bool read_bin_array(mpack_reader_t* reader,
                           std::vector<std::string>* out) {
    const uint32_t count = mpack_expect_array(reader);
    if (mpack_reader_error(reader) != mpack_ok) return false;
    if (count > mpack_reader_remaining(reader, nullptr)) {
        msgpack_flag_malformed(reader);
        return false;
    }
    for (uint32_t i = 0; i < count; ++i) {
        std::string value;
        if (!read_bin(reader, &value)) return false;
        out->push_back(std::move(value));
    }
    mpack_done_array(reader);
    return mpack_reader_error(reader) == mpack_ok;
}

inline bool apply_id3v2_entry(TagLib::File* target, const std::string& key,
                              mpack_reader_t* reader) {
    TagLib::ID3v2::Tag* tag = id3v2_of(target, true);
    if (tag == nullptr) return false;
    std::vector<std::string> bodies;
    if (!read_bin_array(reader, &bodies)) return false;
    const TagLib::ByteVector id(key.data(), static_cast<unsigned int>(key.size()));
    tag->removeFrames(id);
    for (const auto& body : bodies)
        tag->addFrame(make_id3v2_frame(tag, key, body));
    return true;
}

inline void set_id3v1_field(TagLib::ID3v1::Tag* tag, const std::string& key,
                            const std::string& value) {
    const TagLib::String text = tag_string(value);
    if (key == "TITLE") tag->setTitle(text);
    else if (key == "ARTIST") tag->setArtist(text);
    else if (key == "ALBUM") tag->setAlbum(text);
    else if (key == "COMMENT") tag->setComment(text);
    else if (key == "GENRE") tag->setGenre(text);
    else if (key == "DATE")
        tag->setYear(static_cast<unsigned int>(
            std::strtoul(value.c_str(), nullptr, 10)));
    else if (key == "TRACKNUMBER")
        tag->setTrack(static_cast<unsigned int>(
            std::strtoul(value.c_str(), nullptr, 10)));
}

inline bool apply_id3v1_entry(TagLib::File* target, const std::string& key,
                              mpack_reader_t* reader) {
    TagLib::ID3v1::Tag* tag = id3v1_of(target, true);
    if (tag == nullptr) return false;
    std::vector<std::string> values;
    if (!read_string_array(reader, &values)) return false;
    set_id3v1_field(tag, key, values.empty() ? std::string() : values.front());
    return true;
}

inline bool apply_ape_entry(TagLib::File* target, const std::string& key,
                            mpack_reader_t* reader) {
    TagLib::APE::Tag* tag = ape_of(target, true);
    if (tag == nullptr) return false;
    const uint32_t count = mpack_expect_array(reader);
    if (mpack_reader_error(reader) != mpack_ok) return false;
    if (count == 0) {
        mpack_done_array(reader);
        tag->removeItem(tag_string(key));
        return mpack_reader_error(reader) == mpack_ok;
    }
    const uint32_t type = mpack_expect_u32(reader);
    if (mpack_reader_error(reader) != mpack_ok) return false;
    if (type == static_cast<uint32_t>(TagLib::APE::Item::Binary)) {
        std::string data;
        if (!read_bin(reader, &data)) return false;
        mpack_done_array(reader);
        TagLib::APE::Item item(tag_string(key),
                               TagLib::ByteVector(data.data(),
                                                  static_cast<unsigned int>(
                                                      data.size())),
                               true);
        tag->setItem(tag_string(key), item);
        return mpack_reader_error(reader) == mpack_ok;
    }
    TagLib::StringList values;
    for (uint32_t i = 1; i < count; ++i) {
        std::string text;
        if (!read_str(reader, &text)) return false;
        values.append(tag_string(text));
    }
    mpack_done_array(reader);
    TagLib::APE::Item item(tag_string(key), values);
    item.setType(type == static_cast<uint32_t>(TagLib::APE::Item::Locator)
                     ? TagLib::APE::Item::Locator
                     : TagLib::APE::Item::Text);
    tag->setItem(tag_string(key), item);
    return mpack_reader_error(reader) == mpack_ok;
}

inline bool apply_xiph_entry(TagLib::File* target, const std::string& key,
                             mpack_reader_t* reader) {
    TagLib::Ogg::XiphComment* tag = xiph_of(target, true);
    if (tag == nullptr) return false;
    std::vector<std::string> values;
    if (!read_string_array(reader, &values)) return false;
    tag->removeFields(tag_string(key));
    for (const auto& value : values)
        tag->addField(tag_string(key), tag_string(value), false);
    return true;
}

inline bool apply_info_entry(TagLib::File* target, const std::string& key,
                             mpack_reader_t* reader) {
    TagLib::RIFF::Info::Tag* tag = info_of(target);
    if (tag == nullptr || key.size() != 4) return false;
    std::vector<std::string> values;
    if (!read_string_array(reader, &values)) return false;
    const TagLib::ByteVector id(key.data(), 4);
    if (values.empty()) tag->removeField(id);
    else tag->setFieldText(id, tag_string(values.front()));
    return true;
}

inline bool apply_generic_entry(TagLib::File* target, const std::string& key,
                                mpack_reader_t* reader) {
    TagLib::Tag* tag = target->tag();
    if (tag == nullptr) return false;
    std::vector<std::string> values;
    if (!read_string_array(reader, &values)) return false;
    TagLib::PropertyMap delta;
    TagLib::StringList list;
    for (const auto& value : values) list.append(tag_string(value));
    delta[tag_string(key)] = list;
    if (dynamic_cast<TagLib::ASF::File*>(target) != nullptr)
        apply_file_delta(target, delta);
    else
        apply_tag_delta(tag, delta);
    return true;
}

inline bool apply_mp4_entry(TagLib::File* target, const std::string& key,
                            mpack_reader_t* reader) {
    TagLib::MP4::Tag* tag = mp4_of(target);
    if (tag == nullptr) return false;
    const uint32_t count = mpack_expect_array(reader);
    if (mpack_reader_error(reader) != mpack_ok) return false;
    if (count == 0) {
        mpack_done_array(reader);
        tag->removeItem(tag_string(key));
        return mpack_reader_error(reader) == mpack_ok;
    }
    if (mpack_peek_tag(reader).type != mpack_type_map) return false;
    const uint32_t fields = mpack_expect_map(reader);
    uint32_t type = 0;
    uint32_t dataType = 0;
    TagLib::MP4::Item item;
    bool haveValue = false;
    for (uint32_t i = 0; i < fields; ++i) {
        std::string field;
        if (!read_str(reader, &field)) return false;
        if (field == "type") {
            type = mpack_expect_u32(reader);
        } else if (field == "dataType") {
            dataType = mpack_expect_u32(reader);
        } else if (field == "value") {
            haveValue = read_mp4_item_value(reader, type, &item);
        } else {
            if (!discard_value(reader)) return false;
        }
    }
    mpack_done_map(reader);
    mpack_done_array(reader);
    if (mpack_reader_error(reader) != mpack_ok || !haveValue) return false;
    item.setAtomDataType(static_cast<TagLib::MP4::AtomDataType>(dataType));
    tag->setItem(tag_string(key), item);
    return true;
}

inline bool apply_strip_entry(TagLib::File* target, const std::string& key,
                              mpack_reader_t* reader) {
    auto* flac = dynamic_cast<TagLib::FLAC::File*>(target);
    if (flac == nullptr) return false;
    std::vector<std::string> values;
    if (!read_string_array(reader, &values)) return false;
    int mask = 0;
    if (key == "id3v2" && !values.empty()) mask |= TagLib::FLAC::File::ID3v2;
    if (key == "id3v1" && !values.empty()) mask |= TagLib::FLAC::File::ID3v1;
    if (mask != 0) flac->strip(mask);
    return true;
}

inline bool read_chapter_list(mpack_reader_t* reader,
                              TagLib::MP4::ChapterList* out) {
    const uint32_t count = mpack_expect_array(reader);
    if (mpack_reader_error(reader) != mpack_ok) return false;
    for (uint32_t i = 0; i < count; ++i) {
        if (mpack_peek_tag(reader).type != mpack_type_map) return false;
        const uint32_t fields = mpack_expect_map(reader);
        std::string title;
        long long start = 0;
        for (uint32_t f = 0; f < fields; ++f) {
            std::string field;
            if (!read_str(reader, &field)) return false;
            if (field == "title") {
                if (!read_str(reader, &title)) return false;
            } else if (field == "start") {
                start = mpack_expect_i64(reader);
            } else if (!discard_value(reader)) {
                return false;
            }
        }
        mpack_done_map(reader);
        out->append(TagLib::MP4::Chapter(tag_string(title), start));
    }
    mpack_done_array(reader);
    return mpack_reader_error(reader) == mpack_ok;
}

inline bool apply_chapters_entry(TagLib::File* target, const std::string& key,
                                 mpack_reader_t* reader) {
    auto* mp4 = dynamic_cast<TagLib::MP4::File*>(target);
    if (mp4 == nullptr) return false;
    TagLib::MP4::ChapterList list;
    if (!read_chapter_list(reader, &list)) return false;
    if (key == "qtChapters") mp4->setQtChapters(list);
    else if (key == "neroChapters") mp4->setNeroChapters(list);
    return true;
}

inline bool apply_bwf_entry(TagLib::File* target, const std::string& key,
                            mpack_reader_t* reader) {
    const uint32_t count = mpack_expect_array(reader);
    if (mpack_reader_error(reader) != mpack_ok) return false;
    if (key == "bext") {
        if (count == 0) {
            mpack_done_array(reader);
            if (auto* wav = dynamic_cast<TagLib::RIFF::WAV::File*>(target))
                wav->setBEXTData(TagLib::ByteVector());
            else if (auto* flac = dynamic_cast<TagLib::FLAC::File*>(target))
                flac->setBEXTData(TagLib::ByteVector());
            return mpack_reader_error(reader) == mpack_ok;
        }
        std::string data;
        if (!read_bin(reader, &data)) return false;
        mpack_done_array(reader);
        const TagLib::ByteVector bytes(data.data(),
                                       static_cast<unsigned int>(data.size()));
        if (auto* wav = dynamic_cast<TagLib::RIFF::WAV::File*>(target))
            wav->setBEXTData(bytes);
        else if (auto* flac = dynamic_cast<TagLib::FLAC::File*>(target))
            flac->setBEXTData(bytes);
        return true;
    }
    if (key == "ixml") {
        if (count == 0) {
            mpack_done_array(reader);
            if (auto* wav = dynamic_cast<TagLib::RIFF::WAV::File*>(target))
                wav->setiXMLData(TagLib::String());
            else if (auto* flac = dynamic_cast<TagLib::FLAC::File*>(target))
                flac->setiXMLData(TagLib::String());
            return true;
        }
        std::string text;
        if (!read_str(reader, &text)) return false;
        mpack_done_array(reader);
        if (auto* wav = dynamic_cast<TagLib::RIFF::WAV::File*>(target))
            wav->setiXMLData(tag_string(text));
        else if (auto* flac = dynamic_cast<TagLib::FLAC::File*>(target))
            flac->setiXMLData(tag_string(text));
        return true;
    }
    mpack_done_array(reader);
    return mpack_reader_error(reader) == mpack_ok;
}

/** Read the typed `value` of one MP4 item, guided by its `type`. */
inline bool read_mp4_item_value(mpack_reader_t* reader, uint32_t type,
                                TagLib::MP4::Item* item) {
    using enum TagLib::MP4::Item::Type;
    const auto kind = static_cast<TagLib::MP4::Item::Type>(type);
    switch (kind) {
    case Bool:
        *item = TagLib::MP4::Item(mpack_expect_bool(reader));
        return mpack_reader_error(reader) == mpack_ok;
    case Int:
        *item = TagLib::MP4::Item(mpack_expect_i32(reader));
        return mpack_reader_error(reader) == mpack_ok;
    case Byte:
        *item = TagLib::MP4::Item(
            static_cast<unsigned char>(mpack_expect_u32(reader)));
        return mpack_reader_error(reader) == mpack_ok;
    case UInt:
        *item = TagLib::MP4::Item(mpack_expect_u32(reader));
        return mpack_reader_error(reader) == mpack_ok;
    case LongLong:
        *item = TagLib::MP4::Item(mpack_expect_i64(reader));
        return mpack_reader_error(reader) == mpack_ok;
    case IntPair: {
        const uint32_t fields = mpack_expect_array(reader);
        if (fields != 2) return false;
        const int first = mpack_expect_i32(reader);
        const int second = mpack_expect_i32(reader);
        mpack_done_array(reader);
        *item = TagLib::MP4::Item(first, second);
        return mpack_reader_error(reader) == mpack_ok;
    }
    case StringList: {
        std::vector<std::string> values;
        if (!read_string_array(reader, &values)) return false;
        TagLib::StringList list;
        for (const auto& value : values) list.append(tag_string(value));
        *item = TagLib::MP4::Item(list);
        return true;
    }
    case ByteVectorList: {
        std::vector<std::string> values;
        if (!read_bin_array(reader, &values)) return false;
        TagLib::ByteVectorList list;
        for (const auto& value : values)
            list.append(TagLib::ByteVector(value.data(),
                                           static_cast<unsigned int>(
                                               value.size())));
        *item = TagLib::MP4::Item(list);
        return true;
    }
    case CoverArtList: {
        const uint32_t count = mpack_expect_array(reader);
        TagLib::MP4::CoverArtList covers;
        for (uint32_t i = 0; i < count; ++i) {
            const uint32_t fields = mpack_expect_map(reader);
            int format = 0;
            std::string data;
            for (uint32_t f = 0; f < fields; ++f) {
                std::string field;
                if (!read_str(reader, &field)) return false;
                if (field == "format") {
                    format = static_cast<int>(mpack_expect_u32(reader));
                } else if (field == "data") {
                    if (!read_bin(reader, &data)) return false;
                } else if (!discard_value(reader)) {
                    return false;
                }
            }
            mpack_done_map(reader);
            covers.append(TagLib::MP4::CoverArt(
                static_cast<TagLib::MP4::CoverArt::Format>(format),
                TagLib::ByteVector(data.data(),
                                   static_cast<unsigned int>(data.size()))));
        }
        mpack_done_array(reader);
        *item = TagLib::MP4::Item(covers);
        return mpack_reader_error(reader) == mpack_ok;
    }
    case Stem: {
        std::string data;
        if (!read_bin(reader, &data)) return false;
        *item = TagLib::MP4::Item(TagLib::MP4::Stem(
            TagLib::ByteVector(data.data(),
                               static_cast<unsigned int>(data.size()))));
        return true;
    }
    default:
        return false;
    }
}

using EntryApplier = bool (*)(TagLib::File*, const std::string&,
                              mpack_reader_t*);

inline EntryApplier applier_for(std::string_view owner) {
    if (owner == "id3v2") return apply_id3v2_entry;
    if (owner == "id3v1") return apply_id3v1_entry;
    if (owner == "ape") return apply_ape_entry;
    if (owner == "xiph") return apply_xiph_entry;
    if (owner == "info") return apply_info_entry;
    if (owner == "mp4") return apply_mp4_entry;
    if (owner == "tag") return apply_generic_entry;
    if (owner == "strip") return apply_strip_entry;
    if (owner == "chapters") return apply_chapters_entry;
    if (owner == "bwf") return apply_bwf_entry;
    return nullptr;
}

/** Read a string and require it to name `expected` (our own wire order). */
inline bool expect_field(mpack_reader_t* reader, const char* expected) {
    std::string field;
    return read_str(reader, &field) && field == expected;
}

inline bool note_comment_entry(std::string_view owner, const std::string& key,
                               bool* commentTouched) {
    if (commentTouched == nullptr) return false;
    const bool id3v2 = owner == "id3v2" && (key == "COMM" || key == "TRCK");
    const bool id3v1 =
        owner == "id3v1" && (key == "COMMENT" || key == "TRACKNUMBER");
    if (id3v2 || id3v1) *commentTouched = true;
    return id3v2 || id3v1;
}

/**
 * Apply a diff produced by encode_diff. The wire is our own, so the shape is
 * strict: a record is {owner, entries}; an entry is {key, values}. Unknown
 * owners are rejected rather than silently skipped — a diff applied to the
 * wrong file must fail loudly.
 */
inline tl_error_code apply_diff(TagLib::File* target,
                                std::span<const uint8_t> data,
                                bool* commentTouched,
                                uint32_t* touchedOwners = nullptr) {
    if (target == nullptr) return TL_ERROR_INVALID_INPUT;
    if (data.empty()) return TL_SUCCESS;
    mpack_reader_t reader;
    mpack_reader_init_data(&reader, reinterpret_cast<const char*>(data.data()),
                           data.size());
    bool ok = true;
    const uint32_t records = mpack_expect_array(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) ok = false;
    if (ok && records > mpack_reader_remaining(&reader, nullptr)) ok = false;
    for (uint32_t r = 0; ok && r < records; ++r) {
        if (mpack_expect_map(&reader) != 2) {
            mpack_reader_flag_error(&reader, mpack_error_data);
            ok = false;
            break;
        }
        std::string owner;
        if (!expect_field(&reader, "owner") || !read_str(&reader, &owner) ||
            !expect_field(&reader, "entries")) {
            ok = false;
            break;
        }
        const EntryApplier apply = applier_for(owner);
        if (apply == nullptr) {
            ok = false;
            break;
        }
        if (touchedOwners != nullptr) {
            if (owner == "id3v2") *touchedOwners |= kTouchedId3v2;
            if (owner == "id3v1") *touchedOwners |= kTouchedId3v1;
            if (owner == "ape") *touchedOwners |= kTouchedApe;
        }
        const uint32_t entries = mpack_expect_array(&reader);
        if (mpack_reader_error(&reader) != mpack_ok ||
            entries > mpack_reader_remaining(&reader, nullptr) / 2) {
            ok = false;
            break;
        }
        for (uint32_t e = 0; ok && e < entries; ++e) {
            if (mpack_expect_map(&reader) != 2) {
                mpack_reader_flag_error(&reader, mpack_error_data);
                ok = false;
                break;
            }
            std::string key;
            if (!expect_field(&reader, "key") || !read_str(&reader, &key) ||
                !expect_field(&reader, "values")) {
                ok = false;
                break;
            }
            note_comment_entry(owner, key, commentTouched);
            ok = apply(target, key, &reader);
        }
        if (ok) mpack_done_array(&reader);
        if (ok) mpack_done_map(&reader);
        ok = ok && mpack_reader_error(&reader) == mpack_ok;
    }
    if (ok) mpack_done_array(&reader);
    const bool destroyed = mpack_reader_destroy(&reader) == mpack_ok;
    return ok && destroyed ? TL_SUCCESS : TL_ERROR_PARSE_FAILED;
}

} // namespace live_diff
} // namespace taglib_wasm
