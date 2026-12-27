#!/usr/bin/env bash
# TD-149 WP 5: proves a restore, a device transfer or a clone cannot silently duplicate a Tide identity.
# EMULATOR ONLY (emulator-5554): it wipes the debug app's data, installs APKs and touches the backup manager.
# Prints one line per case (OK a / OK b / OK c / OK reinstall / OK bmgr); exit 0 only if all five pass.
# Needs: the x86_64 debug APKs (npx tauri android build --debug --target x86_64 --apk and
# ./gradlew :app:assembleUniversalDebugAndroidTest ...), jq, node. Case (c) runs the desktop core on this host
# (scripts/android/clone_peer.mjs) as a real peer; the emulator reaches it at 10.0.2.2 over real Noise TCP.
set -uo pipefail
SER=emulator-5554
[[ ${ANDROID_SERIAL:-$SER} == "$SER" ]] || { echo "refusing: ANDROID_SERIAL=$ANDROID_SERIAL (only $SER)" >&2; exit 2; }
repo=$(cd "$(dirname "$0")/../.." && pwd)
ADB=${ADB:-${ANDROID_HOME:-$HOME/Android/Sdk}/platform-tools/adb}
a() { "$ADB" -s "$SER" "$@"; }
[[ $("$ADB" devices | awk -v s="$SER" '$1==s && $2=="device"') ]] || { echo "emulator $SER is not running" >&2; exit 2; }
[[ $(a shell getprop ro.kernel.qemu | tr -d '\r') == 1 ]] || { echo "$SER is not an emulator" >&2; exit 2; }

P=com.tide.app.debug
APK=${APK_DIR:-$repo/src-tauri/gen/android/app/build/outputs/apk}
APP_APK=$APK/universal/debug/app-universal-debug.apk
TEST_APK=$APK/androidTest/universal/debug/app-universal-debug-androidTest.apk
RUNNER=$P.test/androidx.test.runner.AndroidJUnitRunner
[[ -f $APP_APK && -f $TEST_APK ]] || { echo "APKs missing under $APK" >&2; exit 2; }
work=$(mktemp -d); peer_pid=""
fail=0
cleanup() { [[ -n $peer_pid ]] && kill "$peer_pid" 2>/dev/null; rm -rf "$work"; }
trap cleanup EXIT

