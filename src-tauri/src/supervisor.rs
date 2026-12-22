//! Owns every background task.
//!
//! Tasks are spawned through a `Supervisor` or one of its `Scope`s, never with
//! a detached `tokio::spawn`. Each scope has a child `CancellationToken`, so
//! closing a view or signing out cancels exactly the tasks it started.
//!
//! Tracking uses `TaskTracker` rather than a `JoinSet`: a `JoinSet` keeps every
//! finished task's output until someone joins it, which grows without bound
//! for long-lived loops. `TaskTracker` frees a task as soon as it ends.

use std::future::Future;
use std::panic::AssertUnwindSafe;
use std::time::Duration;

use futures::FutureExt;
use tokio::runtime::Handle;
use tokio_util::sync::CancellationToken;
use tokio_util::task::TaskTracker;

#[derive(Debug, Clone)]
pub struct Supervisor {
    token: CancellationToken,
    tracker: TaskTracker,
    handle: Handle,
}

impl Supervisor {
    #[must_use]
    pub fn new(handle: Handle) -> Self {
        Self { token: CancellationToken::new(), tracker: TaskTracker::new(), handle }
    }

    /// A child scope. Dropping it, or calling `cancel`, stops its tasks.
    #[must_use]
    pub fn scope(&self, name: &'static str) -> Scope {
        Scope {
            name,
            token: self.token.child_token(),
            tracker: self.tracker.clone(),
            handle: self.handle.clone(),
        }
    }

    /// Spawns a task that lives until the app shuts down.
    pub fn spawn<F>(&self, name: &'static str, fut: F)
    where
        F: Future<Output = ()> + Send + 'static,
    {
        spawn_guarded(&self.tracker, &self.handle, self.token.clone(), name, fut);
    }

    /// Cancels everything and waits up to `grace` for tasks to finish.
    pub async fn shutdown(&self, grace: Duration) {
        self.token.cancel();
        self.tracker.close();
        if tokio::time::timeout(grace, self.tracker.wait()).await.is_err() {
            tracing::warn!(remaining = self.tracker.len(), "tasks still running at shutdown");
        }
    }

    #[must_use]
    pub fn running(&self) -> usize {
        self.tracker.len()
    }
}

/// A group of tasks tied to one view or session.
#[derive(Debug)]
pub struct Scope {
    name: &'static str,
    token: CancellationToken,
    tracker: TaskTracker,
    handle: Handle,
}

impl Scope {
    pub fn spawn<F>(&self, task: &'static str, fut: F)
    where
        F: Future<Output = ()> + Send + 'static,
    {
        tracing::trace!(scope = self.name, task, "spawn");
        spawn_guarded(&self.tracker, &self.handle, self.token.clone(), task, fut);
    }

    /// A token for code that wants to check cancellation itself.
    #[must_use]
    pub fn token(&self) -> CancellationToken {
        self.token.clone()
    }

    pub fn cancel(&self) {
        self.token.cancel();
    }
}

impl Drop for Scope {
    fn drop(&mut self) {
        self.token.cancel();
    }
}

fn spawn_guarded<F>(
    tracker: &TaskTracker,
    handle: &Handle,
    token: CancellationToken,
    name: &'static str,
    fut: F,
) where
    F: Future<Output = ()> + Send + 'static,
{
    tracker.spawn_on(
        async move {
            tokio::select! {
                () = token.cancelled() => {
                    tracing::debug!(task = name, "cancelled");
                }
                res = AssertUnwindSafe(fut).catch_unwind() => {
                    if res.is_err() {
                        tracing::error!(task = name, "background task panicked");
                    }
                }
            }
        },
        handle,
    );
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[tokio::test]
    async fn dropping_a_scope_cancels_its_tasks() {
        let sup = Supervisor::new(Handle::current());
        let scope = sup.scope("view");
        scope.spawn("forever", std::future::pending());
        assert_eq!(sup.running(), 1);
        drop(scope);
        tokio::time::timeout(Duration::from_secs(1), async {
            while sup.running() > 0 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap_or_else(|_| panic!("task was not cancelled"));
    }

    #[tokio::test]
    async fn finished_tasks_are_released() {
        let sup = Supervisor::new(Handle::current());
        let n = Arc::new(AtomicUsize::new(0));
        for _ in 0..1000 {
            let n = n.clone();
            sup.spawn("tick", async move {
                n.fetch_add(1, Ordering::Relaxed);
            });
        }
        tokio::time::timeout(Duration::from_secs(2), async {
            while sup.running() > 0 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap_or_else(|_| panic!("tasks did not finish"));
        assert_eq!(n.load(Ordering::Relaxed), 1000);
    }

    #[tokio::test]
    async fn a_panicking_task_does_not_take_down_others() {
        let sup = Supervisor::new(Handle::current());
        sup.spawn("boom", async { panic!("expected in test") });
        let ok = Arc::new(AtomicUsize::new(0));
        let ok2 = ok.clone();
        sup.spawn("fine", async move {
            ok2.store(1, Ordering::Relaxed);
        });
        tokio::time::timeout(Duration::from_secs(2), async {
            while sup.running() > 0 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap_or_else(|_| panic!("tasks did not finish"));
        assert_eq!(ok.load(Ordering::Relaxed), 1);
    }

    #[tokio::test]
    async fn shutdown_cancels_long_running_tasks() {
        let sup = Supervisor::new(Handle::current());
        sup.spawn("forever", std::future::pending());
        sup.shutdown(Duration::from_secs(1)).await;
        assert_eq!(sup.running(), 0);
    }
}
