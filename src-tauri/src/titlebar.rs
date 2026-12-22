//! Title bar style (Settings › Appearance, Linux only). "System" keeps the
//! window manager's title bar and is the default, since client-side
//! decorations behave differently across desktops. "Combined" puts the
//! desktop's own window buttons in Quay's header. The style is applied once,
//! before the main window is first shown, so a change needs a restart.

use std::sync::{Mutex, PoisonError};

use quay_store::Store;
use serde::{Deserialize, Serialize};
use specta::Type;
use tauri::{AppHandle, Runtime, State};

use crate::error::CommandResult;
use crate::state::{AppState, SETTINGS};

const KEY_TITLE_BAR: &str = "titleBarStyle";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum TitleBarStyle {
    System,
    Combined,
}

/// A click on an empty part of the header, for the desktop's title bar
/// actions while the combined title bar is active.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum HeaderClick {
    Double,
    Middle,
    Secondary,
}

/// The saved and active title bar styles, and the space the window buttons
/// take at each end of the header (logical pixels; zero for the system style).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Type, tauri_specta::Event)]
#[serde(rename_all = "camelCase")]
pub struct TitleBar {
    /// Whether this platform offers the choice (Linux).
    pub supported: bool,
    pub saved: TitleBarStyle,
    pub active: TitleBarStyle,
    pub inset_left: u32,
    pub inset_right: u32,
}

/// Managed state behind the title bar commands and event.
#[derive(Debug)]
pub struct TitleBarState(Mutex<TitleBar>);

impl TitleBarState {
    #[must_use]
    pub fn new(saved: TitleBarStyle) -> Self {
        Self(Mutex::new(TitleBar {
            supported: cfg!(target_os = "linux"),
            saved,
            active: TitleBarStyle::System,
            inset_left: 0,
            inset_right: 0,
        }))
    }

