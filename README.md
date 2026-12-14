# Open-Meteo File Format TypeScript/WASM Reader

[![Build and Test](https://github.com/open-meteo/typescript-omfiles/actions/workflows/build-and-test.yml/badge.svg)](https://github.com/open-meteo/typescript-omfiles/actions/workflows/build-and-test.yml)
[![npm version](https://img.shields.io/npm/v/@openmeteo/file-reader?label=@openmeteo/file-reader)](https://www.npmjs.com/package/@openmeteo/file-reader)
[![npm version](https://img.shields.io/npm/v/@openmeteo/file-format-wasm?label=@openmeteo/file-format-wasm)](https://www.npmjs.com/package/@openmeteo/file-format-wasm)

> **⚠️ Notice:** This package is still under construction and not fully production ready yet. API changes may occur and some features might be incomplete.

## Overview

This project provides JavaScript/TypeScript support for reading and processing OmFile format data efficiently. OmFile format is a scientific data format optimized for meteorological data from the [Open-Meteo](https://github.com/open-meteo/om-file-format/) project.

The repository is structured into two separate packages:

1. **file-format-wasm**: WebAssembly bindings for the [Rust OM core](https://github.com/open-meteo/om-file-format-core-rs)
2. **file-reader**: JavaScript/TypeScript API for working with OmFile data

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

Usage depends on the backend you want to use to access the data and the environment you are in (Node, Browser).

### Node.js: Reading from a Local File

```typescript
import { OmFileReader, FileBackend, OmDataType } from "@openmeteo/file-reader";

const backend = new FileBackend("/path/to/your/file.om");
const reader = await OmFileReader.create(backend);
// this selects all data of all dimensions
// If the array you are reading is too big, this might result in OOM
const readRanges = reader.getDimensions().map((dim) => {
  return {
    start: 0,
    end: dim,
  };
});

const data = await reader.read({ type: OmDataType.FloatArray, ranges: readRanges });
console.log(data);
```

### Browser: Reading from a File Input

```typescript
import { OmFileReader, FileBackend } from "@openmeteo/file-reader";

// Assume you have a <input type="file" id="fileInput" />
const fileInput = document.getElementById("fileInput");
fileInput.addEventListener("change", async (event) => {
  const file = event.target.files[0];
  const backend = new FileBackend(file);
  const reader = await OmFileReader.create(backend);

  // this selects all data of all dimensions
  // If the array you are reading is too big, this might result in OOM
  const readRanges = reader.getDimensions().map((dim) => {
    return {
      start: 0,
      end: dim,
    };
  });

  const data = await reader.read({ type: OmDataType.FloatArray, ranges: readRanges });
  console.log(data);
});
```

### In-Memory Data

```typescript
const buffer = new Uint8Array([...]); // Your OmFile data
const backend = new FileBackend(buffer);
const reader = await OmFileReader.create(backend);
```

### Remote HTTP File

```typescript
import { MemoryHttpBackend, OmFileReader } from "@openmeteo/file-reader";

const backend = new MemoryHttpBackend({ url: "https://example.com/data.om" });
const reader = await OmFileReader.create(backend);
```

## Development

Use Node.js 22 or newer, stable Rust and Docker. The build compiles the pinned
Rust core with SIMD128 and links the Node.js and browser modules with Emscripten.
Users of the npm packages only need a runtime with WebAssembly SIMD support.

```bash
git clone --recursive https://github.com/open-meteo/typescript-omfiles.git
cd typescript-omfiles
rustup target add wasm32-unknown-emscripten
npm ci
npm run build
npm test
```

For an existing checkout, run `git submodule update --init` after pulling.
To test a local core, set `OM_CORE_ROOT` to its absolute path.

### Compatibility

The reader follows the corrected upstream 64-bit encoding. Older files with
a different packed lane order or FPX64 row filter can silently decode to
incorrect values. The file version does not distinguish these cases. Verify
affected files against known values and re-encode from a trusted source.

## Contributing

Contributions are welcome! Please feel free to open an Issue or to submit a Pull Request.
