//! Runtime AT-SPI flag bookkeeping for Linux browser address reading.
//!
//! Quay only writes the two runtime properties on `org.a11y.Status`:
//! `IsEnabled` and `ScreenReaderEnabled` (`org.a11y.Bus`, object
//! `/org/a11y/bus`). It never writes gsettings (`toolkit-accessibility`,
//! `screen-reader-enabled`), which would start the Orca screen reader.
//!
//! The state machine is pure so unit tests can run without a D-Bus bus. The
//! controller owns one bounded worker thread per active setting; it connects
//! lazily, remembers only the values it changed from false to true, and
//! restores those on deactivation and shutdown. Shutdown waits at most the
//! caller's timeout (about 200 ms on quit) so quitting never hangs on D-Bus.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, PoisonError};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

/// Values read from `org.a11y.Status`. Both default to false on a desktop
/// without a screen reader.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(crate) struct A11yStatus {
    pub is_enabled: bool,
    pub screen_reader_enabled: bool,
}

/// Minimal D-Bus boundary for the two runtime properties.
pub(crate) trait A11yStatusBus {
    fn read_status(&mut self) -> Option<A11yStatus>;
    fn set_is_enabled(&mut self, value: bool) -> bool;
    fn set_screen_reader_enabled(&mut self, value: bool) -> bool;
}

/// Which flags Quay itself changed from false to true.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(crate) struct FlagChanges {
    is_enabled: bool,
    screen_reader_enabled: bool,
}

/// Pure set/restore state for one activation of the setting.
#[derive(Debug, Default)]
pub(crate) struct A11yFlagState {
    active: bool,
    changes: FlagChanges,
}

impl A11yFlagState {
    /// Reads the current values once and sets only those found false. If the
    /// read fails nothing is written and a later activation may retry.
    pub(crate) fn activate<B: A11yStatusBus + ?Sized>(&mut self, bus: &mut B) {
        if self.active {
            return;
        }
        let Some(found) = bus.read_status() else {
            return;
        };
        let mut changes = FlagChanges::default();
        if !found.is_enabled && bus.set_is_enabled(true) {
            changes.is_enabled = true;
        }
        if !found.screen_reader_enabled && bus.set_screen_reader_enabled(true) {
            changes.screen_reader_enabled = true;
        }
        self.active = true;
        self.changes = changes;
    }

    /// Restores only the properties this state changed from false to true.
    /// Values found true are never written, on activation or restoration.
    pub(crate) fn restore<B: A11yStatusBus + ?Sized>(&mut self, bus: &mut B) {
        if !self.active {
            return;
        }
        let changes = std::mem::take(&mut self.changes);
        self.active = false;
        if changes.is_enabled {
            let _ = bus.set_is_enabled(false);
        }
        if changes.screen_reader_enabled {
            let _ = bus.set_screen_reader_enabled(false);
        }
    }

    #[must_use]
    pub(crate) fn active(&self) -> bool {
        self.active
    }
}

type BusConnect = Box<dyn FnMut() -> Option<Box<dyn A11yStatusBus + Send>> + Send>;

#[derive(Debug, Default)]
struct ControlState {
    desired: bool,
    applied: bool,
    shutdown: bool,
    finished: bool,
}

