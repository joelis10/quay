//! OS integration. Platform-specific code lives behind `cfg(target_os)` in
//! per-platform modules, and every public API here works on both macOS and
//! Linux (reporting "unsupported" where a feature isn't available yet).
//!
//! `unsafe` is denied crate-wide. FFI modules opt in with
//! `#[allow(unsafe_code)]` and a `// SAFETY:` comment on every block.

#[cfg(any(target_os = "linux", test))]
mod a11y_flags;
pub mod activity;
pub mod app_visibility;
#[cfg(target_os = "linux")]
mod atspi_linux;
#[cfg(any(target_os = "linux", test))]
mod atspi_tree;
#[cfg(any(target_os = "linux", test))]
mod browser_read;
pub mod browsers;
#[cfg(any(target_os = "linux", test))]
mod chromium_history;
pub mod click_watch;
pub mod notifications;
pub mod secrets;
pub mod session;
pub mod text_input;
pub mod titlebar;
#[cfg(target_os = "linux")]
pub mod titlebar_linux;
pub mod tray_host;
mod tz;
#[cfg(target_os = "linux")]
pub mod window_focus_linux;
pub mod window_spaces;

pub use tz::{local_midnight_unix_seconds, local_utc_offset_minutes, local_utc_offset_minutes_at};

pub use secrets::{SecretError, SecretKind, Secrets};
