//! Linux AT-SPI D-Bus adapter for Firefox-family address reading and the
//! desktop accessibility switch.
//!
//! Boundaries used and safety facts:
//! - Accessibility bus address: session bus `org.a11y.Bus` at `/org/a11y/bus`,
//!   method `GetAddress` (<https://github.com/GNOME/at-spi2-core/blob/main/bus/README.md>).
//! - Desktop accessibility switch: only `org.a11y.Status` property
//!   `IsEnabled` on the session bus, written through
//!   `org.freedesktop.DBus.Properties`. On at-spi2-core 2.46
//!   `at-spi-bus-launcher` mirrors `IsEnabled` into GSettings
//!   (`org.gnome.desktop.interface toolkit-accessibility`), so this is a
//!   persisted desktop setting, not a runtime-only flag. `ScreenReaderEnabled`
//!   is never read or written: it is mirrored into
//!   `org.gnome.desktop.a11y.applications screen-reader-enabled` and
//!   `orca-autostart.desktop` uses that as its `AutostartCondition`, so writing
//!   it can start Orca. That is why Chromium stays titles-only on Linux.
//! - Registry and app trees: on the accessibility bus, destination
//!   `org.a11y.atspi.Registry`, object `/org/a11y/atspi/accessible/root`,
//!   interface `org.a11y.atspi.Accessible`; `GetChildren` returns `a(so)` app
//!   references. Child roles come from `GetRole`, state from `GetState`,
//!   names from the `Name` property, and address text from
//!   `org.a11y.atspi.Text` (`CharacterCount`, `GetText`). See `atspi_tree.rs`.
//! - App PID matching asks the a11y bus daemon
//!   `org.freedesktop.DBus.GetConnectionUnixProcessID`, with an exact
//!   normalised app-name fallback for Flatpak (host and sandbox PIDs differ).
//! - All calls run on the watcher's background thread (or a spawned blocking
//!   worker for Settings restart detection) with the shared node/time budget
//!   and a short zbus method timeout. Connection time counts in the read
//!   budget and every failed call marks the read cut short (fail closed).
//!   Connections are dropped with the reader or after flag restoration.

use std::sync::Arc;
use std::time::Duration;

use zbus::blocking::{Connection, Proxy};
use zbus::zvariant::OwnedObjectPath;

use super::a11y_flags::{A11yStatusBus, FlagError};
use super::activity::{AppInfo, BrowserKind, browser_page_from_omnibox};
use super::atspi_tree::{
    AtspiError, AtspiNode, AtspiRole, ScanBudget, app_name_candidates, app_name_matches,
    cached_reading_is_private, page_from_address, scan_for_address, scan_for_address_any_frame,
};
use super::browser_read::{AddressCache, AddressKey, BrowserPageRead, BrowserPageSource, CachedAddress};
use super::browsers::InstalledBrowser;

/// Builds a proxy with property caching off. zbus caches properties by
/// default: the first property read then issues `GetAll` and adds a
/// `PropertiesChanged` match rule for that object, several round trips per
/// tree node, which blew the read budget on a real Firefox (every read failed
/// closed) and made Qt apps log "does not implement GetAll". Without caching a
/// property read is a single `Get`.
fn uncached_proxy<'a, D, P, I>(
    conn: &Connection,
    destination: D,
    path: P,
    interface: I,
) -> zbus::Result<Proxy<'a>>
where
    D: TryInto<zbus::names::BusName<'a>>,
    P: TryInto<zbus::zvariant::ObjectPath<'a>>,
    I: TryInto<zbus::names::InterfaceName<'a>>,
    D::Error: Into<zbus::Error>,
    P::Error: Into<zbus::Error>,
    I::Error: Into<zbus::Error>,
{
    zbus::blocking::proxy::Builder::<Proxy<'a>>::new(conn)
        .destination(destination)?
        .path(path)?
        .interface(interface)?
        .cache_properties(zbus::proxy::CacheProperties::No)
        .build()
}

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

/// Per-call D-Bus timeout for tree calls, matching the 150 ms read budget.
const TREE_TIMEOUT: Duration = Duration::from_millis(150);
/// Flag calls are shorter so restoring the single property stays quick.
const FLAG_TIMEOUT: Duration = Duration::from_millis(100);
/// One overall deadline for restart-hint detection across all browsers.
const DETECTION_TIME_BUDGET: Duration = Duration::from_millis(300);
/// Node visits allowed for the whole restart-hint detection pass.
const DETECTION_NODE_LIMIT: usize = 2000;

