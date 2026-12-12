/**
 * Alias spellings in the WASI snapshot (decision taglib-ry0r).
 *
 * The snapshot keys each text field by its canonical name, so a file holding
 * ORGANIZATION (or both LABEL and ORGANIZATION, or UPC and EAN) collapses to
 * one `label`/`barcode` entry. A DELTA save changes only the fields the caller
 * edited, so untouched spellings survive because they never cross the wire;
 * an edited field is written canonically and its spellings are cleared
 * explicitly (see `buildWriteDelta`). This module only records what the file
 * held, before key remapping discards it.
 */

import { fromTagLibKey, isAliasSpelling } from "../../constants/properties.ts";

/** One field's non-canonical spellings as the raw read held them. */
export type AliasRecord = {
  spellings: Record<string, unknown>;
};

/**
 * Record every field the raw read holds under an alias spelling.
 */
export function collectAliasSpellings(
  raw: Record<string, unknown>,
): Map<string, AliasRecord> {
  const records = new Map<string, AliasRecord>();
  for (const [key, value] of Object.entries(raw)) {
    if (!isAliasSpelling(key)) continue;
    const field = fromTagLibKey(key);
    let record = records.get(field);
    if (record === undefined) {
      record = { spellings: {} };
      records.set(field, record);
    }
    record.spellings[key] = value;
  }
  return records;
}
