import { OmFileReaderBackend } from "./backends/OmFileReaderBackend";
import {
  OffsetSize,
  OmDataType,
  TypedArray,
  OmDataTypeToTypedArray,
  OmFileReadOptions,
  OmFileReadIntoOptions,
  OmFilePrefetchReadOptions,
} from "./types";
import { runLimited, throwIfAborted } from "./utils";
import { WasmModule, initWasm, getWasmModule } from "./wasm";

const HEADER_LEGACY = 1;
const textDecoder = new TextDecoder();

const arrayTypes = {
  [OmDataType.Int8Array]: Int8Array,
  [OmDataType.Uint8Array]: Uint8Array,
  [OmDataType.Int16Array]: Int16Array,
  [OmDataType.Uint16Array]: Uint16Array,
  [OmDataType.Int32Array]: Int32Array,
  [OmDataType.Uint32Array]: Uint32Array,
  [OmDataType.Int64Array]: BigInt64Array,
  [OmDataType.Uint64Array]: BigUint64Array,
  [OmDataType.FloatArray]: Float32Array,
  [OmDataType.DoubleArray]: Float64Array,
};

export class OmFileReader {
  private backend: OmFileReaderBackend;
  private wasm: WasmModule;
  // Both addresses borrow storage from the same Rust variable handle.
  private current?: { handle: number; record: number; fields: number };
  private dimensions?: number[];
  private children?: {
    byName: Map<string, OffsetSize>;
    next: number;
    pending?: Promise<Uint8Array>;
  };

  constructor(backend: OmFileReaderBackend, wasm?: WasmModule) {
    this.backend = backend;
    this.wasm = wasm ?? getWasmModule();
  }

  /**
   * Static factory method to create and initialize an OmFileReader
   */
  static async create(backend: OmFileReaderBackend): Promise<OmFileReader> {
    // Make sure WASM is initialized
    const wasm = await initWasm();
    const reader = new OmFileReader(backend, wasm);
    await reader.initialize();
    return reader;
  }

  async initialize(): Promise<OmFileReader> {
    const trailerSize = this.wasm.om_trailer_size();
    const fileSize = await this.backend.count();
    if (fileSize < trailerSize) throw new Error("File too small to contain trailer");

    const trailer = await this.getBytes(fileSize - trailerSize, trailerSize);
    const handle = this.newVariable();
    try {
      this.copyRecord(handle, trailer);
      const ptr = this.wasm.variable_trailer(handle);
      const root = ptr ? this.location(ptr) : { offset: 0, size: this.wasm.om_header_size() };
      const data = await this.getBytes(root.offset, root.size);
      return this.installVariable(handle, data, !ptr);
    } catch (error) {
      this.wasm.variable_close(handle);
      throw error;
    }
  }

  private location(ptr: number): OffsetSize {
    const view = this.wasm.view;
    return { offset: Number(view.getBigUint64(ptr, true)), size: Number(view.getBigUint64(ptr + 8, true)) };
  }

  private newVariable(): number {
    const handle = this.wasm.variable_new();
    if (!handle) throw new Error("Failed to allocate variable handle");
    return handle;
  }

  private copyRecord(handle: number, data: Uint8Array): number {
    if (data.length >= 2 ** 31) throw new RangeError("Variable metadata is too large");
    const ptr = this.wasm.variable_buffer(handle, data.length);
    if (!ptr) throw new Error("Failed to allocate variable buffer");
    this.wasm.bytes.set(data, ptr);
    return ptr;
  }

  private loadVariable(data: Uint8Array): this {
    const handle = this.newVariable();
    try {
      return this.installVariable(handle, data, false);
    } catch (error) {
      this.wasm.variable_close(handle);
      throw error;
    }
  }

  private installVariable(handle: number, data: Uint8Array, legacy: boolean): this {
    const ptr = this.copyRecord(handle, data);
    if (legacy && (data.length < 3 || this.wasm.om_header_type(ptr) !== HEADER_LEGACY)) {
      throw new Error("Not a valid OM file");
    }
    const fields = this.wasm.variable_validate(handle);
    if (fields < 0) throw new Error("Invalid or truncated variable metadata");
    if (!fields) throw new Error("Failed to allocate selection storage");
    this.dispose();
    this.current = { handle, record: ptr, fields };
    return this;
  }

