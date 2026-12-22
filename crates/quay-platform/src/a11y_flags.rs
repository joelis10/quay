//! Desktop accessibility flag bookkeeping for Linux Firefox address reading.
//!
//! Quay writes only one property: `IsEnabled` on `org.a11y.Status`
//! (`org.a11y.Bus`, object `/org/a11y/bus`). It never reads or writes
//! `ScreenReaderEnabled`: on at-spi2-core 2.46 (`at-spi-bus-launcher`), both
//! properties are mirrored into GSettings (`org.gnome.desktop.interface
//! toolkit-accessibility` for `IsEnabled`, and
//! `org.gnome.desktop.a11y.applications screen-reader-enabled` for
//! `ScreenReaderEnabled`), and `orca-autostart.desktop` has
//! `AutostartCondition=GSettings org.gnome.desktop.a11y.applications
//! screen-reader-enabled`, so writing `ScreenReaderEnabled` can start Orca.
//! `IsEnabled` is therefore a persisted desktop setting rather than a
//! runtime-only flag; it is enabled only while Quay is recording with the
//! opt-in setting on, and restored safely afterwards. This is why Linux
//! Firefox/Zen only read sites and Chromium stays titles-only.
//!
//! Safety rules:
//! - Only change `IsEnabled` from false to true; never touch a value already
//!   true (for example a real screen reader user).
//! - Re-read `IsEnabled` immediately before restoring. Only set it back to
//!   false when Quay owns it and it is still true; if anyone else changed it
//!   to false, drop ownership and never touch it again in that activation.
//! - Persist an ownership marker through the listener before writing true and
//!   clear it after restoring. On the next start a stale marker is repaired
//!   (restored when not recording, or adopted when recording starts).
//! - The worker thread connects lazily with short D-Bus timeouts; quit waits
//!   up to [`QUIT_RESTORE_WAIT`] (about 1 s) inside the app's shutdown grace.
//!
//! Remaining crash window: if Quay is killed after `IsEnabled` is set true
//! and before the next start repairs it, the desktop accessibility setting
//! stays enabled until the next launch (the ownership marker makes that
//! repair safe and automatic). A hard kill between the property write and
//! the marker update is closed because the marker is written first; a kill
//! between restoring false and clearing the marker is harmless (next start
//! sees false and clears the marker without writing).

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, PoisonError};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

/// Longest quit waits for flag restoration (inside the supervisor grace).
pub(crate) const QUIT_RESTORE_WAIT: Duration = Duration::from_secs(1);

/// Why reading or writing `IsEnabled` failed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum FlagError {
    /// `IsEnabled` is absent from `org.a11y.Status`.
    Unsupported,
    /// A D-Bus error or timeout.
    Failed,
}

/// Minimal D-Bus boundary for the single `IsEnabled` property.
pub(crate) trait A11yStatusBus {
    fn read_is_enabled(&mut self) -> Result<bool, FlagError>;
    fn set_is_enabled(&mut self, enabled: bool) -> Result<(), FlagError>;
}

/// Listener that persists/clears the ownership marker. Returns false if the
/// store write failed, in which case Quay will not take ownership.
pub(crate) type OwnershipListener = Arc<dyn Fn(bool) -> bool + Send + Sync>;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
enum Ownership {
    #[default]
    NotActive,
    /// `IsEnabled` was already true; Quay does not own it and never writes it.
    NotOwned,
    /// Quay changed `IsEnabled` from false to true.
    Owned,
    /// `org.a11y.Status.IsEnabled` is absent.
    Unsupported,
}

/// Pure set/restore state for one activation.
#[derive(Debug, Default)]
pub(crate) struct A11yFlagState {
    ownership: Ownership,
}

