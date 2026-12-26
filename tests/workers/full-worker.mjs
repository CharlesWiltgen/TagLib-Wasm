import { TagLib } from "taglib-wasm";
import { titleOf, titlesWorker } from "./titles.mjs";

export default titlesWorker({
  read: async (bytes) => titleOf(await TagLib.initialize(), bytes),
});
