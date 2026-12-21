import { vi, describe, beforeAll, afterEach, it, expect, beforeEach } from "vitest";
import { initWasm } from "../lib/wasm";
import { OmFileReader } from "../lib/OmFileReader";
import path from "path";
import { runInNewContext } from "node:vm";
import { CompressionType, OmDataType, Range, TypedArray } from "../lib/types";
import { FileBackend } from "../lib/backends/FileBackend";
import { FileBackendNode } from "../lib/backends/FileBackendNode";
import { BlockCacheBackend } from "../lib/backends/BlockCacheBackend";
import { LruBlockCache } from "../lib/BlockCache";
import { OmFileReaderBackend } from "../lib/backends/OmFileReaderBackend";

describe("OmFileReader", () => {
  let reader: OmFileReader;
  let backend: OmFileReaderBackend;

  // Initialize WASM and load test file before all tests
  beforeAll(async () => {
    await initWasm();
  });

  beforeEach(() => {
    const testFilePath = path.join(__dirname, "../../test-data/read_test.om");
    backend = new FileBackendNode(testFilePath);
    reader = new OmFileReader(backend);
  });

  afterEach(async () => {
    reader.dispose();
    await backend.close();
  });

  it.each([FileBackend, FileBackendNode])("borrows a range within a supplied byte view (%#)", (Backend) => {
    const bytes = Uint8Array.of(0, 1, 2, 3, 4);
    const file = new Backend(bytes.subarray(1, 4));
    const range = file.getCachedBytes(1, 2);
    expect(range).toEqual(Uint8Array.of(2, 3));
    expect(range?.buffer).toBe(bytes.buffer);
  });

  it("reads a resident index and payload without asynchronous requests", async () => {
    const cached = BlockCacheBackend.withBigIntKeys(backend, new LruBlockCache(256), 0n);
    reader = await OmFileReader.create(cached);
    const getBytes = vi.spyOn(cached, "getBytes");
    const options = {
      type: OmDataType.FloatArray as const,
      ranges: [
        { start: 0, end: 1 },
        { start: 0, end: 5 },
      ],
    };
    expect(await reader.read(options)).toEqual(Float32Array.of(0, 1, 2, 3, 4));
    expect(getBytes).not.toHaveBeenCalled();

    vi.spyOn(cached, "getCachedBytes").mockReturnValueOnce(new Uint8Array(0));
    await expect(reader.read(options)).rejects.toThrow(/incomplete file range/);
  });

  it("allows immediate cancellation before a resident read writes the output", async () => {
    reader = await OmFileReader.create(BlockCacheBackend.withBigIntKeys(backend, new LruBlockCache(256), 0n));
    const controller = new AbortController();
    const output = Float32Array.of(-1);
    const read = reader.readInto({
      type: OmDataType.FloatArray,
      ranges: [
        { start: 0, end: 1 },
        { start: 0, end: 1 },
      ],
      output,
      signal: controller.signal,
    });
    controller.abort();
    await expect(read).rejects.toBe(controller.signal.reason);
    expect(output[0]).toBe(-1);
  });

  it("prefetches cold payloads once and skips the extra traversal on warm reads", async () => {
    const cache = new LruBlockCache(16);
    const cached = BlockCacheBackend.withBigIntKeys(backend, cache, 0n);
    reader = await OmFileReader.create(cached);
    const collect = vi.spyOn(cached, "collectPrefetchRanges");
    const prefetch = vi.spyOn(cache, "prefetch");
    const fetch = vi.spyOn(backend, "getBytes");
    const options = {
      type: OmDataType.FloatArray as const,
      ranges: [
        { start: 0, end: 5 },
        { start: 0, end: 5 },
      ],
      prefetchConcurrency: 2,
      ioSizeMax: 1n,
      ioSizeMerge: 0n,
    };
    const expected = Float32Array.from({ length: 25 }, (_, i) => i);
    expect(await reader.read(options)).toEqual(expected);
    expect(collect).toHaveBeenCalledTimes(1);
    expect(prefetch).toHaveBeenCalled();
    expect(new Set(prefetch.mock.calls.map(([key]) => key)).size).toBe(prefetch.mock.calls.length);

    fetch.mockClear();
    collect.mockClear();
    expect(await reader.read(options)).toEqual(expected);
    expect(collect).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();

    cache.clear();
    expect(await reader.read({ ...options, prefetch: false })).toEqual(expected);
    expect(collect).not.toHaveBeenCalled();
    await reader.readPrefetch(options);
    expect(collect).toHaveBeenCalledTimes(1);
  });

  it.each(["read", "readPrefetch"] as const)("limits concurrent backend requests during %s", async (mode) => {
    reader = await OmFileReader.create(BlockCacheBackend.withBigIntKeys(backend, new LruBlockCache(4), 0n));
    let active = 0,
      peak = 0;
    const getBytes = backend.getBytes.bind(backend);
    vi.spyOn(backend, "getBytes").mockImplementation(async (...args) => {
      peak = Math.max(peak, ++active);
      try {
        return await getBytes(...args);
      } finally {
        active--;
      }
    });
    const options = {
      ranges: [
        { start: 0, end: 5 },
        { start: 0, end: 5 },
      ],
      prefetchConcurrency: 2,
      ioSizeMax: 4n,
    };
    if (mode === "read") await reader.read({ ...options, type: OmDataType.FloatArray });
    else await reader.readPrefetch(options);
    expect(peak).toBe(2);
  });

  it("uses the same I/O limit for decoder reads and cache misses with and without prefetch", async () => {
    const cache = new LruBlockCache(16);
    const cached = BlockCacheBackend.withBigIntKeys(backend, cache, 0n);
    reader = await OmFileReader.create(cached);
    const fetch = vi.spyOn(backend, "getBytes");
    const options = {
      type: OmDataType.FloatArray as const,
      ranges: [
        { start: 0, end: 5 },
        { start: 0, end: 5 },
      ],
    };
    for (const ioSizeMax of [undefined, 32n, 1n]) {
      const limit = ioSizeMax ?? 1048576n;
      for (const mode of ["prefetch", "read", "direct"]) {
        cache.clear();
        fetch.mockClear();
        if (mode === "prefetch") await reader.readPrefetch({ ...options, ioSizeMax });
        else await reader.read({ ...options, ioSizeMax, prefetch: mode === "read" });
        expect(fetch).toHaveBeenCalled();
        for (const [, size] of fetch.mock.calls) expect(size).toBeLessThanOrEqual(Math.max(16, Number(limit)));
      }
    }
  });

  it("rejects truncated child metadata", async () => {
    await reader.initialize();
    await expect(reader.initChildFromOffsetSize({ offset: 0, size: 1 })).rejects.toThrow(/metadata/);
  });

  it("rejects incomplete backend reads", async () => {
    await reader.initialize();
    vi.spyOn(backend, "getBytes").mockResolvedValueOnce(new Uint8Array(0));
    await expect(
      reader.read({
        type: OmDataType.FloatArray,
        ranges: [
          { start: 0, end: 1 },
          { start: 0, end: 1 },
        ],
      })
    ).rejects.toThrow(/incomplete file range/);
  });

  it("should successfully initialize a reader", async () => {
    await expect(reader.initialize()).resolves.not.toThrow();
  });

  it("rejects invalid metadata and preserves the previous variable on a failed reload", async () => {
    const count = backend.count.bind(backend);
    backend.count = () => Promise.resolve(10);
    await expect(reader.initialize()).rejects.toThrow();
    backend.count = count;
    await reader.initialize();
    backend.getBytes = (_offset, size) => Promise.resolve(new Uint8Array(size));
    await expect(reader.initialize()).rejects.toThrow();
    expect(reader.getName()).toBe("data");
  });

  it("reads legacy metadata without a V3 trailer", async () => {
    const bytes = new Uint8Array(40);
    bytes.set([0x4f, 0x4d, 2, CompressionType.FpxXor2d]);
    const view = new DataView(bytes.buffer);
    view.setFloat32(4, 2.5, true);
    [7n, 9n, 3n, 4n].forEach((n, i) => view.setBigUint64(8 + i * 8, n, true));
    const legacy = await OmFileReader.create(new FileBackendNode(bytes));
    try {
      expect(legacy.getName()).toBeNull();
      expect(legacy.dataType()).toBe(OmDataType.FloatArray);
      expect(legacy.compression()).toBe(CompressionType.FpxXor2d);
      expect(legacy.getDimensions()).toEqual([7, 9]);
      expect(legacy.getChunkDimensions()).toEqual([3, 4]);
      expect(legacy.scaleFactor()).toBe(2.5);
      expect(legacy.addOffset()).toBe(0);
      expect(legacy.numberOfChildren()).toBe(0);
    } finally {
      legacy.dispose();
    }
  });

  it("keeps dimensions intact across name and chunk lookups", async () => {
    await reader.initialize();
    expect(reader.getDimensions()).toEqual([5, 5]);
    expect(reader.getName()).toBe("data");
    expect(reader.getChunkDimensions()).toEqual([2, 2]);
    expect(reader.getDimensions()).toEqual([5, 5]);
  });

  it("isolates cached dimensions from callers and clears them on disposal", async () => {
    await reader.initialize();
    reader.getDimensions()[0] = 1;
    expect(reader.getDimensions()).toEqual([5, 5]);
    reader.dispose();
    expect(() => reader.getDimensions()).toThrow("Reader not initialized");
  });

  // Test data type and compression
  it("should report data type and compression correctly", async () => {
    await reader.initialize();
    const dataType = reader.dataType();
    const compression = reader.compression();

    expect(dataType).toBe(OmDataType.FloatArray);
    expect(compression).toBe(CompressionType.PforDelta2dInt16);
  });

  // Test scale factor and add offset
  it("should report scale factor and add offset", async () => {
    await reader.initialize();
    const scaleFactor = reader.scaleFactor();
    const addOffset = reader.addOffset();

    expect(scaleFactor).toBe(1);
    expect(addOffset).toBe(0);
  });

  // Test number of children
  it("should report the correct number of children", async () => {
    await reader.initialize();
    const numChildren = reader.numberOfChildren();
    // Test file does not have children
    expect(numChildren).toBe(0);
  });

  const selection = {
    type: OmDataType.FloatArray as const,
    ranges: [
      { start: 0, end: 2 },
      { start: 0, end: 2 },
    ],
  };

  it("reads the selected values into a new typed array", async () => {
    await reader.initialize();
    expect(await reader.read(selection)).toStrictEqual(new Float32Array([0, 1, 5, 6]));
  });

  it("writes only the selected values into an oversized view", async () => {
    await reader.initialize();
    const storage = new Float32Array(8).fill(-1);
    await reader.readInto({ ...selection, output: storage.subarray(1, 7) });
    expect(Array.from(storage)).toEqual([-1, 0, 1, 5, 6, -1, -1, -1]);
  });

  it("checks the output array kind across realms", async () => {
    await reader.initialize();
    const wrong = new Int32Array(4) as unknown as Float32Array;
    await expect(reader.readInto({ ...selection, output: wrong })).rejects.toThrow(TypeError);
    const output = runInNewContext("new Float32Array(4)") as Float32Array;
    await reader.readInto({ ...selection, output });
    expect(Array.from(output)).toEqual([0, 1, 5, 6]);
  });

  it("should fail with invalid dimensions", async () => {
    await reader.initialize();

    const output = new Float32Array(125);
    const dimReadRange: Range[] = [
      { start: 0, end: 5 },
      { start: 0, end: 5 },
      { start: 0, end: 5 },
    ]; // Wrong number of dimensions

    await expect(reader.readInto({ type: OmDataType.FloatArray, output, ranges: dimReadRange })).rejects.toThrow();
  });

  it("rejects empty, fractional, non-finite and out-of-bounds ranges", async () => {
    await reader.initialize();
    for (const end of [0, 0.5, NaN, Infinity, 6]) {
      const ranges = [
        { start: 0, end },
        { start: 0, end: 1 },
      ];
      await expect(reader.read({ type: OmDataType.FloatArray, ranges })).rejects.toThrow(RangeError);
    }
  });

  it("should properly clean up resources", async () => {
    await reader.initialize();
    reader.dispose();

    // Attempting to use the reader after disposal should throw
    const dimReadRange: Range[] = [
      { start: 0, end: 5 },
      { start: 0, end: 5 },
    ];

    await expect(reader.read({ type: OmDataType.FloatArray, ranges: dimReadRange })).rejects.toThrow();
    await reader.initialize();
    expect(reader.getName()).toBe("data");
  });
});