    fn get(&self) -> TitleBar {
        *self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn update(&self, change: impl FnOnce(&mut TitleBar)) -> TitleBar {
        let mut guard = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        change(&mut guard);
        *guard
    }
}

/// The saved style; anything unreadable means the system title bar.
#[must_use]
pub fn load_style(store: &Store) -> TitleBarStyle {
    if !cfg!(target_os = "linux") {
        return TitleBarStyle::System;
    }
    store.get_kv::<TitleBarStyle>(SETTINGS, KEY_TITLE_BAR).ok().flatten().unwrap_or(TitleBarStyle::System)
}

fn emit<R: Runtime>(app: &AppHandle<R>, info: TitleBar) {
    use tauri_specta::Event as _;
    if let Err(error) = info.emit(app) {
        tracing::warn!("could not send the title bar change: {error}");
    }
}

/// Applies the saved style to the main window and shows it. The Linux main
/// window is created hidden (`tauri.linux.conf.json`) so this can switch it
/// to client-side decorations first; it is shown whatever happens here.
#[cfg(target_os = "linux")]
pub fn apply_to_main_window(app: &AppHandle, saved: TitleBarStyle) {
    use tauri::Manager;
    let Some(main) = app.get_webview_window("main") else { return };
    if saved == TitleBarStyle::Combined {
        match (main.gtk_window(), main.default_vbox()) {
            (Ok(gtk_window), Ok(vbox)) => {
                let handle = app.clone();
                let installed = quay_platform::titlebar_linux::install(&gtk_window, &vbox, move |insets| {
                    let Some(state) = handle.try_state::<TitleBarState>() else { return };
                    let info = state.update(|info| {
                        info.inset_left = insets.left;
                        info.inset_right = insets.right;
                    });
                    emit(&handle, info);
                });
                match installed {
                    Ok(()) => {
                        if let Some(state) = app.try_state::<TitleBarState>() {
                            let info = state.update(|info| info.active = TitleBarStyle::Combined);
                            emit(app, info);
                        }
                    }
                    Err(error) => tracing::warn!("keeping the system title bar: {error}"),
                }
            }
            _ => tracing::warn!("keeping the system title bar: no GTK window"),
        }
    }
    if let Err(error) = main.show() {
        tracing::warn!("could not show the main window: {error}");
    }
}

/// The current title bar styles and button insets.
#[tauri::command]
pub fn title_bar(title_bar: State<'_, TitleBarState>) -> CommandResult<TitleBar> {
    Ok(title_bar.get())
}

/// Saves the title bar style for the next start. The active style doesn't
/// change until Quay restarts.
#[tauri::command]
pub async fn set_title_bar_style(
    app: AppHandle,
    state: State<'_, AppState>,
    title_bar: State<'_, TitleBarState>,
    style: TitleBarStyle,
) -> CommandResult<TitleBar> {
    let style = if cfg!(target_os = "linux") { style } else { TitleBarStyle::System };
    state.db(move |store| store.set_kv(SETTINGS, KEY_TITLE_BAR, &style)).await?;
    let info = title_bar.update(|info| info.saved = style);
    emit(&app, info);
    Ok(info)
}

/// Runs the desktop's action for a click on an empty part of the header
/// (only while the combined title bar is active).
#[tauri::command]
pub fn title_bar_click(
    app: AppHandle,
    title_bar: State<'_, TitleBarState>,
    click: HeaderClick,
) -> CommandResult<()> {
    if title_bar.get().active != TitleBarStyle::Combined {
        return Ok(());
    }
    #[cfg(target_os = "linux")]
    {
        use quay_platform::titlebar::HeaderClick as Click;
        let click = match click {
            HeaderClick::Double => Click::Double,
            HeaderClick::Middle => Click::Middle,
            HeaderClick::Secondary => Click::Secondary,
        };
        if let Err(error) = app.run_on_main_thread(move || quay_platform::titlebar_linux::header_click(click))
        {
            tracing::warn!("could not run the title bar action: {error}");
        }
    }
    #[cfg(not(target_os = "linux"))]
    let _ = (app, click);
    Ok(())
}

/// Tells the window buttons whether the header behind them is dark (only
/// while the combined title bar is active).
#[tauri::command]
pub fn title_bar_scheme(
    app: AppHandle,
    title_bar: State<'_, TitleBarState>,
    dark: bool,
) -> CommandResult<()> {
    if title_bar.get().active != TitleBarStyle::Combined {
        return Ok(());
    }
    #[cfg(target_os = "linux")]
    if let Err(error) = app.run_on_main_thread(move || quay_platform::titlebar_linux::set_dark_header(dark)) {
        tracing::warn!("could not recolour the window buttons: {error}");
    }
    #[cfg(not(target_os = "linux"))]
    let _ = (app, dark);
    Ok(())
}

/// Restarts Quay through the normal quit, so shutdown work still runs.
#[tauri::command]
pub fn restart_app(app: AppHandle) -> CommandResult<()> {
    app.request_restart();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn style_defaults_to_system_and_persists_on_linux() {
        let store = Store::open_in_memory().unwrap_or_else(|e| panic!("store: {e}"));
        assert_eq!(load_style(&store), TitleBarStyle::System);
        store
            .set_kv(SETTINGS, KEY_TITLE_BAR, &TitleBarStyle::Combined)
            .unwrap_or_else(|e| panic!("save: {e}"));
        let expected =
            if cfg!(target_os = "linux") { TitleBarStyle::Combined } else { TitleBarStyle::System };
        assert_eq!(load_style(&store), expected);
    }

    #[test]
    fn unreadable_style_means_system() {
        let store = Store::open_in_memory().unwrap_or_else(|e| panic!("store: {e}"));
        store.set_kv(SETTINGS, KEY_TITLE_BAR, &"floating").unwrap_or_else(|e| panic!("save: {e}"));
        assert_eq!(load_style(&store), TitleBarStyle::System);
        store.set_kv(SETTINGS, KEY_TITLE_BAR, &7).unwrap_or_else(|e| panic!("save: {e}"));
        assert_eq!(load_style(&store), TitleBarStyle::System);
    }

    #[test]
    fn state_starts_with_the_system_bar_active_and_no_insets() {
        let state = TitleBarState::new(TitleBarStyle::Combined);
        let info = state.get();
        assert_eq!(info.saved, TitleBarStyle::Combined);
        assert_eq!(info.active, TitleBarStyle::System);
        assert_eq!((info.inset_left, info.inset_right), (0, 0));
        assert_eq!(info.supported, cfg!(target_os = "linux"));
        let info = state.update(|info| info.saved = TitleBarStyle::System);
        assert_eq!(info.saved, TitleBarStyle::System);
    }
}