impl A11yFlagState {
    /// Reads `IsEnabled` and sets it true only when found false. Returns
    /// whether a pending stale ownership marker was handled (false when the
    /// read/write failed and the marker should be kept for a later repair).
    pub(crate) fn activate<B: A11yStatusBus + ?Sized>(
        &mut self,
        bus: &mut B,
        owned: &mut dyn FnMut(bool) -> bool,
        stale_owned: bool,
    ) -> bool {
        if self.ownership != Ownership::NotActive {
            return true;
        }
        match bus.read_is_enabled() {
            Ok(true) => {
                self.ownership = if stale_owned { Ownership::Owned } else { Ownership::NotOwned };
                true
            }
            Ok(false) => {
                if stale_owned {
                    let _ = owned(false);
                }
                // Persist the ownership marker before changing the desktop
                // setting; if that fails leave IsEnabled alone.
                if !owned(true) {
                    self.ownership = Ownership::NotActive;
                    return true;
                }
                match bus.set_is_enabled(true) {
                    Ok(()) => {
                        self.ownership = Ownership::Owned;
                        true
                    }
                    Err(_) => {
                        let _ = owned(false);
                        self.ownership = Ownership::NotActive;
                        true
                    }
                }
            }
            Err(FlagError::Unsupported) => {
                if stale_owned {
                    let _ = owned(false);
                }
                self.ownership = Ownership::Unsupported;
                true
            }
            Err(FlagError::Failed) => {
                self.ownership = Ownership::NotActive;
                !stale_owned
            }
        }
    }

    /// Restores `IsEnabled` to false only if Quay owns it and a fresh read
    /// still shows true. Any external change drops ownership without writing
    /// and this activation never touches the property again.
    pub(crate) fn restore<B: A11yStatusBus + ?Sized>(
        &mut self,
        bus: &mut B,
        owned: &mut dyn FnMut(bool) -> bool,
    ) {
        if self.ownership != Ownership::Owned {
            self.ownership = Ownership::NotActive;
            return;
        }
        match bus.read_is_enabled() {
            Ok(true) => {
                if bus.set_is_enabled(false).is_ok() {
                    let _ = owned(false);
                }
                // If the write failed, keep the marker so the next start can
                // retry; either way this activation drops ownership now.
            }
            Ok(false) => {
                let _ = owned(false);
            }
            Err(_) => {
                // Cannot confirm it is still Quay's change: never write, drop
                // ownership and clear the marker.
                let _ = owned(false);
            }
        }
        self.ownership = Ownership::NotActive;
    }

    /// Startup repair for a stale ownership marker: only sets false if a
    /// fresh read shows true, and clears the marker. Returns whether the
    /// marker was handled (false on a failed D-Bus read/write so it remains
    /// for a later start).
    pub(crate) fn recover_stale<B: A11yStatusBus + ?Sized>(
        &mut self,
        bus: &mut B,
        owned: &mut dyn FnMut(bool) -> bool,
    ) -> bool {
        match bus.read_is_enabled() {
            Ok(true) => match bus.set_is_enabled(false) {
                Ok(()) => owned(false),
                Err(_) => false,
            },
            Ok(false) => owned(false),
            Err(FlagError::Unsupported) => owned(false),
            Err(FlagError::Failed) => false,
        }
    }

    #[must_use]
    pub(crate) fn is_owned(&self) -> bool {
        self.ownership == Ownership::Owned
    }

    #[must_use]
    #[cfg(test)]
    pub(crate) fn is_unsupported(&self) -> bool {
        self.ownership == Ownership::Unsupported
    }
}

type BusConnect = Box<dyn FnMut() -> Option<Box<dyn A11yStatusBus + Send>> + Send>;

#[derive(Debug, Default)]
struct ControlState {
    desired: bool,
    stale_owned: bool,
    recover_stale: bool,
    recovering: bool,
    applied: bool,
    shutdown: bool,
    finished: bool,
}

struct WaitState {
    control: Mutex<ControlState>,
    wake: Condvar,
    listener: Mutex<Option<OwnershipListener>>,
}

struct ControllerInner {
    worker: Arc<WaitState>,
    connect: Mutex<Option<BusConnect>>,
    handle: Mutex<Option<JoinHandle<()>>>,
    started: AtomicBool,
}

impl std::fmt::Debug for ControllerInner {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ControllerInner").field("started", &self.started.load(Ordering::Relaxed)).finish()
    }
}

/// Non-blocking handle to the flag worker. The worker thread is spawned on
/// the first activation or recovery, so leaving the setting off touches no
/// D-Bus connection and starts no thread.
#[derive(Clone)]
pub(crate) struct A11yFlagController {
    inner: Arc<ControllerInner>,
}

impl std::fmt::Debug for A11yFlagController {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("A11yFlagController").field("inner", &self.inner).finish()
    }
}

