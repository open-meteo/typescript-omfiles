declare module "@openmeteo/file-format-wasm" {
  export default function create(): Promise<import("./wasm").WasmModule>;
}
