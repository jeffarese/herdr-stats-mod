#!/bin/sh
# Build the sampler and fan helper and put them where the mod looks for them (mods/herdr-stats/bin).
# Herdr's macOS build is Apple Silicon only; so are the binaries this commits.
set -eu
here=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
# The binaries are committed: map build paths to neutral ones so they name nobody's home folder.
RUSTFLAGS="${RUSTFLAGS:-} --remap-path-prefix=$HOME/.cargo=/cargo --remap-path-prefix=$here=/src --remap-path-prefix=$HOME=/home" \
  cargo build --release --manifest-path "$here/sampler/Cargo.toml"
mkdir -p "$here/mods/herdr-stats/bin"
cp "$here/sampler/target/release/herdr-stats-sampler" "$here/mods/herdr-stats/bin/herdr-stats-sampler"
cp "$here/sampler/target/release/herdr-stats-fan" "$here/mods/herdr-stats/bin/herdr-stats-fan"
"$here/mods/herdr-stats/bin/herdr-stats-sampler" --version
"$here/mods/herdr-stats/bin/herdr-stats-fan" --version