impl A11yFlagController {
    pub(crate) fn new(connect: BusConnect) -> Self {
        Self {
            inner: Arc::new(ControllerInner {
                worker: Arc::new(WaitState {
                    control: Mutex::new(ControlState::default()),
                    wake: Condvar::new(),
                    listener: Mutex::new(None),
                }),
                connect: Mutex::new(Some(connect)),
                handle: Mutex::new(None),
                started: AtomicBool::new(false),
            }),
        }
    }

    pub(crate) fn set_ownership_listener(&self, listener: OwnershipListener) {
        *self.inner.worker.listener.lock().unwrap_or_else(PoisonError::into_inner) = Some(listener);
    }

    /// Records a stale ownership marker from a previous run. With
    /// `restore_now`, the worker immediately repairs it; otherwise the first
    /// activation adopts it if the setting is still true.
    pub(crate) fn set_stale_owned(&self, restore_now: bool) {
        {
            let mut guard = self.inner.worker.control.lock().unwrap_or_else(PoisonError::into_inner);
            if guard.shutdown {
                return;
            }
            guard.stale_owned = true;
            if restore_now {
                guard.recover_stale = true;
                guard.recovering = true;
            }
        }
        if restore_now {
            self.ensure_worker();
        }
        self.inner.worker.wake.notify_all();
    }

    fn ensure_worker(&self) {
        if self.inner.started.swap(true, Ordering::SeqCst) {
            return;
        }
        let connect = self.inner.connect.lock().unwrap_or_else(PoisonError::into_inner).take();
        let Some(connect) = connect else {
            self.inner.started.store(false, Ordering::SeqCst);
            return;
        };
        let worker = self.inner.worker.clone();
        let spawned = thread::Builder::new().name("quay-a11y-flags".into()).spawn(move || {
            worker_main(worker, connect);
        });
        match spawned {
            Ok(handle) => {
                *self.inner.handle.lock().unwrap_or_else(PoisonError::into_inner) = Some(handle);
            }
            Err(_) => {
                self.inner.started.store(false, Ordering::SeqCst);
            }
        }
    }

    /// Requests activation or restoration. Never blocks.
    pub(crate) fn set_active(&self, active: bool) {
        if active {
            self.ensure_worker();
        }
        let mut guard = self.inner.worker.control.lock().unwrap_or_else(PoisonError::into_inner);
        if guard.shutdown {
            return;
        }
        guard.desired = active;
        self.inner.worker.wake.notify_all();
    }

    /// Signals stop, restores any owned flag, and waits at most `wait` for
    /// the worker before detaching it.
    pub(crate) fn shutdown(&self, wait: Duration) {
        self.inner.shutdown(wait);
    }

    #[cfg(test)]
    fn wait_applied(&self, wait: Duration) {
        let deadline = Instant::now() + wait;
        let mut guard = self.inner.worker.control.lock().unwrap_or_else(PoisonError::into_inner);
        while (guard.applied != guard.desired || guard.recover_stale || guard.recovering) && !guard.finished {
            let now = Instant::now();
            if now >= deadline {
                break;
            }
            let (next, _) = self
                .inner
                .worker
                .wake
                .wait_timeout(guard, deadline - now)
                .unwrap_or_else(PoisonError::into_inner);
            guard = next;
        }
    }
}

impl ControllerInner {
    fn shutdown(&self, wait: Duration) {
        if !self.started.load(Ordering::SeqCst) {
            return;
        }
        let deadline = Instant::now() + wait;
        {
            let mut guard = self.worker.control.lock().unwrap_or_else(PoisonError::into_inner);
            if guard.shutdown {
                // Already signalled once (for example by the watcher drop
                // before the last controller clone dropped); do not wait a
                // second time.
                return;
            }
            guard.shutdown = true;
            guard.desired = false;
            self.worker.wake.notify_all();
            while !guard.finished {
                let now = Instant::now();
                if now >= deadline {
                    break;
                }
                let (next, _) = self
                    .worker
                    .wake
                    .wait_timeout(guard, deadline - now)
                    .unwrap_or_else(PoisonError::into_inner);
                guard = next;
            }
        }
        let handle = self.handle.lock().unwrap_or_else(PoisonError::into_inner).take();
        if let Some(handle) = handle
            && handle.is_finished()
        {
            let _ = handle.join();
        }
    }
}

impl Drop for ControllerInner {
    fn drop(&mut self) {
        self.shutdown(QUIT_RESTORE_WAIT);
    }
}

