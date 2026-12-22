//! Settings › Appearance commands: Space colour overrides, resets and logos.

use base64::Engine;
use quay_core::colour::normalise_hex;
use quay_store::StoreError;
use serde::Serialize;
use specta::Type;
use tauri::{AppHandle, State};

use crate::error::{CommandError, CommandResult};
use crate::state::{AppState, TauriSink};
use crate::sync::{CacheChanged, SyncSink};

fn storage_error(error: StoreError) -> CommandError {
    match error {
        StoreError::NotFound => CommandError::Invalid("Space not found".into()),
        other => CommandError::Storage(other.to_string()),
    }
}

fn normalise_key(key: &str) -> String {
    key.trim().to_ascii_uppercase()
}

fn spaces_changed<R: tauri::Runtime>(app: &AppHandle<R>, state: &AppState) {
    let sink = TauriSink::new(app.clone(), state.status.clone());
    sink.changed(CacheChanged { spaces: true, ..CacheChanged::default() });
}

/// One Space's logo as a data URL, ready for an `<img>` element.
#[derive(Debug, Clone, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SpaceLogo {
    pub key: String,
    pub data_url: String,
}

fn logo_data_url(content_type: &str, bytes: &[u8]) -> String {
    format!("data:{content_type};base64,{}", base64::engine::general_purpose::STANDARD.encode(bytes))
}

/// Cached logo images for Spaces, keyed by Space key. The interface keeps
/// these in one shared cache and reloads when `CacheChanged` reports Spaces
/// changed.
#[tauri::command]
pub async fn space_logos(state: State<'_, AppState>) -> CommandResult<Vec<SpaceLogo>> {
    let logos = state.db(|s| s.list_space_logos()).await?;
    Ok(logos
        .into_iter()
        .map(|logo| SpaceLogo { key: logo.key, data_url: logo_data_url(&logo.content_type, &logo.bytes) })
        .collect())
}

/// Sets a custom colour override for a Space and refreshes Space colours.
#[tauri::command]
pub async fn set_space_colour(
    app: AppHandle,
    state: State<'_, AppState>,
    space_key: String,
    colour: String,
) -> CommandResult<()> {
    let hex =
        normalise_hex(&colour).ok_or_else(|| CommandError::Invalid("Use a 6-digit hex colour".into()))?;
    let key = normalise_key(&space_key);
    let store = state.store.clone();
    let result = tokio::task::spawn_blocking(move || store.set_space_colour(&key, Some(&hex)))
        .await
        .map_err(|_| CommandError::Storage("task failed".into()))?;
    result.map_err(storage_error)?;
    spaces_changed(&app, &state);
    Ok(())
}

/// Clears a Space's custom override, restoring its logo colour or fallback.
#[tauri::command]
pub async fn reset_space_colour(
    app: AppHandle,
    state: State<'_, AppState>,
    space_key: String,
) -> CommandResult<()> {
    let key = normalise_key(&space_key);
    let store = state.store.clone();
    let result = tokio::task::spawn_blocking(move || store.set_space_colour(&key, None))
        .await
        .map_err(|_| CommandError::Storage("task failed".into()))?;
    result.map_err(storage_error)?;
    spaces_changed(&app, &state);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn logo_data_url_is_base64_with_the_stored_type() {
        assert_eq!(logo_data_url("image/png", b"abc"), "data:image/png;base64,YWJj");
        assert_eq!(logo_data_url("image/svg+xml", b"<svg/>"), "data:image/svg+xml;base64,PHN2Zy8+");
    }
}