fn connect_bus(address: Option<&str>, timeout: Duration) -> Option<Connection> {
    let builder = match address {
        Some(address) => zbus::blocking::connection::Builder::address(address).ok()?,
        None => zbus::blocking::connection::Builder::session().ok()?,
    };
    builder.method_timeout(timeout).build().ok()
}

/// Only `IsEnabled` (desktop `toolkit-accessibility`) is read or written.
/// `ScreenReaderEnabled` is deliberately ignored and never touched.
struct ZbusStatusBus {
    conn: Connection,
}

impl A11yStatusBus for ZbusStatusBus {
    fn read_is_enabled(&mut self) -> Result<bool, FlagError> {
        let proxy = uncached_proxy(&self.conn, A11Y_BUS_SERVICE, A11Y_BUS_PATH, A11Y_STATUS_INTERFACE)
            .map_err(|_| FlagError::Failed)?;
        match proxy.get_property::<bool>("IsEnabled") {
            Ok(value) => Ok(value),
            Err(zbus::Error::MethodError(name, _, _))
                if matches!(
                    name.as_str(),
                    "org.freedesktop.DBus.Error.UnknownProperty"
                        | "org.freedesktop.DBus.Error.UnknownInterface"
                        | "org.freedesktop.DBus.Error.InvalidArgs"
                ) =>
            {
                Err(FlagError::Unsupported)
            }
            Err(_) => Err(FlagError::Failed),
        }
    }

    fn set_is_enabled(&mut self, enabled: bool) -> Result<(), FlagError> {
        let proxy = uncached_proxy(&self.conn, A11Y_BUS_SERVICE, A11Y_BUS_PATH, A11Y_STATUS_INTERFACE)
            .map_err(|_| FlagError::Failed)?;
        proxy.set_property("IsEnabled", enabled).map_err(|_| FlagError::Failed)
    }
}

/// Connector for the flag worker; opens the session bus lazily on activation.
pub(crate) fn open_status_bus() -> Option<Box<dyn A11yStatusBus + Send>> {
    let conn = connect_bus(None, FLAG_TIMEOUT)?;
    Some(Box::new(ZbusStatusBus { conn }))
}

fn fail(budget: &ScanBudget) -> AtspiError {
    budget.mark_cut_short();
    AtspiError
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

    fn fail(&self) -> AtspiError {
        self.budget.mark_cut_short();
        AtspiError
    }

    fn accessible(&self) -> Result<Proxy<'_>, AtspiError> {
        uncached_proxy(&self.client.conn, self.bus.as_ref(), self.path.as_ref(), ACCESSIBLE_INTERFACE)
            .map_err(|_| self.fail())
    }
}

impl AtspiNode for LiveNode<'_> {
    fn role(&self) -> Result<AtspiRole, AtspiError> {
        self.check_budget()?;
        let proxy = self.accessible()?;
        let raw: u32 = proxy.call("GetRole", &()).map_err(|_| self.fail())?;
        self.check_budget()?;
        Ok(AtspiRole::from_numeric(raw))
    }

    fn name(&self) -> Result<String, AtspiError> {
        self.check_budget()?;
        let proxy = self.accessible()?;
        let name: String = proxy.get_property("Name").map_err(|_| self.fail())?;
        self.check_budget()?;
        Ok(name)
    }

    fn children(&self) -> Result<Vec<Self>, AtspiError> {
        self.check_budget()?;
        let proxy = self.accessible()?;
        let raw: Vec<(String, OwnedObjectPath)> = proxy.call("GetChildren", &()).map_err(|_| self.fail())?;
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
        let states: Vec<u32> = proxy.call("GetState", &()).map_err(|_| self.fail())?;
        self.check_budget()?;
        Ok(states)
    }

    fn text(&self) -> Result<String, AtspiError> {
        self.check_budget()?;
        let proxy = uncached_proxy(&self.client.conn, self.bus.as_ref(), self.path.as_ref(), TEXT_INTERFACE)
            .map_err(|_| self.fail())?;
        let count: i32 = proxy.get_property("CharacterCount").map_err(|_| self.fail())?;
        self.check_budget()?;
        let text: String = proxy.call("GetText", &(0_i32, count.max(0))).map_err(|_| self.fail())?;
        self.check_budget()?;
        Ok(text)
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

impl std::fmt::Debug for AtspiClient {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("AtspiClient")
    }
}