  private get variable() {
    if (!this.current) throw new Error("Reader not initialized");
    return this.current;
  }

  private _getString(strPtr: number, strLen: number): string {
    const bytes = this.wasm.bytes.subarray(strPtr, strPtr + strLen);
    return textDecoder.decode(bytes);
  }

  dataType(): number {
    return this.wasm.om_variable_get_type(this.variable.record);
  }

  compression(): number {
    return this.wasm.om_variable_get_compression(this.variable.record);
  }

  scaleFactor(): number {
    return this.wasm.om_variable_get_scale_factor(this.variable.record);
  }

  addOffset(): number {
    return this.wasm.om_variable_get_add_offset(this.variable.record);
  }

  getDimensions(): number[] {
    return this.variableDimensions().slice();
  }

  private variableDimensions(): readonly number[] {
    this.dimensions ??= this.axes(this.wasm.om_variable_get_dimensions(this.variable.record));
    return this.dimensions;
  }

  getChunkDimensions(): number[] {
    return this.axes(this.wasm.om_variable_get_chunks(this.variable.record));
  }

  private axes(ptr: number): number[] {
    // Record bytes need not be aligned, and WASM growth invalidates views.
    const length = Number(this.wasm.om_variable_get_dimensions_count(this.variable.record));
    const view = this.wasm.view;
    return Array.from({ length }, (_, i) => Number(view.getBigUint64(ptr + i * 8, true)));
  }

  getName(): string | null {
    const { record, fields } = this.variable;
    const ptr = this.wasm.om_variable_get_name(record, fields);
    const size = this.wasm.view.getUint16(fields, true);
    return ptr && size ? this._getString(ptr, size) : null;
  }

  numberOfChildren(): number {
    return this.wasm.om_variable_get_children_count(this.variable.record);
  }

  async getChild(index: number): Promise<OmFileReader | null> {
    const metadata = this._getChildMetadata(index);
    return metadata ? this.initChildFromOffsetSize(metadata) : null;
  }

  /**
   * Searches direct children by name. Does not search recursively.
   */
  async getChildByName(name: string): Promise<OmFileReader | null> {
    const count = this.numberOfChildren();
    const children = (this.children ??= { next: 0, byName: new Map<string, OffsetSize>() });
    // Share the scan, never a disposable reader. Only the caller that started
    // the fetch indexes it. Other callers resume with the updated name map.
    let candidate: OmFileReader | undefined;
    try {
      while (children === this.children) {
        const cached = children.byName.get(name);
        if (cached) return this.initChildFromOffsetSize(cached);
        if (children.next === count) return null;
        if (children.pending) {
          await children.pending;
          continue;
        }
        const location = this._getChildMetadata(children.next);
        if (!location) throw new Error("Invalid child metadata");
        children.pending = this.getBytes(location.offset, location.size);
        try {
          const data = await children.pending;
          if (children !== this.children) break;
          candidate ??= new OmFileReader(this.backend, this.wasm);
          candidate.loadVariable(data);
          const found = candidate.getName();
          if (found && !children.byName.has(found)) children.byName.set(found, location);
          children.next++;
          if (found === name) {
            const match = candidate;
            candidate = undefined;
            return match;
          }
        } finally {
          children.pending = undefined;
        }
      }
      throw new Error("Reader changed during child lookup");
    } finally {
      candidate?.dispose();
    }
  }

  async initChildFromOffsetSize(offsetSize: OffsetSize): Promise<OmFileReader> {
    const data = await this.getBytes(offsetSize.offset, offsetSize.size);
    return new OmFileReader(this.backend, this.wasm).loadVariable(data);
  }

  private _getChildMetadata(index: number): OffsetSize | null {
    const { record, fields } = this.variable;
    return this.wasm.om_variable_get_children(record, index, 1, fields, fields + 8) ? this.location(fields) : null;
  }

  /**
   * Find a variable by its path (e.g., "parent/child/grandchild")
   */
  async findByPath(path: string): Promise<OmFileReader | null> {
    const parts = path.split("/").filter((s) => s.length > 0);
    return await this.navigatePath(parts);
  }

