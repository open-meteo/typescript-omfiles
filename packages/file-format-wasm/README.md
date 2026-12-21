# @openmeteo/file-format-wasm

Low-level OM reader bindings built from the Rust OM core. Requires WebAssembly SIMD.

```js
import createModule from "@openmeteo/file-format-wasm";

const om = await createModule();
const size = om._om_header_size();
```

The factory accepts `wasmBinary`, `locateFile` and `onRuntimeInitialized`.
Each instance owns its memory. Pair each successful `_malloc` with `_free` on
the same instance. Read `HEAPU8` again after allocations that may grow memory.
The pointer-based API requires complete, validated records and correctly sized
buffers. For file access and typed array reads use `@openmeteo/file-reader`.

## License

GPL-2.0-only
