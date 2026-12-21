import { readFile } from "node:fs/promises";
import { createModule } from "./runtime.js";

export function loadBinary(path) {
  return readFile(path ?? new URL("./dist/om_file_format.wasm", import.meta.url));
}

export default function init(options) {
  return createModule(options, loadBinary);
}
