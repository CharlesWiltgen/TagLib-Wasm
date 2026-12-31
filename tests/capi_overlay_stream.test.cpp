// OverlayStream must hold what VectorStream holds after the same calls: random
// ones, in the order and the places that TagLib writes, over a source on disk.
#include "core/overlay_stream.h"
#include "core/vector_stream.h"

#include <algorithm>
#include <chrono>
#include <cstdio>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <random>
#include <string>
#include <vector>

namespace {

using TagLib::ByteVector;
using TagLib::offset_t;
using taglib_wasm::OverlayStream;
using taglib_wasm::VectorStream;

int failures = 0;

void check(bool passed, const std::string& what) {
    std::cout << (passed ? "PASS " : "FAIL ") << what << "\n";
    if (!passed) ++failures;
}

std::vector<char> source_bytes(size_t size, std::mt19937& random) {
    std::vector<char> bytes(size);
    for (char& byte : bytes) byte = static_cast<char>(random());
    return bytes;
}

void write_file(const std::string& path, const std::vector<char>& bytes) {
    std::ofstream(path, std::ios::binary | std::ios::trunc)
        .write(bytes.data(), static_cast<std::streamsize>(bytes.size()));
}

std::vector<char> content(OverlayStream& stream) {
    std::vector<char> bytes(static_cast<size_t>(stream.length()));
    if (!stream.copy(0, bytes.data(), bytes.size())) bytes.clear();
    return bytes;
}

std::vector<char> content(const VectorStream& stream) {
    return {stream.bufData(), stream.bufData() + stream.bufSize()};
}

}  // namespace

