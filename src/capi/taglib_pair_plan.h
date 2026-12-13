#pragma once

/**
 * @fileoverview The rev-3 numeric pair planner and its targeted applier.
 *
 * plan_pairs() is the ONLY pair planner (plan §B3): it reads each owner's own
 * representations, resolves counterpart agreement (§B4), the ordered
 * secondary rules (§B4a), raw/total precedence (§B5) and the owner policy
 * (§C), and appends concrete PairMutations. It never mutates the file and
 * returns AmbiguousValue only for an unresolved PRIMARY-owner partial intent.
 *
 * apply_pair_mutations() applies those mutations after the ordinary typed
 * delta. A skipped/unrepresentable owner is simply absent from the plan, so
 * duplicate/sync cannot fill it (§B3.6).
 *
 * This header is included by taglib_delta_dispatch.cpp INSIDE namespace
 * taglib_wasm, after the TU's own includes and tag accessors: it must not
 * include TagLib headers itself (that would nest them in the namespace).
 */

namespace pair_plan_detail {

struct FamilySpec {
    PairFamily family;
    const char* numberKey;
    const char* totalKey;
    const char* frameId;
    const char* totalAlias;
};

inline const FamilySpec& spec_for(PairFamily family)
{
    static const FamilySpec kTrack{PairFamily::Track, "TRACKNUMBER",
                                   "TRACKTOTAL", "TRCK", "TOTALTRACKS"};
    static const FamilySpec kDisc{PairFamily::Disc, "DISCNUMBER",
                                  "DISCTOTAL", "TPOS", "TOTALDISCS"};
    return family == PairFamily::Track ? kTrack : kDisc;
}

inline const PairIntent& intent_for(const PairIntentState& state,
                                    PairFamily family)
{
    return family == PairFamily::Track ? state.track : state.disc;
}

inline PairIntent& intent_for(PairIntentState& state, PairFamily family)
{
    return family == PairFamily::Track ? state.track : state.disc;
}

/** The one effective numerator slot: raw and number are never both present. */
inline const PairSlot& numerator_of(const PairIntent& intent)
{
    return intent.raw.kind != PairSlotKind::Absent ? intent.raw
                                                   : intent.number;
}

inline bool touched(const PairIntent& intent)
{
    return intent.raw.kind != PairSlotKind::Absent ||
           intent.number.kind != PairSlotKind::Absent ||
           intent.total.kind != PairSlotKind::Absent;
}

inline bool has_values(const PairSlot& slot)
{
    return slot.kind == PairSlotKind::Values;
}

inline bool is_clear(const PairSlot& slot)
{
    return slot.kind == PairSlotKind::Clear;
}

inline bool has_nul(const TagLib::String& value)
{
    for(unsigned int i = 0; i < value.length(); ++i) {
        if(value[i] == 0)
            return true;
    }
    return false;
}

/** ID3v2/Xiph: any empty element or embedded NUL excludes the component. */
inline bool excludes_text(const TagLib::StringList& values)
{
    for(const TagLib::String& value : values) {
        if(value.isEmpty() || has_nul(value))
            return true;
    }
    return false;
}

/** APE: embedded NUL, or a list whose final element is empty. */
inline bool excludes_ape(const TagLib::StringList& values)
{
    for(const TagLib::String& value : values) {
        if(has_nul(value))
            return true;
    }
    return !values.isEmpty() && values.back().isEmpty();
}

/** ASF/Matroska/WAV INFO: embedded NUL excludes the component. */
inline bool excludes_nul(const TagLib::StringList& values)
{
    for(const TagLib::String& value : values) {
        if(has_nul(value))
            return true;
    }
    return false;
}

inline TagLib::String before_slash(const TagLib::String& value)
{
    const int slash = value.find("/");
    return slash == -1 ? value : value.substr(0, slash);
}

inline TagLib::String after_slash(const TagLib::String& value)
{
    const int slash = value.find("/");
    return slash == -1 ? TagLib::String() : value.substr(slash + 1);
}

enum class AgreementKind { None, One, Ambiguous };

struct Agreement {
    AgreementKind kind = AgreementKind::None;
    TagLib::String value;
};

inline Agreement agree(const std::vector<TagLib::String>& candidates)
{
    Agreement agreement;
    bool any = false;
    for(const TagLib::String& candidate : candidates) {
        if(!any) {
            agreement.value = candidate;
            agreement.kind = AgreementKind::One;
            any = true;
        }
        else if(candidate != agreement.value) {
            agreement.kind = AgreementKind::Ambiguous;
            return agreement;
        }
    }
    return agreement;
}

inline std::vector<TagLib::String>
slash_suffixes(const TagLib::StringList& values)
{
    std::vector<TagLib::String> suffixes;
    for(const TagLib::String& value : values) {
        if(value.find("/") != -1)
            suffixes.push_back(after_slash(value));
    }
    return suffixes;
}

inline std::vector<TagLib::String> pair_numerators(const TagLib::StringList& values)
{
    std::vector<TagLib::String> numerators;
    for(const TagLib::String& value : values)
        numerators.push_back(before_slash(value));
    return numerators;
}

/** Every joined element keeps a non-empty numerator (§B4 representability). */
inline bool joined_representable(const TagLib::StringList& values)
{
    for(const TagLib::String& value : values) {
        if(value.find("/") != -1 && before_slash(value).isEmpty())
            return false;
    }
    return true;
}

inline bool same_values(const TagLib::StringList& a,
                         const TagLib::StringList& b)
{
    if(a.size() != b.size())
        return false;
    for(unsigned int i = 0; i < a.size(); ++i) {
        if(a[i] != b[i])
            return false;
    }
    return true;
}

inline PairMutation mutation(PairOwner owner, TagKind kind,
                             PairMutation::Target target, const char* key,
                             const TagLib::StringList& values, bool remove)
{
    PairMutation out;
    out.owner = owner;
    out.kind = kind;
    out.target = target;
    out.key = TagLib::String(key);
    out.values = values;
    out.remove = remove || values.isEmpty();
    return out;
}

/* ---- ID3v2 folding owner ---- */

struct Id3v2Reps {
    TagLib::StringList numbers;
    /** TRCK/TPOS frame values only (no TXXX), for the WAV/AIFF agreement. */
    TagLib::StringList trckNumbers;
    TagLib::StringList totals;
    int trckFrames = 0;
    bool txxxNumber = false;
    bool txxxTotal = false;
    bool trckPending = false;
    bool txxxPending = false;
};

inline Id3v2Reps read_id3v2_reps(const TagLib::ID3v2::Tag& tag,
                                 const FamilySpec& spec,
                                 const std::vector<std::string>& rawIds)
{
    Id3v2Reps reps;
    reps.trckPending =
        id3v2_delta_detail::frame_id_pending(rawIds, TagLib::ByteVector(spec.frameId));
    reps.txxxPending =
        id3v2_delta_detail::frame_id_pending(rawIds, TagLib::ByteVector("TXXX"));
    for(const TagLib::ID3v2::Frame* frame : tag.frameList()) {
        if(frame->frameID() == spec.frameId) {
            ++reps.trckFrames;
            if(reps.trckPending)
                continue;
            const auto* text =
                dynamic_cast<const TagLib::ID3v2::TextIdentificationFrame*>(frame);
            if(text) {
                for(const TagLib::String& value : text->fieldList()) {
                    reps.numbers.append(value);
                    reps.trckNumbers.append(value);
                }
            }
        }
        else if(frame->frameID() == "TXXX" && !reps.txxxPending) {
            const auto* user = dynamic_cast<
                const TagLib::ID3v2::UserTextIdentificationFrame*>(frame);
            if(!user)
                continue;
            const TagLib::String description = user->description().upper();
            const TagLib::StringList fields = user->fieldList();
            if(description == spec.numberKey) {
                reps.txxxNumber = true;
                for(unsigned int i = 1; i < fields.size(); ++i)
                    reps.numbers.append(fields[i]);
            }
            else if(description == spec.totalKey ||
                    description == spec.totalAlias) {
                reps.txxxTotal = true;
                for(unsigned int i = 1; i < fields.size(); ++i)
                    reps.totals.append(fields[i]);
            }
        }
    }
    return reps;
}

struct Id3Outcome {
    bool numberMutation = false;
    TagLib::StringList numbers;
    bool cleanTotals = false;
    bool totalWrite = false;
    TagLib::StringList totalValues;
};

inline DeltaError ambiguity_error(TagKind kind, const char* key)
{
    DeltaError error;
    error.kind = DeltaError::AmbiguousValue;
    error.tag = kind;
    error.key = TagLib::String(key);
    return error;
}

/*!
 * Resolve one folding-owner family. `primary` selects the §B4 vs §B4a rule
 * set; `waveAiff` selects the independent TXXX-total policy (§B4 WAV/AIFF).
 */
inline DeltaError resolve_id3v2(const FamilySpec& spec,
                                const PairIntent& intent,
                                const Id3v2Reps& reps, bool primary,
                                bool waveAiff, TagKind kind,
                                Id3Outcome& out)
{
    const PairSlot& num = numerator_of(intent);
    const PairSlot& total = intent.total;
    const bool rawNumerator = intent.raw.kind == PairSlotKind::Values;

    // §A2a: apply folding exclusions before assigning any mutation or cleanup
    // flag. A supplied component containing an empty element or embedded NUL
    // is excluded; on a folding owner an excluded supplied numerator or total
    // excludes the whole joined-value mutation, so the pre-existing
    // representation survives (the D10 defect wrote a bare `4`).
    const bool numExcluded = has_values(num) && excludes_text(num.values);
    const bool totalExcluded =
        has_values(total) && excludes_text(total.values);

    if(waveAiff) {
        // WAV/AIFF keep the total in an independent TXXX field (§B4): a
        // number-only operation preserves TRCK's own slash, and only a total
        // supplied by the SAME public operation makes the number bare.
        const bool sameOperationTotal =
            total.kind != PairSlotKind::Absent && total.seq == num.seq;
        if(num.kind == PairSlotKind::Clear) {
            out.numberMutation = true;
            out.cleanTotals = total.kind == PairSlotKind::Clear;
        }
        else if(has_values(num) && !numExcluded) {
            out.numberMutation = true;
            out.numbers = num.values;
            const bool typed = !rawNumerator;
            const bool suppliedTotal =
                typed && sameOperationTotal &&
                (has_values(total) || is_clear(total));
            if(typed && !suppliedTotal) {
                // Only the TRCK/TPOS frames' own slash suffixes participate
                // on WAV/AIFF (§B4): a TXXX total never does.
                const Agreement agreement =
                    agree(slash_suffixes(reps.trckNumbers));
                if(agreement.kind == AgreementKind::Ambiguous)
                    return ambiguity_error(kind, spec.numberKey);
                if(agreement.kind == AgreementKind::One) {
                    TagLib::StringList joined;
                    for(const TagLib::String& value : num.values)
                        joined.append(value + "/" + agreement.value);
                    out.numbers = joined;
                }
            }
            if(total.kind == PairSlotKind::Clear && sameOperationTotal)
                out.cleanTotals = true;
        }
        if(total.kind == PairSlotKind::Clear) {
            out.cleanTotals = true;
        }
        else if(has_values(total) && !totalExcluded) {
            out.totalWrite = true;
            out.totalValues = total.values;
        }
        return DeltaError{};
    }

    // An excluded supplied component on a folding owner excludes the whole
    // joined mutation: the existing number/total representations survive. An
    // explicit numerator clear remains a removal; it never fabricates a value
    // from an excluded total (§A2a).
    if(numExcluded || totalExcluded) {
        if(num.kind == PairSlotKind::Clear) {
            out.numberMutation = true;
            out.cleanTotals = total.kind == PairSlotKind::Clear;
        }
        return DeltaError{};
    }

    if(num.kind == PairSlotKind::Absent) {
        if(total.kind == PairSlotKind::Absent)
            return DeltaError{};
        out.cleanTotals = true;
        if(total.kind == PairSlotKind::Clear) {
            const Agreement agreement = agree(pair_numerators(reps.numbers));
            if(agreement.kind == AgreementKind::Ambiguous && primary)
                return ambiguity_error(kind, spec.numberKey);
            if(agreement.kind == AgreementKind::One &&
               !agreement.value.isEmpty()) {
                out.numberMutation = true;
                out.numbers = TagLib::StringList(agreement.value);
            }
            return DeltaError{};
        }
        if(total.values.size() > 1)
            return DeltaError{}; // secondary only: never select a member
        const Agreement agreement = agree(pair_numerators(reps.numbers));
        if(agreement.kind == AgreementKind::Ambiguous && primary)
            return ambiguity_error(kind, spec.numberKey);
        if(agreement.kind == AgreementKind::None && reps.trckPending) {
            // The raw TRCK is the final numerator; keep the total addressable.
            out.totalWrite = true;
            out.totalValues = total.values;
            return DeltaError{};
        }
        if(agreement.kind == AgreementKind::One && !agreement.value.isEmpty()) {
            out.numberMutation = true;
            out.numbers =
                TagLib::StringList(agreement.value + "/" + total.values.front());
        }
        else if(primary) {
            out.numberMutation = true;
            out.numbers = TagLib::StringList("0/" + total.values.front());
        }
        return DeltaError{};
    }

    if(num.kind == PairSlotKind::Clear) {
        out.numberMutation = true;
        out.cleanTotals = true;
        if(primary && has_values(total))
            out.numbers = TagLib::StringList("0/" + total.values.front());
        return DeltaError{};
    }

    if(num.values.size() > 1) {
        out.numberMutation = true;
        out.numbers = num.values;
        out.cleanTotals = true;
        if(total.kind == PairSlotKind::Clear && total.seq > num.seq) {
            TagLib::StringList stripped;
            for(const TagLib::String& value : num.values) {
                if(value.find("/") != -1) {
                    const TagLib::String bare = before_slash(value);
                    if(bare.isEmpty()) {
                        out.numberMutation = false;
                        out.numbers = TagLib::StringList();
                        return DeltaError{};
                    }
                    stripped.append(bare);
                }
                else {
                    stripped.append(value);
                }
            }
            out.numbers = stripped;
        }
        return DeltaError{};
    }

    const TagLib::String value = num.values.front();
    if(value.find("/") != -1) {
        out.numberMutation = true;
        out.cleanTotals = true;
        if(has_values(total) && total.seq > num.seq) {
            if(!before_slash(value).isEmpty() && total.values.size() == 1) {
                out.numbers = TagLib::StringList(before_slash(value) + "/" +
                                                 total.values.front());
            }
            else if(!primary && !before_slash(value).isEmpty()) {
                // §B4a rule 3: a strictly later unrepresentable total list
                // leaves the supplied numerator bare (never the stale joined
                // value the pre-fix code kept).
                out.numbers = TagLib::StringList(before_slash(value));
            }
            else {
                out.numberMutation = false;
            }
        }
        else if(total.kind == PairSlotKind::Clear && total.seq > num.seq) {
            if(before_slash(value).isEmpty())
                out.numberMutation = false;
            else
                out.numbers = TagLib::StringList(before_slash(value));
        }
        else {
            out.numbers = TagLib::StringList(value);
        }
        return DeltaError{};
    }

    out.numberMutation = true;
    out.cleanTotals = true;
    if(has_values(total)) {
        if(total.values.size() != 1) {
            out.numbers = TagLib::StringList(value); // secondary: bare
        }
        else {
            out.numbers = TagLib::StringList(value + "/" + total.values.front());
        }
        return DeltaError{};
    }
    if(total.kind == PairSlotKind::Clear || rawNumerator) {
        out.numbers = TagLib::StringList(value);
        return DeltaError{};
    }
    std::vector<TagLib::String> candidates = slash_suffixes(reps.numbers);
    if(primary) {
        for(const TagLib::String& totalValue : reps.totals)
            candidates.push_back(totalValue);
    }
    const Agreement agreement = agree(candidates);
    if(agreement.kind == AgreementKind::Ambiguous) {
        if(primary)
            return ambiguity_error(kind, spec.numberKey);
        // A skipped secondary preserves every existing representation.
        out.numberMutation = false;
        out.cleanTotals = false;
        return DeltaError{};
    }
    out.numbers = TagLib::StringList(
        agreement.kind == AgreementKind::One ? value + "/" + agreement.value
                                            : value);
    return DeltaError{};
}

inline void emit_id3v2(const FamilySpec& spec, const Id3v2Reps& reps,
                       const Id3Outcome& out, PairOwner owner, TagKind kind,
                       bool waveAiff, std::vector<PairMutation>& mutations)
{
    if(out.numberMutation) {
        const bool sameExisting =
            !reps.txxxNumber && reps.trckFrames == 1 &&
            same_values(out.numbers, reps.numbers);
        const bool noop = sameExisting && (!out.cleanTotals || !reps.txxxTotal);
        if(!reps.trckPending && !noop) {
            mutations.push_back(mutation(owner, kind,
                PairMutation::Target::Id3v2FrameId, spec.frameId, out.numbers,
                out.numbers.isEmpty()));
        }
        if(!reps.txxxPending && waveAiff) {
            // WAV/AIFF: a number write/clear removes the matching number
            // descriptions; the independent TXXX totals are never touched
            // here (§B4 WAV/AIFF, review Important B4/C).
            mutations.push_back(mutation(owner, kind,
                PairMutation::Target::Txxx, spec.numberKey,
                TagLib::StringList(), true));
        }
        else if(!reps.txxxPending) {
            if(!reps.trckPending) {
                mutations.push_back(mutation(owner, kind,
                    PairMutation::Target::Txxx, spec.numberKey,
                    TagLib::StringList(), true));
            }
            else if(reps.txxxNumber && !noop) {
                mutations.push_back(mutation(owner, kind,
                    PairMutation::Target::Txxx, spec.numberKey, out.numbers,
                    out.numbers.isEmpty()));
            }
        }
    }
    if(out.cleanTotals && !reps.txxxPending) {
        mutations.push_back(mutation(owner, kind, PairMutation::Target::Txxx,
            spec.totalKey, TagLib::StringList(), true));
        mutations.push_back(mutation(owner, kind, PairMutation::Target::Txxx,
            spec.totalAlias, TagLib::StringList(), true));
    }
    if(out.totalWrite && !reps.txxxPending) {
        mutations.push_back(mutation(owner, kind, PairMutation::Target::Txxx,
            spec.totalKey, out.totalValues, false));
        mutations.push_back(mutation(owner, kind, PairMutation::Target::Txxx,
            spec.totalAlias, TagLib::StringList(), true));
    }
}

/* ---- separate-field owners (Xiph, APE, ID3v1, INFO) ---- */

inline bool id3v1_representable(const TagLib::StringList& values)
{
    if(values.size() != 1)
        return false;
    const TagLib::String value = values.front();
    if(value.isEmpty())
        return false;
    for(unsigned int i = 0; i < value.length(); ++i) {
        if(value[i] < '0' || value[i] > '9')
            return false;
    }
    return value.toInt() <= 255;
}

inline void plan_separate(const FamilySpec& spec, const PairIntent& intent,
                          PairOwner owner, TagKind kind, bool xiph,
                          bool trackFamily,
                          std::vector<PairMutation>& mutations)
{
    const PairSlot& num = numerator_of(intent);
    if(num.kind == PairSlotKind::Clear) {
        if(owner == PairOwner::Info) {
            mutations.push_back(mutation(owner, kind,
                PairMutation::Target::Property, spec.numberKey,
                TagLib::StringList(), true));
        }
        else if(owner == PairOwner::Id3v1) {
            mutations.push_back(mutation(owner, kind,
                PairMutation::Target::Property, spec.numberKey,
                TagLib::StringList(), true));
        }
        else {
            mutations.push_back(mutation(owner, kind,
                PairMutation::Target::Property, spec.numberKey,
                TagLib::StringList(), true));
            if(xiph && trackFamily) {
                mutations.push_back(mutation(owner, kind,
                    PairMutation::Target::Property, "TRACKNUM",
                    TagLib::StringList(), true));
            }
        }
    }
    else if(has_values(num)) {
        bool excluded = xiph ? excludes_text(num.values)
                             : owner == PairOwner::Ape ? excludes_ape(num.values)
                                                       : excludes_nul(num.values);
        if(owner == PairOwner::Id3v1)
            excluded = excluded || !id3v1_representable(num.values);
        if(owner == PairOwner::Info) {
            excluded = excluded || num.values.size() != 1 ||
                       num.values.front().isEmpty();
        }
        if(!excluded) {
            if(owner == PairOwner::Info || owner == PairOwner::Id3v1) {
                TagLib::StringList values;
                values.append(num.values.front());
                mutations.push_back(mutation(owner, kind,
                    PairMutation::Target::Property, spec.numberKey, values,
                    false));
            }
            else {
                if(xiph && trackFamily) {
                    mutations.push_back(mutation(owner, kind,
                        PairMutation::Target::Property, "TRACKNUM",
                        TagLib::StringList(), true));
                }
                mutations.push_back(mutation(owner, kind,
                    PairMutation::Target::Property, spec.numberKey, num.values,
                    false));
            }
        }
    }

    if(owner == PairOwner::Id3v1 || owner == PairOwner::Info)
        return;
    if(intent.total.kind == PairSlotKind::Absent)
        return;
    if(is_clear(intent.total)) {
        mutations.push_back(mutation(owner, kind,
            PairMutation::Target::Property, spec.totalKey,
            TagLib::StringList(), true));
        mutations.push_back(mutation(owner, kind,
            PairMutation::Target::Property, spec.totalAlias,
            TagLib::StringList(), true));
        return;
    }
    const bool excluded = xiph ? excludes_text(intent.total.values)
                               : excludes_ape(intent.total.values);
    if(excluded)
        return;
    mutations.push_back(mutation(owner, kind, PairMutation::Target::Property,
        spec.totalKey, intent.total.values, false));
    mutations.push_back(mutation(owner, kind, PairMutation::Target::Property,
        spec.totalAlias, TagLib::StringList(), true));
}

/* ---- ASF and Matroska (single-tag, targeted) ---- */

inline void plan_asf(const FamilySpec& spec, const PairIntent& intent,
                     std::vector<PairMutation>& mutations)
{
    const PairSlot& num = numerator_of(intent);
    if(num.kind == PairSlotKind::Clear) {
        mutations.push_back(mutation(PairOwner::Asf, TagKind::Other,
            PairMutation::Target::Property, spec.numberKey,
            TagLib::StringList(), true));
    }
    else if(has_values(num) && !excludes_nul(num.values)) {
        mutations.push_back(mutation(PairOwner::Asf, TagKind::Other,
            PairMutation::Target::Property, spec.numberKey, num.values,
            false));
    }
    if(is_clear(intent.total)) {
        mutations.push_back(mutation(PairOwner::Asf, TagKind::Other,
            PairMutation::Target::Property, spec.totalKey,
            TagLib::StringList(), true));
    }
    else if(has_values(intent.total) && !excludes_nul(intent.total.values)) {
        mutations.push_back(mutation(PairOwner::Asf, TagKind::Other,
            PairMutation::Target::Property, spec.totalKey,
            intent.total.values, false));
    }
}

inline void plan_matroska(const FamilySpec& spec, const PairIntent& intent,
                          std::vector<PairMutation>& mutations)
{
    plan_asf(spec, intent, mutations); // same component-key shape
    for(PairMutation& entry : mutations)
        entry.owner = PairOwner::Matroska;
}

/* ---- owner enumeration ---- */

struct OwnerRef {
    PairOwner owner = PairOwner::None;
    TagKind kind = TagKind::Other;
    bool primary = false;
    bool waveAiff = false;
};

inline PairOwner owner_for(TagKind kind)
{
    switch(kind) {
    case TagKind::Id3v2: return PairOwner::Id3v2;
    case TagKind::Ape: return PairOwner::Ape;
    case TagKind::Id3v1: return PairOwner::Id3v1;
    case TagKind::Xiph: return PairOwner::Xiph;
    case TagKind::Info: return PairOwner::Info;
    default: return PairOwner::None;
    }
}

inline bool owner_available(TagLib::File* file, const OwnerRef& ref)
{
    if(ref.primary)
        return true;
    switch(ref.owner) {
    case PairOwner::Id3v2: return secondary_tag_available(file, TagKind::Id3v2);
    case PairOwner::Ape: return secondary_tag_available(file, TagKind::Ape);
    case PairOwner::Id3v1: return secondary_tag_available(file, TagKind::Id3v1);
    case PairOwner::Info: {
        auto* wav = dynamic_cast<TagLib::RIFF::WAV::File*>(file);
        return wav != nullptr && wav->hasInfoTag();
    }
    default: return true;
    }
}

inline bool single_owner(TagLib::File* file, OwnerRef& ref)
{
    TagLib::Tag* tag = file ? file->tag() : nullptr;
    if(!tag)
        return false;
    if(dynamic_cast<TagLib::ID3v2::Tag*>(tag)) {
        ref = OwnerRef{PairOwner::Id3v2, TagKind::Other, true,
                       dynamic_cast<TagLib::RIFF::AIFF::File*>(file) != nullptr};
    }
    else if(dynamic_cast<TagLib::Ogg::XiphComment*>(tag)) {
        ref = OwnerRef{PairOwner::Xiph, TagKind::Other, true, false};
    }
    else if(dynamic_cast<TagLib::APE::Tag*>(tag)) {
        ref = OwnerRef{PairOwner::Ape, TagKind::Other, true, false};
    }
    else if(dynamic_cast<TagLib::ASF::Tag*>(tag)) {
        ref = OwnerRef{PairOwner::Asf, TagKind::Other, true, false};
    }
    else if(dynamic_cast<TagLib::Matroska::Tag*>(tag)) {
        ref = OwnerRef{PairOwner::Matroska, TagKind::Other, true, false};
    }
    else {
        return false;
    }
    return true;
}

inline std::vector<OwnerRef> pair_owners(TagLib::File* file, bool& waveAiff)
{
    std::vector<OwnerRef> refs;
    const std::vector<TagKind> kinds = owning_tags(file);
    waveAiff = dynamic_cast<TagLib::RIFF::WAV::File*>(file) != nullptr ||
               dynamic_cast<TagLib::RIFF::AIFF::File*>(file) != nullptr;
    if(!kinds.empty()) {
        for(size_t i = 0; i < kinds.size(); ++i) {
            const PairOwner owner = owner_for(kinds[i]);
            if(owner == PairOwner::None)
                continue;
            refs.push_back(OwnerRef{owner, kinds[i], i == 0, waveAiff});
        }
        return refs;
    }
    OwnerRef ref;
    if(single_owner(file, ref))
        refs.push_back(ref);
    return refs;
}

} // namespace pair_plan_detail

