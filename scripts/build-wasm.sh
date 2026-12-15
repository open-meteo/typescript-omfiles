#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../wasm"
core=${OM_CORE_ROOT:-om-file-format-core}
target=wasm32-unknown-unknown

release="$core/target/$target/release"
# Keep the core's LLVM bitcode for full LTO when linking the reader.
RUSTFLAGS='-Ctarget-feature=+simd128 -Ccodegen-units=1 -Cembed-bitcode=yes' \
  cargo build --frozen --release --no-default-features \
  --manifest-path "$core/Cargo.toml" --target-dir "$core/target" --target "$target"

mkdir -p ../dist
rustc --edition 2021 --target "$target" -O --crate-type cdylib -Ctarget-feature=+simd128 -Clto=fat \
  -Cstrip=symbols -Clink-arg=--compress-relocations \
  -Clink-arg=--initial-memory=16777216 -Clink-arg=--max-memory=2147483648 \
  --extern om_file_format_core="$release/libom_file_format_core.rlib" reader.rs -o ../dist/om_file_format.wasm
cp "$core/LICENSE" ../dist/LICENSE.om-file-format-core
