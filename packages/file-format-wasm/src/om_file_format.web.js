import { factory } from "./runtime.js";

export default factory(async (url) => {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Failed to load OM WebAssembly: HTTP ${response.status}`);
  return response.arrayBuffer();
});
