# Open-Meteo File Format TypeScript/WASM Reader

[![Build and Test](https://github.com/open-meteo/typescript-omfiles/actions/workflows/build-and-test.yml/badge.svg)](https://github.com/open-meteo/typescript-omfiles/actions/workflows/build-and-test.yml)
[![npm version](https://img.shields.io/npm/v/@openmeteo/file-reader?label=@openmeteo/file-reader)](https://www.npmjs.com/package/@openmeteo/file-reader)

> **⚠️ Notice:** This package is still under construction and not fully production ready yet. API changes may occur and some features might be incomplete.

## Overview

This project provides JavaScript/TypeScript support for reading and processing OmFile format data efficiently. OmFile format is a scientific data format optimized for meteorological data from the [Open-Meteo](https://github.com/open-meteo/om-file-format/) project.

The npm package includes a single WebAssembly build of the [Rust OM core](https://github.com/open-meteo/om-file-format-core-rs). Use `OmFileReader.create(backend)` to initialize it on demand. The runtime and its memory are internal. Browser bundlers must preserve the asset referenced by `new URL(..., import.meta.url)`.

### Migrating from the two-package distribution

The reader now ships its own WASM binary. Remove the standalone WASM dependency
if it was only used to initialize the reader. Replace `initWasm()` and direct
construction with `await OmFileReader.create(backend)`. The low-level pointer
API has no direct replacement in this package.

## Features

- Efficient reading of OmFile format data through WebAssembly
- Support for multiple data sources (local files, HTTP, in-memory, S3)
- Browser and Node.js compatibility
- TypeScript support
- High-performance data access to `.om` files

## Installation

```bash
npm install @openmeteo/file-reader
```

## Usage

### Local files and in-memory data

In Node.js, pass a file path to `FileBackend`. In a browser, pass a `File` from a file input or a `Blob`. Both environments accept `Uint8Array` and `ArrayBuffer`.

This example reads up to ten elements along each dimension of a floating-point array. Ranges use an exclusive end. Requesting every element of a large array can exhaust memory.

```typescript
import { FileBackend, OmDataType, OmFileReader } from "@openmeteo/file-reader";

const backend = new FileBackend("/path/to/your/file.om");
const reader = await OmFileReader.create(backend);
try {
  const ranges = reader.getDimensions().map((size) => ({ start: 0, end: Math.min(size, 10) }));
  const data = await reader.read({ type: OmDataType.FloatArray, ranges });
  console.log(data);
} finally {
  reader.dispose();
  await backend.close();
}
```

### Partial reads over HTTP in a browser

Use `OmHttpBackend` with a server that supports HEAD and byte ranges. `BrowserBlockCache` keys blocks by URL, so use an immutable URL for each file version. `withReader` disposes the reader after the callback completes.

```typescript
import { BrowserBlockCache, OmDataType, OmHttpBackend } from "@openmeteo/file-reader";

const cache = new BrowserBlockCache();
const http = new OmHttpBackend({ url: "https://example.com/data.om" });
const point = await http.withReader(cache, (reader) => {
  const ranges = reader.getDimensions().map(() => ({ start: 0, end: 1 }));
  return reader.read({ type: OmDataType.FloatArray, ranges });
});
console.log(point);
```

The reader fetches adjacent missing blocks together and caches each block
separately. By default, it groups up to 1 MiB (`ioSizeMax`) per request using
32 KiB blocks. Smaller blocks can reduce unused downloads for small map views
but may increase the number of requests.

For small files, `new MemoryHttpBackend({ url })` downloads the entire file into memory and works with `OmFileReader.create`.

## Development

Use Node.js 22 or newer and stable Rust. The build compiles the pinned Rust
core directly to one SIMD128 WebAssembly module for Node.js and browsers.
Users of the npm package only need a runtime with WebAssembly SIMD support.

```bash
git clone --recursive https://github.com/open-meteo/typescript-omfiles.git
cd typescript-omfiles
rustup target add wasm32-unknown-unknown
npm ci
npm run build
npm test
```

For an existing checkout, run `git submodule update --init` after pulling.
To test another core revision, check it out in `wasm/om-file-format-core`
and rerun `npm run build:wasm`. Run Cargo commands from `wasm/` so Cargo
loads the WebAssembly target and linker settings.

### Compatibility

The reader follows the corrected upstream 64-bit encoding. Older files with
a different packed lane order or FPX64 row filter can silently decode to
incorrect values. The file version does not distinguish these cases. Verify
affected files against known values and re-encode from a trusted source.

## Contributing

Contributions are welcome! Please feel free to open an Issue or to submit a Pull Request.
