#!/usr/bin/env bash
set -euo pipefail
repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
package="$repo/packages/file-format-wasm"
core=${OM_CORE_ROOT:-"$package/om-file-format-core"}
if [[ ! -f "$core/Cargo.toml" || ! -f "$core/include/om_file_format.h" ]]; then
  echo 'Run git submodule update --init or set OM_CORE_ROOT.' >&2
  exit 1
fi
build="$repo/target/wasm-typescript"
CARGO_TARGET_DIR="$build" RUSTFLAGS='-C target-feature=+simd128 -C panic=abort' \
  cargo build --frozen --release --manifest-path "$core/Cargo.toml" \
  --target wasm32-unknown-emscripten
mkdir -p "$package/dist"
cp "$core/LICENSE" "$package/dist/LICENSE.om-file-format-core"
docker run --rm --network none \
  --user "$(id -u):$(id -g)" \
  -e EM_CACHE=/tmp/om-em-cache -e ASSERTIONS="${OM_WASM_ASSERTIONS:-0}" \
  -v "$package:/package:ro" -v "$package/dist:/package/dist:rw" \
  -v "$build/wasm32-unknown-emscripten/release:/rustlib:ro" \
  -w /package "${OM_EMSDK_IMAGE:-emscripten/emsdk:4.0.12}" \
  sh -c 'cp -r /emsdk/upstream/emscripten/cache /tmp/om-em-cache && make -B all'
