#!/usr/bin/env bash
# Build the deb and the rpm in a Debian 12 container, so that they run on every distribution with glibc 2.36 or newer
# (TD-176). Plain `tauri build` on a newer machine links against that machine's glibc; do not ship its result.
# Needs podman, npm ci done, and a rustup toolchain on the host (mounted, not installed again). Usage: scripts/build_linux_packages.sh
set -euo pipefail
NODE=26.11.1 # same version as .github/workflows/windows-release.yml; must match the better-sqlite3 binary (PREBUILDS.md)
IMAGE=localhost/tide-linux-build:bookworm
ROOT=$(cd "$(dirname "$0")/.." && pwd); cd "$ROOT"
GITDIR=$(git rev-parse --path-format=absolute --git-common-dir)
RUN=src-tauri/resources/runtime-node; OUT=src-tauri/target/deb12

mkdir -p "$RUN" "$OUT/cache"
T=node-v$NODE-linux-x64.tar.xz
[ -f "$OUT/cache/$T" ] || curl -fsSL -o "$OUT/cache/$T" "https://nodejs.org/dist/v$NODE/$T"
curl -fsSL "https://nodejs.org/dist/v$NODE/SHASUMS256.txt" | grep " $T\$" | (cd "$OUT/cache" && sha256sum -c -)
tar -xJf "$OUT/cache/$T" -C "$OUT/cache"
install -m 755 "$OUT/cache/node-v$NODE-linux-x64/bin/node" "$RUN/node"
install -m 644 "$OUT/cache/node-v$NODE-linux-x64/LICENSE" "$RUN/NODE_LICENSE"

podman build -q -t "$IMAGE" - <<'D'
FROM docker.io/library/debian:bookworm
RUN apt-get update && apt-get install -y --no-install-recommends build-essential ca-certificates curl file git pkg-config \
    libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev libxdo-dev libssl-dev && rm -rf /var/lib/apt/lists/*
D
CARGO=${CARGO_HOME:-$HOME/.cargo}; RUSTUP=${RUSTUP_HOME:-$HOME/.rustup}
mkdir -p "$CARGO/registry"
podman run --rm --security-opt label=disable --cpus="${TIDE_BUILD_CPUS:-2}" \
  -v "$ROOT:$ROOT" -v "$GITDIR:$GITDIR:ro" -v "$CARGO/registry:/cargo/registry" -v "$RUSTUP:$RUSTUP:ro" \
  -e CARGO_HOME=/cargo -e CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-2}" -e CARGO_TARGET_DIR="$ROOT/$OUT" -e GIT_OPTIONAL_LOCKS=0 \
  -e PATH="$(dirname "$(rustup which cargo)"):$ROOT/$OUT/cache/node-v$NODE-linux-x64/bin:/usr/bin:/bin" -w "$ROOT" "$IMAGE" bash -euc '
    git config --global --add safe.directory "*"
    npm run sidecar:build && cp dist/sidecar.mjs src-tauri/resources/sidecar.mjs
    npx tauri build --config src-tauri/tauri.linux-packages.conf.json'
ls -l "$OUT"/release/bundle/deb/*.deb "$OUT"/release/bundle/rpm/*.rpm
sha256sum "$OUT"/release/bundle/deb/*.deb "$OUT"/release/bundle/rpm/*.rpm
