/**
 * @fileoverview The tag atoms of an MP4 file, the children of its ilst: which of
 * two genres counts on open, and what a save writes.
 *
 * GENRE (taglib-lna2). TagLib reads the numeric gnre atom as ©gen too, by its
 * ID3v1 name, and of two atoms with one name it keeps the first. With a gnre in
 * front, the text of the ©gen was not shown, and lost on a save. Here the first
 * ©gen that TagLib reads counts; a gnre does only without one. Whether an atom
 * can be read is asked of TagLib's own parseItem(): it takes text of one type
 * only, and a raw scan would bring back values it deliberately drops. A gnre number
 * the ID3v1 list has no name for reads as empty in TagLib; here as its number in
 * that list, one less than the atom's, as an MP3 shows it (taglib-mfmy.52).
 *
 * A SAVE (taglib-mfmy.52). TagLib writes the whole ilst anew from what it has
 * read, so it loses what it did not read (an atom of another type, a second one
 * of a name) and changes the rest (a gnre becomes text, the order, the width of a
 * number, a data atom's language). hold_mp4_atoms() compares the tag
 * with the file. An atom that was not edited keeps its bytes and its place; one
 * that was is written behind them. TagLib still writes the list, and with it
 * every size and position in the file: it is given the list as a single item,
 * which Mp4ItemFactory renders as it is.
 *
 * It does so after TagLib's own save, which gets the list as it was, so that an
 * edit moves nothing. TagLib writes the stem atom right after the list, where that was
 * before the list grew, over whatever is there by then. settle_mp4_atoms() writes
 * the new list with a tag that knows no stem.
 */
#ifndef TAGLIB_MP4_ILST_H
#define TAGLIB_MP4_ILST_H

#include <mp4atom.h>
#include <mp4file.h>
#include <mp4item.h>
#include <mp4itemfactory.h>
#include <mp4tag.h>
#include <tbytevector.h>
#include <tbytevectorlist.h>
#include <tfile.h>
#include <tstring.h>

#include <algorithm>
#include <memory>
#include <set>
#include <utility>

namespace taglib_wasm {

/**
 * TagLib's factory, which also gives a genre number without a name as the number, and
 * writes a list of atoms that is ready.
 */
class Mp4ItemFactory final : public TagLib::MP4::ItemFactory {
public:
    /** The item that holds the list. No atom has a name this long. */
    static constexpr const char* kReadyAtoms = "ready atoms";

