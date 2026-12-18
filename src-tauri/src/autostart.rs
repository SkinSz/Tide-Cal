#![allow(dead_code)] // the desktop-file half is unused on Windows, the registry half on Linux
//! DC-19 A.5: start Tide with the computer. The entry itself (a desktop file on Linux, a Run value
//! on Windows) is the only record of the choice; there is no copy in the settings file (A.5.4).

use serde::{Deserialize, Serialize};
use std::path::PathBuf;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Mode {
    Off,
    Window,
    Hidden,
}

/// What is stored: the program, the way it starts and whether the system switched it off.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Entry {
    pub exe: String,
    pub hidden: bool,
    pub switched_off: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub struct State {
    pub mode: Mode,
    pub switched_off: bool,
}

pub trait Store {
    fn read(&self) -> Result<Option<Entry>, String>;
    fn write(&self, entry: &Entry) -> Result<(), String>;
    fn remove(&self) -> Result<(), String>;
}

pub fn state(store: &dyn Store) -> Result<State, String> {
    Ok(match store.read()? {
        None => State { mode: Mode::Off, switched_off: false },
        Some(e) => State { mode: if e.hidden { Mode::Hidden } else { Mode::Window }, switched_off: e.switched_off },
    })
}

/// An explicit choice in Options; it also clears a switch-off done in the system.
pub fn set(store: &dyn Store, exe: &str, mode: Mode) -> Result<(), String> {
    match mode {
        Mode::Off => store.remove(),
        Mode::Window | Mode::Hidden => {
            store.write(&Entry { exe: exe.to_string(), hidden: mode == Mode::Hidden, switched_off: false })
        }
    }
}

/// A.5.5: after an update or a move the entry points to the new program path and keeps its
/// choice, including a switch-off by the system.
pub fn reconcile(store: &dyn Store, exe: &str) -> Result<bool, String> {
    match store.read()? {
        Some(e) if e.exe != exe => {
            store.write(&Entry { exe: exe.to_string(), ..e })?;
            Ok(true)
        }
        _ => Ok(false),
    }
}

/// A.5.7: desktops that do not read autostart files by themselves.
pub fn manual_line(xdg_current_desktop: &str, exe: &str) -> Option<String> {
    let d = xdg_current_desktop.to_ascii_lowercase();
    let is = |n: &str| d.split(':').any(|p| p == n);
    let path = if exe.contains(' ') { format!("\"{exe}\"") } else { exe.to_string() };
    if is("hyprland") {
        Some(format!("exec-once = {path} --hidden"))
    } else if is("sway") || is("i3") {
        Some(format!("exec {path} --hidden"))
    } else {
        None
    }
}

/// A.5.5: a binary run from a build folder (or a debug build) is a development build; it never
/// writes an entry, so it cannot repoint the installed program's entry at itself.
pub fn is_development_build(exe: &str) -> bool {
    cfg!(debug_assertions) || exe.split(['/', '\\']).any(|c| c == "target")
}

/// The program path written to the entry. Linux: the resolved real path. Windows: current_exe()
/// as it is (already absolute); canonicalize would give a `\\?\` path that Explorer and Task
/// Manager may not handle.
pub fn entry_exe(current: &std::path::Path) -> String {
    #[cfg(windows)]
    {
        strip_verbatim(&current.to_string_lossy())
    }
    #[cfg(not(windows))]
    {
        std::fs::canonicalize(current).unwrap_or_else(|_| current.to_path_buf()).to_string_lossy().into_owned()
    }
}

/// Remove the extended-length prefix `\\?\` of a drive path (not of a UNC path).
pub fn strip_verbatim(p: &str) -> String {
    match p.strip_prefix(r"\\?\") {
        Some(rest) if !rest.starts_with("UNC\\") => rest.to_string(),
        _ => p.to_string(),
    }
}

// ---------------------------------------------------------------------------------------------
// Linux: ~/.config/autostart/com.tide.app.desktop
// ---------------------------------------------------------------------------------------------

pub const DESKTOP_FILE: &str = "com.tide.app.desktop";

pub fn desktop_path(xdg_config_home: Option<&str>, home: Option<&str>) -> Option<PathBuf> {
    let base = match xdg_config_home.filter(|s| !s.is_empty()) {
        Some(x) => PathBuf::from(x),
        None => PathBuf::from(home.filter(|s| !s.is_empty())?).join(".config"),
    };
    Some(base.join("autostart").join(DESKTOP_FILE))
}

