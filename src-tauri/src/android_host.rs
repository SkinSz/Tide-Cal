//! Rust side of the Kotlin plugin `TidePlugin` (TD-149 WP 3): host services of Android for the shell.
//! WP 3a: `startCore`, `stopCore` and `dataDir`. WP 3b: the other commands of TD-149 WP 3 (same names as in Kotlin).

use serde::Deserialize;
use serde_json::json;
use tauri::plugin::{PluginHandle, TauriPlugin};
use tauri::{AppHandle, Emitter, Manager, Wry};

struct Host(PluginHandle<Wry>);

#[derive(Deserialize)]
struct StartCore {
    ok: bool,
}

/// Registers `com.tide.app.TidePlugin` (Kotlin) under the plugin name `tide-android`.
pub fn init() -> TauriPlugin<Wry> {
    tauri::plugin::Builder::new("tide-android")
        .setup(|app, api| {
            let handle = api.register_android_plugin("com.tide.app", "TidePlugin")?;
            app.manage(Host(handle));
            // Kotlin events become window events (tide://android-resume, tide://android-insets, tide://share-in).
            // Registering waits for the plugin, so it runs off the main thread.
            let app = app.clone();
            std::thread::Builder::new().name("tide-android-events".into()).spawn(move || {
                for (event, window_event) in [
                    ("android-resume", "tide://android-resume"),
                    ("android-insets", "tide://android-insets"),
                    ("share-in", "tide://share-in"),
                    ("network-state", ""), // WP 4: goes to the core as its network_state op (handled below, no window event)
                ] {
                    let a = app.clone();
                    let ch = tauri::ipc::Channel::<serde_json::Value>::new(move |body| {
                        let payload: serde_json::Value = body.deserialize().unwrap_or(json!({}));
                        if window_event.is_empty() {
                            // network-state: {connected, ipv4}
                            let wifi = payload.get("connected").and_then(|v| v.as_bool()).unwrap_or(false);
                            let ipv4 = payload.get("ipv4").and_then(|v| v.as_str()).map(String::from);
                            network_changed(&a, wifi, ipv4);
                        } else {
                            let _ = a.emit(window_event, payload);
                        }
                        Ok(())
                    });
                    if let Err(e) = host(&app).and_then(|h| {
                        h.0.run_mobile_plugin::<serde_json::Value>("registerListener", json!({ "event": event, "handler": ch }))
                            .map_err(|e| e.to_string())
                    }) {
                        log::error!("cannot listen for {event}: {e}");
                    }
                }
            })?;
            Ok(())
        })
        .build()
}

/// What the platform last said about Wi-Fi, and a lock so the pushes to the core go out one at a time, each carrying
/// the newest report (a late thread can never put an older state after a newer one).
static LATEST_NETWORK: std::sync::Mutex<Option<(bool, Option<String>)>> = std::sync::Mutex::new(None);
static NETWORK_PUSH: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn push_latest_network(app: &AppHandle) {
    let _one_at_a_time = NETWORK_PUSH.lock().unwrap_or_else(|e| e.into_inner());
    let Some((wifi, ipv4)) = LATEST_NETWORK.lock().unwrap_or_else(|e| e.into_inner()).clone() else { return };
    // No core yet: it starts as "no Wi-Fi" and `push_current_network` runs when it is up.
    let Some(sc) = app.try_state::<crate::SidecarState>() else { return };
    let Ok(core) = crate::sidecar_handle(&sc) else { return };
    match core.call("network_state", json!({ "wifi": wifi, "ipv4": ipv4 })) {
        Ok(_) => log::info!("network_state sent to the core: wifi={wifi}"),
        Err(e) => log::warn!("network_state not delivered to the core: {e}"),
    }
}

/// A report from the platform (the plugin event "network-state"). Sent from its own thread: the callback must not block.
fn network_changed(app: &AppHandle, wifi: bool, ipv4: Option<String>) {
    *LATEST_NETWORK.lock().unwrap_or_else(|e| e.into_inner()) = Some((wifi, ipv4));
    let app = app.clone();
    let _ = std::thread::Builder::new().name("tide-network-state".into()).spawn(move || push_latest_network(&app));
}

/// Called when the core is up: asks the platform for the current state and tells the core (it started as "no Wi-Fi").
/// Blocks on the plugin: never call it from the main thread.
pub fn push_current_network(app: &AppHandle) {
    match wifi_state(app) {
        Ok(w) => {
            *LATEST_NETWORK.lock().unwrap_or_else(|e| e.into_inner()) = Some((w.connected, w.ipv4));
            push_latest_network(app);
        }
        Err(e) => log::warn!("cannot read the network state: {e}"),
    }
}

