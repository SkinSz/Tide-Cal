//! DC-19 A.1.1 on Linux: "a tray can show Tide now" follows D-Bus, it is never polled.
//! org.kde.StatusNotifierWatcher must have an owner on the session bus and its property
//! IsStatusNotifierHostRegistered must be true. Callbacks run on the thread-default GLib main
//! context of the thread that calls `watch` (in the app: the main thread).

use gio::prelude::*;
use gio::{BusNameWatcherFlags, BusType, DBusCallFlags, DBusConnection, SignalSubscriptionId};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

const WATCHER: &str = "org.kde.StatusNotifierWatcher";
const PATH: &str = "/StatusNotifierWatcher";
const PROPERTY: &str = "IsStatusNotifierHostRegistered";

struct State {
    owned: AtomicBool,
    registered: AtomicBool,
    last: AtomicBool,
    sub: Mutex<Option<(DBusConnection, SignalSubscriptionId)>>,
    on_change: Box<dyn Fn(bool) + Send + Sync>,
}

impl State {
    /// Report only real changes; the state starts as "no tray".
    fn publish(&self) {
        let now = crate::window_policy::tray_available(
            crate::window_policy::platform(),
            self.owned.load(Ordering::SeqCst),
            self.registered.load(Ordering::SeqCst),
        );
        if self.last.swap(now, Ordering::SeqCst) != now {
            (self.on_change)(now);
        }
    }
}

fn refresh(conn: &DBusConnection, st: &Arc<State>) {
    let st = st.clone();
    conn.call(
        Some(WATCHER),
        PATH,
        "org.freedesktop.DBus.Properties",
        "Get",
        Some(&(WATCHER, PROPERTY).to_variant()),
        Some(gio::glib::VariantTy::new("(v)").unwrap()),
        DBusCallFlags::NONE,
        -1,
        gio::Cancellable::NONE,
        move |res| {
            let host = res
                .ok()
                .and_then(|v| v.try_child_value(0))
                .and_then(|v| v.as_variant())
                .and_then(|v| v.get::<bool>())
                .unwrap_or(false);
            st.registered.store(host, Ordering::SeqCst);
            st.publish();
        },
    );
}

/// Start watching; `on_change(true/false)` fires on every change of the tray state.
pub fn watch(on_change: impl Fn(bool) + Send + Sync + 'static) {
    let st = Arc::new(State {
        owned: AtomicBool::new(false),
        registered: AtomicBool::new(false),
        last: AtomicBool::new(false),
        sub: Mutex::new(None),
        on_change: Box::new(on_change),
    });
    let (appear, vanish) = (st.clone(), st);
    let _id = gio::bus_watch_name(
        BusType::Session,
        WATCHER,
        BusNameWatcherFlags::NONE,
        move |conn, _, _| {
            appear.owned.store(true, Ordering::SeqCst);
            // Host registered / unregistered signals: ask again instead of trusting the payload.
            let again = appear.clone();
            let id = conn.signal_subscribe(
                Some(WATCHER),
                Some(WATCHER),
                None,
                Some(PATH),
                None,
                gio::DBusSignalFlags::NONE,
                move |c, _, _, _, _, _| refresh(c, &again),
            );
            if let Some((old_conn, old)) = appear.sub.lock().unwrap().replace((conn.clone(), id)) {
                old_conn.signal_unsubscribe(old);
            }
            refresh(&conn, &appear);
        },
        move |_conn, _| {
            if let Some((c, id)) = vanish.sub.lock().unwrap().take() {
                c.signal_unsubscribe(id);
            }
            vanish.owned.store(false, Ordering::SeqCst);
            vanish.registered.store(false, Ordering::SeqCst);
            vanish.publish();
        },
    );
}