struct WaitState {
    control: Mutex<ControlState>,
    wake: Condvar,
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

/// Non-blocking handle to the flag worker. The worker thread is spawned on the
/// first activation, so changing nothing while the setting is off touches no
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
                }),
                connect: Mutex::new(Some(connect)),
                handle: Mutex::new(None),
                started: AtomicBool::new(false),
            }),
        }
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

    /// Signals stop, restores any flags this controller changed, and waits at
    /// most `wait` for the worker before detaching it.
    pub(crate) fn shutdown(&self, wait: Duration) {
        self.inner.shutdown(wait);
    }

    #[cfg(test)]
    fn wait_applied(&self, wait: Duration) {
        let deadline = Instant::now() + wait;
        let mut guard = self.inner.worker.control.lock().unwrap_or_else(PoisonError::into_inner);
        while guard.applied != guard.desired && !guard.finished {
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
            if guard.finished {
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
        self.shutdown(Duration::from_millis(200));
    }
}

fn worker_main(worker: Arc<WaitState>, mut connect: BusConnect) {
    let mut state = A11yFlagState::default();
    let mut bus: Option<Box<dyn A11yStatusBus + Send>> = None;
    let mut applied = false;
    loop {
        let (desired, shutdown) = {
            let mut guard = worker.control.lock().unwrap_or_else(PoisonError::into_inner);
            while !guard.shutdown && guard.desired == applied {
                guard = worker.wake.wait(guard).unwrap_or_else(PoisonError::into_inner);
            }
            (guard.desired, guard.shutdown)
        };
        if shutdown {
            if state.active()
                && let Some(bus) = bus.as_mut()
            {
                state.restore(bus.as_mut());
            }
            let mut guard = worker.control.lock().unwrap_or_else(PoisonError::into_inner);
            guard.applied = false;
            guard.finished = true;
            worker.wake.notify_all();
            return;
        }
        if desired != applied {
            if desired {
                if bus.is_none() {
                    bus = connect();
                }
                if let Some(bus) = bus.as_mut() {
                    state.activate(bus.as_mut());
                }
                // One attempt per desired change; a failed connect or read is
                // retried only after the setting/recording toggles again.
                applied = true;
            } else {
                if state.active()
                    && let Some(bus) = bus.as_mut()
                {
                    state.restore(bus.as_mut());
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

    #[derive(Clone, Default)]
    struct FakeShared {
        status: A11yStatus,
        writes: Vec<(&'static str, bool)>,
        reads: usize,
    }

    struct FakeBus {
        shared: Arc<Mutex<FakeShared>>,
    }

    impl A11yStatusBus for FakeBus {
        fn read_status(&mut self) -> Option<A11yStatus> {
            let mut guard = self.shared.lock().unwrap_or_else(PoisonError::into_inner);
            guard.reads += 1;
            Some(guard.status)
        }

        fn set_is_enabled(&mut self, value: bool) -> bool {
            let mut guard = self.shared.lock().unwrap_or_else(PoisonError::into_inner);
            guard.writes.push(("IsEnabled", value));
            guard.status.is_enabled = value;
            true
        }

        fn set_screen_reader_enabled(&mut self, value: bool) -> bool {
            let mut guard = self.shared.lock().unwrap_or_else(PoisonError::into_inner);
            guard.writes.push(("ScreenReaderEnabled", value));
            guard.status.screen_reader_enabled = value;
            true
        }
    }

    fn controller(initial: A11yStatus) -> (A11yFlagController, Arc<Mutex<FakeShared>>) {
        let shared = Arc::new(Mutex::new(FakeShared { status: initial, ..FakeShared::default() }));
        let connect_shared = shared.clone();
        let controller = A11yFlagController::new(Box::new(move || {
            Some(Box::new(FakeBus { shared: connect_shared.clone() }) as Box<dyn A11yStatusBus + Send>)
        }));
        (controller, shared)
    }

    #[test]
    fn found_false_flags_are_set_then_restored() {
        let (controller, shared) = controller(A11yStatus::default());
        controller.set_active(true);
        controller.wait_applied(Duration::from_secs(1));
        {
            let guard = shared.lock().unwrap_or_else(PoisonError::into_inner);
            assert_eq!(guard.reads, 1);
            assert_eq!(guard.status, A11yStatus { is_enabled: true, screen_reader_enabled: true });
            assert_eq!(guard.writes, vec![("IsEnabled", true), ("ScreenReaderEnabled", true)]);
        }
        controller.set_active(false);
        controller.wait_applied(Duration::from_secs(1));
        let guard = shared.lock().unwrap_or_else(PoisonError::into_inner);
        assert_eq!(guard.status, A11yStatus::default());
        assert_eq!(
            guard.writes,
            vec![
                ("IsEnabled", true),
                ("ScreenReaderEnabled", true),
                ("IsEnabled", false),
                ("ScreenReaderEnabled", false)
            ]
        );
        // A second activation re-reads and works again.
        drop(guard);
        controller.set_active(true);
        controller.wait_applied(Duration::from_secs(1));
        assert!(shared.lock().unwrap_or_else(PoisonError::into_inner).status.is_enabled);
    }

    #[test]
    fn flags_found_true_are_never_written() {
        let initial = A11yStatus { is_enabled: true, screen_reader_enabled: true };
        let (controller, shared) = controller(initial);
        controller.set_active(true);
        controller.wait_applied(Duration::from_secs(1));
        controller.set_active(false);
        controller.wait_applied(Duration::from_secs(1));
        let guard = shared.lock().unwrap_or_else(PoisonError::into_inner);
        assert_eq!(guard.reads, 1);
        assert!(guard.writes.is_empty(), "found-true values must be untouched: {:?}", guard.writes);
        assert_eq!(guard.status, initial);
    }

    #[test]
    fn only_the_false_flag_is_changed_and_restored() {
        let initial = A11yStatus { is_enabled: true, screen_reader_enabled: false };
        let (controller, shared) = controller(initial);
        controller.set_active(true);
        controller.wait_applied(Duration::from_secs(1));
        controller.set_active(false);
        controller.wait_applied(Duration::from_secs(1));
        let guard = shared.lock().unwrap_or_else(PoisonError::into_inner);
        assert_eq!(guard.writes, vec![("ScreenReaderEnabled", true), ("ScreenReaderEnabled", false)]);
        assert_eq!(guard.status, initial);
    }

    #[test]
    fn quit_restores_an_active_flag_and_is_bounded() {
        let (controller, shared) = controller(A11yStatus::default());
        controller.set_active(true);
        controller.wait_applied(Duration::from_secs(1));
        let started = Instant::now();
        controller.shutdown(Duration::from_millis(200));
        assert!(started.elapsed() < Duration::from_millis(500));
        let guard = shared.lock().unwrap_or_else(PoisonError::into_inner);
        assert_eq!(guard.status, A11yStatus::default());
        assert_eq!(
            guard.writes,
            vec![
                ("IsEnabled", true),
                ("ScreenReaderEnabled", true),
                ("IsEnabled", false),
                ("ScreenReaderEnabled", false)
            ]
        );
    }

    #[test]
    fn setting_off_never_connects_or_starts_a_worker() {
        let connects = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counter = connects.clone();
        let controller = A11yFlagController::new(Box::new(move || {
            counter.fetch_add(1, Ordering::SeqCst);
            None
        }));
        controller.set_active(false);
        drop(controller);
        assert_eq!(connects.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn pure_state_handles_unreadable_bus_without_writing() {
        struct Broken;
        impl A11yStatusBus for Broken {
            fn read_status(&mut self) -> Option<A11yStatus> {
                None
            }
            fn set_is_enabled(&mut self, _value: bool) -> bool {
                panic!("must not write without reading");
            }
            fn set_screen_reader_enabled(&mut self, _value: bool) -> bool {
                panic!("must not write without reading");
            }
        }
        let mut state = A11yFlagState::default();
        state.activate(&mut Broken);
        assert!(!state.active());
        // Restore without activation writes nothing.
        state.restore(&mut Broken);
    }
}
