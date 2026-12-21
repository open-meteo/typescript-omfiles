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
import { DEFAULT_IO_SIZE_MAX, runLimited, throwIfAborted, validateConcurrency } from "./utils";
import { WasmModule, initWasm, getWasmModule } from "./wasm";

// The intrinsic getter works across realms and ignores custom Symbol.toStringTag values.
const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype) as object;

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

interface ChildLocation extends OffsetSize {
  pending?: Promise<Uint8Array>;
}

export class OmFileReader {
  private backend: OmFileReaderBackend;
  private wasm: WasmModule;
  // C decoders borrow the metadata they started with, even across a reload.
  private readers = { count: 0 };
  private variable: number | null;
  private variableDataPtr: number | null;
  private children?: {
    byName: Map<string, ChildLocation>;
    next: number;
    scanning?: ChildLocation;
  };

  constructor(backend: OmFileReaderBackend, wasm?: WasmModule) {
    this.backend = backend;
    this.wasm = wasm ?? getWasmModule();
    this.variable = null;
    this.variableDataPtr = null;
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

  /** Reload the root, preserving the current variable if initialization fails. */
  async initialize(): Promise<OmFileReader> {
    const trailerSize = this.wasm.om_trailer_size();
    const fileSize = await this.backend.count();
    if (fileSize < trailerSize) throw new Error("File too small to contain trailer");

    const trailer = await this._readDataBlock(fileSize - trailerSize, trailerSize);
    let offsetPtr = 0;
    let sizePtr = 0;
    let root: OffsetSize | undefined;
    try {
      offsetPtr = this.allocate(8);
      sizePtr = this.allocate(8);
      if (this.wasm.om_trailer_read(trailer, offsetPtr, sizePtr)) {
        root = {
          offset: Number(this.wasm.getValue(offsetPtr, "i64")),
          size: Number(this.wasm.getValue(sizePtr, "i64")),
        };
      }
    } finally {
      this.wasm._free(trailer);
      this.wasm._free(offsetPtr);
      this.wasm._free(sizePtr);
    }

    const variableDataPtr = root
      ? await this._readDataBlock(root.offset, root.size)
      : await this._readDataBlock(0, this.wasm.om_header_size());
    try {
      if (!root && this.wasm.om_header_type(variableDataPtr) !== this.wasm.OM_HEADER_LEGACY) {
        throw new Error("Not a valid OM file");
      }
      const variable = this.wasm.om_variable_init(variableDataPtr);
      if (!variable) throw new Error("Failed to initialize variable");
      if (this.variable !== null) this.dispose();
      this.variable = variable;
      this.variableDataPtr = variableDataPtr;
    } catch (error) {
      this.wasm._free(variableDataPtr);
      throw error;
    }

    return this;
  }

  // Helper method to convert C strings to JS strings
  private _getString(strPtr: number, strLen: number): string {
    const bytes = this.wasm.HEAPU8.subarray(strPtr, strPtr + strLen);
    return new TextDecoder("utf8").decode(bytes);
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
    if (this.variable === null) throw new Error("Reader not initialized");

    const count = Number(this.wasm.om_variable_get_dimensions_count(this.variable));
    const dimensionsPtr = this.wasm.om_variable_get_dimensions_ptr(this.variable);

    // Create view directly into WASM memory
    const int64View = new BigInt64Array(this.wasm.HEAPU8.buffer, dimensionsPtr, count);
    return Array.from(int64View, (bigIntVal) => Number(bigIntVal));
  }

  getChunkDimensions(): number[] {
    if (this.variable === null) throw new Error("Reader not initialized");

    const count = Number(this.wasm.om_variable_get_dimensions_count(this.variable));
    const chunksPtr = this.wasm.om_variable_get_chunks_ptr(this.variable);

    // Create view directly into WASM memory
    const int64View = new BigInt64Array(this.wasm.HEAPU8.buffer, chunksPtr, count);
    return Array.from(int64View, (bigIntVal) => Number(bigIntVal));
  }

  getName(): string | null {
    if (this.variable === null) throw new Error("Reader not initialized");

    // string length is i16
    const lengthPtr = this.allocate(2);
    try {
      const valuePtr = this.wasm.om_variable_get_name_ptr(this.variable, lengthPtr);
      const size = this.wasm.getValue(lengthPtr, "i16") as number;
      if (size === 0 || valuePtr === 0) return null;
      return this._getString(valuePtr, size);
    } finally {
      this.wasm._free(lengthPtr);
    }
  }

  numberOfChildren(): number {
    if (this.variable === null) throw new Error("Reader not initialized");
    return this.wasm.om_variable_get_children_count(this.variable);
  }

  async getChild(index: number): Promise<OmFileReader | null> {
    const metadata = this._getChildMetadata(index);
    return metadata ? this.initChildFromOffsetSize(metadata) : null;
  }

  /** Look up a direct child. Concurrent callers share bytes, each owning its own reader. */
  async getChildByName(name: string): Promise<OmFileReader | null> {
    const count = this.numberOfChildren();
    if (!count) return null;
    const children = (this.children ??= { next: 0, byName: new Map<string, ChildLocation>() });
    while (children === this.children) {
      let location = children.byName.get(name) ?? children.scanning;
      const scan = !location;
      if (!location) {
        if (children.next === count) return null;
        location = this._getChildMetadata(children.next) ?? undefined;
        if (!location) throw new Error("Invalid child metadata");
        children.scanning = location;
      }

      const pending = location.pending;
      let candidate: OmFileReader | undefined;
      try {
        const bytes = await (location.pending ??= this.fetchBlock(location.offset, location.size));
        if (children !== this.children) break;

        // The caller that started the scan indexes the child before waiters resume.
        if (scan) {
          candidate = this.childFromBytes(bytes, location.size);
          const found = candidate.getName();
          if (found && !children.byName.has(found)) children.byName.set(found, location);
          children.next++;
        }
        if (children.byName.get(name) === location) {
          const match = candidate ?? this.childFromBytes(bytes, location.size);
          candidate = undefined;
          return match;
        }
      } finally {
        if (!pending) location.pending = undefined;
        if (scan) children.scanning = undefined;
        candidate?.dispose();
      }
    }
    throw new Error("Reader changed during child lookup");
  }

  async initChildFromOffsetSize({ offset, size }: OffsetSize): Promise<OmFileReader> {
    return this.childFromBytes(await this.fetchBlock(offset, size), size);
  }

  private childFromBytes(bytes: Uint8Array, size: number): OmFileReader {
    const childDataPtr = this.copyBlock(bytes, size);
    try {
      const childReader = new OmFileReader(this.backend, this.wasm);
      const variable = this.wasm.om_variable_init(childDataPtr);
      if (!variable) throw new Error("Failed to initialize variable");
      childReader.variable = variable;
      childReader.variableDataPtr = childDataPtr;
      return childReader;
    } catch (error) {
      this.wasm._free(childDataPtr);
      throw error;
    }
  }

  /**
   * Get child metadata by index.
   */
  private _getChildMetadata(index: number): OffsetSize | null {
    if (this.variable === null) throw new Error("Reader not initialized");

    const offsetPtr = this.allocate(8);
    let sizePtr = 0;
    try {
      sizePtr = this.allocate(8);
      const success = this.wasm.om_variable_get_children(this.variable, index, 1, offsetPtr, sizePtr);
      if (!success) return null;
      return {
        offset: Number(this.wasm.getValue(offsetPtr, "i64")),
        size: Number(this.wasm.getValue(sizePtr, "i64")),
      };
    } finally {
      this.wasm._free(offsetPtr);
      this.wasm._free(sizePtr);
    }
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

  // Method to read scalar values
  readScalar<T>(dataType: OmDataType): T | null {
    if (this.variable === null) throw new Error("Reader not initialized");

    if (this.dataType() !== dataType.valueOf()) {
      return null;
    }

    // Allocate memory for output parameters
    const ptrPtr = this.allocate(4); // pointer to pointer
    let sizePtr = 0;

    try {
      sizePtr = this.allocate(8); // u64
      const error = this.wasm.om_variable_get_scalar(this.variable, ptrPtr, sizePtr);

      if (error !== this.wasm.ERROR_OK) {
        return null;
      }

      const dataPtr = this.wasm.getValue(ptrPtr, "*") as number;

      if (dataPtr === 0) {
        return null;
      }

      // Read data based on type
      let result: T | null;

      // TODO: Support Int64 and Uint64
      switch (dataType) {
        case OmDataType.Int8:
          result = this.wasm.getValue(dataPtr, "i8") as T;
          break;
        case OmDataType.Uint8:
          result = (this.wasm.getValue(dataPtr, "i8") & 0xff) as T;
          break;
        case OmDataType.Int16:
          result = this.wasm.getValue(dataPtr, "i16") as T;
          break;
        case OmDataType.Uint16:
          result = (this.wasm.getValue(dataPtr, "i16") & 0xffff) as T;
          break;
        case OmDataType.Int32:
          result = this.wasm.getValue(dataPtr, "i32") as T;
          break;
        case OmDataType.Uint32:
          result = (this.wasm.getValue(dataPtr, "i32") >>> 0) as T;
          break;
        case OmDataType.Int64:
          result = this.wasm.getValue(dataPtr, "i64") as T;
          break;
        case OmDataType.Uint64:
          // convert to unsigned BigInt
          {
            const val = this.wasm.getValue(dataPtr, "i64") as bigint;
            result = (val & BigInt("0xFFFFFFFFFFFFFFFF")) as T;
          }
          break;
        case OmDataType.Float:
          result = this.wasm.getValue(dataPtr, "float") as T;
          break;
        case OmDataType.Double:
          result = this.wasm.getValue(dataPtr, "double") as T;
          break;
        case OmDataType.String:
          {
            const size = Number(this.wasm.getValue(sizePtr, "i64"));
            if (size === 0) {
              return null;
            }
            result = this._getString(dataPtr, size) as T;
          }
          break;
        default:
          result = null;
      }
      return result;
    } finally {
      this.wasm._free(ptrPtr);
      this.wasm._free(sizePtr);
    }
  }

  private newIndexRead(decoderPtr: number): number {
    // Size of OmDecoder_indexRead_t
    const sizeOfRange = 16; // 8 bytes for lowerBound + 8 bytes for upperBound
    const sizeOfIndexRead = 8 + 8 + sizeOfRange * 3; // offset + count + 3 range structs

    // Allocate the memory
    const indexReadPtr = this.allocate(sizeOfIndexRead);
    try {
      this.wasm.om_decoder_init_index_read(decoderPtr, indexReadPtr);
      return indexReadPtr;
    } catch (error) {
      this.wasm._free(indexReadPtr);
      throw error;
    }
  }

  private newDataRead(indexReadPtr: number): number {
    // Size of OmDecoder_dataRead_t
    const sizeOfRange = 16; // 8 bytes for lowerBound + 8 bytes for upperBound
    const sizeOfDataRead = 8 + 8 + sizeOfRange * 3; // offset + count + 3 range structs

    // Allocate the memory
    const dataReadPtr = this.allocate(sizeOfDataRead);
    try {
      this.wasm.om_decoder_init_data_read(dataReadPtr, indexReadPtr);
      return dataReadPtr;
    } catch (error) {
      this.wasm._free(dataReadPtr);
      throw error;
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
   *   - ioSizeMax: Decoder and cache batching limit in bytes (default: 1 MiB).
   *   - ioSizeMerge: Merge threshold for I/O operations (default: 2048).
   */
  async read<T extends keyof OmDataTypeToTypedArray>(
    options: OmFileReadOptions<T>
  ): Promise<OmDataTypeToTypedArray[T]> {
    const count = this.validateSelection(options, options.type);
    const output = this.allocateTypedArray(options.type, count, options.intoSAB);
    await this.decodeSelection(options, output);
    return output;
  }

  /**
   * Reads the selected ranges into an existing typed array.
   *
   * `output` must match the requested `type` and have room for all selected values.
   * Writing starts at index 0 of the supplied view and leaves any remaining
   * elements unchanged.
   */
  async readInto<T extends keyof OmDataTypeToTypedArray>(options: OmFileReadIntoOptions<T>): Promise<void> {
    const { type, output } = options;
    const count = this.validateSelection(options, type);
    const expected = arrayTypes[type].name;
    if (Reflect.get(typedArrayPrototype, Symbol.toStringTag, output) !== expected)
      throw new TypeError(`Expected ${expected}`);
    if (output.length < count) {
      throw new Error(`Output array is too small: needs ${count} elements, has ${output.length}`);
    }
    await this.decodeSelection(options, output.subarray(0, count));
  }

  private async decodeSelection<T extends keyof OmDataTypeToTypedArray>(
    options: OmFileReadOptions<T>,
    output: TypedArray
  ): Promise<void> {
    const {
      ranges,
      prefetch = true,
      prefetchConcurrency = 10,
      ioSizeMax = BigInt(DEFAULT_IO_SIZE_MAX),
      ioSizeMerge = BigInt(2048),
      signal,
    } = options;

    await this._runWithDecoder(
      ranges,
      ioSizeMax,
      ioSizeMerge,
      async (decoderPtr) => {
        await this.decode(decoderPtr, output, Number(ioSizeMax), signal, prefetch ? prefetchConcurrency : undefined);
      },
      signal
    );
  }

  /**
   * Warms up the backend cache by requesting the necessary data blocks
   * without decoding them or copying them to a TypedArray.
   */
  async readPrefetch(options: OmFilePrefetchReadOptions): Promise<void> {
    const {
      ranges,
      prefetchConcurrency = 20,
      ioSizeMax = BigInt(DEFAULT_IO_SIZE_MAX),
      ioSizeMerge = BigInt(2048),
      signal,
    } = options;

    this.validateSelection(options);
    if (!this.backend.collectPrefetchRanges && !this.backend.collectPrefetchTasks) return;
    await this._runWithDecoder(
      ranges,
      ioSizeMax,
      ioSizeMerge,
      async (decoderPtr) => {
        await this.decodePrefetch(decoderPtr, Number(ioSizeMax), prefetchConcurrency, signal);
      },
      signal
    );
  }

  private validateSelection(
    { ranges, signal, prefetchConcurrency }: OmFilePrefetchReadOptions,
    type?: keyof OmDataTypeToTypedArray
  ): number {
    throwIfAborted(signal);
    if (prefetchConcurrency !== undefined) validateConcurrency(prefetchConcurrency);
    if (type !== undefined && this.dataType() !== type.valueOf()) {
      throw new Error(`Invalid data type: expected ${this.dataType()}, got ${type}`);
    }
    const dims = this.getDimensions();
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
    // Emscripten's default memory limit is 2 GiB. Prefetch has no output.
    if (!Number.isSafeInteger(count) || (type !== undefined && count * arrayTypes[type].BYTES_PER_ELEMENT >= 2 ** 31)) {
      throw new RangeError("Selection is too large");
    }
    return count;
  }

  private async decodePrefetch(
    decoderPtr: number,
    ioSizeMax: number,
    concurrency = 10,
    signal?: AbortSignal
  ): Promise<void> {
    if (!this.backend.collectPrefetchRanges && !this.backend.collectPrefetchTasks) return;

    const ranges: OffsetSize[] = [];
    const individualTasks: (() => Promise<void>)[] = [];
    const seen = new Set<number>();

    await this._iterateDataBlocks(
      decoderPtr,
      ioSizeMax,
      async (dataReadPtr) => {
        const dataOffset = Number(this.wasm.getValue(dataReadPtr, "i64"));
        const dataCount = Number(this.wasm.getValue(dataReadPtr + 8, "i64"));

        if (dataCount === 0) return;
        if (this.backend.collectPrefetchRanges) {
          ranges.push({ offset: dataOffset, size: dataCount });
          return;
        }
        const tasks = await this.backend.collectPrefetchTasks!(dataOffset, dataCount, signal, seen);
        for (const task of tasks) individualTasks.push(task);
      },
      signal
    );

    const allTasks =
      ranges.length && this.backend.collectPrefetchRanges
        ? await this.backend.collectPrefetchRanges(ranges, signal, ioSizeMax, concurrency)
        : individualTasks;
    if (allTasks.length > 0) {
      await runLimited(allTasks, concurrency, signal);
    }
  }

  private async decode(
    decoderPtr: number,
    outputArray: TypedArray,
    ioSizeMax: number,
    signal?: AbortSignal,
    prefetchConcurrency?: number
  ): Promise<void> {
    const outputPtr = this.allocate(outputArray.byteLength);
    let chunkBufferPtr = 0;
    let errorPtr = 0;

    try {
      const chunkBufferSize = Number(this.wasm.om_decoder_read_buffer_size(decoderPtr));
      chunkBufferPtr = this.allocate(chunkBufferSize);
      errorPtr = this.allocate(4);
      this.wasm.setValue(errorPtr, this.wasm.ERROR_OK, "i32");
      await this._iterateDataBlocks(
        decoderPtr,
        ioSizeMax,
        async (dataReadPtr) => {
          const dataOffset = Number(this.wasm.getValue(dataReadPtr, "i64"));
          const dataCount = Number(this.wasm.getValue(dataReadPtr + 8, "i64"));
          const chunkIndexPtr = dataReadPtr + 32; // offset(8), count(8), indexRange(16)

          // Index reads already go through the cache. Start a separate prefetch
          // traversal only when the first missing payload needs parallel I/O.
          if (
            dataCount > 0 &&
            prefetchConcurrency !== undefined &&
            (this.backend.collectPrefetchRanges ?? this.backend.collectPrefetchTasks) &&
            !this.backend.isCached?.(dataOffset, dataCount)
          ) {
            await this.decodePrefetch(decoderPtr, ioSizeMax, prefetchConcurrency, signal);
            prefetchConcurrency = undefined;
            throwIfAborted(signal);
          }

          // Empty chunks decode to NaNs without a backend request.
          const dataBlockPtr =
            dataCount === 0 ? 0 : await this._readDataBlock(dataOffset, dataCount, signal, ioSizeMax);

          try {
            const success = this.wasm.om_decoder_decode_chunks(
              decoderPtr,
              chunkIndexPtr,
              dataBlockPtr,
              BigInt(dataCount),
              outputPtr,
              chunkBufferPtr,
              errorPtr
            );

            if (!success) {
              throw new Error(`Decoder failed: error ${this.wasm.getValue(errorPtr, "i32")}`);
            }
          } finally {
            this.wasm._free(dataBlockPtr);
          }
        },
        signal
      );

      throwIfAborted(signal);
      const target = new Uint8Array(outputArray.buffer, outputArray.byteOffset, outputArray.byteLength);
      target.set(this.wasm.HEAPU8.subarray(outputPtr, outputPtr + target.byteLength));
    } finally {
      this.wasm._free(errorPtr);
      this.wasm._free(chunkBufferPtr);
      this.wasm._free(outputPtr);
    }
  }

  /**
   * Internal helper to set up the decoder and execute a task.
   * Handles memory allocation and cleanup for ranges and the decoder.
   */
  private async _runWithDecoder(
    ranges: Range[],
    ioSizeMax: bigint,
    ioSizeMerge: bigint,
    task: (decoderPtr: number) => Promise<void>,
    signal?: AbortSignal
  ): Promise<void> {
    throwIfAborted(signal);
    const { variableDataPtr, readers } = this;
    if (this.variable === null || variableDataPtr === null) throw new Error("Reader not initialized");

    const nDims = ranges.length;
    // Allocate memory for dimension arrays
    const readOffsetPtr = this.allocate(nDims * 8);
    let readCountPtr = 0;
    let intoCubeOffsetPtr = 0;
    let intoCubeDimensionPtr = 0;

    try {
      readCountPtr = this.allocate(nDims * 8);
      intoCubeOffsetPtr = this.allocate(nDims * 8);
      intoCubeDimensionPtr = this.allocate(nDims * 8);
      for (let i = 0; i < nDims; i++) {
        this.wasm.setValue(readOffsetPtr + i * 8, BigInt(ranges[i].start), "i64");
        this.wasm.setValue(readCountPtr + i * 8, BigInt(ranges[i].end - ranges[i].start), "i64");
        this.wasm.setValue(intoCubeOffsetPtr + i * 8, BigInt(0), "i64");
        this.wasm.setValue(intoCubeDimensionPtr + i * 8, BigInt(ranges[i].end - ranges[i].start), "i64");
      }

      const decoderPtr = this.allocate(this.wasm.sizeof_decoder);
      readers.count++;
      try {
        const error = this.wasm.om_decoder_init(
          decoderPtr,
          this.variable,
          BigInt(nDims),
          readOffsetPtr,
          readCountPtr,
          intoCubeOffsetPtr,
          intoCubeDimensionPtr,
          ioSizeMerge,
          ioSizeMax
        );

        if (error !== this.wasm.ERROR_OK) {
          throw new Error(`Decoder initialization failed: error code ${error}`);
        }

        // Run the specific work (decode or prefetch)
        await task(decoderPtr);
      } finally {
        this.wasm._free(decoderPtr);
        readers.count--;
        if (readers.count === 0 && readers !== this.readers) this.wasm._free(variableDataPtr);
      }
    } finally {
      this.wasm._free(readOffsetPtr);
      this.wasm._free(readCountPtr);
      this.wasm._free(intoCubeOffsetPtr);
      this.wasm._free(intoCubeDimensionPtr);
    }
  }

  private async _iterateDataBlocks(
    decoderPtr: number,
    ioSizeMax: number,
    callback: (dataReadPtr: number, indexDataPtr: number, indexCount: bigint) => Promise<void>,
    signal?: AbortSignal
  ): Promise<void> {
    const errorPtr = this.allocate(4);
    let indexReadPtr = 0;

    try {
      this.wasm.setValue(errorPtr, this.wasm.ERROR_OK, "i32");
      indexReadPtr = this.newIndexRead(decoderPtr);
      // Loop over index blocks
      while (this.wasm.om_decoder_next_index_read(decoderPtr, indexReadPtr)) {
        throwIfAborted(signal);
        const indexOffset = Number(this.wasm.getValue(indexReadPtr, "i64"));
        const indexCount = Number(this.wasm.getValue(indexReadPtr + 8, "i64"));

        // Get bytes for index-read
        const indexDataPtr = await this._readDataBlock(indexOffset, indexCount, signal, ioSizeMax);
        let dataReadPtr = 0;

        try {
          dataReadPtr = this.newDataRead(indexReadPtr);
          // Loop over data blocks described by this index block
          while (
            this.wasm.om_decoder_next_data_read(decoderPtr, dataReadPtr, indexDataPtr, BigInt(indexCount), errorPtr)
          ) {
            throwIfAborted(signal);
            await callback(dataReadPtr, indexDataPtr, BigInt(indexCount));
          }

          // Check for errors after the data_read loop finishes for this index block
          const error = this.wasm.getValue(errorPtr, "i32") as number;
          if (error !== this.wasm.ERROR_OK) {
            throw new Error(`Data read iteration error: ${error}`);
          }
        } finally {
          this.wasm._free(dataReadPtr);
          this.wasm._free(indexDataPtr);
        }
      }
    } finally {
      this.wasm._free(indexReadPtr);
      this.wasm._free(errorPtr);
    }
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

  private fetchBlock(offset: number, size: number, signal?: AbortSignal, ioSizeMax?: number): Promise<Uint8Array> {
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      !Number.isSafeInteger(size) ||
      size < 0 ||
      !Number.isSafeInteger(offset + size)
    ) {
      throw new RangeError("Invalid file range");
    }
    return this.backend.getBytes(offset, size, signal, ioSizeMax);
  }

  private async _readDataBlock(
    offset: number,
    size: number,
    signal?: AbortSignal,
    ioSizeMax?: number
  ): Promise<number> {
    const data = await this.fetchBlock(offset, size, signal, ioSizeMax);
    throwIfAborted(signal);
    return this.copyBlock(data, size);
  }

  private copyBlock(data: Uint8Array, size: number): number {
    if (data.byteLength !== size) throw new Error("Backend returned an incomplete file range");
    const ptr = this.allocate(data.length);
    try {
      this.wasm.HEAPU8.set(data, ptr);
      return ptr;
    } catch (error) {
      this.wasm._free(ptr);
      throw error;
    }
  }

  // Clean up resources when done
  dispose(): void {
    this.children = undefined;
    if (this.variableDataPtr !== null) {
      if (this.readers.count === 0) this.wasm._free(this.variableDataPtr);
      else this.readers = { count: 0 };
      this.variableDataPtr = null;
    }
    this.variable = null;
  }
}