/*!
 * Resolve the staged pair intent into concrete owner mutations. See the
 * header comment for the contract; this function never mutates the file.
 */
DeltaError plan_pairs(TagLib::File* file, Delta& delta)
{
    using namespace pair_plan_detail;
    if(!file)
        return DeltaError{};
    bool waveAiff = false;
    const std::vector<OwnerRef> refs = pair_owners(file, waveAiff);
    if(refs.empty())
        return DeltaError{};

    for(PairFamily family : {PairFamily::Track, PairFamily::Disc}) {
        const FamilySpec& spec = spec_for(family);
        const PairIntent& intent = intent_for(delta.pair_intent, family);
        if(!touched(intent))
            continue;
        for(const OwnerRef& ref : refs) {
            if(family == PairFamily::Disc && !ref.primary)
                continue;
            if(!owner_available(file, ref))
                continue;
            switch(ref.owner) {
            case PairOwner::Id3v2: {
                const auto* tag = id3v2_tag(file, false);
                const Id3v2Reps reps =
                    tag ? read_id3v2_reps(*tag, spec, delta.raw_frame_ids)
                        : Id3v2Reps{};
                Id3Outcome outcome;
                const DeltaError error = resolve_id3v2(
                    spec, intent, reps, ref.primary, ref.waveAiff, ref.kind,
                    outcome);
                if(error.kind != DeltaError::None)
                    return error;
                emit_id3v2(spec, reps, outcome, PairOwner::Id3v2, ref.kind,
                           ref.waveAiff, delta.pair_mutations);
                break;
            }
            case PairOwner::Xiph:
                plan_separate(spec, intent, PairOwner::Xiph, ref.kind, true,
                              family == PairFamily::Track, delta.pair_mutations);
                break;
            case PairOwner::Ape:
                plan_separate(spec, intent, PairOwner::Ape, ref.kind, false,
                              family == PairFamily::Track, delta.pair_mutations);
                break;
            case PairOwner::Id3v1:
                plan_separate(spec, intent, PairOwner::Id3v1, ref.kind, false,
                              family == PairFamily::Track, delta.pair_mutations);
                break;
            case PairOwner::Info:
                plan_separate(spec, intent, PairOwner::Info, ref.kind, false,
                              family == PairFamily::Track, delta.pair_mutations);
                break;
            case PairOwner::Asf:
                plan_asf(spec, intent, delta.pair_mutations);
                break;
            case PairOwner::Matroska:
                plan_matroska(spec, intent, delta.pair_mutations);
                break;
            case PairOwner::None:
                break;
            }
        }
    }
    delta.pair_planned = true;
    return DeltaError{};
}

