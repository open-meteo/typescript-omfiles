import { beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import path from "node:path";
import { initWasm, WasmModule } from "../lib/wasm";
import { OmFileReader } from "../lib/OmFileReader";
import { FileBackendNode } from "../lib/backends/FileBackendNode";
import { OmDataType } from "../lib/types";

const ranges = [
  { start: 0, end: 5 },
  { start: 0, end: 5 },
];
const expected = Float32Array.from({ length: 25 }, (_, i) => i);
const fixture = path.join(__dirname, "../../test-data/read_test.om");

// Inject failure at each allocation in a real operation, tracking owned pointers.
function trackAllocations(wasm: WasmModule, failAt = Infinity, throws = false) {
  const live = new Set<number>();
  let calls = 0;
  let bytes = 0;
  const tracked = Object.create(wasm) as WasmModule;
  tracked._malloc = (size) => {
    if (++calls === failAt) {
      if (throws) throw new Error("Injected allocation failure");
      return 0;
    }
    bytes += size;
    const ptr = wasm._malloc(size);
    if (ptr) live.add(ptr);
    return ptr;
  };
  tracked._free = (ptr) => {
    if (ptr) {
      expect(live.delete(ptr), `free of unowned pointer ${ptr}`).toBe(true);
      wasm._free(ptr);
    }
  };
  return { wasm: tracked, live, calls: () => calls, bytes: () => bytes };
}

describe("WASM memory", () => {
  let wasm: WasmModule;
  beforeAll(async () => {
    wasm = await initWasm();
  });

  it("starts at 16 MiB and decodes correctly when an allocation grows memory", async () => {
    expect(wasm.HEAPU8.byteLength).toBe(16 * 1024 * 1024);
    const backend = new FileBackendNode(fixture);
    const reader = new OmFileReader(backend, wasm);
    try {
      await reader.initialize();
      const oldHeap = wasm.HEAPU8;
      const large = wasm._malloc(oldHeap.byteLength);
      expect(large).toBeGreaterThan(0);
      wasm._free(large);
      const output = new Float32Array(25);
      await reader.readInto({ type: OmDataType.FloatArray, ranges, output, prefetch: false });
      expect(wasm.HEAPU8.buffer).not.toBe(oldHeap.buffer);
      expect(wasm.HEAPU8.byteLength).toBeGreaterThan(16 * 1024 * 1024);
      expect(output.slice(0, 25)).toEqual(expected);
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
    const reader = new OmFileReader(backend, tracked.wasm);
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

  it("allocates the same WASM memory for exact and oversized destinations", async () => {
    const { reader, tracked } = await trackedReader();
    const allocated = async (length: number) => {
      const before = tracked.bytes();
      await reader.readInto({ ...selection, output: new Float32Array(length) });
      return tracked.bytes() - before;
    };
    expect(await allocated(25)).toBe(await allocated(100));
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
      it(`cleans up ${operation.name} when malloc ${throws ? "throws" : "returns zero"}`, async () => {
        const run = async (failAt = Infinity) => {
          const tracked = trackAllocations(wasm, failAt, throws);
          const backend = new FileBackendNode(operation.file);
          const reader = new OmFileReader(backend, tracked.wasm);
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
        expect(count).toBeGreaterThan(10);
        for (let failAt = 1; failAt <= count; failAt++) await run(failAt);
        // Failures must leave the shared WASM module usable.
        await run();
      });
    }
  }
});
