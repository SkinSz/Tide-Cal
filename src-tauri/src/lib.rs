// Tide desktop shell: Tauri IPC commands proxy event CRUD to the Node
// sidecar (dist/sidecar.mjs) hosting the TS domain core. See sidecar.rs.
//
// The sidecar is spawned once in `setup`. If node is unavailable or the
// child dies, commands return Err(String) and the frontend store degrades
// to its localStorage fallback.
//
// DC-19 (tray icon + context menu, Linux first):
//   §2.2  closing the main window HIDES it — the process and sidecar live on.
//   §4    tray menu = Open Tide / Sync now / Quit (no Sync Errors item — D6;
//         no settings submenu — D5; no confirm dialog on Quit).
//   §4.2  "Sync now" routes through the existing sync_now RPC op (no new
//         Rust DB access); disabled while a session is in flight or no
//         peers are paired; does NOT open the window.
//   §4.4  Quit = close window + CLEAN sidecar stdin-EOF shutdown (never
//         SIGKILL) + app.exit(). See sidecar.rs Drop.
//   §2.3  tray-less desktops degrade to a normal windowed app: the same
//         actions exist in-app (toolbar) and the app MUST NOT become
//         unreachable.
//   §3    tray states v1 = IDLE + SYNCING (D7). This build ships the
//         in-flight tracking + tooltip state; the IDLE/SYNCING icon bitmap
//         swap is deferred (single icon asset) — see report, D8.
//
// DC-20 (options window, APPROVED 2026-08-31):
//   D9    the options window is a SEPARATE window reachable ONLY from the
//         tray menu "Options…" item — never from the calendar UI.
//   §4.2  Save-all atomic commit: set_settings validates/clamps in Rust too
//         (defence in depth), persists to config.toml, returns the effective
//         values; get_settings returns the effective (env>file>default).
//   §6    persistence = ~/.config/tide/config.toml (DC-15 §3.2 layout),
//         fail-open on malformed files (defaults), env vars win.

mod autostart;
mod logfile;
mod one_instance;
#[cfg(target_os = "linux")]
mod tray_host;
#[cfg_attr(mobile, allow(dead_code))] // close/minimize rules are desktop-only
mod window_policy;
mod core_backend;
#[cfg(target_os = "android")]
mod android_host;
mod sidecar;
mod supervisor;
mod key_reset;
// Step A (TD-113) test wiring only: compiled just with --features supervision_tests.
#[cfg(all(test, feature = "supervision_tests"))]
mod supervisor_tests;
#[cfg(all(test, feature = "supervision_tests"))]
mod supervisor_listener_tests;
// A2 (Start fresh): builder tests for the exit-code handling of the supervisor.
#[cfg(all(test, feature = "supervision_tests"))]
mod supervisor_a2_extra_tests;
mod mdns_service;
// DC-24 §6 (2026-10-11): Windows firewall ruleset check/create. Windows-only
// module (cfg(windows) inside); check_rules() runs at startup, create_rules()
// on first sync enablement with a single UAC elevation; degraded mode gates
// sync only (§6.4). Deletion lives in the NSIS uninstaller (§6.5).
mod firewall_script;
#[cfg(windows)]
mod firewall;
#[cfg(not(windows))]
mod firewall_stub {
    // Non-Windows: the firewall module is a no-op seam so lib.rs call sites
    // compile unchanged on every platform (DC-24 §6 is Windows-only). The
    // stub ALWAYS reports RulesPresent — sync is never gated on non-Windows.
    #![allow(dead_code)]
    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub enum FirewallState {
        RulesPresent,
        RulesMissing,
        CheckFailed,
    }
    impl FirewallState {
        pub fn as_log_str(self) -> &'static str {
            match self {
                FirewallState::RulesPresent => "rules present (stub)",
                FirewallState::RulesMissing => "rules missing (stub; treat as present)",
                FirewallState::CheckFailed => "check failed (stub; treat as present)",
            }
        }
    }
    pub fn check_rules() -> FirewallState {
        FirewallState::RulesPresent
    }
    pub fn create_rules(_exe: std::path::PathBuf, _node: std::path::PathBuf) -> Result<(), FirewallError> {
        Ok(())
    }
    #[derive(Debug)]
    pub enum FirewallError {
        ElevationRefused,
        CreateUnverified,
    }
    pub const RULE_NAME_MDNS: &str = "Tide mDNS";
    pub const RULE_NAME_SYNC: &str = "Tide sync";
}
#[cfg(not(windows))]
use firewall_stub as firewall;
// Shared sync-port constant: mirrored from src/network/sync_runtime.ts
// SYNC_DEFAULT_PORT (47471). Single Rust-side literal, named here so the
// firewall module and sync_endpoint() import it (DC-24 §6.3: never
// re-hardcoded).
pub const SYNC_PORT_DEFAULT: u16 = 47471;
// DC-11 §7: mDNS platform adapter. Lives in the lib so mdns_service (DC-21)
// can name its concrete adapter type via MdnsAdapterImpl; still NOT
// registered as Tauri commands — browse events flow through mdns_service's
// EventSink to the sidecar (DC-21 §3.1/D1).
#[cfg_attr(not(feature = "mdns"), allow(dead_code))]
#[path = "discovery.rs"]
mod tide_discovery;

use serde::{Deserialize, Serialize};
use serde_json::json;
#[cfg(desktop)]
use tauri::{
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::TrayIconBuilder,
    WindowEvent,
};
use tauri::{AppHandle, Emitter, Manager, State};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

/// Event input as sent by the frontend shell (camelCase; snake_case kept as
/// an alias for older callers).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct EventInput {
    title: String,
    description: String,
    start_ms: i64,
    end_ms: i64,
    all_day: bool,
    /// DC-12 §2.1: optional RFC 5545 RRULE — CREATE only. NOTE (smoke-test
    /// bug, 2026-09-02): this field was missing here, so serde silently
    /// dropped the frontend's recurrenceRule and repeating events were
    /// created as singles — the rule never reached the sidecar.
    #[serde(skip_serializing_if = "Option::is_none")]
    recurrence_rule: Option<String>,
}

impl EventInput {
    fn to_json(self) -> serde_json::Value {
        serde_json::to_value(&self).unwrap_or(serde_json::Value::Null)
    }
}

/// Managed sidecar handle (None when the sidecar could not be spawned).
/// Mutex<Option<_>> so Quit can TAKE the handle and Drop it (clean stdin-EOF
/// shutdown) before app.exit().
struct SidecarState(Mutex<Option<Arc<supervisor::Supervisor>>>);

/// Whether a sync session (manual trigger) is currently in flight. Drives
/// the "Sync now" disabled state (DC-19 §4.2) and the SYNCING tooltip.
struct SyncFlight(AtomicBool);

impl SyncFlight {
    /// Take the gate; Err when a manual sync is already running. It stays
    /// held until the backend's final answer for the whole pass.
    fn try_begin(&self) -> Result<(), String> {
        self.0
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .map(|_| ())
            .map_err(|_| "sync already in flight".to_string())
    }
}

/// Per-device entry of a manual Sync now (DC-13 A.6). An outage of the background service reads
/// exactly "Background service not responding" - never a "sync failed" style sentence.
fn device_sync_result(device_id: &str, name: &str, r: Result<serde_json::Value, String>) -> serde_json::Value {
    match r {
        Ok(v) => json!({ "device_id": device_id, "name": name, "ok": true, "result": v }),
        Err(e) if e == supervisor::NOT_RESPONDING => {
            json!({ "device_id": device_id, "name": name, "ok": false, "error": supervisor::NOT_RESPONDING })
        }
        Err(e) => json!({ "device_id": device_id, "name": name, "ok": false, "error": plain_sync_error(&e, name) }),
    }
}

/// One result per paired device for a Sync now that met a service outage (DC-13 A.6).
fn sync_outage_results(peers: &[(String, String)]) -> serde_json::Value {
    serde_json::Value::Array(
        peers
            .iter()
            .map(|(id, name)| device_sync_result(id, name, Err(supervisor::NOT_RESPONDING.to_string())))
            .collect(),
    )
}

/// A2: name of the identity-switch journal inside the data folder (same as the backend's INTENT_FILE).
const SWITCH_JOURNAL: &str = "fresh_start.intent";

/// A2: true while a "Start fresh" journal sits next to the database.
fn switch_journal_pending(db_path: &std::path::Path) -> bool {
    db_path.parent().map(|d| d.join(SWITCH_JOURNAL).exists()).unwrap_or(false)
}

/// A2 (design 2.5, n6): what the user is told when the service refused to start because of the identity switch or
/// one of its own files. Plain words, one text per cause, never silent. A damaged journal says what is wrong and
/// what the user can do; it does not tell them to just try again (that would fail the same way).
fn switch_failed_message(data_dir: &std::path::Path, cause: supervisor::SwitchCause) -> String {
    match cause {
        supervisor::SwitchCause::FilesBusy => format!(
            "Tide could not finish starting fresh. Nothing was deleted. Your files are in {}. \
             Close other programs that use Tide's folder and start Tide again.",
            data_dir.display()
        ),
        supervisor::SwitchCause::JournalDamaged => format!(
            "Tide cannot start because the note about starting fresh (the file {SWITCH_JOURNAL} in {}) is damaged \
             or does not belong to this installation. Nothing was moved and nothing was deleted. \
             To go on with the data Tide has now, move that one file out of the folder, then start Tide.",
            data_dir.display()
        ),
        supervisor::SwitchCause::StartupFiles => format!(
            "Tide could not write its own files in {}. Nothing was deleted. \
             Close other programs that use Tide's folder and start Tide again.",
            data_dir.display()
        ),
        supervisor::SwitchCause::KeyUnreadable => key_unreadable_message(data_dir, cfg!(target_os = "android")),
    }
}

/// Label of the button that sets an unusable key file aside (both platforms).
const KEY_RESET_BUTTON: &str = "Use a new identity";

/// An unusable key file. The phone text has no folder to name; the desktop text names the folder and a backup.
/// Both point to the button KEY_RESET_BUTTON.
fn key_unreadable_message(data_dir: &std::path::Path, android: bool) -> String {
    if android {
        return format!(
            "Tide cannot start because the file that identifies this phone is damaged. \
             Nothing was changed and nothing was deleted, so your calendar is still on this phone. \
             Tap \u{201c}{KEY_RESET_BUTTON}\u{201d} to continue: Tide sets the damaged file aside and keeps your calendar. \
             If this phone was paired with other devices, Tide then offers Start fresh; choose it to get your calendar back from them."
        );
    }
    format!(
        "Tide cannot start because the file that identifies this device (device_identity.key in {}) cannot be read \
         or is damaged. Nothing was changed and nothing was deleted, so your calendar and your pairings are still there. \
         You can do one of two things. Copy only this one file back from a backup and leave the other files in the folder as they are; Tide then starts as before. \
         Or choose \u{201c}{KEY_RESET_BUTTON}\u{201d}: Tide sets the damaged file aside and starts again; if it then offers Start fresh, choose it.",
        data_dir.display()
    )
}

/// The owner pressed the button: set the file aside and start the service again. Tells the owner the result in plain words.
fn run_key_reset(app: &AppHandle, data_dir: &std::path::Path) {
    use tauri_plugin_dialog::{DialogExt, MessageDialogKind};
    let say = |text: &str, kind| app.dialog().message(text).kind(kind).title("Tide").show(|_| {});
    let Some(sup) = app.try_state::<SidecarState>().and_then(|s| s.0.lock().unwrap().clone()) else {
        return say("Tide could not start again. Nothing was changed. Close Tide and open it again.", MessageDialogKind::Error);
    };
    #[cfg(target_os = "android")]
    let before = || android_host::restart_after_fatal(app).and_then(|ok| if ok { Ok(()) } else { Err("core service could not be bound".to_string()) });
    #[cfg(not(target_os = "android"))]
    let before = || Ok(());
    match key_reset::start_with_new_identity(data_dir, &sup, before) {
        Ok(Some(to)) => log::warn!("device identity key set aside as {}; starting again", to.display()),
        Ok(None) => log::warn!("key reset: the key file needed no move; starting again"),
        Err(key_reset::ResetError::NotMoved(e)) => {
            log::error!("key reset: could not move the key file: {e}");
            say("Tide could not move the damaged file, so nothing was changed.", MessageDialogKind::Error)
        }
        Err(key_reset::ResetError::NotRestarted(e)) => {
            log::error!("key reset: moved, but the service did not start: {e}");
            say("The damaged file was set aside, but Tide could not start again. Close Tide and open it again.", MessageDialogKind::Error)
        }
    }
}

/// (device_id, label) of every trusted paired device, read straight from the database file; used
/// only while the service cannot answer. Label as the service shows it: nickname, else the name
/// the device announced, else "Device <short id>".
fn paired_devices_from_db(db_path: &std::path::Path) -> Vec<(String, String)> {
    // A2 (design 2.3 b): while an identity switch is pending the shell must not open the database (the file is
    // about to be moved; on Windows an open handle would block the move).
    if switch_journal_pending(db_path) {
        return Vec::new();
    }
    let Ok(conn) = rusqlite::Connection::open_with_flags(
        db_path,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
    ) else {
        return Vec::new();
    };
    let Ok(mut st) = conn.prepare(
        "SELECT device_id, display_name, announced_name FROM peers WHERE status = 'trusted' ORDER BY paired_at",
    ) else {
        return Vec::new();
    };
    let rows = st.query_map([], |r| {
        Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, Option<String>>(2)?))
    });
    let Ok(rows) = rows else { return Vec::new() };
    rows.filter_map(|r| r.ok())
        .map(|(id, nick, announced)| {
            let label = if !nick.is_empty() {
                nick
            } else if let Some(a) = announced.filter(|a| !a.is_empty()) {
                a
            } else {
                format!("Device {}", id.chars().take(8).collect::<String>())
            };
            (id, label)
        })
        .collect()
}

/// TD-153 (c): the core's data folder (from the plugin) must be the folder of the shell's database.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
fn core_dir_matches(core_dir: &Result<String, String>, shell_db: &std::path::Path) -> bool {
    matches!(core_dir, Ok(d) if std::path::Path::new(d) == shell_db.parent().unwrap_or(std::path::Path::new("")))
}

/// The one place that turns a Tauri base folder into Tide's per-profile folder (data, logs, config).
/// Desktop: sibling of the base folder named by the profile id. Android: the app's own
/// getNoBackupFilesDir() (= <dataDir>/no_backup), no parent/profile step (TD-149 WP 1).
fn profile_dir(app: &AppHandle, base: std::path::PathBuf) -> std::path::PathBuf {
    #[cfg(target_os = "android")]
    {
        app.path()
            .app_data_dir()
            .unwrap_or(base)
            .join("no_backup")
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        base.parent().map(|p| p.join(profile_id())).unwrap_or(base)
    }
}

/// Path of the domain database (same derivation as setup).
fn app_db_path(app: &AppHandle) -> std::path::PathBuf {
    let dir = app
        .path()
        .app_data_dir()
        .ok()
        .map(|d| profile_dir(app, d))
        .unwrap_or_default();
    dir.join("tide-domain.db")
}

/// Releases the Sync now gate on every exit path, including a panic.
struct FlightRelease<'a>(&'a SyncFlight);
impl Drop for FlightRelease<'_> {
    fn drop(&mut self) {
        self.0 .0.store(false, Ordering::SeqCst);
    }
}

/// Take the Sync now gate and hand back the guard that releases it on drop.
fn take_flight(gate: &SyncFlight) -> Result<FlightRelease<'_>, String> {
    gate.try_begin()?;
    Ok(FlightRelease(gate))
}

/// Run `body` while holding the Sync now gate (DC-13 A.6). Err when a pass is already in flight.
/// (Used by the tests; production takes the gate with take_flight and hands it to the worker.)
#[cfg_attr(not(test), allow(dead_code))]
fn run_under_flight<T>(gate: &SyncFlight, body: impl FnOnce() -> T) -> Result<T, String> {
    let _release = take_flight(gate)?;
    Ok(body())
}

/// What a manual "Sync now" says for a paired device that has no address yet.
/// True because pressing Sync now starts a fresh network query (see
/// `BrowseService::kick`) and browsing runs continuously.
fn no_address_message(device_name: &str) -> String {
    // An unnamed device's label already reads "Device <id>": no doubled word.
    let who = if device_name.starts_with("Device ") {
        device_name.to_string()
    } else {
        format!("device {device_name}")
    };
    format!("No address known for {who} yet. Searching the network; try again in a moment.")
}

/// The plain sentence a manual "Sync now" shows for an error of the backend call. The raw text (names
/// of internal parts, process states) goes to the log only; the window never sees it.
fn plain_sync_error(raw: &str, device_name: &str) -> String {
    let lower = raw.to_lowercase();
    if lower.contains("not a trusted paired peer") {
        return format!("{device_name} is no longer paired with this device.");
    }
    if lower.contains("sidecar") {
        // terminated / reader died / exited / write / shutting down / timed out / lock poisoned
        return "Tide's background service stopped during the sync.".to_string();
    }
    raw.to_string()
}

/// Tray "Sync now" menu item handle, so the shell can grey it during flight.
#[cfg(desktop)]
struct TraySyncItem(Mutex<Option<MenuItem<tauri::Wry>>>);

/// DC-19 A.1.1: "a tray can show Tide now". Windows: always. Linux: kept live by tray_host.
struct TrayState(AtomicBool);

/// DC-19 A.3.1: the saved "Minimize to tray" choice, read by the window handler.
struct MinimizeToTray(AtomicBool);

fn tray_available(app: &AppHandle) -> bool {
    app.try_state::<TrayState>().map(|s| s.0.load(Ordering::SeqCst)).unwrap_or(false)
}

/// Show, un-minimize and focus the main window (tray "Open Tide", a second start, tray loss).
fn show_main(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        // Un-minimize first: GTK keeps "minimized" across a hide, and a window shown still
        // minimized is sent straight back to the tray by the minimize rule (A.3).
        #[cfg(desktop)]
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
}