/* ---- targeted application ---- */

namespace pair_apply_detail {

inline DeltaError apply_id3v2_pair(TagLib::ID3v2::Tag& tag,
                                   const PairMutation& entry)
{
    const TagLib::ByteVector frameId(
        entry.key.toCString(true), entry.key.size());
    std::vector<TagLib::ID3v2::Frame*> matches;
    for(TagLib::ID3v2::Frame* frame : tag.frameList()) {
        if(entry.target == PairMutation::Target::Id3v2FrameId &&
           frame->frameID() == frameId) {
            matches.push_back(frame);
        }
        else if(entry.target == PairMutation::Target::Txxx) {
            auto* user =
                dynamic_cast<TagLib::ID3v2::UserTextIdentificationFrame*>(frame);
            if(user && user->description().upper() == entry.key.upper())
                matches.push_back(frame);
        }
    }
    if(entry.target == PairMutation::Target::Property) {
        KeyDelta delta;
        delta.kind = TagKind::Id3v2;
        delta.key = entry.key;
        delta.values = entry.values;
        delta.remove = entry.remove;
        return apply_id3v2_delta(tag, delta);
    }
    for(TagLib::ID3v2::Frame* frame : matches)
        tag.removeFrame(frame, true);
    if(entry.remove || entry.values.isEmpty())
        return DeltaError{};
    if(entry.target == PairMutation::Target::Id3v2FrameId) {
        auto* frame = new TagLib::ID3v2::TextIdentificationFrame(
            TagLib::ByteVector(entry.key.toCString(true),
                               entry.key.size()),
            TagLib::String::UTF8);
        frame->setText(entry.values);
        tag.addFrame(frame);
    }
    else {
        tag.addFrame(new TagLib::ID3v2::UserTextIdentificationFrame(
            entry.key, entry.values, TagLib::String::UTF8));
    }
    return DeltaError{};
}

inline DeltaError apply_property_pair(TagLib::File* file,
                                      const PairMutation& entry, bool create)
{
    KeyDelta delta;
    delta.kind = entry.kind;
    delta.key = entry.key;
    delta.values = entry.values;
    delta.remove = entry.remove;
    switch(entry.owner) {
    case PairOwner::Ape: {
        auto* tag = ape_tag(file, create);
        if(!tag)
            tag = dynamic_cast<TagLib::APE::Tag*>(file->tag());
        if(!tag)
            return make_error(DeltaError::NoWritableOwner, TagKind::Ape,
                              entry.key);
        return apply_ape_delta(*tag, delta);
    }
    case PairOwner::Xiph: {
        auto* tag = xiph_tag(file, create);
        if(!tag)
            tag = dynamic_cast<TagLib::Ogg::XiphComment*>(file->tag());
        if(!tag)
            return make_error(DeltaError::NoWritableOwner, TagKind::Xiph,
                              entry.key);
        return apply_xiph_delta(*tag, delta);
    }
    case PairOwner::Info: {
        auto* tag = info_tag(file);
        if(!tag)
            return make_error(DeltaError::NoWritableOwner, TagKind::Info,
                              entry.key);
        return apply_info_delta(*tag, delta);
    }
    case PairOwner::Id3v1: {
        auto* tag = id3v1_tag(file, create);
        if(!tag)
            return make_error(DeltaError::NoWritableOwner, TagKind::Id3v1,
                              entry.key);
        return apply_id3v1_delta(*tag, delta);
    }
    default:
        break;
    }
    return DeltaError{};
}

inline bool asf_eligible(const TagLib::ASF::Attribute& attribute)
{
    using Type = TagLib::ASF::Attribute::AttributeTypes;
    return attribute.stream() == 0 && attribute.language() == 0 &&
           (attribute.type() == Type::UnicodeType ||
            attribute.type() == Type::DWordType);
}

inline TagLib::String asf_value(const TagLib::ASF::Attribute& attribute)
{
    using Type = TagLib::ASF::Attribute::AttributeTypes;
    return attribute.type() == Type::DWordType
               ? TagLib::String::number(attribute.toUInt())
               : attribute.toString();
}

inline void asf_replace(TagLib::ASF::Tag& tag,
                        const std::vector<TagLib::String>& names,
                        const TagLib::StringList& values, const char* canonical,
                        bool dwordEligible)
{
    using Type = TagLib::ASF::Attribute::AttributeTypes;
    std::vector<TagLib::String> matching;
    for(const auto& [name, attributes] : tag.attributeListMap()) {
        (void)attributes;
        for(const TagLib::String& candidate : names) {
            if(name.upper() == candidate.upper()) {
                matching.push_back(name);
                break;
            }
        }
    }
    // `setAttribute` REPLACES a name's whole list (asftag.cpp:206-209), so the
    // preserved out-of-scope attributes of the canonical name must be carried
    // into the new list, not dropped by a second setAttribute. A case-variant
    // or alias name keeps its own preserved records under its own spelling
    // (review Critical C).
    TagLib::ASF::AttributeList canonicalKept;
    const TagLib::String canonicalName(canonical);
    for(const TagLib::String& name : matching) {
        const TagLib::ASF::AttributeList attributes = tag.attribute(name);
        TagLib::ASF::AttributeList kept;
        for(const TagLib::ASF::Attribute& attribute : attributes) {
            const bool eligible =
                attribute.stream() == 0 && attribute.language() == 0 &&
                (attribute.type() == Type::UnicodeType ||
                 (dwordEligible && attribute.type() == Type::DWordType));
            if(!eligible)
                kept.append(attribute);
        }
        if(name == canonicalName)
            canonicalKept = kept;
        if(kept.isEmpty())
            tag.removeItem(name);
        else
            tag.setAttribute(name, kept);
    }
    if(values.isEmpty())
        return;
    TagLib::ASF::AttributeList added = canonicalKept;
    for(const TagLib::String& value : values)
        added.append(TagLib::ASF::Attribute(value));
    tag.setAttribute(canonicalName, added);
}

inline void apply_asf_pair(TagLib::ASF::Tag& tag, const PairMutation& entry)
{
    const TagLib::String key = entry.key.upper();
    const bool isNumber = key == "TRACKNUMBER" || key == "DISCNUMBER";
    const char* canonical =
        key == "TRACKNUMBER"   ? "WM/TrackNumber"
        : key == "DISCNUMBER"  ? "WM/PartOfSet"
        : key == "TRACKTOTAL"  ? "TRACKTOTAL"
        : key == "DISCTOTAL"   ? "DISCTOTAL"
        : key == "TOTALTRACKS" ? "TRACKTOTAL"
                                : "DISCTOTAL";
    std::vector<TagLib::String> names;
    names.push_back(canonical);
    if(key == "TRACKTOTAL" || key == "TOTALTRACKS") {
        names.push_back("TOTALTRACKS");
        names.push_back("TRACKTOTAL");
    }
    else if(key == "DISCTOTAL" || key == "TOTALDISCS") {
        names.push_back("TOTALDISCS");
        names.push_back("DISCTOTAL");
    }
    const bool dwordEligible = isNumber;
    if(entry.remove || entry.values.isEmpty()) {
        asf_replace(tag, names, TagLib::StringList(), canonical,
                    dwordEligible);
        if(key == "TRACKNUMBER") {
            // The legacy scalar fallback is superseded by the pair number.
            std::vector<TagLib::String> legacy;
            legacy.push_back("WM/Track");
            asf_replace(tag, legacy, TagLib::StringList(), "WM/Track", true);
        }
        return;
    }
    asf_replace(tag, names, entry.values, canonical, dwordEligible);
    if(key == "TRACKNUMBER") {
        std::vector<TagLib::String> legacy;
        legacy.push_back("WM/Track");
        asf_replace(tag, legacy, TagLib::StringList(), "WM/Track", true);
    }
}

inline bool matroska_translated(const TagLib::String& name,
                                TagLib::Matroska::SimpleTag::TargetTypeValue target,
                                const char* wantedName,
                                TagLib::Matroska::SimpleTag::TargetTypeValue wantedTarget,
                                bool acceptNone)
{
    return name == wantedName &&
           (target == wantedTarget || (acceptNone && target ==
                TagLib::Matroska::SimpleTag::TargetTypeValue::None));
}

inline void apply_matroska_pair(TagLib::Matroska::Tag& tag,
                                const PairMutation& entry)
{
    using SimpleTag = TagLib::Matroska::SimpleTag;
    using Target = SimpleTag::TargetTypeValue;
    const TagLib::String key = entry.key.upper();
    const bool trackFamily = key == "TRACKNUMBER" || key == "TRACKTOTAL" ||
                             key == "TOTALTRACKS";
    const bool number = key == "TRACKNUMBER" || key == "DISCNUMBER";
    const char* translatedName = number ? "PART_NUMBER" : "TOTAL_PARTS";
    const Target translatedTarget =
        trackFamily ? Target::Track : Target::Album;
    const bool acceptNone = trackFamily; // Album is strict
    // Only the EDITED component's literal names participate. A number edit
    // must never match (and thereby delete) an independent literal total
    // record, nor inherit its language/default flags (review Important C).
    std::vector<TagLib::String> literalNames;
    literalNames.push_back(TagLib::String(key));
    if(!number) {
        if(trackFamily) {
            literalNames.push_back(TagLib::String("TRACKTOTAL"));
            literalNames.push_back(TagLib::String("TOTALTRACKS"));
        }
        else {
            literalNames.push_back(TagLib::String("DISCTOTAL"));
            literalNames.push_back(TagLib::String("TOTALDISCS"));
        }
    }

    struct Match {
        unsigned int index;
        TagLib::String language;
        bool defaultLanguage;
    };
    std::vector<Match> matches;
    const auto& tags = tag.simpleTagsList();
    for(unsigned int i = 0; i < tags.size(); ++i) {
        const SimpleTag& candidate = tags[i];
        if(candidate.type() != SimpleTag::StringType)
            continue;
        if(candidate.trackUid() != 0 || candidate.editionUid() != 0 ||
           candidate.chapterUid() != 0 || candidate.attachmentUid() != 0)
            continue;
        bool matched = matroska_translated(
            candidate.name(), candidate.targetTypeValue(), translatedName,
            translatedTarget, acceptNone);
        if(!matched) {
            const bool literalTarget =
                candidate.targetTypeValue() == Target::Track ||
                candidate.targetTypeValue() == Target::None;
            if(literalTarget) {
                for(const TagLib::String& literal : literalNames) {
                    if(candidate.name() == literal) {
                        matched = true;
                        break;
                    }
                }
            }
        }
        if(matched) {
            matches.push_back(Match{i, candidate.language(),
                                    candidate.defaultLanguageFlag()});
        }
    }
    for(auto it = matches.rbegin(); it != matches.rend(); ++it)
        tag.removeSimpleTag(it->index);
    if(entry.remove || entry.values.isEmpty())
        return;
    for(unsigned int i = 0; i < entry.values.size(); ++i) {
        const TagLib::String language =
            i < matches.size() ? matches[i].language : TagLib::String();
        const bool defaultLanguage =
            i < matches.size() ? matches[i].defaultLanguage : true;
        tag.addSimpleTag(SimpleTag(translatedName, entry.values[i],
                                   translatedTarget, language,
                                   defaultLanguage));
    }
}

} // namespace pair_apply_detail

