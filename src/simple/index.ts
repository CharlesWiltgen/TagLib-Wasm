export { getTagLib, setBufferMode } from "./config.ts";

export {
  applyTags,
  applyTagsToFile,
  clearTags,
  isValidAudioFile,
  readFormat,
  readProperties,
  readTags,
} from "./tag-operations.ts";
export type { AppliedTags } from "./tag-operations.ts";

export {
  addPicture,
  applyCoverArt,
  applyPictures,
  clearPictures,
  findPictureByType,
  readCoverArt,
  readPictureMetadata,
  readPictures,
  replacePictureByType,
} from "./picture-operations.ts";

export {
  editTagsBatch,
  readMetadata,
  readMetadataBatch,
  readPropertiesBatch,
  readTagsBatch,
  writeTagsBatch,
} from "./batch-operations.ts";
export type {
  BatchItem,
  BatchOptions,
  BatchResult,
  FileMetadata,
  WriteTagUpdate,
} from "./batch-operations.ts";

export { readMediaChecksum } from "./checksum-operations.ts";
export type {
  ChecksumAlgorithm,
  ChecksumSource,
  MediaChecksum,
  MediaChecksumOptions,
} from "../taglib/audio-file-checksum.ts";

export type { AudioFile, TagLib } from "../taglib.ts";
export type {
  AudioFileInput,
  AudioProperties,
  ExtendedTag,
  FileType,
  OpenList,
  Picture,
  PictureList,
  PictureType,
  PropertyWriteOptions,
  Tag,
  TagInput,
  TagWriteResult,
} from "../types.ts";
export { PICTURE_TYPE_NAMES, PICTURE_TYPE_VALUES } from "../types.ts";
export { isTagLibError, TagLibError } from "../errors.ts";
export type {
  SerializedTagLibError,
  TagLibErrorCategory,
  TagLibErrorCode,
  TagLibErrorDetails,
  TagLibErrorOf,
} from "../errors.ts";