#[cfg(test)]
mod tests {
    use super::*;
    use gio::glib;
    use std::io::{BufRead, BufReader};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};

    struct Bus(std::process::Child, String);
    impl Drop for Bus {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }

    fn private_bus() -> Bus {
        let mut c = std::process::Command::new("dbus-daemon")
            .args(["--session", "--print-address", "--nofork"])
            .stdout(std::process::Stdio::piped())
            .spawn()
            .expect("dbus-daemon");
        let mut addr = String::new();
        BufReader::new(c.stdout.take().unwrap()).read_line(&mut addr).unwrap();
        Bus(c, addr.trim().to_string())
    }

    fn pump_until(what: &str, mut cond: impl FnMut() -> bool) {
        let ctx = glib::MainContext::default();
        let end = Instant::now() + Duration::from_secs(10);
        while !cond() {
            assert!(Instant::now() < end, "timed out waiting for {what}");
            ctx.iteration(false);
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    /// A small fake StatusNotifierWatcher on its own connection to the private bus.
    struct FakeWatcher {
        conn: DBusConnection,
        own: gio::OwnerId,
        host: Arc<AtomicBool>,
    }

    impl FakeWatcher {
        fn start(addr: &str, host: bool) -> FakeWatcher {
            let conn = DBusConnection::for_address_sync(
                addr,
                gio::DBusConnectionFlags::AUTHENTICATION_CLIENT | gio::DBusConnectionFlags::MESSAGE_BUS_CONNECTION,
                None,
                gio::Cancellable::NONE,
            )
            .unwrap();
            let xml = format!(
                "<node><interface name='{WATCHER}'><property name='{PROPERTY}' type='b' access='read'/>\
                 <signal name='StatusNotifierHostRegistered'/></interface></node>"
            );
            let info = gio::DBusNodeInfo::for_xml(&xml).unwrap().lookup_interface(WATCHER).unwrap();
            let host = Arc::new(AtomicBool::new(host));
            let h = host.clone();
            conn.register_object(
                PATH,
                &info,
                |_, _, _, _, _, _, _| {},
                move |_, _, _, _, _| h.load(Ordering::SeqCst).to_variant(),
                |_, _, _, _, _, _| false,
            )
            .unwrap();
            let own = gio::bus_own_name_on_connection(&conn, WATCHER, gio::BusNameOwnerFlags::NONE, |_, _| {}, |_, _| {});
            FakeWatcher { conn, own, host }
        }
        fn register_host(&self) {
            self.host.store(true, Ordering::SeqCst);
            self.conn.emit_signal(None, PATH, WATCHER, "StatusNotifierHostRegistered", None).unwrap();
        }
        fn stop(self) {
            gio::bus_unown_name(self.own);
        }
    }

    // R2 (A.1): a tray that appears, disappears and returns on a private session bus. A window
    // that follows the same rules as the app is never hidden while the tray is gone.
    #[test]
    fn r2_a1_tray_appears_disappears_and_returns() {
        let bus = private_bus();
        std::env::set_var("DBUS_SESSION_BUS_ADDRESS", &bus.1);
        std::env::remove_var("WAYLAND_DISPLAY");
        std::env::set_var("GDK_BACKEND", "x11");

        let seen = Arc::new(Mutex::new(Vec::<bool>::new()));
        let visible = Arc::new(AtomicBool::new(true));
        let shown_by_loss = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let (s2, v2, c2) = (seen.clone(), visible.clone(), shown_by_loss.clone());
        watch(move |ok| {
            s2.lock().unwrap().push(ok);
            if crate::window_policy::tray_change_shows(ok, v2.load(Ordering::SeqCst)) {
                v2.store(true, Ordering::SeqCst);
                c2.fetch_add(1, Ordering::SeqCst);
            }
        });
        let hist = || seen.lock().unwrap().clone();
        let ok_now = || hist().last().copied().unwrap_or(false);
        // The invariant: a hidden window means a tray is there.
        let invariant = || assert!(visible.load(Ordering::SeqCst) || ok_now(), "window hidden without a tray");

        // No watcher at all: no tray, and no change is reported.
        for _ in 0..20 {
            glib::MainContext::default().iteration(false);
            std::thread::sleep(Duration::from_millis(5));
        }
        assert!(hist().is_empty());
        // The close button decides from this state: minimize, not hide.
        assert_eq!(crate::window_policy::close_action(ok_now()), crate::window_policy::CloseAction::Minimize);

        // A watcher without a host is still no tray.
        let w = FakeWatcher::start(&bus.1, false);
        for _ in 0..40 {
            glib::MainContext::default().iteration(false);
            std::thread::sleep(Duration::from_millis(5));
        }
        assert!(hist().is_empty(), "owner without host is not a tray: {:?}", hist());

        // The host registers: the tray appears. The user hides the window to it.
        w.register_host();
        pump_until("tray up", ok_now);
        assert_eq!(crate::window_policy::close_action(ok_now()), crate::window_policy::CloseAction::Hide);
        visible.store(false, Ordering::SeqCst);
        invariant();

        // The watcher disappears while the window is hidden: shown at once (A.1.2).
        w.stop();
        pump_until("tray down", || !ok_now());
        assert!(visible.load(Ordering::SeqCst));
        assert_eq!(shown_by_loss.load(Ordering::SeqCst), 1);
        invariant();

        // It returns (host already registered): the tray is back; hide works again.
        let w2 = FakeWatcher::start(&bus.1, true);
        pump_until("tray back", ok_now);
        visible.store(false, Ordering::SeqCst);
        invariant();
        w2.stop();
        pump_until("tray down again", || !ok_now());
        assert!(visible.load(Ordering::SeqCst));
        assert_eq!(shown_by_loss.load(Ordering::SeqCst), 2);
        assert_eq!(hist(), vec![true, false, true, false]);
    }
}
