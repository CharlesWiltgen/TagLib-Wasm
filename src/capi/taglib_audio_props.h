#ifndef TAGLIB_AUDIO_PROPS_H
#define TAGLIB_AUDIO_PROPS_H

#include <mpack/mpack.h>

#ifdef __cplusplus

#include <string>
#include "formats/taglib_lame.h"

namespace TagLib {
  class File;
  class AudioProperties;
}

/**
 * One native interpretation of a file's audio properties, shared by the WASI
 * snapshot encoder and the Emscripten wrapper. Bindings only transport these
 * fields; codec/container/lossless decisions live here once.
 */
struct AudioPropertiesData {
    int lengthInSeconds = 0;
    int lengthInMilliseconds = 0;
    int bitrate = 0;
    int sampleRate = 0;
    int channels = 0;
    int bitsPerSample = 0;
    const char* codec = "";
    const char* container = "";
    bool isLossless = false;
    // Format-specific extended fields (0/"" = not set)
    // MPEG::Header::Version mapped explicitly: 1, 2, 2.5, or 4 (ADTS).
    double mpegVersion = 0.0;
    int mpegLayer = 0;       // MPEG::Properties: 1, 2, or 3
    bool isEncrypted = false;    // MP4, ASF
    int version = 0;         // APE, WavPack, MPC, TTA, Shorten version
    const char* bitrateMode = nullptr;  // "CBR" | "VBR" | "ABR" | nullptr (MP3 only)
    double outputGainDb = 0.0;      // OpusHead output gain in dB (valid iff outputGainValid)
    bool outputGainValid = false;   // true for Ogg::Opus files (even when the gain is 0)
    // Raw MP4 sample-entry four-CC (e.g. "mp4a", "alac", "ec-3", "fLaC").
    // Empty on every other container.
    std::string codecId;
    // Xing/Info/VBRI + LAME extension (MPEG only; valid == false elsewhere).
    taglib_wasm::LameInfo mpegInfo;
};

AudioPropertiesData read_audio_properties(
    TagLib::File* file, const TagLib::AudioProperties* audio);

uint32_t count_extended_audio_fields(const AudioPropertiesData& info);

uint32_t encode_extended_audio(mpack_writer_t* writer,
                               const AudioPropertiesData& info);

#endif

#endif // TAGLIB_AUDIO_PROPS_H
