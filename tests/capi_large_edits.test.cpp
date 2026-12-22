// An edit that runs out of memory loses no picture (taglib-mfmy.126), and a save is
// refused where an ID3v2 tag would be larger than its size field can state.
#include "taglib_live_save.h"
#include "taglib_pictures_support.h"

#include <mpegfile.h>
#include <tbytevectorstream.h>
#include <tfilestream.h>

#include <cstdlib>
#include <functional>
#include <iostream>
#include <memory>
#include <new>
#include <string>
#include <vector>

namespace {

using TagLib::ByteVector;
using Pictures = TagLib::List<TagLib::VariantMap>;
using Names = std::vector<std::string>;

constexpr size_t kLarge = 512 * 1024;

/** How many requests for much memory are granted from now on; none is counted at -1. */
int granted = -1;

}  // namespace

void* operator new(size_t size) {
    if (size >= kLarge && granted >= 0 && granted-- == 0) {
        granted = -1;
        throw std::bad_alloc();
    }
    if (void* memory = std::malloc(size)) return memory;
    throw std::bad_alloc();
}
void operator delete(void* memory) noexcept { std::free(memory); }
void operator delete(void* memory, size_t) noexcept { std::free(memory); }

namespace {

int failures = 0;

void check(bool passed, const std::string& what) {
    if (!passed) std::cout << "FAIL " << what << "\n";
    if (!passed) ++failures;
}

/** A picture larger than kLarge that starts with \a name. */
TagLib::VariantMap picture(const std::string& name, const char* type) {
    TagLib::VariantMap map;
    map["data"] = ByteVector(name.c_str()) + ByteVector(2 * kLarge, name[0]);
    map["mimeType"] = TagLib::String("image/png");
    map["pictureType"] = TagLib::String(type);
    return map;
}

Names shown(TagLib::File* file) {
    Names names;
    for (const auto& entry : taglib_wasm::shown_pictures(file)) {
        const ByteVector data = entry.stored.value("data").value<ByteVector>();
        names.emplace_back(data.data(), 3);
    }
    return names;
}

using Edit = std::function<void(TagLib::File*)>;

const std::vector<std::pair<std::string, Edit>> kEdits = {
    {"set",
     [](auto* file) {
         taglib_wasm::set_pictures(
             file, {picture("new", "Front Cover"), picture("too", "Back Cover")});
     }},
    {"replace",
     [](auto* file) {
         taglib_wasm::replace_picture_by_type(file, picture("new", "Front Cover"));
     }},
    {"add",
     [](auto* file) { taglib_wasm::add_picture(file, picture("new", "Front Cover")); }},
};

/** Make each request for much memory of \a edit fail in turn. */
void fails_whole(const std::string& path, const std::string& name, const Edit& edit) {
    for (int allowed = 0;; ++allowed) {
        TagLib::FileStream onDisk(path.c_str(), true);
        TagLib::ByteVectorStream stream(onDisk.readBlock(onDisk.length()));
        TagLib::FileRef ref(&stream);
        if (ref.isNull()) return check(false, "cannot open " + path);
        taglib_wasm::set_pictures(
            ref.file(), {picture("one", "Front Cover"), picture("two", "Back Cover")});
        const Names before = shown(ref.file());
        bool failed = false;
        granted = allowed;
        try {
            edit(ref.file());
        } catch (const std::bad_alloc&) {
            failed = true;
        }
        granted = -1;
        const Names after = shown(ref.file());
        if (!failed) {
            return check(allowed > 0 && after != before, name + " does nothing");
        }
        std::string now;
        for (const auto& each : after) now += each + " ";
        check(after == before,
              name + ": request " + std::to_string(allowed) + " left " + now);
    }
}

taglib_live::LiveSaveStatus save_with(size_t pictureSize, int version) {
    TagLib::ByteVectorStream stream{ByteVector()};
    auto ref = std::make_unique<TagLib::FileRef>(new TagLib::MPEG::File(&stream, false));
    Pictures pictures;
    for (const char* type : {"Front Cover", "Back Cover"}) {
        auto each = picture(type, type);
        each["data"] = ByteVector(pictureSize, type[0]);
        pictures.append(each);
    }
    taglib_wasm::set_pictures(ref->file(), pictures);
    taglib_live::SaveOptions options;
    options.id3v2Version = version;
    return taglib_live::save_live_file(ref, options, [] { return true; }).status;
}

}  // namespace

int main(int, char** argv) {
    const std::string data = std::string(argv[1]) + "/";
    for (const char* file :
         {"xing.mp3", "empty.wav", "silence-44-s.flac", "empty.ogg",
          "correctness_gain_silent_output.opus", "click.wv", "mac-399.ape",
          "click.mpc", "no-tags.m4a", "silence-1.wma", "no-tags.mka"}) {
        for (const auto& [name, edit] : kEdits) {
            fails_whole(data + file, std::string(file) + ", " + name, edit);
        }
    }
    constexpr size_t kMb = 1024 * 1024;
    for (const int version : {3, 4}) {
        using enum taglib_live::LiveSaveStatus;
        check(save_with(100 * kMb, version) != Refused, "200 MB are refused");
        check(save_with(128 * kMb, version) == Refused, "256 MB are not refused");
    }
    std::cout << (failures == 0 ? "PASS" : "FAIL") << " edits of large pictures\n";
    return failures == 0 ? 0 : 1;
}
