type ReaderModule = import("./wasm").WasmModule;

// The wrapper gives pointer-returning getters a _ptr suffix. The WASM
// instance uses the original ABI names with a leading underscore.
type RawName<K> = K extends `om_${infer Name}_ptr`
  ? `_om_${Name}`
  : K extends `om_${string}`
    ? `_${K}`
    : never;

type RawWasmModule = ReaderModule["read"] &
  Pick<ReaderModule, "HEAPU8"> & {
    [K in keyof ReaderModule as RawName<K>]: ReaderModule[K];
  } & {
    _om_decoder_size(this: void): number;
    _malloc(this: void, size: number): number;
    _free(this: void, ptr: number): void;
    setValue(this: void, ptr: number, value: unknown, type: string): void;
    getValue(this: void, ptr: number, type: string): number | bigint;
    calledRun: boolean;
  };

declare module "@openmeteo/file-format-wasm" {
  export default function factory(options?: {
    locateFile?: (path: string, prefix: string) => string;
    wasmBinary?: ArrayBuffer | Uint8Array;
    onRuntimeInitialized?: () => void;
  }): Promise<RawWasmModule>;
}
