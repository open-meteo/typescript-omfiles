export async function loadBinary(url: URL): Promise<ArrayBuffer> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Failed to load OM WebAssembly: HTTP ${response.status}`);
  return response.arrayBuffer();
}