describe("OmFileReader hierarchical file navigation", () => {
  let reader: OmFileReader;
  let backend: OmFileReaderBackend;

  beforeAll(async () => {
    await initWasm();
  });

  beforeEach(async () => {
    const testFilePath = path.join(__dirname, "../../test-data/hierarchical.om");
    backend = new FileBackendNode(testFilePath);
    reader = new OmFileReader(backend);
    await reader.initialize();
  });

  afterEach(async () => {
    reader.dispose();
    await backend.close();
  });

  it("indexes each child once across concurrent and unsuccessful lookups", async () => {
    const group = (await reader.getChildByName("all_types"))!;
    const reads = vi.spyOn(backend, "getBytes");
    try {
      const [a, b, c] = await Promise.all([
        group.getChildByName("int8_scalar"),
        group.getChildByName("uint8_scalar"),
        group.getChildByName("int8_scalar"),
      ]);
      a?.dispose();
      expect(c?.readScalar(OmDataType.Int8)).toBe(-8);
      expect(b?.getName()).toBe("uint8_scalar");
      b?.dispose();
      c?.dispose();
      expect(await group.getChildByName("missing")).toBeNull();
      expect(await group.getChildByName("another miss")).toBeNull();
      expect(reads).toHaveBeenCalledTimes(group.numberOfChildren());
      const [first, second] = await Promise.all([
        group.getChildByName("int8_scalar"),
        group.getChildByName("int8_scalar"),
      ]);
      expect(reads).toHaveBeenCalledTimes(group.numberOfChildren() + 1);
      first?.dispose();
      expect(second?.readScalar(OmDataType.Int8)).toBe(-8);
      second?.dispose();
    } finally {
      group.dispose();
    }
  });

  it("retries failed scans and discards pending metadata after disposal", async () => {
    const reads = vi.spyOn(backend, "getBytes").mockRejectedValueOnce(new Error("read failed"));
    const failed = [reader.getChildByName("child_0"), reader.getChildByName("child_0")];
    await Promise.all(failed.map((lookup) => expect(lookup).rejects.toThrow("read failed")));
    const child = await reader.getChildByName("child_0");
    expect(child?.getName()).toBe("child_0");
    child?.dispose();
    expect(reads).toHaveBeenCalledTimes(2);
    const pending = reader.getChildByName("missing");
    const cached = reader.getChildByName("child_0").then((child) => child?.dispose());
    reader.dispose();
    await expect(pending).rejects.toThrow("Reader changed");
    await expect(cached).rejects.toThrow("Reader changed");
    await reader.initialize();
    expect(await reader.getChildByName("missing")).toBeNull();
  });

  it("should find nodes by path", async () => {
    // Test finding at different levels
    const child_0 = await reader.findByPath("child_0");
    expect(child_0).not.toBeNull();
    expect(child_0?.getName()).toBe("child_0");

    const child_0_0 = await reader.findByPath("child_0/child_0_0");
    expect(child_0_0).not.toBeNull();
    expect(child_0_0?.getName()).toBe("child_0_0");

    const child_0_0_1 = await reader.findByPath("child_0/child_0_0/child_0_0_1");
    expect(child_0_0_1).not.toBeNull();
    expect(child_0_0_1?.getName()).toBe("child_0_0_1");

    const nonexistent = await reader.findByPath("child_0/child_0_2");
    expect(nonexistent).toBeNull();
  });

  it("should get child by name", async () => {
    const child_0 = await reader.getChildByName("child_0");
    expect(child_0).not.toBeNull();

    const child_0_1 = await child_0?.getChildByName("child_0_1");
    expect(child_0_1).not.toBeNull();

    const child_0_1_0 = await child_0_1?.getChildByName("child_0_1_0");
    expect(child_0_1_0).not.toBeNull();
    expect(child_0_1_0?.getName()).toBe("child_0_1_0");

    const nonexistent = await child_0?.getChildByName("child_0_9");
    expect(nonexistent).toBeNull();
  });

  it("should navigate and read data from leaf nodes", async () => {
    // Navigate to leaf node and read data
    const child_0_0_1 = await reader.findByPath("child_0/child_0_0/child_0_0_1");
    expect(child_0_0_1).not.toBeNull();

    // Read 2x3 slice
    const data = await child_0_0_1?.read({
      type: OmDataType.FloatArray,
      ranges: [
        { start: 0, end: 2 },
        { start: 0, end: 3 },
      ],
      intoSAB: true,
    });
    expect(data).toStrictEqual(new Float32Array([20.1, 20.2, 20.3, 21.1, 21.2, 21.3]));

    const child_0_1_1 = await reader.findByPath("child_0/child_0_1/child_0_1_1");
    expect(child_0_1_1).not.toBeNull();

    const data2 = await child_0_1_1!.read({ type: OmDataType.FloatArray, ranges: [{ start: 0, end: 2 }] });
    expect(data2).toStrictEqual(new Float32Array([1013.25, 1012.5]));
  });

  it("should read all supported array data types from all_types group", async () => {
    const arrayTests: {
      name: string;
      type: number;
      expected: TypedArray;
    }[] = [
      { name: "int8", type: OmDataType.Int8Array, expected: new Int8Array([-8, 0, 8]) },
      { name: "uint8", type: OmDataType.Uint8Array, expected: new Uint8Array([0, 8, 255]) },
      { name: "int16", type: OmDataType.Int16Array, expected: new Int16Array([-16, 0, 16]) },
      { name: "uint16", type: OmDataType.Uint16Array, expected: new Uint16Array([0, 16, 65535]) },
      { name: "int32", type: OmDataType.Int32Array, expected: new Int32Array([-32, 0, 32]) },
      { name: "uint32", type: OmDataType.Uint32Array, expected: new Uint32Array([0, 32, 4294967295]) },
      { name: "int64", type: OmDataType.Int64Array, expected: new BigInt64Array([-64n, 0n, 64n]) },
      {
        name: "uint64",
        type: OmDataType.Uint64Array,
        expected: new BigUint64Array([0n, 64n, 2n ** 64n - 1n]),
      },
      { name: "float32", type: OmDataType.FloatArray, expected: new Float32Array([-3.14, 0.0, 2.71]) },
      {
        name: "float64",
        type: OmDataType.DoubleArray,
        expected: new Float64Array([-3.1415926535, 0.0, 2.7182818284]),
      },
    ];

    const allTypesGroup = await reader.findByPath("all_types");
    expect(allTypesGroup).not.toBeNull();

    for (const { name, type, expected } of arrayTests) {
      const node = await allTypesGroup!.getChildByName(name);
      expect(node).not.toBeNull();

      const data = await node!.read({ type, ranges: [{ start: 0, end: expected.length }] });
      expect(data).toStrictEqual(expected);
    }
  });

  it("should read all supported scalar data types from all_types group", async () => {
    const scalarTests: {
      name: string;
      type: OmDataType;
      expected: number | bigint | string;
    }[] = [
      { name: "int8_scalar", type: OmDataType.Int8, expected: -8 },
      { name: "uint8_scalar", type: OmDataType.Uint8, expected: 255 },
      { name: "int16_scalar", type: OmDataType.Int16, expected: -16 },
      { name: "uint16_scalar", type: OmDataType.Uint16, expected: 65535 },
      { name: "int32_scalar", type: OmDataType.Int32, expected: -32 },
      { name: "uint32_scalar", type: OmDataType.Uint32, expected: 4294967295 },
      { name: "int64_scalar", type: OmDataType.Int64, expected: -64n },
      { name: "uint64_scalar", type: OmDataType.Uint64, expected: 18446744073709551615n }, // 2**64 - 1
      { name: "float32_scalar", type: OmDataType.Float, expected: -3.14 },
      { name: "float64_scalar", type: OmDataType.Double, expected: -3.1415926535 },
      { name: "string_scalar", type: OmDataType.String, expected: "blub" },
    ];

    const allTypesGroup = await reader.findByPath("all_types");
    expect(allTypesGroup).not.toBeNull();

    // Scalar checks
    for (const { name, type, expected } of scalarTests) {
      const node = await allTypesGroup!.getChildByName(name);
      expect(node).not.toBeNull();

      // For int64/uint64, expect BigInt, otherwise number
      const value = await node!.readScalar(type);
      if (typeof expected === "bigint") {
        expect(typeof value).toBe("bigint");
        expect(value).toBe(expected);
      } else if (typeof expected === "string") {
        expect(typeof value).toBe("string");
        expect(value).toBe(expected);
      } else {
        expect(typeof value).toBe("number");
        // For floats, allow a small epsilon due to float32/float64 precision
        if (!Number.isInteger(expected)) {
          expect(value).toBeCloseTo(expected, 6);
        } else {
          expect(value).toBe(expected);
        }
      }
    }
  });
});
