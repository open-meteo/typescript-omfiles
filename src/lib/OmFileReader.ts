import type { OmFileReaderBackend } from "./backends/OmFileReaderBackend";
import {
  OffsetSize,
  OmDataType,
  TypedArray,
  OmDataTypeToTypedArray,
  OmFileReadOptions,
  OmFileReadIntoOptions,
  OmFilePrefetchReadOptions,
} from "./types";
import { DEFAULT_IO_SIZE_MAX, runLimited, throwIfAborted, validatePositiveInteger } from "./utils";
import { loadWasm, type WasmModule } from "./wasm";

const textDecoder = new TextDecoder();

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

function validateRange(offset: number, size: number): void {
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    !Number.isSafeInteger(size) ||
    size < 0 ||
    !Number.isSafeInteger(offset + size)
  ) {
    throw new RangeError("Invalid file range");
  }
}

function exactBytes(data: Uint8Array, size: number): Uint8Array {
  if (data.byteLength !== size) throw new Error("Backend returned an incomplete file range");
  return data;
}

interface ChildLocation extends OffsetSize {
  pending?: Promise<Uint8Array>;
}

export class OmFileReader {
  readonly #wasm: WasmModule;
  #current?: { handle: number; type: number };
  private dimensions?: number[];
  private children?: {
    byName: Map<string, ChildLocation>;
    next: number;
    scanning?: ChildLocation;
  };

  private constructor(
    private readonly backend: OmFileReaderBackend,
    wasm: WasmModule
  ) {
    this.#wasm = wasm;
  }

  /** Open the root variable, loading the shared WASM runtime on first use. */
  static async create(backend: OmFileReaderBackend): Promise<OmFileReader> {
    return new OmFileReader(backend, await loadWasm()).initialize();
  }

