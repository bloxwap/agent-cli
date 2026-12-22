#!/bin/sh
# Download a Linux Bun binary into $RUNNER_TEMP, verify its SHA-256 digest, and print its directory.
# Usage: fetch-linux-bun.sh <x64|aarch64>
set -eu

arch=${1:-}
version=${BUN_VERSION:-1.4.4}

case "$arch" in
  x64 | amd64 | x86_64) asset=bun-linux-x64 ;;
  aarch64 | arm64) asset=bun-linux-aarch64 ;;
  *)
    echo "usage: fetch-linux-bun.sh <x64|aarch64>" >&2
    exit 2
    ;;
esac

if [ -n "${BUN_SHA256:-}" ]; then
  expected_sha256=$BUN_SHA256
elif [ "$version" = "1.4.4" ] && [ "$asset" = "bun-linux-x64" ]; then
  expected_sha256='bf8ccbfb2b0b80159e0f9a6d15c55317add8077534dbc6130a3edb52fccb395c'
elif [ "$version" = "1.4.4" ] && [ "$asset" = "bun-linux-aarch64" ]; then
  expected_sha256='baa6bb36f51d6e58561e02bbea825038a9df454f673d6d776e8bbf86f8c7850e'
else
  echo "fetch-linux-bun.sh: no pinned SHA-256 for bun-v${version}/${asset}.zip; set BUN_SHA256" >&2
  exit 1
fi

if [ -z "${RUNNER_TEMP:-}" ]; then
  echo "fetch-linux-bun.sh: RUNNER_TEMP must be set" >&2
  exit 1
fi

verify_sha256() {
  file=$1
  expected=$2
  if command -v sha256sum >/dev/null 2>&1; then
    printf '%s  %s\n' "$expected" "$file" | sha256sum -c - >/dev/null
  elif command -v shasum >/dev/null 2>&1; then
    printf '%s  %s\n' "$expected" "$file" | shasum -a 256 -c - >/dev/null
  else
    echo "fetch-linux-bun.sh: sha256sum or shasum is required for digest verification" >&2
    exit 1
  fi
}

dest="$RUNNER_TEMP/$asset"
mkdir -p "$dest"

if [ ! -x "$dest/bun" ]; then
  zip="$RUNNER_TEMP/$asset.zip"
  curl -fsSL -o "$zip" \
    "https://github.com/oven-sh/bun/releases/download/bun-v${version}/${asset}.zip"
  verify_sha256 "$zip" "$expected_sha256"
  extract="$RUNNER_TEMP/extract-$asset"
  rm -rf "$extract"
  mkdir -p "$extract"
  unzip -o "$zip" -d "$extract" >/dev/null
  if [ -f "$extract/$asset/bun" ]; then
    mv "$extract/$asset/bun" "$dest/bun"
  elif [ -f "$extract/bun" ]; then
    mv "$extract/bun" "$dest/bun"
  else
    echo "fetch-linux-bun.sh: bun executable not found in $asset.zip" >&2
    exit 1
  fi
  chmod +x "$dest/bun"
fi

printf '%s\n' "$dest"
