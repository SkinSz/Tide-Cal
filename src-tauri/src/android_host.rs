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
            // Kotlin events become window events (tide://android-back, tide://android-resume, tide://share-in).
            // Registering waits for the plugin, so it runs off the main thread.
            let app = app.clone();
            std::thread::Builder::new().name("tide-android-events".into()).spawn(move || {
                for (event, window_event) in [
                    ("android-back", "tide://android-back"),
                    ("android-resume", "tide://android-resume"),
                    ("share-in", "tide://share-in"),
                    ("network-state", ""), // WP 4: becomes the core's network_state op; nothing consumes it yet
                ] {
                    let a = app.clone();
                    let ch = tauri::ipc::Channel::<serde_json::Value>::new(move |body| {
                        if !window_event.is_empty() {
                            let payload: serde_json::Value = body.deserialize().unwrap_or(json!({}));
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

fn host(app: &AppHandle) -> Result<tauri::State<'_, Host>, String> {
    app.try_state::<Host>().ok_or_else(|| "android plugin not registered".to_string())
}

/// Binds the core service. Returns at once; the channel arrives later through `nativeAttach`.
/// Blocks on the plugin answer: never call it from the main thread.
pub fn start_core(app: &AppHandle) -> Result<bool, String> {
    let r: StartCore = host(app)?.0.run_mobile_plugin("startCore", ()).map_err(|e| e.to_string())?;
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
#[allow(dead_code)] // used from WP 6/7/8
pub struct WifiState {
    pub connected: bool,
    pub ipv4: Option<String>,
}

#[derive(Deserialize)]
struct Posted {
    posted: bool,
}

/// Transport Wi-Fi only; `ipv4` is the first IPv4 address of the link.
#[allow(dead_code)] // used from WP 6/7/8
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

/// WorkManager periodic work (at least 15 minutes); the worker syncs headless for up to 60 s.
#[allow(dead_code)] // used from WP 6/7/8
pub fn schedule_periodic_sync(app: &AppHandle, minutes: i32) -> Result<(), String> {
    call_unit(app, "schedulePeriodicSync", json!({ "minutes": minutes }))
}

#[allow(dead_code)] // used from WP 6/7/8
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
