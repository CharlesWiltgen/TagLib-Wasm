/**
 * @fileoverview Positions in a fragmented MP4 file, shared by both backends
 * (taglib-mfmy.71).
 *
 * THE TAGLIB BEHAVIOR. A fragmented file is a row of fragments, each a moof and its
 * audio. A moof can state where the audio starts, counted from the beginning of the
 * file. A tag in front moves them all; TagLib corrects that in the first moof alone
 * (mp4tag.cpp updateOffsets, and the same in mp4qtchapterlist.cpp), so players read
 * the audio of every other one from the wrong place. Nor does it correct the index at
 * the end (mfra), which players can seek by.
 *
 * Here the positions that a file states are noted before TagLib saves it. After that
 * each is written anew, moved by as much as the atom of the file that it leads to. The
 * atoms are listed here: TagLib stops at 50,000, and takes four zeros at the end of
 * user data, as QuickTime writes them, for an atom that hides all behind it.
 *
 * DELETE mp4_positions() and settle_mp4_positions() when tests/mp4-fragments.test.ts
 * passes without them, and hides_mp4_parts() when tests/mp4-hidden-tracks.test.ts says
 * so.
 */
#ifndef TAGLIB_MP4_FRAGMENTS_H
#define TAGLIB_MP4_FRAGMENTS_H

#include <mp4atom.h>
#include <mp4file.h>
#include <tbytevector.h>
#include <tfile.h>

#include <algorithm>
#include <optional>
#include <vector>

