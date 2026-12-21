import { createModule } from "./runtime.js";

export async function loadBinary(path) {
  const response = await fetch(path ?? new URL("./dist/om_file_format.wasm", import.meta.url));
  if (!response.ok) throw new Error(`Failed to load OM WebAssembly: HTTP ${response.status}`);
  return response.arrayBuffer();
}

export default function init(options) {
  return createModule(options, loadBinary);
}
