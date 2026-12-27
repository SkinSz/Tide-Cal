#!/usr/bin/env bash
# TD-149 WP 7 (T-REM): proves that reminders arrive on the phone side, on time and exactly once, with the real core.
# EMULATOR ONLY (emulator-5554, ro.kernel.qemu must be 1): it clears the debug app's data, installs APKs, reboots the
# emulator, forces Doze and changes the time zone (all put back by the trap at the end).
# One OK line per reminder: scenario, reminder number, delivery delay in seconds, how often it was posted and shown.
# Exit 0 only when every delay is at most 60 s outside Doze (at most 600 s in forced Doze) and EVERY key was shown
# exactly once: counted in the debug receiver log (reminder_receiver.log, append-only: a second post of the same
# notification id would replace the first and hide in dumpsys) and in `dumpsys notification` (one notification per id).
# Scenarios (API 33 and newer): core-stopped (3 reminders, the alarm chain), core-alive, doze, reboot (one reminder is
# due while the phone boots: it must say "missed", C11), update (adb install -r), timezone. On API 31/32 (tide12 image)
# it runs the inexact fallback instead: exact alarms denied -> setAndAllowWhileIdle, the flag, and the re-arm when the
# permission comes back.
# The TD-156 proof is in every scenario: the probe only creates events and reminders through the core; nothing calls
# the alarm code, yet the service log must show "alarm armed ... token=core-updated" for the first fire.
# poweroff / poweroff-ended start the emulator again itself (AVD name from the running one; EMU_LOG = its log file; ANDROID_HOME).
# Needs: the x86_64 debug APKs (see check_backup.sh), jq. APK_DIR overrides the APK folder.
set -uo pipefail
SER=emulator-5554
[[ ${ANDROID_SERIAL:-$SER} == "$SER" ]] || { echo "refusing: ANDROID_SERIAL=$ANDROID_SERIAL (only $SER)" >&2; exit 2; }
repo=$(cd "$(dirname "$0")/../.." && pwd)
ADB=${ADB:-${ANDROID_HOME:-$HOME/Android/Sdk}/platform-tools/adb}
a() { "$ADB" -s "$SER" "$@"; }
[[ $("$ADB" devices | awk -v s="$SER" '$1==s && $2=="device"') ]] || { echo "emulator $SER is not running" >&2; exit 2; }
[[ $(a shell getprop ro.kernel.qemu | tr -d '\r') == 1 ]] || { echo "$SER is not an emulator" >&2; exit 2; }
SDK=$(a shell getprop ro.build.version.sdk | tr -d '\r')

P=com.tide.app.debug
APK=${APK_DIR:-$repo/src-tauri/gen/android/app/build/outputs/apk}
APP_APK=$APK/universal/debug/app-universal-debug.apk
TEST_APK=$APK/androidTest/universal/debug/app-universal-debug-androidTest.apk
RUNNER=$P.test/androidx.test.runner.AndroidJUnitRunner
[[ -f $APP_APK && -f $TEST_APK ]] || { echo "APKs missing under $APK" >&2; exit 2; }
work=$(mktemp -d); fail=0; TZ0=$(a shell getprop persist.sys.timezone | tr -d '\r')
cleanup() {
  trap - EXIT INT TERM
  a shell dumpsys deviceidle unforce >/dev/null 2>&1; a shell dumpsys battery reset >/dev/null 2>&1
  a shell input keyevent KEYCODE_WAKEUP >/dev/null 2>&1
  [[ -n $TZ0 ]] && a shell cmd alarm set-timezone "$TZ0" >/dev/null 2>&1
  a shell cmd appops reset $P >/dev/null 2>&1
  a shell am force-stop $P >/dev/null 2>&1
  rm -rf "$work"
}
trap cleanup EXIT
trap 'exit 130' INT TERM
res() { fail=1; echo "FAIL $1: $2"; }

