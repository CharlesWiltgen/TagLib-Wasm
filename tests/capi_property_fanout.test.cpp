// Drift test for src/capi/taglib_property_patch.h: property_targets() copies
// each format's File::setProperties() fan-out. For every format, TagLib's own
// whole-map write must reach exactly the tags property_targets() lists as its
// fan-out, and none of the file's other tags. A failure means TagLib changed
// its fan-out: update property_targets() to match.
#include "taglib_property_patch.h"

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

struct Case {
    const char* name;
    const char* path;
    // Gives the file every secondary tag its class can carry, so each one is
    // either in the fan-out or provably outside it.
    Seed seed;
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

bool holds_probe(TagLib::Tag* tag) {
    const TagLib::PropertyMap props = tag->properties();
    return props.contains("TITLE") && props["TITLE"].contains("PROBE");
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
    bool ok = true;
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
        {"MPEG", "xing.mp3", seed_mpeg},
        {"FLAC", "silence-44-s.flac", seed_flac},
        {"WAV", "empty.wav", seed_none},
        {"APE", "mac-399.ape", seed_id3v1<TagLib::APE::File>},
        {"MPC", "click.mpc", seed_id3v1<TagLib::MPC::File>},
        {"WavPack", "click.wv", seed_id3v1<TagLib::WavPack::File>},
        {"TrueAudio", "empty.tta", seed_id3v1<TagLib::TrueAudio::File>},
        {"DSDIFF", "empty10ms.dff", seed_dsdiff},
        {"AIFF", "empty.aiff", seed_none},
        {"DSF", "empty10ms.dsf", seed_none},
    };
    int failures = 0;
    for (const Case& c : cases) {
        if (!run(c, root)) ++failures;
    }
    return failures == 0 ? 0 : 1;
}
