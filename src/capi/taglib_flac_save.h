/**
 * @fileoverview A FLAC save that changes only what was edited.
 *
 * THE TAGLIB BEHAVIOR. In a file without a Vorbis comment, save() fills the new one from
 * the other tags with Tag::duplicate (flacfile.cpp:245), as short text and plain
 * numbers: it copies an ID3v1 title of 30 characters, turns "3/12" into 3, and removes a
 * track of "A1" that an edit has just written, which it reads as missing. And a metadata
 * block states its size in 24 bits: save() leaves out one that is larger
 * (flacfile.cpp:331), so that a long text takes every other field with it.
 *
 * A FLAC in Ogg keeps its pictures in the comment, and save() leaves out all of them when
 * the comment is larger (oggflacfile.cpp:130). It can have picture blocks too, as the flac
 * program writes them; TagLib passes over these (oggflacfile.cpp:321), so they were not
 * shown, and removePictures() left them.
 *
 * save() also writes only the blocks that scan() took in, as it read them. A second Vorbis
 * comment, iXML or bext, and a picture whose lengths do not fit, are passed over
 * (flacfile.cpp:690-757), so any edit deleted them. A picture or iXML that is not UTF-8 lost
 * its text, and a picture block what stands behind the image.
 *
 * TagLib-Wasm writes the comment as the edits left it, and refuses the save of a block
 * that does not fit. After TagLib's save, FlacFile puts back the bytes of every block that
 * no edit concerns. An edit of pictures, iXML or bext concerns all blocks of that kind,
 * also those that TagLib cannot read; an edit of a text field only the first comment. The
 * other comments go only with remove_other_comments(), when all text is cleared.
 *
 * libFLAC and mutagen read a picture by the lengths it states, not by its block's size. Where
 * the two differ, they do not find the next block, and cannot open the file, unless the
 * picture is the last block. So a block with more than its picture ends with the picture, as
 * TagLib writes it, and one with less goes behind the padding.
 *
 * OggFlacFile reads the picture blocks of a FLAC in Ogg. They are a second place for its
 * pictures (picture_copies): each keeps its bytes until an edit concerns its pictures. The
 * comment takes these, as most programs look there, and the block becomes empty padding, so
 * that the number of blocks, which the first packet states, stays right.
 */
#pragma once

#include "taglib_id3v2_file.h"

#include <flacfile.h>
#include <flacmetadatablock.h>
#include <flacpicture.h>
#include <oggflacfile.h>
#include <tstring.h>
#include <tvariant.h>
#include <xiphcomment.h>

#include <algorithm>
#include <map>
#include <queue>
#include <string>
#include <utility>
#include <set>
#include <vector>

namespace taglib_wasm {

/** What of \a saved a FLAC metadata block cannot hold, in words, or "". */
inline std::string oversized_flac_block(TagLib::File* saved) {
    constexpr unsigned int kMaxBlock = 0xFFFFFF;
    if (const auto* ogg = dynamic_cast<TagLib::Ogg::FLAC::File*>(saved)) {
        return ogg->tag()->render(false).size() > kMaxBlock ? "text fields and pictures"
                                                            : "";
    }
    auto* flac = dynamic_cast<TagLib::FLAC::File*>(saved);
    if (flac == nullptr) return "";
    TagLib::FLAC::File& file = *flac;
    if (const auto* comment = file.xiphComment(false);
        comment != nullptr && comment->render(false).size() > kMaxBlock) {
        return "text fields";
    }
    for (const auto* picture : file.pictureList()) {
        if (picture->render().size() > kMaxBlock) return "picture";
    }
    // "riff", the name of the chunk and its size stand before the data.
    constexpr unsigned int kMaxChunk = kMaxBlock - 12;
    if (file.BEXTData().size() > kMaxChunk) return "bext chunk";
    if (file.iXMLData().data(TagLib::String::UTF8).size() > kMaxChunk) {
        return "iXML chunk";
    }
    return "";
}

/** Where a metadata block of a FLAC is, without its header of 4 bytes. */
struct FlacBlock {
    int type = 0;
    TagLib::offset_t at = 0;
    unsigned int length = 0;
};

/** The metadata blocks of a FLAC \a file as it is stored. */
inline std::vector<FlacBlock> flac_blocks(TagLib::File* file) {
    // As many as TagLib reads.
    constexpr unsigned int kMaxBlocks = 50000;
    std::vector<FlacBlock> blocks;
    TagLib::offset_t at = file->find(
        "fLaC", end_of_id3v2_tags([file](TagLib::offset_t from, unsigned int size) {
            return read_at(file, from, size);
        }));
    if (at < 0) return blocks;
    at += 4;
    for (bool last = false; !last && blocks.size() < kMaxBlocks;) {
        const TagLib::ByteVector header = read_at(file, at, 4);
        if (header.size() < 4) break;
        last = (header[0] & 0x80) != 0;
        blocks.push_back({header[0] & 0x7f, at + 4, header.toUInt(1U, 3U)});
        at = blocks.back().at + blocks.back().length;
    }
    return blocks;
}

/** A FLAC file whose save keeps the bytes of every block that no edit concerns. */
class FlacFile : public TagLib::FLAC::File {
public:
    using TagLib::FLAC::File::File;

