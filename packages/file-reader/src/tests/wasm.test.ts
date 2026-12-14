import { describe, it, expect } from "vitest";
import { initWasm } from "../index.node";
import { getWasmModule } from "../lib/wasm";

describe("WASM", () => {
  it("should not throw when initialized", () => {
    expect(async () => {
      await initWasm();
    }).not.toThrow();
  });

  it("should have all required WASM functions and constants", async () => {
    await initWasm();
    const wasm = getWasmModule();
    // Check required functions
    expect(typeof wasm.om_header_size).toBe("function");
    expect(typeof wasm.om_header_type).toBe("function");
    expect(typeof wasm.om_trailer_size).toBe("function");
    expect(typeof wasm.om_trailer_read).toBe("function");
    expect(typeof wasm.om_variable_init).toBe("function");
    expect(typeof wasm.om_variable_get_type).toBe("function");
    expect(typeof wasm.om_variable_get_compression).toBe("function");
    expect(typeof wasm.om_variable_get_scale_factor).toBe("function");
    expect(typeof wasm.om_variable_get_add_offset).toBe("function");
    expect(typeof wasm.om_variable_get_dimensions_count).toBe("function");
    expect(typeof wasm.om_variable_get_dimensions_ptr).toBe("function");
    expect(typeof wasm.om_variable_get_chunks_ptr).toBe("function");
    expect(typeof wasm.om_variable_get_name_ptr).toBe("function");
    expect(typeof wasm.om_variable_get_children_count).toBe("function");
    expect(typeof wasm.om_variable_get_children).toBe("function");
    expect(typeof wasm.om_variable_get_scalar).toBe("function");
    expect(typeof wasm.om_decoder_init).toBe("function");
    expect(typeof wasm.om_decoder_read_buffer_size).toBe("function");
    expect(typeof wasm.om_decoder_next_index_read).toBe("function");
    expect(typeof wasm.om_decoder_next_data_read).toBe("function");
    expect(typeof wasm.om_decoder_decode_chunks).toBe("function");

    // Check memory management functions
    expect(typeof wasm._malloc).toBe("function");
    expect(typeof wasm._free).toBe("function");
    expect(typeof wasm.setValue).toBe("function");
    expect(typeof wasm.getValue).toBe("function");

    // Check required memory views
    expect(wasm.HEAPU8).toBeInstanceOf(Uint8Array);

    // Check required constants
    expect(typeof wasm.OM_HEADER_INVALID).toBe("number");
    expect(typeof wasm.OM_HEADER_LEGACY).toBe("number");
    expect(typeof wasm.OM_HEADER_READ_TRAILER).toBe("number");
    expect(typeof wasm.ERROR_OK).toBe("number");

    // Check data type constants
    expect(typeof wasm.DATA_TYPE_INT8_ARRAY).toBe("number");
    expect(typeof wasm.DATA_TYPE_UINT8_ARRAY).toBe("number");
    expect(typeof wasm.DATA_TYPE_INT16_ARRAY).toBe("number");
    expect(typeof wasm.DATA_TYPE_UINT16_ARRAY).toBe("number");
    expect(typeof wasm.DATA_TYPE_INT32_ARRAY).toBe("number");
    expect(typeof wasm.DATA_TYPE_UINT32_ARRAY).toBe("number");
    expect(typeof wasm.DATA_TYPE_FLOAT_ARRAY).toBe("number");
    expect(typeof wasm.DATA_TYPE_DOUBLE_ARRAY).toBe("number");

    // Check that sizeof_decoder is defined
    expect(typeof wasm.sizeof_decoder).toBe("number");
    expect(wasm.sizeof_decoder).toBeGreaterThan(0);
  });
});

describe("Raw WASM module", () => {
  it("loads supplied bytes without fetching and keeps instances independent", async () => {
    const { default: create } = await import("@openmeteo/file-format-wasm");
    const { readFile } = await import("node:fs/promises");
    const bytes = await readFile(new URL("../../../file-format-wasm/dist/om_file_format.wasm", import.meta.url));
    let ready = false;
    const first = await create({
      wasmBinary: bytes,
      onRuntimeInitialized: () => {
        ready = true;
      },
      locateFile: () => {
        throw new Error("Unexpected load");
      },
    });
    expect(ready).toBe(true);
    const other = await create({ wasmBinary: bytes });
    expect(first.HEAPU8.buffer).not.toBe(other.HEAPU8.buffer);
    expect(first._om_decoder_size()).toBeGreaterThan(0);
  });

  it("keeps aligned allocations and scalar views valid across growth", async () => {
    const { default: create } = await import("@openmeteo/file-format-wasm");
    const raw = await create();
    raw._free(0);
    expect(raw._malloc(0xffffffff)).toBe(0);
    const ptr = raw._malloc(17);
    expect(ptr).toBeGreaterThan(0);
    expect(ptr % 8).toBe(0);
    raw.setValue(ptr, -1234567890123456789n, "i64");
    const old = raw.HEAPU8;
    const large = raw._malloc(old.length);
    try {
      expect(large).toBeGreaterThan(0);
      expect(raw.HEAPU8.buffer).not.toBe(old.buffer);
      expect(raw.getValue(ptr, "i64")).toBe(-1234567890123456789n);
      raw.setValue(ptr + 8, -0, "double");
      expect(raw.getValue(ptr + 8, "double")).toBe(-0);
    } finally {
      raw._free(large);
      raw._free(ptr);
    }
  });
});