impl AtspiClient {
    /// Connects while counting connection setup inside the shared budget and
    /// checking the deadline before every step. Any failure is a failed read.
    fn connect_bounded(budget: &ScanBudget) -> Result<Self, AtspiError> {
        if budget.expired() {
            return Err(AtspiError);
        }
        let session = connect_bus(None, TREE_TIMEOUT).ok_or_else(|| fail(budget))?;
        if budget.expired() {
            return Err(AtspiError);
        }
        let proxy = uncached_proxy(&session, A11Y_BUS_SERVICE, A11Y_BUS_PATH, A11Y_BUS_INTERFACE)
            .map_err(|_| fail(budget))?;
        if budget.expired() {
            return Err(AtspiError);
        }
        let address: String = proxy.call("GetAddress", &()).map_err(|_| fail(budget))?;
        if budget.expired() {
            return Err(AtspiError);
        }
        let conn = connect_bus(Some(address.as_str()), TREE_TIMEOUT).ok_or_else(|| fail(budget))?;
        if budget.expired() {
            return Err(AtspiError);
        }
        Ok(Self { conn })
    }

    fn live_node<'a>(&'a self, bus: &str, path: &str, budget: &'a ScanBudget) -> LiveNode<'a> {
        LiveNode { client: self, budget, bus: Arc::from(bus), path: Arc::from(path) }
    }

    fn app_name(&self, bus: &str, path: &str, budget: &ScanBudget) -> Result<String, AtspiError> {
        if budget.expired() {
            return Err(AtspiError);
        }
        let proxy = uncached_proxy(&self.conn, bus, path, ACCESSIBLE_INTERFACE).map_err(|_| fail(budget))?;
        let name = proxy.get_property::<String>("Name").map_err(|_| fail(budget))?;
        if budget.expired() {
            return Err(AtspiError);
        }
        Ok(name)
    }

    fn connection_pid(&self, bus: &str, budget: &ScanBudget) -> Result<u32, AtspiError> {
        if budget.expired() {
            return Err(AtspiError);
        }
        let proxy =
            uncached_proxy(&self.conn, DBUS_SERVICE, DBUS_PATH, DBUS_INTERFACE).map_err(|_| fail(budget))?;
        let pid = proxy.call::<_, _, u32>("GetConnectionUnixProcessID", &(bus,)).map_err(|_| fail(budget))?;
        if budget.expired() {
            return Err(AtspiError);
        }
        Ok(pid)
    }

    fn registry_children(&self, budget: &ScanBudget) -> Result<Vec<AppRef>, AtspiError> {
        if budget.expired() {
            return Err(AtspiError);
        }
        let proxy = uncached_proxy(&self.conn, REGISTRY_SERVICE, REGISTRY_ROOT, ACCESSIBLE_INTERFACE)
            .map_err(|_| fail(budget))?;
        let raw: Vec<(String, OwnedObjectPath)> = proxy.call("GetChildren", &()).map_err(|_| fail(budget))?;
        if budget.expired() {
            return Err(AtspiError);
        }
        Ok(raw.into_iter().map(|(bus, path)| AppRef { bus, path: path.as_str().to_owned() }).collect())
    }

    /// Accessibility applications matching the browser PID first, then by
    /// exact normalised app name (covers Flatpak where the host PID differs).
    fn app_candidates(
        &self,
        app_id: &str,
        app_name: &str,
        pid: i32,
        budget: &ScanBudget,
    ) -> Result<Vec<AppRef>, AtspiError> {
        if budget.expired() {
            return Err(AtspiError);
        }
        let apps = self.registry_children(budget)?;
        let names = app_name_candidates(app_id, app_name);
        let mut pid_matches = Vec::new();
        let mut name_matches = Vec::new();
        for app in apps {
            if budget.expired() {
                return Err(AtspiError);
            }
            if !budget.visit() {
                return Err(AtspiError);
            }
            let name = self.app_name(&app.bus, &app.path, budget)?;
            let pid_match =
                if pid > 0 { self.connection_pid(&app.bus, budget)? == pid as u32 } else { false };
            if pid_match {
                pid_matches.push(app);
            } else if app_name_matches(&name, &names) {
                name_matches.push(app);
            }
        }
        if budget.cut_short() {
            return Err(AtspiError);
        }
        pid_matches.extend(name_matches);
        Ok(pid_matches)
    }
}

