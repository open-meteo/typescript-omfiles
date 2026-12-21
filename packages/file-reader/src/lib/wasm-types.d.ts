declare module "@openmeteo/file-format-wasm" {
  export function loadBinary(): Promise<Uint8Array<ArrayBuffer> | ArrayBuffer>;
}