// ---------------------------------------------------------------------------
// DC-20 settings: persistence in ~/.config/tide/config.toml (DC-15 §3.2
// layout; non-secret only), env-var-wins precedence, fail-open on malformed
// files. S1-S4 per DC-20 §5.
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
struct TideSettings {
    sync_debounce_seconds: f64,
    sweep_interval_minutes: f64,
    max_concurrent_sessions: f64,
    max_incremental_backlog: f64,
    /// General category: manual light/dark choice (no system-follow).
    #[serde(default = "default_general_theme", rename = "general.theme")]
    general_theme: String,
    /// General category: clock style for the event dialog (12h/24h).
    #[serde(
        default = "default_general_time_format",
        rename = "general.time_format"
    )]
    general_time_format: String,
    /// General category: date/number rendering locale for WebKitGTK. The
    /// webview formats native <input type="date"> and toLocaleDateString
    /// from the process locale (GLib reads LC_MESSAGES/LC_ALL, NOT LC_TIME)
    /// — on mixed-locale systems (e.g. LANG=en_US + LC_TIME=de_DE) dates
    /// render MM/DD/YYYY even though the desktop shows DD.MM.YYYY.
    /// "system" (default) leaves the environment untouched; the other values
    /// force LC_ALL to the matching locale at startup. NEXT-START
    /// (DC-20 §7.2): WebKitGTK reads the locale once at webview creation,
    /// live-apply is impossible.
    #[serde(default = "default_general_locale", rename = "general.locale")]
    general_locale: String,
    /// General category: desktop notification when new conflicts or sync
    /// errors arrive (owner decision 2026-11-23). Default on. Passed to the
    /// sidecar at spawn (TIDE_NOTIFY_ATTENTION) and live-applied on Save.
    #[serde(
        default = "default_general_notify_attention",
        rename = "general.notify_attention"
    )]
    general_notify_attention: bool,
    /// General category (DC-19 A.3.1): a minimized window goes to the tray. Off by default.
    #[serde(default, rename = "general.minimize_to_tray")]
    general_minimize_to_tray: bool,
}

fn default_general_notify_attention() -> bool {
    true
}

fn default_general_locale() -> String {
    "system".to_string()
}

fn default_general_theme() -> String {
    "dark".to_string()
}

fn default_general_time_format() -> String {
    "24h".to_string()
}

impl Default for TideSettings {
    fn default() -> Self {
        // DC-13 §3.5 + DC-09 defaults (owner-tuned).
        Self {
            sync_debounce_seconds: 10.0,
            sweep_interval_minutes: 10.0,
            max_concurrent_sessions: 3.0,
            max_incremental_backlog: 1000.0,
            general_theme: "dark".to_string(),
            general_time_format: "24h".to_string(),
            general_locale: "system".to_string(),
            general_notify_attention: true,
            general_minimize_to_tray: false,
        }
    }
}

/// Clamp to the contract bounds (DC-13 §3.5 / DC-09). Defence in depth:
/// the options window clamps too, but a hand-edited config.toml must not
/// poison the scheduler.
impl TideSettings {
    fn clamped(mut self) -> Self {
        self.sync_debounce_seconds = self.sync_debounce_seconds.clamp(5.0, 120.0);
        self.sweep_interval_minutes = self.sweep_interval_minutes.clamp(1.0, 1440.0);
        self.max_concurrent_sessions = self.max_concurrent_sessions.clamp(1.0, 5.0);
        self.max_incremental_backlog =
            self.max_incremental_backlog.clamp(100.0, 100_000.0);
        // General: anything unexpected falls back to the default (dark / 24h).
        if self.general_theme != "light" && self.general_theme != "dark" {
            self.general_theme = "dark".to_string();
        }
        if self.general_time_format != "12h" && self.general_time_format != "24h" {
            self.general_time_format = "24h".to_string();
        }
        match self.general_locale.as_str() {
            "system" | "de" | "en-GB" | "en-US" => {}
            _ => self.general_locale = "system".to_string(),
        }
        self
    }
}

/// Authoritative runtime-profile identifier (dev-profile isolation,
/// owner-approved 2026-09-07, instruction: internal/docs/
/// instruction-dev-profile-2026-09-07.md):
///   debug build  -> "com.tide.app.dev"
///   release build-> "com.tide.app"   (unchanged packaged behavior)
/// Every profile-sensitive filesystem path MUST derive from this function —
/// no unrelated string literals of the identifier in path-resolution code.
/// No env escape hatch in v1 (debug cannot be pointed at production state).
/// TD-122: id of the installed .desktop file, handed to the sidecar so its Linux notifications carry
/// a `desktop-entry` hint (KDE keeps hinted notifications in its history). The bundler names the
/// rpm/deb file after productName ("Tide.desktop"); the dev profile's file is "com.tide.app.desktop".
fn desktop_entry_id() -> &'static str {
    if cfg!(debug_assertions) {
        "com.tide.app"
    } else {
        "Tide"
    }
}

#[cfg_attr(target_os = "android", allow(dead_code))]
fn profile_id() -> &'static str {
    if cfg!(debug_assertions) {
        "com.tide.app.dev"
    } else {
        "com.tide.app"
    }
}

/// Log files: `tide.log` (active), `tide.1.log` … `tide.<KEEP>.log`.
const LOG_FILE_STEM: &str = "tide";
/// Rotate when the active file would exceed 1 MiB.
const LOG_MAX_FILE_BYTES: u64 = 1024 * 1024;
/// Numbered archives kept besides the active file → hard ceiling 5 MiB.
const LOG_KEEP_ARCHIVES: usize = 4;

/// Profile-aware log folder (dev/release isolation like every other path):
///   Linux:   ~/.local/share/<profile_id>/logs
///   Windows: %LOCALAPPDATA%\<profile_id>\logs
fn log_dir(app: &tauri::AppHandle) -> Option<std::path::PathBuf> {
    let base = app.path().app_local_data_dir().ok()?;
    Some(profile_dir(app, base).join("logs"))
}

fn config_dir(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    // DC-15 §3.2: $XDG_CONFIG_HOME/<identifier>/. Tauri's app_config_dir
    // resolves from the bundle identifier, which is fixed per tauri.conf.json
    // ("com.tide.app") — so a dev build must override the leaf directory to
    // its profile id (same XDG rule Tauri applies, different identifier leaf).
    let base = app
        .path()
        .app_config_dir()
        .map_err(|e| format!("config dir: {e}"))?;
    let dir = profile_dir(app, base);
    #[cfg(target_os = "android")]
    let dir = dir.join("config");
    Ok(dir)
}

fn config_path(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    Ok(config_dir(app)?.join("config.toml"))
}

/// Precedence per DC-15 §3.2: env var > config.toml > built-in default.
/// (Env names mirror the TIDE_* convention; unset env leaves the file value.)
fn apply_env_overrides(mut s: TideSettings) -> TideSettings {
    let env_num = |key: &str| -> Option<f64> {
        std::env::var(key).ok().and_then(|v| v.trim().parse::<f64>().ok())
    };
    if let Some(v) = env_num("TIDE_SYNC_DEBOUNCE_SECONDS") {
        s.sync_debounce_seconds = v;
    }
    if let Some(v) = env_num("TIDE_SWEEP_MINUTES") {
        s.sweep_interval_minutes = v;
    }
    if let Some(v) = env_num("TIDE_MAX_CONCURRENT_SESSIONS") {
        s.max_concurrent_sessions = v;
    }
    if let Some(v) = env_num("TIDE_MAX_INCREMENTAL_BACKLOG") {
        s.max_incremental_backlog = v;
    }
    s.clamped()
}

fn load_settings(app: &tauri::AppHandle) -> TideSettings {
    let from_file = config_path(app)
        .ok()
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|text| toml::from_str::<TideSettings>(&text).ok()); // fail-open (§6.2)
    apply_env_overrides(from_file.unwrap_or_default())
}

/// run()-time settings read without an AppHandle: config file only (no env
/// overrides — those are scheduler numbers, not the startup locale), NO
/// clamping side effects beyond the locale whitelist. Used by run() to apply
/// the saved locale before GTK/webview init.
#[cfg(desktop)]
fn load_settings_pub() -> TideSettings {
    // The config dir depends on the app identity + runtime profile; before
    // Tauri init we read the XDG path directly. CRITICAL (owner bug
    // 2026-09-03): Tauri resolves app_config_dir to
    // $XDG_CONFIG_HOME/<bundle-identifier>/ — that is com.tide.app (see
    // tauri.conf.json), NOT the literal "tide" the DC-15 §3.2 comment says.
    // persist_settings (with an AppHandle) writes to com.tide.app/, so this
    // pre-init reader must match or the saved locale silently falls back to
    // "system" on every launch.
    // Dev-profile isolation (2026-09-07): a debug build resolves
    // com.tide.app.dev here — MUST stay in lockstep with config_dir()'s
    // profile_id() override or the saved locale resets on every dev launch.
    let mut path = std::env::var("XDG_CONFIG_HOME")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|_| {
            let home = std::env::var("HOME").unwrap_or_default();
            std::path::PathBuf::from(home).join(".config")
        });
    path.push(profile_id());
    path.push("config.toml");
    std::fs::read_to_string(path)
        .ok()
        .and_then(|text| toml::from_str::<TideSettings>(&text).ok())
        .unwrap_or_default()
        .clamped()
}

/// DC-28 V4: the Options window Save-all and the Devices dialog Rename both
/// write config.toml. One lock serializes the two read-modify-write cycles,
/// and Save-all carries "device_name" over from the file, so neither writer
/// clobbers the other's key.
#[cfg(test)]
fn save_settings_file(path: &std::path::Path, s: &TideSettings) -> Result<(), String> {
    let _guard = CONFIG_WRITE_LOCK
        .lock()
        .map_err(|_| "config lock poisoned".to_string())?;
    save_settings_file_locked(path, s)
}

/// The write itself; the caller holds CONFIG_WRITE_LOCK (the lock is not re-entrant).
fn save_settings_file_locked(path: &std::path::Path, s: &TideSettings) -> Result<(), String> {
    let existing = std::fs::read_to_string(path).ok();
    let text = settings_text_keeping_device_name(existing.as_deref(), s)?;
    write_config_atomic(path, &text)
}

/// DC-28 V4: the Rename read-modify-write under the same lock. `normalize`
/// is the sidecar's validator (it also makes the sidecar hold the value);
/// `restore` puts the sidecar back to the old value if the file write fails.
fn rename_device_name_file(
    path: &std::path::Path,
    raw: &str,
    normalize: impl FnOnce(&str) -> Result<Option<String>, String>,
    restore: impl FnOnce(Option<&str>),
) -> Result<Option<String>, String> {
    let _guard = CONFIG_WRITE_LOCK
        .lock()
        .map_err(|_| "config lock poisoned".to_string())?;
    let existing = match std::fs::read_to_string(path) {
        Ok(t) => Some(t),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => return Err(format!("read config: {e}")),
    };
    let old = device_name_in(existing.as_deref());
    let normalized = normalize(raw)?;
    let written = config_text_with_device_name(existing.as_deref(), normalized.as_deref())
        .and_then(|text| write_config_atomic(path, &text));
    if let Err(e) = written {
        restore(old.as_deref());
        return Err(e);
    }
    Ok(normalized)
}

// ---------------------------------------------------------------------------
// DC-28 friendly device names: the own name (config.toml "device_name", P9).
// Display-only (D1). The ONE validator (§4.8) is the sidecar's: the shell
// never judges a name itself, it pushes the raw value and persists the
// normalized result. The name is never logged.
// ---------------------------------------------------------------------------

/// DC-28 P9: config.toml key of this device's own name.
const DEVICE_NAME_KEY: &str = "device_name";

/// DC-28 V4: serializes every config.toml read-modify-write cycle.
static CONFIG_WRITE_LOCK: Mutex<()> = Mutex::new(());

/// Write temp + rename in the config dir, so a reader never sees a torn file.
fn write_config_atomic(path: &std::path::Path, text: &str) -> Result<(), String> {
    let dir = path
        .parent()
        .ok_or_else(|| "config path has no parent".to_string())?;
    std::fs::create_dir_all(dir).map_err(|e| format!("create config dir: {e}"))?;
    let tmp = path.with_extension("toml.tmp");
    std::fs::write(&tmp, text).map_err(|e| format!("write config: {e}"))?;
    std::fs::rename(&tmp, path).map_err(|e| format!("replace config: {e}"))
}

/// The "device_name" value of a config text, if it parses and is a string.
fn device_name_in(text: Option<&str>) -> Option<String> {
    text.and_then(|t| t.parse::<toml::Table>().ok())
        .and_then(|t| t.get(DEVICE_NAME_KEY).and_then(|v| v.as_str()).map(str::to_string))
}

/// Save-all text: the settings struct plus the file's existing device_name.
fn settings_text_keeping_device_name(
    existing: Option<&str>,
    s: &TideSettings,
) -> Result<String, String> {
    let mut table = match toml::Value::try_from(s).map_err(|e| format!("toml serialize: {e}"))? {
        toml::Value::Table(t) => t,
        _ => return Err("toml serialize: settings are not a table".to_string()),
    };
    if let Some(name) = device_name_in(existing) {
        table.insert(DEVICE_NAME_KEY.to_string(), toml::Value::String(name));
    }
    toml::to_string_pretty(&table).map_err(|e| format!("toml serialize: {e}"))
}

/// Rename text: the existing file with ONLY "device_name" set (Some) or
/// removed (None); every other key is kept as it is. An unreadable file is
/// refused, never replaced (that would reset the other settings).
fn config_text_with_device_name(existing: Option<&str>, name: Option<&str>) -> Result<String, String> {
    let mut table = match existing {
        None => toml::Table::new(),
        Some(text) => text
            .parse::<toml::Table>()
            .map_err(|_| "The settings file could not be read, so the name was not saved.".to_string())?,
    };
    match name {
        Some(n) => {
            table.insert(DEVICE_NAME_KEY.to_string(), toml::Value::String(n.to_string()));
        }
        None => {
            table.remove(DEVICE_NAME_KEY);
        }
    }
    toml::to_string_pretty(&table).map_err(|e| format!("toml serialize: {e}"))
}

/// True when the answer of `list_paired_devices` holds at least one device that is still paired.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
fn any_paired(list: &serde_json::Value) -> bool {
    list["devices"].as_array().is_some_and(|d| d.iter().any(|x| x["paired"].as_bool().unwrap_or(true)))
}

/// DC-28 P2 / V3: the rename field's SUGGESTION, from the OS family only
/// (compile-time target). Never the hostname. Saved only on the user's Save.
fn os_family_suggestion() -> &'static str {
    if cfg!(target_os = "windows") {
        "Windows PC"
    } else if cfg!(target_os = "macos") {
        "Mac"
    } else if cfg!(target_os = "linux") {
        "Linux PC"
    } else if cfg!(target_os = "android") {
        "Android phone" // DC-28 §4.2
    } else {
        ""
    }
}

/// Push a raw own name to the sidecar (its §4.8 validator) and return the
/// normalized value it now holds; None = no name. Invalid -> Err(sentence).
fn sidecar_set_device_name(sc: &supervisor::Supervisor, raw: Option<&str>) -> Result<Option<String>, String> {
    let v = proxy(sc, "set_device_name", json!({ "name": raw.unwrap_or("") }))?;
    Ok(v["device_name"].as_str().map(str::to_string))
}

/// Startup / re-sync: hand the SAVED own name to the sidecar so pairing can
/// send it (P3). An invalid hand-edited value is ignored (not sent, not
/// shown); the log line never carries the text.
fn push_saved_device_name(app: &tauri::AppHandle, sc: &supervisor::Supervisor) -> Option<String> {
    // Same lock as the writers: never push a value a concurrent Rename is
    // replacing (the sidecar would end up holding the old one).
    let _guard = CONFIG_WRITE_LOCK.lock().ok()?;
    let saved = config_path(app)
        .ok()
        .and_then(|p| std::fs::read_to_string(p).ok());
    let raw = device_name_in(saved.as_deref());
    match sidecar_set_device_name(sc, raw.as_deref()) {
        Ok(name) => name,
        Err(_) => {
            // invalid hand-edited value, or the call failed: not sent, not shown
            log::warn!("device_name in config.toml not applied (invalid or sidecar call failed)");
            let _ = sidecar_set_device_name(sc, None);
            None
        }
    }
}

/// DC-28 §4.4: the own name for the "This device:" line, plus the P2
/// suggestion. Re-pushes the saved value (idempotent), so a restarted
/// sidecar holds it again before the user can start a pairing.
#[tauri::command]
async fn get_device_name(
    app: tauri::AppHandle,
    sc: State<'_, SidecarState>,
) -> Result<serde_json::Value, String> {
    let handle = sidecar_handle(&sc)?;
    tauri::async_runtime::spawn_blocking(move || {
        let name = push_saved_device_name(&app, &handle);
        Ok(json!({ "device_name": name, "suggestion": os_family_suggestion() }))
    })
    .await
    .map_err(|e| format!("join sidecar task: {e}"))?
}

/// DC-28 §4.4/P3/P9: save the own name ("" clears it). Order: the sidecar
/// validates and holds it, then config.toml is rewritten with only this key
/// changed; if the write fails the sidecar is put back to the old value.
#[tauri::command(rename_all = "snake_case")]
async fn set_device_name(
    app: tauri::AppHandle,
    sc: State<'_, SidecarState>,
    name: String,
) -> Result<serde_json::Value, String> {
    let handle = sidecar_handle(&sc)?;
    tauri::async_runtime::spawn_blocking(move || {
        let path = config_path(&app)?;
        let normalized = rename_device_name_file(
            &path,
            &name,
            |raw| sidecar_set_device_name(&handle, Some(raw)),
            |old| {
                let _ = sidecar_set_device_name(&handle, old);
            },
        )?;
        Ok(json!({ "device_name": normalized }))
    })
    .await
    .map_err(|e| format!("join sidecar task: {e}"))?
}

/// TD-104: the commit this desktop shell was built from (see build.rs); the
/// About screen shows it next to the backend's own label.
#[tauri::command]
fn shell_build_info() -> String {
    env!("TIDE_BUILD_COMMIT").to_string()
}

/// DC-20 §4.2: read the effective settings (env > file > default).
#[tauri::command]
fn get_settings(app: tauri::AppHandle) -> Result<TideSettings, String> {
    Ok(load_settings(&app))
}

/// DC-20 §4.2/§4.3: Save-all atomic commit. Clamps in Rust (defence in
/// depth; the options window clamps too), persists atomically (write temp +
/// rename), then returns the effective values. Live-apply to the sidecar's
/// scheduler runtime rides the NEXT settings read by the runtime (S1-S3 are
/// read per decision pass through the scheduler's updateSettings; S4 is
/// next-start per DC-20 §7.2). The sidecar is notified so its scheduler
/// runtime re-reads immediately (live-apply for S1-S3).
/// The live-apply payload of the scheduler settings (S1-S3) and the attention-notice switch.
fn settings_args(s: &TideSettings) -> serde_json::Value {
    json!({
        "sync_debounce_seconds": s.sync_debounce_seconds,
        "sweep_interval_minutes": s.sweep_interval_minutes,
        "max_concurrent_sessions": s.max_concurrent_sessions,
        "notify_attention": s.general_notify_attention,
    })
}

