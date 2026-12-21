import { loadBinary } from "@openmeteo/file-format-wasm";

export interface WasmModule {
  readonly bytes: Uint8Array;
  readonly view: DataView;
  variable_new(): number;
  variable_buffer(variable: number, size: number): number;
  variable_trailer(variable: number): number;
  variable_validate(variable: number, legacy: boolean): number;
  variable_range(variable: number, axis: number, start: number, end: number): void;
  variable_close(variable: number): void;

  read_open(variable: number, max: bigint, merge: bigint, prefetch: boolean): number;
  read_next(handle: number): number;
  read_length(handle: number): number;
  read_buffer(handle: number): number;
  read_is_payload(handle: number): number;
  read_close(handle: number): void;

  legacy_header_size(): number;
  trailer_size(): number;
  variable_type(variable: number): number;
  variable_compression(variable: number): number;
  variable_scale(variable: number): number;
  variable_offset(variable: number): number;
  variable_rank(variable: number): number;
  variable_axis(variable: number, index: number, chunks: boolean): number;
  variable_name(variable: number): number;
  variable_name_length(variable: number): number;
  variable_children(variable: number): number;
  variable_child(variable: number, index: number): number;
  variable_scalar(variable: number): number;
  variable_scalar_length(variable: number): number;
}

export async function createWasm(): Promise<WasmModule> {
  const binary = await loadBinary();
  const { instance } = await WebAssembly.instantiate(binary);
  const memory = instance.exports.memory as WebAssembly.Memory;
  // The standalone package also exposes the pointer API. Keep it outside the reader.
  const functions = Object.fromEntries(
    Object.entries(instance.exports).filter(([name]) =>
      /^(variable_|read_|legacy_header_size$|trailer_size$)/.test(name)
    )
  );
  let bytes = new Uint8Array(memory.buffer);
  let view = new DataView(memory.buffer);

  // Growing linear memory detaches all previous views.
  function refresh() {
    if (bytes.byteLength === 0) {
      bytes = new Uint8Array(memory.buffer);
      view = new DataView(memory.buffer);
    }
  }

  return {
    ...functions,
    get bytes() {
      refresh();
      return bytes;
    },
    get view() {
      refresh();
      return view;
    },
  } as WasmModule;
}

let shared: Promise<WasmModule> | undefined;

export function loadWasm(): Promise<WasmModule> {
  shared ??= createWasm().catch((cause: unknown) => {
    shared = undefined;
    throw new Error("Failed to initialize WASM module", { cause });
  });
  return shared;
}