/// Watcher-thread reader: lazily connects to the accessibility bus and keeps
/// the per-(window, pid, app id) address path cache for the recording session.
#[derive(Debug, Default)]
pub(crate) struct BrowserReader {
    client: Option<AtspiClient>,
    cache: AddressCache,
}

impl BrowserReader {
    pub(crate) fn new() -> Self {
        Self::default()
    }

    pub(crate) fn forget_window(&mut self, window: u32) {
        self.cache.forget_window(window);
    }

    fn ensure_client(&mut self, budget: &ScanBudget) -> Result<(), AtspiError> {
        if self.client.is_none() {
            match AtspiClient::connect_bounded(budget) {
                Ok(client) => self.client = Some(client),
                Err(error) => {
                    self.cache.clear();
                    budget.mark_cut_short();
                    return Err(error);
                }
            }
        }
        if budget.expired() {
            return Err(AtspiError);
        }
        Ok(())
    }

    /// Cheap cached-path read used on repeated polls. `None` means no cached
    /// path exists (skip poll); `Some` is a completed read or a fail-closed
    /// private/cut-short result.
    fn read_cached_inner(
        &mut self,
        window: u32,
        app: &AppInfo,
        kind: BrowserKind,
        title: &str,
    ) -> Option<BrowserPageRead> {
        let key = AddressKey::new(window, app);
        let cached = self.cache.get(&key)?;
        let budget = ScanBudget::new();
        if cached_reading_is_private(kind, title, "") {
            self.cache.remove(&key);
            return Some(BrowserPageRead { page: None, private: true, cut_short: false });
        }
        if self.ensure_client(&budget).is_err() {
            self.cache.remove(&key);
            return Some(BrowserPageRead { page: None, private: false, cut_short: true });
        }
        let Some(client) = self.client.as_ref() else {
            self.cache.remove(&key);
            return Some(BrowserPageRead { page: None, private: false, cut_short: true });
        };
        if budget.expired() || !budget.visit() {
            self.cache.remove(&key);
            return Some(BrowserPageRead { page: None, private: false, cut_short: true });
        }
        // Re-check private signals on the cached frame before trusting text.
        let frame = client.live_node(&cached.frame_bus, &cached.frame_path, &budget);
        let frame_name = match frame.name() {
            Ok(name) => name,
            Err(_) => {
                self.cache.remove(&key);
                budget.mark_cut_short();
                return Some(BrowserPageRead { page: None, private: false, cut_short: true });
            }
        };
        if cached_reading_is_private(kind, "", &frame_name) {
            self.cache.remove(&key);
            return Some(BrowserPageRead { page: None, private: true, cut_short: false });
        }
        let node = client.live_node(&cached.address_bus, &cached.address_path, &budget);
        let role = match node.role() {
            Ok(role) => role,
            Err(_) => {
                self.cache.remove(&key);
                budget.mark_cut_short();
                return Some(BrowserPageRead { page: None, private: false, cut_short: true });
            }
        };
        if !matches!(role, AtspiRole::Entry | AtspiRole::ComboBox) {
            self.cache.remove(&key);
            budget.mark_cut_short();
            return Some(BrowserPageRead { page: None, private: false, cut_short: true });
        }
        let text = match node.text() {
            Ok(text) => text,
            Err(_) => {
                self.cache.remove(&key);
                budget.mark_cut_short();
                return Some(BrowserPageRead { page: None, private: false, cut_short: true });
            }
        };
        if budget.expired() || budget.cut_short() {
            self.cache.remove(&key);
            return Some(BrowserPageRead { page: None, private: false, cut_short: true });
        }
        let page = browser_page_from_omnibox(&text);
        Some(BrowserPageRead { page, private: false, cut_short: false })
    }