/// Push the CURRENT saved settings to a (re)started service: at launch and after every automatic
/// restart (review r1 MINOR-1).
fn push_current_settings(app: &AppHandle, sc: &supervisor::Supervisor) {
    // Same lock as set_settings: load and send are one step, never interleaved with a save.
    let _guard = CONFIG_WRITE_LOCK.lock().ok();
    let args = settings_args(&load_settings(app).clamped());
    if let Err(e) = sc.notify_settings(args) {
        log::warn!("settings push to the background service failed: {e}");
    }
}

/// Start-up command of the background service: the same for the first start and every restart.
fn service_command(
    node: &str,
    path: &std::path::Path,
    db_path: &std::path::Path,
    data_dir: &std::path::Path,
    notify_attention: bool,
) -> std::process::Command {
    let mut cmd = std::process::Command::new(node);
    cmd.env("TIDE_DB_PATH", db_path);
    // Dev-profile isolation (2026-09-07): TIDE_DATA_DIR explicit so the identity key lives inside
    // the profile's data dir.
    cmd.env("TIDE_DATA_DIR", data_dir);
    cmd.env("TIDE_NOTIFY_ATTENTION", if notify_attention { "1" } else { "0" });
    cmd.env("TIDE_DESKTOP_ENTRY", desktop_entry_id());
    cmd.arg(path);
    cmd
}

#[tauri::command]
async fn set_settings(
    app: tauri::AppHandle,
    sc: tauri::State<'_, SidecarState>,
    settings: TideSettings,
) -> Result<TideSettings, String> {
    let clamped = settings.clamped();
    if let Some(flag) = app.try_state::<MinimizeToTray>() {
        flag.0.store(clamped.general_minimize_to_tray, Ordering::SeqCst);
    }
    // Save and send happen under CONFIG_WRITE_LOCK (as push_saved_device_name does), so a restart
    // replay can never push an older value over a newer save. The lock is taken once here and the
    // write below does not take it again. The sidecar call never waits on this lock.
    let handle = sidecar_handle(&sc).ok();
    let (app2, c2) = (app.clone(), clamped.clone());
    tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
        let _guard = CONFIG_WRITE_LOCK
            .lock()
            .map_err(|_| "config lock poisoned".to_string())?;
        save_settings_file_locked(&config_path(&app2)?, &c2)?;
        // Live-apply (DC-20 §7.1): S1-S3 now; S4 is next-start (§7.2).
        if let Some(h) = handle {
            if let Err(e) = h.notify_settings(settings_args(&c2)) {
                log::warn!("settings live-apply notify failed: {e}");
            }
        }
        Ok(())
    })
    .await
    .map_err(|e| format!("join settings task: {e}"))??;
    Ok(clamped)
}

// ---------------------------------------------------------------------------
// IPC commands (proxy to the sidecar)
// ---------------------------------------------------------------------------

fn proxy(
    sc: &supervisor::Supervisor,
    op: &str,
    args: serde_json::Value,
) -> Result<serde_json::Value, String> {
    sc.call(op, args).map_err(|e| {
        log::warn!("sidecar {op} failed: {e}");
        e
    })
}

/// Blocking sidecar call from a sync runtime context (DC-21 §5.1 startup
/// sequence: the shell must not block the setup thread on a sidecar RPC —
/// used only where the call is already order-independent or inside a
/// spawn_blocking worker).
fn spawn_blocking_sidecar_call(
    sc: &Arc<supervisor::Supervisor>,
    op: &str,
    args: serde_json::Value,
) -> Result<serde_json::Value, String> {
    let sc = Arc::clone(sc);
    let op = op.to_string();
    tauri::async_runtime::block_on(async move {
        tauri::async_runtime::spawn_blocking(move || proxy(&sc, &op, args))
            .await
            .map_err(|e| format!("join sidecar task: {e}"))?
    })
}

/// Shared mDNS registration entry (DC-21 §3.4): registers the tide-sync
/// service through the app-lifetime RegistrationService (bug #1b: the daemon
/// must live as long as the app — a function-local daemon was dropped on
/// return, killing the announce cycle before it ever multicasted).
#[cfg(feature = "mdns")]
fn mdns_register_shared(
    app: &AppHandle,
    instance_name: &str,
    port: u16,
    txt: &std::collections::HashMap<String, String>,
    host_label: &str,
) -> Result<(), String> {
    app.state::<crate::mdns_service::RegistrationService>()
        .register(instance_name, port, txt, host_label)
}

#[tauri::command]
async fn list_events(
    sc: State<'_, SidecarState>,
    from_ms: Option<i64>,
    to_ms: Option<i64>,
) -> Result<Vec<serde_json::Value>, String> {
    let args = json!({ "from_ms": from_ms, "to_ms": to_ms });
    let handle = sidecar_handle(&sc);
    // Mobile stub until WP 2 supplies the core backend: an empty calendar, not an error.
    #[cfg(mobile)]
    let Ok(handle) = handle else { return Ok(Vec::new()) };
    #[cfg(desktop)]
    let handle = handle?;
    tauri::async_runtime::spawn_blocking(move || {
        proxy(&handle, "list_events", args)
            .map(|v| v.as_array().cloned().unwrap_or_default())
    })
    .await
    .map_err(|e| format!("join sidecar task: {e}"))?
}

#[tauri::command]
async fn create_event(
    sc: State<'_, SidecarState>,
    input: EventInput,
) -> Result<serde_json::Value, String> {
    let args = json!({ "input": input.to_json() });
    let handle = sidecar_handle(&sc)?;
    tauri::async_runtime::spawn_blocking(move || proxy(&handle, "create_event", args))
        .await
        .map_err(|e| format!("join sidecar task: {e}"))?
}

#[tauri::command]
async fn update_event(
    sc: State<'_, SidecarState>,
    id: String,
    input: EventInput,
) -> Result<serde_json::Value, String> {
    let args = json!({ "id": id, "input": input.to_json() });
    let handle = sidecar_handle(&sc)?;
    tauri::async_runtime::spawn_blocking(move || proxy(&handle, "update_event", args))
        .await
        .map_err(|e| format!("join sidecar task: {e}"))?
}

#[tauri::command]
async fn delete_event(sc: State<'_, SidecarState>, id: String) -> Result<(), String> {
    let args = json!({ "id": id });
    let handle = sidecar_handle(&sc)?;
    tauri::async_runtime::spawn_blocking(move || proxy(&handle, "delete_event", args))
        .await
        .map_err(|e| format!("join sidecar task: {e}"))??;
    Ok(())
}

/// Generic passthrough for the sync surface (device_info, pairing_offer,
/// pairing_accept, sync_now). Keeping it generic avoids one Rust command per
/// op while payload shapes settle; typed commands can be added later.
///
/// Smoke-test fix (2026-09-03): the reminder ops are invoked from the
/// frontend as DIRECT Tauri commands (frontend/store.ts getReminder/
/// setReminder/clearReminder call invoke("set_reminder") etc.) — NOT through
/// this passthrough. They must be registered in invoke_handler below.

/// Typed Tauri commands for the DC-22 reminder member surface. These proxy
/// to the sidecar's authoritative ops (registered in sync_op ALLOWED as
/// well, so both boundaries accept them). Frontend invokes these directly.
///
/// Causal-gate note: Tauri v2 derives IPC argument keys from the Rust
/// parameter names — snake_case Rust params expect snake_case JS keys ONLY
/// if the command is annotated; the default is camelCase. The frontend sends
/// snake_case ({event_id, minutes_before}), so each command is explicitly
/// annotated `#[tauri::command(rename_all = "snake_case")]` to make the
/// expectation match the wire format — verified against the generated
/// command-map string in the binary.
#[tauri::command(rename_all = "snake_case")]
async fn get_reminder(
    sc: State<'_, SidecarState>,
    event_id: String,
) -> Result<serde_json::Value, String> {
    let handle = sidecar_handle(&sc)?;
    tauri::async_runtime::spawn_blocking(move || {
        proxy(&handle, "get_reminder", json!({ "event_id": event_id }))
    })
    .await
    .map_err(|e| format!("join sidecar task: {e}"))?
}

#[tauri::command(rename_all = "snake_case")]
async fn set_reminder(
    sc: State<'_, SidecarState>,
    event_id: String,
    minutes_before: i64,
    enabled: bool,
    at_time: Option<String>,
) -> Result<serde_json::Value, String> {
    let handle = sidecar_handle(&sc)?;
    tauri::async_runtime::spawn_blocking(move || {
        proxy(
            &handle,
            "set_reminder",
            json!({
                "event_id": event_id,
                "minutes_before": minutes_before,
                "enabled": enabled,
                "at_time": at_time,
            }),
        )
    })
    .await
    .map_err(|e| format!("join sidecar task: {e}"))?
}

#[tauri::command(rename_all = "snake_case")]
async fn clear_reminder(
    sc: State<'_, SidecarState>,
    event_id: String,
) -> Result<serde_json::Value, String> {
    let handle = sidecar_handle(&sc)?;
    tauri::async_runtime::spawn_blocking(move || {
        proxy(&handle, "clear_reminder", json!({ "event_id": event_id }))
    })
    .await
    .map_err(|e| format!("join sidecar task: {e}"))?
}

// ---------------------------------------------------------------------------
// Smoke-test fix (2026-09-03): recurrence surface commands. The frontend
// (frontend/store.ts) invokes list_series / update_series_rule /
// update_occurrence as DIRECT Tauri commands — but they were only present in
// sync_op's ALLOWED allow-list, never registered in invoke_handler. Every
// listSeries() call failed, so (a) series never expanded into occurrence
// chips (repeating events rendered as a single event) and (b) the edit dialog
// could never look up the event's series — the "Repeat" checkbox showed
// unchecked even for series events. Same bug class as the reminder commands
// fixed earlier the same day. Each command proxies to the sidecar op of the
// same name (all three are in sync_op's ALLOWED list too, so both boundaries
// accept them).
#[tauri::command(rename_all = "snake_case")]
async fn list_series(sc: State<'_, SidecarState>) -> Result<serde_json::Value, String> {
    let handle = sidecar_handle(&sc)?;
    tauri::async_runtime::spawn_blocking(move || proxy(&handle, "list_series", json!({})))
        .await
        .map_err(|e| format!("join sidecar task: {e}"))?
}

#[tauri::command(rename_all = "snake_case")]
async fn update_series_rule(
    sc: State<'_, SidecarState>,
    series_id: String,
    rule: String,
) -> Result<serde_json::Value, String> {
    let handle = sidecar_handle(&sc)?;
    tauri::async_runtime::spawn_blocking(move || {
        proxy(
            &handle,
            "update_series_rule",
            json!({ "series_id": series_id, "rule": rule }),
        )
    })
    .await
    .map_err(|e| format!("join sidecar task: {e}"))?
}

#[tauri::command(rename_all = "snake_case")]
async fn update_occurrence(
    sc: State<'_, SidecarState>,
    series_id: String,
    recurrence_id: String,
    patch: serde_json::Value,
) -> Result<serde_json::Value, String> {
    let handle = sidecar_handle(&sc)?;
    tauri::async_runtime::spawn_blocking(move || {
        proxy(
            &handle,
            "update_occurrence",
            json!({
                "series_id": series_id,
                "recurrence_id": recurrence_id,
                "patch": patch,
            }),
        )
    })
    .await
    .map_err(|e| format!("join sidecar task: {e}"))?
}

// ---------------------------------------------------------------------------
// DC-18: .ics export (§5 implementation boundary). The exporter lives in the
// sidecar (src/interop/ics_export.ts, pure function); the shell command
// reads the produced bytes and places the file — the exporter itself stays
// fs-free. Not a sync surface op: its own typed command, mirroring the
// event-CRUD pattern. §2.1 user-invoked only; there is no background export.
// ---------------------------------------------------------------------------

#[tauri::command(rename_all = "snake_case")]
async fn export_ics(
    sc: State<'_, SidecarState>,
    target_path: String,
) -> Result<u64, String> {
    let handle = sidecar_handle(&sc)?;
    let bytes = tauri::async_runtime::spawn_blocking(move || {
        proxy(&handle, "export_ics", json!({ "now_ms": null }))
    })
    .await
    .map_err(|e| format!("join sidecar task: {e}"))?
    .and_then(|v| {
        v.get("ics")
            .and_then(|s| s.as_str())
            .map(String::from)
            .ok_or_else(|| "sidecar export_ics returned no ics field".to_string())
    })?;
    // §2.4 file save via the OS save dialog is UI plumbing (frontend); this
    // command writes exactly where the user chose. Refuse empty paths and a
    // non-existent target directory (save-dialog paths always exist).
    if target_path.trim().is_empty() {
        return Err("export_ics: target_path must be non-empty".into());
    }
    if let Some(parent) = std::path::Path::new(&target_path).parent() {
        if !parent.as_os_str().is_empty() && !parent.exists() {
            return Err(format!(
                "export_ics: target directory does not exist: {}",
                parent.display()
            ));
        }
    }
    std::fs::write(&target_path, bytes.as_bytes())
        .map(|_| bytes.len() as u64)
        .map_err(|e| format!("export_ics: write failed: {e}"))
}

/// DC-23 §8: import plumbing. The shell reads the chosen file (OS open
/// dialog lives in the frontend via the approved dialog plugin) and passes
/// the TEXT to the sidecar op `import_ics` — the importer stays fs-free.
/// The sidecar's ImportReport JSON is returned verbatim as the truth surface.
#[tauri::command(rename_all = "snake_case")]
async fn import_ics(
    sc: State<'_, SidecarState>,
    source_path: String,
) -> Result<serde_json::Value, String> {
    if source_path.trim().is_empty() {
        return Err("import_ics: source_path must be non-empty".into());
    }
    let meta = std::fs::metadata(&source_path)
        .map_err(|e| format!("import_ics: cannot read {source_path}: {e}"))?;
    if meta.len() > 8 * 1024 * 1024 {
        return Err(format!(
            "import_ics: file too large ({} bytes > 8 MiB bound)",
            meta.len()
        ));
    }
    let text = std::fs::read_to_string(&source_path)
        .map_err(|e| format!("import_ics: read failed: {e}"))?;
    let handle = sidecar_handle(&sc)?;
    tauri::async_runtime::spawn_blocking(move || {
        proxy(&handle, "import_ics", json!({ "ics_text": text }))
    })
    .await
    .map_err(|e| format!("join sidecar task: {e}"))?
}

#[tauri::command]
async fn sync_op(
    #[allow(unused_variables)] app: AppHandle,
    sc: State<'_, SidecarState>,
    op: String,
    args: serde_json::Value,
) -> Result<serde_json::Value, String> {
    const ALLOWED: [&str; 36] = [
        "device_info",
        // TD-104: which commit the backend was built from (About screen).
        "build_info",
        "pairing_offer",
        "pairing_accept",
        "cancel_pairing_offer",
        // DC-05 Appendix B.6: read-only status of the latest pairing offer.
        "pairing_offer_status",
        "sync_now",
        // TD-005/DC-16 quarantine + peer-misbehavior surface (sync_errors,
        // paired_devices dialogs):
        "list_quarantine",
        "quarantine_stats",
        "retry_quarantine",
        "delete_quarantine",
        "dismiss_quarantine_warning",
        "peer_state",
        "list_paired_devices",
        "reset_peer_state",
        "unblock_peer",
        // DC-27: Unpair (sidecar refuses without confirm:true) + the
        // read-only Removed devices listing.
        "unpair_device",
        "list_removed_devices",
        // DC-28 §4.4: local nickname of a paired device (never sent). The
        // own name is NOT here: it goes through set_device_name, which
        // persists it in config.toml.
        "set_peer_nickname",
        "list_series",
        // DC-22: reminder member write path (event dialog "Remind me").
        "get_reminder",
        "set_reminder",
        "clear_reminder",
        // DC-12: recurrence write paths (series rule + occurrence overrides).
        "update_series_rule",
        "make_series",
        "update_occurrence",
        // Pkg5 (QA M-2): read-only Conflicts surface (DC-14).
        "list_conflicts",
        "conflict_detail",
        // DC-14 §4.3 write path: conflict resolution actions.
        "resolve_conflict",
        "skip_conflict",
        // DC-20 §7.1 live-apply: options-window Save pushes scheduler
        // settings to the already-running scheduler runtime.
        "update_settings",
        // A2 (design 2.3): Start fresh, the crash-safe identity switch. The sidecar refuses without
        // confirmed:true, and exits right after its reply (the supervisor restarts it).
        "start_fresh",
        // A2 (design 1.5): "Is this the same device starting fresh?" list + answer.
        "list_same_device_questions",
        "answer_same_device_question",
        // TD-149 WP 4: reminders for a host that delivers them (Android), and the platform's Wi-Fi report.
        "reminders_upcoming",
        "network_state",
    ];
    if !ALLOWED.contains(&op.as_str()) {
        return Err(format!("op not allowed over this command: {op}"));
    }
    let handle = sidecar_handle(&sc)?;
    #[cfg(target_os = "android")]
    let (paired_may_have_changed, is_list) = (matches!(op.as_str(), "pairing_accept" | "unpair_device" | "list_paired_devices"), op == "list_paired_devices");
    let r = tauri::async_runtime::spawn_blocking(move || proxy(&handle, &op, args))
        .await
        .map_err(|e| format!("join sidecar task: {e}"))?;
    // TD-149 WP 8: the hourly background job exists while at least one device is paired.
    #[cfg(target_os = "android")]
    if paired_may_have_changed {
        if let Ok(v) = &r {
            // The window's own list answers the question; the other two ops ask the core again.
            let list = is_list.then(|| v.clone());
            let _ = std::thread::Builder::new().name("tide-periodic-sync".into()).spawn(move || android_host::reconcile_periodic_sync(&app, list.as_ref()));
        }
    }
    r
}

