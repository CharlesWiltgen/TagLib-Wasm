# Error Handling

Every error of TagLib-Wasm is a `TagLibError` with a `code`. The code names what
happened, and each one stands for one thing to do about it. A call that TypeScript refuses,
such as `setPictures(null)`, can also throw a plain `TypeError` in JavaScript.

```typescript
import { isTagLibError, readTags } from "taglib-wasm/simple";

try {
  const tags = await readTags("song.mp3");
} catch (error) {
  if (isTagLibError(error, "FILE_NOT_FOUND")) {
    console.error(`There is no ${error.path}`);
  } else if (isTagLibError(error)) {
    console.error(error.code, error.message);
  } else {
    throw error;
  }
}
```

`isTagLibError(error, ...codes)` is exported by every entry point. Use it rather than
`instanceof`, which does not recognize an error from another browser bundle, an iframe
or a Worker.

## What an error carries

| Field       | What it is                                                                        |
| ----------- | --------------------------------------------------------------------------------- |
| `code`      | What happened. A code keeps its meaning, so it is safe to compare.                |
| `category`  | What to do about it, as a group of codes.                                         |
| `message`   | A sentence for people: what happened, why, and what helps. Its words can change.  |
| `path`      | The path of the file: as you wrote it from `open()`, else often the full path.    |
| `operation` | What was being done, where that helps.                                            |
| `details`   | What a code says beyond that, such as the property keys that could not be stored. |
| `cause`     | The error behind it, such as the one of the file system with its own `code`.      |

After `isTagLibError(error, "SAVE_REFUSED")`, TypeScript knows the `details` of that code.

## Codes

### `input`: skip or report this file

| Code                    | When                                                                                                  |
| ----------------------- | ----------------------------------------------------------------------------------------------------- |
| `INVALID_FORMAT`        | It is not audio that TagLib can read, or it is damaged. `details.bufferSize`, where known.            |
| `AMBIGUOUS_FORMAT`      | The data is a valid file of two formats. Open it by path, or as `{ name, data }`.                     |
| `PROPERTY_NOT_STORED`   | With `strict: true`, or from `stripId3Tags()`: `details.keys` cannot be stored. The message says why. |
| `UNSUPPORTED_OPERATION` | The operation needs a file of one of `details.supportedFormats`, such as `setBext()` on a WAV.        |

### `file`: check the path or the permissions

| Code                   | When                                                                                                                                                                                       |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `FILE_NOT_FOUND`       | There is no such file or folder.                                                                                                                                                           |
| `PERMISSION_DENIED`    | The system does not allow it. In Deno, also when `--allow-read` or `--allow-write` is missing.                                                                                             |
| `PATH_OUTSIDE_SANDBOX` | The path is outside the folders that the WASI backend was given.                                                                                                                           |
| `FILE_CHANGED`         | The file on disk is not the version that was opened: another program changed, replaced or removed it, or another open file here saved to it. Nothing was written: reopen it and try again. |
| `IO_FAILED`            | Any other failure to read or write. `cause` has the error of the system.                                                                                                                   |

### `save`: the save was not completed

| Code           | When                                                                                                 |
| -------------- | ---------------------------------------------------------------------------------------------------- |
| `SAVE_REFUSED` | Nothing was written, and the open file is still usable. `details.reason` says why.                   |
| `SAVE_FAILED`  | The save stopped. Part of the file may have been written, and the open file is not usable: check it. |

The reasons of `SAVE_REFUSED`:

| `details.reason`     | What helps                                                                             |
| -------------------- | -------------------------------------------------------------------------------------- |
| `"partial-load"`     | The file was opened in part. Use `saveToFile()`, or open it with `{ partial: false }`. |
| `"no-path"`          | The file was opened from data. Give `saveToFile()` a path.                             |
| `"save-in-progress"` | A `saveToFile()` of this file is not finished. Wait for it first.                      |
| `"unsafe-content"`   | The file holds something that a save would lose or damage. The message names it.       |

### `handle`: open the file again

| Code                 | When                                                                                                                           |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `HANDLE_DISPOSED`    | You called `dispose()`, or its `using` block ended.                                                                            |
| `HANDLE_INVALIDATED` | An earlier edit or save of this file broke off, or this one wrote the file but could not keep it open. The message says which. |

