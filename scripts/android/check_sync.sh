#!/usr/bin/env bash
# TD-149 WP 8: proves discovery and background sync on the phone side with a REAL desktop core as the other peer.
# EMULATOR ONLY (emulator-5554): it clears the debug app's data, installs APKs, switches the emulator's Wi-Fi.
# Prints one OK line per case, exit 0 only if every case passes:
#   OK job-none / OK job-scheduled / OK desktop-change / OK phone-change / OK periodic / OK wifi-off / OK wifi-on /
#   OK job-wifi-off / OK job-cancelled / OK multicast
# The other peer is the desktop core (dist bundle, scripts/android/clone_peer.mjs) on this host; the emulator reaches it
# at 10.0.2.2 over real Noise TCP. The phone always dials (a phone with the screen off refuses inbound, section 8.4).
# Needs: the x86_64 debug APKs (see check_backup.sh), jq, node. MULTICAST_WAIT=<seconds> shortens the 10-minute wait
# (only for development; the recorded runs use the default).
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
work=$(mktemp -d); peer_pid=""; fail=0
# Everything this script changes on the emulator is put back here, also after an interrupt or an early exit.
cleanup() {
  trap - EXIT INT TERM
  ((${JUMPS:-0} > 0)) && a shell date @"$(date +%s)" >/dev/null 2>&1                  # the clock follows the host again
  a shell dumpsys deviceidle unforce >/dev/null 2>&1; a shell dumpsys battery reset >/dev/null 2>&1
  a shell input keyevent KEYCODE_WAKEUP >/dev/null 2>&1
  a shell svc wifi enable >/dev/null 2>&1; a shell svc data disable >/dev/null 2>&1
  a reverse --remove tcp:45678 >/dev/null 2>&1; a forward --remove tcp:9333 >/dev/null 2>&1
  a shell am force-stop $P >/dev/null 2>&1
  [[ -n $peer_pid ]] && kill "$peer_pid" 2>/dev/null; [[ -n ${peer2_pid:-} ]] && kill "$peer2_pid" 2>/dev/null
  rm -rf "$work" "$repo/dist/wp8peer"
  a unroot >/dev/null 2>&1
}
trap cleanup EXIT
trap 'exit 130' INT TERM
res() { fail=1; echo "FAIL $1: $2"; }

