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
  private variable: number | null;
  // Two aligned out-parameters for synchronous metadata calls precede the record.
  private storage = 0;
  private variableSize = 0;
  private dimensions?: number[];
  private children?: {
    byName: Map<string, OffsetSize>;
    next: number;
    pending?: Promise<Uint8Array>;
  };

  constructor(backend: OmFileReaderBackend, wasm?: WasmModule) {
    this.backend = backend;
    this.wasm = wasm ?? getWasmModule();
    this.variable = null;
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
    const ptr = this.allocate(16 + trailerSize);
    let root: OffsetSize | null;
    try {
      this.wasm.bytes.set(trailer, ptr + 16);
      root = this.wasm.om_trailer_read(ptr + 16, ptr, ptr + 8) ? this.location(ptr) : null;
    } finally {
      this.wasm.free(ptr);
    }
    const data = root
      ? await this.getBytes(root.offset, root.size)
      : await this.getBytes(0, this.wasm.om_header_size());
    return this.loadVariable(data, root === null);
  }

  private location(ptr: number): OffsetSize {
    const view = this.wasm.view;
    return { offset: Number(view.getBigUint64(ptr, true)), size: Number(view.getBigUint64(ptr + 8, true)) };
  }

  private loadVariable(data: Uint8Array, legacy = false): this {
    const storage = this.allocate(16 + data.length);
    const ptr = storage + 16;
    try {
      this.wasm.bytes.set(data, ptr);
      if (legacy && this.wasm.om_header_type(ptr) !== HEADER_LEGACY) {
        throw new Error("Not a valid OM file");
      }
      if (this.wasm.om_variable_validate(ptr, BigInt(data.length)) !== 0) {
        throw new Error("Invalid or truncated variable metadata");
      }
      if (this.storage) this.dispose();
      this.storage = storage;
      this.variable = ptr;
      this.variableSize = data.length;
      return this;
    } catch (error) {
      this.wasm.free(storage);
      throw error;
    }
  }

  // Helper method to convert C strings to JS strings
  private _getString(strPtr: number, strLen: number): string {
    const bytes = this.wasm.bytes.subarray(strPtr, strPtr + strLen);
    return textDecoder.decode(bytes);
  }

  dataType(): number {
    if (this.variable === null) throw new Error("Reader not initialized");
    return this.wasm.om_variable_get_type(this.variable);
  }

  compression(): number {
    if (this.variable === null) throw new Error("Reader not initialized");
    return this.wasm.om_variable_get_compression(this.variable);
  }

  scaleFactor(): number {
    if (this.variable === null) throw new Error("Reader not initialized");
    return this.wasm.om_variable_get_scale_factor(this.variable);
  }

  addOffset(): number {
    if (this.variable === null) throw new Error("Reader not initialized");
    return this.wasm.om_variable_get_add_offset(this.variable);
  }

  getDimensions(): number[] {
    return this.variableDimensions().slice();
  }

  private variableDimensions(): readonly number[] {
    if (this.dimensions) return this.dimensions;
    if (this.variable === null) throw new Error("Reader not initialized");

    const count = Number(this.wasm.om_variable_get_dimensions_count(this.variable));
    const dimensionsPtr = this.wasm.om_variable_get_dimensions(this.variable);

    // Own the values so they survive WASM memory growth.
    this.dimensions = Array.from(new BigUint64Array(this.wasm.bytes.buffer, dimensionsPtr, count), Number);
    return this.dimensions;
  }

  getChunkDimensions(): number[] {
    if (this.variable === null) throw new Error("Reader not initialized");

    const count = Number(this.wasm.om_variable_get_dimensions_count(this.variable));
    const chunksPtr = this.wasm.om_variable_get_chunks(this.variable);

    // Create view directly into WASM memory
    const int64View = new BigUint64Array(this.wasm.bytes.buffer, chunksPtr, count);
    return Array.from(int64View, (bigIntVal) => Number(bigIntVal));
  }

  getName(): string | null {
    if (this.variable === null) throw new Error("Reader not initialized");

    const ptr = this.wasm.om_variable_get_name(this.variable, this.storage);
    const size = this.wasm.view.getUint16(this.storage, true);
    return ptr && size ? this._getString(ptr, size) : null;
  }

  numberOfChildren(): number {
    if (this.variable === null) throw new Error("Reader not initialized");
    return this.wasm.om_variable_get_children_count(this.variable);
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
    if (this.variable === null) throw new Error("Reader not initialized");
    const ptr = this.storage;
    return this.wasm.om_variable_get_children(this.variable, index, 1, ptr, ptr + 8) ? this.location(ptr) : null;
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
    if (this.variable === null) throw new Error("Reader not initialized");
    if (this.wasm.om_variable_get_type(this.variable) !== dataType.valueOf()) return null;
    const ptr = this.storage;
    if (this.wasm.om_variable_get_scalar(this.variable, ptr, ptr + 8) !== 0) return null;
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
    output?: TypedArray,
    // A cold automatic prefetch borrows the active read's immutable bounds.
    bounds?: number
  ): Promise<void> {
    if (this.variable === null) throw new Error("Reader not initialized");
    const { ranges, ioSizeMax = 65536n, ioSizeMerge = 2048n, prefetchConcurrency, signal } = options;
    const read = this.wasm;
    const dims = this.variableDimensions();
    const rank = dims.length;
    const selection = bounds ?? this.allocate(rank * 16);
    const tasks: (() => Promise<void>)[] = [];
    const seen = output ? undefined : new Set<number>();
    let warm = !!output && options.prefetch !== false && !!this.backend.collectPrefetchTasks;
    let handle = 0;
    try {
      if (!bounds) {
        const pairs = new BigUint64Array(read.bytes.buffer, selection, rank * 2);
        for (let i = 0; i < rank; i++) {
          pairs[2 * i] = BigInt(ranges[i].start);
          pairs[2 * i + 1] = BigInt(ranges[i].end);
        }
      }
      handle = read.read_open(this.variable, this.variableSize, selection, rank, ioSizeMax, ioSizeMerge, !output);
      if (handle === 0) throw new Error("Failed to allocate read handle");
      if (handle < 0) throw new Error(`Failed to allocate or initialize read operation (error code ${-handle})`);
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
          if (warm && this.dimensions === dims && !this.backend.isCached?.(offset, size)) {
            warm = false;
            await this.execute({ ranges, ioSizeMax, ioSizeMerge, signal, prefetchConcurrency }, undefined, selection);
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
      if (handle > 0) read.read_close(handle);
      if (!bounds) read.free(selection);
    }
    if (tasks.length) await runLimited(tasks, prefetchConcurrency ?? (bounds ? 10 : 20), signal);
  }

  private allocate(size: number): number {
    // Prevent size_t truncation and make zero-length allocations unambiguous.
    if (!Number.isSafeInteger(size) || size < 0 || size > 0xffffffff) {
      throw new RangeError(`Invalid WASM allocation size: ${size}`);
    }
    const ptr = this.wasm.malloc(Math.max(1, size));
    if (ptr === 0) throw new Error(`Failed to allocate ${size} bytes of WASM memory`);
    return ptr;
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
    if (this.storage) this.wasm.free(this.storage);
    this.storage = 0;
    this.variable = null;
    this.variableSize = 0;
    this.dimensions = undefined;
    this.children = undefined;
  }
}
