/**
 * @fileoverview MP4 files whose tags are QuickTime "keyed" metadata: a list of names
 * ("keys"), and a tag list whose atoms go by the numbers of those. ffmpeg writes them with
 * `-movflags use_metadata_tags`.
 *
 * THE TAGLIB BEHAVIOR. TagLib has keys for many fields, but not for all (mp4tag.cpp,
 * keyForItemName). It skips an edit to any other field, and the save reports success. It does
 * not read the atoms with ordinary names that can stand in the same list: TagLib up to 2.3.2,
 * and with it TagLib-Wasm up to 3.0.3, wrote all tags so, and other programs read them.
 *
 * Here such atoms are read, before the keyed ones, as they are newer. One that was not edited
 * keeps its bytes, unless the field has a key too. A save leaves to TagLib what else it can
 * store under a key with the same value, and writes the rest as atoms with ordinary names
 * behind that. TagLib is asked which is which. A field that both had ends up in one place.
 *
 * TagLib's key for a custom field, "com.apple.iTunes:ISRC", is its own: ffmpeg does not take
 * that for the ISRC, nor a gain there for ReplayGain, but does so for the ordinary atom. A
 * custom field is therefore stored under a key only where it has that key already.
 */
#pragma once

#include "taglib_mp4_ilst.h"

#include <mp4atom.h>
#include <mp4file.h>
#include <mp4item.h>
#include <mp4tag.h>
#include <tbytevector.h>
#include <tbytevectorstream.h>
#include <tfile.h>
#include <tstring.h>

#include <memory>
#include <optional>
#include <set>

