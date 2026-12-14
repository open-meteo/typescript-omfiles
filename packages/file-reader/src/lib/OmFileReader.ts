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

export class OmFileReader {
  private backend: OmFileReaderBackend;
  private wasm: WasmModule;
  private variable: number | null;
  private variableDataPtr: number | null;
  private metadataCache: Map<string, OffsetSize | null>;

  constructor(backend: OmFileReaderBackend, wasm?: WasmModule) {
    this.backend = backend;
    this.wasm = wasm ?? getWasmModule();
    this.variable = null;
    this.variableDataPtr = null;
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
    let variableData: Uint8Array | undefined;

    // First, try to read the trailer
    const trailerSize = this.wasm.om_trailer_size();

    const fileSize = await this.backend.count();
    if (fileSize < trailerSize) {
      throw new Error("File too small to contain trailer");
    }

    if (fileSize >= trailerSize) {
      const trailerOffset = fileSize - trailerSize;
      const trailerPtr = await this._readDataBlock(trailerOffset, trailerSize);

      let offsetPtr = 0;
      let sizePtr = 0;

      try {
        offsetPtr = this.allocate(8); // 64-bit value
        sizePtr = this.allocate(8);
        const success = this.wasm.om_trailer_read(trailerPtr, offsetPtr, sizePtr);

        if (success) {
          const offset = Number(this.wasm.getValue(offsetPtr, "i64"));
          const size = Number(this.wasm.getValue(sizePtr, "i64"));
          variableData = await this.getBytes(offset, size);
        }
      } finally {
        this.wasm._free(trailerPtr);
        this.wasm._free(offsetPtr);
        this.wasm._free(sizePtr);
      }
    }

    // Fallback to legacy header if trailer reading fails
    if (!variableData) {
      const headerSize = this.wasm.om_header_size();
      const headerData = await this.getBytes(0, headerSize);
      const headerPtr = this.allocate(headerData.length);
      try {
        this.wasm.HEAPU8.set(headerData, headerPtr);
        const headerType = this.wasm.om_header_type(headerPtr);
        if (headerType === this.wasm.OM_HEADER_LEGACY) {
          variableData = headerData;
        }
      } finally {
        this.wasm._free(headerPtr);
      }
    }

    if (!variableData) {
      throw new Error("Not a valid OM file");
    }

    // Initialize variable
    const variableDataPtr = this.allocate(variableData.length);
    try {
      this.wasm.HEAPU8.set(variableData, variableDataPtr);
      const variable = this.initVariable(variableDataPtr, variableData.length);
      this.variable = variable;
      this.variableDataPtr = variableDataPtr;
    } catch (error) {
      this.wasm._free(variableDataPtr);
      throw error;
    }

    return this;
  }

