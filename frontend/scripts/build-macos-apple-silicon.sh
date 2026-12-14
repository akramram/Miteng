#!/bin/bash

set -euo pipefail

TARGET="aarch64-apple-darwin"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
FRONTEND_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
REPO_DIR="$(cd "$FRONTEND_DIR/.." && pwd)"

if [[ "$(uname -s)" != "Darwin" ]]; then
    echo "This build must run on macOS."
    exit 1
fi

command -v cargo >/dev/null || { echo "Rust is required."; exit 1; }
command -v pnpm >/dev/null || { echo "pnpm is required."; exit 1; }

rustup target add "$TARGET"

# llama.cpp's vendored cpp-httplib does not compile against OpenSSL 4 headers
# (X509_get_subject_name now returns const). Homebrew links OpenSSL 4 into
# /opt/homebrew, so point CMake at openssl@3 unless the caller chose a root.
# CMake caches the OpenSSL location; after changing it, delete
# target/$TARGET/release/build/llama-cpp-sys-2-*/out to reconfigure.
if [[ -z "${OPENSSL_ROOT_DIR:-}" ]] && command -v brew >/dev/null; then
    OPENSSL3_PREFIX="$(brew --prefix openssl@3 2>/dev/null || true)"
    if [[ -n "$OPENSSL3_PREFIX" && -d "$OPENSSL3_PREFIX/include" ]]; then
        export OPENSSL_ROOT_DIR="$OPENSSL3_PREFIX"
        echo "Using OpenSSL 3 from $OPENSSL_ROOT_DIR for llama.cpp."
    fi
fi

echo "Building the Apple Silicon llama-helper sidecar..."
(
    cd "$REPO_DIR"
    cargo build --release --package llama-helper --target "$TARGET" --features metal
)

mkdir -p "$FRONTEND_DIR/src-tauri/binaries"
cp \
    "$REPO_DIR/target/$TARGET/release/llama-helper" \
    "$FRONTEND_DIR/src-tauri/binaries/llama-helper-$TARGET"
chmod +x "$FRONTEND_DIR/src-tauri/binaries/llama-helper-$TARGET"

echo "Building the Apple Silicon DMG..."
(
    cd "$FRONTEND_DIR"
    pnpm exec tauri build --target "$TARGET" --bundles dmg
)

echo "Build complete."
find "$REPO_DIR/target/$TARGET/release/bundle/dmg" -maxdepth 1 -name "*.dmg" -print
