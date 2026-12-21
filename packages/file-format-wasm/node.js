import { readFile } from "node:fs/promises";
import { createModule } from "./runtime.js";

export default function init(options) {
  return createModule(options, (path) => readFile(path ?? new URL("./dist/om_file_format.wasm", import.meta.url)));
}