ra() { a shell "run-as $P sh -c '$1'"; }                    # run a shell command as the app
core_up() { [[ -n $(a shell pidof "$P:core" | tr -d '\r') ]]; }
wipe() { ra 'find no_backup -mindepth 1 -maxdepth 1 ! -name bundle -exec rm -rf {} \;'; }
snap() { ra "rm -rf files/snap_$1; mkdir -p files/snap_$1; find no_backup -mindepth 1 -maxdepth 1 ! -name bundle ! -name logs -exec cp -a {} files/snap_$1/ \;"; }
restore() { wipe; ra "cp -a files/snap_$1/. no_backup/"; }
nb_has() { ra "ls no_backup/$1" >/dev/null 2>&1; }
log() { ra 'cat no_backup/logs/core-stderr.log' 2>/dev/null | tr -d '\r'; }
# probe <mode> [key value]...: one run of BackupProbe against the real core; result JSON in $work/out.json
probe() {
  local args=""; local m=$1; shift
  while (($#)); do args+=" -e $1 '$2'"; shift 2; done
  ra 'rm -rf no_backup/logs' >/dev/null
  local o; o=$(a shell "am instrument -w -r -e class com.tide.app.BackupProbe#probe -e probe $m$args $RUNNER" | tr -d '\r')
  grep -q '^INSTRUMENTATION_STATUS_CODE: 0' <<<"$o" && ! grep -qE '^INSTRUMENTATION_STATUS_CODE: -[0-9]' <<<"$o" || { echo "probe $m failed:" >&2; echo "$o" | tail -15 >&2; return 1; }
  a shell run-as $P cat cache/probe_out.json > "$work/out.json" || return 1
  core_up && { echo "core still running after probe" >&2; return 1; }
  return 0
}
di() { jq -r "$1" "$work/out.json"; }                       # query the device_info answer of the last probe
res() { fail=1; echo "FAIL $1: $2"; }

# ---- set-up: install, host peer, pair once, snapshot S0 -------------------------------------------------------
a install -r -t "$APP_APK" >/dev/null && a install -r -t "$TEST_APK" >/dev/null || { echo "install failed" >&2; exit 2; }
a shell am force-stop $P; wipe
(cd "$repo" && npm run --silent sidecar:build -- --outfile=dist/wp5peer/sidecar.mjs >/dev/null) || { echo "sidecar build failed" >&2; exit 2; }
node "$repo/scripts/android/clone_peer.mjs" "$repo/dist/wp5peer/sidecar.mjs" "$work/peer" "$work/peer.json" 2>"$work/peer.err" &
peer_pid=$!
for _ in $(seq 100); do [[ -s $work/peer.json ]] && break; sleep 0.3; done
[[ -s $work/peer.json ]] || { echo "host peer did not start" >&2; cat "$work/peer.err" >&2; exit 2; }
PEER_ID=$(jq -r .device_id "$work/peer.json"); PEER_INST=$(jq -r .instance_name "$work/peer.json"); PEER_PORT=$(jq -r .port "$work/peer.json")
QR=$(jq -r .qr "$work/peer.json")
[[ $QR != *"'"* ]] || { echo "unexpected quote in pairing code" >&2; exit 2; }
sync_peer() { probe sync peer_id "$PEER_ID" instance "$PEER_INST" host 10.0.2.2 port "$PEER_PORT"; }

probe start || exit 2
D0=$(di .device_info.result.device_id)
probe pair qr "$QR" || exit 2
[[ $(di '.pair.ok') == true ]] || { echo "pairing failed: $(di .pair)" >&2; exit 2; }
probe start || exit 2
[[ $(di ".device_info.result.paired_peers | map(select(.device_id==\"$PEER_ID\")) | length") == 1 ]] || { echo "peer not paired" >&2; exit 2; }
snap S0

# ---- (a) older database, current sent_mark -> start-up warning, sync paused ---------------------------------
restore S0; probe seed n 5 || exit 2                      # sent_mark moves ahead of the older database
ra 'rm -f no_backup/tide-domain.db-wal no_backup/tide-domain.db-shm'; ra 'cp -a files/snap_S0/tide-domain.db no_backup/tide-domain.db'
probe start || exit 2
if [[ $(di .device_info.result.restore_warning.source) == startup && $(di .device_info.result.editing_off) == true ]] && log | grep -q 'restore suspected at start'; then echo "OK a"; else res a "$(di .device_info.result | head -c 300)"; fi

# ---- (b) database with a different key and a paired peer -> mismatch, sync off ------------------------------
restore S0; a shell "run-as $P sh -c 'cat > no_backup/device_identity.key'" < "$work/peer/device_identity.key"
probe start || exit 2
if [[ $(di .device_info.result.identity_mismatch.text) != null && $(di .device_info.result.editing_off) == true ]] && log | grep -q 'belongs to a different device identity'; then echo "OK b"; else res b "$(di .device_info.result | head -c 300)"; fi

# ---- (c) complete older copy -> nothing at start-up, warning in the first session with the peer -------------
restore S0; probe seed n 5 || exit 2; sync_peer || exit 2
snap S1                                                      # the complete copy: database + key + sent_mark
probe seed n 5 || exit 2; sync_peer || exit 2             # the peer now holds changes of ours the copy does not
restore S1
probe start || exit 2
quiet_start=0
[[ $(di .device_info.result.restore_warning) == null && $(di .device_info.result.editing_off) == false ]] && ! log | grep -q 'restore suspected' && ! nb_has restore_warning.json && quiet_start=1
sync_peer || exit 2
if ((quiet_start)) && [[ $(di .device_info.result.restore_warning.source) == session && $(di .device_info.result.restore_warning.peerId) == "$PEER_ID" ]] \
   && log | grep -qE 'restore suspected: .* remembers [0-9]+ changes of ours, we hold [0-9]+; sync paused'; then echo "OK c"; else res c "quiet_start=$quiet_start $(di .device_info.result | head -c 300)"; fi
log | grep 'restore suspected' | sed 's/^/  c: /'

# ---- reinstall -> new identity ------------------------------------------------------------------------------------
restore S0; probe start || exit 2; D1=$(di .device_info.result.device_id)
a uninstall $P >/dev/null; a uninstall $P.test >/dev/null
a install -t "$APP_APK" >/dev/null && a install -t "$TEST_APK" >/dev/null || { echo "reinstall failed" >&2; exit 2; }
fresh1=0; nb_has tide-domain.db || nb_has device_identity.key || fresh1=1
probe start || exit 2; D2=$(di .device_info.result.device_id)
if ((fresh1)) && [[ -n $D1 && -n $D2 && $D1 != "$D2" && $D1 == "$D0" ]] && [[ $(di '.device_info.result.paired_peers | length') == 0 ]]; then echo "OK reinstall"; else res reinstall "fresh=$fresh1 before=$D1 after=$D2"; fi

# ---- bmgr: backup refused, nothing restored, app starts as a fresh install --------------------------------------
prev_enabled=$(a shell bmgr enabled | tr -d '\r'); prev_tr=$(a shell bmgr list transports | tr -d '\r' | awk '/^ *\*/{print $2}')
a shell bmgr enable true >/dev/null; a shell bmgr transport com.android.localtransport/.LocalTransport >/dev/null
bk=$(a shell bmgr backupnow $P | tr -d '\r'); echo "  bmgr backupnow: $(grep "Package $P" <<<"$bk")"
a uninstall $P >/dev/null; a uninstall $P.test >/dev/null
a install -t "$APP_APK" >/dev/null && a install -t "$TEST_APK" >/dev/null || { echo "reinstall failed" >&2; exit 2; }
rs=$(a shell bmgr restore 1 $P | tr -d '\r'); echo "  bmgr restore: $(tr '\n' ' ' <<<"$rs")"
fresh2=0; nb_has tide-domain.db || nb_has device_identity.key || fresh2=1
probe start || exit 2; D3=$(di .device_info.result.device_id)
[[ $prev_enabled == *disabled* ]] && a shell bmgr enable false >/dev/null
[[ -n $prev_tr ]] && a shell bmgr transport "$prev_tr" >/dev/null
if grep -q "Package $P with result: Backup is not allowed" <<<"$bk" && ((fresh2)) && [[ $D3 != "$D2" && $D3 != "$D1" ]]; then echo "OK bmgr"; else res bmgr "fresh=$fresh2 $bk"; fi

ra 'rm -rf files/snap_S0 files/snap_S1'
exit $fail
