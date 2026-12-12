/**
 * Alias spellings in the WASI snapshot (decision taglib-ry0r).
 *
 * The snapshot keys each text field by its canonical name, so a file holding
 * ORGANIZATION (or both LABEL and ORGANIZATION, or UPC and EAN) collapses to
 * one `label`/`barcode` entry, and a save that wrote only the canonical key let
 * TagLib's replace-style setProperties delete the rest. A save must change only
 * the fields the caller edited: an untouched field goes back exactly as the
 * file spelled it, an edited one is written canonically and its aliases go.
 */

import { fromTagLibKey, isAliasSpelling } from "../../constants/properties.ts";

/** One field's non-canonical spellings as read, and the value the snapshot showed. */
export type AliasRecord = {
  spellings: Record<string, unknown>;
  canonicalPresent: boolean;
  loaded: unknown;
};

/**
 * Record every field the raw read holds under an alias spelling. `raw` is the
 * decoded read before key remapping; `snapshot` is the remapped tag data.
 */
export function collectAliasSpellings(
  raw: Record<string, unknown>,
  snapshot: Record<string, unknown>,
  canonicalWireKey: (field: string) => string,
): Map<string, AliasRecord> {
  const records = new Map<string, AliasRecord>();
  for (const [key, value] of Object.entries(raw)) {
    if (!isAliasSpelling(key)) continue;
    const field = fromTagLibKey(key);
    let record = records.get(field);
    if (record === undefined) {
      record = {
        spellings: {},
        // The C++ read emits a known field under its camelCase name and any
        // other key as written, so the canonical spelling may be either.
        canonicalPresent: field in raw || canonicalWireKey(field) in raw,
        loaded: snapshot[field],
      };
      records.set(field, record);
    }
    record.spellings[key] = value;
  }
  return records;
}

function asList(value: unknown): unknown[] | undefined {
  if (value === undefined) return undefined;
  return Array.isArray(value) ? (value as unknown[]) : [value];
}

/** Whether the snapshot still shows the field as it was read. */
function isUntouched(value: unknown, record: AliasRecord): boolean {
  return (
    JSON.stringify(asList(value)) === JSON.stringify(asList(record.loaded))
  );
}

/**
 * The tag data to send: untouched fields carry their original spellings (and
 * no canonical key the file did not have); edited fields stay canonical-only.
 * A field the caller wrote counts as edited even when the value is unchanged.
 */
export function withAliasSpellings(
  tagData: Record<string, unknown>,
  records: ReadonlyMap<string, AliasRecord>,
  edited: ReadonlySet<string>,
): Record<string, unknown> {
  const outgoing = { ...tagData };
  for (const [field, record] of records) {
    if (edited.has(field) || !isUntouched(tagData[field], record)) continue;
    if (!record.canonicalPresent) delete outgoing[field];
    Object.assign(outgoing, record.spellings);
  }
  return outgoing;
}

/** After a save, an edited field holds only its canonical spelling. */
export function settleAliasSpellings(
  tagData: Record<string, unknown>,
  records: Map<string, AliasRecord>,
  edited: Set<string>,
): void {
  for (const [field, record] of records) {
    if (edited.has(field) || !isUntouched(tagData[field], record)) {
      records.delete(field);
    }
  }
  edited.clear();
}