/// Desktop Entry string values: backslash is written twice.
fn value_escape(s: &str) -> String {
    s.replace('\\', "\\\\")
}

/// Exec quoting of the specification: double quotes, and inside them backslash before `"`, `` ` ``,
/// `$` and `\`; a literal percent sign is `%%`. The result is then value-escaped.
fn exec_quote(exe: &str) -> String {
    let mut q = String::from("\"");
    for c in exe.chars() {
        match c {
            '"' | '`' | '$' | '\\' => {
                q.push('\\');
                q.push(c);
            }
            '%' => q.push_str("%%"),
            _ => q.push(c),
        }
    }
    q.push('"');
    value_escape(&q)
}

pub fn render_desktop(e: &Entry) -> Result<String, String> {
    if e.exe.chars().any(|c| c.is_control()) {
        return Err("the program path contains a control character".into());
    }
    let mut s = String::from("[Desktop Entry]\nType=Application\nName=Tide\n");
    s.push_str(&format!("Exec={}{}\n", exec_quote(&e.exe), if e.hidden { " --hidden" } else { "" }));
    s.push_str(&format!("TryExec={}\n", value_escape(&e.exe)));
    s.push_str("Terminal=false\nStartupNotify=false\n");
    if e.switched_off {
        s.push_str("Hidden=true\nX-GNOME-Autostart-enabled=false\n");
    }
    Ok(s)
}

pub fn parse_desktop(text: &str) -> Option<Entry> {
    let (mut exec, mut off) = (None, false);
    for line in text.lines() {
        let Some((k, v)) = line.split_once('=') else { continue };
        match k.trim() {
            "Exec" => exec = Some(v.to_string()),
            "Hidden" if v.trim().eq_ignore_ascii_case("true") => off = true,
            "X-GNOME-Autostart-enabled" if v.trim().eq_ignore_ascii_case("false") => off = true,
            _ => {}
        }
    }
    let exec = exec?.replace("\\\\", "\\");
    let rest = exec.strip_prefix('"')?;
    let (mut exe, mut chars) = (String::new(), rest.chars());
    loop {
        match chars.next()? {
            '"' => break,
            '\\' => exe.push(chars.next()?),
            '%' => {
                if chars.next()? != '%' {
                    return None;
                }
                exe.push('%');
            }
            c => exe.push(c),
        }
    }
    let hidden = match chars.as_str().trim() {
        "" => false,
        "--hidden" => true,
        _ => return None,
    };
    Some(Entry { exe, hidden, switched_off: off })
}

pub struct DesktopFile(pub PathBuf);

impl Store for DesktopFile {
    fn read(&self) -> Result<Option<Entry>, String> {
        match std::fs::read_to_string(&self.0) {
            Ok(t) => Ok(parse_desktop(&t)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(format!("{}: {e}", self.0.display())),
        }
    }
    fn write(&self, entry: &Entry) -> Result<(), String> {
        let text = render_desktop(entry)?;
        let dir = self.0.parent().ok_or("no folder")?;
        std::fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
        let tmp = self.0.with_extension("desktop.tmp");
        std::fs::write(&tmp, text).map_err(|e| format!("{}: {e}", tmp.display()))?;
        std::fs::rename(&tmp, &self.0).map_err(|e| format!("{}: {e}", self.0.display()))
    }
    fn remove(&self) -> Result<(), String> {
        match std::fs::remove_file(&self.0) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(format!("{}: {e}", self.0.display())),
        }
    }
}

// ---------------------------------------------------------------------------------------------
// Windows: HKCU\Software\Microsoft\Windows\CurrentVersion\Run, value "Tide"
// ---------------------------------------------------------------------------------------------

pub const RUN_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
pub const APPROVED_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run";
pub const RUN_VALUE: &str = "Tide";

pub fn render_run(e: &Entry) -> String {
    format!("\"{}\"{}", e.exe, if e.hidden { " --hidden" } else { "" })
}

pub fn parse_run(text: &str) -> Option<(String, bool)> {
    let rest = text.strip_prefix('"')?;
    let (exe, tail) = rest.split_once('"')?;
    match tail.trim() {
        "" => Some((exe.to_string(), false)),
        "--hidden" => Some((exe.to_string(), true)),
        _ => None,
    }
}

/// Task Manager keeps its on/off switch in a 12 byte value: an even first byte is on, an odd one
/// is off. The format is not documented by Microsoft, so only that first byte is read.
pub fn approved_is_off(bytes: &[u8]) -> bool {
    bytes.first().map(|b| b % 2 == 1).unwrap_or(false)
}

