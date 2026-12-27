#!/usr/bin/env bash
# TD-149 WP 10: release checks for a Tide APK. Usage: check_apk.sh <apk> [expected-cert-sha256]
# One line per check (PASS/FAIL). Exit 0 only if every check passes.
set -uo pipefail
apk=${1:?usage: check_apk.sh <apk> [expected-cert-sha256]}
expect=${2:-}
sdk=${ANDROID_HOME:-$HOME/Android/Sdk}
bt=$(ls -d "$sdk"/build-tools/* | sort -V | tail -1)
ndk=${NDK_HOME:-$sdk/ndk/28.2.13676358}
objdump=$ndk/toolchains/llvm/prebuilt/linux-x86_64/bin/llvm-objdump
max_bytes=$((100 * 1024 * 1024))   # P5: arm64 APK at most 100 MB (team-chosen)
fail=0
ok()  { echo "PASS $*"; }
bad() { echo "FAIL $*"; fail=1; }
[[ -f $apk ]] || { echo "FAIL apk not found: $apk"; exit 1; }
export JAVA_HOME=${JAVA_HOME:-/usr/lib/jvm/java-21-temurin-jdk}

# 1. signature + certificate digest
if out=$("$bt/apksigner" verify --verbose --print-certs "$apk" 2>&1); then
  dig=$(sed -n 's/^Signer #1 certificate SHA-256 digest: //p' <<<"$out" | head -1)
  ok "signature verifies; cert SHA-256 $dig"
  if [[ -n $expect ]]; then
    e=$(tr -d ': ' <<<"$expect" | tr 'A-F' 'a-f')
    [[ $e == "$dig" ]] && ok "cert digest equals expected" || bad "cert digest $dig != expected $e"
  fi
else
  bad "signature: $(grep -E "^(ERROR|DOES NOT)" <<<"$out" | head -1)"
fi

# 2. 16 KB zip alignment
if out=$("$bt/zipalign" -c -P 16 -v 4 "$apk" 2>&1) && grep -q "Verification successful" <<<"$out"; then
  ok "zipalign -P 16: Verification successful"
else bad "zipalign -P 16: $(tail -1 <<<"$out")"; fi

# 3. every LOAD segment of every arm64 .so has align 2**14 (or more)
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
unzip -q -o "$apk" 'lib/arm64-v8a/*.so' -d "$tmp" 2>/dev/null
shopt -s nullglob; libs=("$tmp"/lib/arm64-v8a/*.so)
((${#libs[@]})) || bad "no arm64-v8a .so in apk"
for so in "${libs[@]}"; do
  n=$(basename "$so"); bits=$("$objdump" -p "$so" | awk '$1=="LOAD"{for(i=1;i<=NF;i++) if($i=="align"){split($(i+1),a,"\\*\\*"); print a[2]}}')
  low=0; for b in $bits; do ((b < 14)) && low=1; done
  if [[ -n $bits && $low == 0 ]]; then ok "ALIGNED $n"; else bad "NOT ALIGNED $n (LOAD align exponents: $(tr '\n' ' ' <<<"$bits"))"; fi
done

# 4. sha256 + size gate
echo "INFO sha256 $(sha256sum "$apk" | cut -d' ' -f1)"
sz=$(stat -c %s "$apk")
((sz <= max_bytes)) && ok "size $sz bytes <= $max_bytes" || bad "size $sz bytes > $max_bytes"

((fail == 0)) && echo "RESULT ok" || echo "RESULT FAILED"
exit $fail