/**
 * Preflight every concrete pair mutation before ANY owner is mutated (§B3
 * step 3). Mirrors each applier's failure modes without touching the file.
 * APE's BinaryCollision is the real one: a planned write over a binary
 * canonical item must reject the whole save, never report a skipped write as
 * success (review Critical B3.3/C/D8).
 */
DeltaError preflight_pair_mutations(TagLib::File* file,
                                    const Delta& delta)
{
    using namespace pair_apply_detail;
    for(const PairMutation& entry : delta.pair_mutations) {
        KeyDelta key;
        key.kind = entry.kind;
        key.key = entry.key;
        key.values = entry.values;
        key.remove = entry.remove;
        switch(entry.owner) {
        case PairOwner::Ape: {
            const DeltaError keyError = preflight_ape_key(key);
            if(keyError.kind != DeltaError::None)
                return keyError;
            TagLib::APE::Tag* tag = ape_tag(file, false);
            if(tag) {
                const DeltaError error = preflight_ape(*tag, key);
                if(error.kind != DeltaError::None)
                    return error;
            }
            break;
        }
        case PairOwner::Id3v2:
            if(entry.target == PairMutation::Target::Property) {
                TagLib::ID3v2::Tag* tag = id3v2_tag(file, false);
                if(tag) {
                    const DeltaError error =
                        preflight_id3v2(*tag, key, delta.raw_frame_ids);
                    if(error.kind != DeltaError::None)
                        return error;
                }
            }
            break;
        case PairOwner::Xiph: {
            const TagLib::String upper = entry.key.upper();
            if(upper.isEmpty() ||
               !TagLib::Ogg::XiphComment::checkKey(upper))
                return make_error(DeltaError::NoWritableOwner, TagKind::Xiph,
                                  entry.key);
            break;
        }
        case PairOwner::Info:
            if(!info_delta_detail::info_id_for_key(entry.key.upper()))
                return make_error(DeltaError::NoWritableOwner, TagKind::Info,
                                  entry.key);
            break;
        case PairOwner::Id3v1:
            if(!id3v1_applyable(entry.key))
                return make_error(DeltaError::NoWritableOwner, TagKind::Id3v1,
                                  entry.key);
            break;
        default:
            break;
        }
    }
    return DeltaError{};
}

