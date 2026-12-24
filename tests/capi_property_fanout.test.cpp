// Drift test for src/capi/taglib_property_patch.h: property_targets() copies
// each format's File::setProperties() fan-out. For every format, TagLib's own
// whole-map write must reach exactly the tags property_targets() lists as its
// fan-out, and property_targets() must list every tag the class carries
// (listed here independently). A failure means TagLib changed its fan-out or
// a tag is missing: update property_targets() to match.
//
// It also checks the rule property_targets() serves: apply_property_patch()
// updates every tag holding the field (owner decision, 2026-12-16), and a
// removal leaves none. And read_properties() (taglib_property_read.h) must
// agree with TagUnion's own per-field fallback: after a write that creates
// the primary tag, its TITLE is what tag()->title() reports.
#include "taglib_property_patch.h"
#include "taglib_property_read.h"

#include <apefile.h>
#include <dsdifffile.h>
#include <fileref.h>
#include <flacfile.h>
#include <mpcfile.h>
#include <mpegfile.h>
#include <tbytevectorstream.h>
#include <trueaudiofile.h>
#include <wavfile.h>
#include <wavpackfile.h>

#include <fstream>
#include <iostream>
#include <iterator>
#include <memory>
#include <set>
#include <string>
#include <vector>

namespace {

using Seed = void (*)(TagLib::File*);
using Tags = std::vector<TagLib::Tag*> (*)(TagLib::File*);

struct Case {
    const char* name;
    const char* path;
    // Gives the file every secondary tag its class can carry, so each one is
    // either in the fan-out or provably outside it.
    Seed seed;
    // Every tag the class carries, from its own accessors.
    Tags all;
};

template <typename F>
void seed_id3v1(TagLib::File* file) {
    dynamic_cast<F*>(file)->ID3v1Tag(true)->setTitle("seed");
}

void seed_mpeg(TagLib::File* file) {
    auto* mpeg = dynamic_cast<TagLib::MPEG::File*>(file);
    mpeg->ID3v1Tag(true)->setTitle("seed");
    mpeg->APETag(true)->setTitle("seed");
}

void seed_flac(TagLib::File* file) {
    auto* flac = dynamic_cast<TagLib::FLAC::File*>(file);
    flac->ID3v2Tag(true)->setTitle("seed");
    flac->ID3v1Tag(true)->setTitle("seed");
}

void seed_dsdiff(TagLib::File* file) {
    dynamic_cast<TagLib::DSDIFF::File*>(file)->DIINTag(true)->setTitle("seed");
}

void seed_none(TagLib::File*) {}

std::vector<TagLib::Tag*> mpeg_tags(TagLib::File* file) {
    auto* f = dynamic_cast<TagLib::MPEG::File*>(file);
    return {f->ID3v2Tag(), f->ID3v1Tag(), f->APETag()};
}
std::vector<TagLib::Tag*> flac_tags(TagLib::File* file) {
    auto* f = dynamic_cast<TagLib::FLAC::File*>(file);
    return {f->xiphComment(), f->ID3v2Tag(), f->ID3v1Tag()};
}
std::vector<TagLib::Tag*> wav_tags(TagLib::File* file) {
    auto* f = dynamic_cast<TagLib::RIFF::WAV::File*>(file);
    return {f->ID3v2Tag(), f->InfoTag()};
}
template <typename F>
std::vector<TagLib::Tag*> ape_family_tags(TagLib::File* file) {
    auto* f = dynamic_cast<F*>(file);
    return {f->APETag(), f->ID3v1Tag()};
}
std::vector<TagLib::Tag*> tta_tags(TagLib::File* file) {
    auto* f = dynamic_cast<TagLib::TrueAudio::File*>(file);
    return {f->ID3v2Tag(), f->ID3v1Tag()};
}
std::vector<TagLib::Tag*> dsdiff_tags(TagLib::File* file) {
    auto* f = dynamic_cast<TagLib::DSDIFF::File*>(file);
    return {f->ID3v2Tag(), f->DIINTag()};
}
std::vector<TagLib::Tag*> single_tag(TagLib::File* file) {
    return {file->tag()};
}

bool holds_probe(TagLib::Tag* tag) {
    const TagLib::PropertyMap props = tag->properties();
    return props.contains("TITLE") && props["TITLE"].contains("PROBE");
}

bool title_everywhere(const Case& c, TagLib::File* file,
                      const char* value) {
    const TagLib::String expected(value);
    for (TagLib::Tag* tag : c.all(file)) {
        if (tag == nullptr) continue;
        const bool holds = expected.isEmpty() ? !tag->title().isEmpty()
                                              : tag->title() != expected;
        if (holds) return false;
    }
    return true;
}

bool check_patch(const Case& c, TagLib::File* file) {
    c.seed(file);
    taglib_wasm::apply_property_patch(file, {{"ARTIST", TagLib::StringList("A"), {}, {}}});
    const TagLib::PropertyMap read = taglib_wasm::read_properties(file);
    const TagLib::String unionTitle = file->tag()->title();
    const TagLib::String readTitle =
        read.contains("TITLE") && !read["TITLE"].isEmpty() ? read["TITLE"].front()
                                                           : TagLib::String();
    if (readTitle != unionTitle) {
        std::cout << "FAIL " << c.name << ": read TITLE '" << readTitle.to8Bit(true)
                  << "' but TagUnion reports '" << unionTitle.to8Bit(true) << "'\n";
        return false;
    }
    taglib_wasm::apply_property_patch(file, {{"TITLE", TagLib::StringList("NEW"), {}, {}}});
    if (!title_everywhere(c, file, "NEW")) {
        std::cout << "FAIL " << c.name << ": a tag kept a stale title\n";
        return false;
    }
    taglib_wasm::apply_property_patch(file, {{"TITLE", TagLib::StringList(), {}, {}}});
    if (!title_everywhere(c, file, "")) {
        std::cout << "FAIL " << c.name << ": a tag kept a removed title\n";
        return false;
    }
    return true;
}

bool run(const Case& c, const std::string& root) {
    std::ifstream in(root + "/" + c.path, std::ios::binary);
    const std::vector<char> bytes((std::istreambuf_iterator<char>(in)), {});
    if (bytes.empty()) {
        std::cout << "FAIL " << c.name << ": cannot read " << c.path << "\n";
        return false;
    }
    TagLib::ByteVectorStream stream(
        TagLib::ByteVector(bytes.data(), static_cast<unsigned int>(bytes.size())));
    TagLib::FileRef ref(&stream);
    TagLib::File* file = ref.file();
    if (file == nullptr || !file->isValid()) {
        std::cout << "FAIL " << c.name << ": TagLib cannot open " << c.path << "\n";
        return false;
    }
    c.seed(file);
    const auto targets = taglib_wasm::property_patch_detail::property_targets(file);
    TagLib::PropertyMap map = file->properties();
    map["TITLE"] = TagLib::StringList("PROBE");
    file->setProperties(map);

    const std::set<TagLib::Tag*> fanOut(targets.fanOut.begin(), targets.fanOut.end());
    std::set<TagLib::Tag*> listed = fanOut;
    listed.insert(targets.others.begin(), targets.others.end());
    bool ok = true;
    for (TagLib::Tag* tag : c.all(file)) {
        if (tag != nullptr && listed.count(tag) == 0) {
            std::cout << "FAIL " << c.name
                      << ": property_targets() omits one of the file's tags\n";
            ok = false;
        }
    }
    for (TagLib::Tag* tag : targets.fanOut) {
        if (!holds_probe(tag)) {
            std::cout << "FAIL " << c.name
                      << ": a fan-out tag did not take TagLib's write\n";
            ok = false;
        }
    }
    for (TagLib::Tag* tag : targets.others) {
        if (holds_probe(tag)) {
            std::cout << "FAIL " << c.name
                      << ": TagLib wrote a tag outside the fan-out\n";
            ok = false;
        }
    }
    TagLib::ByteVectorStream fresh(
        TagLib::ByteVector(bytes.data(), static_cast<unsigned int>(bytes.size())));
    TagLib::FileRef patched(&fresh);
    if (patched.file() == nullptr || !check_patch(c, patched.file())) ok = false;
    if (ok) {
        std::cout << "PASS " << c.name << " (" << fanOut.size() << " fan-out, "
                  << targets.others.size() << " other)\n";
    }
    return ok;
}

}  // namespace

