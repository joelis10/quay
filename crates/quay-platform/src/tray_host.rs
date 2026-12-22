//! Whether a system tray host is available to show Quay's tray icon.
//!
//! macOS has a native menu bar, so an icon created there is usable. On Linux
//! the tray uses StatusNotifierItem; the icon is only useful when
//! `org.kde.StatusNotifierWatcher` is owned on the session bus and reports
//! `IsStatusNotifierHostRegistered`. Without a host, closing the main window
//! must quit rather than leave Quay running with nothing to bring it back.

/// Whether the current desktop can show a tray icon. Always true on macOS.
#[must_use]
pub fn tray_host_available() -> bool {
    imp::tray_host_available()
}

#[cfg(target_os = "linux")]
mod imp {
    use std::time::Duration;

    use zbus::blocking::Proxy;
    use zbus::blocking::connection::Builder;

    const WATCHER_NAME: &str = "org.kde.StatusNotifierWatcher";
    const WATCHER_PATH: &str = "/StatusNotifierWatcher";
    const WATCHER_INTERFACE: &str = "org.kde.StatusNotifierWatcher";

    pub fn tray_host_available() -> bool {
        let Ok(connection) =
            Builder::session().and_then(|builder| builder.method_timeout(Duration::from_millis(400)).build())
        else {
            return false;
        };
        let Ok(dbus) =
            Proxy::new(&connection, "org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus")
        else {
            return false;
        };
        let owned: bool = match dbus.call("NameHasOwner", &WATCHER_NAME) {
            Ok(owned) => owned,
            Err(_) => return false,
        };
        if !owned {
            return false;
        }
        let Ok(watcher) = Proxy::new(&connection, WATCHER_NAME, WATCHER_PATH, WATCHER_INTERFACE) else {
            return false;
        };
        watcher.get_property::<bool>("IsStatusNotifierHostRegistered").unwrap_or(false)
    }
}

#[cfg(not(target_os = "linux"))]
mod imp {
    pub fn tray_host_available() -> bool {
        true
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn non_linux_has_a_menu_bar_host() {
        #[cfg(not(target_os = "linux"))]
        assert!(super::tray_host_available());
    }
}
