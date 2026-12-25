// The check before a save of a Matroska file reads it in pieces, not once for each block:
// a live recording has tens of thousands, and clusters that state no size
// (taglib-mfmy.161).
#include "taglib_tag_bounds.h"

#include <matroskafile.h>
#include <tbytevectorstream.h>

#include <iostream>

namespace {

using TagLib::ByteVector;

class CountingStream : public TagLib::ByteVectorStream {
public:
    using ByteVectorStream::ByteVectorStream;
    ByteVector readBlock(size_t length) override {
        ++reads;
        return ByteVectorStream::readBlock(length);
    }
    int reads = 0;
};

/** \a id, a size in eight bytes, and \a body. */
ByteVector element(unsigned int id, const ByteVector& body) {
    ByteVector size = ByteVector::fromLongLong(body.size());
    size[0] = 1;
    ByteVector bytes = ByteVector::fromUInt(id);
    while (bytes[0] == 0) bytes = bytes.mid(1);
    return bytes + size + body;
}

const ByteVector kNoSize("\x01\xFF\xFF\xFF\xFF\xFF\xFF\xFF", 8);
constexpr unsigned int kSegment = 0x18538067;
constexpr unsigned int kCluster = 0x1F43B675;
constexpr unsigned int kTags = 0x1254C367;

/** Clusters without a size, and \a last behind them. */
ByteVector recording(const ByteVector& last) {
    const ByteVector block = element(0xA3, ByteVector(160, 'a'));
    ByteVector cluster = ByteVector::fromUInt(kCluster) + kNoSize;
    for (int i = 0; i < 50; ++i) cluster.append(block);
    ByteVector file = element(0x1A45DFA3, element(0x4282, "matroska")) +
                      ByteVector::fromUInt(kSegment) + kNoSize;
    for (int i = 0; i < 400; ++i) file.append(cluster);
    return file + last;
}

}  // namespace

int main() {
    int failures = 0;
    const auto check = [&failures](const char* what, bool passed) {
        std::cout << (passed ? "PASS " : "FAIL ") << what << "\n";
        if (!passed) ++failures;
    };
    // Tags that state too much take in the cluster behind them.
    const ByteVector taken = element(kTags, element(kCluster, ByteVector(8, 'a')));
    for (const bool takesIn : {false, true}) {
        CountingStream stream(recording(takesIn ? taken : ByteVector()));
        TagLib::Matroska::File file(&stream);
        stream.reads = 0;
        const bool found = taglib_wasm::tag_bounds_detail::matroska_out_of_bounds(&file);
        check(takesIn ? "finds the tags behind 20,000 blocks" : "finds nothing wrong",
              found == takesIn);
        check("in few reads", stream.reads < 2000);
    }
    return failures == 0 ? 0 : 1;
}
