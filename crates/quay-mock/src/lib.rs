//! Mock Jira Cloud, Service Management and Tempo v4 server. Every fixture is
//! fictional. Used by tests and by local development without a real site.

#![forbid(unsafe_code)]

mod adf;
mod fixtures;
mod jql;
mod model;
mod routes;
mod state;
mod time;
mod util;

use std::io;

use tokio::net::TcpListener;
use tokio::sync::oneshot;
use tokio::task::JoinHandle;

pub use fixtures::Fixtures;
pub use state::{
    AFFECTED_URL_FIELD, APPROVALS_FIELD, APPROVER_GROUPS_FIELD, APPROVERS_FIELD, AUTHORIZED_FIELD,
    BOOKING_REFERENCE_FIELD, EPIC_COLOUR_FIELD, Failure, IMPACT_FIELD, MockState, OPPORTUNITY_VALUE_FIELD,
    PICKER_APPROVERS_FIELD, PICKER_REQUEST_PARTICIPANTS_FIELD, PLANNED_START_FIELD, PRODUCT_CATEGORY_FIELD,
    REQUEST_TYPE_FIELD, REVIEWER_FIELD, REVIEWERS_FIELD, RecordedRequest, SLA_FIELD, TAGS_FIELD,
    TARGET_DATE_FIELD, TEMPO_ACCOUNT_FIELD,
};

/// Email of the mock "me" user, Alex Morgan.
pub const JIRA_EMAIL: &str = "alex.morgan@quay-agency.example";
/// API token accepted by every Jira route.
pub const JIRA_TOKEN: &str = "mock-jira-token";
/// Bearer token accepted by every Tempo route.
pub const TEMPO_TOKEN: &str = "mock-tempo-token";
/// Key accepted by OpenCode Go, Zen and usage routes.
pub const AI_KEY: &str = "oc_sk_mock_key";
/// The initial ChatGPT access token returned by the mock OAuth server.
pub const CHATGPT_ACCESS_TOKEN: &str = "mock-chatgpt-access";
/// The first ChatGPT refresh token issued by the mock OAuth server.
pub const CHATGPT_REFRESH_TOKEN: &str = "mock-chatgpt-refresh-1";
/// Bearer token accepted by every mock GitHub route.
pub const GITHUB_TOKEN: &str = "mock-github-token";
/// GitHub login returned by the mock's `/github/user`.
pub const GITHUB_LOGIN: &str = "sam-okafor";
/// Secret path segment for the mock iCal feed.
pub const CALENDAR_SECRET: &str = "mock-calendar-secret";
/// Access tokens returned by the mock Google OAuth token endpoint.
pub const GOOGLE_ACCESS_TOKEN_1: &str = "mock-google-access-token-1";
pub const GOOGLE_ACCESS_TOKEN_2: &str = "mock-google-access-token-2";
/// Refresh token accepted by the mock Google OAuth token endpoint.
pub const GOOGLE_REFRESH_TOKEN: &str = "mock-google-refresh-token";

/// A running mock server bound to `127.0.0.1`. Dropping it signals shutdown;
/// call [`MockServer::stop`] to also wait for the background task to finish.
#[derive(Debug)]
pub struct MockServer {
    base_url: String,
    state: MockState,
    shutdown: Option<oneshot::Sender<()>>,
    handle: Option<JoinHandle<()>>,
}

impl MockServer {
    /// Binds 127.0.0.1:0 and serves in a background tokio task.
    pub async fn start(fixtures: Fixtures) -> io::Result<MockServer> {
        Self::start_on(0, fixtures).await
    }

    /// Binds a specific port (used by the binary).
    pub async fn start_on(port: u16, fixtures: Fixtures) -> io::Result<MockServer> {
        let listener = TcpListener::bind(("127.0.0.1", port)).await?;
        let port = listener.local_addr()?.port();
        let base_url = format!("http://127.0.0.1:{port}");
        let state = MockState::new(fixtures.into_inner(&base_url));
        let app = routes::router(state.clone());
        let (shutdown, receiver) = oneshot::channel::<()>();
        let handle = tokio::spawn(async move {
            let graceful = async move {
                let _ = receiver.await;
            };
            let _ = axum::serve(listener, app).with_graceful_shutdown(graceful).await;
        });
        Ok(MockServer { base_url, state, shutdown: Some(shutdown), handle: Some(handle) })
    }

    /// Jira site root, for example `http://127.0.0.1:53211`.
    pub fn base_url(&self) -> String {
        self.base_url.clone()
    }

    /// Tempo v4 root: `base_url` plus `/tempo/4`.
    pub fn tempo_base_url(&self) -> String {
        format!("{}/tempo/4", self.base_url)
    }

    /// Cheap clone handle to the shared state, for assertions and test setup.
    pub fn state(&self) -> MockState {
        self.state.clone()
    }

    /// Graceful shutdown: stops accepting connections and waits for the task.
    pub async fn stop(mut self) {
        self.signal_shutdown();
        if let Some(handle) = self.handle.take() {
            let _ = handle.await;
        }
    }

    fn signal_shutdown(&mut self) {
        if let Some(sender) = self.shutdown.take() {
            let _ = sender.send(());
        }
    }
}

impl Drop for MockServer {
    fn drop(&mut self) {
        self.signal_shutdown();
    }
}
