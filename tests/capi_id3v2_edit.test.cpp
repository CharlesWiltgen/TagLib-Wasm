// An edit of ID3v2 frames that runs out of memory changes nothing (taglib-mfmy.126).
#include "taglib_id3v2_tags.h"

#include <attachedpictureframe.h>
#include <mpegfile.h>
#include <tbytevectorstream.h>

#include <iostream>
#include <memory>
#include <new>
#include <string>
#include <vector>

namespace {

using TagLib::ByteVector;
using TagLib::ID3v2::AttachedPictureFrame;
using TagLib::ID3v2::Frame;

/** The memory runs out when a frame is rendered that holds this. */
const ByteVector kTooLarge("too large");

ByteVector rendered(Frame* frame) {
    const ByteVector bytes = taglib_wasm::id3v2_tags_detail::stated_bytes(frame);
    if (bytes.find(kTooLarge) >= 0) throw std::bad_alloc();
    return bytes;
}

std::unique_ptr<Frame> picture(const ByteVector& data) {
    auto frame = std::make_unique<AttachedPictureFrame>();
    frame->setMimeType("image/png");
    frame->setPicture(data);
    return frame;
}

std::vector<std::string> pictures(TagLib::File* file) {
    std::vector<std::string> data;
    for (auto* frame : taglib_wasm::shown_id3v2_frames(file, "APIC")) {
        const ByteVector bytes = dynamic_cast<AttachedPictureFrame*>(frame)->picture();
        data.emplace_back(bytes.data(), bytes.size());
    }
    return data;
}

int failures = 0;

void check(bool passed, const char* what) {
    std::cout << (passed ? "PASS " : "FAIL ") << what << "\n";
    if (!passed) ++failures;
}

/** \a file with the pictures "one" and "two", set to \a data. False when that threw. */
bool set(TagLib::File* file, const std::vector<ByteVector>& data) {
    taglib_wasm::OwnedId3v2Frames fresh;
    for (const auto& each : data) fresh.push_back(picture(each));
    try {
        taglib_wasm::set_id3v2_frames(file, "APIC", std::move(fresh), rendered);
        return true;
    } catch (const std::bad_alloc&) {
        return false;
    }
}

}  // namespace

int main() {
    using Names = std::vector<std::string>;
    TagLib::ByteVectorStream stream{ByteVector()};
    TagLib::MPEG::File file(&stream, false);
    check(!set(&file, {kTooLarge}) && pictures(&file).empty(),
          "a failed edit adds nothing");
    set(&file, {"one", "two"});
    auto* kept = taglib_wasm::shown_id3v2_frames(&file, "APIC").front();
    check(!set(&file, {"new", kTooLarge}) && pictures(&file) == Names{"one", "two"},
          "a failed edit leaves the pictures as they were");
    check(set(&file, {"new", "one"}) && pictures(&file) == Names{"new", "one"} &&
              taglib_wasm::shown_id3v2_frames(&file, "APIC").back() == kept,
          "an edit gives the new order, and a frame that is there stays itself");
    set(&file, {ByteVector(100 * 1024 * 1024, 'a'), ByteVector(100 * 1024 * 1024, 'b')});
    check(!taglib_wasm::oversized_id3v2_tag(file.ID3v2Tag(), 4), "200 MB fit in a tag");
    set(&file, {ByteVector(128 * 1024 * 1024, 'a'), ByteVector(128 * 1024 * 1024, 'b')});
    check(taglib_wasm::oversized_id3v2_tag(file.ID3v2Tag(), 4) &&
              taglib_wasm::oversized_id3v2_tag(file.ID3v2Tag(), 3),
          "256 MB do not fit in a tag");
    return failures == 0 ? 0 : 1;
}