fn host(app: &AppHandle) -> Result<tauri::State<'_, Host>, String> {
    app.try_state::<Host>().ok_or_else(|| "android plugin not registered".to_string())
}

/// Binds the core service. Returns at once; the channel arrives later through `nativeAttach`.
/// Blocks on the plugin answer: never call it from the main thread.
pub fn start_core(app: &AppHandle) -> Result<bool, String> {
    let r: StartCore = host(app)?.0.run_mobile_plugin("startCore", ()).map_err(|e| e.to_string())?;
    Ok(r.ok)
}

/// After a core that ended with a fatal code (76 to 79): waits until the client has unbound it, clears the old exit
/// file, binds again. Blocks (up to about 10 s); never call it from the main thread.
pub fn restart_after_fatal(app: &AppHandle) -> Result<bool, String> {
    let r: StartCore = host(app)?.0.run_mobile_plugin("restartAfterFatal", ()).map_err(|e| e.to_string())?;
    Ok(r.ok)
}

/// `getNoBackupFilesDir()`, where the core keeps its data.
pub fn data_dir(app: &AppHandle) -> Result<String, String> {
    host(app)?.0.run_mobile_plugin("dataDir", ()).map_err(|e| e.to_string())
}

/// Unbinds the core service (no rebind). Used when the restart budget is used up or the setup is refused.
pub fn stop_core(app: &AppHandle) -> Result<(), String> {
    host(app)?.0.run_mobile_plugin::<serde_json::Value>("stopCore", ()).map(|_| ()).map_err(|e| e.to_string())
}

fn call<T: serde::de::DeserializeOwned>(app: &AppHandle, cmd: &str, args: serde_json::Value) -> Result<T, String> {
    host(app)?.0.run_mobile_plugin(cmd, args).map_err(|e| e.to_string())
}

fn call_unit(app: &AppHandle, cmd: &str, args: serde_json::Value) -> Result<(), String> {
    call::<serde_json::Value>(app, cmd, args).map(|_| ())
}

#[derive(Deserialize, Debug, PartialEq)]
pub struct WifiState {
    pub connected: bool,
    pub ipv4: Option<String>,
}

#[derive(Deserialize)]
struct Posted {
    posted: bool,
}

/// Transport Wi-Fi only; `ipv4` is the first IPv4 address of the link.
pub fn wifi_state(app: &AppHandle) -> Result<WifiState, String> {
    call(app, "wifiState", json!({}))
}

/// Hold the multicast lock only while discovering or announcing.
#[allow(dead_code)] // used from WP 6/7/8
pub fn multicast_lock(app: &AppHandle, on: bool) -> Result<(), String> {
    call_unit(app, "multicastLock", json!({ "on": on }))
}

/// `channel` is "reminders" or "attention". False when the user switched notifications off.
#[allow(dead_code)] // used from WP 6/7/8
pub fn post_notification(app: &AppHandle, channel: &str, title: &str, body: &str, id: i32) -> Result<bool, String> {
    let r: Posted = call(app, "postNotification", json!({ "channel": channel, "title": title, "body": body, "id": id }))?;
    Ok(r.posted)
}

/// One exact alarm; the receiver reads the cached fire list (`reminder_fires.json`), no core needed.
#[allow(dead_code)] // used from WP 6/7/8
pub fn arm_reminder_alarm(app: &AppHandle, at_epoch_ms: i64, token: &str) -> Result<(), String> {
    call_unit(app, "armReminderAlarm", json!({ "atEpochMs": at_epoch_ms, "token": token }))
}

#[allow(dead_code)] // used from WP 6/7/8
pub fn cancel_reminder_alarm(app: &AppHandle) -> Result<(), String> {
    call_unit(app, "cancelReminderAlarm", json!({}))
}

/// TD-149 owner decision 2 / section 6.1: "about every hour on Wi-Fi" (WorkManager's own floor is 15 minutes). The
/// desktop sweep interval of DC-13 §3.1 does not apply to the phone.
const PERIODIC_SYNC_MINUTES: i32 = 60;
/// What the platform was last told: 0 = nothing yet, 1 = job scheduled, 2 = job cancelled. The lock is held across the
/// decision and the platform call. A list read before the lock (the window's) is trusted only when it says "paired"; a
/// "none" answer is asked again inside the lock, so an old poll cannot cancel a job that a pairing just scheduled.
static PERIODIC_STATE: std::sync::Mutex<u8> = std::sync::Mutex::new(0);