int main() {
    const std::string path =
        (std::filesystem::temp_directory_path() / "taglib-wasm-overlay").string();
    std::mt19937 random(20261222);

    int different = 0;
    for (int round = 0; round < 2000; ++round) {
        const std::vector<char> bytes = source_bytes(random() % 900 + 1, random);
        write_file(path, bytes);
        OverlayStream overlay(path.c_str());
        VectorStream plain{std::vector<char>(bytes)};
        bool same = true;
        for (int step = 0; step < 40 && same; ++step) {
            const offset_t at = static_cast<offset_t>(random() % (plain.bufSize() + 6)) - 2;
            const size_t size = random() % (random() % 4 == 0 ? 300 : 12);
            const size_t replace = random() % 2 * (random() % 60);
            const ByteVector data(static_cast<unsigned int>(size),
                                  static_cast<char>(random()));
            switch (random() % 6) {
            case 0:
                overlay.insert(data, at, replace);
                plain.insert(data, at, replace);
                break;
            case 1:
                overlay.removeBlock(at, size);
                plain.removeBlock(at, size);
                break;
            case 2:
                overlay.seek(at);
                plain.seek(at);
                overlay.writeBlock(data);
                plain.writeBlock(data);
                break;
            case 3:
                if (random() % 8 == 0) {
                    overlay.truncate(at);
                    plain.truncate(at);
                }
                break;
            case 4:
                overlay.seek(-static_cast<offset_t>(size), TagLib::IOStream::End);
                plain.seek(-static_cast<offset_t>(size), TagLib::IOStream::End);
                break;
            default:
                overlay.seek(at);
                plain.seek(at);
                break;
            }
            same = overlay.tell() == plain.tell() && overlay.length() == plain.length() &&
                   overlay.readBlock(size) == plain.readBlock(size) &&
                   overlay.tell() == plain.tell() && content(overlay) == content(plain);
        }
        if (same && random() % 2 == 0) {
            // The ranges say where the source has each byte, in order.
            offset_t at = 0, source = 0;
            for (const auto& range : overlay.ranges()) {
                same = same && range.at == at && range.length > 0;
                at += range.length;
                if (range.source < 0) continue;
                same = same && range.source >= source &&
                       std::equal(bytes.begin() + range.source,
                                  bytes.begin() + range.source + range.length,
                                  plain.bufData() + range.at);
                source = range.source + range.length;
            }
            // Written into the source, and read from there: the same content and cursor.
            write_file(path, content(plain));
            same = same && at == plain.length() && overlay.settle() &&
                   overlay.tell() == plain.tell() && content(overlay) == content(plain) &&
                   overlay.ranges().size() == (plain.length() > 0 ? 1 : 0);
        }
        if (!same || overlay.failed()) ++different;
    }
    check(different == 0, "2000 rounds of random calls give the bytes VectorStream gives");

    {
        // Longer than what is read ahead: reads nearby and far away, between writes and saves.
        int wrong = 0;
        for (int round = 0; round < 200; ++round) {
            const std::vector<char> bytes = source_bytes(random() % 60000 + 40000, random);
            write_file(path, bytes);
            OverlayStream overlay(path.c_str());
            VectorStream plain{std::vector<char>(bytes)};
            offset_t at = 0;
            for (int step = 0; step < 200; ++step) {
                at = random() % 4 == 0 ? static_cast<offset_t>(random() % plain.bufSize())
                                       : at + static_cast<offset_t>(random() % 6000) - 1000;
                at = std::clamp<offset_t>(at, 0, plain.length());
                const size_t size = random() % 8 == 0 ? random() % 40000 : random() % 12;
                if (random() % 20 == 0) {
                    const ByteVector data(static_cast<unsigned int>(size), 'w');
                    overlay.insert(data, at, 5);
                    plain.insert(data, at, 5);
                }
                if (random() % 50 == 0) {
                    write_file(path, content(plain));
                    if (!overlay.settle()) ++wrong;
                }
                overlay.seek(at);
                plain.seek(at);
                if (overlay.readBlock(size) != plain.readBlock(size)) ++wrong;
            }
            if (overlay.failed() || content(overlay) != content(plain)) ++wrong;
        }
        check(wrong == 0, "40000 reads of long files give the bytes VectorStream gives");
    }
    {
        write_file(path, source_bytes(5000, random));
        OverlayStream overlay(path.c_str());
        overlay.insert(ByteVector("abc"), 10);
        write_file(path, std::vector<char>(100));
        std::vector<char> bytes(5003);
        check(!overlay.copy(0, bytes.data(), bytes.size()) && !overlay.failed(),
              "a source that got shorter is a failure that copy() tells itself");
        overlay.seek(0);
        check(overlay.readBlock(5003).isEmpty() && overlay.failed(),
              "a read() that gives nothing for it is remembered");
        check(!overlay.settle(), "a source of another length does not settle");
        check(!OverlayStream((path + "-missing").c_str()).isOpen(),
              "a missing source is not open");
    }
    {
        // An Ogg save writes 8 bytes into every page, and the next save again.
        constexpr int kPages = 200000;
        write_file(path, std::vector<char>(static_cast<size_t>(kPages) * 64));
        OverlayStream overlay(path.c_str());
        const auto start = std::chrono::steady_clock::now();
        for (int save = 1; save <= 2; ++save) {
            for (int page = 0; page < kPages; ++page) {
                overlay.seek(static_cast<offset_t>(page) * 64 + 18);
                overlay.writeBlock(ByteVector(8, static_cast<char>(save)));
            }
        }
        const auto took = std::chrono::duration_cast<std::chrono::milliseconds>(
            std::chrono::steady_clock::now() - start).count();
        overlay.seek(static_cast<offset_t>(kPages - 1) * 64 + 17);
        check(overlay.readBlock(10) == ByteVector(1, '\0') + ByteVector(8, '\2') + '\0',
              "each page has what the second save wrote");
        std::cout << "400000 small writes took " << took << " ms\n";
        check(took < 5000, "small writes into every page stay fast");
    }
    std::remove(path.c_str());
    return failures == 0 ? 0 : 1;
}
