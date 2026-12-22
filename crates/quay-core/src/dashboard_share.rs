//! Exporting and importing a dashboard as a portable JSON file.
//!
//! Exports carry a format name and version so imports can reject files they
//! don't understand. Account-specific settings such as Google Tasks list ids
//! are removed, and imports get fresh ids so they never collide with an
//! existing dashboard.

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::dashboard::{
    Dashboard, PANEL_ROWS_MAX, Panel, PanelKind, clamp_panel_height, normalise_dashboard_icon,
};

pub const DASHBOARD_EXPORT_FORMAT: &str = "quay-dashboard";
pub const DASHBOARD_EXPORT_VERSION: u32 = 1;
/// Largest dashboard file accepted, in bytes (256 KB).
pub const DASHBOARD_FILE_MAX_BYTES: usize = 256 * 1024;

const TASKS_LIST_ID_OMITTED: &str = "Google Tasks list ids";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DashboardExport {
    format: String,
    version: u32,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    omitted: Vec<String>,
    dashboard: Dashboard,
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum DashboardShareError {
    #[error("The file is too large (maximum 256 KB)")]
    TooLarge,
    #[error("Not a Quay dashboard file")]
    WrongFormat,
    #[error("This dashboard file uses version {0}, which this version of Quay can't open")]
    UnsupportedVersion(u32),
    #[error("Invalid dashboard file: {0}")]
    Invalid(String),
}

/// A safe default file name for the save dialog.
#[must_use]
pub fn dashboard_file_name(name: &str) -> String {
    let cleaned: String = name
        .trim()
        .chars()
        .map(|c| {
            if c.is_control() || matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') {
                '-'
            } else {
                c
            }
        })
        .collect();
    let stem = cleaned.trim_matches(|c: char| c == '.' || c.is_whitespace());
    let stem = if stem.is_empty() { "dashboard" } else { stem };
    format!("{stem}.quay-dashboard.json")
}

fn sanitize_for_export(dashboard: &Dashboard) -> (Dashboard, Vec<String>) {
    let mut out = dashboard.clone();
    let mut omitted = Vec::new();
    let mut dropped_list_id = false;
    for panel in &mut out.panels {
        if let PanelKind::Tasks { list_id } = &mut panel.kind
            && list_id.is_some()
        {
            *list_id = None;
            dropped_list_id = true;
        }
    }
    if dropped_list_id {
        omitted.push(TASKS_LIST_ID_OMITTED.to_owned());
    }
    (out, omitted)
}

/// Serialises a dashboard for sharing, omitting account-specific details.
#[must_use]
pub fn export_dashboard_json(dashboard: &Dashboard) -> String {
    let (dashboard, omitted) = sanitize_for_export(dashboard);
    let envelope = DashboardExport {
        format: DASHBOARD_EXPORT_FORMAT.to_owned(),
        version: DASHBOARD_EXPORT_VERSION,
        omitted,
        dashboard,
    };
    let mut json = serde_json::to_string_pretty(&envelope).unwrap_or_else(|_| "{}".to_owned());
    json.push('\n');
    json
}

fn new_id(prefix: &str) -> String {
    format!("{prefix}-{}", Uuid::new_v4())
}

fn clamp_rows(rows: u32) -> u32 {
    rows.clamp(1, PANEL_ROWS_MAX)
}

fn validate_panel(panel: &mut Panel) {
    panel.id = new_id("panel");
    panel.rows = clamp_rows(panel.rows);
    panel.height = panel.height.map(clamp_panel_height);
    if let PanelKind::Tasks { list_id } = &mut panel.kind {
        *list_id = None;
    }
}