ra() { a shell "run-as $P sh -c '$1'"; }
log() { ra 'cat no_backup/logs/core-stderr.log' 2>/dev/null | tr -d '\r'; }
# probe <mode> [key value]...: one run of BackupProbe against the real core; result JSON in $work/out.json
probe() {
  local args=""; local m=$1; shift
  while (($#)); do args+=" -e $1 '$2'"; shift 2; done
  local o; o=$(a shell "am instrument -w -r -e class com.tide.app.BackupProbe#probe -e probe $m$args $RUNNER" | tr -d '\r')
  grep -q '^INSTRUMENTATION_STATUS_CODE: 0' <<<"$o" && ! grep -qE '^INSTRUMENTATION_STATUS_CODE: -[0-9]' <<<"$o" || { echo "probe $m failed:" >&2; echo "$o" | tail -15 >&2; return 1; }
  a shell run-as $P cat cache/probe_out.json > "$work/out.json" || return 1
}
di() { jq -r "$1" "$work/out.json"; }
phone_hash() { di '.events.result' | jq -S -c 'sort_by(.id)' | sha256sum | cut -c1-16; }
phone_count() { di '.events.result | length'; }
# one op on the host peer (its control socket)
peer() { node -e '
const c = require("node:net").connect(process.argv[1]); let b = "";
c.on("data", (d) => { b += d; if (b.includes("\n")) { c.end(); const m = JSON.parse(b); if (!m.ok) { console.error(m.error); process.exit(1); } console.log(JSON.stringify(m.result)); } });
c.write(JSON.stringify({ op: process.argv[2], args: JSON.parse(process.argv[3] ?? "{}") }) + "\n");' "$work/peer.sock" "$@"; }
peer_hash() { peer list_events | jq -S -c 'sort_by(.id)' | sha256sum | cut -c1-16; }
peer_new() { peer create_event "{\"input\":{\"title\":\"$1\",\"description\":\"\",\"startMs\":1800010000000,\"endMs\":1800013600000,\"allDay\":false}}" >/dev/null; }
launch() { a shell am start -n $P/com.tide.app.MainActivity >/dev/null; }
home() { a shell input keyevent KEYCODE_HOME; }
# the app leaves the way a swiped-away app does: processes gone, scheduled jobs kept (force-stop would delete the jobs)
close_app() { home; sleep 1; a shell am kill $P; sleep 1; }
# the WorkManager job of the app, as the system job scheduler sees it ("" when there is none)
job_id() { a shell dumpsys jobscheduler | tr -d '\r' | grep -E "^ *JOB [^ ]+:u[0-9a-z]+/[0-9]+: [0-9a-f]+ @[^ ]*@$P/androidx.work" | head -1 | sed -E 's|^ *JOB [^ ]+:u[0-9a-z]+/([0-9]+):.*|\1|'; }
# WorkManager itself refuses to run a periodic job before its time ("executed before schedule"), even when the job
# scheduler is told to force it. So the emulator clock is moved ahead (70 minutes, then 140), the job is forced, and
# the clock is put back (real elapsed time added). Needs the userdebug image (adb root).
JOB_NS=androidx.work.systemjobscheduler
# Each forced run makes WorkManager start its next hour from the moved clock, so every jump is further than the one before.
JUMPS=0
clock_ahead() { JUMPS=$((JUMPS + 1)); CLOCK0=$(a shell date +%s | tr -d '\r'); CLOCK_T=$SECONDS; a shell date @$((CLOCK0 + 4200 * JUMPS)) >/dev/null; sleep 3; }
clock_back() { a shell date @"$(date +%s)" >/dev/null; }          # the host clock is the truth
run_job() { clock_ahead; JOB=$(job_id); [[ -n $JOB ]] && a shell cmd jobscheduler run -f -n $JOB_NS $P "$JOB" >/dev/null; }
# wait <seconds> <command...>: until the command succeeds
wait_for() { local t=$1; shift; local end=$((SECONDS + t)); while ((SECONDS < end)); do "$@" && return 0; sleep 1; done; return 1; }
mc_held() { a shell dumpsys wifi | tr -d '\r' | grep -A3 'Multicast Locks held' | grep -E 'Multicaster|Multicast Locks held'; }
mc_lock_count() { a shell dumpsys wifi | tr -d '\r' | grep -A3 'Multicast Locks held' | grep -c 'Multicaster{tide ' ; }
inbound() { peer __inbound | jq .count; }                          # connections the host peer has accepted (counting proxy)
synced_in_log() { log | grep -q "$1"; }
# wait until the phone's core log shows a finished session (any text a session writes), after line count $1
sessions() { log | grep -c 'sync session'; }

# ---- set-up ------------------------------------------------------------------------------------------------------
a install -r -t "$APP_APK" >/dev/null && a install -r -t "$TEST_APK" >/dev/null || { echo "install failed" >&2; exit 2; }
a shell am force-stop $P; a shell pm clear $P >/dev/null
a root >/dev/null; sleep 3; a wait-for-device
a shell svc wifi enable; a shell svc data disable
(cd "$repo" && npm run --silent sidecar:build -- --outfile=dist/wp8peer/sidecar.mjs >/dev/null) || { echo "sidecar build failed" >&2; exit 2; }
node "$repo/scripts/android/clone_peer.mjs" "$repo/dist/wp8peer/sidecar.mjs" "$work/peer" "$work/peer.json" "$work/peer.sock" 2>"$work/peer.err" &
peer_pid=$!
wait_for 40 test -s "$work/peer.json" && wait_for 10 test -S "$work/peer.sock" || { echo "host peer did not start" >&2; cat "$work/peer.err" >&2; exit 2; }
PEER_ID=$(jq -r .device_id "$work/peer.json"); PEER_INST=$(jq -r .instance_name "$work/peer.json"); PEER_PORT=$(jq -r .proxy_port "$work/peer.json"); CORE_PORT=$(jq -r .port "$work/peer.json")
QR=$(jq -r .qr "$work/peer.json")
[[ $QR != *"'"* ]] || { echo "unexpected quote in pairing code" >&2; exit 2; }

# ---- job-none: nobody paired -> the app does not schedule the hourly job ----------------------------------------------
launch
wait_for 60 synced_in_log 'network_state wifi=true' || { echo "app core did not report Wi-Fi" >&2; log | tail -20 >&2; exit 2; }
sleep 5
if [[ -z $(job_id) ]]; then echo "OK job-none"; else res job-none "job exists: $(job_id)"; fi
a shell am force-stop $P

# ---- pair, first sync (stores the endpoint 10.0.2.2:port), then the app schedules the job -------------------------------
probe start || exit 2
probe pair qr "$QR" || exit 2
[[ $(di .pair.ok) == true ]] || { echo "pairing failed: $(di .pair)" >&2; exit 2; }
probe sync peer_id "$PEER_ID" instance "$PEER_INST" host 10.0.2.2 port "$PEER_PORT" || exit 2
launch
if wait_for 60 bash -c "[[ -n \$(
$(declare -f job_id); P=$P; ADB=$ADB; SER=$SER; a() { \"\$ADB\" -s \"\$SER\" \"\$@\"; }; job_id) ]]"; then
  JOB=$(job_id); echo "OK job-scheduled (job $JOB)"
else res job-scheduled "no job after 60 s"; JOB=""; fi
a shell dumpsys jobscheduler | tr -d '\r' | grep -E "JobStatus\{[0-9a-f]+ [^ ]+:u[0-9a-z]+/${JOB:-x} " | grep -oE 'TIME=[^ ]+ NET[^}]*' | sed 's/^ */    /' > "$work/job.txt"
cat "$work/job.txt"
a shell am force-stop $P

# ---- desktop-change: change on desktop, open the phone, converge ------------------------------------------------------
peer_new desktop-1
launch
n0=$(sessions)
if wait_for 90 bash -c "$(declare -f sessions log ra); P=$P; ADB=$ADB; SER=$SER; a() { \"\$ADB\" -s \"\$SER\" \"\$@\"; }; [[ \$(sessions) -gt $n0 ]]"; then sleep 3; fi
a shell am force-stop $P
probe events || exit 2
ph=$(phone_hash); dh=$(peer_hash)
if [[ $ph == "$dh" && $(phone_count) == $(peer list_events | jq length) ]] && di '.events.result[].title' | grep -q desktop-1; then echo "OK desktop-change (hash $ph, $(phone_count) events)"; else res desktop-change "phone $ph/$(phone_count) desktop $dh"; fi

# ---- phone-change: change on the phone while the desktop runs, converge ------------------------------------------------
probe change title phone-1 wait 40 || exit 2
ph=$(phone_hash); dh=$(peer_hash)
if [[ $ph == "$dh" ]] && peer list_events | jq -r '.[].title' | grep -q phone-1; then echo "OK phone-change (hash $ph, $(phone_count) events, phone dial sockets $(di .dials.result.sockets))"; else res phone-change "phone $ph desktop $dh"; fi

# ---- periodic: a change on the desktop, the job runs headless, converge ------------------------------------------------
peer_new desktop-2
launch; sleep 20; close_app                                      # the app schedules the job again after its start
a logcat -c
run_job
if [[ -z $JOB ]]; then clock_back; res periodic "no job to run"; else
  if wait_for 90 bash -c "ADB=$ADB; SER=$SER; \"\$ADB\" -s \"\$SER\" logcat -d -s TideHeadless | grep -q 'headless sync: peers=1 ok=1'"; then
    clock_back
    probe events || exit 2
    ph=$(phone_hash); dh=$(peer_hash)
    if [[ $ph == "$dh" ]] && di '.events.result[].title' | grep -q desktop-2; then echo "OK periodic (job $JOB, hash $ph)"; else res periodic "phone $ph desktop $dh"; fi
  else clock_back; res periodic "job did not finish a headless sync: $(a logcat -d -s TideHeadless | tail -3)"; fi
fi

# ---- wifi-off: Wi-Fi off, mobile data on -> zero outgoing connections --------------------------------------------------
a shell svc wifi disable; a shell svc data enable
wait_for 30 bash -c "ADB=$ADB; SER=$SER; \"\$ADB\" -s \"\$SER\" shell dumpsys connectivity | grep -q 'ni{MOBILE.*CONNECTED'" || res wifi-off "mobile data did not come up, the case would prove nothing"
a shell dumpsys connectivity | tr -d '\r' | grep -oE 'ni\{(MOBILE|WIFI)[^}]*\}' | sed 's/^/    network: /'
peer_new desktop-3
probe offline peer_id "$PEER_ID" || exit 2
s0=$(di .dials.result.sockets); w0=$(di .dials.result.wifi); ok0=$(di .sync_now.ok)
if [[ $s0 == 0 && $w0 == false && $ok0 == false ]]; then echo "OK wifi-off (dial sockets $s0, sync_now refused: $(di .sync_now.error))"; else res wifi-off "sockets=$s0 wifi=$w0 sync_now.ok=$ok0"; fi
# the same with the real app and the real background job: nothing may connect to the host peer or any LAN address
launch; sleep 15; close_app
a logcat -c
in0=$(inbound)
run_job
: > "$work/ss.txt"; end=$((SECONDS + 75))
while ((SECONDS < end)); do a shell ss -tn | tr -d '\r' >> "$work/ss.txt"; a logcat -d -s TideHeadless | grep -q 'headless sync:' && break; sleep 0.3; done
a logcat -d -s TideHeadless | grep 'headless sync:' | tail -1 | sed 's/^/    /'
clock_back
in1=$(inbound)
# column 5 is the remote end; the phone's own address (column 4) is not a connection to a LAN peer
bad=$(awk '$1 ~ /SYN-SENT|ESTAB/ {print $1, $5}' "$work/ss.txt" | grep -E "::ffff:(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.)|:$PEER_PORT\$" | sort -u || true)
# (On real mobile data the UNMETERED constraint stops the job before it starts; the forced run proves the core's own gate.)
if [[ -n $JOB && -z $bad && $in1 == "$in0" ]] && a logcat -d -s TideHeadless | grep -q 'headless sync: peers=1 ok=0'; then echo "OK job-wifi-off (host peer accepted $((in1 - in0)) connections; ss: $(wc -l < "$work/ss.txt") samples, none to a LAN address)"; else res job-wifi-off "job=$JOB inbound $in0 -> $in1 connections: $bad; $(a logcat -d | grep -E 'TideHeadless|WM-WorkerWrapper|WM-ForceStop|WM-SystemJobService' | tail -6)"; fi

# ---- wifi-on: positive control, the same probe with Wi-Fi back dials and converges -----------------------------------------
a shell svc data disable; a shell svc wifi enable
wait_for 40 bash -c "ADB=$ADB; SER=$SER; \"\$ADB\" -s \"\$SER\" shell dumpsys connectivity | grep -q 'ni{WIFI CONNECTED'"
in0=$(inbound)
probe offline peer_id "$PEER_ID" || exit 2
ph=$(phone_hash); dh=$(peer_hash)
if [[ $(di .dials.result.sockets) -ge 1 && $(di .sync_now.ok) == true && $ph == "$dh" && $(inbound) -gt $in0 ]]; then echo "OK wifi-on (dial sockets $(di .dials.result.sockets), host peer accepted $(($(inbound) - in0)), hash $ph)"; else res wifi-on "sockets=$(di .dials.result.sockets) ok=$(di .sync_now.ok) phone $ph desktop $dh"; fi

# ---- multicast: held while the app is on screen, not held 10 minutes after it went to the background ---------------------
launch; sleep 10
fg=$(mc_lock_count)
echo "    in the foreground: $(mc_held | tr '\n' ' ')"
home; WAIT=${MULTICAST_WAIT:-600}; sleep "$WAIT"
bg=$(mc_lock_count)
echo "    after ${WAIT}s in the background: $(mc_held | tr '\n' ' ')"
if [[ ${fg:-0} -ge 1 && ${bg:-x} == 0 ]]; then echo "OK multicast (held $fg in the foreground, $bg after ${WAIT}s in the background)"; else res multicast "foreground=${fg:-none} background=${bg:-none}"; fi
a shell am force-stop $P

# ---- periodic-doze: the job in a real deep-Doze window -----------------------------------------------------------------------
# Deep Doze is forced (screen off, unplugged). In plain IDLE the forced job must not get to sync; in the maintenance
# window it must. (A natural release is not testable: the system's timer for the job does not follow a moved clock.)
peer_new desktop-doze
launch; sleep 20; close_app
a shell dumpsys battery unplug; a shell input keyevent KEYCODE_SLEEP; a shell dumpsys deviceidle enable deep >/dev/null
a shell dumpsys deviceidle force-idle >/dev/null
st1=$(a shell dumpsys deviceidle get deep | tr -d '\r')
a logcat -c; run_job; sleep 25
idle_ran=$(a logcat -d -s TideHeadless | grep -c 'headless sync:')
a shell dumpsys deviceidle step >/dev/null
st2=$(a shell dumpsys deviceidle get deep | tr -d '\r')
if wait_for 60 bash -c "ADB=$ADB; SER=$SER; \"\$ADB\" -s \"\$SER\" logcat -d -s TideHeadless | grep -q 'headless sync: peers=1 ok=1'"; then ran=1; else a logcat -c; run_job; wait_for 60 bash -c "ADB=$ADB; SER=$SER; \"\$ADB\" -s \"\$SER\" logcat -d -s TideHeadless | grep -q 'headless sync: peers=1 ok=1'" && ran=1 || ran=0; fi
a logcat -d -s TideHeadless | grep 'headless sync:' | tail -1 | sed 's/^/    /'
clock_back; a shell dumpsys deviceidle unforce >/dev/null; a shell dumpsys battery reset; a shell input keyevent KEYCODE_WAKEUP
probe events || exit 2
ph=$(phone_hash); dh=$(peer_hash)
if [[ $st1 == IDLE && $st2 == IDLE_MAINTENANCE && $idle_ran == 0 && $ran == 1 && $ph == "$dh" ]] && di '.events.result[].title' | grep -q desktop-doze; then echo "OK periodic-doze (deviceidle $st1: job did not sync; $st2: peers=1 ok=1, hash $ph)"; else res periodic-doze "states $st1/$st2 ran-in-idle=$idle_ran ran-in-maintenance=$ran phone $ph desktop $dh"; fi

# ---- nsd-new-address: the stored address is dead, the desktop peer is announced at a new one ------------------------------
# The host peer's known address (10.0.2.2:proxy) is closed. Control: the job fails (connection refused). Then an
# NsdManager announcement of the peer's real name at another port of this device (adb reverse leads it to the host peer)
# is made, and the headless job's NsdManager discovery must find it and sync.
peer __proxy_stop >/dev/null; peer_new desktop-nsd
launch; sleep 20; close_app
a logcat -c; run_job; sleep 30; clock_back
ctl=$(a logcat -d -s TideHeadless | grep -c 'headless sync: peers=1 ok=0')
a reverse tcp:45678 tcp:$CORE_PORT >/dev/null
a shell "am instrument -w -r -e class com.tide.app.AdvertiseProbe#advertise -e advertise $PEER_INST -e port 45678 -e seconds 60 $RUNNER" > "$work/adv.log" 2>&1 &
adv_pid=$!; sleep 8
a logcat -c; run_job; wait_for 60 bash -c "ADB=$ADB; SER=$SER; \"\$ADB\" -s \"\$SER\" logcat -d -s TideHeadless | grep -q 'headless sync:'"; clock_back
a logcat -d -s TideHeadless | grep -E 'discovery added|headless sync:' | sed 's/^/    /'
found=$(a logcat -d -s TideHeadless | grep -c "discovery added $PEER_INST .*:45678")
okn=$(a logcat -d -s TideHeadless | grep -c 'headless sync: peers=1 ok=1')
kill $adv_pid 2>/dev/null; a shell am force-stop $P.test >/dev/null; a reverse --remove tcp:45678 >/dev/null
probe events || exit 2
ph=$(phone_hash); dh=$(peer_hash)
if [[ $ctl -ge 1 && $found -ge 1 && $okn -ge 1 && $ph == "$dh" ]] && di '.events.result[].title' | grep -q desktop-nsd; then echo "OK nsd-new-address (stale address: ok=0; announced address found and synced, hash $ph)"; else res nsd-new-address "control ok=0 lines $ctl, discovery lines $found, ok=1 lines $okn, phone $ph desktop $dh"; fi

# ---- sync-op: pair and unpair through the real sync_op path (the window's own command), job follows ---------------------------
# The page's own invoke is driven over the WebView debugging socket (debug build only).
cat > "$work/cdp.mjs" <<'JS'
const [port, op, args] = process.argv.slice(2);
const page = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((t) => t.type === "page");
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r) => (ws.onopen = r));
const expression = `window.__TAURI_INTERNALS__.invoke("sync_op", { op: ${JSON.stringify(op)}, args: ${args} }).then((v) => JSON.stringify(v), (e) => "ERR " + e)`;
ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression, returnByValue: true, awaitPromise: true } }));
const m = await new Promise((r) => (ws.onmessage = (e) => { const x = JSON.parse(e.data); if (x.id === 1) r(x); }));
console.log(m.result?.result?.value ?? JSON.stringify(m));
ws.close();
JS
launch
# the page's debugging socket exists once the window is up (the old log lines of earlier starts say nothing about this start)
devtools_up() { a shell input keyevent KEYCODE_WAKEUP; local pid; pid=$(a shell pidof $P | tr -d '\r' | awk '{print $1}'); [[ -n $pid ]] || return 1
  a forward tcp:9333 localabstract:webview_devtools_remote_$pid >/dev/null 2>&1; curl -sf --max-time 2 http://127.0.0.1:9333/json | grep -q '"type": "page"'; }
wait_for 90 devtools_up || { res sync-op-unpair "the page did not come up"; }
sleep 5
sleep 2; a logcat -c
r1=$(node "$work/cdp.mjs" 9333 unpair_device "{\"device_id\":\"$PEER_ID\",\"confirm\":true}")
if wait_for 20 bash -c "ADB=$ADB; SER=$SER; \"\$ADB\" -s \"\$SER\" logcat -d | grep -q 'periodic sync job cancelled'"; then echo "OK sync-op-unpair ($(a logcat -d | grep -o 'periodic sync job cancelled[^[:cntrl:]]*' | head -1))"; else res sync-op-unpair "result: $r1"; fi
a logcat -c
# a device that was unpaired cannot be paired again without a fresh start (by design), so a second desktop core is paired
node "$repo/scripts/android/clone_peer.mjs" "$repo/dist/wp8peer/sidecar.mjs" "$work/peer2" "$work/peer2.json" "$work/peer2.sock" 2>"$work/peer2.err" &
peer2_pid=$!
wait_for 40 test -s "$work/peer2.json" || { echo "second host peer did not start" >&2; exit 2; }
PEER2_ID=$(jq -r .device_id "$work/peer2.json")
OFFER=$(jq -r .qr "$work/peer2.json")
r2=$(node "$work/cdp.mjs" 9333 pairing_accept "{\"qr_text\":$(jq -n --arg q "$OFFER" '$q')}")
if wait_for 30 bash -c "ADB=$ADB; SER=$SER; \"\$ADB\" -s \"\$SER\" logcat -d | grep -q 'periodic sync job scheduled'"; then echo "OK sync-op-pair ($(a logcat -d | grep -o 'periodic sync job scheduled[^[:cntrl:]]*' | head -1))"; else res sync-op-pair "result: $(echo "$r2" | head -c 300)"; fi
a forward --remove tcp:9333; a shell am force-stop $P

# ---- job-cancelled: after the last device is unpaired the app cancels the job ---------------------------------------------
probe unpair peer_id "$PEER2_ID" || exit 2
launch
if wait_for 60 bash -c "$(declare -f job_id); P=$P; ADB=$ADB; SER=$SER; a() { \"\$ADB\" -s \"\$SER\" \"\$@\"; }; [[ -z \$(job_id) ]]" && [[ $(di .unpair.ok) == true ]]; then echo "OK job-cancelled"; else res job-cancelled "job still there: $(job_id) unpair=$(di .unpair)"; fi

((fail == 0)) && echo "ALL OK" || echo "FAILED"
exit $fail