    /** Once the file is read: what it holds before any edit. */
    void note_opened() {
        const auto stored = flac_blocks(this);
        const auto count = [&stored](int type) {
            return static_cast<size_t>(
                std::count_if(stored.begin(), stored.end(),
                              [type](const FlacBlock& block) { return block.type == type; }));
        };
        holdsUnreadPictures_ = count(Type::Picture) > pictureList().size();
        holdsOtherComments_ = count(Type::VorbisComment) > 1;
        openedComment_ = xiphComment(true)->render(false);
    }

    /** Whether it has picture blocks that TagLib cannot read. */
    bool holds_unread_pictures() const { return holdsUnreadPictures_; }
    void remove_unread_pictures() { holdsUnreadPictures_ = false; }

    /** Whether it has Vorbis comments behind the first, the one that is read. */
    bool holds_other_comments() const { return holdsOtherComments_; }
    void remove_other_comments() { holdsOtherComments_ = false; }

    // These hide TagLib's, which are not virtual.
    void setBEXTData(const TagLib::ByteVector& data) {
        if (!data.isEmpty() && data == BEXTData()) return;
        editsBext_ = true;
        TagLib::FLAC::File::setBEXTData(data);
    }
    void setiXMLData(const TagLib::String& data) {
        if (!data.isEmpty() && data == iXMLData()) return;
        editsIxml_ = true;
        TagLib::FLAC::File::setiXMLData(data);
    }

    bool save() override {
        const std::vector<Block> kept = blocks_after_edits();
        return write() && put_back(kept);
    }

private:
    using Type = TagLib::FLAC::MetadataBlock::BlockType;
    struct Block {
        int type = 0;
        TagLib::ByteVector data;
    };

    /** "iXML" or "bext" when TagLib reads an application block's \a data as that. */
    static TagLib::ByteVector broadcast_id(const Block& block) {
        if (block.type != Type::Application) return {};
        const bool isChunk = block.data.startsWith("riff") && block.data.size() >= 12;
        const TagLib::ByteVector id = block.data.mid(isChunk ? 4 : 0, 4);
        return id == "iXML" || id == "bext" ? id : TagLib::ByteVector();
    }

    static bool is_readable_picture(const Block& block) {
        return block.type == Type::Picture && TagLib::FLAC::Picture().parse(block.data);
    }

    /** Where the picture in a block's \a data ends, by the lengths that it states. */
    static unsigned long long end_of_picture(const TagLib::ByteVector& data) {
        // The MIME type stands behind the picture type, the image behind four numbers.
        unsigned long long end = 4;
        for (const unsigned int between : {0U, 0U, 16U}) {
            end += between + 4;
            if (end > data.size()) break;
            end += data.toUInt(static_cast<unsigned int>(end - 4));
        }
        return end;
    }

    static bool is_cut_off_picture(const Block& block) {
        return block.type == Type::Picture && end_of_picture(block.data) > block.data.size();
    }

    /** What is the same in a stored \a block and in the one TagLib writes for it. */
    static std::pair<int, TagLib::ByteVector> identity(const Block& block) {
        if (block.type == Type::VorbisComment) return {block.type, {}};
        if (TagLib::FLAC::Picture picture;
            block.type == Type::Picture && picture.parse(block.data)) {
            return {block.type, picture.render()};
        }
        const TagLib::ByteVector id = broadcast_id(block);
        return {block.type, id.isEmpty() ? block.data : id};
    }

    /** The blocks of the file as it is stored, but for padding and what follows a picture. */
    std::vector<Block> read_blocks(const std::vector<FlacBlock>& places) {
        std::vector<Block> blocks;
        for (const auto& [type, at, length] : places) {
            if (type == Type::Padding) continue;
            TagLib::ByteVector data = read_at(this, at, length);
            if (type == Type::Picture && end_of_picture(data) < data.size()) {
                data.resize(static_cast<unsigned int>(end_of_picture(data)));
            }
            blocks.push_back({type, data});
        }
        return blocks;
    }

