/** The entries of an object that state something. */
function stated(value: object): [string, unknown][] {
  return Object.entries(value).filter(([, entry]) => entry !== undefined);
}

/**
 * Whether two plain values, as a getter returns and a setter takes them, are the
 * same. A property that is undefined counts as absent.
 */
export function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (
    typeof a !== "object" ||
    typeof b !== "object" ||
    a === null ||
    b === null ||
    Array.isArray(a) !== Array.isArray(b) ||
    a instanceof Uint8Array !== b instanceof Uint8Array
  ) {
    return false;
  }
  if (a instanceof Uint8Array && b instanceof Uint8Array) {
    return a.length === b.length && a.every((byte, i) => byte === b[i]);
  }
  const entries = stated(a);
  const others = new Map(stated(b));
  return (
    entries.length === others.size &&
    entries.every(
      ([key, value]) => others.has(key) && sameValue(value, others.get(key)),
    )
  );
}

/**
 * Whether `value`, given to a setter, is what its getter shows: then there is
 * nothing to write (ADR-012). Setters convert a value on its way to the file, so
 * only here, in the form the caller has it, can the two be compared. An empty list
 * is a removal, and may be about something the getter cannot show.
 */
export function isWriteBack<T>(value: T, shown: () => T | undefined): boolean {
  if (Array.isArray(value) && value.length === 0) return false;
  return sameValue(value, shown());
}
