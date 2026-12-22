//! Native dialogs for exporting and importing dashboard files.

use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

use quay_core::dashboard::Dashboard;
use quay_core::dashboard_share::{
    DASHBOARD_FILE_MAX_BYTES, DashboardShareError, dashboard_file_name, export_dashboard_json,
    parse_dashboard_export,
};
use tauri::AppHandle;
use tauri_plugin_dialog::DialogExt;

use crate::error::{CommandError, CommandResult};

fn io_error(e: std::io::Error) -> CommandError {
    CommandError::Storage(e.to_string())
}

fn read_dashboard_file(path: &Path) -> Result<Dashboard, DashboardShareError> {
    let metadata = fs::metadata(path).map_err(|e| DashboardShareError::Invalid(e.to_string()))?;
    if metadata.len() > DASHBOARD_FILE_MAX_BYTES as u64 {
        return Err(DashboardShareError::TooLarge);
    }
    let file = fs::File::open(path).map_err(|e| DashboardShareError::Invalid(e.to_string()))?;
    let mut bytes = Vec::new();
    let mut limited = file.take(DASHBOARD_FILE_MAX_BYTES as u64 + 1);
    limited.read_to_end(&mut bytes).map_err(|e| DashboardShareError::Invalid(e.to_string()))?;
    parse_dashboard_export(&bytes)
}

fn with_json_extension(mut path: PathBuf) -> PathBuf {
    if path.extension().is_none() {
        path = path.with_extension("quay-dashboard.json");
    }
    path
}

/// Writes a dashboard to a file chosen with the native save dialog.
/// Returns the chosen path, or `None` when the dialog is cancelled.
#[tauri::command]
pub async fn export_dashboard(app: AppHandle, dashboard: Dashboard) -> CommandResult<Option<String>> {
    let json = export_dashboard_json(&dashboard);
    let path = app
        .dialog()
        .file()
        .set_title("Export dashboard")
        .set_file_name(dashboard_file_name(&dashboard.name))
        .add_filter("Quay dashboard", &["json"])
        .blocking_save_file();
    let Some(path) = path else {
        return Ok(None);
    };
    let path = path.into_path().map_err(|e| CommandError::Invalid(format!("Couldn't use that file: {e}")))?;
    let path = with_json_extension(path);
    let saved = path.clone();
    tauri::async_runtime::spawn_blocking(move || fs::write(&saved, json))
        .await
        .map_err(|_| CommandError::Storage("task failed".into()))?
        .map_err(io_error)?;
    Ok(Some(path.to_string_lossy().into_owned()))
}

/// Reads and validates a dashboard file chosen with the native open dialog.
/// Returns `None` when the dialog is cancelled.
#[tauri::command]
pub async fn import_dashboard(app: AppHandle) -> CommandResult<Option<Dashboard>> {
    let path = app
        .dialog()
        .file()
        .set_title("Import dashboard")
        .add_filter("Quay dashboard", &["json"])
        .blocking_pick_file();
    let Some(path) = path else {
        return Ok(None);
    };
    let path = path.into_path().map_err(|e| CommandError::Invalid(format!("Couldn't use that file: {e}")))?;
    let dashboard = tauri::async_runtime::spawn_blocking(move || read_dashboard_file(&path))
        .await
        .map_err(|_| CommandError::Storage("task failed".into()))?
        .map_err(|e| CommandError::Invalid(e.to_string()))?;
    Ok(Some(dashboard))
}

#[cfg(test)]
mod tests {
    use super::*;
    use quay_core::dashboard::PanelKind;

    fn temp_path(name: &str) -> PathBuf {
        std::env::temp_dir().join(format!("quay-{}-{name}", std::process::id()))
    }

    #[test]
    fn reads_a_valid_file_and_rejects_a_large_one() {
        let path = temp_path("valid.quay-dashboard.json");
        let json = r##"{
            "format": "quay-dashboard",
            "version": 1,
            "dashboard": {
                "id": "old",
                "name": "Imported",
                "panels": [{
                    "id": "p",
                    "title": "Notes",
                    "accent": "#c48a1c",
                    "width": "full",
                    "tall": false,
                    "kind": { "type": "notes", "text": "Hi" }
                }]
            }
        }"##;
        fs::write(&path, json).unwrap();
        let dashboard = read_dashboard_file(&path).unwrap();
        assert_eq!(dashboard.name, "Imported");
        assert_eq!(dashboard.panels[0].height, None);
        assert!(matches!(dashboard.panels[0].kind, PanelKind::Notes { .. }));
        fs::remove_file(&path).unwrap();

        let big = temp_path("big.quay-dashboard.json");
        fs::write(&big, vec![b' '; DASHBOARD_FILE_MAX_BYTES + 1]).unwrap();
        assert_eq!(read_dashboard_file(&big), Err(DashboardShareError::TooLarge));
        fs::remove_file(&big).unwrap();
    }

    #[test]
    fn adds_the_dashboard_extension_when_missing() {
        assert_eq!(
            with_json_extension(PathBuf::from("/tmp/desk")),
            PathBuf::from("/tmp/desk.quay-dashboard.json")
        );
        assert_eq!(with_json_extension(PathBuf::from("/tmp/desk.json")), PathBuf::from("/tmp/desk.json"));
    }
}