  /**
   * Navigate through a path recursively
   */
  async navigatePath(parts: string[]): Promise<OmFileReader | null> {
    if (parts.length === 0) {
      return null;
    }

    const child = await this.getChildByName(parts[0]);
    if (!child || parts.length === 1) return child;
    try {
      return await child.navigatePath(parts.slice(1));
    } finally {
      child.dispose();
    }
  }

  readScalar<T>(dataType: OmDataType): T | null {
    const { record, fields: ptr } = this.variable;
    if (this.wasm.om_variable_get_type(record) !== dataType.valueOf()) return null;
    if (this.wasm.om_variable_get_scalar(record, ptr, ptr + 8) !== 0) return null;
    const view = this.wasm.view;
    const value = view.getUint32(ptr, true);
    if (!value) return null;
    switch (dataType) {
      case OmDataType.Int8:
        return view.getInt8(value) as T;
      case OmDataType.Uint8:
        return view.getUint8(value) as T;
      case OmDataType.Int16:
        return view.getInt16(value, true) as T;
      case OmDataType.Uint16:
        return view.getUint16(value, true) as T;
      case OmDataType.Int32:
        return view.getInt32(value, true) as T;
      case OmDataType.Uint32:
        return view.getUint32(value, true) as T;
      case OmDataType.Int64:
        return view.getBigInt64(value, true) as T;
      case OmDataType.Uint64:
        return view.getBigUint64(value, true) as T;
      case OmDataType.Float:
        return view.getFloat32(value, true) as T;
      case OmDataType.Double:
        return view.getFloat64(value, true) as T;
      case OmDataType.String: {
        const size = Number(view.getBigUint64(ptr + 8, true));
        return size ? (this._getString(value, size) as T) : null;
      }
      default:
        return null;
    }
  }

  private allocateTypedArray<T extends keyof OmDataTypeToTypedArray>(
    dataType: T,
    size: number,
    useSharedBuffer = false
  ): OmDataTypeToTypedArray[T] {
    const bytes = size * arrayTypes[dataType].BYTES_PER_ELEMENT;
    const ArrayType: new (buffer: ArrayBufferLike) => TypedArray = arrayTypes[dataType];
    if (!useSharedBuffer) return new ArrayType(new ArrayBuffer(bytes)) as OmDataTypeToTypedArray[T];
    if (
      typeof SharedArrayBuffer === "undefined" ||
      (typeof crossOriginIsolated !== "undefined" && !crossOriginIsolated)
    ) {
      throw new Error("SharedArrayBuffer is not available in this environment");
    }
    return new ArrayType(new SharedArrayBuffer(bytes)) as OmDataTypeToTypedArray[T];
  }

  /**
   * Reads data from the file and returns a new TypedArray of the requested type.
   *
   * @param options Options for reading, including:
   *   - type: The data type to read.
   *   - ranges: Array of dimension ranges to read.
   *   - prefetch: Whether to prefetch data (default: true).
   *   - intoSAB: Use SharedArrayBuffer for output (default: false).
   *   - ioSizeMax: Maximum I/O size (default: 65536).
   *   - ioSizeMerge: Merge threshold for I/O operations (default: 2048).
   */
  async read<T extends keyof OmDataTypeToTypedArray>(
    options: OmFileReadOptions<T>
  ): Promise<OmDataTypeToTypedArray[T]> {
    const count = this.validateSelection(options, options.type);
    const output = this.allocateTypedArray(options.type, count, options.intoSAB);
    await this.execute(options, output);
    return output;
  }

  /** Reads into the start of the supplied view, leaving unused elements unchanged. */
  async readInto<T extends keyof OmDataTypeToTypedArray>(options: OmFileReadIntoOptions<T>): Promise<void> {
    const { type, output } = options;
    const count = this.validateSelection(options, type);
    const width = arrayTypes[type].BYTES_PER_ELEMENT;
    if (output.BYTES_PER_ELEMENT !== width) {
      throw new Error(`Expected an output array with ${width} bytes per element`);
    }
    if (output.length < count) {
      throw new Error(`Output array is too small: needs ${count} elements, has ${output.length}`);
    }
    await this.execute(options, output);
  }

  /** Warm the backend cache without decoding the selection. */
  async readPrefetch(options: OmFilePrefetchReadOptions): Promise<void> {
    this.validateSelection(options);
    if (this.backend.collectPrefetchTasks) await this.execute(options);
  }

