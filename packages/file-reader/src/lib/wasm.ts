export interface WasmModule {
  readonly bytes: Uint8Array;
  readonly view: DataView;
  variable_new(): number;
  variable_buffer(variable: number, size: number): number;
  variable_trailer(variable: number): number;
  variable_validate(variable: number): number;
  variable_range(variable: number, axis: number, start: number, end: number): void;
  variable_close(variable: number): void;

  read_open(variable: number, max: bigint, merge: bigint, prefetch: boolean): number;
  read_next(handle: number): number;
  read_length(handle: number): number;
  read_buffer(handle: number): number;
  read_close(handle: number): void;

  om_header_size(): number;
  om_header_type(ptr: number): number;
  om_trailer_size(): number;
  om_variable_get_type(variable: number): number;
  om_variable_get_compression(variable: number): number;
  om_variable_get_scale_factor(variable: number): number;
  om_variable_get_add_offset(variable: number): number;
  om_variable_get_dimensions_count(variable: number): bigint;
  om_variable_get_dimensions(variable: number): number;
  om_variable_get_chunks(variable: number): number;
  om_variable_get_name(variable: number, length: number): number;
  om_variable_get_children_count(variable: number): number;
  om_variable_get_children(variable: number, index: number, count: number, offsetPtr: number, sizePtr: number): number;
  om_variable_get_scalar(variable: number, ptrPtr: number, sizePtr: number): number;
}

let wasmModule: WasmModule | null = null;
let wasmModulePromise: Promise<WasmModule> | null = null;

export function initWasm(): Promise<WasmModule> {
  if (wasmModulePromise) return wasmModulePromise;

  // Share initialization immediately, including while the dynamic import is pending.
  wasmModulePromise = (async () => {
    try {
      const { default: create } = await import("@openmeteo/file-format-wasm");
      wasmModule = await create();
      return wasmModule;
    } catch (error) {
      wasmModulePromise = null;
      throw new Error("Failed to initialize WASM module", {
        cause: error,
      });
    }
  })();

  return wasmModulePromise;
}

export function getWasmModule() {
  if (!wasmModule) {
    throw new Error("WASM module not initialized. Call initWasm() first.");
  }
  return wasmModule;
}