    /**
     * The stored blocks as the edits leave them, without those that one replaces or
     * removes. A picture that TagLib read is among them; whether it was removed shows in what TagLib writes.
     */
    std::vector<Block> blocks_after_edits() {
        std::vector<Block> kept = read_blocks(flac_blocks(this));
        const auto first = std::find_if(kept.begin(), kept.end(), [](const Block& block) {
            return block.type == Type::VorbisComment;
        });
        if (first != kept.end()) {
            // An edited one is kept as TagLib writes it, or the second would take its place.
            const TagLib::ByteVector comment = xiphComment(true)->render(false);
            if (comment != openedComment_) first->data = comment;
            if (!holdsOtherComments_) {
                kept.erase(std::remove_if(first + 1, kept.end(),
                                          [](const Block& block) {
                                              return block.type == Type::VorbisComment;
                                          }),
                           kept.end());
            }
        }
        std::erase_if(kept, [this](const Block& block) {
            const TagLib::ByteVector id = broadcast_id(block);
            return (editsIxml_ && id == "iXML") || (editsBext_ && id == "bext") ||
                   (!holdsUnreadPictures_ && block.type == Type::Picture &&
                    !is_readable_picture(block));
        });
        return kept;
    }

    /** TagLib's save; the Vorbis comment holds what it held before, and nothing else. */
    bool write() {
        if (hasXiphComment()) return TagLib::FLAC::File::save();
        // From the first save on the file has a comment, which the second one keeps.
        TagLib::Ogg::XiphComment* comment = xiphComment(true);
        const TagLib::Ogg::FieldListMap fields = comment->fieldListMap();
        if (!TagLib::FLAC::File::save()) return false;
        comment->removeAllFields();
        for (const auto& [name, values] : fields) {
            for (const auto& value : values) comment->addField(name, value, false);
        }
        return TagLib::FLAC::File::save();
    }

    /** Give the file that TagLib wrote the bytes of the \a kept blocks. */
    bool put_back(const std::vector<Block>& kept) {
        const std::vector<FlacBlock> places = flac_blocks(this);
        if (places.empty()) return false;
        std::vector<Block> blocks = read_blocks(places);
        std::map<std::pair<int, TagLib::ByteVector>, std::queue<size_t>> written;
        for (size_t i = 0; i < blocks.size(); ++i) written[identity(blocks[i])].push(i);
        bool changed = false;
        for (const Block& block : kept) {
            if (auto& same = written[identity(block)]; !same.empty()) {
                changed = changed || blocks[same.front()].data != block.data;
                blocks[same.front()] = block;
                same.pop();
            } else if (!is_readable_picture(block)) {
                blocks.push_back(block);
                changed = true;
            }
        }
        return !changed || replace_blocks(places, blocks);
    }

    /** Write \a blocks over those at \a places, in the same room where they fit. */
    bool replace_blocks(const std::vector<FlacBlock>& places, std::vector<Block>& blocks) {
        constexpr TagLib::offset_t kNewPadding = 4096;
        const TagLib::offset_t start = places.front().at - 4;
        const TagLib::offset_t room = places.back().at + places.back().length - start;
        TagLib::offset_t left = room - 4;
        for (const Block& block : blocks) left -= 4 + block.data.size();
        const auto padding = static_cast<unsigned int>(left >= 0 ? left : kNewPadding);
        const auto cutOff = std::stable_partition(
            blocks.begin(), blocks.end(),
            [](const Block& block) { return !is_cut_off_picture(block); });
        blocks.insert(cutOff, {Type::Padding, TagLib::ByteVector(padding, '\0')});
        TagLib::ByteVector data;
        for (const Block& block : blocks) {
            TagLib::ByteVector header = TagLib::ByteVector::fromUInt(block.data.size());
            header[0] = static_cast<char>(block.type | (&block == &blocks.back() ? 0x80 : 0));
            data.append(header);
            data.append(block.data);
        }
        insert(data, start, static_cast<size_t>(room));
        return true;
    }