  /** Reload the root, preserving the current variable if initialization fails. */
  async initialize(): Promise<OmFileReader> {
    const trailerSize = this.#wasm.trailer_size();
    const fileSize = await this.backend.count();
    if (fileSize < trailerSize) throw new Error("File too small to contain trailer");

    const trailer = await this.getBytes(fileSize - trailerSize, trailerSize);
    const handle = this.newVariable();
    try {
      this.copyRecord(handle, trailer);
      const ptr = this.#wasm.variable_trailer(handle);
      const root = ptr ? this.location(ptr) : { offset: 0, size: this.#wasm.legacy_header_size() };
      const data = await this.getBytes(root.offset, root.size);
      return this.installVariable(handle, data, !ptr);
    } catch (error) {
      this.#wasm.variable_close(handle);
      throw error;
    }
  }

  private location(ptr: number): OffsetSize {
    const view = this.#wasm.view;
    return { offset: Number(view.getBigUint64(ptr, true)), size: Number(view.getBigUint64(ptr + 8, true)) };
  }

  private newVariable(): number {
    const handle = this.#wasm.variable_new();
    if (!handle) throw new Error("Failed to allocate variable handle");
    return handle;
  }

  private copyRecord(handle: number, data: Uint8Array): void {
    if (data.length >= 2 ** 31) throw new RangeError("Variable metadata is too large");
    const ptr = this.#wasm.variable_buffer(handle, data.length);
    if (!ptr) throw new Error("Failed to allocate variable buffer");
    this.#wasm.bytes.set(data, ptr);
  }

  private loadVariable(data: Uint8Array): this {
    const handle = this.newVariable();
    try {
      return this.installVariable(handle, data, false);
    } catch (error) {
      this.#wasm.variable_close(handle);
      throw error;
    }
  }

  private installVariable(handle: number, data: Uint8Array, legacy: boolean): this {
    this.copyRecord(handle, data);
    const status = this.#wasm.variable_validate(handle, legacy);
    if (status === -2) throw new Error("Not a valid OM file");
    if (status < 0) throw new Error("Invalid or truncated variable metadata");
    if (!status) throw new Error("Failed to allocate variable metadata");
    const type = this.#wasm.variable_type(handle);
    this.dispose();
    this.#current = { handle, type };
    return this;
  }

  get #variable() {
    if (!this.#current) throw new Error("Reader not initialized");
    return this.#current;
  }

  private _getString(strPtr: number, strLen: number): string {
    const bytes = this.#wasm.bytes.subarray(strPtr, strPtr + strLen);
    return textDecoder.decode(bytes);
  }

  dataType(): number {
    return this.#variable.type;
  }

  compression(): number {
    return this.#wasm.variable_compression(this.#variable.handle);
  }

  scaleFactor(): number {
    return this.#wasm.variable_scale(this.#variable.handle);
  }

  addOffset(): number {
    return this.#wasm.variable_offset(this.#variable.handle);
  }

  getDimensions(): number[] {
    return this.variableDimensions().slice();
  }

  private variableDimensions(): readonly number[] {
    this.dimensions ??= this.axes(false);
    return this.dimensions;
  }

  getChunkDimensions(): number[] {
    return this.axes(true);
  }

  private axes(chunks: boolean): number[] {
    const { handle } = this.#variable;
    const length = this.#wasm.variable_rank(handle);
    return Array.from({ length }, (_, i) => this.#wasm.variable_axis(handle, i, chunks));
  }

  getName(): string | null {
    const { handle } = this.#variable;
    const length = this.#wasm.variable_name_length(handle);
    return length ? this._getString(this.#wasm.variable_name(handle), length) : null;
  }

  numberOfChildren(): number {
    return this.#wasm.variable_children(this.#variable.handle);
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
    let candidate: OmFileReader | undefined;
    try {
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
        try {
          const bytes = await (location.pending ??= this.getBytes(location.offset, location.size));
          if (children !== this.children) break;

          // The caller that started the scan indexes the child before waiters resume.
          if (!scan && children.byName.get(name) !== location) continue;
          candidate ??= new OmFileReader(this.backend, this.#wasm);
          candidate.loadVariable(bytes);
          if (scan) {
            const found = candidate.getName();
            if (found && !children.byName.has(found)) children.byName.set(found, location);
            children.next++;
          }
          if (children.byName.get(name) === location) {
            const match = candidate;
            candidate = undefined;
            return match;
          }
        } finally {
          if (!pending) location.pending = undefined;
          if (scan) children.scanning = undefined;
        }
      }
      throw new Error("Reader changed during child lookup");
    } finally {
      candidate?.dispose();
    }
  }

  async initChildFromOffsetSize(offsetSize: OffsetSize): Promise<OmFileReader> {
    const data = await this.getBytes(offsetSize.offset, offsetSize.size);
    return new OmFileReader(this.backend, this.#wasm).loadVariable(data);
  }

  private _getChildMetadata(index: number): OffsetSize | null {
    const ptr = this.#wasm.variable_child(this.#variable.handle, index);
    return ptr ? this.location(ptr) : null;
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
    const { handle, type } = this.#variable;
    if (type !== dataType.valueOf()) return null;
    const value = this.#wasm.variable_scalar(handle);
    const view = this.#wasm.view;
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
        const size = this.#wasm.variable_scalar_length(handle);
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
   *   - ioSizeMax: Decoder and cache batching limit in bytes (default: 1 MiB).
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
    await this.execute(options, output);
  }

  /** Warm the backend cache without decoding the selection. */
  async readPrefetch(options: OmFilePrefetchReadOptions): Promise<void> {
    this.validateSelection(options);
    if (this.backend.collectPrefetchRanges) await this.execute(options);
  }

  private validateSelection(
    { ranges, signal, prefetchConcurrency }: OmFilePrefetchReadOptions,
    type?: keyof OmDataTypeToTypedArray
  ): number {
    throwIfAborted(signal);
    if (prefetchConcurrency !== undefined) validatePositiveInteger(prefetchConcurrency, "Prefetch concurrency");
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
    const {
      ranges,
      ioSizeMax = BigInt(DEFAULT_IO_SIZE_MAX),
      ioSizeMerge = 2048n,
      prefetchConcurrency = output ? 10 : 20,
      signal,
    } = options;
    const read = this.#wasm;
    const variable = this.#variable;
    const io = { signal, ioSizeMax: Number(ioSizeMax), prefetchConcurrency };
    const pending: OffsetSize[] = [];
    // Another read may overwrite the variable's planning scratch during I/O.
    // Only automatic prefetch can need the same bounds again after an await.
    let warm =
      output && options.prefetch !== false && this.backend.collectPrefetchRanges
        ? ranges.map(({ start, end }) => ({ start, end }))
        : undefined;
    const selection = warm ?? ranges;
    for (let i = 0; i < selection.length; i++) {
      const { start, end } = selection[i];
      read.variable_range(this.#variable.handle, i, start, end);
    }
    const handle = read.read_open(this.#variable.handle, ioSizeMax, ioSizeMerge, !output);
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
            target.set(this.#wasm.bytes.subarray(ptr, ptr + size));
          }
          break;
        }
        if (ptr) {
          validateRange(offset, size);
          const cached = this.backend.getCachedBytes?.(offset, size);
          // Start parallel prefetch only on the first payload miss. A read owns
          // its plan and can finish even if the reader was replaced during I/O.
          if (
            !cached &&
            warm &&
            this.#current === variable &&
            read.read_is_payload(handle) &&
            !this.backend.isCached?.(offset, size)
          ) {
            await this.execute({
              ranges: warm,
              ioSizeMax,
              ioSizeMerge,
              signal,
              prefetchConcurrency,
            });
            warm = undefined;
            throwIfAborted(signal);
          }
          const data = cached ?? (await this.backend.getBytes(offset, size, signal, io.ioSizeMax));
          read.bytes.set(exactBytes(data, size), ptr);
          // Let queued aborts run between resident requests before committing output.
          if (cached && signal) await Promise.resolve();
        } else {
          if (size) pending.push({ offset, size });
        }
        throwIfAborted(signal);
      }
    } finally {
      read.read_close(handle);
    }
    if (pending.length && this.backend.collectPrefetchRanges) {
      const tasks = await this.backend.collectPrefetchRanges(pending, io);
      if (tasks.length) await runLimited(tasks, prefetchConcurrency, signal);
    }
  }

  private async getBytes(offset: number, size: number): Promise<Uint8Array> {
    validateRange(offset, size);
    return exactBytes(await this.backend.getBytes(offset, size), size);
  }

  dispose(): void {
    if (this.#current) this.#wasm.variable_close(this.#current.handle);
    this.#current = undefined;
    this.dimensions = undefined;
    this.children = undefined;
  }
}