// NOTE (DC-24 §6.2/§6.4, 2026-10-11): the sync-op firewall gate is NOT
// placed inside sync_op (Tauri State<'_, SidecarState> has no AppHandle).
// It lives in trigger_sync_now (which HAS the AppHandle) and in the setup
// startup call — see ensure_firewall(). Pairing ops currently run through
// sync_op unconditionally; on Windows the startup check + manual-sync gate
// cover the §6.2 timing (startup + first sync enablement). This honest
// scope note travels with the implementation: mdns_browse/pairing ops get
// the same gate when they gain a reachable AppHandle seam.

/// DC-21 §3.1/§3.2/§5.1: start continuous mDNS browsing (see the contract notes at the call sites).
/// Needs the core handle: on Android the core starts after setup, so it is called from `on_ready` there.
fn start_mdns_browse(app: &tauri::AppHandle) {
    #[cfg(feature = "mdns")]
    {
        struct SidecarEventSink {
            sc: Arc<supervisor::Supervisor>,
        }
        impl mdns_service::EventSink for SidecarEventSink {
            fn push_event(&self, event: mdns_service::MdnsEvent) {
                if let Err(e) = self.sc.notify_mdns_event(
                    &event.kind,
                    &event.instance_name,
                    &event.hosts,
                    event.port,
                    event.observed_at,
                    event.ttl_ms,
                ) {
                    log::debug!("mdns_event push skipped: {e}");
                }
            }
            fn sidecar_alive(&self) -> bool {
                self.sc.is_alive()
            }
            // DC-21 §3.2(b): every observation also lands in the
            // BrowseService snapshot buffer (via the svc handle the
            // browse loop is started with) so a sidecar restart can
            // be re-seeded instantly.
            fn record_observation(&self, event: mdns_service::MdnsEvent) {
                // Snapshot bookkeeping happens in BrowseService; the
                // sink's own record is a no-op placeholder (the
                // BrowseService.record path covers it in start()).
                let _ = event;
            }
        }
        if let Ok(state) = app
            .try_state::<SidecarState>()
            .ok_or_else(|| "no sidecar".to_string())
            .and_then(|s| {
                s.0.lock()
                    .map(|g| g.clone())
                    .map_err(|_| "sidecar lock poisoned".to_string())
            })
        {
            if let Some(sc) = state {
                let sink: Arc<dyn mdns_service::EventSink> =
                    Arc::new(SidecarEventSink { sc });
                let svc = app.state::<mdns_service::BrowseService>();
                let mdns = match mdns_service::MdnsAdapterImpl::new() {
                    Ok(m) => Some(m),
                    Err(e) => {
                        log::warn!(
                            "mdns daemon unavailable: {e} (sidecar falls back to last-known endpoints, DC-21 §6.1)"
                        );
                        None
                    }
                };
                match mdns {
                    Some(m) => {
                        if let Err(e) = svc.start(sink, m) {
                            log::warn!("mdns browse service failed to start: {e}");
                        }
                    }
                    None => {
                        // Feature on but daemon unavailable: skip the
                        // browse loop; sidecar uses last-known (D9).
                    }
                }
            } else {
                log::warn!("mdns browse service not started: no sidecar");
            }
        }
    }
    #[cfg(not(feature = "mdns"))]
    {
        log::info!("mdns browse service not started: feature disabled (DC-21 §6.1/D9)");
    }
}

/// Fills the core handle (managed as empty first on Android, where the core starts after setup).
fn set_sidecar(app: &AppHandle, sc: Option<Arc<supervisor::Supervisor>>) {
    match app.try_state::<SidecarState>() {
        Some(st) => *st.0.lock().unwrap() = sc,
        None => {
            app.manage(SidecarState(Mutex::new(sc)));
        }
    }
}

fn sidecar_handle(sc: &SidecarState) -> Result<Arc<supervisor::Supervisor>, String> {
    sc.0
        .lock()
        .map_err(|_| "sidecar state lock poisoned".to_string())?
        .clone()
        .ok_or_else(|| "tide sidecar unavailable".to_string())
}

// ---------------------------------------------------------------------------
// DC-19 §4.2 manual "Sync now" (tray menu + in-app toolbar fallback)
// ---------------------------------------------------------------------------

/// Peer endpoint for the manual sync pass. RETIRED (bug #1b, owner decision
/// B, 2026-11-13): manual sync now resolves endpoints through the sidecar's
/// sync_endpoints op (live mDNS / last-known chain, DC-21 §4.3/D7). The
/// env-var override below previously defaulted to 127.0.0.1 — dialing the
/// local machine itself — which is exactly why cross-device "Sync now"
/// silently did nothing. Kept as documentation only; no code path reads it.
#[allow(dead_code)]
fn sync_endpoint() -> (String, u16) {
    let host = std::env::var("TIDE_SYNC_PEER_HOST").unwrap_or_else(|_| "127.0.0.1".into());
    let port = std::env::var("TIDE_SYNC_PEER_PORT")
        .or_else(|_| std::env::var("TIDE_SYNC_PORT"))
        .ok()
        .and_then(|p| p.parse::<u16>().ok())
        .unwrap_or(crate::SYNC_PORT_DEFAULT);
    (host, port)
}

fn set_sync_enabled(app: &AppHandle, enabled: bool) {
    #[cfg(desktop)]
    if let Some(item) = app
        .try_state::<TraySyncItem>()
        .and_then(|s| s.0.lock().ok().and_then(|mut g| g.take_if(|_| true)))
    {
        let _ = item.set_enabled(enabled);
        // put it back
        if let Some(state) = app.try_state::<TraySyncItem>() {
            if let Ok(mut g) = state.0.lock() {
                *g = Some(item);
            }
        }
    }
    let _ = app.emit("tide://sync-state", enabled);
}

// ---------------------------------------------------------------------------
// DC-24 §6: Windows firewall gate (sync enablement path only).
// ---------------------------------------------------------------------------

/// Managed flag: true while sync is degraded because the firewall ruleset
/// could not be established (DC-24 §6.4). Gates trigger_sync_now only —
/// every other feature is unaffected by definition (owner decision).
struct SyncDegraded(std::sync::atomic::AtomicBool);

/// Effective tide executable for the firewall rules (program= scope). The
/// current process's own exe (tide.exe in the NSIS install dir).
fn effective_exe_path() -> std::path::PathBuf {
    std::env::current_exe().unwrap_or_else(|_| std::path::PathBuf::from("tide.exe"))
}

/// Program scope of the "Tide sync" rule (DC-24 §6.3 as amended
/// 2026-11-14): the Node runtime that actually owns the sync listener.
/// Falls back to node.exe next to tide.exe when the resolved runtime is a
/// bare PATH name (dev builds), so the rule still names a concrete file.
fn firewall_node_path(app: &AppHandle) -> std::path::PathBuf {
    let node = std::path::PathBuf::from(resolve_node_command(app));
    if node.is_absolute() {
        return node;
    }
    // Review 2026-11-14 finding 3: a bare PATH name (dev/system node) has
    // no file to scope the rule to. Name the expected bundled location and
    // say so, rather than silently scoping to a file that may not exist.
    let fallback = effective_exe_path()
        .parent()
        .map(|d| d.join("node.exe"))
        .unwrap_or(node);
    log::warn!(
        "firewall: sidecar runs on a PATH node, not a bundled runtime; \"Tide sync\" rule scoped to {} (may not match the real listener)",
        fallback.display()
    );
    fallback
}

/// Ensure the firewall ruleset is present (DC-24 §6.2/§6.3/§6.4). Called at
/// app startup AND lazily at sync enablement. Returns true when sync may
/// proceed (rules present); on failure enters degraded mode: sets the flag,
/// disables the tray sync item, emits the degraded notice, and returns
/// false. NEVER retries elevation silently — a retry happens only when the
/// user explicitly acts (§6.4).
///
/// Posture (review fix #7): the STARTUP call only CHECKS — it never
/// elevates. Rule creation happens at the first SYNC-ENABLEMENT moment
/// (user opened devices/sync) or via explicit Try again. This avoids the
/// per-launch UAC prompt loop a startup-create would cause after a refusal.
fn ensure_firewall(app: &AppHandle, allow_create: bool) -> bool {
    use std::sync::atomic::Ordering;
    let state = match firewall::check_rules() {
        firewall::FirewallState::RulesPresent => return true,
        firewall::FirewallState::RulesMissing => {
            if !allow_create {
                // Startup posture: missing rules do NOT trigger elevation
                // from setup. Sync stays enabled (default-outbound + the
                // check is advisory here); the create path runs at first
                // sync enablement instead.
                log::info!("firewall check: rules missing at startup; deferring creation to first sync enablement (DC-24 §6.2, no launch-time UAC)");
                return true;
            }
            firewall::create_rules(effective_exe_path(), firewall_node_path(app))
        }
        firewall::FirewallState::CheckFailed => {
            // Fail-VISIBLE but not fail-closed at startup: log + surface the
            // notice; sync enablement will re-check (§6.2 lazy re-check).
            log::warn!("firewall check failed; degraded notice shown, sync enablement will re-check (DC-24 §6.4)");
            app.state::<SyncDegraded>().0.store(true, Ordering::SeqCst);
            let _ = app.emit("tide://firewall-degraded", FIREWALL_NOTICE_CHECK_FAILED);
            return true;
        }
    };
    match state {
        Ok(()) => {
            app.state::<SyncDegraded>()
                .0
                .store(false, Ordering::SeqCst);
            true
        }
        Err(_) => {
            app.state::<SyncDegraded>().0.store(true, Ordering::SeqCst);
            set_sync_enabled(app, false);
            let _ = app.emit("tide://firewall-degraded", FIREWALL_NOTICE_CREATE_FAILED);
            false
        }
    }
}

const FIREWALL_NOTICE_CREATE_FAILED: &str = "Sync is off: Windows Firewall rules could not be created. Use Try again to re-attempt.";
const FIREWALL_NOTICE_CHECK_FAILED: &str = "Windows Firewall status could not be verified. Sync may not discover devices; open Devices and use Try again to re-check.";

/// Explicit "Try again" entry (DC-24 §6.4): re-runs the check + elevation
/// ONLY on user action. Registered as a Tauri command (tray/in-app notice).
/// Blocking child processes (netsh, elevated PowerShell with -Wait) run on
/// the blocking pool, NOT the async-runtime worker (review fix #6).
#[tauri::command]
async fn retry_firewall(app: AppHandle) -> Result<bool, String> {
    let app2 = app.clone();
    tauri::async_runtime::spawn_blocking(move || ensure_firewall(&app2, true))
        .await
        .map_err(|e| format!("join ensure_firewall: {e}"))
}

/// Fire-and-forget manual sync pass through the existing sync_now RPC op
/// (DC-19 §4.2 / D4). Returns Err(String) with the skip reason when the
/// request cannot even start (in flight / no peers paired / no sidecar).
fn trigger_sync_now(app: &AppHandle) -> Result<serde_json::Value, String> {
    let sc = {
        let state = app.state::<SidecarState>();
        sidecar_handle(&state)?
    };
    let flight = app.state::<SyncFlight>();
    // The gate is held by this guard until the background pass takes it over (forget below); every
    // early return AND a panic before that point (firewall check, device_info) release it.
    let flight_guard = take_flight(&flight)?;
    let start = |ok: bool, msg: &str| -> Result<serde_json::Value, String> {
        if !ok {
            return Err(msg.to_string()); // flight_guard releases the gate on return
        }
        set_sync_enabled(app, false);
        let _ = app.emit("tide://sync-state", false);
        Ok(json!({ "started": true }))
    };

    // DC-19 §4.2: disabled when no peers are paired. device_info is a cheap
    // read over the same RPC surface.
    let peers = proxy(&sc, "device_info", json!({}))
        .map(|v| {
            // (device_id, display name) per paired device.
            v["paired_peers"]
                .as_array()
                .map(|a| {
                    a.iter()
                        .filter_map(|p| {
                            let id = p["device_id"].as_str()?.to_string();
                            let name = p["label"].as_str().unwrap_or(&id).to_string();
                            Some((id, name))
                        })
                        .collect::<Vec<(String, String)>>()
                })
                .unwrap_or_default()
        });
    let peers = match peers {
        Ok(p) => p,
        Err(e) if e == supervisor::NOT_RESPONDING => {
            // DC-13 A.6: the service is down or restarting; every paired device reads the sentence.
            // The paired devices come from the database file (the service cannot be asked).
            let down = sync_outage_results(&paired_devices_from_db(&app_db_path(app)));
            let _ = app.emit("tide://sync-results", &down);
            return start(false, supervisor::NOT_RESPONDING);
        }
        Err(e) => return start(false, &format!("device_info failed: {e}")),
    };
    if peers.is_empty() {
        return start(false, "no peers are paired");
    }

    // DC-24 §6.2/§6.4: lazy firewall gate at sync enablement (allow_create
    // = true: pressing Sync now IS the §6.2 "first sync use" moment). It
    // must run BEFORE endpoint resolution (bug #1b, 2026-11-13): peers are
    // only resolvable once inbound mDNS is allowed, so gating after the
    // "no resolvable endpoints" early return meant the rules were never
    // created. NOTE (pre-existing, tracked as debt): this call blocks its
    // caller (tray menu thread / the async command worker) while the UAC
    // prompt is open, so the UI is unresponsive until the user answers.
    // Failure releases the in-flight flag via start(false, …).
    if !ensure_firewall(app, true) {
        return start(false, "sync unavailable: Windows Firewall rules could not be established (see notice; Try again to re-attempt)");
    }

    // DC-11 A.2: pressing Sync now also asks the network again (rate-limited
    // in BrowseService). TD-111 (owner 2026-11-20): the old "retry once if the
    // endpoint changed" round is gone; the sidecar tries every known address
    // of a device within one attempt.
    if let Some(svc) = app.try_state::<mdns_service::BrowseService>() {
        svc.kick();
    }

    // sync_endpoints lists every paired device with its addresses; each one
    // with an address gets ONE sync_now {device_id}, and the sidecar iterates the
    // candidates (last working address, then IPv4, then global IPv6) with the
    // identity check and stores the address that worked. A device with no
    // address gets the "no address yet" result (the press also started a
    // fresh network query above). Serial passes
    // keep load and log output predictable; resolution runs on the worker,
    // never on the tray/menu thread.
    let app2 = app.clone();
    // The worker owns the gate from here: it stores false after the pass (even if the pass panics,
    // the join error is handled and the store still runs).
    std::mem::forget(flight_guard);
    tauri::async_runtime::spawn(async move {
        let result = tauri::async_runtime::spawn_blocking(move || {
            let mut results: Vec<serde_json::Value> = Vec::new();
            let resolved = match resolve_sync_endpoints(&sc) {
                Ok(r) => r,
                Err(e) if e == supervisor::NOT_RESPONDING => {
                    // The service died after device_info: still one outage line per device.
                    log::warn!("manual sync_now: background service not responding");
                    return sync_outage_results(&peers);
                }
                Err(e) => {
                    log::warn!("manual sync_now: sync_endpoints failed: {e}");
                    Vec::new()
                }
            };
            log::info!(
                "manual sync_now -> {} device(s): {} (peers paired: {})",
                resolved.len(),
                resolved
                    .iter()
                    .map(|(d, c)| format!("{d}@[{}]", c.join(",")))
                    .collect::<Vec<_>>()
                    .join(", "),
                peers.len()
            );
            for (device_id, candidates) in &resolved {
                if candidates.is_empty() {
                    let name = peers
                        .iter()
                        .find(|(id, _)| id == device_id)
                        .map(|(_, n)| n.as_str())
                        .unwrap_or(device_id.as_str());
                    let msg = no_address_message(name);
                    log::info!("manual sync_now {device_id}: {msg}");
                    results.push(json!({ "device_id": device_id, "name": name, "ok": false, "error": msg }));
                    continue;
                }
                // The backend owns the timeout for this call (per-address
                // connect bound, tried in order); the shell waits for its
                // final answer and holds the in-flight gate until then.
                let name = peers
                    .iter()
                    .find(|(id, _)| id == device_id)
                    .map(|(_, n)| n.clone())
                    .unwrap_or_else(|| device_id.clone());
                let r = sc
                    .call_until_answered("sync_now", json!({ "device_id": device_id }))
                    .map_err(|e| {
                        log::warn!("manual sync_now {device_id} failed: {e}");
                        e
                    });
                if let Ok(v) = &r {
                    log::info!("manual sync_now {device_id} finished: {v}");
                }
                results.push(device_sync_result(device_id, &name, r));
            }
            serde_json::to_value(results).unwrap_or(serde_json::Value::Null)
        })
        .await
        .unwrap_or_else(|e| {
            log::warn!("manual sync_now join failure: {e}");
            serde_json::Value::Null
        });
        log::info!("manual sync_now finished: {}", result);
        // TD-064: one outcome per device for the window (Devices & Sync log),
        // including the "No address known ..." entries.
        let _ = app2.emit("tide://sync-results", &result);
        app2.state::<SyncFlight>().0.store(false, Ordering::SeqCst);
        set_sync_enabled(&app2, true);
        let _ = app2.emit("tide://sync-state", true);
    });
    start(true, "")
}

/// sync_endpoints -> [(device_id, ["host:port", ...])] for every paired
/// device; the list is empty for a device with no address yet.
fn resolve_sync_endpoints(
    sc: &supervisor::Supervisor,
) -> Result<Vec<(String, Vec<String>)>, String> {
    proxy(sc, "sync_endpoints", json!({}))
        .and_then(|v| {
            serde_json::from_value::<Vec<serde_json::Value>>(serde_json::Value::Array(
                v["endpoints"].as_array().cloned().unwrap_or_default(),
            ))
            .map_err(|e| e.to_string())
        })
        .map(|rows| {
            rows.into_iter()
                .filter_map(|row| {
                    let device_id = row["device_id"].as_str()?.to_string();
                    let cands: Vec<String> = row["candidates"]
                        .as_array()
                        .map(|a| {
                            a.iter()
                                .filter_map(|c| {
                                    Some(format!("{}:{}", c["host"].as_str()?, c["port"].as_u64()?))
                                })
                                .collect()
                        })
                        .unwrap_or_default();
                    Some((device_id, cands))
                })
                .collect()
        })
}

#[tauri::command]
async fn manual_sync_now(app: AppHandle) -> Result<serde_json::Value, String> {
    trigger_sync_now(&app)
}

/// In-app Quit entry (DC-19 §4.6 fallback): same clean shutdown as the tray
/// Quit (§4.4).
#[tauri::command]
async fn quit_tide(app: AppHandle) -> Result<(), String> {
    quit_app(&app);
    Ok(())
}