    ~Mp4ItemFactory() = default;
    static Mp4ItemFactory* instance() {
        static Mp4ItemFactory factory;
        return &factory;
    }
    std::pair<TagLib::String, TagLib::MP4::Item> parseItem(
        const TagLib::MP4::Atom* atom, const TagLib::ByteVector& data) const override {
        auto parsed = ItemFactory::parseItem(atom, data);
        if (atom->name() != "gnre" ||
            !parsed.second.toStringList().toString().isEmpty())
            return parsed;
        const TagLib::ByteVectorList values = parseData(atom, data);
        const unsigned int number = values.isEmpty() ? 0 : values.front().toUShort();
        if (number > 0)
            parsed.second = TagLib::StringList(TagLib::String::number(static_cast<int>(number) - 1));
        return parsed;
    }
    TagLib::ByteVector renderItem(const TagLib::String& name,
                                  const TagLib::MP4::Item& item) const override {
        return name == kReadyAtoms ? item.toByteVectorList().front()
                                   : ItemFactory::renderItem(name, item);
    }
};

/**
 * The bytes of \a atom, one of those in \a ilst. A size of 0 is "up to the end": the
 * list's, where TagLib takes the file's. With only zeros there it is no atom.
 */
inline TagLib::ByteVector atom_bytes(TagLib::File* file,
                                     const TagLib::MP4::Atom* ilst,
                                     const TagLib::MP4::Atom* atom) {
    file->seek(atom->offset());
    const bool sized = file->readBlock(4).toUInt() != 0;
    const auto end = ilst->offset() + ilst->length();
    file->seek(atom->offset());
    const TagLib::ByteVector bytes = file->readBlock(
        static_cast<size_t>(sized ? atom->length() : end - atom->offset()));
    if (sized) return bytes;
    const bool zeros = std::all_of(bytes.begin(), bytes.end(),
                                   [](char byte) { return byte == 0; });
    return zeros ? TagLib::ByteVector()
                 : TagLib::ByteVector::fromUInt(bytes.size()) + bytes.mid(4);
}

/** Make \a tag, read from the \a atoms of \a file, show a ©gen over a gnre. */
inline void prefer_text_genre(TagLib::File* file, const TagLib::MP4::Atoms& atoms,
                              TagLib::MP4::Tag* tag) {
    const auto* ilst = atoms.find("moov", "udta", "meta", "ilst");
    if (ilst == nullptr) return;
    for (const auto* atom : ilst->children()) {
        if (atom->name() != "\251gen") continue;
        const auto [name, genre] = Mp4ItemFactory::instance()->parseItem(
            atom, atom_bytes(file, ilst, atom).mid(8));
        if (genre.isValid()) return tag->setItem(name, genre);
    }
}

/** As prefer_text_genre, for a freshly opened \a file, if it is an MP4 file. */
inline void resolve_mp4_genre_precedence(TagLib::File* file) {
    if (auto* mp4 = dynamic_cast<TagLib::MP4::File*>(file)) {
        prefer_text_genre(mp4, TagLib::MP4::Atoms(mp4), mp4->tag());
    }
}

/** Make \a ready all that \a tag holds, but for the stem, which is not in the list. */
inline void set_ready_atoms(TagLib::MP4::Tag* tag, const TagLib::ByteVector& ready) {
    const TagLib::MP4::ItemMap items = tag->itemMap();
    for (const auto& [name, _] : items) {
        if (name != "stem") tag->removeItem(name);
    }
    TagLib::ByteVectorList list;
    list.append(ready);
    tag->setItem(Mp4ItemFactory::kReadyAtoms, list);
}

/**
 * Right before TagLib writes \a mp4: give it the list of atoms that is there.
 * Returns the one to write, for settle_mp4_atoms.
 */
inline TagLib::ByteVector hold_mp4_atoms(TagLib::MP4::File* mp4) {
    const auto* factory = Mp4ItemFactory::instance();
    TagLib::MP4::Atoms atoms(mp4);
    TagLib::MP4::Tag stored(mp4, &atoms, factory);
    prefer_text_genre(mp4, atoms, &stored);
    std::set<TagLib::String> edited;
    for (const auto& [name, item] : mp4->tag()->itemMap()) {
        if (!stored.contains(name) || stored.item(name) != item) edited.insert(name);
    }
    for (const auto& [name, _] : stored.itemMap()) {
        if (!mp4->tag()->contains(name)) edited.insert(name);
    }
    TagLib::ByteVector before;
    TagLib::ByteVector ready;
    if (const auto* ilst = atoms.find("moov", "udta", "meta", "ilst")) {
        for (const auto* atom : ilst->children()) {
            const TagLib::ByteVector bytes = atom_bytes(mp4, ilst, atom);
            before.append(bytes);
            if (!edited.contains(factory->parseItem(atom, bytes.mid(8)).first)) {
                ready.append(bytes);
            }
        }
    }
    for (const auto& name : edited) {
        if (name != "stem" && mp4->tag()->contains(name)) {
            ready.append(factory->renderItem(name, mp4->tag()->item(name)));
        }
    }
    set_ready_atoms(mp4->tag(), before);
    return ready;
}

/** After TagLib's save, on \a mp4 read anew: make \a ready its list of atoms. */
inline bool settle_mp4_atoms(TagLib::MP4::File* mp4, const TagLib::ByteVector& ready) {
    TagLib::MP4::Atoms atoms(mp4);
    if (auto* udta = atoms.find("moov", "udta")) {
        const std::unique_ptr<TagLib::MP4::Atom> stem(udta->find("stem"));
        udta->removeChild(stem.get());
    }
    TagLib::MP4::Tag tag(mp4, &atoms, Mp4ItemFactory::instance());
    set_ready_atoms(&tag, ready);
    return tag.save();
}

}  // namespace taglib_wasm

#endif  // TAGLIB_MP4_ILST_H