/// Parses and validates an exported dashboard, assigning fresh ids.
///
/// Unknown fields are ignored by serde, while unknown panel kinds, a wrong
/// format or version, absurdly large files and malformed JSON are rejected.
pub fn parse_dashboard_export(bytes: &[u8]) -> Result<Dashboard, DashboardShareError> {
    if bytes.len() > DASHBOARD_FILE_MAX_BYTES {
        return Err(DashboardShareError::TooLarge);
    }
    let envelope: DashboardExport =
        serde_json::from_slice(bytes).map_err(|e| DashboardShareError::Invalid(e.to_string()))?;
    if envelope.format != DASHBOARD_EXPORT_FORMAT {
        return Err(DashboardShareError::WrongFormat);
    }
    if envelope.version != DASHBOARD_EXPORT_VERSION {
        return Err(DashboardShareError::UnsupportedVersion(envelope.version));
    }
    let mut dashboard = envelope.dashboard;
    dashboard.id = new_id("dash");
    dashboard.icon = normalise_dashboard_icon(&dashboard.icon).to_owned();
    let trimmed = dashboard.name.trim();
    dashboard.name = if trimmed.is_empty() { "Imported dashboard".to_owned() } else { trimmed.to_owned() };
    for panel in &mut dashboard.panels {
        validate_panel(panel);
        let title = panel.title.trim();
        if title.is_empty() {
            panel.title = "Panel".to_owned();
        } else if title.len() != panel.title.len() {
            panel.title = title.to_owned();
        }
    }
    Ok(dashboard)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dashboard::{Dashboard, PANEL_HEIGHT_MIN, Panel, PanelKind, PanelWidth};
    use crate::filter::{MatchMode, PanelFilter, SortOrder, Source};

    fn tasks_dashboard() -> Dashboard {
        let filter = PanelFilter {
            source: Source::Jql("project = HAL".into()),
            match_mode: MatchMode::All,
            conditions: vec![],
            title_rules: vec![],
            sort: SortOrder::Updated,
        };
        Dashboard {
            id: "support".into(),
            name: "Support desk".into(),
            icon: "rocket".into(),
            panels: vec![
                Panel {
                    id: "list".into(),
                    title: "Tickets".into(),
                    accent: "#1d6b57".into(),
                    width: PanelWidth::Half,
                    tall: false,
                    rows: 10,
                    height: Some(320),
                    kind: PanelKind::Tickets { filter, compact: false },
                },
                Panel {
                    id: "tasks".into(),
                    title: "Tasks".into(),
                    accent: "#1d6b57".into(),
                    width: PanelWidth::Third,
                    tall: false,
                    rows: 10,
                    height: None,
                    kind: PanelKind::Tasks { list_id: Some("list-secret".into()) },
                },
            ],
        }
    }

    #[test]
    fn export_drops_tasks_list_ids_and_says_so() {
        let json = export_dashboard_json(&tasks_dashboard());
        assert!(!json.contains("list-secret"));
        assert!(!json.contains("listId"));
        assert!(json.contains("Google Tasks list ids"));
        assert!(json.contains("project = HAL"));
        let value: serde_json::Value = serde_json::from_str(&json).unwrap();
        assert_eq!(value["format"], DASHBOARD_EXPORT_FORMAT);
        assert_eq!(value["version"], DASHBOARD_EXPORT_VERSION);
        assert_eq!(value["omitted"][0], TASKS_LIST_ID_OMITTED);
    }

    #[test]
    fn import_regenerates_ids_and_clamps_sizes() {
        let mut dashboard = tasks_dashboard();
        dashboard.panels[0].rows = 500;
        dashboard.panels[0].height = Some(10);
        let mut json: serde_json::Value = serde_json::from_str(&export_dashboard_json(&dashboard)).unwrap();
        json["extraTopLevel"] = serde_json::json!("ignored");
        json["dashboard"]["panels"][0]["futureField"] = serde_json::json!(true);
        json["dashboard"]["panels"][1]["kind"]["listId"] = serde_json::json!("list-secret");
        let bytes = serde_json::to_vec(&json).unwrap();

        let imported = parse_dashboard_export(&bytes).unwrap();
        assert_ne!(imported.id, "support");
        assert_ne!(imported.panels[0].id, "list");
        assert_ne!(imported.panels[1].id, "tasks");
        assert_ne!(imported.panels[0].id, imported.panels[1].id);
        assert_eq!(imported.name, "Support desk");
        assert_eq!(imported.panels[0].rows, PANEL_ROWS_MAX);
        assert_eq!(imported.panels[0].height, Some(PANEL_HEIGHT_MIN));
        assert_eq!(imported.panels[1].kind, PanelKind::Tasks { list_id: None });
        let again = parse_dashboard_export(&bytes).unwrap();
        assert_ne!(again.id, imported.id);
        assert_ne!(again.panels[0].id, imported.panels[0].id);
    }

    #[test]
    fn import_rejects_bad_format_version_kind_and_oversized_files() {
        let base: serde_json::Value =
            serde_json::from_str(&export_dashboard_json(&tasks_dashboard())).unwrap();

        let mut wrong_format = base.clone();
        wrong_format["format"] = serde_json::json!("something-else");
        assert_eq!(
            parse_dashboard_export(serde_json::to_string(&wrong_format).unwrap().as_bytes()),
            Err(DashboardShareError::WrongFormat)
        );
        let mut future = base.clone();
        future["version"] = serde_json::json!(99);
        assert_eq!(
            parse_dashboard_export(serde_json::to_string(&future).unwrap().as_bytes()),
            Err(DashboardShareError::UnsupportedVersion(99))
        );
        let mut unknown_kind = base;
        unknown_kind["dashboard"]["panels"][0]["kind"] = serde_json::json!({ "type": "gantt" });
        assert!(matches!(
            parse_dashboard_export(serde_json::to_string(&unknown_kind).unwrap().as_bytes()),
            Err(DashboardShareError::Invalid(_))
        ));
        assert!(matches!(parse_dashboard_export(b"not json"), Err(DashboardShareError::Invalid(_))));
        let oversized = vec![b' '; DASHBOARD_FILE_MAX_BYTES + 1];
        assert_eq!(parse_dashboard_export(&oversized), Err(DashboardShareError::TooLarge));
    }

    #[test]
    fn default_file_name_is_safe() {
        assert_eq!(dashboard_file_name("Support desk"), "Support desk.quay-dashboard.json");
        assert_eq!(dashboard_file_name("  a/b:c  "), "a-b-c.quay-dashboard.json");
        assert_eq!(dashboard_file_name("   "), "dashboard.quay-dashboard.json");
    }

    #[test]
    fn export_and_import_carry_the_icon_and_accept_missing_or_unknown_ones() {
        let exported = export_dashboard_json(&tasks_dashboard());
        let value: serde_json::Value = serde_json::from_str(&exported).unwrap();
        assert_eq!(value["dashboard"]["icon"], "rocket");
        assert_eq!(parse_dashboard_export(exported.as_bytes()).unwrap().icon, "rocket");

        let mut missing = value.clone();
        missing["dashboard"].as_object_mut().unwrap().remove("icon");
        let bytes = serde_json::to_vec(&missing).unwrap();
        assert_eq!(parse_dashboard_export(&bytes).unwrap().icon, "grid");

        let mut unknown = value;
        unknown["dashboard"]["icon"] = serde_json::json!("gantt");
        let bytes = serde_json::to_vec(&unknown).unwrap();
        assert_eq!(parse_dashboard_export(&bytes).unwrap().icon, "grid");
    }
}
