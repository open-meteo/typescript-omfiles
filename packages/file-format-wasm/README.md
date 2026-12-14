# Open-Meteo File-Format-Wasm

WebAssembly bindings for the [Open-Meteo File Format](https://github.com/open-meteo/om-file-format/).

## Overview

This package provides WebAssembly bindings to the [Rust OM core](https://github.com/open-meteo/om-file-format-core-rs), enabling efficient reading of OmFile data in web browsers and Node.js environments. It is designed to be used by the `@openmeteo/file-reader` package, but can also be used independently.

## Features

- Direct WebAssembly bindings to the Rust OM core
- High-performance data access
- ES module format
- Browser and Node.js compatibility

## Installation

```bash
npm install @openmeteo/file-format-wasm
```

## Usage

```javascript
import OmFileFormat from "@openmeteo/file-format-wasm";

// Initialize the WASM module
const module = await OmFileFormat();

// Use the raw WASM functions
const headerSize = module._om_header_size();
```

## Building from Source

Follow the [repository setup](https://github.com/open-meteo/typescript-omfiles#development)
and run `npm run build:wasm` from the repository root.

## License

This package is licensed under GPL-2.0-only. The Rust OM core is licensed under MIT.
