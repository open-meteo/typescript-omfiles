import { readFile } from "node:fs/promises";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { loadBinary } = vi.hoisted(() => ({ loadBinary: vi.fn() }));

vi.mock("../lib/load", () => ({ loadBinary }));

const bytes = await readFile(new URL("../../dist/om_file_format.wasm", import.meta.url));

describe("WASM initialization caching", () => {
  beforeEach(() => {
    vi.resetModules();
    loadBinary.mockReset();
  });

  it("shares one initialization and completed module across callers", async () => {
    const { initWasm, getWasmModule } = await import("../lib/wasm");
    let complete!: (value: typeof bytes) => void;
    loadBinary.mockReturnValue(new Promise<typeof bytes>((resolve) => (complete = resolve)));

    expect(getWasmModule).toThrow("WASM module not initialized");
    const first = initWasm();
    const second = initWasm();
    expect(second).toBe(first);
    await vi.waitFor(() => expect(loadBinary).toHaveBeenCalledTimes(1));
    expect(getWasmModule).toThrow("WASM module not initialized");
    expect(initWasm()).toBe(first);

    complete(bytes);
    const [module, concurrentModule] = await Promise.all([first, second]);
    expect(concurrentModule).toBe(module);
    expect(getWasmModule()).toBe(module);
    expect(await initWasm()).toBe(module);
    expect(loadBinary).toHaveBeenCalledTimes(1);
  });

  it("shares initialization failures and allows a subsequent retry", async () => {
    const { initWasm, getWasmModule } = await import("../lib/wasm");
    const cause = new Error("Initialization failed");
    loadBinary.mockRejectedValueOnce(cause).mockResolvedValueOnce(bytes);

    const first = initWasm();
    const second = initWasm();
    const results = await Promise.allSettled([first, second]);
    expect(results[0]).toMatchObject({
      status: "rejected",
      reason: { message: "Failed to initialize WASM module", cause },
    });
    expect(results[1]).toEqual(results[0]);
    expect(loadBinary).toHaveBeenCalledTimes(1);
    expect(getWasmModule).toThrow("WASM module not initialized");

    const retry = initWasm();
    expect(retry).not.toBe(first);
    expect(initWasm()).toBe(retry);
    const module = await retry;
    expect(getWasmModule()).toBe(module);
    expect(await initWasm()).toBe(module);
    expect(loadBinary).toHaveBeenCalledTimes(2);
  });
});