pub const APPROVED_ON: [u8; 12] = [2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];

pub trait Registry {
    fn get_string(&self, key: &str, name: &str) -> Result<Option<String>, String>;
    fn set_string(&self, key: &str, name: &str, value: &str) -> Result<(), String>;
    fn get_binary(&self, key: &str, name: &str) -> Result<Option<Vec<u8>>, String>;
    fn set_binary(&self, key: &str, name: &str, value: &[u8]) -> Result<(), String>;
    fn delete(&self, key: &str, name: &str) -> Result<(), String>;
}

pub struct RunValue<R: Registry>(pub R);

impl<R: Registry> Store for RunValue<R> {
    fn read(&self) -> Result<Option<Entry>, String> {
        let Some(text) = self.0.get_string(RUN_KEY, RUN_VALUE)? else { return Ok(None) };
        let Some((exe, hidden)) = parse_run(&text) else { return Ok(None) };
        let off = self.0.get_binary(APPROVED_KEY, RUN_VALUE)?.map(|b| approved_is_off(&b)).unwrap_or(false);
        Ok(Some(Entry { exe, hidden, switched_off: off }))
    }
    fn write(&self, entry: &Entry) -> Result<(), String> {
        self.0.set_string(RUN_KEY, RUN_VALUE, &render_run(entry))?;
        if !entry.switched_off {
            self.0.set_binary(APPROVED_KEY, RUN_VALUE, &APPROVED_ON)?;
        }
        Ok(())
    }
    fn remove(&self) -> Result<(), String> {
        self.0.delete(RUN_KEY, RUN_VALUE)?;
        self.0.delete(APPROVED_KEY, RUN_VALUE)
    }
}

#[cfg(windows)]
pub struct Hkcu;

#[cfg(windows)]
impl Registry for Hkcu {
    fn get_string(&self, key: &str, name: &str) -> Result<Option<String>, String> {
        use winreg::{enums::*, RegKey};
        match RegKey::predef(HKEY_CURRENT_USER).open_subkey(key) {
            Ok(k) => match k.get_value::<String, _>(name) {
                Ok(v) => Ok(Some(v)),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
                Err(e) => Err(e.to_string()),
            },
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(e.to_string()),
        }
    }
    fn set_string(&self, key: &str, name: &str, value: &str) -> Result<(), String> {
        use winreg::{enums::*, RegKey};
        let (k, _) = RegKey::predef(HKEY_CURRENT_USER).create_subkey(key).map_err(|e| e.to_string())?;
        k.set_value(name, &value).map_err(|e| e.to_string())
    }
    fn get_binary(&self, key: &str, name: &str) -> Result<Option<Vec<u8>>, String> {
        use winreg::{enums::*, RegKey};
        match RegKey::predef(HKEY_CURRENT_USER).open_subkey(key) {
            Ok(k) => match k.get_raw_value(name) {
                Ok(v) => Ok(Some(v.bytes)),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
                Err(e) => Err(e.to_string()),
            },
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(e.to_string()),
        }
    }
    fn set_binary(&self, key: &str, name: &str, value: &[u8]) -> Result<(), String> {
        use winreg::{enums::*, RegKey, RegValue};
        let (k, _) = RegKey::predef(HKEY_CURRENT_USER).create_subkey(key).map_err(|e| e.to_string())?;
        k.set_raw_value(name, &RegValue { bytes: value.to_vec().into(), vtype: REG_BINARY }).map_err(|e| e.to_string())
    }
    fn delete(&self, key: &str, name: &str) -> Result<(), String> {
        use winreg::{enums::*, RegKey};
        match RegKey::predef(HKEY_CURRENT_USER).open_subkey_with_flags(key, KEY_SET_VALUE) {
            Ok(k) => match k.delete_value(name) {
                Ok(()) => Ok(()),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
                Err(e) => Err(e.to_string()),
            },
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(e.to_string()),
        }
    }
}

/// The store of this platform.
pub fn platform_store() -> Result<Box<dyn Store>, String> {
    #[cfg(windows)]
    return Ok(Box::new(RunValue(Hkcu)));
    #[cfg(target_os = "linux")]
    return desktop_path(std::env::var("XDG_CONFIG_HOME").ok().as_deref(), std::env::var("HOME").ok().as_deref())
        .map(|p| Box::new(DesktopFile(p)) as Box<dyn Store>)
        .ok_or_else(|| "no home folder".to_string());
    #[cfg(not(any(windows, target_os = "linux")))]
    return Err("not supported on this system".to_string());
}


