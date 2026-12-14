#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../packages/file-format-wasm"
core=${OM_CORE_ROOT:-om-file-format-core}
target=wasm32-unknown-unknown

release="$core/target/$target/release"
RUSTFLAGS='-Ctarget-feature=+simd128 -Ccodegen-units=1' cargo build --frozen --release \
  --manifest-path "$core/Cargo.toml" --target-dir "$core/target" --target "$target"

mkdir -p dist ../../target
# Link the adapter as an archive to keep unrelated core ABI symbols private.
rustc --edition 2021 --target "$target" -O --crate-type staticlib -Ctarget-feature=+simd128 \
  --extern om_file_format_core="$release/libom_file_format_core.rlib" reader.rs -o ../../target/libreader.a
rustc --edition 2021 --target "$target" -O --crate-type cdylib -Cstrip=symbols -Clink-arg=--compress-relocations \
  -Ctarget-feature=+simd128 -Clink-arg=--initial-memory=16777216 -Clink-arg=--max-memory=2147483648 \
  -Clink-arg=@exports.txt -Clink-arg=../../target/libreader.a \
  allocator.rs -o dist/om_file_format.wasm
cp src/*.js dist/
cp "$core/LICENSE" dist/LICENSE.om-file-format-core
