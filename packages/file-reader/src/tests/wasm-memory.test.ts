import { beforeAll, describe, expect, it } from "vitest";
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
  const tracked = Object.create(wasm) as WasmModule;
  tracked._malloc = (size) => {
    if (++calls === failAt) {
      if (throws) throw new Error("Injected allocation failure");
      return 0;
    }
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
  return { wasm: tracked, live, calls: () => calls };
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

  it("rejects invalid selections and cancellation before allocating or requesting input", async () => {
    const backend = new FileBackendNode(fixture);
    const tracked = trackAllocations(wasm);
    const reader = new OmFileReader(backend, tracked.wasm);
    try {
      await reader.initialize();
      const calls = tracked.calls();
      const type = OmDataType.FloatArray;
      const output = new Float32Array(25);
      for (const end of [0, 0.5, NaN, Infinity, 2 ** 53]) {
        const options = { type: OmDataType.FloatArray as const, ranges: [{ start: 0, end }, ranges[1]], output };
        await expect(reader.read(options)).rejects.toThrow("Invalid range");
        await expect(reader.readInto(options)).rejects.toThrow("Invalid range");
        await expect(reader.readPrefetch(options)).rejects.toThrow("Invalid range");
      }
      await expect(reader.read({ type, ranges: [] })).rejects.toThrow("Mismatched dimensions");
      await expect(reader.read({ type, ranges: [], signal: AbortSignal.abort() })).rejects.toThrow(/aborted/i);
      await expect(reader.readInto({ type, ranges, output: output.subarray(1) })).rejects.toThrow("too small");
      expect(tracked.calls()).toBe(calls);
    } finally {
      reader.dispose();
      await backend.close();
    }
  });

  it("only allocates and writes the selected prefix of an oversized view", async () => {
    const backend = new FileBackendNode(fixture);
    const reader = new OmFileReader(backend, wasm);
    try {
      await reader.initialize();
      const heap = wasm.HEAPU8;
      const narrow = new Uint8Array(25) as unknown as Float32Array;
      await expect(reader.readInto({ type: OmDataType.FloatArray, ranges, output: narrow })).rejects.toThrow(
        "4 bytes per element"
      );
      const storage = new Float32Array(heap.byteLength / 4 + 2).fill(-1);
      const output = storage.subarray(1, -1);
      await reader.readInto({ type: OmDataType.FloatArray, ranges, output, prefetch: false });
      expect(wasm.HEAPU8.buffer).toBe(heap.buffer);
      expect(storage[0]).toBe(-1);
      expect(output.slice(0, 25)).toEqual(expected);
      expect(storage.subarray(26).every((v) => v === -1)).toBe(true);
    } finally {
      reader.dispose();
      await backend.close();
    }
  });

  it("closes the operation on interrupted input and leaves the destination intact", async () => {
    const backend = new FileBackendNode(fixture);
    const tracked = trackAllocations(wasm);
    const reader = new OmFileReader(backend, tracked.wasm);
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

  it("defers disposal until the last pending read finishes", async () => {
    const backend = new FileBackendNode(fixture);
    const tracked = trackAllocations(wasm);
    const reader = new OmFileReader(backend, tracked.wasm);
    const gate = Promise.withResolvers<void>();
    try {
      await reader.initialize();
      const [metadata] = tracked.live;
      const original = backend.getBytes.bind(backend);
      backend.getBytes = async (offset, size) => {
        backend.getBytes = original;
        await gate.promise;
        return original(offset, size);
      };
      const options = { type: OmDataType.FloatArray, ranges, prefetch: false } as const;
      const pending = reader.read(options);
      const second = reader.read(options);
      await reader.initialize();
      reader.dispose();
      await expect(second).resolves.toEqual(expected);
      expect(tracked.live.has(metadata)).toBe(true);
      await expect(reader.initialize()).rejects.toThrow("disposed");
      await expect(reader.read(options)).rejects.toThrow("not initialized");
      gate.resolve();
      await expect(pending).resolves.toEqual(expected);
      expect(tracked.live.size).toBe(0);
    } finally {
      gate.resolve();
      reader.dispose();
      await backend.close();
    }
  });

  it("releases intermediate path components", async () => {
    const backend = new FileBackendNode(path.join(__dirname, "../../test-data/hierarchical.om"));
    const tracked = trackAllocations(wasm);
    const reader = new OmFileReader(backend, tracked.wasm);
    try {
      await reader.initialize();
      expect(tracked.live.size).toBe(1);
      const scalar = await reader.findByPath("all_types/int8_scalar");
      try {
        expect(scalar?.readScalar(OmDataType.Int8)).toBe(-8);
        expect(tracked.live.size).toBe(2);
      } finally {
        scalar?.dispose();
      }
      expect(await reader.findByPath("all_types/missing")).toBeNull();
      expect(tracked.live.size).toBe(1);
    } finally {
      reader.dispose();
      await backend.close();
    }
    expect(tracked.live.size).toBe(0);
  });

  it("shares initialization and reuses the loaded metadata", async () => {
    const backend = new FileBackendNode(fixture);
    const tracked = trackAllocations(wasm);
    const reader = new OmFileReader(backend, tracked.wasm);
    try {
      const first = reader.initialize();
      expect(reader.initialize()).toBe(first);
      await first;
      const calls = tracked.calls();
      backend.getBytes = () => Promise.reject(new Error("Unexpected reload"));
      expect(await reader.initialize()).toBe(reader);
      expect(tracked.calls()).toBe(calls);
      expect(reader.getName()).toBe("data");
    } finally {
      reader.dispose();
      await backend.close();
    }
    expect(tracked.live.size).toBe(0);
  });

  it("does not reopen a reader disposed during initialization", async () => {
    const backend = new FileBackendNode(fixture);
    const tracked = trackAllocations(wasm);
    const reader = new OmFileReader(backend, tracked.wasm);
    try {
      const pending = reader.initialize();
      reader.dispose();
      await expect(pending).rejects.toThrow("disposed");
      await expect(reader.initialize()).rejects.toThrow("disposed");
      expect(tracked.live.size).toBe(0);
    } finally {
      await backend.close();
    }
  });

  it("rejects incomplete metadata and payloads without leaking or modifying output", async () => {
    const backend = new FileBackendNode(fixture);
    const tracked = trackAllocations(wasm);
    const reader = new OmFileReader(backend, tracked.wasm);
    const original = backend.getBytes.bind(backend);
    const output = new Float32Array(25).fill(-1);
    try {
      backend.getBytes = async (offset, size) => (await original(offset, size)).subarray(1);
      await expect(reader.initialize()).rejects.toThrow("incomplete file range");
      expect(tracked.live.size).toBe(0);
      backend.getBytes = original;
      await reader.initialize();
      let reads = 0;
      backend.getBytes = async (offset, size) => {
        const data = await original(offset, size);
        return ++reads === 2 ? data.subarray(1) : data;
      };
      await expect(reader.readInto({ type: OmDataType.FloatArray, ranges, output })).rejects.toThrow(
        "incomplete file range"
      );
      expect(output.every((value) => value === -1)).toBe(true);
      expect(tracked.live.size).toBe(1);
    } finally {
      reader.dispose();
      await backend.close();
    }
    expect(tracked.live.size).toBe(0);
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
