//! Linux AT-SPI D-Bus adapter for browser address reading and runtime flags.
//!
//! Boundaries used:
//! - Accessibility bus address: session bus `org.a11y.Bus` at `/org/a11y/bus`,
//!   method `GetAddress` (<https://github.com/GNOME/at-spi2-core/blob/main/bus/README.md>).
//! - Runtime flags: `org.a11y.Status` properties `IsEnabled` and
//!   `ScreenReaderEnabled` on the same object, written through
//!   `org.freedesktop.DBus.Properties` only. Never gsettings.
//! - Registry and app trees: on the accessibility bus, destination
//!   `org.a11y.atspi.Registry`, object `/org/a11y/atspi/accessible/root`,
//!   interface `org.a11y.atspi.Accessible`; `GetChildren` returns `a(so)` app
//!   references. Child roles come from `GetRole`, state from `GetState`,
//!   names from the `Name` property, and address text from
//!   `org.a11y.atspi.Text.GetText` (see `atspi_tree.rs`).
//! - App PID matching asks the a11y bus daemon
//!   `org.freedesktop.DBus.GetConnectionUnixProcessID`, with a normalised
//!   app-name fallback for Flatpak (host and sandbox PIDs differ).
//! - All calls run on the watcher's background thread (or a spawned blocking
//!   worker for Settings restart detection) with the shared node/time budget
//!   and a short zbus method timeout. Connections are dropped with the reader
//!   or after flag restoration.

use std::collections::{HashMap, VecDeque};
use std::sync::Arc;
use std::time::Duration;

use zbus::blocking::{Connection, Proxy};
use zbus::zvariant::OwnedObjectPath;

use super::a11y_flags::{A11yStatus, A11yStatusBus};
use super::activity::{AppInfo, BrowserKind, BrowserPage, browser_page_from_omnibox};
use super::atspi_tree::{
    AtspiError, AtspiNode, AtspiRole, ScanBudget, app_name_candidates, app_name_matches, page_from_address,
    scan_for_address, scan_for_address_any_frame, window_marks_private,
};
use super::browsers::InstalledBrowser;

const A11Y_BUS_SERVICE: &str = "org.a11y.Bus";
const A11Y_BUS_PATH: &str = "/org/a11y/bus";
const A11Y_BUS_INTERFACE: &str = "org.a11y.Bus";
const A11Y_STATUS_INTERFACE: &str = "org.a11y.Status";
const REGISTRY_SERVICE: &str = "org.a11y.atspi.Registry";
const REGISTRY_ROOT: &str = "/org/a11y/atspi/accessible/root";
const ACCESSIBLE_INTERFACE: &str = "org.a11y.atspi.Accessible";
const TEXT_INTERFACE: &str = "org.a11y.atspi.Text";
const DBUS_SERVICE: &str = "org.freedesktop.DBus";
const DBUS_PATH: &str = "/org/freedesktop/DBus";
const DBUS_INTERFACE: &str = "org.freedesktop.DBus";

/// Per-call D-Bus timeout for tree/flag calls, matching the 150 ms read budget.
const TREE_TIMEOUT: Duration = Duration::from_millis(150);
/// Flag calls are shorter so restoring two properties stays under ~200 ms.
const FLAG_TIMEOUT: Duration = Duration::from_millis(100);
/// Most cached window address paths kept at once.
const ADDRESS_CACHE_CAP: usize = 32;

fn connect_bus(address: Option<&str>, timeout: Duration) -> Option<Connection> {
    let builder = match address {
        Some(address) => zbus::blocking::connection::Builder::address(address).ok()?,
        None => zbus::blocking::connection::Builder::session().ok()?,
    };
    builder.method_timeout(timeout).build().ok()
}

/// `org.a11y.Status` on the session bus. Only the two runtime properties are
/// read or written; gsettings is never touched.
struct ZbusStatusBus {
    conn: Connection,
}

impl A11yStatusBus for ZbusStatusBus {
    fn read_status(&mut self) -> Option<A11yStatus> {
        let proxy = Proxy::new(&self.conn, A11Y_BUS_SERVICE, A11Y_BUS_PATH, A11Y_STATUS_INTERFACE).ok()?;
        let is_enabled = proxy.get_property::<bool>("IsEnabled").ok()?;
        let screen_reader_enabled = proxy.get_property::<bool>("ScreenReaderEnabled").ok()?;
        Some(A11yStatus { is_enabled, screen_reader_enabled })
    }