#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::collections::HashMap;

    fn temp_dir(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("tide-autostart-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    const NASTY: [&str; 6] = [
        "/usr/bin/tide",
        "/opt/My Apps/tide",
        "/opt/it's \"quoted\"/tide",
        "/opt/100%/tide %U %%",
        "/opt/$HOME/`x`/back\\slash/tide",
        "/opt/ünï cöde/tide",
    ];

    // ---- R4 Linux: desktop entry ------------------------------------------------------------

    #[test]
    fn r4_a5_2_path_follows_xdg_config_home_else_home() {
        assert_eq!(desktop_path(Some("/x/cfg"), Some("/h")).unwrap(), PathBuf::from("/x/cfg/autostart/com.tide.app.desktop"));
        assert_eq!(desktop_path(None, Some("/h")).unwrap(), PathBuf::from("/h/.config/autostart/com.tide.app.desktop"));
        assert_eq!(desktop_path(Some(""), Some("/h")).unwrap(), PathBuf::from("/h/.config/autostart/com.tide.app.desktop"));
        assert!(desktop_path(None, None).is_none());
    }

    #[test]
    fn r4_a5_2_entry_has_quoted_exec_tryexec_and_hidden_flag() {
        let e = Entry { exe: "/opt/My Apps/tide".into(), hidden: true, switched_off: false };
        let t = render_desktop(&e).unwrap();
        assert!(t.contains("Exec=\"/opt/My Apps/tide\" --hidden\n"), "{t}");
        assert!(t.contains("TryExec=/opt/My Apps/tide\n"));
        let w = render_desktop(&Entry { hidden: false, ..e.clone() }).unwrap();
        assert!(w.contains("Exec=\"/opt/My Apps/tide\"\n") && !w.contains("--hidden"));
    }

    #[test]
    fn r4_a5_2_nasty_paths_round_trip_through_the_text() {
        for exe in NASTY {
            for hidden in [false, true] {
                for off in [false, true] {
                    let e = Entry { exe: exe.into(), hidden, switched_off: off };
                    assert_eq!(parse_desktop(&render_desktop(&e).unwrap()), Some(e.clone()), "{exe}");
                }
            }
        }
        assert!(render_desktop(&Entry { exe: "/a\nb".into(), hidden: false, switched_off: false }).is_err());
    }

    #[test]
    fn r4_a5_2_percent_is_escaped_and_other_codes_are_refused() {
        let t = render_desktop(&Entry { exe: "/o/100%/t".into(), hidden: false, switched_off: false }).unwrap();
        assert!(t.contains("100%%"));
        assert_eq!(parse_desktop("Exec=\"/o/%U/t\"\n"), None);
    }

    #[test]
    fn r4_a5_2_desktop_file_written_read_back_changed_removed() {
        let dir = temp_dir("file");
        let path = desktop_path(Some(dir.to_str().unwrap()), None).unwrap();
        let store = DesktopFile(path.clone());
        assert_eq!(state(&store).unwrap(), State { mode: Mode::Off, switched_off: false });
        for exe in NASTY {
            set(&store, exe, Mode::Hidden).unwrap();
            assert_eq!(state(&store).unwrap(), State { mode: Mode::Hidden, switched_off: false });
            assert_eq!(store.read().unwrap().unwrap().exe, exe);
            set(&store, exe, Mode::Window).unwrap();
            assert_eq!(state(&store).unwrap().mode, Mode::Window);
        }
        assert_eq!(std::fs::read_dir(path.parent().unwrap()).unwrap().count(), 1, "one file only");
        set(&store, "/usr/bin/tide", Mode::Off).unwrap();
        assert!(!path.exists());
        set(&store, "/usr/bin/tide", Mode::Off).unwrap(); // already off is fine
    }

    // A.5.4: a switch-off in the system is shown, never undone by Tide on its own.
    #[test]
    fn r4_a5_4_system_switch_off_is_seen_and_not_undone_by_reconcile() {
        let dir = temp_dir("off");
        let store = DesktopFile(desktop_path(Some(dir.to_str().unwrap()), None).unwrap());
        set(&store, "/old/tide", Mode::Hidden).unwrap();
        // KDE writes Hidden=true into the same file.
        let p = &store.0;
        let t = std::fs::read_to_string(p).unwrap() + "Hidden=true\n";
        std::fs::write(p, t).unwrap();
        assert_eq!(state(&store).unwrap(), State { mode: Mode::Hidden, switched_off: true });
        // The program moved: path corrected, choice and switch-off kept.
        assert!(reconcile(&store, "/new/tide").unwrap());
        assert_eq!(store.read().unwrap(), Some(Entry { exe: "/new/tide".into(), hidden: true, switched_off: true }));
        // GNOME's key counts as well.
        std::fs::write(p, "[Desktop Entry]\nExec=\"/new/tide\"\nX-GNOME-Autostart-enabled=false\n").unwrap();
        assert!(state(&store).unwrap().switched_off);
        // Choosing again in Options switches it on.
        set(&store, "/new/tide", Mode::Window).unwrap();
        assert_eq!(state(&store).unwrap(), State { mode: Mode::Window, switched_off: false });
    }

    // A.5.5: program path changed.
    #[test]
    fn r4_a5_5_program_path_change_is_corrected_and_same_path_is_left_alone() {
        let dir = temp_dir("move");
        let store = DesktopFile(desktop_path(Some(dir.to_str().unwrap()), None).unwrap());
        assert!(!reconcile(&store, "/usr/bin/tide").unwrap(), "nothing to correct without an entry");
        assert!(!store.0.exists());
        set(&store, "/usr/bin/tide", Mode::Window).unwrap();
        assert!(!reconcile(&store, "/usr/bin/tide").unwrap());
        assert!(reconcile(&store, "/opt/Tide App/tide").unwrap());
        assert_eq!(store.read().unwrap(), Some(Entry { exe: "/opt/Tide App/tide".into(), hidden: false, switched_off: false }));
    }

    #[test]
    fn r4_a5_7_manual_line_only_for_desktops_without_autostart() {
        assert_eq!(manual_line("sway", "/usr/bin/tide").unwrap(), "exec /usr/bin/tide --hidden");
        assert_eq!(manual_line("Hyprland", "/o p/tide").unwrap(), "exec-once = \"/o p/tide\" --hidden");
        assert_eq!(manual_line("Hyprland", "/usr/bin/tide").unwrap(), "exec-once = /usr/bin/tide --hidden");
        assert!(manual_line("i3", "/t").is_some());
        assert!(manual_line("KDE", "/t").is_none());
        assert!(manual_line("GNOME", "/t").is_none());
        assert!(manual_line("", "/t").is_none());
    }

    // MINOR-4: a binary in a build folder is a development build.
    #[test]
    fn r4_a5_5_build_folder_binary_is_a_development_build() {
        assert!(is_development_build("/home/u/tide/.claude/worktrees/x/src-tauri/target/release/app"));
        assert!(is_development_build(r"C:\src\tide\src-tauri\target\release\tide.exe"));
        if !cfg!(debug_assertions) {
            assert!(!is_development_build("/usr/bin/tide"));
            assert!(!is_development_build(r"C:\Program Files\Tide\tide.exe"));
        }
        assert!(!"/usr/bin/tide".split('/').any(|c| c == "target"));
    }

    // MAJOR-2: the path form written to the entry.
    #[test]
    fn r4_a5_3_windows_path_has_no_extended_length_prefix() {
        assert_eq!(strip_verbatim(r"\\?\C:\Users\Jo\Tide\tide.exe"), r"C:\Users\Jo\Tide\tide.exe");
        assert_eq!(strip_verbatim(r"C:\Users\Jo\Tide\tide.exe"), r"C:\Users\Jo\Tide\tide.exe");
        assert_eq!(strip_verbatim(r"\\?\UNC\srv\share\tide.exe"), r"\\?\UNC\srv\share\tide.exe");
        #[cfg(windows)]
        assert!(!entry_exe(&std::env::current_exe().unwrap()).starts_with(r"\\?\"));
    }

    // ---- R4 Windows: registry value, against a fake registry ---------------------------------

    #[derive(Default)]
    struct Fake {
        strings: RefCell<HashMap<(String, String), String>>,
        bins: RefCell<HashMap<(String, String), Vec<u8>>>,
    }
    impl Registry for Fake {
        fn get_string(&self, k: &str, n: &str) -> Result<Option<String>, String> {
            Ok(self.strings.borrow().get(&(k.into(), n.into())).cloned())
        }
        fn set_string(&self, k: &str, n: &str, v: &str) -> Result<(), String> {
            self.strings.borrow_mut().insert((k.into(), n.into()), v.into());
            Ok(())
        }
        fn get_binary(&self, k: &str, n: &str) -> Result<Option<Vec<u8>>, String> {
            Ok(self.bins.borrow().get(&(k.into(), n.into())).cloned())
        }
        fn set_binary(&self, k: &str, n: &str, v: &[u8]) -> Result<(), String> {
            self.bins.borrow_mut().insert((k.into(), n.into()), v.to_vec());
            Ok(())
        }
        fn delete(&self, k: &str, n: &str) -> Result<(), String> {
            self.strings.borrow_mut().remove(&(k.into(), n.into()));
            self.bins.borrow_mut().remove(&(k.into(), n.into()));
            Ok(())
        }
    }

    const WIN_PATHS: [&str; 4] = [
        r"C:\Program Files\Tide\tide.exe",
        r"C:\Users\Jo Smith\AppData\Local\Tide\tide.exe",
        r"D:\100%\%APPDATA%\tide.exe",
        r"C:\Ünï\tide.exe",
    ];

    #[test]
    fn r4_a5_3_run_value_written_read_back_changed_removed() {
        let store = RunValue(Fake::default());
        assert_eq!(state(&store).unwrap(), State { mode: Mode::Off, switched_off: false });
        for exe in WIN_PATHS {
            set(&store, exe, Mode::Hidden).unwrap();
            assert_eq!(store.0.get_string(RUN_KEY, "Tide").unwrap().unwrap(), format!("\"{exe}\" --hidden"));
            assert_eq!(state(&store).unwrap(), State { mode: Mode::Hidden, switched_off: false });
            assert_eq!(store.read().unwrap().unwrap().exe, exe);
            set(&store, exe, Mode::Window).unwrap();
            assert_eq!(store.0.get_string(RUN_KEY, "Tide").unwrap().unwrap(), format!("\"{exe}\""));
        }
        assert_eq!(store.0.strings.borrow().len(), 1, "one value only");
        set(&store, WIN_PATHS[0], Mode::Off).unwrap();
        assert_eq!(store.0.strings.borrow().len(), 0);
        assert_eq!(store.0.bins.borrow().len(), 0);
        set(&store, WIN_PATHS[0], Mode::Off).unwrap();
    }

    #[test]
    fn r4_a5_4_task_manager_switch_off_is_seen_and_kept() {
        let store = RunValue(Fake::default());
        set(&store, r"C:\a\tide.exe", Mode::Window).unwrap();
        // Task Manager flips the first byte to odd.
        let mut off = APPROVED_ON;
        off[0] = 3;
        store.0.set_binary(APPROVED_KEY, "Tide", &off).unwrap();
        assert_eq!(state(&store).unwrap(), State { mode: Mode::Window, switched_off: true });
        // The program moved: corrected, still off.
        assert!(reconcile(&store, r"C:\b\tide.exe").unwrap());
        assert_eq!(store.0.get_binary(APPROVED_KEY, "Tide").unwrap().unwrap()[0], 3);
        assert_eq!(state(&store).unwrap(), State { mode: Mode::Window, switched_off: true });
        // An explicit choice in Options turns it on again.
        set(&store, r"C:\b\tide.exe", Mode::Hidden).unwrap();
        assert_eq!(state(&store).unwrap(), State { mode: Mode::Hidden, switched_off: false });
        assert!(approved_is_off(&[1]) && approved_is_off(&[3, 0]) && !approved_is_off(&[2]) && !approved_is_off(&[]));
    }

    #[test]
    fn r4_a5_5_windows_program_path_change_keeps_the_choice() {
        let store = RunValue(Fake::default());
        set(&store, r"C:\old\tide.exe", Mode::Hidden).unwrap();
        assert!(reconcile(&store, r"C:\new dir\tide.exe").unwrap());
        assert_eq!(store.read().unwrap(), Some(Entry { exe: r"C:\new dir\tide.exe".into(), hidden: true, switched_off: false }));
    }

    #[test]
    fn r4_run_value_text_round_trip_and_foreign_values() {
        for exe in WIN_PATHS {
            for hidden in [false, true] {
                let e = Entry { exe: exe.into(), hidden, switched_off: false };
                assert_eq!(parse_run(&render_run(&e)), Some((exe.to_string(), hidden)));
            }
        }
        assert_eq!(parse_run(r"C:\x\tide.exe"), None);
        assert_eq!(parse_run("\"C:\\x\" --other"), None);
    }
}