/// After a restart the service is announced again only when it listens on another port than the
/// one last registered.
fn mdns_reregister_needed(registered: u16, reported: u16) -> bool {
    reported != 0 && reported != registered
}

/// A2 (design 2.5, M2/n2): the registration key is (port, instance name). A new identity has a new instance name
/// on the SAME port, which the port-only rule missed.
#[cfg_attr(not(feature = "mdns"), allow(dead_code))]
fn mdns_registration_changed(registered: (u16, &str), reported: (u16, &str)) -> bool {
    mdns_reregister_needed(registered.0, reported.0)
        || (reported.0 != 0 && !reported.1.is_empty() && reported.1 != registered.1)
}

/// (instance name, port, TXT records) out of a device_info answer; None without port/instance.
#[cfg_attr(not(feature = "mdns"), allow(dead_code))]
fn mdns_registration_from_info(
    info: &serde_json::Value,
) -> Option<(String, u16, std::collections::HashMap<String, String>)> {
    let port = info["listening_port"].as_u64().unwrap_or(0) as u16;
    let instance = info["instance_name"].as_str().unwrap_or("").to_string();
    if port == 0 || instance.is_empty() {
        return None;
    }
    let mut txt = std::collections::HashMap::new();
    if let Some(obj) = info["txt"].as_object() {
        for (k, v) in obj {
            if let Some(s) = v.as_str() {
                txt.insert(k.clone(), s.to_string());
            }
        }
    }
    Some((instance, port, txt))
}

/// A freshly started service binds its sync listener only when device_info runs. Returns the info.
fn bring_listener_back(sc: &supervisor::Supervisor) -> Result<serde_json::Value, String> {
    proxy(sc, "device_info", json!({}))
}

/// Port the mDNS service was last registered with (0 = never); a restart that lands on another
/// port re-registers.
#[cfg(feature = "mdns")]
static REGISTERED_MDNS_PORT: std::sync::atomic::AtomicU16 = std::sync::atomic::AtomicU16::new(0);
/// A2: the instance name announced with that port (empty = never).
#[cfg(feature = "mdns")]
static REGISTERED_MDNS_INSTANCE: Mutex<String> = Mutex::new(String::new());

/// DC-21 §6.3 / DC-28: hand a restarted service the saved own name and the current browse snapshot.
fn replay_after_restart(app: &AppHandle) {
    let Some(state) = app.try_state::<SidecarState>() else { return };
    let Ok(sc) = sidecar_handle(&state) else { return };
    // A fresh service binds its sync listener only when device_info runs (ensureListener), so ask
    // for it now: peers can connect again at once. If the port changed, announce the new one.
    match bring_listener_back(&sc) {
        Ok(info) => {
            let port = info["listening_port"].as_u64().unwrap_or(0) as u16;
            #[cfg(feature = "mdns")]
            if mdns_registration_changed(
                (REGISTERED_MDNS_PORT.load(Ordering::SeqCst), REGISTERED_MDNS_INSTANCE.lock().unwrap().as_str()),
                (port, info["instance_name"].as_str().unwrap_or("")),
            ) {
                if let Some((instance, port, txt)) = mdns_registration_from_info(&info) {
                    let host_label = tide_discovery::host_label_for(&instance);
                    // register() withdraws the previous announcement first when the instance name changed.
                    match mdns_register_shared(app, &instance, port, &txt, &host_label) {
                        Ok(()) => {
                            REGISTERED_MDNS_PORT.store(port, Ordering::SeqCst);
                            *REGISTERED_MDNS_INSTANCE.lock().unwrap() = instance;
                        }
                        Err(e) => log::warn!("mdns re-registration after restart failed: {e}"),
                    }
                }
            }
            #[cfg(not(feature = "mdns"))]
            let _ = port;
        }
        Err(e) => log::warn!("device_info after restart failed: {e}"),
    }
    let _ = push_saved_device_name(app, &sc);
    push_current_settings(app, &sc);
    // TD-149 WP 4: the new core starts as "no Wi-Fi". This re-reads the phone's current state, which also covers a
    // report that arrived while the old core was gone (push_latest_network drops those).
    #[cfg(target_os = "android")]
    {
        android_host::push_current_network(app);
        android_host::reconcile_periodic_sync(app, None);
    }
    if let Some(svc) = app.try_state::<mdns_service::BrowseService>() {
        svc.push_snapshot(Arc::new(mdns_service::PingSink { sc: Arc::clone(&sc) }));
    }
}

/// DC-19 §4.4 Quit: close window, drop the sidecar handle (stdin-EOF clean
/// shutdown — sidecar.rs Drop waits for exit, kill only as last resort),
/// then exit. No confirmation dialog.
fn quit_app(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.close();
    }
    if let Some(state) = app.try_state::<SidecarState>() {
        if let Ok(mut guard) = state.0.lock() {
            if let Some(sc) = guard.take() {
                // Stop supervising, then stdin EOF (clean shutdown, DC-19 §4.4).
                sc.shutdown();
                drop(sc);
            }
        }
    }
    log::info!("tide: quitting (sidecar shut down cleanly)");
    app.exit(0);
}

// ---------------------------------------------------------------------------
// Setup helpers
// ---------------------------------------------------------------------------

/// Resolve dist/sidecar.mjs:
/// 1. TIDE_SIDECAR_PATH env override
/// 2. app resource dir (bundled builds)
/// 3. ../../dist/sidecar.mjs relative to cwd (dev)
/// Resolve the Node runtime for the sidecar (DC-24 P3: in-bundle, no system
/// Node dependency on Windows). Order:
/// 1. TIDE_NODE_PATH env (test/power-user hook)
/// 2. bundled runtime in the app resource dir (node.exe in the Windows installer, node in the deb/rpm)
/// 3. system `node` on PATH (dev)
fn resolve_node_command(app: &tauri::AppHandle) -> String {
    if let Ok(p) = std::env::var("TIDE_NODE_PATH") {
        if std::path::Path::new(&p).is_file() {
            return p;
        }
        log::warn!("TIDE_NODE_PATH={p} does not exist; trying bundled/system node");
    }
    if let Ok(res) = app.path().resource_dir() {
        let bundled = res.join(if cfg!(windows) { "node.exe" } else { "node" });
        // A zero-byte/placeholder node.exe (dev builds: .gitignore keeps the
        // real runtime out of the repo) must NOT shadow the system node —
        // it isn't executable, and spawning it fails with EACCES, killing
        // the sidecar (dev-launch regression, 2026-11-12).
        let bundled_ok = bundled.is_file() && bundled.metadata().map(|m| m.len() > 0).unwrap_or(false);
        if bundled_ok {
            return bundled.display().to_string();
        }
    }
    "node".to_string()
}

fn resolve_sidecar_path(app: &tauri::AppHandle) -> Option<std::path::PathBuf> {
    if let Ok(p) = std::env::var("TIDE_SIDECAR_PATH") {
        let p = std::path::PathBuf::from(p);
        if p.is_file() {
            return Some(p);
        }
        log::warn!("TIDE_SIDECAR_PATH={p:?} does not exist; trying defaults");
    }
    if let Ok(res) = app.path().resource_dir() {
        let p = res.join("dist").join("sidecar.mjs");
        if p.is_file() {
            return Some(p);
        }
    }
    let dev = std::path::PathBuf::from("../../dist/sidecar.mjs");
    if dev.is_file() {
        return Some(dev);
    }
    // `tauri dev` runs the binary with cwd = src-tauri, so the repo's
    // dist/ is ONE level up (../dist), not two (../../dist). Also try
    // cwd/dist for direct runs from the repo root. Without these the
    // sidecar silently fails to spawn in dev and every sync/stats RPC
    // reports unavailable (owner-reported "(?)" badge, 2026-08-31).
    let dev_parent = std::path::PathBuf::from("../dist/sidecar.mjs");
    if dev_parent.is_file() {
        return Some(dev_parent);
    }
    let cwd_dist = std::path::PathBuf::from("dist/sidecar.mjs");
    if cwd_dist.is_file() {
        return Some(cwd_dist);
    }
    None
}

/// DC-19 §4: tray icon + context menu [Open Tide, Sync now, Options…, Quit].
/// Returns Err when the desktop has no StatusNotifier/AppIndicator support —
/// the caller degrades to a windowed app (§2.3).
#[cfg(desktop)]
fn build_tray(app: &tauri::AppHandle) -> Result<(), String> {
    let open_item = MenuItem::with_id(app, "open-tide", "Open Tide", true, None::<&str>)
        .map_err(|e| format!("menu item: {e}"))?;
    // Sync now starts ENABLED; the first trigger_sync_now adjusts it. The
    // no-peers-paired disable is enforced in trigger_sync_now (§4.2).
    let sync_item = MenuItem::with_id(app, "sync-now", "Sync now", true, None::<&str>)
        .map_err(|e| format!("menu item: {e}"))?;
    // DC-20: "Options…" opens the dedicated options window (D9: tray-only
    // reachability, never from the calendar UI).
    let options_item = MenuItem::with_id(app, "options", "Options…", true, None::<&str>)
        .map_err(|e| format!("menu item: {e}"))?;
    let quit_item = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)
        .map_err(|e| format!("menu item: {e}"))?;
    // §4.5: at most one separator between the functional group and Quit.
    let separator = PredefinedMenuItem::separator(app).map_err(|e| format!("separator: {e}"))?;
    let menu = Menu::with_items(
        app,
        &[&open_item, &sync_item, &options_item, &separator, &quit_item],
    )
    .map_err(|e| format!("tray menu: {e}"))?;

    let icon = app
        .default_window_icon()
        .cloned()
        .ok_or_else(|| "no default window icon for tray".to_string())?;

    let _tray = TrayIconBuilder::with_id("tide-tray")
        .icon(icon)
        .tooltip("Tide")
        .menu(&menu)
        .show_menu_on_left_click(true) // §5.3: menu is the only guaranteed interaction
        .on_menu_event(|app, event| match event.id().as_ref() {
            "open-tide" => {
                // §4.1: show + focus; always enabled. Best-effort under Wayland (§5.4).
                show_main(app);
            }
            "sync-now" => {
                if let Err(e) = trigger_sync_now(app) {
                    log::info!("Sync now skipped: {e}");
                }
            }
            "options" => open_options_window(app),
            "quit" => quit_app(app),
            _ => {}
        })
        .build(app)
        .map_err(|e| format!("tray build: {e}"))?;

    app.manage(TraySyncItem(Mutex::new(Some(sync_item))));
    Ok(())
}

/// TD-010 (DC-19 §3.3): a red dot on the tray icon while a conflict or sync error is open.
#[cfg(desktop)]
fn set_tray_attention(app: &tauri::AppHandle, open: bool) {
    let (Some(tray), Some(icon)) = (app.tray_by_id("tide-tray"), app.default_window_icon()) else {
        return; // no tray on this desktop
    };
    let mut rgba = icon.rgba().to_vec();
    if open {
        draw_attention_dot(&mut rgba, icon.width(), icon.height());
    }
    let _ = tray.set_icon(Some(tauri::image::Image::new_owned(rgba, icon.width(), icon.height())));
    let _ = tray.set_tooltip(Some(if open { "Tide: needs your attention" } else { "Tide" }));
}

/// A filled red circle in the lower right corner, about half the icon wide (readable at 16 px).
#[cfg(desktop)]
fn draw_attention_dot(rgba: &mut [u8], width: u32, height: u32) {
    let r = i64::from(width.min(height)) / 4;
    let (cx, cy) = (i64::from(width) - 1 - r, i64::from(height) - 1 - r);
    for (i, px) in rgba.chunks_exact_mut(4).enumerate() {
        let (x, y) = (i as i64 % i64::from(width), i as i64 / i64::from(width));
        if (x - cx).pow(2) + (y - cy).pow(2) <= r * r {
            px.copy_from_slice(&[220, 38, 38, 255]);
        }
    }
}

/// DC-20 §2: open (or focus) the dedicated options window. Created on demand
/// (D7: no always-resident webview); at most one instance (§2.3); closing it
/// never touches the app or sidecar.
#[cfg(desktop)]
fn open_options_window(app: &tauri::AppHandle) {
    if let Some(win) = app.get_webview_window("options") {
        let _ = win.show();
        let _ = win.unminimize();
        let _ = win.set_focus();
        return;
    }
    let url = tauri::WebviewUrl::App("options.html".into());
    let window = tauri::WebviewWindowBuilder::new(app, "options", url)
        .title("Tide — Options")
        .inner_size(720.0, 520.0)
        .min_inner_size(600.0, 420.0)
        .resizable(true)
        .build()
        .map_err(|e| format!("options window: {e}"));
    if let Err(e) = window {
        log::error!("failed to open options window: {e}");
    }
}

/// Burger menu "Options…" (owner request 2026-11-14): same window as the
/// tray entry, so the options are reachable without a tray (DC-19 §4.6).
/// async: creating a window from a synchronous command runs on the main
/// thread and deadlocks on Windows (Tauri docs, WebviewWindowBuilder).
#[tauri::command]
async fn open_options(app: tauri::AppHandle) {
    // Mobile has one window; Options becomes an in-app screen (WP 6).
    #[cfg(desktop)]
    open_options_window(&app);
    #[cfg(mobile)]
    let _ = app;
}

/// DC-29 4.2d: the page tells the shell its theme so the system bars get matching icons. No-op off Android.
#[tauri::command(rename_all = "snake_case")]
async fn set_system_bars(app: tauri::AppHandle, theme: String) -> Result<(), String> {
    #[cfg(target_os = "android")]
    return android_host::set_system_bars(&app, &theme);
    #[cfg(not(target_os = "android"))]
    {
        let _ = (app, theme);
        Ok(())
    }
}

/// TD-149 WP 7: can reminders be shown? `{enabled, needs_request, can_ask}`. Everywhere but Android: always enabled.
#[tauri::command]
async fn notification_permission_state(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    #[cfg(target_os = "android")]
    return android_host::notification_permission_state(&app);
    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        Ok(serde_json::json!({"enabled": true, "needs_request": false, "can_ask": false}))
    }
}

/// TD-149 WP 7: asks for the notification permission (Android 13+); answers with the new state.
#[tauri::command]
async fn request_notification_permission(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    #[cfg(target_os = "android")]
    return android_host::request_notification_permission(&app);
    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        Ok(serde_json::json!({"enabled": true, "needs_request": false, "can_ask": false}))
    }
}

/// TD-149 WP 7: opens this app's notification settings (Android). No-op elsewhere.
#[tauri::command]
async fn open_notification_settings(app: tauri::AppHandle) -> Result<(), String> {
    #[cfg(target_os = "android")]
    return android_host::open_notification_settings(&app);
    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        Ok(())
    }
}

/// TD-149 WP 7: `{allowed, fallback_in_use}`; `fallback_in_use` means a reminder may be up to an hour late (Android 12). Elsewhere always exact.
#[tauri::command]
async fn exact_alarm_state(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    #[cfg(target_os = "android")]
    return android_host::exact_alarm_state(&app);
    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        Ok(serde_json::json!({"allowed": true, "fallback_in_use": false}))
    }
}

/// TD-149 WP 7: opens "Alarms & reminders" for this app (Android 12/12L). No-op elsewhere.
#[tauri::command]
async fn open_alarm_settings(app: tauri::AppHandle) -> Result<(), String> {
    #[cfg(target_os = "android")]
    return android_host::open_alarm_settings(&app);
    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        Ok(())
    }
}

/// DC-29 4.2b: the last known system bar and keyboard sizes in dp (the page then follows the events). Empty off Android.
#[tauri::command]
async fn get_insets(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    #[cfg(target_os = "android")]
    return android_host::insets(&app);
    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        Ok(serde_json::json!({}))
    }
}

/// DC-19 A.5: what Options shows for "Start Tide with the computer".
#[derive(Serialize)]
struct AutostartInfo {
    mode: autostart::Mode,
    switched_off: bool,
    /// A.5.7: the line to add on desktops that do not read autostart files.
    manual_line: Option<String>,
    /// A.5.5: a development build never writes an entry.
    writable: bool,
}

fn autostart_info() -> Result<AutostartInfo, String> {
    let st = autostart::state(autostart::platform_store()?.as_ref())?;
    let exe = autostart::entry_exe(&effective_exe_path());
    Ok(AutostartInfo {
        mode: st.mode,
        switched_off: st.switched_off,
        manual_line: autostart::manual_line(
            &std::env::var("XDG_CURRENT_DESKTOP").unwrap_or_default(),
            &exe,
        ),
        writable: !autostart::is_development_build(&exe),
    })
}

#[tauri::command]
fn get_autostart() -> Result<AutostartInfo, String> {
    autostart_info()
}

