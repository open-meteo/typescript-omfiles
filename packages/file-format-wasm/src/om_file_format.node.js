import { readFile } from "node:fs/promises";
import { factory } from "./runtime.js";

export default factory((url) => readFile(url));
