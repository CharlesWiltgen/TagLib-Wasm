import { applyTags, readTags } from "taglib-wasm/simple";
import { titlesWorker } from "./titles.mjs";

const read = async (bytes) => (await readTags(bytes)).title[0];

export default titlesWorker({
  read,
  write: async (bytes) =>
    read((await applyTags(bytes, { title: "New" })).bytes),
});