    fn set_is_enabled(&mut self, value: bool) -> bool {
        let Ok(proxy) = Proxy::new(&self.conn, A11Y_BUS_SERVICE, A11Y_BUS_PATH, A11Y_STATUS_INTERFACE) else {
            return false;
        };
        proxy.set_property("IsEnabled", value).is_ok()
    }

    fn set_screen_reader_enabled(&mut self, value: bool) -> bool {
        let Ok(proxy) = Proxy::new(&self.conn, A11Y_BUS_SERVICE, A11Y_BUS_PATH, A11Y_STATUS_INTERFACE) else {
            return false;
        };
        proxy.set_property("ScreenReaderEnabled", value).is_ok()
    }
}

/// Connector for the flag worker; opens the session bus lazily on activation.
pub(crate) fn open_status_bus() -> Option<Box<dyn A11yStatusBus + Send>> {
    let conn = connect_bus(None, FLAG_TIMEOUT)?;
    Some(Box::new(ZbusStatusBus { conn }))
}

/// One accessible object on the accessibility bus.
struct LiveNode<'a> {
    client: &'a AtspiClient,
    budget: &'a ScanBudget,
    bus: Arc<str>,
    path: Arc<str>,
}

impl Clone for LiveNode<'_> {
    fn clone(&self) -> Self {
        Self { client: self.client, budget: self.budget, bus: self.bus.clone(), path: self.path.clone() }
    }
}

impl std::fmt::Debug for LiveNode<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LiveNode").field("bus", &self.bus).field("path", &self.path).finish()
    }
}

impl LiveNode<'_> {
    fn check_budget(&self) -> Result<(), AtspiError> {
        if self.budget.expired() { Err(AtspiError) } else { Ok(()) }
    }

    fn accessible(&self) -> Result<Proxy<'_>, AtspiError> {
        Proxy::new(&self.client.conn, self.bus.as_ref(), self.path.as_ref(), ACCESSIBLE_INTERFACE)
            .map_err(|_| AtspiError)
    }
}

impl AtspiNode for LiveNode<'_> {
    fn role(&self) -> Result<AtspiRole, AtspiError> {
        self.check_budget()?;
        let proxy = self.accessible()?;
        let raw: u32 = proxy.call("GetRole", &()).map_err(|_| AtspiError)?;
        self.check_budget()?;
        Ok(AtspiRole::from_numeric(raw))
    }

    fn name(&self) -> Result<String, AtspiError> {
        self.check_budget()?;
        let proxy = self.accessible()?;
        let name: String = proxy.get_property("Name").map_err(|_| AtspiError)?;
        self.check_budget()?;
        Ok(name)
    }

    fn children(&self) -> Result<Vec<Self>, AtspiError> {
        self.check_budget()?;
        let proxy = self.accessible()?;
        let raw: Vec<(String, OwnedObjectPath)> = proxy.call("GetChildren", &()).map_err(|_| AtspiError)?;
        self.check_budget()?;
        let remaining = self.budget.remaining_nodes();
        if raw.len() > remaining.saturating_add(1) {
            self.budget.mark_cut_short();
        }
        let take = raw.len().min(remaining.saturating_add(1));
        Ok(raw
            .into_iter()
            .take(take)
            .map(|(bus, path)| LiveNode {
                client: self.client,
                budget: self.budget,
                bus: Arc::from(bus),
                path: Arc::from(path.as_str()),
            })
            .collect())
    }

    fn states(&self) -> Result<Vec<u32>, AtspiError> {
        self.check_budget()?;
        let proxy = self.accessible()?;
        let states: Vec<u32> = proxy.call("GetState", &()).map_err(|_| AtspiError)?;
        self.check_budget()?;
        Ok(states)
    }

    fn text(&self) -> Result<String, AtspiError> {
        self.check_budget()?;
        let proxy = Proxy::new(&self.client.conn, self.bus.as_ref(), self.path.as_ref(), TEXT_INTERFACE)
            .map_err(|_| AtspiError)?;
        match proxy.call::<_, _, String>("GetText", &(0_i32, -1_i32)) {
            Ok(text) => {
                self.check_budget()?;
                Ok(text)
            }
            Err(_) => {
                self.check_budget()?;
                let count: i32 = proxy.get_property("CharacterCount").map_err(|_| AtspiError)?;
                let text: String = proxy.call("GetText", &(0_i32, count)).map_err(|_| AtspiError)?;
                self.check_budget()?;
                Ok(text)
            }
        }
    }
}

#[derive(Debug, Clone)]
struct AppRef {
    bus: String,
    path: String,
}

