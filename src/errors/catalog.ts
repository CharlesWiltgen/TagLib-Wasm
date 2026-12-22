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
function taglibError<C extends CatalogCode>(
  code: C,
  reason: string,
  details: TagLibErrorDetails[C],
): TagLibError {
  const { summary, remedy } = ERROR_CATALOG[code];
  return new TagLibError(code, `${summary}: ${reason}. ${remedy}.`, details);
}

/** Whether `error` carries `code`, and so that code's details. */
export function hasCode<C extends CatalogCode>(
  error: unknown,
  code: C,
): error is TagLibError & { code: C; details: TagLibErrorDetails[C] } {
  return error instanceof TagLibError && error.code === code;
}

/** The error of a strict write, by the names its caller used. */
export function propertyNotStored(
  keys: readonly string[],
  format: string,
): TagLibError {
  return taglibError(
    "PROPERTY_NOT_STORED",
    `No tag of this ${format} file holds ${keys.join(", ")}`,
    { keys, format },
  );
}
