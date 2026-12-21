import { afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import path from "node:path";
import * as runtime from "../lib/wasm";
import type { WasmModule } from "../lib/wasm";
import { OmFileReader } from "../lib/OmFileReader";
import { FileBackendNode } from "../lib/backends/FileBackendNode";
import { BlockCacheBackend } from "../lib/backends/BlockCacheBackend";
import { LruBlockCache } from "../lib/BlockCache";
import { OmDataType } from "../lib/types";

const ranges = [
  { start: 0, end: 5 },
  { start: 0, end: 5 },
];
const expected = Float32Array.from({ length: 25 }, (_, i) => i);
const fixture = path.join(__dirname, "../../test-data/read_test.om");

// Inject failures into each allocation or handle creation at the WASM boundary.
function trackAllocations(wasm: WasmModule, failAt = Infinity, throws = false) {
  const live = new Set<number>();
  let calls = 0;
  const tracked = Object.create(wasm) as WasmModule;
  const allocate = (create: () => number, owned = true) => {
    if (++calls === failAt) {
      if (throws) throw new Error("Injected allocation failure");
      return 0;
    }
    const ptr = create();
    if (owned && ptr > 0) live.add(ptr);
    return ptr;
  };
  tracked.variable_new = () => allocate(() => wasm.variable_new());
  tracked.variable_buffer = (...args) => allocate(() => wasm.variable_buffer(...args), false);
  tracked.variable_validate = (...args) => allocate(() => wasm.variable_validate(...args), false);
  tracked.read_open = (...args) => allocate(() => wasm.read_open(...args));
  tracked.read_close = (ptr) => {
    expect(live.delete(ptr), `close of unowned read ${ptr}`).toBe(true);
    wasm.read_close(ptr);
  };
  tracked.variable_close = (ptr) => {
    expect(live.delete(ptr), `close of unowned variable ${ptr}`).toBe(true);
    wasm.variable_close(ptr);
  };
  vi.spyOn(runtime, "getWasmModule").mockReturnValue(tracked);
  return { wasm: tracked, live, calls: () => calls };
}

function growMemory(wasm: WasmModule) {
  const handle = wasm.variable_new();
  expect(handle).toBeGreaterThan(0);
  try {
    expect(wasm.variable_buffer(handle, wasm.bytes.byteLength)).toBeGreaterThan(0);
  } finally {
    wasm.variable_close(handle);
  }
}

describe("WASM memory", () => {
  let wasm: WasmModule;
  beforeAll(async () => {
    await runtime.initWasm();
    wasm = runtime.getWasmModule();
  });
  afterEach(() => vi.restoreAllMocks());

  it("starts at 16 MiB and decodes correctly when an allocation grows memory", async () => {
    expect(wasm.bytes.byteLength).toBe(16 * 1024 * 1024);
    const backend = new FileBackendNode(fixture);
    const reader = new OmFileReader(backend);
    try {
      await reader.initialize();
      const oldHeap = wasm.bytes;
      expect(reader.getDimensions()).toEqual([5, 5]);
      growMemory(wasm);
      const output = new Float32Array(25);
      await reader.readInto({ type: OmDataType.FloatArray, ranges, output, prefetch: false });
      expect(wasm.bytes.buffer).not.toBe(oldHeap.buffer);
      expect(wasm.bytes.byteLength).toBeGreaterThan(16 * 1024 * 1024);
      expect(output).toEqual(expected);
      expect(reader.getDimensions()).toEqual([5, 5]);
      expect(reader.getName()).toBe("data");
      expect(await reader.read({ type: OmDataType.FloatArray, ranges })).toEqual(expected);
    } finally {
      reader.dispose();
      await backend.close();
    }
  });

  async function trackedReader(file = fixture) {
    const backend = new FileBackendNode(file);
    const tracked = trackAllocations(wasm);
    const reader = new OmFileReader(backend);
    onTestFinished(async () => {
      reader.dispose();
      await backend.close();
      expect(tracked.live.size).toBe(0);
    });
    await reader.initialize();
    return { reader, backend, tracked };
  }

  const selection = { type: OmDataType.FloatArray, ranges, prefetch: false } as const;

  it("rejects invalid requests before allocating or fetching data", async () => {
    const { reader, backend, tracked } = await trackedReader();
    const calls = tracked.calls();
    const fetch = vi.spyOn(backend, "getBytes");
    const invalid = { ...selection, ranges: [{ start: -1, end: 1 }, ranges[1]] };
    const output = new Float32Array(25);
    await expect(reader.read(invalid)).rejects.toThrow(RangeError);
    await expect(reader.readInto({ ...invalid, output })).rejects.toThrow(RangeError);
    await expect(reader.readPrefetch(invalid)).rejects.toThrow(RangeError);
    await expect(reader.readInto({ ...selection, output: output.subarray(1) })).rejects.toThrow("too small");
    expect(tracked.calls()).toBe(calls);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("shares bounds on a cold miss and traverses a warmed selection only once", async () => {
    const source = new FileBackendNode(fixture);
    const cache = new LruBlockCache(16);
    const backend = BlockCacheBackend.withBigIntKeys(source, cache, 0n);
    const tracked = trackAllocations(wasm);
    const reader = new OmFileReader(backend);
    const options = { ranges, type: OmDataType.FloatArray } as const;
    try {
      await reader.initialize();
      const before = tracked.calls();
      expect(await reader.read(options)).toEqual(expected);
      expect(tracked.calls() - before).toBe(2); // decode and prefetch
      const warm = tracked.calls();
      expect(await reader.read(options)).toEqual(expected);
      expect(tracked.calls() - warm).toBe(1); // decode
      cache.clear();
      await reader.readPrefetch(options);
      const after = tracked.calls();
      expect(await reader.read(options)).toEqual(expected);
      expect(tracked.calls() - after).toBe(1);
    } finally {
      reader.dispose();
      await backend.close();
    }
    expect(tracked.live.size).toBe(0);
  });

  it("keeps a pending read independent of mutable options and disposal during prefetch", async () => {
    const backend = BlockCacheBackend.withBigIntKeys(new FileBackendNode(fixture), new LruBlockCache(16), 0n);
    const tracked = trackAllocations(wasm);
    const reader = new OmFileReader(backend);
    try {
      await reader.initialize();
      const selection = ranges.map((range) => ({ ...range }));
      const prefetch = vi.spyOn(backend, "collectPrefetchRanges").mockImplementationOnce(() => {
        selection[0].end = 1;
        reader.dispose();
        return Promise.resolve([]);
      });
      expect(await reader.read({ ranges: selection, type: OmDataType.FloatArray })).toEqual(expected);
      expect(prefetch).toHaveBeenCalled();
      expect(tracked.live.size).toBe(0);
    } finally {
      reader.dispose();
      await backend.close();
    }
  });

  it("restores original bounds for delayed prefetch after another read reuses the variable", async () => {
    const cache = new LruBlockCache(16);
    const backend = BlockCacheBackend.withBigIntKeys(new FileBackendNode(fixture), cache, 0n);
    const tracked = trackAllocations(wasm);
    const reader = new OmFileReader(backend);
    try {
      await reader.initialize();
      cache.clear(); // Force the first read to await the index before prefetch.
      const ends: number[] = [];
      tracked.wasm.variable_range = (handle, axis, start, end) => {
        if (axis === 0) ends.push(end);
        wasm.variable_range(handle, axis, start, end);
      };
      const selection = ranges.map((range) => ({ ...range }));
      const type = OmDataType.FloatArray;
      const full = reader.read({ type, ranges: selection });
      selection[0].end = 1;
      const row = reader.read({ type, ranges: selection, prefetch: false });
      expect(await Promise.all([full, row])).toEqual([expected, expected.slice(0, 5)]);
      expect(ends).toEqual([5, 1, 5]);
    } finally {
      reader.dispose();
      await backend.close();
    }
    expect(tracked.live.size).toBe(0);
  });

  it("preserves planning errors without treating them as handles", async () => {
    const backend = new FileBackendNode(fixture);
    const tracked = trackAllocations(wasm);
    const reader = new OmFileReader(backend);
    try {
      await reader.initialize();
      const set = tracked.wasm.variable_range.bind(tracked.wasm);
      tracked.wasm.variable_range = (handle, axis, start, end) => set(handle, axis, start, end + 1);
      await expect(reader.read({ type: OmDataType.FloatArray, ranges })).rejects.toThrow("error code 9");
      expect(tracked.live.size).toBe(1);
    } finally {
      reader.dispose();
      await backend.close();
    }
  });

  it("only allocates and writes the selected prefix of an oversized view", async () => {
    const backend = new FileBackendNode(fixture);
    const reader = new OmFileReader(backend);
    try {
      await reader.initialize();
      const heap = wasm.bytes;
      const storage = new Float32Array(heap.byteLength / 4 + 2).fill(-1);
      const output = storage.subarray(1, -1);
      await reader.readInto({ type: OmDataType.FloatArray, ranges, output, prefetch: false });
      expect(wasm.bytes.buffer).toBe(heap.buffer);
      expect(storage[0]).toBe(-1);
      expect(output.slice(0, 25)).toEqual(expected);
      expect(storage.subarray(26).every((v) => v === -1)).toBe(true);
    } finally {
      reader.dispose();
      await backend.close();
    }
  });

  it("keeps concurrent traversals independent on the same reader", async () => {
    const backend = new FileBackendNode(fixture);
    const tracked = trackAllocations(wasm);
    const reader = new OmFileReader(backend);
    try {
      await reader.initialize();
      const rows = (start: number, end: number) =>
        reader.read({
          type: OmDataType.FloatArray,
          ranges: [{ start, end }, ranges[1]],
          ioSizeMax: BigInt(1),
          ioSizeMerge: BigInt(0),
          prefetch: false,
        });
      expect(await Promise.all([rows(0, 2), rows(2, 5)])).toEqual([expected.slice(0, 10), expected.slice(10)]);
    } finally {
      reader.dispose();
      await backend.close();
    }
    expect(tracked.live.size).toBe(0);
  });

  it("owns the plan across reader disposal and memory growth during I/O", async () => {
    const backend = new FileBackendNode(fixture);
    const tracked = trackAllocations(wasm);
    const reader = new OmFileReader(backend);
    try {
      await reader.initialize();
      const original = backend.getBytes.bind(backend);
      backend.getBytes = (offset, size) => {
        backend.getBytes = original;
        reader.dispose();
        const heap = wasm.bytes;
        growMemory(wasm);
        expect(wasm.bytes.buffer).not.toBe(heap.buffer);
        return original(offset, size);
      };
      expect(await reader.read({ type: OmDataType.FloatArray, ranges, prefetch: false })).toEqual(expected);
      expect(tracked.live.size).toBe(0);
      expect(() => reader.getDimensions()).toThrow("Reader not initialized");
    } finally {
      reader.dispose();
      await backend.close();
    }
  });

  it("closes the operation on interrupted input and leaves the destination intact", async () => {
    const backend = new FileBackendNode(fixture);
    const tracked = trackAllocations(wasm);
    const reader = new OmFileReader(backend);
    try {
      await reader.initialize();
      const output = new Float32Array(25).fill(-1);
      const read = { type: OmDataType.FloatArray, ranges, output, prefetch: false } as const;
      const original = backend.getBytes.bind(backend);
      const controller = new AbortController();
      backend.getBytes = async (offset, size) => {
        controller.abort();
        return original(offset, size);
      };
      await expect(reader.readInto({ ...read, signal: controller.signal })).rejects.toThrow(/aborted/i);
      expect(output.every((v) => v === -1)).toBe(true);
      expect(tracked.live.size).toBe(1);
      backend.getBytes = original;
      await reader.readInto(read);
      expect(output).toEqual(expected);
    } finally {
      reader.dispose();
      await backend.close();
    }
    expect(tracked.live.size).toBe(0);
  });

  it.each(["initialize", "dispose"] as const)("lets pending reads finish across %s", async (action) => {
    const { reader, backend } = await trackedReader();
    const gate = Promise.withResolvers<void>();
    const original = backend.getBytes.bind(backend);
    vi.spyOn(backend, "getBytes").mockImplementationOnce(async (offset, size) => {
      await gate.promise;
      return original(offset, size);
    });
    const pending = reader.read(selection);
    const concurrent = reader.read(selection);
    await reader[action]();
    await expect(concurrent).resolves.toEqual(expected);
    gate.resolve();
    await expect(pending).resolves.toEqual(expected);
  });

  it("releases replaced metadata and intermediate path components", async () => {
    const { reader, tracked } = await trackedReader(path.join(__dirname, "../../test-data/hierarchical.om"));
    const baseline = tracked.live.size;
    await reader.initialize();
    expect(tracked.live.size).toBe(baseline);
    const scalar = await reader.findByPath("all_types/int8_scalar");
    expect(scalar).not.toBeNull();
    scalar?.dispose();
    expect(tracked.live.size).toBe(baseline);
    expect(await reader.findByPath("all_types/missing")).toBeNull();
    expect(tracked.live.size).toBe(baseline);
  });

  it("rejects short reads without leaking or modifying the destination", async () => {
    const { reader, backend } = await trackedReader();
    const output = new Float32Array(25).fill(-1);
    const original = backend.getBytes.bind(backend);
    const fetch = vi.spyOn(backend, "getBytes");
    fetch.mockImplementationOnce(async (offset, size) => (await original(offset, size)).subarray(1));
    await expect(reader.initialize()).rejects.toThrow("incomplete file range");

    // Truncate each input range in turn, regardless of index and payload ordering.
    fetch.mockClear();
    await reader.read(selection);
    const offsets = new Set(fetch.mock.calls.map(([offset]) => offset));
    for (const target of offsets) {
      fetch.mockImplementation(async (offset, size) => {
        const bytes = await original(offset, size);
        return offset === target ? bytes.subarray(1) : bytes;
      });
      await expect(reader.readInto({ ...selection, output })).rejects.toThrow("incomplete file range");
      expect(output.every((value) => value === -1)).toBe(true);
    }
  });

  const operations = [
    {
      name: "decoding",
      file: fixture,
      run: async (reader: OmFileReader) => {
        reader.getName();
        await reader.getChild(0);
        await reader.read({ type: OmDataType.FloatArray, ranges, prefetch: false });
      },
    },
    {
      name: "child navigation and scalar reads",
      file: path.join(__dirname, "../../test-data/hierarchical.om"),
      run: async (reader: OmFileReader) => {
        const group = await reader.getChildByName("all_types");
        expect(group).not.toBeNull();
        try {
          const scalar = await group!.getChildByName("int8_scalar");
          expect(scalar).not.toBeNull();
          try {
            expect(scalar!.readScalar(OmDataType.Int8)).toBe(-8);
          } finally {
            scalar?.dispose();
          }
        } finally {
          group?.dispose();
        }
      },
    },
  ];

  for (const operation of operations) {
    for (const throws of [false, true]) {
      it(`cleans up ${operation.name} when allocation ${throws ? "throws" : "returns zero"}`, async () => {
        const run = async (failAt = Infinity) => {
          const tracked = trackAllocations(wasm, failAt, throws);
          const backend = new FileBackendNode(operation.file);
          const reader = new OmFileReader(backend);
          const execute = async () => {
            await reader.initialize();
            await operation.run(reader);
          };
          try {
            if (failAt === Infinity) await execute();
            else await expect(execute()).rejects.toThrow(throws ? "Injected allocation failure" : "Failed to allocate");
          } finally {
            reader.dispose();
            await backend.close();
            expect(tracked.live.size).toBe(0);
          }
          return tracked.calls();
        };
        const count = await run();
        // Variable creation, trailer and record buffers, selection setup, read handle.
        if (operation.name === "decoding") expect(count).toBe(5);
        else expect(count).toBeGreaterThan(10);
        for (let failAt = 1; failAt <= count; failAt++) await run(failAt);
        // Failures must leave the shared WASM module usable.
        await run();
      });
    }
  }
});