/// One connection to the accessibility bus, created lazily per watcher
/// session or temporary restart check.
struct AtspiClient {
    conn: Connection,
}

impl AtspiClient {
    fn connect() -> Option<Self> {
        let session = connect_bus(None, TREE_TIMEOUT)?;
        let proxy = Proxy::new(&session, A11Y_BUS_SERVICE, A11Y_BUS_PATH, A11Y_BUS_INTERFACE).ok()?;
        let address: String = proxy.call("GetAddress", &()).ok()?;
        let conn = connect_bus(Some(address.as_str()), TREE_TIMEOUT)?;
        Some(Self { conn })
    }

    fn live_node<'a>(&'a self, bus: &str, path: &str, budget: &'a ScanBudget) -> LiveNode<'a> {
        LiveNode { client: self, budget, bus: Arc::from(bus), path: Arc::from(path) }
    }

    fn app_name(&self, bus: &str, path: &str) -> Option<String> {
        let proxy = Proxy::new(&self.conn, bus, path, ACCESSIBLE_INTERFACE).ok()?;
        proxy.get_property::<String>("Name").ok()
    }

    fn connection_pid(&self, bus: &str) -> Option<u32> {
        let proxy = Proxy::new(&self.conn, DBUS_SERVICE, DBUS_PATH, DBUS_INTERFACE).ok()?;
        proxy.call::<_, _, u32>("GetConnectionUnixProcessID", &(bus,)).ok()
    }

    fn registry_children(&self) -> Option<Vec<AppRef>> {
        let proxy = Proxy::new(&self.conn, REGISTRY_SERVICE, REGISTRY_ROOT, ACCESSIBLE_INTERFACE).ok()?;
        let raw: Vec<(String, OwnedObjectPath)> = proxy.call("GetChildren", &()).ok()?;
        Some(raw.into_iter().map(|(bus, path)| AppRef { bus, path: path.as_str().to_owned() }).collect())
    }

    /// Accessibility applications matching the browser PID first, then by
    /// normalised app name (covers Flatpak where the host PID differs).
    fn app_candidates(
        &self,
        app_id: &str,
        app_name: &str,
        pid: i32,
        budget: &ScanBudget,
    ) -> Result<Vec<AppRef>, ()> {
        if budget.expired() {
            return Err(());
        }
        let apps = self.registry_children().ok_or(())?;
        let names = app_name_candidates(app_id, app_name);
        let mut pid_matches = Vec::new();
        let mut name_matches = Vec::new();
        for app in apps {
            if budget.expired() || !budget.visit() {
                return Err(());
            }
            let name = self.app_name(&app.bus, &app.path).unwrap_or_default();
            let pid_match = pid > 0 && self.connection_pid(&app.bus).is_some_and(|id| id as i32 == pid);
            if pid_match {
                pid_matches.push(app);
            } else if app_name_matches(&name, &names) {
                name_matches.push(app);
            }
        }
        if budget.cut_short() {
            return Err(());
        }
        pid_matches.extend(name_matches);
        Ok(pid_matches)
    }
}

#[derive(Debug, Clone)]
struct CachedAddress {
    bus: String,
    path: String,
}

/// Bounded per-window cache of the address field's accessible object path.
#[derive(Debug, Default)]
struct AddressCache {
    entries: HashMap<u32, CachedAddress>,
    order: VecDeque<u32>,
}

impl AddressCache {
    fn get(&self, window: u32) -> Option<CachedAddress> {
        self.entries.get(&window).cloned()
    }

    fn insert(&mut self, window: u32, address: CachedAddress) {
        if let Some(existing) = self.entries.get_mut(&window) {
            *existing = address;
            return;
        }
        while self.entries.len() >= ADDRESS_CACHE_CAP {
            let Some(oldest) = self.order.pop_front() else {
                break;
            };
            self.entries.remove(&oldest);
        }
        self.order.push_back(window);
        self.entries.insert(window, address);
    }

    fn remove(&mut self, window: u32) {
        self.entries.remove(&window);
        self.order.retain(|id| *id != window);
    }

    fn clear(&mut self) {
        self.entries.clear();
        self.order.clear();
    }
}

/// Outcome of one AT-SPI read attempt for the active browser window.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub(crate) struct BrowserPageRead {
    pub page: Option<BrowserPage>,
    pub private: bool,
    pub cut_short: bool,
}

