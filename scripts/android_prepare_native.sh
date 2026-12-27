#!/usr/bin/env bash
# TD-149 WP 3a: puts the parts of the Android core that are NOT in git into the Gradle project (all gitignored):
#   jniLibs/<abi>/  libnode.so, libbetter_sqlite3.so (built in WP 0), libc++_shared.so (NDK r27d, the NDK libnode was built with)
#   assets/core/    dist/sidecar.mjs plus the two pure-JS packages it loads at run time (better-sqlite3 lib, noise-c.wasm)
# Run before `npx tauri android build`. Override the locations with TIDE_ANDROID_LIBS / TIDE_ANDROID_NDK_R27.
set -euo pipefail
repo=$(cd "$(dirname "$0")/.." && pwd)
app=$repo/src-tauri/gen/android/app/src/main
libs=${TIDE_ANDROID_LIBS:-/home/skins/android-build/out}
ndk=${TIDE_ANDROID_NDK_R27:-/home/skins/android-build/ndk/android-ndk-r27d}/toolchains/llvm/prebuilt/linux-x86_64/sysroot/usr/lib

missing=0
for pair in arm64:arm64-v8a:aarch64-linux-android x86_64:x86_64:x86_64-linux-android; do
  IFS=: read -r o abi tri <<<"$pair"
  for f in "$libs/$o/libnode.so" "$libs/$o/libbetter_sqlite3.so" "$ndk/$tri/libc++_shared.so"; do
    [[ -f $f ]] || { echo "MISSING $f" >&2; missing=1; }
  done
done
((missing == 0)) || { echo "android_prepare_native: native libraries not found (see WP 0 build in TD-149 section 8.4)" >&2; exit 1; }

for pair in arm64:arm64-v8a:aarch64-linux-android x86_64:x86_64:x86_64-linux-android; do
  IFS=: read -r o abi tri <<<"$pair"
  d=$app/jniLibs/$abi; mkdir -p "$d"
  cp "$libs/$o/libnode.so" "$libs/$o/libbetter_sqlite3.so" "$ndk/$tri/libc++_shared.so" "$d/"
  echo "jniLibs/$abi ready"
done

(cd "$repo" && npm run sidecar:build >/dev/null)
dst=$app/assets/core
rm -rf "$dst"; mkdir -p "$dst/node_modules/better-sqlite3"
cp "$repo/dist/sidecar.mjs" "$dst/"
cp -r "$repo/node_modules/better-sqlite3/lib" "$repo/node_modules/better-sqlite3/package.json" "$dst/node_modules/better-sqlite3/"
cp -r "$repo/node_modules/noise-c.wasm" "$dst/node_modules/"
echo "assets/core ready: $(du -sh "$dst" | cut -f1)"
