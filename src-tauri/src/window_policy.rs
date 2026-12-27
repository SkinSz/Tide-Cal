//! Window rules of the tray amendment (DC-19 A.1 to A.3, A.6): one pure place that decides every
//! hide, so that no path can hide the window while no tray can show it again.

use std::time::Duration;

/// A.6.2: how long a hidden start waits for the tray before it shows the window.
pub const HIDDEN_START_WAIT: Duration = Duration::from_secs(30);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Platform {
    Windows,
    LinuxX11,
    LinuxWayland,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CloseAction {
    Hide,
    Minimize,
}

/// A.3.3: on a Wayland desktop Tide runs through XWayland, the only way it is told about a
/// minimize. Only when XWayland is there (DISPLAY set) and the launch did not choose a backend.
/// The value is "x11,wayland": if XWayland cannot be reached after all, GTK falls back to Wayland.
pub fn xwayland_backend(wayland: bool, display: bool, backend_chosen: bool) -> Option<&'static str> {
    (wayland && display && !backend_chosen).then_some("x11,wayland")
}

pub fn platform() -> Platform {
    if cfg!(windows) {
        return Platform::Windows;
    }
    let x11_forced = std::env::var("GDK_BACKEND").map(|v| v.starts_with("x11")).unwrap_or(false);
    if std::env::var_os("WAYLAND_DISPLAY").is_some() && !x11_forced {
        Platform::LinuxWayland
    } else {
        Platform::LinuxX11
    }
}

/// A.1.1: "a tray can show Tide now". Windows: always. Linux: the watcher has an owner and a
/// host is registered.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))] // only the Linux tray watch calls it
pub fn tray_available(p: Platform, watcher_owned: bool, host_registered: bool) -> bool {
    match p {
        Platform::Windows => true,
        _ => watcher_owned && host_registered,
    }
}

/// A.2: the close button hides with a tray and minimizes without one.
pub fn close_action(tray: bool) -> CloseAction {
    if tray {
        CloseAction::Hide
    } else {
        CloseAction::Minimize
    }
}

/// A.3: a minimized window goes to the tray only when the setting is on, a tray is there and the
/// platform tells the app about minimizing (not native Wayland, A.3.3).
pub fn minimize_hides(p: Platform, setting: bool, tray: bool, is_minimized: bool) -> bool {
    setting && tray && is_minimized && p != Platform::LinuxWayland
}

/// A.1.2: the tray state changed; true when the window must be shown at once.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))] // only the Linux tray watch calls it
pub fn tray_change_shows(tray_now: bool, window_visible: bool) -> bool {
    !tray_now && !window_visible
}

/// A.6.2: the wait for the tray is over; true when the window must be shown now.
pub fn deadline_shows(tray: bool, window_visible: bool) -> bool {
    !tray && !window_visible
}

/// A.6.1/A.6.3: only the --hidden flag keeps the window from showing at the start.
pub fn shows_at_start(hidden_flag: bool) -> bool {
    !hidden_flag
}

#[cfg(test)]
mod tests {
    use super::*;
    use Platform::*;

    const ALL: [Platform; 3] = [Windows, LinuxX11, LinuxWayland];

    // R1 (A.1.1, A.2, A.3, A.6): the decision table, every platform with and without a tray.
    #[test]
    fn r1_a1_tray_available_per_platform() {
        for (own, host, want) in [(false, false, false), (true, false, false), (false, true, false), (true, true, true)] {
            assert_eq!(tray_available(Windows, own, host), true);
            assert_eq!(tray_available(LinuxX11, own, host), want);
            assert_eq!(tray_available(LinuxWayland, own, host), want);
        }
    }

    #[test]
    fn r1_a2_close_hides_with_tray_and_minimizes_without() {
        assert_eq!(close_action(true), CloseAction::Hide);
        assert_eq!(close_action(false), CloseAction::Minimize);
    }

    #[test]
    fn r1_a3_minimize_to_tray_table() {
        for p in ALL {
            for setting in [false, true] {
                for tray in [false, true] {
                    for min in [false, true] {
                        let want = setting && tray && min && p != LinuxWayland;
                        assert_eq!(minimize_hides(p, setting, tray, min), want, "{p:?} {setting} {tray} {min}");
                    }
                }
            }
        }
        // Spot checks that name the rows of the amendment.
        assert!(minimize_hides(Windows, true, true, true));
        assert!(minimize_hides(LinuxX11, true, true, true));
        assert!(!minimize_hides(LinuxWayland, true, true, true), "A.3.3");
        assert!(!minimize_hides(Windows, false, true, true), "A.3.1 off by default");
        assert!(!minimize_hides(LinuxX11, true, false, true), "never hide without a tray");
    }

    #[test]
    fn a3_3_wayland_desktop_uses_xwayland_with_fallback() {
        assert_eq!(xwayland_backend(true, true, false), Some("x11,wayland"));
        assert_eq!(xwayland_backend(true, false, false), None, "no XWayland: native Wayland");
        assert_eq!(xwayland_backend(true, true, true), None, "a chosen GDK_BACKEND is kept");
        assert_eq!(xwayland_backend(false, true, false), None, "X11 desktop: nothing to change");
    }

    #[test]
    fn r1_a1_2_tray_loss_shows_a_hidden_window() {
        assert!(tray_change_shows(false, false));
        assert!(!tray_change_shows(false, true));
        assert!(!tray_change_shows(true, false));
    }

    #[test]
    fn r1_a6_hidden_start() {
        assert!(!shows_at_start(true));
        assert!(shows_at_start(false), "A.6.3 any other start shows the window");
        assert!(deadline_shows(false, false), "A.6.2 no tray after the wait: show");
        assert!(!deadline_shows(true, false), "tray came: stay hidden");
        assert!(!deadline_shows(false, true));
        assert_eq!(HIDDEN_START_WAIT, Duration::from_secs(30));
    }

    // The invariant behind A.1: whatever a hide path decides, the hide is only ordered with a tray.
    #[test]
    fn r1_a1_no_hide_decision_without_a_tray() {
        for p in ALL {
            for setting in [false, true] {
                for min in [false, true] {
                    assert!(!minimize_hides(p, setting, false, min));
                }
            }
        }
        assert_ne!(close_action(false), CloseAction::Hide);
    }
}