/**
 * Apply the planned pair mutations. They are planned against the same
 * in-memory tags the ordinary delta touches; the primary owner is created
 * when missing, a secondary absent owner was never planned. A failure aborts
 * the caller with the owner's error (it was preflighted, so a failure here is
 * a dispatcher bug that must still surface rather than be swallowed).
 */
ApplyResult apply_pair_mutations(TagLib::File* file, const Delta& delta)
{
    using namespace pair_apply_detail;
    ApplyResult result;
    if(!delta.pair_planned)
        return result;
    const std::vector<TagKind> owners = owning_tags(file);
    for(const PairMutation& entry : delta.pair_mutations) {
        const bool primary =
            !owners.empty() && entry.kind == owners.front();
        DeltaError error;
        if(entry.owner == PairOwner::Id3v2) {
            auto* tag = id3v2_tag(file, primary);
            if(!tag)
                tag = dynamic_cast<TagLib::ID3v2::Tag*>(file->tag());
            error = tag ? apply_id3v2_pair(*tag, entry)
                        : make_error(DeltaError::NoWritableOwner,
                                     TagKind::Id3v2, entry.key);
        }
        else if(entry.owner == PairOwner::Asf) {
            auto* asf = dynamic_cast<TagLib::ASF::File*>(file);
            if(asf && asf->tag())
                apply_asf_pair(*asf->tag(), entry);
            else
                error = make_error(DeltaError::NoWritableOwner, TagKind::Other,
                                   entry.key);
        }
        else if(entry.owner == PairOwner::Matroska) {
            auto* matroska = dynamic_cast<TagLib::Matroska::File*>(file);
            auto* tag = matroska
                            ? dynamic_cast<TagLib::Matroska::Tag*>(
                                  matroska->tag())
                            : nullptr;
            if(tag)
                apply_matroska_pair(*tag, entry);
            else
                error = make_error(DeltaError::NoWritableOwner, TagKind::Other,
                                   entry.key);
        }
        else {
            error = apply_property_pair(file, entry, primary);
        }
        if(error.kind != DeltaError::None) {
            result.error = error;
            return result;
        }
        result.applied.any = true;
        if(entry.owner == PairOwner::Ape)
            result.applied.apeDirty = true;
        if(entry.owner == PairOwner::Id3v1)
            result.applied.id3v1Dirty = true;
    }
    return result;
}

