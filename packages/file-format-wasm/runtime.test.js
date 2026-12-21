import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import createModule from "@openmeteo/file-format-wasm";

test("the standalone factory supports custom loading and independent heaps", async () => {
  const wasmBinary = await readFile(new URL("./dist/om_file_format.wasm", import.meta.url));
  let initialized = false;
  const first = await createModule({
    wasmBinary,
    onRuntimeInitialized() {
      initialized = true;
    },
  });
  assert.ok(initialized);
  const second = await createModule({ locateFile: (name) => new URL(`./dist/${name}`, import.meta.url) });
  assert.notEqual(first.HEAPU8.buffer, second.HEAPU8.buffer);
  assert.equal(first._om_trailer_size(), 24);
  const ptr = first._malloc(8);
  assert.ok(ptr);
  for (const [type, value] of [
    ["i8", -8],
    ["i16", -16],
    ["i32", -32],
    ["i64", 1n << 54n],
    ["float", 1.5],
    ["double", -2.25],
    ["*", ptr],
  ]) {
    first.setValue(ptr, value, type);
    assert.equal(first.getValue(ptr, type), value);
  }
  first._free(ptr);
  first._free(0);
});
