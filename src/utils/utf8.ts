/** Shared UTF-8 decoder that keeps a leading U+FEFF byte-order mark. */
export const UTF8_DECODER = new TextDecoder("utf-8", { ignoreBOM: true });