  private validateSelection(
    { ranges, signal }: OmFilePrefetchReadOptions,
    type?: keyof OmDataTypeToTypedArray
  ): number {
    throwIfAborted(signal);
    if (type !== undefined && this.dataType() !== type.valueOf()) {
      throw new Error(`Invalid data type: expected ${this.dataType()}, got ${type}`);
    }
    const dims = this.variableDimensions();
    if (!ranges.length || ranges.length !== dims.length) {
      throw new Error(`Mismatched dimensions: file has ${dims.length}, request has ${ranges.length}`);
    }
    let count = 1;
    for (let i = 0; i < ranges.length; i++) {
      const { start, end } = ranges[i];
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= end || end > dims[i]) {
        throw new RangeError(`Invalid range for dimension ${i}`);
      }
      count *= end - start;
    }
    // The module's linear memory is capped at 2 GiB. Prefetch has no output.
    if (!Number.isSafeInteger(count) || (type !== undefined && count * arrayTypes[type].BYTES_PER_ELEMENT >= 2 ** 31)) {
      throw new RangeError("Selection is too large");
    }
    return count;
  }

  private async execute(
    options: OmFilePrefetchReadOptions & { prefetch?: boolean },
    output?: TypedArray
  ): Promise<void> {
    const { ranges, ioSizeMax = 65536n, ioSizeMerge = 2048n, prefetchConcurrency, signal } = options;
    const read = this.wasm;
    const variable = this.variable;
    const tasks: (() => Promise<void>)[] = [];
    const seen = output ? undefined : new Set<number>();
    // Another read may overwrite the variable's planning scratch during I/O.
    // Only automatic prefetch can need the same bounds again after an await.
    let warm =
      output && options.prefetch !== false && this.backend.collectPrefetchTasks
        ? ranges.map(({ start, end }) => ({ start, end }))
        : undefined;
    const selection = warm ?? ranges;
    for (let i = 0; i < selection.length; i++) {
      const { start, end } = selection[i];
      read.variable_range(this.variable.handle, i, start, end);
    }
    const handle = read.read_open(this.variable.handle, ioSizeMax, ioSizeMerge, !output);
    if (handle === 0) throw new Error("Failed to allocate read handle");
    if (handle < 0) throw new Error(`Failed to allocate or initialize read operation (error code ${-handle})`);
    try {
      for (;;) {
        const offset = read.read_next(handle);
        if (offset < -1) throw new Error(`Read failed: error code ${-2 - offset}`);
        const size = read.read_length(handle);
        const ptr = read.read_buffer(handle);
        if (offset === -1) {
          if (output) {
            const target = new Uint8Array(output.buffer, output.byteOffset, output.byteLength);
            target.set(this.wasm.bytes.subarray(ptr, ptr + size));
          }
          break;
        }
        if (ptr) {
          // Start parallel prefetch only on the first miss. A read already owns
          // its plan and can finish even if the reader was replaced during I/O.
          if (warm && this.current === variable && !this.backend.isCached?.(offset, size)) {
            await this.execute({
              ranges: warm,
              ioSizeMax,
              ioSizeMerge,
              signal,
              prefetchConcurrency: prefetchConcurrency ?? 10,
            });
            warm = undefined;
            throwIfAborted(signal);
          }
          const data = await this.getBytes(offset, size, signal);
          this.wasm.bytes.set(data, ptr);
        } else {
          for (const task of await this.backend.collectPrefetchTasks!(offset, size, signal, seen)) tasks.push(task);
        }
        throwIfAborted(signal);
      }
    } finally {
      read.read_close(handle);
    }
    if (tasks.length) await runLimited(tasks, prefetchConcurrency ?? 20, signal);
  }

  private async getBytes(offset: number, size: number, signal?: AbortSignal): Promise<Uint8Array> {
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      !Number.isSafeInteger(size) ||
      size < 0 ||
      !Number.isSafeInteger(offset + size)
    ) {
      throw new RangeError("Invalid file range");
    }
    const data = await this.backend.getBytes(offset, size, signal);
    if (data.byteLength !== size) throw new Error("Backend returned an incomplete file range");
    return data;
  }

  dispose(): void {
    if (this.current) this.wasm.variable_close(this.current.handle);
    this.current = undefined;
    this.dimensions = undefined;
    this.children = undefined;
  }
}
