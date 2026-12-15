/**
 * MP4 freeform atom-key parsing. Atom-to-property mappings are owned by
 * TagLib's ItemFactory natively (exposed through the handle's
 * `getMP4ItemProperty`), never duplicated here.
 */

/** Split a full `----:mean:name` key; the name may itself contain colons. */
export function splitFreeformAtom(
  atom: string,
): { mean: string; name: string } | undefined {
  if (!atom.startsWith("----:")) return undefined;
  const separator = atom.indexOf(":", 5);
  if (separator === -1) return undefined;
  return { mean: atom.slice(5, separator), name: atom.slice(separator + 1) };
}