/* ---- replace-style isolation of pair records (§E, review Critical C) ---- */

/** ASF physical attribute names a pair component owns. */
inline bool asf_pair_name(const TagLib::String& name)
{
    const TagLib::String upper = name.upper();
    return upper == "WM/TRACKNUMBER" || upper == "WM/TRACK" ||
           upper == "WM/PARTOFSET" || upper == "TRACKTOTAL" ||
           upper == "TOTALTRACKS" || upper == "DISCTOTAL" ||
           upper == "TOTALDISCS";
}

struct AsfPairRecord {
    TagLib::String name;
    TagLib::ASF::AttributeList attributes;
};

/** Capture every ASF attribute exactly (name, list, selectors). */
inline std::vector<AsfPairRecord>
capture_asf_records(const TagLib::ASF::Tag& tag)
{
    std::vector<AsfPairRecord> records;
    for(const auto& [name, attributes] : tag.attributeListMap())
        records.push_back(AsfPairRecord{name, attributes});
    return records;
}

/** Whether the entry's logical key owns this physical ASF attribute. */
inline bool asf_record_targeted(const AsfPairRecord& record,
                                const std::vector<TagLib::String>& targeted)
{
    for(const TagLib::String& key : targeted) {
        if(record.name.upper() == key)
            return true;
    }
    TagLib::ASF::Tag scratch;
    scratch.setAttribute(record.name, record.attributes);
    for(const auto& [key, values] : scratch.properties()) {
        (void)values;
        for(const TagLib::String& wanted : targeted) {
            if(!key.isEmpty() && key.upper() == wanted)
                return true;
        }
    }
    return false;
}

