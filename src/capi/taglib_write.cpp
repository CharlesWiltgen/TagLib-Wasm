/**
 * @fileoverview WASI C++ shim - write half.
 *
 * Decodes the MessagePack snapshot and applies it through the PropertyMap and
 * the format-specific appliers, then saves while preserving ID3v1/ID3v2 data.
 * Split out of taglib_shim.cpp (taglib-1zc.b6d).
 */

#include "taglib_shim.h"
#include "taglib_shim_common.h"
#include "taglib_live_bridge.h"
#include "core/vector_stream.h"
#include <span>
#include "taglib_pictures.h"
#include "taglib_ratings.h"
#include "taglib_chapters.h"
#include "taglib_synchronized.h"
#include "taglib_bwf.h"
#include "taglib_id3_strip.h"
#include "taglib_id3v2_frames.h"
#include "taglib_audio_props.h"
#include "taglib_mp4_atoms.h"
#include "taglib_mp4_properties.h"
#include "taglib_mp4_items.h"
#include "taglib_id3_duplicate.h"
#include "taglib_read_fallbacks.h"
#include "taglib_asf_multi_value.h"
#include "taglib_asf_properties.h"
#include "taglib_mp4_advisory.h"
#include "taglib_mp4_genre.h"
#include "taglib_intpair.h"
#include "core/taglib_msgpack_safe.h"
#include "core/taglib_core.h"

#include <fileref.h>
#include <tag.h>
#include <tpropertymap.h>
#include <tbytevector.h>
#include <tfilestream.h>
#include <tagunion.h>
#include <audioproperties.h>
#include <mpegfile.h>
#include <flacfile.h>
#include <mp4file.h>
#include <oggfile.h>
#include <vorbisfile.h>
#include <wavfile.h>
#include <opusfile.h>
#include <aifffile.h>
#include <apefile.h>
#include <wavpackfile.h>
#include <mpcfile.h>
#include <asffile.h>
#include <dsffile.h>
#include <trueaudiofile.h>
#include <oggflacfile.h>
#include <speexfile.h>
#include <dsdifffile.h>
#include <shortenfile.h>
#include <modfile.h>
#include <s3mfile.h>
#include <itfile.h>
#include <xmfile.h>
#include <matroskafile.h>

#include <mpack/mpack.h>

#include <array>
#include <cstdlib>
#include <cstring>
#include <iterator>
#include <memory>
#include <numeric>
#include <string>
#include <vector>

// MUST stay sorted (byte-wise strcmp) — this array is binary-searched.
// Audio/derived keys ride the same wire as tags (the WASI read merges them
// into the snapshot) but are never properties: writing them through the
// PropertyMap would materialize junk frames (e.g. TXXX:bitrateMode).
static constexpr std::array<const char*, 29> SKIP_KEYS = {{
    "bextData", "bitrate", "bitrateMode", "bitsPerSample", "channels",
    "chapters", "codec", "codecId", "containerFormat", "duration",
    "eventTimingCodes", "formatVersion",
    "id3Tags", "id3v2Frames", "isEncrypted", "isLossless", "ixml", "length",
    // "lyrics" stays skipped: the batch encoder ships the raw structured
    // key and this list keeps it off the PropertyMap (taglib-0mx removed
    // the dead complexProperties path, not this guard).
    "lengthMs", "lyrics", "mpegLayer", "mpegVersion", "outputGainDb",
    "pictures", "ratings", "sampleRate", "synchronizedLyrics", "track", "year",
}};

static bool should_skip(const char* key) {
    // A full `----:mean:name` key is the foreign-atom read channel
    // (taglib-5ibr). The atom already lives in the file's own bytes; pushing
    // the key through the PropertyMap would re-file it in Apple's namespace
    // under a mangled name. Never a property, whatever its case.
    if (strncmp(key, "----:", 5) == 0) return true;
    // Write-time directives ride `_`-prefixed pseudo-keys (_mp4ChapterStyle,
    // _stripId3, _mp4ItemNames, ...); never properties. Narrow to the
    // `_`+lowercase convention those keys use, so a legitimate user property
    // like an all-uppercase "_FOO" still round-trips (taglib-984r review).
    if (key[0] == '_' && key[1] >= 'a' && key[1] <= 'z') return true;
    int left = 0;
    int right = static_cast<int>(std::size(SKIP_KEYS)) - 1;
    while (left <= right) {
        const int mid = std::midpoint(left, right);
        const int cmp = strcmp(key, SKIP_KEYS[static_cast<size_t>(mid)]);
        if (cmp == 0) return true;
        if (cmp < 0) right = mid - 1;
        else left = mid + 1;
    }
    return false;
}

static const char* map_camel_to_prop(const char* key) {
    for (size_t i = 0; i < FIELD_MAP_SIZE; i++) {
        if (strcmp(key, FIELD_MAP[i].camel) == 0) return FIELD_MAP[i].prop;
    }
    return nullptr;
}

static const uint32_t MAX_STRING_VALUE_LEN = 1024 * 1024;  // 1 MB

