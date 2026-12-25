// A save is refused where an ID3v2 tag would be larger than the 28 bits of its size
// field can state (taglib-mfmy.125).
#include "taglib_id3v2_file.h"
#include "taglib_live_save.h"
#include "taglib_pictures_support.h"

#include <mpegfile.h>
#include <tbytevectorstream.h>

#include <iostream>
#include <memory>

namespace {

using taglib_live::LiveSaveStatus;

constexpr size_t kMb = 1024 * 1024;

/** The status of a save with two pictures of \a pictureSize bytes. */
LiveSaveStatus save_with(size_t pictureSize, int version) {
    TagLib::ByteVectorStream stream{TagLib::ByteVector()};
    // As in the module: a class that knows where its tag is, read again after a save.
    using File = taglib_wasm::Id3v2File<TagLib::MPEG::File>;
    auto ref = std::make_unique<TagLib::FileRef>(new File(&stream));
    TagLib::List<TagLib::VariantMap> pictures;
    for (const char* type : {"Front Cover", "Back Cover"}) {
        TagLib::VariantMap picture;
        picture["data"] = TagLib::ByteVector(pictureSize, type[0]);
        picture["mimeType"] = TagLib::String("image/png");
        picture["pictureType"] = TagLib::String(type);
        pictures.append(picture);
    }
    taglib_wasm::set_pictures(ref->file(), pictures);
    taglib_live::SaveOptions options;
    options.id3v2Version = version;
    const auto reparse = [&] {
        ref = std::make_unique<TagLib::FileRef>(new File(&stream));
        return true;
    };
    return taglib_live::save_live_file(ref, options, reparse).status;
}

}  // namespace

int main() {
    int failures = 0;
    for (const int version : {3, 4}) {
        const bool passed =
            save_with(100 * kMb, version) == LiveSaveStatus::Saved &&
            save_with(128 * kMb, version) == LiveSaveStatus::Refused;
        std::cout << (passed ? "PASS" : "FAIL") << " 200 MB are saved as ID3v2."
                  << version << ", 256 MB are refused\n";
        if (!passed) ++failures;
    }
    return failures == 0 ? 0 : 1;
}