    bool holdsUnreadPictures_ = false;
    bool holdsOtherComments_ = false;
    bool editsBext_ = false;
    bool editsIxml_ = false;
    /** The Vorbis comment as TagLib would have written it when the file was opened. */
    TagLib::ByteVector openedComment_;
};

/** Call \a visit with the number and the bytes of each metadata packet behind the first. */
template <typename Visit>
void each_ogg_flac_block(TagLib::Ogg::FLAC::File* file, Visit&& visit) {
    // More than TagLib reads.
    constexpr unsigned int kMaxBlocks = 50000;
    for (unsigned int i = 1; i < kMaxBlocks; ++i) {
        const TagLib::ByteVector packet = file->packet(i);
        if (packet.size() < 4) break;
        visit(i, packet);
        if ((packet[0] & 0x80) != 0) break;
    }
}

/** A FLAC file in Ogg that has its picture blocks too. */
class OggFlacFile : public TagLib::Ogg::FLAC::File {
public:
    explicit OggFlacFile(TagLib::IOStream* stream) : TagLib::Ogg::FLAC::File(stream) {}

    /** Once the file is read: the picture blocks it holds. */
    void note_opened() {
        blocks_.clear();
        commentPacket_ = 0;
        each_ogg_flac_block(this, [this](unsigned int packet, const TagLib::ByteVector& data) {
            const int type = data[0] & 0x7f;
            // Of several, TagLib takes the last.
            if (type == TagLib::FLAC::MetadataBlock::VorbisComment) commentPacket_ = packet;
            if (type != TagLib::FLAC::MetadataBlock::Picture) return;
            Block block{packet, (data[0] & 0x80) != 0, false, {}};
            if (auto* picture = new TagLib::FLAC::Picture; picture->parse(data.mid(4))) {
                // As TagLib describes a picture of the comment, which takes it over.
                TagLib::Ogg::XiphComment comment;
                comment.addPicture(picture);
                block.picture = comment.complexProperties("PICTURE").front();
            } else {
                delete picture;
            }
            blocks_.push_back(std::move(block));
        });
    }

    /** The pictures of the blocks, as TagLib's "PICTURE" property describes each. */
    TagLib::List<TagLib::VariantMap> block_pictures() const {
        TagLib::List<TagLib::VariantMap> pictures;
        for (const Block& block : blocks_) {
            if (!block.isRemoved && !block.picture.isEmpty()) pictures.append(block.picture);
        }
        return pictures;
    }

    /** Remove the blocks whose picture \a matches. */
    template <typename Matches>
    void remove_block_pictures(Matches&& matches) {
        for (Block& block : blocks_) {
            if (!block.picture.isEmpty() && matches(block.picture)) block.isRemoved = true;
        }
    }

    /** Whether it has picture blocks that cannot be read. */
    bool holds_unread_pictures() const {
        return std::any_of(blocks_.begin(), blocks_.end(), [](const Block& block) {
            return !block.isRemoved && block.picture.isEmpty();
        });
    }
    void remove_unread_pictures() {
        for (Block& block : blocks_) {
            if (block.picture.isEmpty()) block.isRemoved = true;
        }
    }

    /** The packets that save() writes. */
    std::set<unsigned int> written_packets() const {
        std::set<unsigned int> packets{commentPacket_};
        for (const Block& block : blocks_) {
            if (block.isRemoved) packets.insert(block.packet);
        }
        return packets;
    }

    bool save() override {
        for (const Block& block : blocks_) {
            if (!block.isRemoved) continue;
            TagLib::ByteVector padding(4, '\0');
            padding[0] = static_cast<char>(TagLib::FLAC::MetadataBlock::Padding |
                                           (block.isLast ? 0x80 : 0));
            setPacket(block.packet, padding);
        }
        // TagLib saves no file without a Vorbis comment, nor can it add one.
        const bool hasNoText = tag()->fieldCount() == 0 && tag()->pictureList().isEmpty();
        return commentPacket_ == 0 && hasNoText ? TagLib::Ogg::File::save()
                                                : TagLib::Ogg::FLAC::File::save();
    }

private:
    struct Block {
        unsigned int packet = 0;
        bool isLast = false;
        bool isRemoved = false;
        /** Empty when the block cannot be read. */
        TagLib::VariantMap picture;
    };
    std::vector<Block> blocks_;
    /** 0 when there is none. */
    unsigned int commentPacket_ = 0;
};

/** Remove the Vorbis comments of a FLAC \a file that are not read. */
inline void remove_other_comments(TagLib::File* file) {
    if (auto* flac = dynamic_cast<FlacFile*>(file)) flac->remove_other_comments();
}

/** Once a freshly opened \a file is read: note what a FLAC holds before any edit. */
inline void note_opened_flac(TagLib::File* file) {
    if (auto* flac = dynamic_cast<FlacFile*>(file)) flac->note_opened();
    if (auto* ogg = dynamic_cast<OggFlacFile*>(file)) ogg->note_opened();
}

}  // namespace taglib_wasm
