import { describe, it, expect } from "vitest";
import { createWasm, getWasmModule } from "../lib/wasm";
import * as reader from "../index.node";

describe("WASM runtime", () => {
  it("loads independent instances with only reader bindings", async () => {
    expect(reader).not.toHaveProperty("getWasmModule");
    expect(await reader.initWasm()).toBeUndefined();
    const first = getWasmModule();
    const other = await createWasm();
    expect(first.bytes.buffer).not.toBe(other.bytes.buffer);
    expect(first).not.toHaveProperty("malloc");
    expect(first).not.toHaveProperty("free");
    expect(first.legacy_header_size()).toBeGreaterThan(0);
    expect(Object.keys(first).some((key) => key.startsWith("om_"))).toBe(false);
  });

  it("rejects impossible buffers and preserves records across memory growth", async () => {
    const raw = await createWasm();
    const first = raw.variable_new();
    const second = raw.variable_new();
    try {
      expect(raw.variable_buffer(first, 0xffffffff)).toBe(0);
      const ptr = raw.variable_buffer(first, 17);
      expect(ptr).toBeGreaterThan(0);
      raw.view.setBigInt64(ptr, -1234567890123456789n, true);
      const old = raw.bytes;
      expect(raw.variable_buffer(second, old.length)).toBeGreaterThan(0);
      expect(raw.bytes.buffer).not.toBe(old.buffer);
      expect(raw.view.getBigInt64(ptr, true)).toBe(-1234567890123456789n);
      raw.view.setFloat64(ptr + 8, -0, true);
      expect(raw.view.getFloat64(ptr + 8, true)).toBe(-0);
    } finally {
      raw.variable_close(second);
      raw.variable_close(first);
    }
  });
});