    fn read_page_inner(
        &mut self,
        window: u32,
        app: &AppInfo,
        kind: BrowserKind,
        title: &str,
    ) -> BrowserPageRead {
        if cached_reading_is_private(kind, title, "") {
            return BrowserPageRead { page: None, private: true, cut_short: false };
        }
        let budget = ScanBudget::new();
        if self.ensure_client(&budget).is_err() {
            return BrowserPageRead { page: None, private: false, cut_short: true };
        }
        if budget.expired() {
            return BrowserPageRead { page: None, private: false, cut_short: true };
        }
        let Some(client) = self.client.as_ref() else {
            return BrowserPageRead { page: None, private: false, cut_short: true };
        };
        let candidates = match client.app_candidates(&app.app_id, &app.app_name, app.pid, &budget) {
            Ok(candidates) => candidates,
            Err(_) => return BrowserPageRead { page: None, private: false, cut_short: true },
        };
        let key = AddressKey::new(window, app);
        for candidate in candidates {
            if budget.cut_short() || budget.expired() {
                return BrowserPageRead { page: None, private: false, cut_short: true };
            }
            let root = client.live_node(&candidate.bus, &candidate.path, &budget);
            let scan = scan_for_address(kind, title, &root, &budget);
            if scan.private {
                return BrowserPageRead { page: None, private: true, cut_short: false };
            }
            if scan.cut_short || scan.timed_out || budget.cut_short() || budget.expired() {
                return BrowserPageRead { page: None, private: false, cut_short: true };
            }
            if let Some(address) = scan.address {
                let Some(frame) = address.frame.as_ref() else {
                    budget.mark_cut_short();
                    return BrowserPageRead { page: None, private: false, cut_short: true };
                };
                match page_from_address(&address, &budget) {
                    Ok(page) => {
                        if budget.cut_short() || budget.expired() {
                            return BrowserPageRead { page: None, private: false, cut_short: true };
                        }
                        // Cache only after the completed read.
                        self.cache.insert(
                            key,
                            CachedAddress {
                                frame_bus: frame.bus.to_string(),
                                frame_path: frame.path.to_string(),
                                address_bus: address.node.bus.to_string(),
                                address_path: address.node.path.to_string(),
                            },
                        );
                        return BrowserPageRead { page, private: false, cut_short: false };
                    }
                    Err(_) => return BrowserPageRead { page: None, private: false, cut_short: true },
                }
            }
        }
        if budget.cut_short() || budget.expired() {
            return BrowserPageRead { page: None, private: false, cut_short: true };
        }
        BrowserPageRead { page: None, private: false, cut_short: false }
    }
}

impl BrowserPageSource for BrowserReader {
    fn read_cached(
        &mut self,
        window: u32,
        app: &AppInfo,
        kind: BrowserKind,
        title: &str,
    ) -> Option<BrowserPageRead> {
        self.read_cached_inner(window, app, kind, title)
    }

    fn read_page(&mut self, window: u32, app: &AppInfo, kind: BrowserKind, title: &str) -> BrowserPageRead {
        self.read_page_inner(window, app, kind, title)
    }
}

/// Firefox-family browsers that are already on the accessibility bus but have
/// no readable address field yet (for example a Firefox opened before the
/// setting was turned on). One overall 300 ms deadline and a reused
/// connection bound the pass; Chromium-family browsers are not probed because
/// they stay titles-only. Browsers that aren't on the bus are not judged.
pub(crate) fn browsers_needing_restart(browsers: &[InstalledBrowser]) -> Vec<String> {
    let budget = ScanBudget::with_limits(DETECTION_NODE_LIMIT, DETECTION_TIME_BUDGET);
    let Ok(client) = AtspiClient::connect_bounded(&budget) else {
        return Vec::new();
    };
    let mut needing = Vec::new();
    for browser in browsers {
        if browser.kind != BrowserKind::Firefox {
            continue;
        }
        if budget.cut_short() || budget.expired() {
            break;
        }
        let Ok(candidates) = client.app_candidates(&browser.app_id, &browser.name, 0, &budget) else {
            break;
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
            let scan = scan_for_address_any_frame(BrowserKind::Firefox, &root, &budget);
            if scan.private {
                private = true;
                break;
            }
            if scan.address.is_some() {
                found = true;
                break;
            }
            if scan.cut_short || scan.timed_out || budget.cut_short() {
                cut_short = true;
                break;
            }
        }
        if !found && !private && !cut_short && !budget.cut_short() && !budget.expired() {
            needing.push(browser.app_id.clone());
        }
        if budget.cut_short() || budget.expired() {
            break;
        }
    }
    needing
}