### `argument`: the calling code is wrong

| Code               | When                                                                              |
| ------------------ | --------------------------------------------------------------------------------- |
| `INVALID_ARGUMENT` | `details.argument` names the argument, option or field, and the message says why. |

### `runtime`: this environment cannot do it

| Code             | When                                                                                                                                               |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `INITIALIZATION` | The Wasm module could not be loaded or started. `cause` has the reason.                                                                            |
| `ENVIRONMENT`    | The environment lacks something, such as a file system in a browser.                                                                               |
| `OUT_OF_MEMORY`  | Dispose of files you no longer need, or open large ones by path. After an edit, reopen the file: the edit may be half done, so it cannot be saved. |

### `internal`: a defect in TagLib-Wasm

| Code       | When                                                                                                                         |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `INTERNAL` | Something that should not happen. Please [report it](https://github.com/CharlesWiltgen/TagLib-Wasm/issues) with its `cause`. |

## Results that are no errors

- A file without cover art is no error: `exportCoverArt()` and `exportPictureByType()`
  resolve `undefined` and write nothing, and `copyCoverArt()` resolves `0`.
- A property that is not stored is reported, not thrown: `applyTags()` and the other
  writers return it in `notStored`, and `setProperties()` returns its key. Pass
  `{ strict: true }` to get `PROPERTY_NOT_STORED` instead.
- Whatever your own callback throws, such as the one of `edit()`, reaches you unchanged.
  So does the `AbortError` of a signal you passed.

## Saving

`save()` returns `true` or throws, and so there is no result to check. The code says
whether the file on disk is as it was:

```typescript
try {
  file.save();
} catch (error) {
  if (isTagLibError(error, "SAVE_REFUSED")) {
    // Nothing was written, and `file` still has your edits.
  } else if (isTagLibError(error, "FILE_CHANGED")) {
    // Nothing was written. Reopen the file to edit what is there now.
  } else {
    throw error;
  }
}
```

After any other code of the category `file`, such as `PERMISSION_DENIED` or a full disk, the
target is as it was and the open file still has your edits. Try again, or save to another
path. After `SAVE_FAILED` or `OUT_OF_MEMORY`, open the file again.

## Many files

The batch functions and `scanFolder()` give each file its own result, so one bad file
does not stop the others:

```typescript
import { readTagsBatch } from "taglib-wasm/simple";

const { items } = await readTagsBatch(paths);
for (const item of items) {
  if (item.status === "ok") {
    console.log(item.path, item.data.title);
  } else {
    console.warn(item.path, item.error.code);
  }
}
```

With `continueOnError: false`, the first error is thrown.

## Workers and logs

`postMessage()` and `structuredClone()` keep only the message of an error. Send its plain
form, and make it an error again on the other side:

```typescript
// In the Worker
self.postMessage({ error: error.toJSON() });

// In the page
const error = TagLibError.from(event.data.error);
isTagLibError(error, "INVALID_FORMAT"); // works as before
```

`JSON.stringify(error)` gives the same form with every field, which suits a log.

## Migrating from 2.x

The error classes and their guards are replaced by codes:

| 2.x                                                    | 3.0                                           |
| ------------------------------------------------------ | --------------------------------------------- |
| `InvalidFormatError`, `isInvalidFormatError()`         | `INVALID_FORMAT` or `AMBIGUOUS_FORMAT`        |
| `UnsupportedFormatError`, `isUnsupportedFormatError()` | `UNSUPPORTED_OPERATION`                       |
| `FileOperationError`, `isFileOperationError()`         | The codes of the categories `file` and `save` |
| `MetadataError`, `isMetadataError()`                   | `INVALID_ARGUMENT`                            |
| `MemoryError`, `isMemoryError()`                       | `OUT_OF_MEMORY`                               |
| `EnvironmentError`, `isEnvironmentError()`             | `ENVIRONMENT`                                 |
| `TagLibInitializationError`                            | `INITIALIZATION`                              |
| `error.bufferSize`, `error.format`, …                  | `error.details`                               |
| `if (!file.save())`                                    | `save()` throws                               |
