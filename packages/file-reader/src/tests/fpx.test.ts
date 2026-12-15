import { beforeAll, describe, expect, it, vi } from "vitest";
import path from "node:path";
import { initWasm, WasmModule } from "../lib/wasm";
import { OmFileReader } from "../lib/OmFileReader";
import { FileBackendNode } from "../lib/backends/FileBackendNode";
import { OmDataType } from "../lib/types";

// C-written 17×19 arrays with 5×7 chunks. The f64 fixture uses the corrected
// FPX64 row filter from open-meteo/om-file-format at c184ec6.
describe("FPX compatibility", () => {
  let wasm: WasmModule;
  beforeAll(async () => {
    wasm = await initWasm();
  });

  it("decodes all-NaN FPX64 chunks without fetching empty ranges", async () => {
    const backend = Object.assign(new FileBackendNode(path.join(__dirname, "../../test-data/fpx-f64-nan.om")), {
      collectPrefetchTasks: vi.fn().mockResolvedValue([]),
    });
    const getBytes = vi.spyOn(backend, "getBytes");
    const reader = new OmFileReader(backend, wasm);
    try {
      await reader.initialize();
      const options = {
        type: OmDataType.DoubleArray as const,
        ranges: [
          { start: 0, end: 2 },
          { start: 0, end: 3 },
        ],
      };
      await reader.readPrefetch(options);
      const values = await reader.read(options);
      expect(values).toEqual(new Float64Array(6).fill(NaN));
      expect(getBytes.mock.calls.every(([, size]) => size > 0)).toBe(true);
      expect(backend.collectPrefetchTasks).not.toHaveBeenCalled();
    } finally {
      reader.dispose();
      await backend.close();
    }
  });

  for (const precision of [32, 64]) {
    it(`preserves C FPX f${precision} bits in full and partial reads`, async () => {
      const backend = new FileBackendNode(path.join(__dirname, `../../test-data/fpx-f${precision}-17x19.om`));
      const reader = new OmFileReader(backend, wasm);
      const pattern =
        precision === 32
          ? [0n, 0x80000000n, 0x7f800000n, 0xff800000n, 1n, 0x007fffffn, 0x7fc12345n, 0xffc54321n, 0x3f800000n]
          : [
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
      try {
        await reader.initialize();
        for (const [row, rows, col, cols] of [
          [0, 17, 0, 19],
          [3, 11, 4, 13],
          [16, 1, 18, 1],
        ]) {
          const data = await reader.read({
            type: precision === 32 ? OmDataType.FloatArray : OmDataType.DoubleArray,
            ranges: [
              { start: row, end: row + rows },
              { start: col, end: col + cols },
            ],
          });
          const bits =
            precision === 32
              ? new Uint32Array(data.buffer, data.byteOffset, data.length)
              : new BigUint64Array(data.buffer, data.byteOffset, data.length);
          for (let r = 0; r < rows; r++) {
            for (let c = 0; c < cols; c++) {
              expect(BigInt(bits[r * cols + c])).toBe(pattern[((row + r) * 19 + col + c) % pattern.length]);
            }
          }
        }
      } finally {
        reader.dispose();
        await backend.close();
      }
    });
  }
});