  private initVariable(ptr: number, size: number): number {
    if (this.wasm.om_variable_validate(ptr, BigInt(size)) !== this.wasm.ERROR_OK) {
      throw new Error("Invalid or truncated variable metadata");
    }
    const variable = this.wasm.om_variable_init(ptr);
    if (!variable) throw new Error("Failed to initialize variable");
    return variable;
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
    const childDataPtr = await this._readDataBlock(offsetSize.offset, offsetSize.size);

    try {
      const childReader = new OmFileReader(this.backend, this.wasm);
      const variable = this.initVariable(childDataPtr, offsetSize.size);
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
    if (child) {
      if (parts.length === 1) {
        return child;
      } else {
        return await child.navigatePath(parts.slice(1));
      }
    }
    return null;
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
    if (useSharedBuffer && typeof SharedArrayBuffer === "undefined") {
      throw new Error("SharedArrayBuffer is not available in this environment");
    }

    // Type-safe mapping of data types to their constructors and byte sizes
    const typeInfo = {
      [this.wasm.DATA_TYPE_INT8_ARRAY]: { constructor: Int8Array<ArrayBufferLike>, bytes: 1 },
      [this.wasm.DATA_TYPE_UINT8_ARRAY]: { constructor: Uint8Array<ArrayBufferLike>, bytes: 1 },
      [this.wasm.DATA_TYPE_INT16_ARRAY]: { constructor: Int16Array<ArrayBufferLike>, bytes: 2 },
      [this.wasm.DATA_TYPE_UINT16_ARRAY]: { constructor: Uint16Array<ArrayBufferLike>, bytes: 2 },
      [this.wasm.DATA_TYPE_INT32_ARRAY]: { constructor: Int32Array<ArrayBufferLike>, bytes: 4 },
      [this.wasm.DATA_TYPE_UINT32_ARRAY]: { constructor: Uint32Array<ArrayBufferLike>, bytes: 4 },
      [this.wasm.DATA_TYPE_INT64_ARRAY]: { constructor: BigInt64Array<ArrayBufferLike>, bytes: 8 },
      [this.wasm.DATA_TYPE_UINT64_ARRAY]: { constructor: BigUint64Array<ArrayBufferLike>, bytes: 8 },
      [this.wasm.DATA_TYPE_FLOAT_ARRAY]: { constructor: Float32Array<ArrayBufferLike>, bytes: 4 },
      [this.wasm.DATA_TYPE_DOUBLE_ARRAY]: { constructor: Float64Array<ArrayBufferLike>, bytes: 8 },
    } as const;

    const info = typeInfo[dataType];
    const byteLength = size * info.bytes;

    if (useSharedBuffer) {
      // In browsers, crossOriginIsolated must be true; in Node, it's undefined (so skip check)
      if (
        typeof SharedArrayBuffer === "undefined" ||
        (typeof crossOriginIsolated !== "undefined" && !crossOriginIsolated)
      ) {
        throw new Error("SharedArrayBuffer is not available in this environment");
      }
      const sharedBuffer = new SharedArrayBuffer(byteLength);
      return new info.constructor(sharedBuffer) as OmDataTypeToTypedArray[T];
    } else {
      const normalBuffer = new ArrayBuffer(byteLength);
      return new info.constructor(normalBuffer) as OmDataTypeToTypedArray[T];
    }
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
   * Reads data into an existing TypedArray with specified dimension ranges.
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

    const nDims = ranges.length;
    const fileDims = this.getDimensions();

    // Validate dimension counts
    if (fileDims.length !== nDims) {
      throw new Error(`Mismatched dimensions: file has ${fileDims.length}, request has ${nDims}`);
    }

    // Verify output size before starting
    const totalElements = ranges.reduce((acc, r) => acc * Number(r.end - r.start), 1);
    if (output.length < totalElements) {
      throw new Error(`Output array is too small: needs ${totalElements} elements, has ${output.length}`);
    }

    await this._runWithDecoder(
      ranges,
      ioSizeMax,
      ioSizeMerge,
      async (decoderPtr) => {
        if (prefetch) {
          await this.decodePrefetch(decoderPtr, prefetchConcurrency, signal);
        }
        await this.decode(decoderPtr, output, signal);
      },
      signal
    );
  }

  /**
   * Warms up the backend cache by requesting the necessary data blocks
   * without decoding them or copying them to a TypedArray.
   */
  async readPrefetch(options: OmFilePrefetchReadOptions): Promise<void> {
    const { ranges, prefetchConcurrency = 20, ioSizeMax = BigInt(65536), ioSizeMerge = BigInt(2048), signal } = options;

    await this._runWithDecoder(
      ranges,
      ioSizeMax,
      ioSizeMerge,
      async (decoderPtr) => {
        await this.decodePrefetch(decoderPtr, prefetchConcurrency, signal);
      },
      signal
    );
  }

  private async decodePrefetch(decoderPtr: number, concurrency = 10, signal?: AbortSignal): Promise<void> {
    if (!this.backend.collectPrefetchTasks) return;

    const allTasks: (() => Promise<void>)[] = [];

    await this._iterateDataBlocks(
      decoderPtr,
      async (dataReadPtr) => {
        const dataOffset = Number(this.wasm.getValue(dataReadPtr, "i64"));
        const dataCount = Number(this.wasm.getValue(dataReadPtr + 8, "i64"));

        const tasks = await this.backend.collectPrefetchTasks!(dataOffset, dataCount, signal);
        allTasks.push(...tasks);
      },
      signal
    );

    if (allTasks.length > 0) {
      await runLimited(allTasks, concurrency, signal);
    }
  }

  private async decode(decoderPtr: number, outputArray: TypedArray, signal?: AbortSignal): Promise<void> {
    const outputPtr = this.allocate(outputArray.byteLength);
    let chunkBufferPtr = 0;
    let errorPtr = 0;

    try {
      const chunkBufferSize = Number(this.wasm.om_decoder_read_buffer_size(decoderPtr));
      chunkBufferPtr = this.allocate(chunkBufferSize);
      // The core requires initialized scratch for each decode operation.
      this.wasm.HEAPU8.fill(0, chunkBufferPtr, chunkBufferPtr + chunkBufferSize);
      errorPtr = this.allocate(4);
      this.wasm.setValue(errorPtr, this.wasm.ERROR_OK, "i32");
      await this._iterateDataBlocks(
        decoderPtr,
        async (dataReadPtr) => {
          const dataOffset = Number(this.wasm.getValue(dataReadPtr, "i64"));
          const dataCount = Number(this.wasm.getValue(dataReadPtr + 8, "i64"));
          const chunkIndexPtr = dataReadPtr + 32; // offset(8), count(8), indexRange(16)

          // Get the compressed data from the backend
          const dataBlockPtr = await this._readDataBlock(dataOffset, dataCount, signal);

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

      this.copyToTypedArray(outputPtr, outputArray);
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
    if (this.variable === null) throw new Error("Reader not initialized");

    const nDims = ranges.length;
    const fileDims = this.getDimensions();

    if (fileDims.length !== nDims) {
      throw new Error(`Mismatched dimensions: file has ${fileDims.length}, request has ${nDims}`);
    }

    const outDims = ranges.map((range) => range.end - range.start);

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
        if (ranges[i].start < 0 || ranges[i].end > fileDims[i] || ranges[i].start >= ranges[i].end) {
          throw new Error(`Invalid range for dimension ${i}: ${JSON.stringify(ranges[i])}`);
        }
        this.wasm.setValue(readOffsetPtr + i * 8, BigInt(ranges[i].start), "i64");
        this.wasm.setValue(readCountPtr + i * 8, BigInt(outDims[i]), "i64");
        this.wasm.setValue(intoCubeOffsetPtr + i * 8, BigInt(0), "i64");
        this.wasm.setValue(intoCubeDimensionPtr + i * 8, BigInt(outDims[i]), "i64");
      }

      const decoderPtr = this.allocate(this.wasm.sizeof_decoder);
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
        const indexDataPtr = await this._readDataBlock(indexOffset, indexCount, signal);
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

  private async _readDataBlock(offset: number, size: number, signal?: AbortSignal): Promise<number> {
    const data = await this.getBytes(offset, size, signal);
    const ptr = this.allocate(data.length);
    try {
      this.wasm.HEAPU8.set(data, ptr);
      return ptr;
    } catch (error) {
      this.wasm._free(ptr);
      throw error;
    }
  }

  /**
   * Helper method to copy data from WASM memory to a TypedArray with the correct type
   */
  private copyToTypedArray(sourcePtr: number, targetArray: TypedArray): void {
    switch (targetArray.constructor) {
      case Float32Array:
        (targetArray as Float32Array).set(new Float32Array(this.wasm.HEAPU8.buffer, sourcePtr, targetArray.length));
        break;
      case Float64Array:
        (targetArray as Float64Array).set(new Float64Array(this.wasm.HEAPU8.buffer, sourcePtr, targetArray.length));
        break;
      case Int8Array:
        (targetArray as Int8Array).set(new Int8Array(this.wasm.HEAPU8.buffer, sourcePtr, targetArray.length));
        break;
      case Uint8Array:
        (targetArray as Uint8Array).set(new Uint8Array(this.wasm.HEAPU8.buffer, sourcePtr, targetArray.length));
        break;
      case Int16Array:
        (targetArray as Int16Array).set(new Int16Array(this.wasm.HEAPU8.buffer, sourcePtr, targetArray.length));
        break;
      case Uint16Array:
        (targetArray as Uint16Array).set(new Uint16Array(this.wasm.HEAPU8.buffer, sourcePtr, targetArray.length));
        break;
      case Int32Array:
        (targetArray as Int32Array).set(new Int32Array(this.wasm.HEAPU8.buffer, sourcePtr, targetArray.length));
        break;
      case Uint32Array:
        (targetArray as Uint32Array).set(new Uint32Array(this.wasm.HEAPU8.buffer, sourcePtr, targetArray.length));
        break;
      case BigInt64Array:
        (targetArray as BigInt64Array).set(new BigInt64Array(this.wasm.HEAPU8.buffer, sourcePtr, targetArray.length));
        break;
      case BigUint64Array:
        (targetArray as BigUint64Array).set(new BigUint64Array(this.wasm.HEAPU8.buffer, sourcePtr, targetArray.length));
        break;
      default:
        throw new Error("Unsupported TypedArray type in copyToTypedArray");
    }
  }

  // Clean up resources when done
  dispose(): void {
    if (this.variableDataPtr !== null) {
      this.wasm._free(this.variableDataPtr);
      this.variableDataPtr = null;
    }
    this.variable = null;
  }
}