namespace taglib_wasm {

namespace mp4_keyed_detail {

using TagLib::ByteVector;
using TagLib::MP4::Atom;
using TagLib::MP4::Atoms;
using TagLib::MP4::Item;

/** Whether the tags in \a atoms of \a file are keyed metadata, by the handler that they state. */
inline bool is_keyed(TagLib::File* file, const Atoms& atoms) {
    const auto* handler = atoms.find("moov", "udta", "meta", "hdlr");
    if (handler == nullptr || handler->length() < 20) return false;
    file->seek(handler->offset() + 16);
    return file->readBlock(4) == "mdta";
}

/** Whether \a atom, one of the list, has a name of four letters, not the number of a key. */
inline bool is_named(const Atom* atom) { return atom->name()[0] != '\0'; }

/** Give \a tag what the atoms with ordinary names in \a atoms hold, the first of each name. */
inline void read_named(TagLib::File* file, const Atoms& atoms, TagLib::MP4::Tag* tag) {
    const auto* ilst = atoms.find("moov", "udta", "meta", "ilst");
    if (ilst == nullptr) return;
    std::set<TagLib::String> read;
    for (const auto* atom : ilst->children()) {
        if (!is_named(atom)) continue;
        const auto [name, item] =
            Mp4ItemFactory::instance()->parseItem(atom, atom_bytes(file, atom).mid(8));
        if (item.isValid() && read.insert(name).second) tag->setItem(name, item);
    }
}

/** Whether TagLib stores \a item, named \a name, under a key as it is: in an empty file. */
inline bool has_key(const TagLib::String& name, const Item& item) {
    const auto atom = [](const char* type, const ByteVector& content) {
        return ByteVector::fromUInt(content.size() + 8) + ByteVector(type) + content;
    };
    const ByteVector zeros(4, '\0');
    const ByteVector meta =
        zeros + atom("hdlr", zeros + zeros + ByteVector("mdta") + ByteVector(13, '\0')) +
        atom("keys", zeros + zeros) + atom("ilst", ByteVector());
    TagLib::ByteVectorStream stream(
        atom("ftyp", ByteVector("M4A ") + zeros) +
        atom("moov", atom("udta", atom("meta", meta))));
    const auto open = [&stream] {
        stream.seek(0);
        return std::make_unique<TagLib::MP4::File>(
            &stream, false, TagLib::AudioProperties::Average, Mp4ItemFactory::instance());
    };
    const auto file = open();
    if (file->tag() == nullptr) return false;
    file->tag()->setItem(name, item);
    if (!file->save()) return false;
    const auto saved = open();
    if (saved->tag() == nullptr) return false;
    Item stored = saved->tag()->item(name);
    // TagLib writes text of no stated type as UTF-8, and says so when it reads that.
    if (item.atomDataType() == TagLib::MP4::TypeUndefined) {
        stored.setAtomDataType(TagLib::MP4::TypeUndefined);
    }
    return stored == item;
}

/** Whether \a name is that of a custom field, "----:com.apple.iTunes:ISRC". */
inline bool is_custom(const TagLib::String& name) { return name.startsWith("----:"); }

/** Whether \a tag has \a item as \a name. */
inline bool holds(const TagLib::MP4::Tag& tag, const TagLib::String& name, const Item& item) {
    return tag.contains(name) && tag.item(name) == item;
}

}  // namespace mp4_keyed_detail

/** Once \a file is read, if it is an MP4 file with keyed metadata: read its other atoms. */
inline void read_named_mp4_atoms(TagLib::File* file) {
    auto* mp4 = dynamic_cast<TagLib::MP4::File*>(file);
    if (mp4 == nullptr || mp4->tag() == nullptr) return;
    const TagLib::MP4::Atoms atoms(mp4);
    if (mp4_keyed_detail::is_keyed(mp4, atoms)) {
        mp4_keyed_detail::read_named(mp4, atoms, mp4->tag());
    }
}

/**
 * Right before TagLib writes \a mp4: leave it only what it stores under a key. Returns the
 * atoms with ordinary names to write behind that, for settle_mp4_tags; nothing for a file
 * without keyed metadata.
 */
inline std::optional<TagLib::ByteVector> hold_named_mp4_atoms(TagLib::MP4::File* mp4) {
    using namespace mp4_keyed_detail;
    Atoms atoms(mp4);
    if (!is_keyed(mp4, atoms)) return std::nullopt;
    const auto* factory = Mp4ItemFactory::instance();
    const TagLib::MP4::Tag keyed(mp4, &atoms, factory);
    TagLib::MP4::Tag stored(mp4, &atoms, factory);
    read_named(mp4, atoms, &stored);
    prefer_text_genre(mp4, atoms, &stored);

    ByteVector edited;
    std::set<TagLib::String> kept;
    const TagLib::MP4::ItemMap items = mp4->tag()->itemMap();
    for (const auto& [name, item] : items) {
        if (holds(keyed, name, item)) continue;
        const bool isUnedited = holds(stored, name, item);
        const bool belongsUnderKey =
            keyed.contains(name) || (!isUnedited && !is_custom(name));
        if (belongsUnderKey && has_key(name, item)) continue;
        if (isUnedited) kept.insert(name);
        else edited.append(factory->renderItem(name, item));
        mp4->tag()->removeItem(name);
    }
    ByteVector ready;
    if (const auto* ilst = atoms.find("moov", "udta", "meta", "ilst")) {
        for (const auto* atom : ilst->children()) {
            // What TagLib writes behind an atom of size 0, or zeros at the end, would belong
            // to it.
            mp4->seek(atom->offset());
            if (mp4->readBlock(4).toUInt() == 0) {
                mp4->seek(atom->offset());
                mp4->writeBlock(
                    ByteVector::fromUInt(static_cast<unsigned int>(atom->length())));
            }
            const ByteVector bytes = atom_bytes(mp4, atom);
            if (bytes.isEmpty() || !is_named(atom)) continue;
            const auto [name, item] = factory->parseItem(atom, bytes.mid(8));
            if (!item.isValid() || kept.count(name) != 0) ready.append(bytes);
        }
    }
    return ready.append(edited);
}

/**
 * After TagLib's save, on \a mp4 read anew: make \a ready its list of atoms, behind those
 * that go by the number of a key.
 */
inline bool settle_mp4_tags(TagLib::MP4::File* mp4, const TagLib::ByteVector& ready) {
    using namespace mp4_keyed_detail;
    Atoms atoms(mp4);
    if (!is_keyed(mp4, atoms)) return settle_mp4_atoms(mp4, atoms, ready);
    ByteVector list;
    if (const auto* ilst = atoms.find("moov", "udta", "meta", "ilst")) {
        for (const auto* atom : ilst->children()) {
            if (!is_named(atom)) list.append(atom_bytes(mp4, atom));
        }
    }
    // Without the handler, TagLib writes the list as it is given.
    auto* meta = atoms.find("moov", "udta", "meta");
    const std::unique_ptr<Atom> handler(meta->find("hdlr"));
    meta->removeChild(handler.get());
    return settle_mp4_atoms(mp4, atoms, list.append(ready));
}

}  // namespace taglib_wasm
