import { TagLibError } from "./base.ts";

/** What each code carries in `details` (ADR-011; the older codes follow with it). */
type TagLibErrorDetails = {
  PROPERTY_NOT_STORED: {
    /** The keys, as the caller wrote them. */
    readonly keys: readonly string[];
    readonly format: string;
  };
};

type CatalogCode = keyof TagLibErrorDetails;

const ERROR_CATALOG: Readonly<
  Record<CatalogCode, { summary: string; remedy: string }>
> = {
  PROPERTY_NOT_STORED: {
    summary: "The file cannot store every property",
    remedy: "Leave the listed keys out, or write without strict",
  },
};

/** An error with the catalog's words around the `reason` of the place it is thrown. */
export function taglibError<C extends CatalogCode>(
  code: C,
  reason: string,
  details: TagLibErrorDetails[C],
): TagLibError {
  const { summary, remedy } = ERROR_CATALOG[code];
  return new TagLibError(code, `${summary}: ${reason}. ${remedy}.`, details);
}
