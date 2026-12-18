import { loadBinary } from "./load";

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
  const binary = await loadBinary(new URL("../../dist/om_file_format.wasm", import.meta.url));
  const { instance } = await WebAssembly.instantiate(binary);
  const { memory, ...functions } = instance.exports as WebAssembly.Exports & { memory: WebAssembly.Memory };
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

let wasmModule: WasmModule | undefined;
let initialization: Promise<void> | undefined;

/** Preload the shared reader runtime. OmFileReader.create also initializes it on demand. */
export function initWasm(): Promise<void> {
  initialization ??= createWasm().then(
    (module) => {
      wasmModule = module;
    },
    (cause: unknown) => {
      initialization = undefined;
      throw new Error("Failed to initialize WASM module", { cause });
    }
  );
  return initialization;
}

export function getWasmModule() {
  if (!wasmModule) {
    throw new Error("WASM module not initialized. Call initWasm() first.");
  }
  return wasmModule;
}
