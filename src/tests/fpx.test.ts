import { expect, it, onTestFinished, vi } from "vitest";
import path from "node:path";
import { OmFileReader } from "../lib/OmFileReader";
import { FileBackendNode } from "../lib/backends/FileBackendNode";
import { OmDataType } from "../lib/types";

// Written by om-file-format c184ec6 with 5×7 chunks and a zero-byte bottom-right chunk.
const fixture = path.join(__dirname, "../../test-data/fpx-f64-17x19.om");

async function openFixture(backend = new FileBackendNode(fixture)) {
  const reader = await OmFileReader.create(backend);
  onTestFinished(async () => {
    reader.dispose();
    await backend.close();
  });
  return reader;
}

function selection(row: number, col: number, rows: number, cols: number) {
  return {
    type: OmDataType.DoubleArray as const,
    ranges: [
      { start: row, end: row + rows },
      { start: col, end: col + cols },
    ],
  };
}

it("decodes all-NaN FPX64 chunks without fetching empty ranges", async () => {
  const backend = Object.assign(new FileBackendNode(fixture), {
    collectPrefetchRanges: vi.fn().mockResolvedValue([]),
  });
  const reader = await openFixture(backend);
  const getBytes = vi.spyOn(backend, "getBytes");
  const options = selection(15, 14, 2, 5);
  await reader.readPrefetch(options);
  expect(getBytes).toHaveBeenCalledTimes(1); // Only the chunk index.
  expect(await reader.read(options)).toEqual(new Float64Array(10).fill(NaN));
  expect(getBytes).toHaveBeenCalledTimes(2);
  expect(getBytes.mock.calls.map(([, size]) => size)).not.toContain(0);
  expect(backend.collectPrefetchRanges).not.toHaveBeenCalled();
});

it.each([
  [0, 0, 17, 19],
  [3, 4, 11, 13],
])("preserves FPX64 bits from row %i, column %i", async (row, col, rows, cols) => {
  const reader = await openFixture();
  const pattern = [
    0n,
    0x8000000000000000n,
    0x7ff0000000000000n,
    0xfff0000000000000n,
    1n,
    0x000fffffffffffffn,
    0x7ff8123456789abcn,
    0xfff8543212345678n,
    0x3ff0000000000000n,
  ];
  const data = await reader.read(selection(row, col, rows, cols));
  const bits = new BigUint64Array(data.buffer, data.byteOffset, data.length);
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const index = r * cols + c;
      if (row + r >= 15 && col + c >= 14) expect(data[index]).toBeNaN();
      else expect(bits[index]).toBe(pattern[((row + r) * 19 + col + c) % pattern.length]);
    }
  }
});