/// Watcher-thread reader: lazily connects to the accessibility bus and keeps
/// the per-window address path cache for the recording session.
#[derive(Debug, Default)]
pub(crate) struct BrowserReader {
    client: Option<AtspiClient>,
    cache: AddressCache,
}

impl std::fmt::Debug for AtspiClient {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("AtspiClient")
    }
}

impl BrowserReader {
    pub(crate) fn new() -> Self {
        Self::default()
    }

    pub(crate) fn forget_window(&mut self, window: u32) {
        self.cache.remove(window);
    }

    pub(crate) fn read_page(
        &mut self,
        window: u32,
        app: &AppInfo,
        kind: BrowserKind,
        title: &str,
    ) -> BrowserPageRead {
        if window_marks_private(kind, title) {
            return BrowserPageRead { page: None, private: true, cut_short: false };
        }
        if self.client.is_none() {
            self.client = AtspiClient::connect();
            if self.client.is_none() {
                self.cache.clear();
            }
        }
        let Some(client) = self.client.as_ref() else {
            return BrowserPageRead::default();
        };
        let budget = ScanBudget::new();
        let cache = &mut self.cache;

        if let Some(cached) = cache.get(window) {
            if budget.visit() && !budget.expired() {
                let node = client.live_node(&cached.bus, &cached.path, &budget);
                let role = node.role();
                let text =
                    if role.as_ref().is_ok_and(|role| matches!(role, AtspiRole::Entry | AtspiRole::ComboBox))
                    {
                        node.text()
                    } else {
                        Err(AtspiError)
                    };
                if let (Ok(_), Ok(text)) = (role, text) {
                    let page = browser_page_from_omnibox(&text);
                    return BrowserPageRead { page, private: false, cut_short: false };
                }
            }
            // Any cached read error (vanished object, role change, timeout)
            // invalidates the path before falling through or failing closed.
            cache.remove(window);
            if budget.cut_short() {
                return BrowserPageRead { page: None, private: false, cut_short: true };
            }
        }

        let candidates = match client.app_candidates(&app.app_id, &app.app_name, app.pid, &budget) {
            Ok(candidates) => candidates,
            Err(()) => {
                return BrowserPageRead { page: None, private: false, cut_short: budget.cut_short() };
            }
        };
        for candidate in candidates {
            if budget.cut_short() || budget.expired() {
                break;
            }
            let root = client.live_node(&candidate.bus, &candidate.path, &budget);
            let scan = scan_for_address(kind, title, &root, &budget);
            if scan.private {
                return BrowserPageRead { page: None, private: true, cut_short: false };
            }
            if scan.cut_short {
                return BrowserPageRead { page: None, private: false, cut_short: true };
            }
            if let Some(address) = scan.address
                && let Ok(page) = page_from_address(&address)
            {
                cache.insert(
                    window,
                    CachedAddress { bus: address.node.bus.to_string(), path: address.node.path.to_string() },
                );
                return BrowserPageRead { page, private: false, cut_short: false };
            }
        }
        BrowserPageRead { page: None, private: false, cut_short: budget.cut_short() }
    }
}

/// Installed Chromium and Firefox-family browsers that are already on the
/// accessibility bus but have no readable address field yet (for example a
/// Chromium process started before the setting was turned on, with a tiny
/// tree). Browsers that aren't running on the bus are not judged.
pub(crate) fn browsers_needing_restart(browsers: &[InstalledBrowser]) -> Vec<String> {
    let Some(client) = AtspiClient::connect() else {
        return Vec::new();
    };
    let mut needing = Vec::new();
    for browser in browsers {
        if !matches!(browser.kind, BrowserKind::Chromium | BrowserKind::Firefox) {
            continue;
        }
        let budget = ScanBudget::new();
        let Ok(candidates) = client.app_candidates(&browser.app_id, &browser.name, 0, &budget) else {
            continue;
        };
        if candidates.is_empty() {
            continue;
        }
        let mut found = false;
        let mut private = false;
        let mut cut_short = false;
        for candidate in candidates {
            if budget.cut_short() || budget.expired() {
                cut_short = true;
                break;
            }
            let root = client.live_node(&candidate.bus, &candidate.path, &budget);
            let scan = scan_for_address_any_frame(browser.kind, &root, &budget);
            if scan.private {
                private = true;
                break;
            }
            if scan.address.is_some() {
                found = true;
                break;
            }
            if scan.cut_short {
                cut_short = true;
                break;
            }
        }
        if !found && !private && !cut_short && !budget.cut_short() {
            needing.push(browser.app_id.clone());
        }
    }
    needing
}
