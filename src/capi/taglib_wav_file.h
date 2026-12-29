/**
 * @fileoverview The INFO list and the broadcast data of a WAV file, and the text chunks of
 * an AIFF: reading all text, and keeping what no edit concerns.
 *
 * THE TAGLIB BEHAVIOR. RIFF::Info::Tag reads text by the code page that the CSET chunk of the
 * file states, and as Latin-1 without one, though many programs write UTF-8 and no CSET. A
 * save writes all of it as UTF-8, and a CSET that says so. It has one value for a name, so of two fields
 * with one name the last one counts. It takes a byte of padding for granted behind a field
 * of odd size, and stops at a field that states more than there is. It reads the first INFO
 * list alone. A save removes every INFO list and writes one with what was read: an edit of
 * the title deletes all the rest (taglib-mfmy.163).
 *
 * TagLib-Wasm reads the lists itself and gives TagLib's tag what they show: text without a
 * known code page as UTF-8, or as Latin-1 if it is not that, as in a Vorbis comment
 * (taglib_xiph_fields.h), and of two values the one
 * that TagLib picks. After TagLib's save, a field that no edit concerns has its own bytes.
 * An edited one is written once, by TagLib's rules. What cannot be read (an older value, all
 * from a field with a wrong size on) goes only when its field is edited or, by
 * remove_unread_wav_info(), when all text is cleared. That leaves the fields of other
 * programs, which TagLib has no property for.
 *
 * The CSET chunk stays as it was without an edit of the text. With one, it states UTF-8 where
 * all text is that: text of a known code page is written anew for it. Text that is Latin-1
 * without a CSET keeps its bytes, and the file still has none.
 *
 * Of several bext or iXML chunks TagLib reads the last, and a save deletes the others. It
 * deletes iXML that is not UTF-8 too, which it reads as empty. Here all chunks of a kind keep
 * their bytes until that kind is edited, as in a FLAC (taglib_flac_save.h).
 *
 * In an AIFF, TagLib writes the text chunks NAME, AUTH, "(c) " and ANNO anew in each save: the
 * first of a name, up to a NUL, and none if that one is empty. No property reads or edits
 * them, so here all keep their bytes.
 *
 * DELETE this file when tests/wav-info.test.ts and tests/riff-repeated-chunks.test.ts pass
 * without it.
 */
#pragma once

#include "taglib_riff_sizes.h"

#include <aifffile.h>
#include <riff/riffutils.h>
#include <tbytevector.h>
#include <tcharset.h>
#include <tpropertymap.h>
#include <tstring.h>
#include <wavfile.h>

#include <algorithm>
#include <array>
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
        bext_ = RiffChunks::chunks_named(*this, "bext");
        ixml_ = RiffChunks::chunks_named(*this, "iXML");
        cset_ = RiffChunks::chunks_named(*this, "CSET");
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

    /** Whether it has INFO text that cannot be read, of a field that TagLib has a property for. */
    bool holds_unread_info() const {
        return !rests_.empty() || std::any_of(fields_.begin(), fields_.end(), is_unread);
    }
    void remove_unread_info() {
        rests_.clear();
        fields_.erase(std::remove_if(fields_.begin(), fields_.end(), is_unread), fields_.end());
    }

    bool save() override {
        const Contents lists = info_after_edits();
        const bool isUtf8 = is_info_edited() && !InfoTag()->isEmpty() && !keeps_other_text();
        if (!TagLib::RIFF::WAV::File::save()) return false;
        if (bext_) RiffChunks::put_back(*this, "bext", *bext_);
        if (ixml_) RiffChunks::put_back(*this, "iXML", *ixml_);
        if (!lists.empty()) write_info(lists);
        if (!isUtf8) RiffChunks::put_back(*this, "CSET", cset_);
        return true;
    }

private:
    static constexpr unsigned int kHeader = 8;
    using Contents = RiffChunks::Contents;

    /** The code page that the file states, if it is a known one other than UTF-8. */
    std::optional<TagLib::Charset::Type> stated_charset() const {
        if (cset_.empty() || cset_.front().size() < 2) return std::nullopt;
        const auto charset =
            TagLib::Charset::typeForCodePage(cset_.front().toUShort(0U, false));
        return charset == TagLib::Charset::Type::UTF8 ? std::nullopt : charset;
    }

    bool is_info_edited() const { return InfoTag()->fieldListMap() != shown_; }

    /** Whether a save keeps the bytes of text that is not UTF-8. */
    bool keeps_other_text() const {
        const auto now = InfoTag()->fieldListMap();
        return !stated_charset() &&
               std::any_of(fields_.begin(), fields_.end(), [&](const Field& field) {
                   return field.isText && !field.isUtf8 &&
                          now.value(field.name) == shown_.value(field.name);
               });
    }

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
        bool isUtf8 = false;
    };

    static bool is_unread(const Field& field) { return !field.isText && is_property(field.name); }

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
        const auto charset = stated_charset();
        unsigned int at = 4;
        while (const unsigned int end = field_end(list, at)) {
            Field field;
            field.name = list.mid(at, 4);
            field.bytes = list.mid(at, end - at);
            const TagLib::ByteVector content = field.bytes.mid(kHeader);
            const int terminator = content.find('\0');
            const TagLib::ByteVector text =
                terminator < 0 ? content : content.mid(0, static_cast<unsigned int>(terminator));
            field.text = charset ? TagLib::Charset::decode(text, *charset)
                                 : TagLib::String(text, TagLib::String::UTF8);
            field.isUtf8 = !charset && !field.text.isEmpty();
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
        const bool writesAnew = stated_charset() && is_info_edited();
        TagLib::ByteVector list("INFO");
        std::set<TagLib::ByteVector> written;
        for (const Field& field : fields_) {
            if (is_same(field.name)) {
                list.append(writesAnew && field.isText ? render(field.name, field.text)
                                                       : field.bytes);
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
    /** The CSET chunks as the file had them. */
    Contents cset_;
    /** The fields of all INFO lists, those of the first one last. */
    std::vector<Field> fields_;
    /** What stands behind the last field that can be found, of each list that has such. */
    Contents rests_;
    /** The text that a read showed for each name when the file was opened. */
    TagLib::RIFF::Info::FieldListMap shown_;
};

/** An AIFF file whose save keeps the bytes of its text chunks. */
class AiffFile : public TagLib::RIFF::AIFF::File {
public:
    using TagLib::RIFF::AIFF::File::File;

    void note_opened() {
        for (const char* name : RiffChunks::kAiffKept) texts_.push_back(RiffChunks::chunks_named(*this, name));
    }

    bool save() override {
        if (!TagLib::RIFF::AIFF::File::save()) return false;
        for (size_t i = 0; i < texts_.size(); ++i) {
            RiffChunks::put_back(*this, RiffChunks::kAiffKept[i], texts_[i]);
        }
        return true;
    }

private:
    /** What the file had of each of RiffChunks::kAiffKept. */
    std::vector<RiffChunks::Contents> texts_;
};

/** Once a freshly opened \a file is read: note what a WAV or AIFF holds, and read all INFO text. */
inline void note_opened_riff(TagLib::File* file) {
    if (auto* wav = dynamic_cast<WavFile*>(file)) wav->note_opened();
    if (auto* aiff = dynamic_cast<AiffFile*>(file)) aiff->note_opened();
}

/** Remove the INFO text of \a file, if it is a WAV, that no read shows. */
inline void remove_unread_wav_info(TagLib::File* file) {
    if (auto* wav = dynamic_cast<WavFile*>(file)) wav->remove_unread_info();
}

}  // namespace taglib_wasm
