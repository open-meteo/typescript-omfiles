import { readFile } from "node:fs/promises";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { loadBinary } = vi.hoisted(() => ({ loadBinary: vi.fn() }));

vi.mock("@openmeteo/file-format-wasm", () => ({ loadBinary }));

const bytes = await readFile(new URL("../../../file-format-wasm/dist/om_file_format.wasm", import.meta.url));

describe("WASM initialization caching", () => {
  beforeEach(() => {
    vi.resetModules();
    loadBinary.mockReset();
  });

  it("shares one initialization and completed module across callers", async () => {
    const { loadWasm } = await import("../lib/wasm");
    loadBinary.mockResolvedValue(bytes);

    const first = loadWasm();
    expect(loadWasm()).toBe(first);
    await first;
    expect(loadWasm()).toBe(first);
    expect(loadBinary).toHaveBeenCalledTimes(1);
  });

  it("shares initialization failures and allows a subsequent retry", async () => {
    const { loadWasm } = await import("../lib/wasm");
    const cause = new Error("Initialization failed");
    loadBinary.mockRejectedValueOnce(cause).mockResolvedValueOnce(bytes);

    const first = loadWasm();
    const second = loadWasm();
    const results = await Promise.allSettled([first, second]);
    expect(results[0]).toMatchObject({
      status: "rejected",
      reason: { message: "Failed to initialize WASM module", cause },
    });
    expect(results[1]).toEqual(results[0]);
    expect(loadBinary).toHaveBeenCalledTimes(1);

    const retry = loadWasm();
    expect(retry).not.toBe(first);
    expect(loadWasm()).toBe(retry);
    await retry;

    expect(loadWasm()).toBe(retry);
    expect(loadBinary).toHaveBeenCalledTimes(2);
  });
});
