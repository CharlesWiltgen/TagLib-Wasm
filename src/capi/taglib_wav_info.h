/**
 * @fileoverview The INFO list of a WAV file: reading all its text, and keeping what no edit
 * concerns.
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
 * DELETE this file when tests/wav-info.test.ts passes without it.
 */
#pragma once

#include <riff/riffutils.h>
#include <tbytevector.h>
#include <tmap.h>
#include <tstring.h>
#include <wavfile.h>

#include <algorithm>
#include <set>
#include <vector>

namespace taglib_wasm {

/** A WAV file whose save keeps the bytes of every INFO field that no edit concerns. */
class WavFile : public TagLib::RIFF::WAV::File {
public:
    using TagLib::RIFF::WAV::File::File;

    /** Once the file is read: give TagLib's tag the text that it did not read. */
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

    /** Whether it has INFO text that no read shows. */
    bool holds_unread_info() const {
        TagLib::Map<TagLib::ByteVector, int> count;
        return !rest_.isEmpty() ||
               std::any_of(fields_.begin(), fields_.end(), [&count](const Field& field) {
                   return !field.isText || ++count[field.name] > 1;
               });
    }
    void remove_unread_info() {
        rest_.clear();
        fields_.erase(std::remove_if(fields_.begin(), fields_.end(),
                                     [](const Field& field) { return !field.isText; }),
                      fields_.end());
    }

    bool save() override {
        const TagLib::ByteVector list = info_after_edits();
        if (!TagLib::RIFF::WAV::File::save()) return false;
        if (list.isEmpty()) return true;
        for (unsigned int i = 0; i < chunkCount(); ++i) {
            if (!is_info(i)) continue;
            if (chunkData(i) != list) setChunkData(i, list);
            return true;
        }
        // TagLib writes none for a tag without any text that it shows.
        setChunkData("LIST", list, true);
        return true;
    }

private:
    static constexpr unsigned int kHeader = 8;

    struct Field {
        TagLib::ByteVector name;
        TagLib::String text;
        /** The name and size in front, and the padding. */
        TagLib::ByteVector bytes;
        /** Whether it can be read. */
        bool isText = false;
    };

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
                field.bytes.append('\0');
                const bool isUnpadded = end < list.size() && list[static_cast<int>(end)] != 0 &&
                                        has_field(list, end) && !has_field(list, end + 1);
                if (!isUnpadded) ++at;
            }
            if (field.isText || !is_zero(content)) fields_.push_back(field);
        }
        const TagLib::ByteVector rest = list.mid(at);
        if (!is_zero(rest)) rest_.append(rest);
    }

    static bool is_zero(const TagLib::ByteVector& bytes) {
        return std::all_of(bytes.begin(), bytes.end(), [](char c) { return c == 0; });
    }

    /** The list as the edits leave it, or nothing if no field of it was read from the file. */
    TagLib::ByteVector info_after_edits() const {
        const TagLib::RIFF::Info::FieldListMap now = InfoTag()->fieldListMap();
        TagLib::ByteVector list("INFO");
        std::set<TagLib::ByteVector> written;
        for (const Field& field : fields_) {
            const bool isSame = field.isText && now.contains(field.name) &&
                                now[field.name] == shown_[field.name];
            if (!field.isText || isSame) {
                list.append(field.bytes);
            } else if (!written.count(field.name)) {
                list.append(render(field.name, now.value(field.name)));
            }
            if (field.isText) written.insert(field.name);
        }
        if (list.size() == 4 && rest_.isEmpty()) return {};
        for (const auto& [name, text] : now) {
            if (!written.count(name)) list.append(render(name, text));
        }
        // Nothing behind it can be read.
        list.append(rest_);
        return list;
    }

    /** A field as TagLib writes it. */
    static TagLib::ByteVector render(const TagLib::ByteVector& name, const TagLib::String& text) {
        TagLib::RIFF::Info::Tag tag;
        tag.setFieldText(name, text);
        return tag.render().mid(4);
    }

    /** The fields of all INFO lists, those of the first one last. */
    std::vector<Field> fields_;
    /** What stands behind the last field that can be found. */
    TagLib::ByteVector rest_;
    /** The text that a read showed for each name when the file was opened. */
    TagLib::RIFF::Info::FieldListMap shown_;
};

/** Give a freshly opened \a file, if it is a WAV, the INFO text that TagLib did not read. */
inline void read_wav_info(TagLib::File* file) {
    if (auto* wav = dynamic_cast<WavFile*>(file)) wav->read_info();
}

/** Remove the INFO text of \a file, if it is a WAV, that no read shows. */
inline void remove_unread_wav_info(TagLib::File* file) {
    if (auto* wav = dynamic_cast<WavFile*>(file)) wav->remove_unread_info();
}

}  // namespace taglib_wasm
