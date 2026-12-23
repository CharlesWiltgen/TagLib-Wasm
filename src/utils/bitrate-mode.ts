import type { BitrateMode } from "../types.ts";

/** True for the declared `CBR` | `VBR` | `ABR` values, matching Embind. */
export function isBitrateMode(value: string): value is BitrateMode {
  return value === "CBR" || value === "VBR" || value === "ABR";
}