#[tauri::command(rename_all = "snake_case")]
fn set_autostart(mode: autostart::Mode) -> Result<AutostartInfo, String> {
    let exe = autostart::entry_exe(&effective_exe_path());
    if autostart::is_development_build(&exe) {
        return Err("Starting with the computer is only available in the installed app.".to_string());
    }
    autostart::set(autostart::platform_store()?.as_ref(), &exe, mode)?;
    autostart_info()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // General.locale (DC-20, owner request 2026-09-03): WebKitGTK formats
    // native <input type="date"> and toLocaleDateString from the PROCESS
    // locale (LANG), not LC_TIME — on mixed-locale systems the event dialog
    // showed MM/DD/YYYY while the desktop is DD.MM.YYYY. Apply the saved
    // choice via setlocale BEFORE any webview/GTK init; "system" (default)
    // leaves the environment untouched. NEXT-START setting (DC-20 §7.2):
    // WebKitGTK reads the locale once at webview creation — live-apply is
    // not possible, the choice takes effect on the next launch.
    #[cfg(desktop)]
    {
        let settings = load_settings_pub();
        match settings.general_locale.as_str() {
            "de" | "en-GB" | "en-US" => {
                let code = match settings.general_locale.as_str() {
                    "de" => "de_DE.UTF-8",
                    "en-GB" => "en_GB.UTF-8",
                    _ => "en_US.UTF-8",
                };
                // LC_ALL is the lever GLib/WebKitGTK actually consults for
                // date rendering (LC_TIME alone is ignored by the webview's
                // locale negotiation). Set it before any GTK/webview init.
                std::env::set_var("LC_ALL", code);
                log::info!("locale override applied: {code} (next-start setting)");
            }
            _ => {}
        }
    }
    // DC-19 A.3.3 (owner 2026-12-18): on a Wayland desktop run through XWayland, so a minimize
    // is reported and "Minimize to tray" works; native Wayland stays the fallback. Set before
    // any GTK init, while the process is still single-threaded.
    #[cfg(target_os = "linux")]
    if let Some(b) = window_policy::xwayland_backend(
        std::env::var_os("WAYLAND_DISPLAY").is_some(),
        std::env::var_os("DISPLAY").is_some(),
        std::env::var_os("GDK_BACKEND").is_some(),
    ) {
        std::env::set_var("GDK_BACKEND", b);
    }
    // TD-011 bug 4 (window X / titlebar buttons hard to click on Wayland):
    // verified upstream, not ours — tao's client-side decorations on Wayland
    // stop the titlebar buttons from receiving hover/click events
    // (tauri-apps/tauri#13440, fixed by tauri-apps/tao#1218 "fix(wayland):
    // fix client-side decorations", released in tao 0.36.0). Tide is pinned
    // to tao 0.35 via tauri-runtime-wry 2.11.4 (requires ^0.35.0), so the
    // fix cannot be picked up until a tauri release bumps tao. Verified that
    // nothing in this repo causes it: native decorations are on (no
    // `decorations: false`), there are no drag regions, no transparent
    // windows, and no CSS overlays the titlebar (GTK decorations live
    // outside the webview). Mitigation until the upgrade: launch under
    // XWayland (`GDK_BACKEND=x11` in the launch environment) or by
    // double-clicking the titlebar once (the buttons then keep working).
    tauri::Builder::default()
        // DC-18 §2.4: export file placement via the OS save dialog (plugin
        // provides the dialog; the exporter itself stays fs/pure, §5).
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            #[cfg(target_os = "android")]
            app.handle().plugin(android_host::init())?;
            // Runtime window icon: in a dev launch (cargo run) nothing else
            // sets the GTK window icon, so the taskbar falls back to the
            // WebKitGTK default ("W"). The bundle icons are embedded at
            // build time; apply the default one to the main window here.
            #[cfg(desktop)]
            if let (Some(icon), Some(win)) = (
                app.default_window_icon().cloned(),
                app.get_webview_window("main"),
            ) {
                let _ = win.set_icon(icon);
            }
            // Logging is ON in release builds too (owner decision 2026-11-13:
            // installed builds previously discarded every log line, which
            // made field diagnosis impossible). Disk use is hard-bounded by
            // logfile::RotatingLog (numbered archives, see that module), and
            // logging is best-effort: a log problem must never stop the app
            // (a setup() error panics in Tauri = no window at all).
            let mut log_targets = Vec::new();
            if let Some(dir) = log_dir(app.handle()) {
                logfile::prune_legacy_logs(&dir, LOG_FILE_STEM);
                let writer: Box<dyn std::io::Write + Send> = Box::new(logfile::RotatingLog::new(
                    dir,
                    LOG_FILE_STEM,
                    LOG_MAX_FILE_BYTES,
                    LOG_KEEP_ARCHIVES,
                ));
                log_targets.push(tauri_plugin_log::Target::new(
                    tauri_plugin_log::TargetKind::Dispatch(
                        tauri_plugin_log::fern::Dispatch::new().chain(writer),
                    ),
                ));
            }
            if cfg!(debug_assertions) {
                log_targets.push(tauri_plugin_log::Target::new(
                    tauri_plugin_log::TargetKind::Stdout,
                ));
            }
            if let Err(e) = app.handle().plugin(
                tauri_plugin_log::Builder::default()
                    .targets(log_targets)
                    .level(log::LevelFilter::Info)
                    // Suppress the libayatana-appindicator deprecation
                    // notice — it comes from the tray library itself on
                    // every launch, is not actionable in Tide, and just
                    // drowns the useful startup lines.
                    .filter(|metadata| {
                        !metadata
                            .target()
                            .starts_with("libayatana_appindicator")
                    })
                    .build(),
            ) {
                eprintln!("tide: logging unavailable ({e}); continuing without a log file");
            }
            // TD-104: the shell's own build label, next to the sidecar's. Goes
            // to the persistent log (and stdout in a debug build).
            log::info!("shell build {}", env!("TIDE_BUILD_COMMIT"));

            // The sidecar owns the authoritative TS domain-core database.
            // Dev-profile isolation (2026-09-07): the data dir derives from
            // profile_id() — a debug build operates entirely inside
            // com.tide.app.dev and NEVER touches production persistent state.
            let data_dir = app.path().app_data_dir()?;
            let data_dir = profile_dir(app.handle(), data_dir);
            std::fs::create_dir_all(&data_dir)?;

            // DC-19 A.4: one instance per data folder, decided BEFORE the database is opened or the
            // backend started (two backends on one database lose saves). A guard that cannot be set
            // up never blocks the start (A.4.4).
            let hidden_flag = std::env::args().any(|a| a == "--hidden");
            match one_instance::acquire(&data_dir) {
                one_instance::Outcome::Second => {
                    if !hidden_flag && !one_instance::ask_first_to_show(&data_dir) {
                        log::warn!("another Tide is running but did not answer");
                    }
                    log::info!("another Tide already uses this data folder; this start ends here");
                    std::process::exit(0);
                }
                one_instance::Outcome::First(guard) => {
                    let h = app.handle().clone();
                    guard.serve(move || {
                        let h2 = h.clone();
                        let _ = h.run_on_main_thread(move || show_main(&h2));
                    });
                    app.manage(guard);
                }
                one_instance::Outcome::Unavailable(e) => {
                    log::warn!("one-instance guard unavailable ({e}); starting normally");
                }
            }

            log::info!("display: {:?}, GDK_BACKEND={:?}", window_policy::platform(), std::env::var("GDK_BACKEND").ok());
            // DC-19 A.1/A.6: the tray state, the saved minimize choice, and the first show.
            app.manage(TrayState(AtomicBool::new(cfg!(windows))));
            app.manage(MinimizeToTray(AtomicBool::new(
                load_settings(app.handle()).general_minimize_to_tray,
            )));
            #[cfg(target_os = "linux")]
            {
                let h = app.handle().clone();
                // The watch lives as long as the process.
                let _ = tray_host::watch(move |ok| {
                    if let Some(s) = h.try_state::<TrayState>() {
                        s.0.store(ok, Ordering::SeqCst);
                    }
                    let visible = h
                        .get_webview_window("main")
                        .and_then(|w| w.is_visible().ok())
                        .unwrap_or(true);
                    if window_policy::tray_change_shows(ok, visible) {
                        log::info!("tray gone while the window was hidden: showing the window");
                        show_main(&h);
                    }
                });
            }
            if window_policy::shows_at_start(hidden_flag) {
                show_main(app.handle());
            } else {
                // A.6.2: login can come before the tray; wait for it, then show if none came.
                let h = app.handle().clone();
                let _ = std::thread::Builder::new().name("tide-hidden-start".into()).spawn(move || {
                    std::thread::sleep(window_policy::HIDDEN_START_WAIT);
                    let h2 = h.clone();
                    let _ = h.run_on_main_thread(move || {
                        let visible = h2
                            .get_webview_window("main")
                            .and_then(|w| w.is_visible().ok())
                            .unwrap_or(true);
                        if window_policy::deadline_shows(tray_available(&h2), visible) {
                            log::info!("no tray after the wait: showing the window");
                            show_main(&h2);
                        }
                    });
                });
            }
            // A.5.5: the entry follows the program path; a development build never writes one.
            let exe = autostart::entry_exe(&effective_exe_path());
            if !autostart::is_development_build(&exe) {
                match autostart::platform_store().and_then(|s| autostart::reconcile(s.as_ref(), &exe)) {
                    Ok(true) => log::info!("start-with-the-computer entry now points to {exe}"),
                    Ok(false) => {}
                    Err(e) => log::warn!("start-with-the-computer entry not checked: {e}"),
                }
            }

            // DC-19 §2.3: tray-less desktop (no StatusNotifier support) —
            // degrade to a normal windowed app, never make the app
            // unreachable. The in-app toolbar carries the same actions.
            #[cfg(desktop)]
            if let Err(e) = build_tray(app.handle()) {
                log::warn!(
                    "tray unavailable ({e}); continuing as a normal windowed app (DC-19 §2.3)"
                );
            }

            #[cfg_attr(target_os = "android", allow(unused_variables))] // the Android core gets its path from CoreService
            let db_path = data_dir.join("tide-domain.db");

            // DC-21 (pkg10 review F1): manage the browse service BEFORE the
            // sidecar-ready block below calls app.state::<BrowseService>() —
            // Tauri state() panics on unmanaged types. Snapshot push and
            // browse-loop start both run after this line.
            app.manage(mdns_service::BrowseService::new());
            // Bug #1b final piece (2026-11-13): the mDNS registration daemon
            // MUST live for the app's whole lifetime. mdns-sd's register()
            // only QUEUES the command — probing (750ms), the announce cycle,
            // and answering later queries all run on the daemon's background
            // thread. A daemon created as a function-local and dropped on
            // return dies before announcing anything (verified by controlled
            // experiment: same-machine browser saw a held-alive probe within
            // 50ms, and NEVER saw Tide's service). Managed here; register()
            // below reuses this instance.
            #[cfg(feature = "mdns")]
            app.manage(mdns_service::RegistrationService::new());

            // Android: the core is a bundle owned by CoreService in the :core process; the path is only a label here.
            #[cfg(target_os = "android")]
            let sidecar_path = Some(data_dir.join("bundle"));
            #[cfg(not(target_os = "android"))]
            let sidecar_path = resolve_sidecar_path(app.handle());
            match sidecar_path {
                Some(path) => {
                    // DC-24 P3 (2026-10-12): bundled node.exe preferred on
                    // Windows; system node stays the Linux/dev path.
                    #[cfg(not(target_os = "android"))]
                    let node = resolve_node_command(app.handle());
                    #[cfg(not(target_os = "android"))]
                    log::info!("sidecar node runtime: {node}");
                    // DC-13 A.4: the SAME start-up for the first start and every automatic restart.
                    // Owner 2026-11-23: conflict / sync-error desktop notifications on/off
                    // (Options > General); load_settings(handle) reads the file the Options
                    // window writes (app_config_dir, %APPDATA% on Windows).
                    // The value is read at EVERY start, so a restart uses the current setting.
                    // Android: each start consumes the channel descriptor that CoreService hands over (core_backend.rs).
                    #[cfg(target_os = "android")]
                    let spawn = core_backend::attached_core_factory();
                    #[cfg(not(target_os = "android"))]
                    let spawn: Arc<dyn Fn(sidecar::NoticeSink) -> Result<sidecar::Sidecar, String> + Send + Sync> = {
                        let (node, db_path, data_dir, path) =
                            (node.clone(), db_path.clone(), data_dir.clone(), path.clone());
                        let settings_app = app.handle().clone();
                        Arc::new(move |notices: sidecar::NoticeSink| {
                            let notify = load_settings(&settings_app).general_notify_attention;
                            sidecar::Sidecar::spawn_with_notices(
                                service_command(&node, &path, &db_path, &data_dir, notify),
                                notices,
                            )
                        })
                    };
                    // DC-26 §3.2: forward sidecar data notices to the
                    // window. Unknown kinds: debug log, ignored. emit() only
                    // queues, so the reader thread never blocks here.
                    let notice_app = app.handle().clone();
                    let notices: sidecar::NoticeSink = Arc::new(move |msg: &serde_json::Value| {
                        match msg["notice"].as_str() {
                            Some("data_changed") => {
                                let applied = msg["applied"].as_u64().unwrap_or(0);
                                let _ = notice_app.emit(
                                    "tide://data-changed",
                                    serde_json::json!({ "applied": applied }),
                                );
                            }
                            // A2: the backend raised the restore warning; the window re-reads its state.
                            Some("restore_warning") => {
                                let _ = notice_app.emit("tide://restore-warning", serde_json::json!({}));
                            }
                            // DC-11 A.2: a paired peer was unreachable in a
                            // background pass; BrowseService rate-limits.
                            Some("discovery_kick") => {
                                if let Some(svc) = notice_app.try_state::<mdns_service::BrowseService>() {
                                    svc.kick();
                                }
                            }
                            // TD-010: posted, never waited for (a tray call from this reader thread would block it).
                            Some("attention") => {
                                let open = msg["open"].as_bool().unwrap_or(false);
                                #[cfg(desktop)]
                                {
                                    let tray_app = notice_app.clone();
                                    let _ = notice_app.run_on_main_thread(move || set_tray_attention(&tray_app, open));
                                }
                                #[cfg(mobile)]
                                let _ = open; // in-app badge and notification: later work packages
                            }
                            other => log::debug!("sidecar notice ignored: {other:?}"),
                        }
                    });
                    // DC-13 A.5: what the window is told; DC-21 §6.3: a restarted service gets
                    // the saved device name and the browse snapshot again.
                    let events_app = app.handle().clone();
                    let switch_data_dir = data_dir.clone();
                    let events: Arc<dyn Fn(supervisor::SupervisorEvent) + Send + Sync> =
                        Arc::new(move |ev| match ev {
                            supervisor::SupervisorEvent::Restarted { count, by_owner } => {
                                let _ = events_app.emit("tide://service-restarted", json!({ "count": count, "by_owner": by_owner }));
                                let app3 = events_app.clone();
                                let _ = std::thread::Builder::new()
                                    .name("tide-service-replay".into())
                                    .spawn(move || replay_after_restart(&app3));
                            }
                            supervisor::SupervisorEvent::RestartsExhausted => {
                                let _ = events_app.emit("tide://service-exhausted", json!({}));
                                // Android: unbind, or the system keeps recreating the core with nobody to attach it.
                                #[cfg(target_os = "android")]
                                if let Err(e) = android_host::stop_core(&events_app) {
                                    log::error!("stopCore failed: {e}");
                                }
                            }
                            supervisor::SupervisorEvent::SwitchFailed(cause) => {
                                // A2 (n6): never a silent exit. The log line has the same cause.
                                use tauri_plugin_dialog::{DialogExt, MessageDialogKind};
                                let text = switch_failed_message(&switch_data_dir, cause);
                                log::error!("{text}");
                                let dlg = events_app.dialog().message(text).kind(MessageDialogKind::Error).title("Tide");
                                if cause == supervisor::SwitchCause::KeyUnreadable {
                                    // Only this button press moves the file; closing the dialog changes nothing.
                                    let (app4, dir4) = (events_app.clone(), switch_data_dir.clone());
                                    dlg.buttons(tauri_plugin_dialog::MessageDialogButtons::OkCancelCustom(
                                        KEY_RESET_BUTTON.into(),
                                        "Close".into(),
                                    ))
                                    .show(move |pressed| {
                                        if pressed {
                                            let _ = std::thread::Builder::new()
                                                .name("tide-key-reset".into())
                                                .spawn(move || run_key_reset(&app4, &dir4));
                                        }
                                    });
                                } else {
                                    dlg.show(|_| {});
                                }
                            }
                        });
                    let cfg = supervisor::SupervisorConfig {
                        spawn,
                        log_dir: log_dir(app.handle()).unwrap_or_else(|| data_dir.clone()),
                        ping_interval: std::time::Duration::from_secs(10),
                        freeze_threshold: std::time::Duration::from_secs(30),
                        terminate_grace: std::time::Duration::from_secs(5),
                        max_restarts: 3,
                        restart_window: std::time::Duration::from_secs(600),
                    };
                    let (data_dir, path) = (data_dir.clone(), path.clone());
                    let on_ready = move |app: &tauri::AppHandle, sc: Arc<supervisor::Supervisor>| {
                            sc.set_switch_journal(data_dir.join(SWITCH_JOURNAL));
                            match sc.ping() {
                                Ok(_) => log::info!(
                                    "tide sidecar ready at {}",
                                    path.display()
                                ),
                                Err(e) => log::warn!(
                                    "tide sidecar spawned but ping failed: {e}; \
                                     event CRUD will fall back client-side"
                                ),
                            }
                            // DC-21 §3.2(b)/§5.1: sidecar confirmed ready —
                            // push the current browse snapshot so a restarted
                            // sidecar seeds its endpoint cache without
                            // waiting a full browse cycle (D8: idempotent,
                            // order-independent). PingSink forwards each
                            // recorded observation as an mdns_event push.
                            // BrowseService is managed earlier in setup (F1).
                            {
                                let sc_arc = sc;
                                let svc = app.state::<mdns_service::BrowseService>();
                                svc.push_snapshot(Arc::new(mdns_service::PingSink { sc: Arc::clone(&sc_arc) }));
                                set_sidecar(app, Some(Arc::clone(&sc_arc)));
                                // The window may have asked before the core was up (Android starts it off the main thread).
                                #[cfg(target_os = "android")]
                                let _ = app.emit("tide://data-changed", json!({ "applied": 0 }));
                                #[cfg(target_os = "android")]
                                start_mdns_browse(app);

                                // DC-28 P3/P9: hand the saved own name to the
                                // sidecar (pairing sends only that value).
                                {
                                    let app2 = app.clone();
                                    let sc2 = Arc::clone(&sc_arc);
                                    let _ = tauri::async_runtime::spawn_blocking(move || {
                                        let _ = push_saved_device_name(&app2, &sc2);
                                        push_current_settings(&app2, &sc2);
                                        // TD-149 WP 4: the core starts as "no Wi-Fi"; tell it what the phone has now.
                                        #[cfg(target_os = "android")]
                                        {
                                            android_host::push_current_network(&app2);
                                            android_host::reconcile_periodic_sync(&app2, None);
                                        }
                                    });
                                }

                                // DC-21 §3.4 (bug #1b follow-up, 2026-11-13):
                                // REGISTER this device on mDNS. Until now
                                // TideMdns::register was never called — both
                                // devices browsed but neither announced, so
                                // both endpoint caches stayed empty and
                                // cross-device sync had no addresses to dial.
                                // Registration uses the sidecar's ACTUAL
                                // listening port (device_info.listening_port)
                                // and an instance name matching the §3.3
                                // prefilter (8-hex SHA-256(device_id) prefix).
                                // Failure degrades honestly (§6.1): the log
                                // line names the reason; sync falls back to
                                // last-known endpoints.
                                let reg = spawn_blocking_sidecar_call(&Arc::clone(&sc_arc), "device_info", serde_json::json!({}));
                                if let Ok(info) = reg {
                                    let port = info["listening_port"].as_u64().unwrap_or(0) as u16;
                                    let instance = info["instance_name"]
                                        .as_str()
                                        .unwrap_or("")
                                        .to_string();
                                    let mut txt = std::collections::HashMap::new();
                                    if let Some(obj) = info["txt"].as_object() {
                                        for (k, v) in obj {
                                            if let Some(s) = v.as_str() {
                                                txt.insert(k.clone(), s.to_string());
                                            }
                                        }
                                    }
                                    // Host label: derived from the public,
                                    // opaque instance name only (DC-11 §2.2),
                                    // never the device_id. Bug #1b root cause:
                                    // the device_id form was a 71-byte DNS
                                    // label, so SRV/A were silently dropped.
                                    let host_label = tide_discovery::host_label_for(&instance);
                                    if port == 0 || instance.is_empty() {
                                        log::warn!("mdns registration skipped: sidecar supplied no listening port/instance name");
                                    } else if let Err(e) = mdns_register_shared(
                                        app, &instance, port, &txt, &host_label,
                                    ) {
                                        log::warn!("mdns service registration failed: {e} (browsing still active; peers must have a last-known endpoint to reach us)");
                                    } else {
                                        #[cfg(feature = "mdns")]
                                        {
                                            REGISTERED_MDNS_PORT.store(port, Ordering::SeqCst);
                                            *REGISTERED_MDNS_INSTANCE.lock().unwrap() = instance.clone();
                                        }
                                        log::info!("mdns service registered: {instance} on port {port}");
                                    }
                                }
                            }
                    };
                    #[cfg(not(target_os = "android"))]
                    match supervisor::Supervisor::start(cfg, notices, events) {
                        Ok(sc) => on_ready(app.handle(), sc),
                        Err(e) => {
                            log::error!("failed to spawn tide sidecar: {e}");
                            app.manage(SidecarState(Mutex::new(None)));
                        }
                    }
                    // Android (WP 2 requirement 7): Supervisor::start waits for the first nativeAttach, which
                    // Kotlin calls from onServiceConnected on the main thread; start it on a worker thread.
                    #[cfg(target_os = "android")]
                    {
                        app.manage(SidecarState(Mutex::new(None)));
                        let h = app.handle().clone();
                        let spawned = std::thread::Builder::new().name("tide-core-start".into()).spawn(move || {
                            match android_host::start_core(&h) {
                                Ok(true) => {}
                                Ok(false) => return log::error!("core service could not be bound"),
                                Err(e) => return log::error!("startCore failed: {e}"),
                            }
                            let core_dir = android_host::data_dir(&h);
                            if !core_dir_matches(&core_dir, &app_db_path(&h)) {
                                // Two folders would give two databases: refuse to run rather than split the data.
                                log::error!("core data folder {core_dir:?} differs from the shell's; core not used");
                                let _ = android_host::stop_core(&h);
                                // TD-153 (c): the window says so, through the banner of a service that cannot run.
                                let _ = h.emit("tide://service-exhausted", json!({}));
                                return;
                            }
                            match supervisor::Supervisor::start(cfg, notices, events) {
                                Ok(sc) => on_ready(&h, sc),
                                Err(e) => log::error!("failed to start the core supervisor: {e}"),
                            }
                        });
                        if let Err(e) = spawned {
                            log::error!("cannot start the core thread: {e}");
                        }
                    }
                }
                None => {
                    log::error!(
                        "tide sidecar bundle not found \
                         (set TIDE_SIDECAR_PATH or run `npm run sidecar:build`); \
                         event CRUD will fall back client-side"
                    );
                    app.manage(SidecarState(Mutex::new(None)));
                }
            }
            app.manage(SyncFlight(AtomicBool::new(false)));
            // DC-24 §6.4: degraded-mode flag, managed BEFORE the startup
            // firewall check below can touch it.
            app.manage(SyncDegraded(AtomicBool::new(false)));
            // DC-24 §6.2: startup firewall check (Windows; no-op elsewhere).
            // Check-ONLY at startup (allow_create=false): no launch-time UAC
            // prompt; creation is deferred to first sync enablement (review
            // fix #7 posture). Blocking netsh call → blocking pool (fix #6).
            {
                let app2 = app.handle().clone();
                let _ = tauri::async_runtime::spawn_blocking(move || {
                    let _ = ensure_firewall(&app2, false);
                });
            }


            // DC-21 §3.1/§3.2/§5.1: start continuous mDNS browsing in the
            // shell; every browse transition is pushed to the sidecar as an
            // mdns_event notification over the existing NDJSON channel. The
            // sidecar owns the ONE endpoint cache (D2); this shell never
            // stores peer state (D3: routing hints only). Feature-gated:
            // without the `mdns` cargo feature this is an honest no-op
            // (§6.1/D9) and the sidecar falls back to last-known endpoints.
            #[cfg(not(target_os = "android"))]
            start_mdns_browse(app.handle());

            Ok(())
        })
        .on_window_event(|window, event| {
            // Mobile: Android owns the window lifetime; no close-hides, no minimize rule.
            #[cfg(mobile)]
            let _ = (window, event);
            #[cfg(desktop)]
            {
            // DC-19 A.2: closing the main window hides it to the tray, or minimizes it when no
            // tray can show it again; Tide keeps running either way. Quit is a menu action (§4.4).
            // A.3: with the setting on, a minimized window goes to the tray (Windows and X11).
            let is_main = window.label() == "main";
            match event {
                WindowEvent::CloseRequested { api, .. } => {
                    api.prevent_close();
                    if !is_main {
                        let _ = window.hide();
                        return;
                    }
                    match window_policy::close_action(tray_available(window.app_handle())) {
                        window_policy::CloseAction::Hide => {
                            let _ = window.hide();
                        }
                        window_policy::CloseAction::Minimize => {
                            let _ = window.minimize();
                        }
                    }
                }
                WindowEvent::Resized(_) if is_main => {
                    let app = window.app_handle();
                    let setting = app
                        .try_state::<MinimizeToTray>()
                        .map(|s| s.0.load(Ordering::SeqCst))
                        .unwrap_or(false);
                    if setting
                        && window_policy::minimize_hides(
                            window_policy::platform(),
                            setting,
                            tray_available(app),
                            window.is_minimized().unwrap_or(false),
                        )
                    {
                        let _ = window.hide();
                    }
                }
                _ => {}
            }
            }
        })
        .invoke_handler(tauri::generate_handler![
            list_events,
            set_system_bars,
            get_insets,
            notification_permission_state,
            request_notification_permission,
            open_notification_settings,
            exact_alarm_state,
            open_alarm_settings,
            create_event,
            sync_op,
            update_event,
            delete_event,
            manual_sync_now,
            retry_firewall,
            quit_tide,
            get_settings,
            set_settings,
            get_device_name,
            set_device_name,
            get_reminder,
            set_reminder,
            clear_reminder,
            list_series,
            update_series_rule,
            update_occurrence,
            export_ics,
            import_ics,
            open_options,
            get_autostart,
            set_autostart,
            shell_build_info
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod profile_isolation_tests {
    use super::*;

    #[test]
    fn core_data_folder_must_be_the_folder_of_the_shell_database() {
        let db = std::path::Path::new("/data/no_backup/tide-domain.db");
        assert!(core_dir_matches(&Ok("/data/no_backup".into()), db));
        assert!(!core_dir_matches(&Ok("/data/files".into()), db));
        assert!(!core_dir_matches(&Err("plugin missing".into()), db));
    }

    #[test]
    fn attention_dot_covers_the_lower_right_corner_only() {
        let mut px = vec![0u8; 32 * 32 * 4];
        draw_attention_dot(&mut px, 32, 32);
        let at = |x: usize, y: usize| px[(y * 32 + x) * 4 + 3];
        assert_eq!((at(23, 23), at(0, 0), at(31, 0), at(0, 31)), (255, 0, 0, 0));
    }

    #[test]
    fn debug_build_resolves_dev_profile() {
        // This test compiles under cfg(test) with debug_assertions — the dev
        // profile MUST be the .dev identifier.
        assert_eq!(profile_id(), "com.tide.app.dev");
    }

    #[test]
    fn profile_helper_is_the_single_identifier_source() {
        // Release identifier must remain the packaged bundle id. Verified
        // indirectly here (string constant), directly by the release-build
        // integration gate (scripts + pkg tests).
        assert!(matches!(profile_id(), "com.tide.app.dev" | "com.tide.app"));
    }

    #[test]
    fn preinit_config_reader_uses_profile_leaf() {
        // Force the pre-init XDG reader into a fixture dir and verify the
        // profile leaf is used (seam C).
        let tmp = std::env::temp_dir().join(format!("tide-prof-{}", std::process::id()));
        let cfg = tmp.join(profile_id());
        std::fs::create_dir_all(&cfg).unwrap();
        std::fs::write(
            cfg.join("config.toml"),
            "sync_debounce_seconds = 10.0\nsweep_interval_minutes = 10.0\nmax_concurrent_sessions = 3.0\nmax_incremental_backlog = 1000.0\n\"general.theme\" = \"light\"\n",
        )
        .unwrap();
        std::env::set_var("XDG_CONFIG_HOME", &tmp);
        let s = load_settings_pub();
        std::env::remove_var("XDG_CONFIG_HOME");
        std::fs::remove_dir_all(&tmp).ok();
        assert_eq!(s.general_theme, "light");
    }
}

#[cfg(test)]
mod general_settings_tests {
    use super::*;

    #[test]
    fn defaults_are_dark_and_24h() {
        let s = TideSettings::default();
        assert_eq!(s.general_theme, "dark");
        assert_eq!(s.general_time_format, "24h");
    }

    #[test]
    fn toml_round_trips_dotted_general_keys() {
        let text = r#"
sync_debounce_seconds = 10.0
sweep_interval_minutes = 10.0
max_concurrent_sessions = 3.0
max_incremental_backlog = 1000.0
"general.theme" = "light"
"general.time_format" = "12h"
"#;
        let s: TideSettings = toml::from_str(text).expect("parse");
        assert_eq!(s.general_theme, "light");
        assert_eq!(s.general_time_format, "12h");
        let out = toml::to_string_pretty(&s).expect("serialize");
        assert!(out.contains(r#""general.theme" = "light""#));
        let back: TideSettings = toml::from_str(&out).expect("re-parse");
        assert_eq!(back.general_theme, "light");
        assert_eq!(back.general_time_format, "12h");
    }

    #[test]
    fn notify_attention_defaults_on_and_round_trips_off() {
        // An existing config.toml without the key keeps notifications on.
        let old = r#"
sync_debounce_seconds = 10.0
sweep_interval_minutes = 10.0
max_concurrent_sessions = 3.0
max_incremental_backlog = 1000.0
"#;
        let s: TideSettings = toml::from_str(old).expect("parse");
        assert!(s.general_notify_attention);
        assert!(TideSettings::default().general_notify_attention);
        let mut off = TideSettings::default();
        off.general_notify_attention = false;
        let out = toml::to_string_pretty(&off).expect("serialize");
        assert!(out.contains(r#""general.notify_attention" = false"#));
        let back: TideSettings = toml::from_str(&out).expect("re-parse");
        assert!(!back.general_notify_attention);
    }

    // R5 (DC-19 A.3.1): a settings file written by 0.2.0 (no minimize key) loads unchanged
    // and gets the new default, off; every old value survives a save of the new struct.
    #[test]
    fn r5_a3_1_settings_file_from_0_2_0_loads_with_minimize_off() {
        let v020 = r#"
sync_debounce_seconds = 20.0
sweep_interval_minutes = 7.0
max_concurrent_sessions = 2.0
max_incremental_backlog = 5000.0
"general.theme" = "light"
"general.time_format" = "12h"
"general.locale" = "de"
"general.notify_attention" = false
device_name = "Laptop"
"#;
        let s: TideSettings = toml::from_str(v020).expect("0.2.0 file parses");
        assert!(!s.general_minimize_to_tray);
        assert!(!TideSettings::default().general_minimize_to_tray);
        assert_eq!(
            (s.sync_debounce_seconds, s.sweep_interval_minutes, s.max_concurrent_sessions, s.max_incremental_backlog),
            (20.0, 7.0, 2.0, 5000.0)
        );
        assert_eq!((s.general_theme.as_str(), s.general_time_format.as_str(), s.general_locale.as_str()), ("light", "12h", "de"));
        assert!(!s.general_notify_attention);
        let kept = settings_text_keeping_device_name(Some(v020), &s).expect("save keeps device name");
        assert!(kept.contains("Laptop"));
        let mut on = s.clone();
        on.general_minimize_to_tray = true;
        let text = toml::to_string_pretty(&on).unwrap();
        assert!(text.contains(r#""general.minimize_to_tray" = true"#));
        assert!(toml::from_str::<TideSettings>(&text).unwrap().general_minimize_to_tray);
    }

    #[test]
    fn clamped_falls_back_on_unknown_general_values() {
        let mut s = TideSettings::default();
        s.general_theme = "auto".to_string();
        s.general_time_format = "system".to_string();
        let s = s.clamped();
        assert_eq!(s.general_theme, "dark");
        assert_eq!(s.general_time_format, "24h");
    }

    #[test]
    fn missing_general_keys_deserialize_to_defaults() {
        let text = r#"
sync_debounce_seconds = 10.0
sweep_interval_minutes = 10.0
max_concurrent_sessions = 3.0
max_incremental_backlog = 1000.0
"#;
        let s: TideSettings = toml::from_str(text).expect("parse");
        assert_eq!(s.general_theme, "dark");
        assert_eq!(s.general_time_format, "24h");
    }
}

#[cfg(test)]
mod dc28_device_name_config_tests {
    use super::*;

    const EXISTING: &str = "sync_debounce_seconds = 10.0\nsweep_interval_minutes = 10.0\nmax_concurrent_sessions = 3.0\nmax_incremental_backlog = 1000.0\n\"general.theme\" = \"light\"\ndevice_name = \"Windows PC\"\n";

    #[test]
    fn v4_save_all_keeps_the_device_name_from_the_file() {
        // Options window Save-all sends TideSettings, which has no
        // device_name: the key must be carried over, not dropped.
        let mut s = TideSettings::default();
        s.general_theme = "dark".to_string();
        let out = settings_text_keeping_device_name(Some(EXISTING), &s).expect("text");
        let t: toml::Table = out.parse().expect("parse");
        assert_eq!(t["device_name"].as_str(), Some("Windows PC"));
        assert_eq!(t["general.theme"].as_str(), Some("dark"));
        // and a file without a name gains none
        let out = settings_text_keeping_device_name(None, &s).expect("text");
        assert!(!out.contains("device_name"));
    }

    #[test]
    fn v4_rename_changes_only_the_device_name_key() {
        let out = config_text_with_device_name(Some(EXISTING), Some("Office \"laptop\"")).expect("text");
        let t: toml::Table = out.parse().expect("parse");
        assert_eq!(t["device_name"].as_str(), Some("Office \"laptop\""));
        assert_eq!(t["general.theme"].as_str(), Some("light"));
        assert_eq!(t["max_incremental_backlog"].as_float(), Some(1000.0));
        let cleared = config_text_with_device_name(Some(&out), None).expect("text");
        let t: toml::Table = cleared.parse().expect("parse");
        assert!(t.get("device_name").is_none());
        assert_eq!(t["general.theme"].as_str(), Some("light"));
    }

    #[test]
    fn v4_rename_refuses_an_unreadable_file_instead_of_replacing_it() {
        let err = config_text_with_device_name(Some("this is = = not toml"), Some("X")).unwrap_err();
        assert!(!err.contains('X'), "the refusal must not echo the name");
    }

    #[test]
    fn v4_settings_load_ignores_the_device_name_key() {
        let s: TideSettings = toml::from_str(EXISTING).expect("unknown key ignored");
        assert_eq!(s.general_theme, "light");
        assert_eq!(device_name_in(Some(EXISTING)).as_deref(), Some("Windows PC"));
        assert_eq!(device_name_in(Some("device_name = 5")), None);
        assert_eq!(device_name_in(None), None);
    }

    /// Scratch dir under the crate's target/ (never /tmp).
    fn scratch_dir(tag: &str) -> std::path::PathBuf {
        std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join(format!("dc28-test-{tag}-{}", std::process::id()))
    }

    #[test]
    fn v4_concurrent_writers_keep_both_keys_on_disk() {
        // Rename and Save-all race on real threads, released together by a
        // barrier, through the SAME functions the commands use. Without the
        // shared lock one writer's read-modify-write can overwrite the
        // other's key (lost update); with it, both keys always survive.
        let dir = scratch_dir("race");
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("config.toml");
        const ROUNDS: usize = 200;
        for round in 0..ROUNDS {
            std::fs::remove_file(&path).ok();
            let barrier = std::sync::Arc::new(std::sync::Barrier::new(2));
            let (p1, b1) = (path.clone(), barrier.clone());
            let renamer = std::thread::spawn(move || {
                b1.wait();
                rename_device_name_file(
                    &p1,
                    "Laptop",
                    |raw| {
                        // widen the race window inside the critical section
                        std::thread::yield_now();
                        Ok(Some(raw.to_string()))
                    },
                    |_| {},
                )
                .unwrap();
            });
            let (p2, b2) = (path.clone(), barrier.clone());
            let saver = std::thread::spawn(move || {
                let mut s = TideSettings::default();
                s.general_theme = "light".to_string();
                b2.wait();
                save_settings_file(&p2, &s).unwrap();
            });
            renamer.join().unwrap();
            saver.join().unwrap();
            let t: toml::Table = std::fs::read_to_string(&path).unwrap().parse().unwrap();
            assert_eq!(t.get("device_name").and_then(|v| v.as_str()), Some("Laptop"), "round {round}");
            assert_eq!(t.get("general.theme").and_then(|v| v.as_str()), Some("light"), "round {round}");
        }
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn v4_failed_rename_write_restores_the_old_name() {
        let dir = scratch_dir("restore");
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("config.toml");
        std::fs::write(&path, "device_name = \"Old\"\n").unwrap();
        // make the temp-file write fail: a directory where the temp file goes
        std::fs::create_dir_all(path.with_extension("toml.tmp")).unwrap();
        let mut restored: Option<String> = None;
        let r = rename_device_name_file(&path, "New", |raw| Ok(Some(raw.to_string())), |old| {
            restored = old.map(str::to_string)
        });
        std::fs::remove_dir_all(&dir).ok();
        assert!(r.is_err());
        assert_eq!(restored.as_deref(), Some("Old"));
    }

    #[test]
    fn periodic_job_wanted_only_with_a_paired_device() {
        assert!(!any_paired(&json!({ "devices": [] })));
        assert!(!any_paired(&json!({ "devices": [{ "paired": false }] })));
        assert!(any_paired(&json!({ "devices": [{ "paired": false }, { "device_id": "x" }] })));
        assert!(any_paired(&json!({ "devices": [{ "paired": true }] })));
        assert!(!any_paired(&json!({})));
    }

    #[test]
    fn v3_suggestion_is_the_os_family_only() {
        let s = os_family_suggestion();
        if cfg!(target_os = "linux") {
            assert_eq!(s, "Linux PC");
        }
        if cfg!(target_os = "windows") {
            assert_eq!(s, "Windows PC");
        }
        if cfg!(target_os = "android") {
            assert_eq!(s, "Android phone");
        }
    }

    #[test]
    fn dc28_seams_registered() {
        // three seams: set_peer_nickname in ALLOWED; both commands in
        // generate_handler; set_device_name with snake_case args.
        let src = include_str!("lib.rs");
        assert!(src.contains("\"set_peer_nickname\","));
        assert!(src.contains("            get_device_name,\n            set_device_name,"));
        assert!(src.contains("#[tauri::command(rename_all = \"snake_case\")]\nasync fn set_device_name("));
    }

    #[test]
    fn dc05b_pairing_offer_status_in_allowed() {
        // DC-05 Appendix B.6: the displayer's UI polls this read-only op
        // through the sync_op passthrough (no typed command, no input struct:
        // it takes no arguments).
        let src = include_str!("lib.rs");
        let start = src.find("const ALLOWED: [&str; ").expect("ALLOWED list");
        let list = &src[start..start + src[start..].find("];").expect("end of ALLOWED")];
        assert!(list.contains("\"pairing_offer_status\","));
    }

    /// TD-111: the in-flight gate refuses a second manual sync while the
    /// first holds it, and re-opens only when released.
    #[test]
    fn td111_second_manual_sync_is_refused_while_the_first_runs() {
        let gate = SyncFlight(AtomicBool::new(false));
        assert!(gate.try_begin().is_ok());
        assert_eq!(gate.try_begin().unwrap_err(), "sync already in flight");
        gate.0.store(false, Ordering::SeqCst);
        assert!(gate.try_begin().is_ok());
    }

    #[test]
    fn td111_no_address_message_names_the_device_and_says_what_to_do() {
        assert_eq!(
            no_address_message("Anna's laptop"),
            "No address known for device Anna's laptop yet. Searching the network; try again in a moment."
        );
    }

    /// TD-064 / completion rule T9: the per-device results of a manual Sync now
    /// (including the "No address known ..." entries, which are log-only today)
    /// reach the window as an event, so the UI can show one line per device.
    /// Source-level seam test; the content of the lines is tested in
    /// tests/td064_sync_lines.test.ts.
    #[test]
    fn td064_no_address_message_has_no_doubled_name() {
        // unnamed: the label already says "Device <id>"
        assert_eq!(
            no_address_message("Device aefeea33"),
            "No address known for Device aefeea33 yet. Searching the network; try again in a moment."
        );
        // named: the owner's exact text
        assert_eq!(
            no_address_message("Anna's phone"),
            "No address known for device Anna's phone yet. Searching the network; try again in a moment."
        );
    }

    #[test]
    fn td064_shell_errors_reach_the_window_as_plain_sentences() {
        for raw in [
            "sidecar terminated",
            "sidecar reader died",
            "sidecar exited: exit status: 1",
            "sidecar write: Broken pipe (os error 32)",
            "sidecar is shutting down (stdin closed)",
            "sidecar request timed out after 20s",
        ] {
            assert_eq!(
                plain_sync_error(raw, "Anna's phone"),
                "Tide's background service stopped during the sync.",
                "{raw}"
            );
        }
        assert_eq!(
            plain_sync_error("device is not a trusted paired peer", "Anna's phone"),
            "Anna's phone is no longer paired with this device."
        );
        assert_eq!(
            plain_sync_error("Device aefeea33 is not a trusted paired peer", "Device aefeea33"),
            "Device aefeea33 is no longer paired with this device."
        );
        // the backend's own plain sentences pass through unchanged
        assert_eq!(
            plain_sync_error("The other device refused the connection.", "Anna's phone"),
            "The other device refused the connection."
        );
        // and none of the mapped texts carries internal wording
        for raw in ["sidecar terminated", "device is not a trusted paired peer"] {
            let m = plain_sync_error(raw, "Anna's phone").to_lowercase();
            assert!(!m.contains("sidecar") && !m.contains("trusted paired peer") && !m.contains("terminated"));
        }
    }

    #[test]
    fn td064_manual_sync_results_reach_the_window() {
        let src = include_str!("lib.rs");
        assert!(
            src.contains("\"tide://sync-results\""),
            "manual Sync now must emit its per-device results as the event tide://sync-results"
        );
    }

    /// TD-111: manual sync_now goes through the call without a shell timer.
    #[test]
    fn td111_manual_sync_now_uses_the_unbounded_call() {
        let src = include_str!("lib.rs");
        assert!(src.contains(".call_until_answered(\"sync_now\""));
        assert!(!src.contains("proxy(&sc, \"sync_now\""));
    }
}

#[cfg(test)]
mod stepa_review_fix_tests {
    use super::*;

    /// MINOR-1: the start-up command carries the CURRENT notice switch each time it is built.
    #[test]
    fn service_command_uses_the_notify_attention_value_it_is_given() {
        let env_of = |on: bool| {
            let c = service_command("node", std::path::Path::new("s.mjs"), std::path::Path::new("d.db"), std::path::Path::new("dir"), on);
            c.get_envs()
                .find(|(k, _)| *k == "TIDE_NOTIFY_ATTENTION")
                .and_then(|(_, v)| v.map(|v| v.to_string_lossy().into_owned()))
        };
        assert_eq!(env_of(true).as_deref(), Some("1"));
        assert_eq!(env_of(false).as_deref(), Some("0"));
    }

    /// TD-122: the sidecar is told which desktop file id to put in its notification hint.
    #[test]
    fn service_command_sets_the_desktop_entry_id() {
        let c = service_command("node", std::path::Path::new("s.mjs"), std::path::Path::new("d.db"), std::path::Path::new("dir"), true);
        let v = c
            .get_envs()
            .find(|(k, _)| *k == "TIDE_DESKTOP_ENTRY")
            .and_then(|(_, v)| v.map(|v| v.to_string_lossy().into_owned()));
        let want = if cfg!(debug_assertions) { "com.tide.app" } else { "Tide" };
        assert_eq!(v.as_deref(), Some(want));
        assert!(v.unwrap().chars().all(|c| c.is_ascii_alphanumeric() || "._-".contains(c)));
    }

    /// MINOR-1: what launch and replay push is exactly the saved scheduler settings plus the switch.
    #[test]
    fn settings_args_carry_s1_to_s3_and_the_attention_switch() {
        let mut s = TideSettings::default();
        s.sync_debounce_seconds = 7.0;
        s.sweep_interval_minutes = 9.0;
        s.max_concurrent_sessions = 2.0;
        s.general_notify_attention = false;
        let a = settings_args(&s.clamped());
        assert_eq!(a["sync_debounce_seconds"], 7.0);
        assert_eq!(a["sweep_interval_minutes"], 9.0);
        assert_eq!(a["max_concurrent_sessions"], 2.0);
        assert_eq!(a["notify_attention"], false);
        let replay = fn_body("fn replay_after_restart");
        assert!(replay.contains("push_current_settings(app, &sc)"), "replay pushes settings");
        assert!(replay.contains("bring_listener_back(&sc)"), "replay brings the listener back");
        assert!(replay.contains("push_saved_device_name(app, &sc)"), "replay pushes the device name");
        assert!(code_only(include_str!("lib.rs")).contains("push_current_settings(&app2, &sc2)"), "launch pushes settings");
        assert!(replay.contains("android_host::push_current_network(app)"), "replay tells the new core the Wi-Fi state (TD-149 WP 4)");
        assert!(code_only(include_str!("lib.rs")).contains("android_host::push_current_network(&app2)"), "launch tells the core the Wi-Fi state");
        assert!(fn_body("fn push_current_settings").contains("CONFIG_WRITE_LOCK"), "load+send under the config lock");
    }

    /// Source with comment-only lines removed, so a commented-out call cannot satisfy a guard.
    fn code_only(src: &str) -> String {
        src.lines().filter(|l| !l.trim_start().starts_with("//")).collect::<Vec<_>>().join("\n")
    }

    /// Body of the named function in lib.rs (comment lines removed), up to its closing brace.
    fn fn_body(sig: &str) -> String {
        let code = code_only(include_str!("lib.rs"));
        let start = code.find(&format!("\n{sig}")).expect(sig);
        let rest = &code[start + 1..];
        rest[..rest.find("\n}\n").expect("end of fn")].to_string()
    }

    /// MINOR-B (review r2): the gate guard releases on a panic after it was taken, and the hand-over
    /// keeps it held; trigger_sync_now really uses both.
    #[test]
    fn sync_gate_guard_releases_on_panic_and_handover_keeps_it_held() {
        let gate = SyncFlight(AtomicBool::new(false));
        let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _g = take_flight(&gate).unwrap();
            panic!("firewall check blew up");
        }));
        assert!(r.is_err());
        assert!(!gate.0.load(Ordering::SeqCst), "released by the guard on panic");
        let g = take_flight(&gate).unwrap();
        assert!(take_flight(&gate).is_err(), "second press refused while held");
        std::mem::forget(g); // the worker owns the gate
        assert!(gate.0.load(Ordering::SeqCst), "still held after the hand-over");
        let body = fn_body("fn trigger_sync_now");
        assert!(body.contains("take_flight(&flight)?"), "trigger_sync_now takes the gate through the guard");
        assert!(body.contains("std::mem::forget(flight_guard)"), "and hands it to the worker");
        assert!(!body.contains("flight.try_begin()"), "no unguarded take");
    }

    /// MINOR-2: an outage gives every paired device exactly the sentence.
    #[test]
    fn outage_results_name_every_device_with_the_bare_sentence() {
        let r = sync_outage_results(&[("d1".into(), "Anna's laptop".into()), ("d2".into(), "Device d2".into())]);
        let a = r.as_array().unwrap();
        assert_eq!(a.len(), 2);
        for (i, id) in ["d1", "d2"].iter().enumerate() {
            assert_eq!(a[i]["device_id"], *id);
            assert_eq!(a[i]["ok"], false);
            assert_eq!(a[i]["error"], "Background service not responding");
        }
    }

    /// MINOR-2: with the service down the paired devices are read from the database file.
    #[test]
    fn paired_devices_are_read_from_the_database_while_the_service_is_down() {
        let dir = std::env::temp_dir().join(format!("tide-relA-peers-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("t.db");
        {
            let c = rusqlite::Connection::open(&p).unwrap();
            c.execute_batch(
                "CREATE TABLE peers (device_id TEXT PRIMARY KEY, public_key BLOB, display_name TEXT NOT NULL, paired_at INTEGER, status TEXT, announced_name TEXT);
                 INSERT INTO peers VALUES ('aaaaaaaa11','k','Nick',1,'trusted','Announced');
                 INSERT INTO peers VALUES ('bbbbbbbb22','k','',2,'trusted','Announced');
                 INSERT INTO peers VALUES ('cccccccc33','k','',3,'trusted',NULL);
                 INSERT INTO peers VALUES ('dddddddd44','k','Gone',4,'revoked',NULL);",
            )
            .unwrap();
        }
        let got = paired_devices_from_db(&p);
        assert_eq!(
            got,
            vec![
                ("aaaaaaaa11".to_string(), "Nick".to_string()),
                ("bbbbbbbb22".to_string(), "Announced".to_string()),
                ("cccccccc33".to_string(), "Device cccccccc".to_string()),
            ]
        );
        assert!(paired_devices_from_db(&dir.join("missing.db")).is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A2 (M2/n2): the registration key is (port, instance name): a new identity on the same port re-registers.
    #[test]
    fn a2_mdns_registration_key_is_port_and_instance() {
        assert!(!mdns_registration_changed((47471, "a"), (47471, "a")));
        assert!(mdns_registration_changed((47471, "a"), (47471, "b")), "same port, new identity");
        assert!(mdns_registration_changed((47471, "a"), (47472, "a")));
        assert!(mdns_registration_changed((0, ""), (47471, "a")), "never registered");
        assert!(!mdns_registration_changed((47471, "a"), (0, "b")), "no port reported: nothing to announce");
        assert!(!mdns_registration_changed((47471, "a"), (47471, "")), "no name reported: no change");
    }

    /// A2 (M8): while a switch journal is pending the shell opens no database, even if the file exists.
    #[test]
    fn a2_shell_opens_no_database_while_the_switch_journal_is_pending() {
        let dir = std::env::temp_dir().join(format!("tide-a2-journal-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("tide-domain.db");
        {
            let c = rusqlite::Connection::open(&p).unwrap();
            c.execute_batch(
                "CREATE TABLE peers (device_id TEXT, display_name TEXT, announced_name TEXT, status TEXT, paired_at INTEGER);
                 INSERT INTO peers VALUES ('aaaaaaaa11','Nick',NULL,'trusted',1);",
            )
            .unwrap();
        }
        assert_eq!(paired_devices_from_db(&p).len(), 1, "control: readable without a journal");
        assert!(!switch_journal_pending(&p));
        std::fs::write(dir.join(SWITCH_JOURNAL), "{}").unwrap();
        assert!(switch_journal_pending(&p));
        assert!(paired_devices_from_db(&p).is_empty(), "journal pending: the database is not opened");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// TD-149 WP 4: an unusable key file has its own plain sentence, names the folder, and says nothing was lost.
    #[test]
    fn wp4_key_unreadable_message_is_plain() {
        let m = switch_failed_message(std::path::Path::new("/tmp/tide-data"), supervisor::SwitchCause::KeyUnreadable);
        assert!(m.contains("/tmp/tide-data") && m.contains("device_identity.key"));
        assert!(m.contains("Nothing was changed") && m.contains("only this one file"));
        assert!(m.contains("\u{201c}Use a new identity\u{201d}") && m.contains("Start fresh"), "{m}");
        assert!(!m.to_lowercase().contains("help"), "no one to ask for help: {m}");
        assert!(!m.contains("sidecar") && !m.contains("DC-") && !m.contains("79"), "no internal jargon: {m}");
    }

    /// The phone's own sentence for an unusable key file: no folder, no backup, a way out the user can reach.
    #[test]
    fn android_key_unreadable_message_gives_a_phone_way_out() {
        let dir = std::path::Path::new("/data/user/0/com.tide.app/files");
        let phone = key_unreadable_message(dir, true);
        assert!(phone.contains("Nothing was changed and nothing was deleted"), "{phone}");
        assert!(!phone.contains("Clearing") && !phone.contains("app data") && !phone.contains("deletes"), "no advice to clear data: {phone}");
        assert!(phone.contains("Tap \u{201c}Use a new identity\u{201d}") && phone.contains("Start fresh"), "the button and the next step: {phone}");
        assert!(!phone.contains("backup") && !phone.contains("folder") && !phone.contains("device_identity.key") && !phone.contains("/data/"), "nothing a phone user cannot reach: {phone}");
        assert!(!phone.contains("sidecar") && !phone.contains("DC-") && !phone.contains("79"), "no internal jargon: {phone}");
        assert!(!phone.to_lowercase().contains("help"), "no one to ask for help: {phone}");
        let desk = key_unreadable_message(dir, false);
        assert!(!desk.to_lowercase().contains("help"), "no one to ask for help: {desk}");
        assert!(desk.contains("only this one file") && desk.contains("Start fresh") && desk.contains("device_identity.key"), "desktop text: {desk}");
        assert_eq!(desk, switch_failed_message(dir, supervisor::SwitchCause::KeyUnreadable), "on this build the shell uses the desktop text");
    }

    /// A2 (n6): the failure text is plain words, names the folder, and carries no internal jargon.
    #[test]
    fn a2_switch_failed_message_is_plain_and_names_the_folder() {
        use supervisor::SwitchCause::*;
        let dir = std::path::Path::new("/tmp/tide-data");
        for cause in [FilesBusy, JournalDamaged, StartupFiles] {
            let m = switch_failed_message(dir, cause);
            assert!(m.contains("/tmp/tide-data"), "{cause:?} names the folder");
            assert!(m.contains("Nothing was") || m.contains("nothing was"), "{cause:?} says nothing was lost");
            assert!(!m.contains("sidecar") && !m.contains("DC-"), "{cause:?}: no internal jargon");
        }
        let busy = switch_failed_message(dir, FilesBusy);
        assert!(busy.starts_with("Tide could not finish starting fresh. Nothing was deleted."));
        assert!(busy.contains("Close other programs that use Tide's folder and start Tide again."));
        let bad = switch_failed_message(dir, JournalDamaged);
        assert!(bad.contains("damaged or does not belong to this installation"), "says what is wrong");
        assert!(bad.contains("move that one file out of the folder"), "says what the user can do");
        assert!(!bad.to_lowercase().contains("try again") && !bad.contains("and start Tide again"), "never just 'retry'");
        let files = switch_failed_message(dir, StartupFiles);
        assert!(files.contains("could not write its own files"));
    }

    /// bring_listener_back re-registration decision and payload (the mDNS daemon itself needs a
    /// network and is not started here).
    #[test]
    fn mdns_reregistration_decision_and_payload() {
        assert!(!mdns_reregister_needed(47471, 47471), "same port: no re-registration");
        assert!(mdns_reregister_needed(47471, 47472), "new port: re-register");
        assert!(mdns_reregister_needed(0, 47471), "never registered: register");
        assert!(!mdns_reregister_needed(47471, 0), "no port reported: nothing to announce");
        let info = serde_json::json!({ "listening_port": 47472, "instance_name": "tide-abc", "txt": { "v": "1", "n": 5 } });
        let (inst, port, txt) = mdns_registration_from_info(&info).unwrap();
        assert_eq!((inst.as_str(), port), ("tide-abc", 47472));
        assert_eq!(txt.get("v").map(String::as_str), Some("1"));
        assert!(!txt.contains_key("n"), "non-string TXT values are skipped as at launch");
        assert!(mdns_registration_from_info(&serde_json::json!({ "listening_port": 0, "instance_name": "x" })).is_none());
        assert!(mdns_registration_from_info(&serde_json::json!({ "listening_port": 1, "instance_name": "" })).is_none());
    }
}