int main(int argc, char** argv) {
    const std::string root = argc > 1 ? argv[1] : "lib/taglib/tests/data";
    const Case cases[] = {
        {"MPEG", "xing.mp3", seed_mpeg, mpeg_tags},
        {"FLAC", "silence-44-s.flac", seed_flac, flac_tags},
        {"WAV", "empty.wav", seed_none, wav_tags},
        {"APE", "mac-399.ape", seed_id3v1<TagLib::APE::File>,
         ape_family_tags<TagLib::APE::File>},
        {"MPC", "click.mpc", seed_id3v1<TagLib::MPC::File>,
         ape_family_tags<TagLib::MPC::File>},
        {"WavPack", "click.wv", seed_id3v1<TagLib::WavPack::File>,
         ape_family_tags<TagLib::WavPack::File>},
        {"TrueAudio", "empty.tta", seed_id3v1<TagLib::TrueAudio::File>, tta_tags},
        {"DSDIFF", "empty10ms.dff", seed_dsdiff, dsdiff_tags},
        {"AIFF", "empty.aiff", seed_none, single_tag},
        {"DSF", "empty10ms.dsf", seed_none, single_tag},
    };
    int failures = 0;
    for (const Case& c : cases) {
        if (!run(c, root)) ++failures;
    }
    return failures == 0 ? 0 : 1;
}