/**
 * Restore captured ASF records after a replace-style setProperties().
 *
 * Pair-owned records are always restored verbatim (values, types, selectors,
 * duplicates). Every OTHER captured record is restored verbatim too unless
 * the delta explicitly targeted its logical property — the replace would
 * otherwise recreate an untouched qualified attribute with default selectors
 * (§E; review Critical C/E).
 */
inline void restore_asf_records(
    TagLib::ASF::Tag& tag, const std::vector<AsfPairRecord>& records,
    const std::vector<TagLib::String>& targeted)
{
    std::vector<TagLib::String> pairNames;
    for(const auto& [name, attributes] : tag.attributeListMap()) {
        (void)attributes;
        if(asf_pair_name(name))
            pairNames.push_back(name);
    }
    for(const TagLib::String& name : pairNames)
        tag.removeItem(name);
    for(const AsfPairRecord& record : records) {
        if(asf_pair_name(record.name))
            tag.setAttribute(record.name, record.attributes);
    }
    for(const AsfPairRecord& record : records) {
        if(asf_pair_name(record.name) || asf_record_targeted(record, targeted))
            continue;
        tag.removeItem(record.name);
        tag.setAttribute(record.name, record.attributes);
    }
}

/** Whether a Matroska simple tag is a pair-owned representation. */
inline bool matroska_pair_owned(const TagLib::Matroska::SimpleTag& candidate)
{
    using SimpleTag = TagLib::Matroska::SimpleTag;
    using Target = SimpleTag::TargetTypeValue;
    if(candidate.type() != SimpleTag::StringType)
        return false;
    if(candidate.trackUid() != 0 || candidate.editionUid() != 0 ||
       candidate.chapterUid() != 0 || candidate.attachmentUid() != 0)
        return false;
    const Target target = candidate.targetTypeValue();
    const TagLib::String name = candidate.name();
    if(name == "PART_NUMBER" || name == "TOTAL_PARTS") {
        return target == Target::Track || target == Target::None ||
               target == Target::Album;
    }
    if(target != Target::Track && target != Target::None)
        return false;
    return name == "TRACKNUMBER" || name == "TRACKTOTAL" ||
           name == "TOTALTRACKS" || name == "DISCNUMBER" ||
           name == "DISCTOTAL" || name == "TOTALDISCS";
}

