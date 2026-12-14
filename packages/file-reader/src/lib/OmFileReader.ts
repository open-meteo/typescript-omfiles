import { OmFileReaderBackend } from "./backends/OmFileReaderBackend";
import {
  OffsetSize,
  OmDataType,
  TypedArray,
  OmDataTypeToTypedArray,
  OmFileReadOptions,
  OmFileReadIntoOptions,
  Range,
  OmFilePrefetchReadOptions,
} from "./types";
import { runLimited, throwIfAborted } from "./utils";
import { WasmModule, initWasm, getWasmModule } from "./wasm";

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
  private metadataCache: Map<string, OffsetSize | null>;

  constructor(backend: OmFileReaderBackend, wasm?: WasmModule) {
    this.backend = backend;
    this.wasm = wasm ?? getWasmModule();
    this.variable = null;
    this.metadataCache = new Map();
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
      this.wasm.HEAPU8.set(trailer, ptr + 16);
      root = this.wasm.om_trailer_read(ptr + 16, ptr, ptr + 8) ? this.location(ptr) : null;
    } finally {
      this.wasm._free(ptr);
    }
    const data = root
      ? await this.getBytes(root.offset, root.size)
      : await this.getBytes(0, this.wasm.om_header_size());
    return this.loadVariable(data, root === null);
  }

  private location(ptr: number): OffsetSize {
    const view = this.wasm.read.view;
    return { offset: Number(view.getBigUint64(ptr, true)), size: Number(view.getBigUint64(ptr + 8, true)) };
  }

  private loadVariable(data: Uint8Array, legacy = false): this {
    const storage = this.allocate(16 + data.length);
    const ptr = storage + 16;
    try {
      this.wasm.HEAPU8.set(data, ptr);
      if (legacy && this.wasm.om_header_type(ptr) !== this.wasm.OM_HEADER_LEGACY) {
        throw new Error("Not a valid OM file");
      }
      if (this.wasm.om_variable_validate(ptr, BigInt(data.length)) !== this.wasm.ERROR_OK) {
        throw new Error("Invalid or truncated variable metadata");
      }
      const variable = this.wasm.om_variable_init(ptr);
      if (!variable) throw new Error("Failed to initialize variable");
      if (this.storage) this.dispose();
      this.storage = storage;
      this.variable = variable;
      this.variableSize = data.length;
      return this;
    } catch (error) {
      this.wasm._free(storage);
      throw error;
    }
  }

  // Helper method to convert C strings to JS strings
  private _getString(strPtr: number, strLen: number): string {
    const bytes = this.wasm.HEAPU8.subarray(strPtr, strPtr + strLen);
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
    const dimensionsPtr = this.wasm.om_variable_get_dimensions_ptr(this.variable);

    // Own the values so they survive WASM memory growth.
    this.dimensions = Array.from(new BigUint64Array(this.wasm.HEAPU8.buffer, dimensionsPtr, count), Number);
    return this.dimensions;
  }

  getChunkDimensions(): number[] {
    if (this.variable === null) throw new Error("Reader not initialized");

    const count = Number(this.wasm.om_variable_get_dimensions_count(this.variable));
    const chunksPtr = this.wasm.om_variable_get_chunks_ptr(this.variable);

    // Create view directly into WASM memory
    const int64View = new BigUint64Array(this.wasm.HEAPU8.buffer, chunksPtr, count);
    return Array.from(int64View, (bigIntVal) => Number(bigIntVal));
  }

  getName(): string | null {
    if (this.variable === null) throw new Error("Reader not initialized");

    const ptr = this.wasm.om_variable_get_name_ptr(this.variable, this.storage);
    const size = this.wasm.read.view.getUint16(this.storage, true);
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
    // Check cache first
    const cachedMetadata = this.metadataCache.get(name);
    if (cachedMetadata === null) {
      return null;
    }
    if (cachedMetadata) {
      return await this.initChildFromOffsetSize(cachedMetadata);
    }

    // Search through children and cache metadata
    const numChildren = this.numberOfChildren();
    for (let i = 0; i < numChildren; i++) {
      const metadata = this._getChildMetadata(i);
      if (metadata) {
        const child = await this.initChildFromOffsetSize(metadata);
        let keepChild = false;
        try {
          const childName = child.getName();
          if (childName) {
            this.metadataCache.set(childName, metadata);
            if (childName === name) {
              keepChild = true;
              return child;
            }
          }
        } finally {
          if (!keepChild) child.dispose();
        }
      }
    }
    // also remember invalid names
    this.metadataCache.set(name, null);
    return null;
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
    if (this.wasm.om_variable_get_scalar(this.variable, ptr, ptr + 8) !== this.wasm.ERROR_OK) return null;
    const view = this.wasm.read.view;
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
    const {
      type,
      ranges,
      prefetch = true,
      prefetchConcurrency = 10,
      intoSAB = false,
      ioSizeMax = BigInt(65536),
      ioSizeMerge = BigInt(2048),
      signal,
    } = options;

    // Calculate output dimensions
    const outDims = ranges.map((range) => Number(range.end - range.start));
    const totalSize = outDims.reduce((a, b) => a * b, 1);

    const output = this.allocateTypedArray(type, totalSize, intoSAB);

    await this.readInto({ type, output, ranges, ioSizeMax, ioSizeMerge, prefetch, prefetchConcurrency, signal });
    return output;
  }

  /**
   * Reads into the start of the supplied view, leaving any unused elements unchanged.
   *
   * @param options Options for reading, including:
   *   - type: The data type to read.
   *   - output: The TypedArray to read data into.
   *   - ranges: Array of dimension ranges to read.
   *   - prefetch: Whether to prefetch data (default: true).
   *   - ioSizeMax: Maximum I/O size (default: 65536).
   *   - ioSizeMerge: Merge threshold for I/O operations (default: 2048).
   */
  async readInto<T extends keyof OmDataTypeToTypedArray>(options: OmFileReadIntoOptions<T>): Promise<void> {
    const {
      type,
      output,
      ranges,
      prefetch = true,
      prefetchConcurrency = 10,
      ioSizeMax = BigInt(65536),
      ioSizeMerge = BigInt(2048),
      signal,
    } = options;

    if (this.dataType() !== type) {
      throw new Error(`Invalid data type: expected ${this.dataType()}, got ${type}`);
    }

    // JavaScript callers can supply a narrower view than the decoder writes.
    const width = arrayTypes[type].BYTES_PER_ELEMENT;
    if (output.BYTES_PER_ELEMENT !== width) {
      throw new Error(`Expected an output array with ${width} bytes per element`);
    }

    const totalElements = ranges.reduce((acc, r) => acc * Number(r.end - r.start), 1);
    if (output.length < totalElements) {
      throw new Error(`Output array is too small: needs ${totalElements} elements, has ${output.length}`);
    }

    if (prefetch && this.backend.collectPrefetchTasks) {
      await this.traverse(ranges, ioSizeMax, ioSizeMerge, signal, prefetchConcurrency);
    }
    await this.traverse(ranges, ioSizeMax, ioSizeMerge, signal, 0, output);
  }

  /** Warm the backend cache without decoding the selection. */
  async readPrefetch(options: OmFilePrefetchReadOptions): Promise<void> {
    const { ranges, prefetchConcurrency = 20, ioSizeMax = BigInt(65536), ioSizeMerge = BigInt(2048), signal } = options;
    await this.traverse(ranges, ioSizeMax, ioSizeMerge, signal, prefetchConcurrency);
  }

  private openRead(ranges: Range[], max: bigint, merge: bigint, prefetch: boolean): number {
    if (this.variable === null) throw new Error("Reader not initialized");
    const dims = this.variableDimensions();
    if (ranges.length !== dims.length) {
      throw new Error(`Mismatched dimensions: file has ${dims.length}, request has ${ranges.length}`);
    }
    const ptr = this.allocate(ranges.length * 16);
    try {
      const bounds = new BigUint64Array(this.wasm.HEAPU8.buffer, ptr, ranges.length * 2);
      for (let i = 0; i < ranges.length; i++) {
        const { start, end } = ranges[i];
        if (start < 0 || end > dims[i] || start >= end) {
          throw new Error(`Invalid range for dimension ${i}: ${JSON.stringify(ranges[i])}`);
        }
        bounds[2 * i] = BigInt(start);
        bounds[2 * i + 1] = BigInt(end);
      }
      const handle = this.wasm.read._read_open(
        this.variable,
        this.variableSize,
        ptr,
        ranges.length,
        max,
        merge,
        prefetch
      );
      if (!handle) throw new Error("Failed to allocate or initialize read operation");
      return handle;
    } finally {
      this.wasm._free(ptr);
    }
  }

  private async traverse(
    ranges: Range[],
    max: bigint,
    merge: bigint,
    signal: AbortSignal | undefined,
    concurrency: number,
    output?: TypedArray
  ): Promise<void> {
    throwIfAborted(signal);
    const read = this.wasm.read;
    const tasks: (() => Promise<void>)[] = [];
    const handle = this.openRead(ranges, max, merge, !output);
    try {
      if (!output && !this.backend.collectPrefetchTasks) return;
      for (;;) {
        const offset = read._read_next(handle);
        if (offset < -1) throw new Error(`Read failed: error code ${-2 - offset}`);
        const size = read._read_length(handle);
        const ptr = read._read_buffer(handle);
        if (offset === -1) {
          if (output) {
            const target = new Uint8Array(output.buffer, output.byteOffset, output.byteLength);
            target.set(this.wasm.HEAPU8.subarray(ptr, ptr + size));
          }
          break;
        }
        if (ptr) {
          const data = await this.getBytes(offset, size, signal);
          this.wasm.HEAPU8.set(data, ptr);
        } else {
          tasks.push(...(await this.backend.collectPrefetchTasks!(offset, size, signal)));
        }
        throwIfAborted(signal);
      }
    } finally {
      read._read_close(handle);
    }
    if (tasks.length) await runLimited(tasks, concurrency, signal);
  }

  private allocate(size: number): number {
    // Prevent size_t truncation and make zero-length allocations unambiguous.
    if (!Number.isSafeInteger(size) || size < 0 || size > 0xffffffff) {
      throw new RangeError(`Invalid WASM allocation size: ${size}`);
    }
    const ptr = this.wasm._malloc(Math.max(1, size));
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
    if (this.storage) this.wasm._free(this.storage);
    this.storage = 0;
    this.variable = null;
    this.variableSize = 0;
    this.dimensions = undefined;
    this.metadataCache.clear();
  }
}
