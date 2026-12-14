import { describe, it, expect } from "vitest";
import create from "@openmeteo/file-format-wasm";
import { initWasm } from "../index.node";

describe("WASM runtime", () => {
  it("loads independent instances with only reader bindings", async () => {
    const first = await initWasm();
    const other = await create();
    expect(first.bytes.buffer).not.toBe(other.bytes.buffer);
    expect(first.om_header_size()).toBeGreaterThan(0);
    expect(Object.keys(first).some((key) => key.startsWith("om_decoder"))).toBe(false);
  });

  it("keeps aligned allocations and scalar views valid across growth", async () => {
    const raw = await create();
    raw.free(0);
    expect(raw.malloc(0xffffffff)).toBe(0);
    const ptr = raw.malloc(17);
    expect(ptr).toBeGreaterThan(0);
    expect(ptr % 8).toBe(0);
    raw.view.setBigInt64(ptr, -1234567890123456789n, true);
    const old = raw.bytes;
    const large = raw.malloc(old.length);
    try {
      expect(large).toBeGreaterThan(0);
      expect(raw.bytes.buffer).not.toBe(old.buffer);
      expect(raw.view.getBigInt64(ptr, true)).toBe(-1234567890123456789n);
      raw.view.setFloat64(ptr + 8, -0, true);
      expect(raw.view.getFloat64(ptr + 8, true)).toBe(-0);
    } finally {
      raw.free(large);
      raw.free(ptr);
    }
  });
});
