export { isTagLibError, SUPPORTED_FORMATS, TagLibError } from "./base.ts";
export type { SerializedTagLibError, TagLibErrorOf } from "./base.ts";
export type {
  SaveRefusal,
  TagLibErrorCategory,
  TagLibErrorCode,
  TagLibErrorDetails,
} from "./catalog.ts";
export {
  EnvironmentError,
  errorMessage,
  FileOperationError,
  InvalidFormatError,
  MemoryError,
  MetadataError,
  TagLibInitializationError,
  UnsupportedFormatError,
} from "./classes.ts";
export {
  isEnvironmentError,
  isFileOperationError,
  isInvalidFormatError,
  isMemoryError,
  isMetadataError,
  isUnsupportedFormatError,
} from "./guards.ts";