namespace taglib_wasm {

namespace mp4_fragments_detail {

using TagLib::ByteVector;
using TagLib::offset_t;

struct Atom {
    /** Its four letters, as a number: a file can have millions. */
    unsigned int name = 0;
    offset_t start = 0;
    /** Where its content starts. */
    offset_t body = 0;
    offset_t end = 0;
};

constexpr unsigned int named(const char (&name)[5]) {
    unsigned int letters = 0;
    for (int i = 0; i < 4; ++i) {
        letters = letters << 8 | static_cast<unsigned char>(name[i]);
    }
    return letters;
}

inline ByteVector read(TagLib::File* file, offset_t at, offset_t size) {
    file->seek(at);
    return file->readBlock(static_cast<size_t>(size));
}

/** The atoms from \a at to \a end. One that states no size, or too much, ends there. */
inline std::vector<Atom> atoms_in(TagLib::File* file, offset_t at, offset_t end) {
    constexpr offset_t kHead = 8;
    constexpr offset_t kWideHead = 16;
    std::vector<Atom> atoms;
    while (end - at >= kHead) {
        const ByteVector head = read(file, at, std::min(kWideHead, end - at));
        if (head.size() < kHead) break;
        offset_t size = head.toUInt();
        const bool wide = size == 1 && head.size() == kWideHead;
        if (wide) size = head.toLongLong(8U);
        const offset_t own = wide ? kWideHead : kHead;
        if (size < own || size > end - at) size = end - at;
        if (size < own) break;
        atoms.push_back({head.toUInt(4U), at, at + own, at + size});
        at += size;
    }
    return atoms;
}

/** A number in the file that is a position in it. */
struct Position {
    /** Where the number stands. */
    offset_t at = 0;
    bool wide = false;
    offset_t value = 0;
    /** Where it leads to. */
    offset_t target = 0;
};

/**
 * The base that each traf in \a moof states, if it does (8.8.7). Its audio starts as
 * far behind that as the first trun says (8.8.8).
 */
inline void add_bases(TagLib::File* file, const Atom& moof,
                      std::vector<Position>& positions) {
    for (const Atom& traf : atoms_in(file, moof.body, moof.end)) {
        if (traf.name != named("traf")) continue;
        Position base;
        offset_t distance = 0;
        bool known = false;
        for (const Atom& atom : atoms_in(file, traf.body, traf.end)) {
            // Both have eight bytes first, then this if the last flag is set.
            constexpr unsigned int kStated = 8;
            const ByteVector data = read(file, atom.body, kStated + 8);
            const bool stated = data.size() >= kStated + 4 && (data[3] & 1) != 0;
            if (!stated) continue;
            if (atom.name == named("tfhd") && data.size() == kStated + 8) {
                base = {atom.body + kStated, true, data.toLongLong(kStated), 0};
            } else if (atom.name == named("trun") && !known) {
                distance = static_cast<int>(data.toUInt(kStated));
                known = true;
            }
        }
        if (base.at == 0) continue;
        // Added to a number of any size it could leave the range of one.
        const bool inside = base.value >= 0 && base.value <= file->length();
        base.target = inside ? base.value + distance : base.value;
        positions.push_back(base);
    }
}

/** The fragments that each tfra in the index \a mfra lists (8.8.10). */
inline void add_index(TagLib::File* file, const Atom& mfra,
                      std::vector<Position>& positions) {
    constexpr unsigned int kEntries = 16;
    for (const Atom& tfra : atoms_in(file, mfra.body, mfra.end)) {
        if (tfra.name != named("tfra")) continue;
        const ByteVector data = read(file, tfra.body, tfra.end - tfra.body);
        if (data.size() < kEntries) continue;
        const bool wide = data[0] == 1;
        const unsigned int field = wide ? 8 : 4;
        // Two bits each: the sizes of three numbers behind the position, less one.
        const unsigned int sizes = data.toUInt(8U);
        const unsigned int entry = 2 * field + ((sizes >> 4) & 3) +
                                   ((sizes >> 2) & 3) + (sizes & 3) + 3;
        const unsigned int count =
            std::min(data.toUInt(12U), (data.size() - kEntries) / entry);
        for (unsigned int i = 0; i < count; ++i) {
            // A time in front of it.
            const unsigned int at = kEntries + i * entry + field;
            const offset_t value = wide ? static_cast<offset_t>(data.toLongLong(at))
                                        : static_cast<offset_t>(data.toUInt(at));
            positions.push_back({tfra.body + at, wide, value, value});
        }
    }
}

}  // namespace mp4_fragments_detail

namespace mp4_fragments_detail {

/**
 * The atoms that a save has to correct or replace: positions of audio, and tags. A
 * cmov holds all of them, compressed, as old QuickTime files have it.
 */
inline bool is_written(unsigned int name) {
    return name == named("stco") || name == named("co64") || name == named("ilst") ||
           name == named("cmov");
}

/**
 * How many of those the \a parent holds, \a depth levels down at most. In a moov, they
 * stand four levels down: trak, mdia, minf, stbl.
 */
inline size_t count_written(TagLib::File* file, const Atom& parent, int depth) {
    offset_t body = parent.body;
    if (parent.name == named("meta")) {
        // Version and flags stand in front of its atoms, but not in QuickTime's form.
        const ByteVector first = read(file, body, 8);
        if (first.size() == 8 && first.toUInt(4U) != named("hdlr")) body += 4;
    }
    size_t count = 0;
    for (const Atom& atom : atoms_in(file, body, parent.end)) {
        if (is_written(atom.name)) ++count;
        const bool holds_atoms =
            atom.name == named("trak") || atom.name == named("mdia") ||
            atom.name == named("minf") || atom.name == named("stbl") ||
            atom.name == named("udta") || atom.name == named("meta");
        if (holds_atoms && depth > 0) count += count_written(file, atom, depth - 1);
    }
    return count;
}

}  // namespace mp4_fragments_detail

/**
 * Whether the moov of \a file holds audio positions or a tag that TagLib does not find
 * (taglib-mfmy.74). It takes the four zeros that can end user data, as QuickTime
 * writes it, for an atom up to the end of the file, which hides what follows. Nor does
 * it look into a compressed moov (cmov, taglib-mfmy.76). A save would leave the
 * positions as they are and lose that audio.
 */
inline bool hides_mp4_parts(TagLib::File* file) {
    using namespace mp4_fragments_detail;
    if (dynamic_cast<TagLib::MP4::File*>(file) == nullptr) return false;
    const TagLib::MP4::Atoms seen(file);
    const auto* moov = seen.find("moov");
    if (moov == nullptr) return false;
    size_t found = 0;
    for (const char* name : {"stco", "co64", "ilst"}) {
        found += moov->findall(name, true).size();
    }
    for (const Atom& atom : atoms_in(file, 0, file->length())) {
        if (atom.start == moov->offset()) return count_written(file, atom, 4) > found;
    }
    return false;
}

/** The atoms of a fragmented MP4 file and the positions it states, in their order. */
struct Mp4Positions {
    std::vector<mp4_fragments_detail::Atom> atoms;
    std::vector<mp4_fragments_detail::Position> stated;
};

/** What \a file states now; nothing for one that is no fragmented MP4 file. */
inline Mp4Positions mp4_positions(TagLib::File* file) {
    using namespace mp4_fragments_detail;
    Mp4Positions found;
    if (dynamic_cast<TagLib::MP4::File*>(file) == nullptr) return found;
    found.atoms = atoms_in(file, 0, file->length());
    for (const Atom& atom : found.atoms) {
        if (atom.name == named("moof")) add_bases(file, atom, found.stated);
        if (atom.name == named("mfra")) add_index(file, atom, found.stated);
    }
    return found;
}

namespace mp4_fragments_detail {

/**
 * By how much each of the atoms \a before has moved, or nothing for one that is gone:
 * a save can add and remove the samples of chapters. It changes the size of no other
 * atom but the moov.
 */
inline std::vector<std::optional<offset_t>> shifts(const std::vector<Atom>& before,
                                                   const std::vector<Atom>& now) {
    std::vector<std::optional<offset_t>> moved(before.size());
    size_t next = 0;
    for (size_t i = 0; i < before.size() && next < now.size(); ++i) {
        const Atom& was = before[i];
        const Atom& is = now[next];
        const bool same = was.name == is.name &&
                          (was.name == named("moov") ||
                           was.end - was.start == is.end - is.start);
        if (!same) continue;
        moved[i] = is.start - was.start;
        ++next;
    }
    return moved;
}

}  // namespace mp4_fragments_detail

/**
 * After a save of \a file, which stated \a before: move each position by as much as the
 * atom it leads to. False when that atom is gone.
 */
inline bool settle_mp4_positions(TagLib::File* file, const Mp4Positions& before) {
    using namespace mp4_fragments_detail;
    if (before.stated.empty()) return true;
    const Mp4Positions now = mp4_positions(file);
    if (now.stated.size() != before.stated.size()) return false;
    const auto moved = shifts(before.atoms, now.atoms);
    for (size_t i = 0; i < before.stated.size(); ++i) {
        const offset_t target = before.stated[i].target;
        const auto atom =
            std::partition_point(before.atoms.begin(), before.atoms.end(),
                                 [target](const auto& a) { return a.end <= target; });
        // Outside the file, and so of no use before either.
        if (atom == before.atoms.end() || target < atom->start) continue;
        const auto shift = moved[static_cast<size_t>(atom - before.atoms.begin())];
        if (!shift) return false;
        const offset_t value = before.stated[i].value + *shift;
        const Position& position = now.stated[i];
        if (position.value == value) continue;
        file->seek(position.at);
        file->writeBlock(position.wide
                             ? ByteVector::fromLongLong(value)
                             : ByteVector::fromUInt(static_cast<unsigned int>(value)));
    }
    return true;
}

}  // namespace taglib_wasm

#endif  // TAGLIB_MP4_FRAGMENTS_H
