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
# Use Rust's bundled linker and preserve the wasm32 target's stack layout.
"$(rustc --print target-libdir)/../bin/rust-lld" -flavor wasm --no-entry --strip-all --compress-relocations \
  -z stack-size=1048576 --stack-first --initial-memory=16777216 --max-memory=2147483648 @exports.txt ../../target/libreader.a -o dist/om_file_format.wasm
cp src/*.js dist/
cp "$core/LICENSE" dist/LICENSE.om-file-format-core
