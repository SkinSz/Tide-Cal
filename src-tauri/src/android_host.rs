//! Rust side of the Kotlin plugin `TidePlugin` (TD-149 WP 3): host services of Android for the shell.
//! WP 3a: `startCore` and `dataDir`; the other commands of WP 3 follow in 3b.

use serde::Deserialize;
use tauri::plugin::{PluginHandle, TauriPlugin};
use tauri::{AppHandle, Manager, Wry};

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