/// Keeps the hourly background job in step with the paired devices: scheduled while at least one is paired, cancelled
/// when none is. `list` is an answer of `list_paired_devices` the caller already has; without one the core is asked
/// (so call it off the main thread). Only talks to the platform when the answer changed.
pub fn reconcile_periodic_sync(app: &AppHandle, list: Option<&serde_json::Value>) {
    let mut state = PERIODIC_STATE.lock().unwrap_or_else(|e| e.into_inner());
    let asked;
    let list = match list {
        Some(l) if crate::any_paired(l) => l,
        _ => {
            let Some(sc) = app.try_state::<crate::SidecarState>() else { return };
            let Ok(core) = crate::sidecar_handle(&sc) else { return };
            asked = match core.call("list_paired_devices", json!({})) {
                Ok(v) => v,
                Err(e) => return log::warn!("periodic sync: cannot list the paired devices: {e}"),
            };
            &asked
        }
    };
    let want = if crate::any_paired(list) { 1 } else { 2 };
    if *state == want {
        return;
    }
    let r = if want == 1 { schedule_periodic_sync(app, PERIODIC_SYNC_MINUTES) } else { cancel_periodic_sync(app) };
    match r {
        Ok(()) => {
            *state = want;
            log::info!("periodic sync job {}", if want == 1 { "scheduled (60 minutes)" } else { "cancelled (no paired device)" });
        }
        Err(e) => {
            *state = 0; // try again at the next change
            log::warn!("periodic sync job not updated: {e}");
        }
    }
}

/// WorkManager periodic work (at least 15 minutes); the worker syncs headless for up to 60 s.
pub fn schedule_periodic_sync(app: &AppHandle, minutes: i32) -> Result<(), String> {
    call_unit(app, "schedulePeriodicSync", json!({ "minutes": minutes }))
}

pub fn cancel_periodic_sync(app: &AppHandle) -> Result<(), String> {
    call_unit(app, "cancelPeriodicSync", json!({}))
}

/// UTF-8 text of a content URI, at most 8 MiB.
#[allow(dead_code)] // used from WP 6/7/8
pub fn read_uri(app: &AppHandle, uri: &str) -> Result<String, String> {
    call(app, "readUri", json!({ "uri": uri }))
}

/// Writes `text` (UTF-8) to a content URI; returns the byte count.
#[allow(dead_code)] // used from WP 6/7/8
pub fn write_uri(app: &AppHandle, uri: &str, text: &str) -> Result<u64, String> {
    call(app, "writeUri", json!({ "uri": uri, "text": text }))
}

/// Opens the system share sheet for a `text/calendar` file.
#[allow(dead_code)] // used from WP 6/7/8
pub fn share_file(app: &AppHandle, name: &str, text: &str) -> Result<(), String> {
    call_unit(app, "shareFile", json!({ "name": name, "text": text, "mime": "text/calendar" }))
}

#[allow(dead_code)] // used from WP 6/7/8
pub fn open_battery_settings(app: &AppHandle) -> Result<(), String> {
    call_unit(app, "openBatterySettings", json!({}))
}

/// `{enabled, needs_request, can_ask}`: whether reminders can be shown, whether the permission is missing (Android 13+), and whether the system dialog has not been shown yet (Tide asks once).
pub fn notification_permission_state(app: &AppHandle) -> Result<serde_json::Value, String> {
    call(app, "notificationPermissionState", json!({}))
}

/// Shows the system permission dialog when it can be shown; answers with the same state as `notification_permission_state`.
pub fn request_notification_permission(app: &AppHandle) -> Result<serde_json::Value, String> {
    call(app, "requestNotificationPermission", json!({}))
}

pub fn open_notification_settings(app: &AppHandle) -> Result<(), String> {
    call_unit(app, "openNotificationSettings", json!({}))
}

/// `{allowed, fallback_in_use}`: exact alarms allowed, and whether the last alarm had to be inexact (up to an hour late).
pub fn exact_alarm_state(app: &AppHandle) -> Result<serde_json::Value, String> {
    call(app, "exactAlarmState", json!({}))
}

pub fn open_alarm_settings(app: &AppHandle) -> Result<(), String> {
    call_unit(app, "openAlarmSettings", json!({}))
}

/// Light or dark icons in the status and navigation bar, following the page theme ("light" | "dark").
pub fn set_system_bars(app: &AppHandle, theme: &str) -> Result<(), String> {
    call_unit(app, "setSystemBars", json!({ "theme": theme }))
}

/// The last known window insets in dp: `{top, bottom, left, right, ime}`.
pub fn insets(app: &AppHandle) -> Result<serde_json::Value, String> {
    call(app, "insets", json!({}))
}