ra() { a shell "run-as $P sh -c '$1'"; }   # exit status = run-as itself (callers that must not pass vacuously check it)
core_log() { ra 'cat no_backup/logs/core-stderr.log' 2>/dev/null | tr -d '\r'; }
rlog() { ra 'cat no_backup/reminder_receiver.log' 2>/dev/null | tr -d '\r'; }
tlog() { a logcat -d -s TideReminders:I 2>/dev/null | tr -d '\r'; }
tlog_has() { [[ $(tlog | grep -c -- "$1") -gt 0 ]]; }   # grep -c, not -q: under pipefail -q closes the pipe early and the pipeline reports 141
wait_for() { local t=$1; shift; local end=$((SECONDS + t)); while ((SECONDS < end)); do "$@" && return 0; sleep 1; done; return 1; }
probe() {   # probe <mode> [key value]...: one run of BackupProbe against the real core
  local args="" m=$1; shift
  while (($#)); do args+=" -e $1 '$2'"; shift 2; done
  local o; o=$(a shell "am instrument -w -r -e class com.tide.app.BackupProbe#probe -e probe $m$args $RUNNER" | tr -d '\r')
  grep -q '^INSTRUMENTATION_STATUS_CODE: 0' <<<"$o" && ! grep -qE '^INSTRUMENTATION_STATUS_CODE: -[0-9]' <<<"$o" || { echo "probe $m failed:" >&2; echo "$o" | tail -15 >&2; return 1; }
}
sha() { printf %s "$1" | sha256sum | cut -d' ' -f1; }
nid() { echo $((16#$(sha "$1" | cut -c1-7))); }       # the notification id the receiver derives from the key
fires() { ra 'cat no_backup/reminder_fires.json' | tr -d '\r'; }
shown() { a shell dumpsys notification --noredact | tr -d '\r' | grep -c "NotificationRecord(.* pkg=$P .* id=$1 "; }
dev_ms() { echo $(( $(a shell date +%s | tr -d '\r') * 1000 )); }

fresh() {   # fresh <scenario>: empty data, notifications allowed, clean logs
  a shell am force-stop $P; a shell pm clear $P >/dev/null
  a shell pm grant $P android.permission.POST_NOTIFICATIONS >/dev/null 2>&1
  a logcat -c
}
# make_reminders <seconds>...: events with a reminder due that many seconds from now; the probe stops the core again.
make_reminders() {
  probe remind offsets "$(IFS=,; echo "$*")" ${REM_DURATIONS:+durations "$REM_DURATIONS"} || { res "$SC" "probe failed: nothing was tested"; return 1; }
  FIRES=$(fires | jq -c '.fires | sort_by(.at_ms)')
  [[ $(jq length <<<"$FIRES") == $# ]] || { res "$SC" "fire list has $(jq length <<<"$FIRES") entries, expected $#: $FIRES"; return 1; }
}
# TD-156: the service armed the alarm by itself (nothing but core ops ran) and the system has an alarm for the app.
check_armed() {
  local at; at=$(jq -r '.[0].at_ms' <<<"$FIRES")
  if wait_for 15 tlog_has "alarm armed at $at token=core-updated"; then
    echo "OK $SC armed-by-service at=$at"
  else res "$SC" "no 'alarm armed at $at token=core-updated' in the service log"; fi
  if [[ $(a shell dumpsys alarm | grep -c "Alarm{.* $P}") -gt 0 ]]; then :; else res "$SC" "dumpsys alarm lists no alarm of $P"; fi
}
# verify <limit s> [boot_ms]: every fire posted exactly once, delay at most the limit, and shown exactly once.
verify() {
  local limit=$1 boot=${2:-0} n i
  n=$(jq length <<<"$FIRES")
  for ((i = 0; i < n; i++)); do
    local key at h id lines ts posted missed delay base cnt
    key=$(jq -r ".[$i].schedule_key" <<<"$FIRES"); at=$(jq -r ".[$i].at_ms" <<<"$FIRES"); h=$(sha "$key"); id=$(nid "$key")
    lines=$(rlog | grep -c " key=$h ")
    if ((lines == 0)); then res "$SC" "reminder $((i + 1)) was never posted (at=$at)"; continue; fi
    read -r ts posted missed < <(rlog | grep " key=$h " | head -1 | sed -E 's/^([0-9]+) .* posted=([a-z]+) missed=([a-z]+).*/\1 \2 \3/')
    base=$at; ((boot > at)) && base=$boot
    delay=$(( (ts - base) / 1000 )); cnt=$(shown "$id")
    local bad=""
    ((lines == 1)) || bad+=" receiver_lines=$lines"
    ((cnt == 1)) || bad+=" notifications=$cnt"
    [[ $posted == true ]] || bad+=" posted=$posted"
    ((delay <= limit)) || bad+=" delay>$limit"
    if [[ -z $bad ]]; then echo "OK $SC reminder $((i + 1)) delay=${delay}s receiver_lines=$lines notifications=$cnt missed_wording=$missed"
    else res "$SC" "reminder $((i + 1)) delay=${delay}s$bad"; fi
    LAST_MISSED[$i]=$missed
  done
}
# after the core starts: nothing is shown again, the markers are imported and gone, and the fire list no longer has the keys.
core_after() {
  probe start || { res "$SC" "core did not start"; return; }
  local n i
  n=$(jq length <<<"$FIRES"); local bad=""
  for ((i = 0; i < n; i++)); do
    local key h; key=$(jq -r ".[$i].schedule_key" <<<"$FIRES"); h=$(sha "$key")
    (( $(rlog | grep -c " key=$h ") == 1 )) || bad+=" receiver_lines($((i + 1)))!=1"
    (( $(shown "$(nid "$key")") == 1 )) || bad+=" notifications($((i + 1)))!=1"
    fires | jq -e --arg k "$key" '[.fires[].schedule_key] | index($k) == null' >/dev/null || bad+=" key($((i + 1)))_still_listed"
  done
  local left; left=$(ra 'ls no_backup/delivered 2>/dev/null; true' | tr -d '\r'; exit "${PIPESTATUS[0]}") || bad+=" run-as_failed"
  [[ -z $left ]] || bad+=" markers_not_imported"
  [[ $(core_log | grep -c 'reminders: imported') -gt 0 ]] || bad+=" no_import_line"
  [[ -z $bad ]] && echo "OK $SC after-core-start: still once each, markers imported" || res "$SC" "after the core started:$bad"
}
all_posted() { [[ $(rlog | grep -c ' key=') -ge $1 ]]; }
# power_cycle <host ms>: emulator OFF (not a reboot) until the host clock reaches <host ms>, then a cold boot of the same AVD.
# Sets BOOT (device clock ms after boot). The emulator clock must follow the host (skew <= 10 s) or the scenario fails.
power_cycle() {
  local until_ms=$1 avd skew hostms
  avd=$(a emu avd name | head -1 | tr -d '\r')
  a emu kill >/dev/null 2>&1
  wait_for 60 bash -c "[[ \$($ADB devices | grep -c '^$SER') == 0 ]]" || res "$SC" "emulator did not power off"
  while (( $(date +%s%3N) < until_ms )); do sleep 1; done
  ANDROID_HOME=${ANDROID_HOME:-$HOME/Android/Sdk}
  setsid nohup "$ANDROID_HOME/emulator/emulator" -avd "$avd" -no-window -no-audio -no-boot-anim -no-snapshot -cores 2 >"${EMU_LOG:-/dev/null}" 2>&1 </dev/null &
  sleep 5; a wait-for-device
  wait_for 300 bash -c "[[ \$($ADB -s $SER shell getprop sys.boot_completed 2>/dev/null | tr -d '\r') == 1 ]]" || res "$SC" "no boot"
  BOOT=$(dev_ms); hostms=$(date +%s%3N); skew=$(( (BOOT - hostms) / 1000 ))
  echo "INFO $SC device clock minus host clock after cold boot: ${skew}s"
  (( skew >= -10 && skew <= 10 )) || res "$SC" "the emulator clock does not follow the host (skew ${skew}s)"
  a root >/dev/null 2>&1; sleep 3; a wait-for-device
}
declare -a LAST_MISSED

a install -r -t "$APP_APK" >/dev/null && a install -r -t "$TEST_APK" >/dev/null || { echo "install failed" >&2; exit 2; }
a root >/dev/null 2>&1; sleep 3; a wait-for-device

if ((SDK >= 33)); then
  # ---- core-stopped: three reminders, the alarm chain (each fire arms the next), no core -------------------------------
  SC=core-stopped; fresh
  make_reminders 60 150 240 && {
    check_armed
    wait_for 330 all_posted 3 || res "$SC" "not all three posted within 330 s"
    verify 60; core_after
  }
  # ---- core-alive: the UI (and so the core) is running when the alarm fires: still one notification ---------------------
  SC=core-alive; fresh
  make_reminders 90 && {
    check_armed
    a shell am start -n $P/com.tide.app.MainActivity >/dev/null
    wait_for 60 bash -c "a() { $ADB -s $SER \"\$@\"; }; [[ \$(a shell ps -A | grep -c '$P:core') -gt 0 ]]" || res "$SC" "the core did not start with the app"
    wait_for 150 all_posted 1 || res "$SC" "not posted within 150 s"
    [[ $(a shell ps -A | grep -c "$P:core") -gt 0 ]] && echo "OK $SC core was alive at delivery" || res "$SC" "the core was not alive at delivery"
    verify 60
    a shell am force-stop $P
  }
  # ---- doze: screen off, unplugged, deep idle forced; the exact alarm must still fire (limit 10 minutes) ----------------
  SC=doze; fresh
  make_reminders 200 && {
    check_armed
    a shell dumpsys battery unplug >/dev/null; a shell input keyevent KEYCODE_SLEEP; sleep 2
    a shell dumpsys deviceidle enable deep >/dev/null 2>&1
    [[ $(a shell dumpsys deviceidle force-idle | grep -c 'Now forced in to deep idle') -gt 0 ]] || res "$SC" "deep idle was not forced"
    wait_for 700 all_posted 1 || res "$SC" "not posted within 700 s"
    a shell dumpsys deviceidle unforce >/dev/null; a shell dumpsys battery reset >/dev/null; a shell input keyevent KEYCODE_WAKEUP
    verify 600
  }
  # ---- reboot (fast): the alarm is re-armed at boot, both reminders arrive once and on time (boot < ON_TIME_MS) -----------
  SC=reboot; fresh
  make_reminders 40 400 && {
    check_armed
    a reboot; sleep 5; a wait-for-device
    wait_for 240 bash -c "[[ \$($ADB -s $SER shell getprop sys.boot_completed 2>/dev/null | tr -d '\r') == 1 ]]" || { res "$SC" "no boot"; }
    BOOT=$(dev_ms)
    a root >/dev/null 2>&1; sleep 3; a wait-for-device
    wait_for 60 bash -c "$(declare -f ra rlog); P=$P; ADB=$ADB; SER=$SER; a() { \"\$ADB\" -s \"\$SER\" \"\$@\"; }; [[ \$(rlog | grep -c ' key=') -ge 1 ]]" || res "$SC" "the due reminder was not posted after boot"
    wait_for 420 all_posted 2 || res "$SC" "second reminder not posted"
    verify 60 "$BOOT"
    # reminder 1 is due ~40 s after the probe and the emulator boots in ~20 s: on time is the correct wording here; "missed" is proven in poweroff.
    [[ ${LAST_MISSED[0]:-} == false ]] && echo "OK $SC reminder 1 worded on time (boot is faster than ON_TIME_MS)" || res "$SC" "reminder 1 wording: ${LAST_MISSED[0]:-?}"
    [[ ${LAST_MISSED[1]:-} == false ]] && echo "OK $SC reminder 2 worded on time" || res "$SC" "reminder 2 wording: ${LAST_MISSED[1]:-?}"
    core_after
  }
  # ---- poweroff: the phone is OFF while reminder 1 is due and stays off 90 s past it; cold boot -> posted once, worded missed ---
  SC=poweroff; fresh
  make_reminders 40 400 && {
    check_armed
    power_cycle "$(( $(jq -r '.[0].at_ms' <<<"$FIRES") + 90000 ))"
    wait_for 300 all_posted 2 || res "$SC" "reminders not posted after the cold boot"
    verify 60 "$BOOT"
    [[ ${LAST_MISSED[0]:-} == true ]] && echo "OK $SC reminder 1 worded as missed (the phone was off)" || res "$SC" "reminder 1 not worded as missed: ${LAST_MISSED[0]:-?}"
    [[ ${LAST_MISSED[1]:-} == false ]] && echo "OK $SC reminder 2 worded on time" || res "$SC" "reminder 2 wording: ${LAST_MISSED[1]:-?}"
    core_after
  }
  # ---- poweroff-ended: reminder 1's event (30 s long) is over before the phone is back: nothing is shown for it (DC-22 D1) ---
  SC=poweroff-ended; fresh
  REM_DURATIONS=30,3600 make_reminders 40 700 && {
    check_armed
    # the event ends at due + 5 min (lead) + 30 s; stay off until 30 s after that
    power_cycle "$(( $(jq -r '.[0].at_ms' <<<"$FIRES") + 360000 ))"
    k1=$(jq -r '.[0].schedule_key' <<<"$FIRES"); h1=$(sha "$k1")
    wait_for 120 bash -c "$(declare -f ra rlog); P=$P; ADB=$ADB; SER=$SER; a() { \"\$ADB\" -s \"\$SER\" \"\$@\"; }; [[ \$(rlog | grep -c \" key=$h1 \") -ge 1 ]]" || res "$SC" "the ended reminder left no receiver line after boot"
    [[ $(rlog | grep -c " key=$h1 .*discarded=true") == 1 ]] && echo "OK $SC reminder 1 discarded once (event ended while off)" || res "$SC" "reminder 1 not discarded exactly once: $(rlog | grep " key=$h1 ")"
    [[ $(shown "$(nid "$k1")") == 0 ]] && echo "OK $SC no notification for the ended event" || res "$SC" "a notification was shown for an ended event"
    FIRES=$(jq -c '[.[1]]' <<<"$FIRES")   # reminder 2 (long event) is still delivered normally
    wait_for 420 all_posted 2 || res "$SC" "second reminder not posted"
    verify 60
    probe start || res "$SC" "core did not start"
    fires | jq -e --arg k "$k1" '[.fires[].schedule_key] | index($k) == null' >/dev/null && echo "OK $SC discarded key left the fire list" || res "$SC" "discarded key still listed"
    [[ $(core_log | grep -c 'discarded (event ended)') -gt 0 ]] && echo "OK $SC core imported the discarded marker" || res "$SC" "core log has no discarded import"
  }
  # ---- update: adb install -r while an alarm is armed ----------------------------------------------------------------
  SC=update; fresh
  make_reminders 150 && {
    check_armed
    a install -r -t "$APP_APK" >/dev/null || res "$SC" "update failed"
    wait_for 30 tlog_has 'rearm after android.intent.action.MY_PACKAGE_REPLACED' && echo "OK $SC re-armed after MY_PACKAGE_REPLACED" || res "$SC" "no re-arm after the update"
    wait_for 200 all_posted 1 || res "$SC" "not posted within 200 s"
    verify 60; core_after
  }
  # ---- timezone ---------------------------------------------------------------------------------------------------
  SC=timezone; fresh
  make_reminders 150 && {
    check_armed
    NEWTZ=Asia/Tokyo; [[ $TZ0 == Asia/Tokyo ]] && NEWTZ=America/New_York
    a shell cmd alarm set-timezone "$NEWTZ" >/dev/null
    wait_for 30 tlog_has 'rearm after android.intent.action.TIMEZONE_CHANGED' && echo "OK $SC re-armed after TIMEZONE_CHANGED" || res "$SC" "no re-arm after the zone change"
    wait_for 200 all_posted 1 || res "$SC" "not posted within 200 s"
    verify 60; core_after
  }
else
  # ---- Android 12/12L: exact alarms denied -> inexact fallback and its flag; permission back -> exact and re-armed -------
  SC=inexact; fresh
  a shell cmd appops set $P SCHEDULE_EXACT_ALARM deny >/dev/null
  make_reminders 120 && {
    wait_for 15 tlog_has 'exact alarms not allowed, inexact fallback' && echo "OK $SC inexact fallback used" || res "$SC" "no inexact fallback line"
    [[ -n $(ra 'ls no_backup/exact_alarm_missing 2>/dev/null' | tr -d '\r') ]] && echo "OK $SC flag exact_alarm_missing present" || res "$SC" "flag file missing"
    a shell cmd appops set $P SCHEDULE_EXACT_ALARM allow >/dev/null
    wait_for 30 tlog_has 'rearm after android.app.action.SCHEDULE_EXACT_ALARM_PERMISSION_STATE_CHANGED' && echo "OK $SC re-armed after the permission change" || res "$SC" "no re-arm after the permission change"
    left=$(ra 'ls no_backup/exact_alarm_missing 2>/dev/null; true' | tr -d '\r'; exit "${PIPESTATUS[0]}") && [[ -z $left ]] && echo "OK $SC flag cleared after exact re-arm" || res "$SC" "flag still present or run-as failed: $left"
    wait_for 300 all_posted 1 || res "$SC" "not posted within 300 s"
    verify 60
  }
fi
((fail == 0)) && echo "ALL OK" || echo "FAILED"
exit $fail