fn notify_owned(worker: &WaitState, owned: bool) -> bool {
    let listener = worker.listener.lock().unwrap_or_else(PoisonError::into_inner).clone();
    match listener {
        Some(listener) => listener(owned),
        None => true,
    }
}

fn worker_main(worker: Arc<WaitState>, mut connect: BusConnect) {
    let mut state = A11yFlagState::default();
    let mut bus: Option<Box<dyn A11yStatusBus + Send>> = None;
    let mut applied = false;
    loop {
        let (desired, shutdown, recover) = {
            let mut guard = worker.control.lock().unwrap_or_else(PoisonError::into_inner);
            while !guard.shutdown && guard.desired == applied && !guard.recover_stale {
                guard = worker.wake.wait(guard).unwrap_or_else(PoisonError::into_inner);
            }
            let recover = guard.recover_stale;
            if recover {
                guard.recover_stale = false;
            }
            (guard.desired, guard.shutdown, recover)
        };
        if shutdown {
            if state.is_owned() {
                if bus.is_none() {
                    bus = connect();
                }
                if let Some(bus) = bus.as_mut() {
                    state.restore(bus.as_mut(), &mut |owned| notify_owned(&worker, owned));
                }
            }
            drop(bus);
            let mut guard = worker.control.lock().unwrap_or_else(PoisonError::into_inner);
            guard.applied = false;
            guard.finished = true;
            worker.wake.notify_all();
            return;
        }
        if recover {
            if bus.is_none() {
                bus = connect();
            }
            let cleared = match bus.as_mut() {
                Some(bus) => state.recover_stale(bus.as_mut(), &mut |owned| notify_owned(&worker, owned)),
                None => false,
            };
            let mut guard = worker.control.lock().unwrap_or_else(PoisonError::into_inner);
            if cleared {
                guard.stale_owned = false;
            }
            guard.recovering = false;
            worker.wake.notify_all();
            continue;
        }
        if desired != applied {
            if desired {
                if bus.is_none() {
                    bus = connect();
                }
                if let Some(bus) = bus.as_mut() {
                    let stale = {
                        let guard = worker.control.lock().unwrap_or_else(PoisonError::into_inner);
                        guard.stale_owned
                    };
                    let handled =
                        state.activate(bus.as_mut(), &mut |owned| notify_owned(&worker, owned), stale);
                    if stale && handled {
                        let mut guard = worker.control.lock().unwrap_or_else(PoisonError::into_inner);
                        guard.stale_owned = false;
                    }
                }
                // One attempt per desired change; a failed connect or read is
                // retried only after the setting/recording toggles again.
                applied = true;
            } else {
                if state.is_owned()
                    && let Some(bus) = bus.as_mut()
                {
                    state.restore(bus.as_mut(), &mut |owned| notify_owned(&worker, owned));
                }
                bus = None;
                applied = false;
            }
            let mut guard = worker.control.lock().unwrap_or_else(PoisonError::into_inner);
            guard.applied = applied;
            worker.wake.notify_all();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Clone, Debug)]
    struct FakeShared {
        status: Result<bool, FlagError>,
        writes: Vec<bool>,
        reads: usize,
        fail_next_write: bool,
    }

    struct FakeBus {
        shared: Arc<Mutex<FakeShared>>,
    }

    impl A11yStatusBus for FakeBus {
        fn read_is_enabled(&mut self) -> Result<bool, FlagError> {
            let mut guard = self.shared.lock().unwrap_or_else(PoisonError::into_inner);
            guard.reads += 1;
            guard.status
        }

        fn set_is_enabled(&mut self, enabled: bool) -> Result<(), FlagError> {
            let mut guard = self.shared.lock().unwrap_or_else(PoisonError::into_inner);
            if guard.fail_next_write {
                guard.fail_next_write = false;
                return Err(FlagError::Failed);
            }
            guard.writes.push(enabled);
            if guard.status.is_ok() {
                guard.status = Ok(enabled);
            }
            Ok(())
        }
    }

    fn shared_with(status: Result<bool, FlagError>) -> Arc<Mutex<FakeShared>> {
        Arc::new(Mutex::new(FakeShared { status, writes: Vec::new(), reads: 0, fail_next_write: false }))
    }

    type FakeMarker = Arc<Mutex<Vec<bool>>>;
    type ControllerFixture = (A11yFlagController, Arc<Mutex<FakeShared>>, FakeMarker);

    fn controller_with(initial: Result<bool, FlagError>) -> ControllerFixture {
        let shared = shared_with(initial);
        let connect_shared = shared.clone();
        let controller = A11yFlagController::new(Box::new(move || {
            Some(Box::new(FakeBus { shared: connect_shared.clone() }) as Box<dyn A11yStatusBus + Send>)
        }));
        let marker = Arc::new(Mutex::new(Vec::new()));
        let marker_cb = marker.clone();
        controller.set_ownership_listener(Arc::new(move |owned| {
            marker_cb.lock().unwrap_or_else(PoisonError::into_inner).push(owned);
            true
        }));
        (controller, shared, marker)
    }

    #[test]
    fn found_false_is_enabled_is_set_then_restored_with_marker() {
        let (controller, shared, marker) = controller_with(Ok(false));
        controller.set_active(true);
        controller.wait_applied(Duration::from_secs(1));
        {
            let guard = shared.lock().unwrap_or_else(PoisonError::into_inner);
            assert_eq!(guard.reads, 1);
            assert_eq!(guard.status, Ok(true));
            assert_eq!(guard.writes, vec![true]);
            assert_eq!(*marker.lock().unwrap_or_else(PoisonError::into_inner), vec![true]);
        }
        controller.set_active(false);
        controller.wait_applied(Duration::from_secs(1));
        let guard = shared.lock().unwrap_or_else(PoisonError::into_inner);
        assert_eq!(guard.status, Ok(false));
        assert_eq!(guard.writes, vec![true, false]);
        assert_eq!(*marker.lock().unwrap_or_else(PoisonError::into_inner), vec![true, false]);
    }

    #[test]
    fn found_true_is_never_written_and_gets_no_marker() {
        let (controller, shared, marker) = controller_with(Ok(true));
        controller.set_active(true);
        controller.wait_applied(Duration::from_secs(1));
        controller.set_active(false);
        controller.wait_applied(Duration::from_secs(1));
        let guard = shared.lock().unwrap_or_else(PoisonError::into_inner);
        assert_eq!(guard.reads, 1);
        assert!(guard.writes.is_empty(), "found-true must be untouched: {:?}", guard.writes);
        assert_eq!(guard.status, Ok(true));
        assert!(marker.lock().unwrap_or_else(PoisonError::into_inner).is_empty());
    }

    #[test]
    fn external_change_after_quay_set_it_is_not_overwritten() {
        let (controller, shared, marker) = controller_with(Ok(false));
        controller.set_active(true);
        controller.wait_applied(Duration::from_secs(1));
        // Someone else turns accessibility off while Quay is recording.
        shared.lock().unwrap_or_else(PoisonError::into_inner).status = Ok(false);
        controller.set_active(false);
        controller.wait_applied(Duration::from_secs(1));
        let guard = shared.lock().unwrap_or_else(PoisonError::into_inner);
        assert_eq!(guard.writes, vec![true], "must not write false after an external change");
        assert_eq!(guard.status, Ok(false));
        // Dropping ownership clears the marker and a second restore is a no-op.
        assert_eq!(*marker.lock().unwrap_or_else(PoisonError::into_inner), vec![true, false]);
        controller.shutdown(Duration::from_millis(200));
        assert_eq!(guard.writes, vec![true]);
    }

    #[test]
    fn unsupported_is_enabled_does_nothing() {
        let (controller, shared, marker) = controller_with(Err(FlagError::Unsupported));
        controller.set_active(true);
        controller.wait_applied(Duration::from_secs(1));
        controller.set_active(false);
        controller.wait_applied(Duration::from_secs(1));
        let guard = shared.lock().unwrap_or_else(PoisonError::into_inner);
        assert_eq!(guard.reads, 1);
        assert!(guard.writes.is_empty());
        assert!(marker.lock().unwrap_or_else(PoisonError::into_inner).is_empty());
        // Pure state reports the unsupported ownership state too.
        let mut state = A11yFlagState::default();
        let mut bus = FakeBus { shared: shared_with(Err(FlagError::Unsupported)) };
        state.activate(&mut bus, &mut |_| true, false);
        assert!(state.is_unsupported());
    }

    #[test]
    fn marker_write_failure_prevents_writing_the_setting() {
        let shared = shared_with(Ok(false));
        let connect_shared = shared.clone();
        let controller = A11yFlagController::new(Box::new(move || {
            Some(Box::new(FakeBus { shared: connect_shared.clone() }) as Box<dyn A11yStatusBus + Send>)
        }));
        controller.set_ownership_listener(Arc::new(|_| false));
        controller.set_active(true);
        controller.wait_applied(Duration::from_secs(1));
        let guard = shared.lock().unwrap_or_else(PoisonError::into_inner);
        assert!(guard.writes.is_empty());
        assert_eq!(guard.status, Ok(false));
    }

    #[test]
    fn stale_marker_restores_when_not_recording() {
        let (controller, shared, marker) = controller_with(Ok(true));
        controller.set_stale_owned(true);
        controller.wait_applied(Duration::from_secs(1));
        let guard = shared.lock().unwrap_or_else(PoisonError::into_inner);
        assert_eq!(guard.status, Ok(false));
        assert_eq!(guard.writes, vec![false]);
        assert_eq!(*marker.lock().unwrap_or_else(PoisonError::into_inner), vec![false]);
        drop(guard);
        controller.shutdown(Duration::from_millis(200));
    }

    #[test]
    fn stale_marker_with_false_is_cleared_without_writing() {
        let (controller, shared, marker) = controller_with(Ok(false));
        controller.set_stale_owned(true);
        controller.wait_applied(Duration::from_secs(1));
        let guard = shared.lock().unwrap_or_else(PoisonError::into_inner);
        assert!(guard.writes.is_empty());
        assert_eq!(*marker.lock().unwrap_or_else(PoisonError::into_inner), vec![false]);
        drop(guard);
        controller.shutdown(Duration::from_millis(200));
    }

    #[test]
    fn stale_marker_is_adopted_on_activation_then_restored() {
        let (controller, shared, marker) = controller_with(Ok(true));
        controller.set_stale_owned(false);
        controller.set_active(true);
        controller.wait_applied(Duration::from_secs(1));
        {
            let guard = shared.lock().unwrap_or_else(PoisonError::into_inner);
            assert!(guard.writes.is_empty(), "adopting existing true must not write");
        }
        controller.set_active(false);
        controller.wait_applied(Duration::from_secs(1));
        let guard = shared.lock().unwrap_or_else(PoisonError::into_inner);
        assert_eq!(guard.writes, vec![false]);
        assert_eq!(*marker.lock().unwrap_or_else(PoisonError::into_inner), vec![false]);
    }

    #[test]
    fn quit_restores_owned_setting_within_the_shutdown_grace_bound() {
        let (controller, shared, marker) = controller_with(Ok(false));
        controller.set_active(true);
        controller.wait_applied(Duration::from_secs(1));
        let started = Instant::now();
        controller.shutdown(QUIT_RESTORE_WAIT);
        assert!(started.elapsed() < Duration::from_millis(500));
        let guard = shared.lock().unwrap_or_else(PoisonError::into_inner);
        assert_eq!(guard.status, Ok(false));
        assert_eq!(guard.writes, vec![true, false]);
        assert_eq!(*marker.lock().unwrap_or_else(PoisonError::into_inner), vec![true, false]);
    }

    #[test]
    fn setting_off_never_connects_or_starts_a_worker() {
        let connects = Arc::new(AtomicBool::new(false));
        let flag = connects.clone();
        let controller = A11yFlagController::new(Box::new(move || {
            flag.store(true, Ordering::SeqCst);
            None
        }));
        controller.set_active(false);
        drop(controller);
        assert!(!connects.load(Ordering::SeqCst));
    }

    #[test]
    fn pure_state_ignores_a_failed_read_without_writing() {
        struct Failed;
        impl A11yStatusBus for Failed {
            fn read_is_enabled(&mut self) -> Result<bool, FlagError> {
                Err(FlagError::Failed)
            }
            fn set_is_enabled(&mut self, _enabled: bool) -> Result<(), FlagError> {
                panic!("must not write without a successful read");
            }
        }
        let mut state = A11yFlagState::default();
        assert!(state.activate(&mut Failed, &mut |_| true, false));
        assert!(!state.is_owned());
        state.restore(&mut Failed, &mut |_| true);
    }
}
