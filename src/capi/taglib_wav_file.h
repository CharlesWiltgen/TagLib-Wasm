/**
 * @fileoverview The INFO list and the broadcast data of a WAV file: reading all text, and
 * keeping what no edit concerns.
 *
 * THE TAGLIB BEHAVIOR. RIFF::Info::Tag reads text as UTF-8 only, and reads any other as
 * empty; many Windows programs write Latin-1. It has one value for a name, so of two fields
 * with one name the last one counts. It takes a byte of padding for granted behind a field
 * of odd size, and stops at a field that states more than there is. It reads the first INFO
 * list alone. A save removes every INFO list and writes one with what was read: an edit of
 * the title deletes all the rest (taglib-mfmy.163).
 *
 * TagLib-Wasm reads the lists itself and gives TagLib's tag what they show: text that is not
 * UTF-8 as Latin-1, as in a Vorbis comment (taglib_xiph_fields.h), and of two values the one
 * that TagLib picks. After TagLib's save, a field that no edit concerns has its own bytes.
 * An edited one is written once, by TagLib's rules. What cannot be read (a name that is no
 * text, an older value, all from a field with a wrong size on) goes only when its field is
 * edited or, by remove_unread_wav_info(), when all text is cleared.
 *
 * Of several bext or iXML chunks TagLib reads the last, and a save deletes the others. It
 * deletes iXML that is not UTF-8 too, which it reads as empty. Here all chunks of a kind keep
 * their bytes until that kind is edited, as in a FLAC (taglib_flac_save.h).
 *
 * DELETE this file when tests/wav-info.test.ts and tests/riff-repeated-chunks.test.ts pass
 * without it.
 */
#pragma once

#include "taglib_riff_sizes.h"

#include <riff/riffutils.h>
#include <tbytevector.h>
#include <tmap.h>
#include <tstring.h>
#include <wavfile.h>

#include <algorithm>
#include <map>
#include <optional>
#include <set>
#include <vector>

namespace taglib_wasm {

/** A WAV file whose save keeps the bytes of all text that no edit concerns. */
class WavFile : public TagLib::RIFF::WAV::File {
public:
    using TagLib::RIFF::WAV::File::File;

    /** Once the file is read: note its broadcast data, and read its INFO lists. */
    void note_opened() {
        bext_ = chunks_named("bext");
        ixml_ = chunks_named("iXML");
        read_info();
    }

    // These hide TagLib's, which are not virtual.
    void setBEXTData(const TagLib::ByteVector& data) {
        if (!data.isEmpty() && data == BEXTData()) return;
        bext_.reset();
        TagLib::RIFF::WAV::File::setBEXTData(data);
    }
    void setiXMLData(const TagLib::String& data) {
        if (!data.isEmpty() && data == iXMLData()) return;
        ixml_.reset();
        TagLib::RIFF::WAV::File::setiXMLData(data);
    }

    /** Whether it has INFO text that properties() does not show. */
    bool holds_unread_info() const {
        TagLib::Map<TagLib::ByteVector, int> count;
        const auto shown = InfoTag()->fieldListMap();
        return !rests_.empty() ||
               std::any_of(shown.begin(), shown.end(),
                           [](const auto& field) { return !is_property(field.first); }) ||
               std::any_of(fields_.begin(), fields_.end(), [&count](const Field& field) {
                   return !field.isText || ++count[field.name] > 1;
               });
    }
    void remove_unread_info() {
        auto* tag = InfoTag();
        for (const auto& [name, text] : tag->fieldListMap()) {
            if (!is_property(name)) tag->removeField(name);
        }
        rests_.clear();
        fields_.erase(std::remove_if(fields_.begin(), fields_.end(),
                                     [](const Field& field) { return !field.isText; }),
                      fields_.end());
    }

    bool save() override {
        const Contents lists = info_after_edits();
        if (!TagLib::RIFF::WAV::File::save()) return false;
        put_back("bext", bext_);
        put_back("iXML", ixml_);
        if (!lists.empty()) write_info(lists);
        return true;
    }

private:
    static constexpr unsigned int kHeader = 8;
    using Contents = std::vector<TagLib::ByteVector>;

    /** Give TagLib's tag the text that it did not read. */
    void read_info() {
        const std::vector<TagLib::ByteVector> lists = info_lists();
        if (lists.empty()) return;
        // Of two values the last one counts, and those of the first list before any other.
        for (auto list = lists.rbegin(); list != lists.rend(); ++list) add_fields(*list);
        for (const Field& field : fields_) {
            if (field.isText) shown_[field.name] = field.text;
        }
        auto* tag = InfoTag();
        for (const auto& [name, text] : tag->fieldListMap()) {
            if (!shown_.contains(name)) tag->removeField(name);
        }
        for (const auto& [name, text] : shown_) {
            if (tag->fieldText(name) != text) tag->setFieldText(name, text);
        }
    }

    struct Field {
        TagLib::ByteVector name;
        TagLib::String text;
        /** The name and size in front, and the padding. */
        TagLib::ByteVector bytes;
        /** Whether it can be read. */
        bool isText = false;
    };

    void write_info(const Contents& lists) {
        if (info_lists() == lists) return;
        for (unsigned int i = chunkCount(); i-- > 0;) {
            if (is_info(i)) removeChunk(i);
        }
        for (const auto& list : lists) setChunkData("LIST", list, true);
    }

    /** Whether TagLib has a property for the field \a name. */
    static bool is_property(const TagLib::ByteVector& name) {
        TagLib::RIFF::Info::Tag tag;
        tag.setFieldText(name, "x");
        const TagLib::PropertyMap properties = tag.properties();
        return !properties.isEmpty();
    }