/*! Read a msgpack string array into \a list, capped by the value limit. */
static tl_error_code read_string_list(mpack_reader_t& reader,
                                      TagLib::StringList& list) {
    const uint32_t arr_count = mpack_expect_array(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;

    for (uint32_t j = 0; j < arr_count; j++) {
        const uint32_t slen = mpack_expect_str(&reader);
        if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;
        if (!taglib_wasm::msgpack_has_remaining(&reader, slen)) {
            taglib_wasm::msgpack_flag_malformed(&reader);
            return TL_ERROR_PARSE_FAILED;
        }

        if (slen < 4096) {
            std::array<char, 4096> sbuf{};
            mpack_read_bytes(&reader, sbuf.data(), slen);
            mpack_done_str(&reader);
            sbuf[slen] = '\0';
            list.append(TagLib::String(std::string(sbuf.data(), slen),
                                       TagLib::String::UTF8));
        } else if (slen <= MAX_STRING_VALUE_LEN) {
            auto* heap = static_cast<char*>(malloc(slen + 1));
            if (!heap) return TL_ERROR_MEMORY_ALLOCATION;
            mpack_read_bytes(&reader, heap, slen);
            mpack_done_str(&reader);
            heap[slen] = '\0';
            list.append(TagLib::String(std::string(heap, slen),
                                       TagLib::String::UTF8));
            free(heap);
        } else {
            return TL_ERROR_PARSE_FAILED;
        }
        if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;
    }

    mpack_done_array(&reader);
    return (mpack_reader_error(&reader) == mpack_ok)
               ? TL_SUCCESS
               : TL_ERROR_PARSE_FAILED;
}

/*! Read a msgpack string scalar into \a value. */
static tl_error_code read_string_scalar(mpack_reader_t& reader,
                                        TagLib::String& value,
                                        bool& has_value) {
    const uint32_t vlen = mpack_expect_str(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;
    if (!taglib_wasm::msgpack_has_remaining(&reader, vlen)) {
        taglib_wasm::msgpack_flag_malformed(&reader);
        return TL_ERROR_PARSE_FAILED;
    }

    if (vlen < 4096) {
        std::array<char, 4096> vbuf{};
        mpack_read_bytes(&reader, vbuf.data(), vlen);
        mpack_done_str(&reader);
        vbuf[vlen] = '\0';
        if (vlen > 0) {
            value = TagLib::String(std::string(vbuf.data(), vlen),
                                   TagLib::String::UTF8);
            has_value = true;
        }
    } else if (vlen <= MAX_STRING_VALUE_LEN) {
        auto* heap = static_cast<char*>(malloc(vlen + 1));
        if (!heap) return TL_ERROR_MEMORY_ALLOCATION;
        mpack_read_bytes(&reader, heap, vlen);
        mpack_done_str(&reader);
        heap[vlen] = '\0';
        value = TagLib::String(std::string(heap, vlen), TagLib::String::UTF8);
        has_value = true;
        free(heap);
    } else {
        return TL_ERROR_PARSE_FAILED;
    }

    return (mpack_reader_error(&reader) == mpack_ok)
               ? TL_SUCCESS
               : TL_ERROR_PARSE_FAILED;
}

/*! Read a string/number/bool scalar; \a has_value false means "do not write". */
static tl_error_code read_scalar_value(mpack_reader_t& reader, mpack_tag_t tag,
                                       TagLib::String& value, bool& has_value) {
    has_value = false;
    if (tag.type == mpack_type_str) {
        return read_string_scalar(reader, value, has_value);
    }
    if (tag.type == mpack_type_uint) {
        const uint64_t num = mpack_expect_u64(&reader);
        if (num > 0 && num <= INT32_MAX) {
            value = TagLib::String::number(static_cast<int>(num));
            has_value = true;
        }
    } else if (tag.type == mpack_type_int) {
        const int64_t num = mpack_expect_i64(&reader);
        if (num != 0 && num >= INT32_MIN && num <= INT32_MAX) {
            value = TagLib::String::number(static_cast<int>(num));
            has_value = true;
        }
    } else if (tag.type == mpack_type_bool) {
        value = TagLib::String(mpack_expect_bool(&reader) ? "1" : "0");
        has_value = true;
    }
    return (mpack_reader_error(&reader) == mpack_ok)
               ? TL_SUCCESS
               : TL_ERROR_PARSE_FAILED;
}

/*! Decode one top-level `{key: value}` entry into the PropertyMap. */
static tl_error_code decode_property_entry(mpack_reader_t& reader,
                                           TagLib::PropertyMap& propMap) {
    const uint32_t klen = mpack_expect_str(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;

    std::array<char, 256> key{};
    if (klen >= key.size()) return TL_ERROR_PARSE_FAILED;
    mpack_read_bytes(&reader, key.data(), klen);
    mpack_done_str(&reader);
    key[klen] = '\0';
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;

    if (should_skip(key.data())) {
        taglib_wasm::discard_value(&reader);
        return TL_SUCCESS;
    }

    const mpack_tag_t tag = mpack_peek_tag(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;

    if (tag.type == mpack_type_array) {
        TagLib::StringList list;
        if (const tl_error_code rc = read_string_list(reader, list);
            rc != TL_SUCCESS) {
            return rc;
        }
        // An EMPTY list is the delta protocol's explicit clear (taglib-6ubi.22)
        // and is stored: the C++ side applies only the fields it is handed, so
        // a written field with no values must reach it to remove the atom.
        const char* mapped = map_camel_to_prop(key.data());
        if (mapped) {
            propMap[mapped] = list;
        } else {
            // Any non-skipped key reaches the PropertyMap verbatim.
            // Channel/pseudo keys are filtered by should_skip, so
            // raw lowercase wire names (ASF attributes like
            // "replaygain_track_gain", Xiph fields) survive the
            // round-trip — the old uppercase gate dropped them,
            // which made a no-op save DELETE the attribute
            // (taglib-984r review).
            propMap[key.data()] = list;
        }
        return TL_SUCCESS;
    }

    if (tag.type != mpack_type_str && tag.type != mpack_type_uint &&
        tag.type != mpack_type_int && tag.type != mpack_type_bool) {
        taglib_wasm::discard_value(&reader);
        return TL_SUCCESS;
    }

    TagLib::String value;
    bool has_value = false;
    if (const tl_error_code rc =
            read_scalar_value(reader, tag, value, has_value);
        rc != TL_SUCCESS) {
        return rc;
    }
    if (!has_value) return TL_SUCCESS;

    if (const char* mapped = map_camel_to_prop(key.data()); mapped) {
        propMap[mapped] = TagLib::StringList(value);
    } else {
        // Same verbatim rule as the array branch: should_skip filters
        // channel/pseudo keys, everything else is a real wire name.
        propMap[key.data()] = TagLib::StringList(value);
    }
    return TL_SUCCESS;
}

static tl_error_code decode_msgpack_to_propmap(
    const uint8_t* data, size_t len, TagLib::PropertyMap& propMap)
{
    mpack_reader_t reader;
    mpack_reader_init_data(&reader, reinterpret_cast<const char*>(data), len);

    const uint32_t count = mpack_expect_map(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) {
        mpack_reader_destroy(&reader);
        return TL_ERROR_PARSE_FAILED;
    }

    for (uint32_t i = 0; i < count; i++) {
        if (const tl_error_code rc = decode_property_entry(reader, propMap);
            rc != TL_SUCCESS) {
            mpack_reader_destroy(&reader);
            return rc;
        }
        if (mpack_reader_error(&reader) != mpack_ok) break;
    }

    mpack_done_map(&reader);
    mpack_error_t error = mpack_reader_destroy(&reader);
    return (error == mpack_ok) ? TL_SUCCESS : TL_ERROR_PARSE_FAILED;
}

static void apply_propmap(TagLib::File* file, const TagLib::PropertyMap& propMap) {
    // The callers reject a null file, but this function is the one that
    // dereferences it; keep the guard local so the analyzer can see it.
    if (!file) return;
    // No ID3v1 preservation here any more: the read path now reports ID3v1-only
    // values, so the incoming map already carries them and an absent key means
    // the caller genuinely dropped the field (taglib-nft5). The one exception is
    // the comment, whose merged value must not materialise as a second ID3v2
    // frame (taglib-o3sl).
    const auto commentGuard = taglib_wasm::capture_id3v2_comment_guard(file);
    // A hidden numeric TCON projects GENRE as [""]; writing the snapshot back
    // must not clear ID3v1's genre byte (taglib-nvn5).
    const auto genreGuard = taglib_wasm::capture_id3v1_genre_guard(file);
    // Prior properties are read ONLY when an incoming value is empty — see
    // echoesPriorEmpty below. file->properties() walks every frame allocating
    // a String/StringList per frame, so build it lazily on the first empty
    // hit instead of eagerly on every save (taglib-k3vw).

    // MP4 content advisory: apply to the native rtng item before the
    // PropertyMap write, and hand setProperties the effective map (a set
    // suppresses the freeform write; an empty list clears rtng and lets the
    // generic path clear any freeform atom) (taglib-an30). MP4 property writes
    // do NOT come through here (delta protocol, taglib-6ubi.22): this path is
    // the full-snapshot formats only.
    const TagLib::PropertyMap effective =
        taglib_wasm::normalize_advisory_write(file, propMap);

    // TagLib ignores untranslated keys for ASF (asftag.cpp:394); write them
    // as real attributes so nothing is silently dropped (taglib-984r).
    const TagLib::PropertyMap ignored = file->setProperties(effective);
    taglib_wasm::apply_asf_properties(file, effective, ignored);

    TagLib::Tag* tag = file->tag();
    if (!tag) return;

    // setProperties() keeps a frame whose projection matches the incoming map
    // (id3v2tag.cpp:450-453), so an unchanged empty value survives it. These
    // typed mirrors would then destroy it anyway — setGenre("") is defined as
    // removeFrames("TCON") — deleting a frame on a save that changed nothing
    // (taglib-yc1x). An empty value equal to what the file already held is a
    // round-trip echo, not an instruction, so the mirror is skipped.
    //
    // Note this needs no knowledge of caller intent: it compares against the
    // FILE, which is why it can live here and could not live in
    // normalizeTagInput, where the earlier attempt put it.
    // Why sampling AFTER setProperties is safe here (reviewed 2026-08-10):
    // a clear (incoming [""] over a stored non-empty value) deletes the old
    // frame and does NOT materialize an empty replacement on this TagLib
    // build — ID3v2 renders drop empty text frames, so the post-write read
    // sees the frame absent and the echo check correctly returns false
    // (measured: setProperties({genre:[""]}) removes TCON outright). The
    // only case the echo check must skip is a frame that already WAS empty
    // pre-write, which setProperties leaves untouched — identical before
    // and after the call. Lazy sampling is therefore behavior-neutral while
    // keeping the k3vw win for the common save.
    struct PriorCache {
        bool built = false;
        TagLib::PropertyMap map;
    };
    PriorCache prior;
    auto echoesPriorEmpty = [&prior, file](const char* key,
                                           const TagLib::String& incoming) {
        if (!incoming.isEmpty()) return false;
        if (!prior.built) {
            // Merged exactly as the read path builds the snapshot
            // (taglib_read.cpp encode_file_to_msgpack) — otherwise an ID3v1-only value would look
            // changed here when the caller never touched it.
            prior.map = file->properties();
            // Same order as the read path (taglib_read.cpp): union fallbacks
            // first, then the ID3v1-only fill.
            taglib_wasm::merge_secondary_tag_fallbacks(file, prior.map);
            taglib_wasm::merge_id3v1_only_properties(file, prior.map);
            prior.built = true;
        }
        auto p = prior.map.find(key);
        return p != prior.map.end() && p->second.size() == 1 &&
               p->second.front().isEmpty();
    };

    // Table-driven mirrors (taglib-hahs): each block used to repeat its key
    // literal twice — a wrong key in one call compiled, passed every test,
    // and silently reinstated the data-loss bug for one field. One table,
    // iterated once, has no second spelling to drift.
    struct Mirror {
        const char* key;
        void (TagLib::Tag::*setter)(const TagLib::String&);
    };
    static constexpr std::array<Mirror, 5> MIRRORS = {{
        {"TITLE", &TagLib::Tag::setTitle},
        {"ARTIST", &TagLib::Tag::setArtist},
        {"ALBUM", &TagLib::Tag::setAlbum},
        {"COMMENT", &TagLib::Tag::setComment},
        {"GENRE", &TagLib::Tag::setGenre},
    }};
    const bool xiphComment = taglib_wasm::has_xiph_comment(file);
    for (const auto& m : MIRRORS) {
        if (xiphComment && m.setter == &TagLib::Tag::setComment) continue;
        auto it = propMap.find(m.key);
        if (it != propMap.end() && it->second.size() == 1 &&
            !echoesPriorEmpty(m.key, it->second.front())) {
            (tag->*m.setter)(it->second.front());
        }
    }

    // LAST, and the ordering is load-bearing. ID3v2::Tag::setComment prefers a
    // bare frame and FALLS BACK to comments.front()->setText() when there is
    // none (id3v2tag.cpp:265). Withdrawing the bare frame before the COMMENT
    // mirror ran therefore aimed that mirror at the DESCRIBED frame and
    // overwrote its payload — an iTunes Sound Check value destroyed by a save
    // that changed nothing. Running after leaves the mirror a bare frame to
    // write to, and only then is it taken away again.
    taglib_wasm::apply_id3v2_comment_guard(file, commentGuard);
    taglib_wasm::apply_id3v1_genre_guard(file, genreGuard, effective);
    // NOTE: DATE is intentionally NOT mirrored to tag->setYear() here.
    // file->setProperties() above already wrote the full DATE string; calling
    // setYear(front().toInt()) would truncate "1975-10-31" back to 1975 and
    // overwrite it (taglib-bk7 / GitHub #23).
    //
    // TRACKNUMBER is omitted for exactly the same reason (taglib-qpl):
    // setTrack(front().toInt()) would rewrite a "3/12" or "03" that
    // setProperties() just stored correctly as a bare "3".
}

/**
 * The physical tag the read projection came from: the first non-empty member
 * of a TagUnion (the same member TagUnion::properties() reads), or the file's
 * single tag. Null when a union has no tag yet.
 */
static TagLib::Tag* projection_owner(TagLib::File* file)
{
    TagLib::Tag* tag = file->tag();
    auto* unionTag = dynamic_cast<TagLib::TagUnion*>(tag);
    if (unionTag == nullptr) return tag;
    for (int index = 0; index < 3; index++) {
        TagLib::Tag* member = (*unionTag)[index];
        if (member != nullptr && !member->isEmpty()) return member;
    }
    return nullptr;
}

/** Merge `delta` into one tag's own map and replace THAT tag only. */
static void apply_tag_delta(TagLib::File* file, TagLib::Tag* tag,
                            const TagLib::PropertyMap& delta)
{
    // Start from the file's OWN projection, not the tag's raw map: ASF's
    // untranslated attributes live in unsupportedData() and only the read
    // fallback surfaces them as keys. Without it a rebuild treats every
    // unknown attribute as omitted and deletes it.
    TagLib::PropertyMap merged = file->properties();
    taglib_wasm::merge_asf_unsupported_properties(file, merged);
    for (const auto& [key, values] : delta) {
        if (values.isEmpty()) merged.erase(key);
        else merged[key] = values;
    }
    const TagLib::PropertyMap ignored = tag->setProperties(merged);
    // ASF drops attributes it does not translate (asftag.cpp): write the
    // ignored keys as real attributes and remove the unknown attributes this
    // delta emptied (taglib-984r). No-op on every other format.
    taglib_wasm::apply_asf_properties(file, merged, ignored);
}

/**
 * Apply a live PropertyMap DELTA (taglib_live_bridge.h): the named fields
 * change and nothing else does.
 *
 * A replace-style file-level `setProperties` cannot express this. MPEG writes
 * every existing tag from the union projection (mpegfile.cpp), so a COMPOSER
 * write rewrote ID3v1's artist from ID3v2's, and apply_propmap's typed mirrors
 * (tagunion.cpp setUnion) then rewrote APEv2's too. Here the basic single-value
 * fields go through the same union typed setters a caller's `tag()` setter
 * uses, while DATE/TRACKNUMBER (raw strings) and every other key go to the tag
 * the projection came from. A secondary tag is never rebuilt from a value it
 * did not supply.
 */
static void apply_live_property_delta(TagLib::File* file,
                                      const TagLib::PropertyMap& delta)
{
    if (file == nullptr || delta.isEmpty()) return;
    TagLib::Tag* tag = file->tag();
    TagLib::Tag* owner = projection_owner(file);
    TagLib::PropertyMap ownerDelta;
    // ASF's typed setters write the content-description field while the file
    // may hold the same value as an attribute; only its PropertyMap write
    // erases both. Every key therefore goes to the owner map on ASF.
    const bool asf = dynamic_cast<TagLib::ASF::File*>(file) != nullptr;
    for (const auto& [key, values] : delta) {
        const bool basic = key == "TITLE" || key == "ARTIST" ||
                           key == "ALBUM" || key == "GENRE";
        if (!asf && basic && values.size() <= 1 && tag != nullptr) {
            // A hidden numeric TCON projects GENRE as [""]; writing that
            // projection back is a round-trip echo, not a clear — the frame
            // and ID3v1's genre byte must survive (taglib-yc1x/nvn5).
            if (key == "GENRE" && values.size() == 1 &&
                values.front().isEmpty()) {
                auto* mpeg = dynamic_cast<TagLib::MPEG::File*>(file);
                if (mpeg &&
                    taglib_wasm::id3v2_genre_is_hidden(mpeg->ID3v2Tag()))
                    continue;
            }
            const TagLib::String value =
                values.isEmpty() ? TagLib::String() : values.front();
            if (key == "TITLE") tag->setTitle(value);
            else if (key == "ARTIST") tag->setArtist(value);
            else if (key == "ALBUM") tag->setAlbum(value);
            else tag->setGenre(value);
            continue;
        }
        if (!asf && (key == "DATE" || key == "TRACKNUMBER") &&
            tag != nullptr) {
            // Numeric members of every tag get the parsed value (old
            // file-level setProperties wrote ID3v1's year/track too), and the
            // owner keeps the raw string: TDRC/TRCK can hold "1975-10-31" and
            // "3/12", ID3v1 only holds integers. The owner write runs last, so
            // the raw value wins wherever it is representable.
            const int number = values.isEmpty() ? 0 : values.front().toInt();
            if (key == "DATE") tag->setYear(static_cast<unsigned int>(number));
            else tag->setTrack(static_cast<unsigned int>(number));
            ownerDelta[key] = values;
            continue;
        }
        if (key == "COMMENT" && tag != nullptr) {
            if (asf || taglib_wasm::has_xiph_comment(file)) {
                // Xiph stores COMMENT as a first-class field.
                ownerDelta[key] = values;
                continue;
            }
            // The owner's own property map carries described COMM keys
            // ("COMMENT:iTunNORM"), so a bare-comment edit through it keeps
            // those frames; a typed union setComment("") deletes every COMM
            // frame. Secondary tags get the same typed comment the old union
            // mirror gave them (never an empty one, which would materialize a
            // tag that hides the owner's basics).
            ownerDelta[key] = values;
            const TagLib::String text =
                values.isEmpty() ? TagLib::String() : values.front();
            if (auto* unionTag = dynamic_cast<TagLib::TagUnion*>(tag)) {
                for (int index = 0; index < 3; index++) {
                    TagLib::Tag* member = (*unionTag)[index];
                    if (member != nullptr && member != owner &&
                        !member->isEmpty())
                        member->setComment(text);
                }
            }
            continue;
        }
        ownerDelta[key] = values;
    }
    if (ownerDelta.isEmpty()) return;
    if (owner == nullptr) {
        // No tag exists yet: the file's own setProperties creates the
        // format's default tag, and there is no secondary state to protect.
        file->setProperties(ownerDelta);
        return;
    }
    apply_tag_delta(file, owner, ownerDelta);
}

/*! Read one top-level entry; \a matched reports the wanted key was consumed. */
static bool read_mp4_key_list_entry(mpack_reader_t& reader, const char* want,
                                    std::vector<std::string>& names,
                                    bool& matched) {
    const uint32_t klen = mpack_expect_str(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return false;

    std::array<char, 64> key{};
    if (klen >= key.size()) {
        // A key too long to be ours: SKIP it and keep scanning. Breaking out
        // here abandoned the rest of the map, so one long user property key
        // encoded before "_mp4ItemNames" silently reverted the atom-casing
        // fix with no error (taglib-bnhl review).
        mpack_skip_bytes(&reader, klen);
        mpack_done_str(&reader);
        if (mpack_reader_error(&reader) != mpack_ok) return false;
        taglib_wasm::discard_value(&reader);
        return true;
    }
    mpack_read_bytes(&reader, key.data(), klen);
    mpack_done_str(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return false;
    key[klen] = '\0';

    if (strcmp(key.data(), want) != 0) {
        taglib_wasm::discard_value(&reader);
        return true;
    }

    const uint32_t count = mpack_expect_array(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return false;
    for (uint32_t j = 0; j < count; j++) {
        const uint32_t nlen = mpack_expect_str(&reader);
        if (mpack_reader_error(&reader) != mpack_ok) return false;
        if (nlen > 512) {
            mpack_skip_bytes(&reader, nlen);
            mpack_done_str(&reader);
            continue;
        }
        std::array<char, 513> nbuf{};
        mpack_read_bytes(&reader, nbuf.data(), nlen);
        mpack_done_str(&reader);
        if (mpack_reader_error(&reader) != mpack_ok) return false;
        nbuf[nlen] = '\0';
        names.emplace_back(nbuf.data());
    }
    mpack_done_array(&reader);
    matched = true;
    return mpack_reader_error(&reader) == mpack_ok;
}

/*!
 * Exact MP4 atom names the JS layer is creating this save, sent under the
 * reserved "_mp4ItemNames" key (setMP4Item's argument, or the canonical atom
 * name from the PROPERTIES table for a typed property). A name that is not yet
 * on disk cannot be captured from the file, so the caller has to supply it —
 * see taglib_mp4_atoms.h (taglib-bnhl).
 */
static std::vector<std::string> read_mp4_key_list(const uint8_t* data, size_t len,
                                                  const char* want)
{
    std::vector<std::string> names;
    mpack_reader_t reader;
    mpack_reader_init_data(&reader, reinterpret_cast<const char*>(data), len);
    const uint32_t map_count = mpack_expect_map(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) {
        mpack_reader_destroy(&reader);
        return names;
    }

    for (uint32_t i = 0; i < map_count; i++) {
        bool matched = false;
        if (!read_mp4_key_list_entry(reader, want, names, matched) || matched)
            break;
    }

    mpack_reader_destroy(&reader);
    return names;
}

static std::vector<std::string> read_mp4_item_names(const uint8_t* data, size_t len)
{
    return read_mp4_key_list(data, len, "_mp4ItemNames");
}

/*! Foreign-mean atom deletions queued by removeMP4Item (taglib-65nm). */
static std::vector<std::string> read_mp4_item_removals(const uint8_t* data, size_t len)
{
    return read_mp4_key_list(data, len, "_mp4ItemRemovals");
}

/*! Read one `{atomName: stringValue}` map into \a values. */
static void read_mp4_item_entries(
    mpack_reader_t& reader, std::vector<taglib_wasm::MP4ItemValue>& values) {
    const uint32_t count = mpack_expect_map(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return;

    for (uint32_t j = 0; j < count; j++) {
        const uint32_t nlen = mpack_expect_str(&reader);
        if (mpack_reader_error(&reader) != mpack_ok) return;
        std::array<char, 64> name{};
        if (nlen >= name.size()) {
            mpack_skip_bytes(&reader, nlen);
            mpack_done_str(&reader);
            if (mpack_reader_error(&reader) != mpack_ok) return;
            taglib_wasm::discard_value(&reader);
            continue;
        }
        mpack_read_bytes(&reader, name.data(), nlen);
        mpack_done_str(&reader);
        if (mpack_reader_error(&reader) != mpack_ok) return;
        name[nlen] = '\0';

        const uint32_t vlen = mpack_expect_str(&reader);
        if (mpack_reader_error(&reader) != mpack_ok) return;
        if (!taglib_wasm::msgpack_has_remaining(&reader, vlen)) {
            taglib_wasm::msgpack_flag_malformed(&reader);
            return;
        }
        std::string value;
        if (vlen < 4096) {
            std::array<char, 4096> buf{};
            mpack_read_bytes(&reader, buf.data(), vlen);
            mpack_done_str(&reader);
            buf[vlen] = '\0';
            value.assign(buf.data(), vlen);
        } else if (vlen <= MAX_STRING_VALUE_LEN) {
            // Same cap as the property decoder: a long raw item (lyrics,
            // for example) must not be dropped silently.
            auto* heap = static_cast<char*>(malloc(vlen + 1));
            if (!heap) return;
            mpack_read_bytes(&reader, heap, vlen);
            mpack_done_str(&reader);
            heap[vlen] = '\0';
            value.assign(heap, vlen);
            free(heap);
        } else {
            // The value is a string, fully consumed by skip+done_str; a
            // discard here would eat the NEXT entry's key and misalign the
            // whole map (taglib-5y0s review). Drop this entry only.
            mpack_skip_bytes(&reader, vlen);
            mpack_done_str(&reader);
            continue;
        }
        if (mpack_reader_error(&reader) != mpack_ok) return;
        values.emplace_back(name.data(), std::move(value), std::string());
    }
    mpack_done_map(&reader);
}

/*!
 * Exact-name raw MP4 item writes (`_mp4ItemValues`, taglib-5y0s): one entry
 * per atom name. The PropertyMap cannot express an unmapped 4CC — TagLib files
 * it as an Apple freeform twin — so the save applies these through setItem().
 */
static std::vector<taglib_wasm::MP4ItemValue>
read_mp4_item_values(const uint8_t* data, size_t len) {
    std::vector<taglib_wasm::MP4ItemValue> values;
    mpack_reader_t reader;
    mpack_reader_init_data(&reader, reinterpret_cast<const char*>(data), len);
    const uint32_t map_count = mpack_expect_map(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) {
        mpack_reader_destroy(&reader);
        return values;
    }
    for (uint32_t i = 0; i < map_count; i++) {
        const uint32_t klen = mpack_expect_str(&reader);
        if (mpack_reader_error(&reader) != mpack_ok) {
            mpack_reader_destroy(&reader);
            return values;
        }
        std::array<char, 64> key{};
        if (klen >= key.size()) {
            mpack_skip_bytes(&reader, klen);
            mpack_done_str(&reader);
            taglib_wasm::discard_value(&reader);
            continue;
        }
        mpack_read_bytes(&reader, key.data(), klen);
        mpack_done_str(&reader);
        if (mpack_reader_error(&reader) != mpack_ok) {
            mpack_reader_destroy(&reader);
            return values;
        }
        key[klen] = '\0';
        if (strcmp(key.data(), "_mp4ItemValues") != 0) {
            taglib_wasm::discard_value(&reader);
            continue;
        }
        read_mp4_item_entries(reader, values);
        break;
    }
    mpack_reader_destroy(&reader);
    return values;
}

/*! Read the `key` field of an edit. */
static tl_error_code read_edit_key(mpack_reader_t& reader, std::string& key) {
    const mpack_tag_t tag = mpack_peek_tag(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;
    if (tag.type != mpack_type_str) return TL_ERROR_INVALID_INPUT;
    const uint32_t key_len = mpack_expect_str(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;
    if (key_len == 0 || key_len > MAX_STRING_VALUE_LEN) {
        return TL_ERROR_INVALID_INPUT;
    }
    if (!taglib_wasm::msgpack_has_remaining(&reader, key_len)) {
        taglib_wasm::msgpack_flag_malformed(&reader);
        return TL_ERROR_PARSE_FAILED;
    }
    // No fixed key buffer: the log accepts the same long foreign keys the
    // item API does (ADR-010 decision 4).
    key.assign(key_len, '\0');
    mpack_read_bytes(&reader, key.data(), key_len);
    mpack_done_str(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;
    return TL_SUCCESS;
}

/*! Read the `type` field of an edit. */
static tl_error_code read_edit_type(mpack_reader_t& reader, int& type) {
    const mpack_tag_t tag = mpack_peek_tag(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;
    if (tag.type != mpack_type_int && tag.type != mpack_type_uint) {
        return TL_ERROR_INVALID_INPUT;
    }
    type = tag.type == mpack_type_uint
               ? static_cast<int>(mpack_expect_u32(&reader))
               : static_cast<int>(mpack_expect_i32(&reader));
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;
    if (type < 0 || type > 255) return TL_ERROR_INVALID_INPUT;
    return TL_SUCCESS;
}

/*! Read one binary value of an edit. */
static tl_error_code read_edit_value(mpack_reader_t& reader,
                                     TagLib::ByteVector& value) {
    const mpack_tag_t tag = mpack_peek_tag(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;
    if (tag.type != mpack_type_bin) return TL_ERROR_INVALID_INPUT;
    const uint32_t len = mpack_expect_bin(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;
    if (len > MAX_STRING_VALUE_LEN) return TL_ERROR_INVALID_INPUT;
    if (!taglib_wasm::msgpack_has_remaining(&reader, len)) {
        taglib_wasm::msgpack_flag_malformed(&reader);
        return TL_ERROR_PARSE_FAILED;
    }
    value = TagLib::ByteVector(len, 0);
    if (len > 0) mpack_read_bytes(&reader, value.data(), len);
    mpack_done_bin(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;
    return TL_SUCCESS;
}

/*! Read the `values` array of an edit. */
static tl_error_code read_edit_values(
    mpack_reader_t& reader, std::vector<TagLib::ByteVector>& values) {
    const mpack_tag_t tag = mpack_peek_tag(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;
    if (tag.type != mpack_type_array) return TL_ERROR_INVALID_INPUT;
    const uint32_t count = mpack_expect_array(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;
    for (uint32_t j = 0; j < count; j++) {
        TagLib::ByteVector value;
        const tl_error_code rc = read_edit_value(reader, value);
        if (rc != TL_SUCCESS) return rc;
        values.push_back(value);
    }
    mpack_done_array(&reader);  // values
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;
    return TL_SUCCESS;
}

/*! Read one `[key, type, values]` edit (ADR-010 decision 4). */
static tl_error_code read_mp4_atom_edit(mpack_reader_t& reader,
                                        taglib_wasm::MP4AtomEdit& edit) {
    const mpack_tag_t tag = mpack_peek_tag(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;
    if (tag.type != mpack_type_array) return TL_ERROR_INVALID_INPUT;
    if (mpack_expect_array(&reader) != 3) return TL_ERROR_INVALID_INPUT;
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;

    if (const tl_error_code rc = read_edit_key(reader, edit.key);
        rc != TL_SUCCESS) {
        return rc;
    }
    if (const tl_error_code rc = read_edit_type(reader, edit.type);
        rc != TL_SUCCESS) {
        return rc;
    }
    if (const tl_error_code rc = read_edit_values(reader, edit.values);
        rc != TL_SUCCESS) {
        return rc;
    }
    mpack_done_array(&reader);  // the [key, type, values] entry
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;
    return TL_SUCCESS;
}

/*! Read one map key of the `_mp4AtomEdits` payload. */
static tl_error_code read_log_key(mpack_reader_t& reader, std::string& key) {
    const mpack_tag_t tag = mpack_peek_tag(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;
    if (tag.type != mpack_type_str) return TL_ERROR_PARSE_FAILED;
    const uint32_t klen = mpack_expect_str(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;
    if (klen > MAX_STRING_VALUE_LEN ||
        !taglib_wasm::msgpack_has_remaining(&reader, klen)) {
        return TL_ERROR_PARSE_FAILED;
    }
    key.assign(klen, '\0');
    mpack_read_bytes(&reader, key.data(), klen);
    mpack_done_str(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;
    return TL_SUCCESS;
}

/*! Read the `_mp4AtomEdits` array into `edits`. */
static tl_error_code read_edit_list(
    mpack_reader_t& reader, std::vector<taglib_wasm::MP4AtomEdit>& edits) {
    const mpack_tag_t value_tag = mpack_peek_tag(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;
    if (value_tag.type != mpack_type_array) return TL_ERROR_INVALID_INPUT;
    const uint32_t count = mpack_expect_array(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;
    for (uint32_t j = 0; j < count; j++) {
        taglib_wasm::MP4AtomEdit edit;
        const tl_error_code rc = read_mp4_atom_edit(reader, edit);
        if (rc != TL_SUCCESS) return rc;
        edits.push_back(std::move(edit));
    }
    mpack_done_array(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;
    return TL_SUCCESS;
}

/*!
 * The ordered MP4 atom-edit log (`_mp4AtomEdits`, ADR-010 decision 4): one
 * `[key, type, values]` entry per atom, last write wins. A syntactically
 * malformed payload is TL_ERROR_PARSE_FAILED; a well-formed payload whose
 * entries are not edits is TL_ERROR_INVALID_INPUT. Nothing is applied here —
 * the caller validates the whole vector before replaying any edit.
 */
static tl_error_code read_mp4_atom_edits(
    const uint8_t* data, size_t len,
    std::vector<taglib_wasm::MP4AtomEdit>& edits) {
    mpack_reader_t reader;
    mpack_reader_init_data(&reader, reinterpret_cast<const char*>(data), len);
    const uint32_t map_count = mpack_expect_map(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) {
        mpack_reader_destroy(&reader);
        return TL_ERROR_PARSE_FAILED;
    }
    for (uint32_t i = 0; i < map_count; i++) {
        std::string key;
        if (const tl_error_code rc = read_log_key(reader, key);
            rc != TL_SUCCESS) {
            mpack_reader_destroy(&reader);
            return rc;
        }
        if (key != "_mp4AtomEdits") {
            taglib_wasm::discard_value(&reader);
            if (mpack_reader_error(&reader) != mpack_ok) {
                mpack_reader_destroy(&reader);
                return TL_ERROR_PARSE_FAILED;
            }
            continue;
        }
        if (const tl_error_code rc = read_edit_list(reader, edits);
            rc != TL_SUCCESS) {
            mpack_reader_destroy(&reader);
            return rc;
        }
        mpack_reader_destroy(&reader);
        return TL_SUCCESS;
    }
    mpack_reader_destroy(&reader);
    return TL_SUCCESS;
}

/*! MP3 save controls carried as `_id3v2Version` / `_id3v1Mode` pseudo-tags. */
struct Id3SaveOptions {
    int version = 4;     // 3 or 4
    int id3v1_mode = 0;  // 0=write, 1=keep, 2=remove, 3=none
    bool explicit_version = false;
    bool explicit_id3v1 = false;

    bool explicit_any() const { return explicit_version || explicit_id3v1; }
};

/*! Consume one key's value; only the two known numeric directives apply. */
static void apply_id3_save_option(mpack_reader_t& reader, const char* key,
                                  mpack_tag_t tag, Id3SaveOptions& opts) {
    const bool is_version = strcmp(key, "_id3v2Version") == 0;
    const bool is_mode = strcmp(key, "_id3v1Mode") == 0;
    if (const bool numeric =
            tag.type == mpack_type_uint || tag.type == mpack_type_int;
        !numeric || (!is_version && !is_mode)) {
        taglib_wasm::discard_value(&reader);
        return;
    }

    const int64_t value =
        tag.type == mpack_type_uint
            ? static_cast<int64_t>(mpack_expect_u64(&reader))
            : mpack_expect_i64(&reader);
    if (is_version) {
        if (value != 3 && value != 4) return;
        opts.version = static_cast<int>(value);
        opts.explicit_version = true;
        return;
    }
    if (value < 0 || value > 2) return;
    opts.id3v1_mode = static_cast<int>(value);
    opts.explicit_id3v1 = true;
}

/*! Read the MP3 save directives; absent keys keep the historical defaults. */
static Id3SaveOptions read_id3_save_options(const uint8_t* data, size_t len) {
    Id3SaveOptions opts;
    mpack_reader_t reader;
    mpack_reader_init_data(&reader, reinterpret_cast<const char*>(data), len);
    const uint32_t map_count = mpack_expect_map(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) {
        mpack_reader_destroy(&reader);
        return opts;
    }
    for (uint32_t i = 0; i < map_count; i++) {
        const uint32_t klen = mpack_expect_str(&reader);
        if (mpack_reader_error(&reader) != mpack_ok) {
            mpack_reader_destroy(&reader);
            return opts;
        }

        std::array<char, 64> key{};
        if (klen >= key.size()) {
            mpack_skip_bytes(&reader, klen);
            mpack_done_str(&reader);
            taglib_wasm::discard_value(&reader);
            continue;
        }
        mpack_read_bytes(&reader, key.data(), klen);
        mpack_done_str(&reader);
        if (mpack_reader_error(&reader) != mpack_ok) {
            mpack_reader_destroy(&reader);
            return opts;
        }
        key[klen] = '\0';

        apply_id3_save_option(reader, key.data(), mpack_peek_tag(&reader),
                              opts);
    }
    mpack_reader_destroy(&reader);
    return opts;
}

/*!
 * Save `file`, keeping MPEG's ID3v1<->ID3v2 sync from destroying tag data.
 *
 * Two distinct cases need the DoNotDuplicate save mode, and they are NOT
 * interchangeable:
 *
 *  - taglib-b67 (`raw_frames_written`): a raw write to an ID3v1-mapped frame ID
 *    must skip the sync ENTIRELY. An UnknownFrame is unreadable to Tag's typed
 *    getters, so any sync — including the lossless one below — reads "" and
 *    clobbers the raw bytes.
 *  - taglib-9m0w: a TRCK/TDRC that merely narrows to 0 ("A1", "unknown") is
 *    deleted by TagLib's pass, so we run an equivalent pass ourselves first and
 *    then suppress TagLib's. Skipping it outright would be wrong here — the sync
 *    still has a job in both directions.
 */
static bool save_preserving_id3(TagLib::File* file, bool raw_frames_written,
                                const Id3SaveOptions& opts) {
    // ASF multi-value attributes are rotated by TagLib's render+parse
    // (ECDO/MLO split); right-rotate before render, restore after save
    // (taglib-ilrg). Inert for every other format.
    taglib_wasm::ASFMultiValueRotationGuard asfGuard(file);
    auto* mpeg = dynamic_cast<TagLib::MPEG::File*>(file);
    if (!mpeg) return file->save();  // save options are MP3-only

    if (opts.explicit_any()) {
        const auto version = opts.version == 3 ? TagLib::ID3v2::v3
                                               : TagLib::ID3v2::v4;
        switch (opts.id3v1_mode) {
            case 2:  // remove: strip ID3v1, then write ID3v2 only
                mpeg->strip(TagLib::MPEG::File::ID3v1);
                return mpeg->save(TagLib::MPEG::File::ID3v2,
                                  TagLib::File::StripNone, version,
                                  TagLib::File::DoNotDuplicate);
            case 1:  // keep: write ID3v2 only, leaving ID3v1/APE untouched
                return mpeg->save(TagLib::MPEG::File::ID3v2,
                                  TagLib::File::StripNone, version,
                                  TagLib::File::DoNotDuplicate);
            case 0:
            default:  // write: sync ID3v1 from ID3v2 (default behavior)
                if (raw_frames_written) {
                    return mpeg->save(TagLib::MPEG::File::AllTags,
                                      TagLib::File::StripOthers, version,
                                      TagLib::File::DoNotDuplicate);
                }
                if (taglib_wasm::id3_duplicate_would_destroy(mpeg)) {
                    taglib_wasm::duplicate_id3_tags_losslessly(mpeg);
                    return mpeg->save(TagLib::MPEG::File::AllTags,
                                      TagLib::File::StripOthers, version,
                                      TagLib::File::DoNotDuplicate);
                }
                return mpeg->save(TagLib::MPEG::File::AllTags,
                                  TagLib::File::StripOthers, version,
                                  TagLib::File::Duplicate);
        }
    }

    bool skip_taglib_duplicate = raw_frames_written;
    if (!skip_taglib_duplicate && taglib_wasm::id3_duplicate_would_destroy(mpeg)) {
        taglib_wasm::duplicate_id3_tags_losslessly(mpeg);
        skip_taglib_duplicate = true;
    }
    if (!skip_taglib_duplicate) return file->save();

    return mpeg->save(TagLib::MPEG::File::AllTags, TagLib::File::StripOthers,
                      TagLib::ID3v2::v4, TagLib::File::DoNotDuplicate);
}

/*!
 * Apply the save's property and exact-atom channels.
 *
 * MP4 is a DELTA protocol (taglib-6ubi.22): the incoming map holds only the
 * fields the caller wrote, so it is applied field by field — never through
 * TagLib's replace-style setProperties(). Every other format still ships its
 * full snapshot and keeps the replace-style path it has always used.
 */
static void apply_tag_channels(TagLib::File* file, TagLib::PropertyMap& propMap,
                               const uint8_t* tags_msgpack,
                               size_t tags_msgpack_len) {
    // Foreign-mean atom deletions queued by removeMP4Item: the PropertyMap
    // cannot express them, so delete them here (taglib-65nm).
    apply_mp4_item_removals(
        file, read_mp4_item_removals(tags_msgpack, tags_msgpack_len));
    // Exact-name raw item writes are explicit atom writes; they must not seed
    // the written-property delta (a read snapshot there used to rewrite an
    // untouched genre atom). A later property write to the same field wins.
    taglib_wasm::apply_mp4_item_values(
        file, read_mp4_item_values(tags_msgpack, tags_msgpack_len), nullptr);

    if (dynamic_cast<TagLib::MP4::File*>(file) != nullptr) {
        // The map is the written-fields delta; `_mp4ItemNames` carries the
        // exact casing of atoms the caller is creating (taglib-bnhl). Freeform
        // atom deltas ride `_mp4AtomEdits`, which replays last.
        taglib_wasm::apply_mp4_written_properties(
            file, propMap,
            read_mp4_item_names(tags_msgpack, tags_msgpack_len));
        return;
    }

    if (taglib_wasm::uses_intpair_format(file)) {
        taglib_wasm::merge_intpair_properties(propMap);
    }
    apply_propmap(file, propMap);
}

static tl_error_code write_to_path(const char* path,
                                   const uint8_t* tags_msgpack, size_t tags_msgpack_len) {
    try {
        TagLib::PropertyMap propMap;
        if (tl_error_code rc = decode_msgpack_to_propmap(tags_msgpack, tags_msgpack_len, propMap);
            rc != TL_SUCCESS) return rc;
        // The MP4 atom-edit log is read (and structurally rejected) before any
        // mutation; it replays last, after every property/structured channel.
        std::vector<taglib_wasm::MP4AtomEdit> atom_edits;
        if (tl_error_code rc = read_mp4_atom_edits(tags_msgpack,
                                                   tags_msgpack_len,
                                                   atom_edits);
            rc != TL_SUCCESS) return rc;

        TagLib::FileRef ref(path);
        if (ref.isNull() || !ref.tag()) return TL_ERROR_IO_WRITE;

        // The save opens a fresh MP4::File; the read/open genre rule must run
        // here too or a bare save re-renders ©gen from the folded gnre value.
        taglib_wasm::resolve_mp4_genre_precedence(ref.file());

        apply_tag_channels(ref.file(), propMap, tags_msgpack,
                           tags_msgpack_len);
        auto tags_span = std::span<const uint8_t>(tags_msgpack, tags_msgpack_len);
        apply_pictures_from_msgpack(ref.file(), tags_span);
        apply_ratings_from_msgpack(ref.file(), tags_span);
        apply_chapters_from_msgpack(ref.file(), tags_span);
        apply_synchronized_from_msgpack(ref.file(), tags_span);
        apply_bwf_from_msgpack(ref.file(), tags_span);
        apply_id3_strip_from_msgpack(ref.file(), tags_msgpack, tags_msgpack_len);
        // Raw id3v2Frames apply runs after propmap/strip so a raw write always
        // wins over a same-save typed write to the same ID (see I3 spec note).
        std::set<std::string> raw_written;
        std::set<std::string> raw_removed;
        apply_id3v2_frames_from_msgpack(ref.file(), tags_msgpack,
                                         tags_msgpack_len, &raw_written,
                                         &raw_removed);
        const bool needs_no_duplicate = !raw_written.empty();

        // ADR-010 decision 4: the atom-edit log is the LAST mutation, after the
        // property map, the freeform name restore and every structured channel.
        if (!taglib_wasm::replay_mp4_atom_edits(ref.file(), atom_edits)) {
            return TL_ERROR_INVALID_INPUT;
        }

        if (const Id3SaveOptions id3_options =
                read_id3_save_options(tags_msgpack, tags_msgpack_len);
            !save_preserving_id3(ref.file(), needs_no_duplicate, id3_options)) {
            return TL_ERROR_IO_WRITE;
        }
        return TL_SUCCESS;
    } catch (...) {
        // Boundary catch: TagLib can throw from any format's parser; no
        // exception may cross the extern "C" surface (S2738 deliberate).
        return TL_ERROR_PARSE_FAILED;
    }
}

static tl_error_code write_to_buffer(const uint8_t* buf, size_t len,
                                     const uint8_t* tags_msgpack, size_t tags_msgpack_len,
                                     uint8_t** out_buf, size_t* out_size) {
    try {
        TagLib::PropertyMap propMap;
        if (tl_error_code rc = decode_msgpack_to_propmap(tags_msgpack, tags_msgpack_len, propMap);
            rc != TL_SUCCESS) return rc;
        std::vector<taglib_wasm::MP4AtomEdit> atom_edits;
        if (tl_error_code rc = read_mp4_atom_edits(tags_msgpack,
                                                   tags_msgpack_len,
                                                   atom_edits);
            rc != TL_SUCCESS) return rc;

        taglib_wasm::VectorStream stream(
            std::span<const char>(reinterpret_cast<const char*>(buf), len));

        tl_format format = tl_detect_format(buf, len);
        std::unique_ptr<TagLib::File> file(create_file_for_format(format, &stream));
        TagLib::FileRef ref_fallback;
        TagLib::File* f = nullptr;

        if (file && file->isValid() && file->tag()) {
            f = file.get();
        } else {
            file.reset();
            ref_fallback = TagLib::FileRef(&stream);
            if (ref_fallback.isNull() || !ref_fallback.tag()) return TL_ERROR_PARSE_FAILED;
            f = ref_fallback.file();
        }

        // Same open-time genre rule as the read boundary and write_to_path.
        taglib_wasm::resolve_mp4_genre_precedence(f);

        apply_tag_channels(f, propMap, tags_msgpack, tags_msgpack_len);
        auto tags_span = std::span<const uint8_t>(tags_msgpack, tags_msgpack_len);
        apply_pictures_from_msgpack(f, tags_span);
        apply_ratings_from_msgpack(f, tags_span);
        apply_chapters_from_msgpack(f, tags_span);
        apply_synchronized_from_msgpack(f, tags_span);
        apply_bwf_from_msgpack(f, tags_span);
        apply_id3_strip_from_msgpack(f, tags_msgpack, tags_msgpack_len);
        // Raw id3v2Frames apply runs after propmap/strip so a raw write always
        // wins over a same-save typed write to the same ID (see I3 spec note).
        std::set<std::string> raw_written;
        std::set<std::string> raw_removed;
        apply_id3v2_frames_from_msgpack(f, tags_msgpack, tags_msgpack_len,
                                         &raw_written, &raw_removed);
        const bool needs_no_duplicate = !raw_written.empty();

        // ADR-010 decision 4: last mutation, after the property map and every
        // structured channel.
        if (!taglib_wasm::replay_mp4_atom_edits(f, atom_edits)) {
            return TL_ERROR_INVALID_INPUT;
        }

        if (const Id3SaveOptions id3_options =
                read_id3_save_options(tags_msgpack, tags_msgpack_len);
            !save_preserving_id3(f, needs_no_duplicate, id3_options))
            return TL_ERROR_IO_WRITE;

        *out_size = stream.bufSize();
        *out_buf = (uint8_t*)malloc(stream.bufSize());
        if (!*out_buf) return TL_ERROR_MEMORY_ALLOCATION;
        memcpy(*out_buf, stream.bufData(), stream.bufSize());
        return TL_SUCCESS;
    } catch (...) {
        // Boundary catch: same rule as write_to_path (S2738 deliberate).
        return TL_ERROR_PARSE_FAILED;
    }
}

namespace taglib_wasm {

void apply_property_map(TagLib::File* file, const TagLib::PropertyMap& map) {
    // The int-pair fold is part of every property-map write on the formats
    // that store a number and its total in one field (TRCK/trkn). The save
    // path runs it in apply_tag_channels; the live path must too or a separate
    // TRACKTOTAL write lands in a non-standard frame.
    TagLib::PropertyMap props = map;
    if (taglib_wasm::uses_intpair_format(file)) {
        taglib_wasm::merge_intpair_properties(props);
    }
    apply_propmap(file, props);
}

tl_error_code apply_live_property_map(TagLib::File* file,
                                      std::span<const uint8_t> data) {
    if (file == nullptr) return TL_ERROR_INVALID_INPUT;
    TagLib::PropertyMap propMap;
    if (tl_error_code rc = decode_msgpack_to_propmap(data.data(), data.size(), propMap);
        rc != TL_SUCCESS) {
        return rc;
    }
    if (dynamic_cast<TagLib::MP4::File*>(file) != nullptr) {
        apply_mp4_written_properties(
            file, propMap, read_mp4_item_names(data.data(), data.size()));
    } else {
        // A live map is a DELTA (taglib_live_bridge.h): the int-pair fold
        // still runs, but each named field goes to its physical owner instead
        // of replacing every tag from the union projection.
        if (taglib_wasm::uses_intpair_format(file)) {
            taglib_wasm::merge_intpair_properties(propMap);
        }
        apply_live_property_delta(file, propMap);
    }
    return TL_SUCCESS;
}

tl_error_code apply_live_write_map(TagLib::File* file,
                                   std::span<const uint8_t> data,
                                   std::set<std::string>* rawMappedIdsWritten,
                                   std::set<std::string>* rawMappedIdsRemoved) {
    if (file == nullptr) return TL_ERROR_INVALID_INPUT;
    if (data.empty()) return TL_SUCCESS;

    // Property fields and directives first: decode_msgpack_to_propmap skips
    // the structured channels and the `_`-prefixed directives.
    TagLib::PropertyMap propMap;
    if (tl_error_code rc = decode_msgpack_to_propmap(data.data(), data.size(), propMap);
        rc != TL_SUCCESS) {
        return rc;
    }
    std::vector<taglib_wasm::MP4AtomEdit> atomEdits;
    if (tl_error_code rc =
            read_mp4_atom_edits(data.data(), data.size(), atomEdits);
        rc != TL_SUCCESS) {
        return rc;
    }

    // Same order as the save path (taglib_write.cpp apply_tag_channels):
    // exact-item removals, exact-item writes, then the property surface.
    apply_mp4_item_removals(file,
                            read_mp4_item_removals(data.data(), data.size()));
    apply_mp4_item_values(file,
                          read_mp4_item_values(data.data(), data.size()), nullptr);
    if (dynamic_cast<TagLib::MP4::File*>(file) != nullptr) {
        apply_mp4_written_properties(
            file, propMap, read_mp4_item_names(data.data(), data.size()));
    } else if (!propMap.isEmpty()) {
        apply_live_property_delta(file, propMap);
    }

    tl_error_code rc = apply_pictures_from_msgpack(file, data);
    if (rc == TL_SUCCESS) rc = apply_ratings_from_msgpack(file, data);
    if (rc == TL_SUCCESS) rc = apply_chapters_from_msgpack(file, data);
    if (rc == TL_SUCCESS) rc = apply_synchronized_from_msgpack(file, data);
    if (rc == TL_SUCCESS) rc = apply_bwf_from_msgpack(file, data);
    if (rc == TL_SUCCESS)
        rc = apply_id3_strip_from_msgpack(file, data.data(), data.size());
    if (rc != TL_SUCCESS) return rc;

    rc = apply_id3v2_frames_from_msgpack(file, data.data(), data.size(),
                                         rawMappedIdsWritten,
                                         rawMappedIdsRemoved);
    if (rc != TL_SUCCESS) return rc;

    // The atom-edit log is the last mutation, after every property and
    // structured channel (ADR-010 decision 4).
    return taglib_wasm::replay_mp4_atom_edits(file, atomEdits)
               ? TL_SUCCESS
               : TL_ERROR_INVALID_INPUT;
}

} // namespace taglib_wasm

extern "C" {

tl_error_code taglib_write_shim(const char* path, const uint8_t* buf, size_t len,
                                const uint8_t* tags_msgpack, size_t tags_msgpack_len,
                                uint8_t** out_buf, size_t* out_size) {
    if (!tags_msgpack || tags_msgpack_len == 0) {
        return TL_ERROR_INVALID_INPUT;
    }

    if (path && path[0] != '\0') {
        return write_to_path(path, tags_msgpack, tags_msgpack_len);
    } else if (buf && len > 0) {
        if (!out_buf || !out_size) return TL_ERROR_INVALID_INPUT;
        *out_buf = nullptr;
        *out_size = 0;
        return write_to_buffer(buf, len, tags_msgpack, tags_msgpack_len, out_buf, out_size);
    } else {
        return TL_ERROR_INVALID_INPUT;
    }
}

} // extern "C"