/** Capture every zero-UID StringType Matroska simple tag in physical order. */
inline std::vector<TagLib::Matroska::SimpleTag>
capture_matroska_records(const TagLib::Matroska::Tag& tag)
{
    using SimpleTag = TagLib::Matroska::SimpleTag;
    std::vector<TagLib::Matroska::SimpleTag> records;
    for(const SimpleTag& candidate : tag.simpleTagsList()) {
        if(candidate.type() != SimpleTag::StringType)
            continue;
        if(candidate.trackUid() != 0 || candidate.editionUid() != 0 ||
           candidate.chapterUid() != 0 || candidate.attachmentUid() != 0)
            continue;
        records.push_back(candidate);
    }
    return records;
}

/** The property key TagLib's own translation projects for one record. */
inline TagLib::String
matroska_projected_property(const TagLib::Matroska::SimpleTag& record)
{
    TagLib::Matroska::Tag scratch;
    scratch.addSimpleTag(record);
    for(const auto& [key, values] : scratch.properties()) {
        (void)values;
        if(!key.isEmpty())
            return key;
    }
    return TagLib::String();
}

/** Whether the entry's logical key owns this Matroska record. */
inline bool matroska_record_targeted(
    const TagLib::Matroska::SimpleTag& record,
    const std::vector<TagLib::String>& targeted)
{
    for(const TagLib::String& key : targeted) {
        if(record.name().upper() == key)
            return true;
    }
    const TagLib::String projected = matroska_projected_property(record);
    if(!projected.isEmpty()) {
        for(const TagLib::String& key : targeted) {
            if(projected.upper() == key)
                return true;
        }
    }
    return false;
}

/**
 * Whether two Matroska records are the same PHYSICAL record: name, text, type
 * and every UID qualifier. The target level is deliberately NOT part of the
 * identity: setProperties() recreates a captured None-target record at Track,
 * and that recreation must be removed and replaced by the original (§E).
 */
inline bool matroska_same_record(const TagLib::Matroska::SimpleTag& candidate,
                                 const TagLib::Matroska::SimpleTag& record)
{
    return candidate.type() == record.type() &&
           candidate.name() == record.name() &&
           candidate.toString() == record.toString() &&
           candidate.trackUid() == record.trackUid() &&
           candidate.editionUid() == record.editionUid() &&
           candidate.chapterUid() == record.chapterUid() &&
           candidate.attachmentUid() == record.attachmentUid();
}

/**
 * Restore captured Matroska records after a replace-style setProperties().
 * Pair-owned records are always restored verbatim; an unrelated record is
 * restored unless the delta explicitly targeted its projected property (so a
 * requested nonbasic write still lands), preserving language and default
 * flags and physical cardinality (§E; review Critical C/E).
 *
 * The unrelated-record scan must never touch a record the replace did not
 * create: a UID-qualified record (out of capture scope, untouched by
 * setProperties) is skipped by the UID qualifiers, and the target level is
 * ignored so the recreated None->Track record is replaced rather than
 * duplicated.
 */
inline void restore_matroska_records(
    TagLib::Matroska::Tag& tag,
    const std::vector<TagLib::Matroska::SimpleTag>& records,
    const std::vector<TagLib::String>& targeted)
{
    {
        const auto& tags = tag.simpleTagsList();
        for(unsigned int i = tags.size(); i-- > 0;) {
            if(matroska_pair_owned(tags[i]))
                tag.removeSimpleTag(i);
        }
    }
    for(const TagLib::Matroska::SimpleTag& record : records) {
        if(matroska_pair_owned(record))
            tag.addSimpleTag(record);
    }
    for(const TagLib::Matroska::SimpleTag& record : records) {
        if(matroska_pair_owned(record) ||
           matroska_record_targeted(record, targeted))
            continue;
        const auto& tags = tag.simpleTagsList();
        for(unsigned int i = 0; i < tags.size(); ++i) {
            if(matroska_pair_owned(tags[i]))
                continue;
            if(matroska_same_record(tags[i], record)) {
                tag.removeSimpleTag(i);
                break;
            }
        }
        tag.addSimpleTag(record);
    }
}

