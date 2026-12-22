//! Keeps the app's window on the app. A file dropped where nothing handles it,
//! or anything else that tries to load another page, would otherwise replace
//! the whole interface with no way back. Links meant for the browser go
//! through the opener plugin, never through navigation.

use tauri::plugin::{Builder, TauriPlugin};
use tauri::{Manager, Runtime};
use url::Url;

/// Whether the window may load `url`: the app's own pages (bundled, or the
/// dev server in debug builds) and `about:blank`. Everything else is refused.
pub fn allowed(url: &Url, dev_url: Option<&Url>) -> bool {
    match url.scheme() {
        "tauri" => url.host_str() == Some("localhost"),
        // Windows and Linux serve the bundle as http(s)://tauri.localhost.
        "http" | "https" if url.host_str() == Some("tauri.localhost") => true,
        "about" => url.path() == "blank",
        _ => dev_url.is_some_and(|dev| same_origin(url, dev)),
    }
}

fn same_origin(a: &Url, b: &Url) -> bool {
    a.scheme() == b.scheme()
        && a.host_str() == b.host_str()
        && a.port_or_known_default() == b.port_or_known_default()
}

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("navigation-guard")
        .on_navigation(|webview, url| {
            let dev_url = if cfg!(debug_assertions) { webview.config().build.dev_url.as_ref() } else { None };
            let ok = allowed(url, dev_url);
            if !ok {
                // Only the scheme: a dropped file's path is private.
                tracing::warn!(scheme = url.scheme(), "refused to navigate the window away from the app");
            }
            ok
        })
        .build()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn url(raw: &str) -> Url {
        Url::parse(raw).unwrap()
    }

    #[test]
    fn allows_the_app_and_refuses_everything_else() {
        let dev = url("http://localhost:1420");
        for ok in [
            "tauri://localhost/",
            "tauri://localhost/index.html#ticket",
            "tauri://localhost/index.html?view=tray",
            "http://tauri.localhost/",
            "https://tauri.localhost/assets/x.js",
            "about:blank",
            "http://localhost:1420/",
            "http://localhost:1420/?slow=600",
            "http://localhost:1420/index.html?view=tray",
        ] {
            assert!(allowed(&url(ok), Some(&dev)), "{ok}");
        }
        for refused in [
            "file:///Users/someone/Pictures/screenshot.png",
            "https://example.atlassian.net/browse/HAL-1",
            "http://localhost:1421/",
            "https://localhost:1420/",
            "tauri://evil/",
            "about:srcdoc",
            "data:text/html,hi",
            "blob:http://localhost:1420/abc",
            "javascript:alert(1)",
        ] {
            assert!(!allowed(&url(refused), Some(&dev)), "{refused}");
        }
    }

    #[test]
    fn release_builds_refuse_the_dev_server() {
        assert!(!allowed(&url("http://localhost:1420/"), None));
        assert!(allowed(&url("tauri://localhost/"), None));
    }
}