    Contents chunks_named(const char* name) {
        Contents contents;
        for (unsigned int i = 0; i < chunkCount(); ++i) {
            if (chunkName(i) == name) contents.push_back(chunkData(i));
        }
        return contents;
    }

    /** After TagLib's save: the chunks \a name as they were, unless they were edited. */
    void put_back(const char* name, const std::optional<Contents>& opened) {
        if (!opened || chunks_named(name) == *opened) return;
        removeChunk(name);
        for (const auto& content : *opened) RiffChunks::add_chunk(*this, name, content);
    }

    bool is_info(unsigned int i) {
        return chunkName(i) == "LIST" && chunkData(i).startsWith("INFO");
    }

    std::vector<TagLib::ByteVector> info_lists() {
        std::vector<TagLib::ByteVector> lists;
        for (unsigned int i = 0; i < chunkCount(); ++i) {
            if (is_info(i)) lists.push_back(chunkData(i));
        }
        return lists;
    }

    /** Where the field at \a at of \a list ends, without padding; 0 if none fits there. */
    static unsigned int field_end(const TagLib::ByteVector& list, unsigned int at) {
        if (at > list.size() || list.size() - at < kHeader) return 0;
        const unsigned int size = list.toUInt(at + 4, false);
        return size > list.size() - at - kHeader ? 0 : at + kHeader + size;
    }

    static bool has_field(const TagLib::ByteVector& list, unsigned int at) {
        return TagLib::RIFF::isValidChunkName(list.mid(at, 4)) && field_end(list, at) != 0;
    }

    void add_fields(const TagLib::ByteVector& list) {
        unsigned int at = 4;
        while (const unsigned int end = field_end(list, at)) {
            Field field;
            field.name = list.mid(at, 4);
            field.bytes = list.mid(at, end - at);
            const TagLib::ByteVector content = field.bytes.mid(kHeader);
            const int terminator = content.find('\0');
            const TagLib::ByteVector text =
                terminator < 0 ? content : content.mid(0, static_cast<unsigned int>(terminator));
            field.text = TagLib::String(text, TagLib::String::UTF8);
            if (field.text.isEmpty()) field.text = TagLib::String(text, TagLib::String::Latin1);
            field.isText = TagLib::RIFF::isValidChunkName(field.name) && !text.isEmpty();
            at = end;
            if (field.bytes.size() % 2 != 0) {
                const char next = end < list.size() ? list[static_cast<int>(end)] : '\0';
                const bool isUnpadded =
                    next != 0 && has_field(list, end) && !has_field(list, end + 1);
                // What stands in its place may belong to something that cannot be read.
                field.bytes.append(isUnpadded ? '\0' : next);
                if (!isUnpadded) ++at;
            }
            if (!is_zero(field.bytes)) fields_.push_back(field);
        }
        const TagLib::ByteVector rest = list.mid(at);
        if (!is_zero(rest)) rests_.push_back(rest);
    }

    static bool is_zero(const TagLib::ByteVector& bytes) {
        return std::all_of(bytes.begin(), bytes.end(), [](char c) { return c == 0; });
    }

    /** The lists as the edits leave them, or none if no field was read from the file. */
    Contents info_after_edits() const {
        const TagLib::RIFF::Info::FieldListMap now = InfoTag()->fieldListMap();
        // Of each name once: a file can have many long fields of one name.
        std::map<TagLib::ByteVector, bool> same;
        const auto is_same = [&](const TagLib::ByteVector& name) {
            const auto [it, isNew] = same.emplace(name, false);
            if (isNew) {
                it->second = now.contains(name) == shown_.contains(name) &&
                             now.value(name) == shown_.value(name);
            }
            return it->second;
        };
        TagLib::ByteVector list("INFO");
        std::set<TagLib::ByteVector> written;
        for (const Field& field : fields_) {
            if (is_same(field.name)) {
                list.append(field.bytes);
            } else if (!written.count(field.name)) {
                list.append(render(field.name, now.value(field.name)));
            }
            if (field.isText || !is_same(field.name)) written.insert(field.name);
        }
        if (list.size() == 4 && rests_.empty()) return {};
        for (const auto& [name, text] : now) {
            if (!written.count(name)) list.append(render(name, text));
        }
        // Behind one rest, another could read as what its last field states and lacks.
        Contents lists{list};
        for (size_t i = 0; i < rests_.size(); ++i) {
            if (i > 0) lists.push_back("INFO");
            lists.back().append(rests_[i]);
        }
        return lists;
    }

    /** A field as TagLib writes it. */
    static TagLib::ByteVector render(const TagLib::ByteVector& name, const TagLib::String& text) {
        TagLib::RIFF::Info::Tag tag;
        tag.setFieldText(name, text);
        return tag.render().mid(4);
    }

    /** The chunks of each kind as the file had them; nothing once that kind is edited. */
    std::optional<Contents> bext_;
    std::optional<Contents> ixml_;
    /** The fields of all INFO lists, those of the first one last. */
    std::vector<Field> fields_;
    /** What stands behind the last field that can be found, of each list that has such. */
    Contents rests_;
    /** The text that a read showed for each name when the file was opened. */
    TagLib::RIFF::Info::FieldListMap shown_;
};

/** Once a freshly opened \a file is read: note what a WAV holds, and read all its INFO text. */
inline void note_opened_wav(TagLib::File* file) {
    if (auto* wav = dynamic_cast<WavFile*>(file)) wav->note_opened();
}

/** Remove the INFO text of \a file, if it is a WAV, that no read shows. */
inline void remove_unread_wav_info(TagLib::File* file) {
    if (auto* wav = dynamic_cast<WavFile*>(file)) wav->remove_unread_info();
}

}  // namespace taglib_wasm
