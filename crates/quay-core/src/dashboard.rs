//! Dashboards: an ordered list of panels on a 12-column grid.

use serde::{Deserialize, Serialize};
use specta::Type;

use crate::filter::{
    AssigneeIs, Condition, MatchMode, PanelFilter, Party, SortOrder, Source, TitleAction, TitleMatch,
    TitleRule,
};
use crate::model::StatusCategory;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct Dashboard {
    pub id: String,
    pub name: String,
    /// Outlined icon name. Older dashboards without one use `grid`;
    /// unknown names also fall back to `grid`.
    #[serde(default = "default_dashboard_icon")]
    pub icon: String,
    pub panels: Vec<Panel>,
}

/// The icon dashboards use until the user picks another one.
pub const DASHBOARD_ICON_DEFAULT: &str = "grid";

/// Icon names accepted for dashboards. Keep in sync with
/// `DASHBOARD_ICONS` in `src/dashboard/icons.ts`.
pub const DASHBOARD_ICONS: &[&str] = &[
    "grid",
    "inbox",
    "flag",
    "star",
    "bolt",
    "chart",
    "list",
    "users",
    "briefcase",
    "wrench",
    "bug",
    "rocket",
    "calendar",
    "clock",
    "folder",
    "tag",
    "heart",
    "shield",
    "globe",
    "code",
    "headset",
    "home",
    "layers",
    "target",
];

fn default_dashboard_icon() -> String {
    DASHBOARD_ICON_DEFAULT.to_owned()
}

/// Returns a known icon name, or `grid` for anything else.
#[must_use]
pub fn normalise_dashboard_icon(icon: &str) -> &'static str {
    DASHBOARD_ICONS.iter().copied().find(|known| *known == icon).unwrap_or(DASHBOARD_ICON_DEFAULT)
}

/// Rows a ticket panel shows unless the user changes it.
pub const PANEL_ROWS_DEFAULT: u32 = 10;
/// Above this, the editor warns that loading can be slow.
pub const PANEL_ROWS_SENSIBLE: u32 = 25;
/// The most rows a ticket panel can show.
pub const PANEL_ROWS_MAX: u32 = 50;

/// Fixed panel height in pixels: minimum, maximum and snap step.
pub const PANEL_HEIGHT_MIN: u32 = 160;
pub const PANEL_HEIGHT_MAX: u32 = 1200;
pub const PANEL_HEIGHT_STEP: u32 = 40;

/// Clamps a fixed height to the allowed range and snaps it to the step.
#[must_use]
pub fn clamp_panel_height(height: u32) -> u32 {
    let clamped = height.clamp(PANEL_HEIGHT_MIN, PANEL_HEIGHT_MAX);
    let steps = (clamped + PANEL_HEIGHT_STEP / 2) / PANEL_HEIGHT_STEP;
    (steps * PANEL_HEIGHT_STEP).clamp(PANEL_HEIGHT_MIN, PANEL_HEIGHT_MAX)
}

fn default_rows() -> u32 {
    PANEL_ROWS_DEFAULT
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct Panel {
    pub id: String,
    pub title: String,
    /// Hex colour that tints the panel header.
    pub accent: String,
    pub width: PanelWidth,
    /// Legacy flag from before panels could be resized freely. Kept so old
    /// saved dashboards still deserialize; new resizes set it to false.
    pub tall: bool,
    /// Ticket rows shown, 1 to `PANEL_ROWS_MAX`. Also bounds how much the
    /// panel syncs, so more rows means more requests to Jira.
    #[serde(default = "default_rows")]
    pub rows: u32,
    /// Fixed height in pixels, snapped to `PANEL_HEIGHT_STEP`. `None` fits
    /// the panel's content, as before.
    #[serde(default)]
    pub height: Option<u32>,
    pub kind: PanelKind,
}

impl Panel {
    /// `rows`, clamped to the allowed range.
    #[must_use]
    pub fn row_limit(&self) -> u32 {
        self.rows.clamp(1, PANEL_ROWS_MAX)
    }

    /// How many issues to sync for this panel. Conditions run locally after
    /// the sync, so it fetches a margin beyond the rows it shows.
    #[must_use]
    pub fn sync_depth(&self) -> usize {
        usize::try_from(self.row_limit()).unwrap_or(10).saturating_mul(4).clamp(40, 200)
    }
}

/// Width on the 12-column grid.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum PanelWidth {
    Third,
    Half,
    TwoThirds,
    Full,
}

impl PanelWidth {
    #[must_use]
    pub fn columns(self) -> u8 {
        match self {
            Self::Third => 4,
            Self::Half => 6,
            Self::TwoThirds => 8,
            Self::Full => 12,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase", tag = "type")]
pub enum PanelKind {
    Tickets {
        filter: PanelFilter,
        /// Stacked rows (key and age on top, title below) for narrow panels.
        compact: bool,
    },
    TempoToday,
    TempoWeek,
    Calendar,
    Notes {
        text: String,
    },
    /// Google Tasks list. No list id shows the user's first list.
    Tasks {
        #[serde(rename = "listId", default, skip_serializing_if = "Option::is_none")]
        list_id: Option<String>,
    },
}

impl Dashboard {
    /// Every ticket filter on the dashboard.
    pub fn filters(&self) -> impl Iterator<Item = &PanelFilter> {
        self.ticket_panels().map(|(_, f)| f)
    }

    /// Ticket panels with their filters.
    pub fn ticket_panels(&self) -> impl Iterator<Item = (&Panel, &PanelFilter)> {
        self.panels.iter().filter_map(|p| match &p.kind {
            PanelKind::Tickets { filter, .. } => Some((p, filter)),
            _ => None,
        })
    }

    /// The dashboard a new install starts with. Every Space, no client names.
    #[must_use]
    pub fn starter() -> Self {
        let not_done = Condition::StatusCategory { negate: true, category: StatusCategory::Done };
        let all = Source::Spaces(Vec::new());
        let tickets = |id: &str, title: &str, accent: &str, width, tall, compact, filter| Panel {
            id: id.into(),
            title: title.into(),
            accent: accent.into(),
            width,
            tall,
            rows: PANEL_ROWS_DEFAULT,
            height: None,
            kind: PanelKind::Tickets { filter, compact },
        };
        Self {
            id: "support".into(),
            name: "Support desk".into(),
            icon: DASHBOARD_ICON_DEFAULT.into(),
            panels: vec![
                tickets(
                    "client-replied",
                    "Client replied",
                    "#e4572e",
                    PanelWidth::TwoThirds,
                    true,
                    false,
                    PanelFilter {
                        source: all.clone(),
                        match_mode: MatchMode::All,
                        conditions: vec![
                            Condition::LastPublicReply { negate: false, from: Party::Client },
                            not_done.clone(),
                            Condition::UpdatedWithin { days: 14 },
                        ],
                        title_rules: vec![TitleRule {
                            action: TitleAction::Prioritise,
                            matcher: TitleMatch::Contains,
                            pattern: "URGENT".into(),
                        }],
                        sort: SortOrder::LatestClientReply,
                    },
                ),
                Panel {
                    id: "tempo-today".into(),
                    title: "Today in Tempo".into(),
                    accent: "#1d6b57".into(),
                    width: PanelWidth::Third,
                    tall: false,
                    rows: PANEL_ROWS_DEFAULT,
                    height: None,
                    kind: PanelKind::TempoToday,
                },
                tickets(
                    "unassigned",
                    "New and unassigned",
                    "#8a6d3b",
                    PanelWidth::Third,
                    false,
                    true,
                    PanelFilter {
                        source: all.clone(),
                        match_mode: MatchMode::All,
                        conditions: vec![
                            Condition::Assignee { is: AssigneeIs::Unassigned },
                            not_done.clone(),
                            Condition::UpdatedWithin { days: 7 },
                        ],
                        title_rules: vec![],
                        sort: SortOrder::Updated,
                    },
                ),
                tickets(
                    "waiting-on-client",
                    "Waiting on client for 3+ days",
                    "#5d6671",
                    PanelWidth::TwoThirds,
                    false,
                    false,
                    PanelFilter {
                        source: all,
                        match_mode: MatchMode::All,
                        conditions: vec![
                            Condition::LastPublicReply { negate: false, from: Party::Team },
                            Condition::QuietFor { days: 3 },
                            not_done,
                            Condition::UpdatedWithin { days: 60 },
                        ],
                        title_rules: vec![],
                        sort: SortOrder::OldestFirst,
                    },
                ),
                Panel {
                    id: "notes".into(),
                    title: "Notes".into(),
                    accent: "#c48a1c".into(),
                    width: PanelWidth::Third,
                    tall: false,
                    rows: PANEL_ROWS_DEFAULT,
                    height: None,
                    kind: PanelKind::Notes { text: String::new() },
                },
            ],
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn starter_round_trips_and_has_bounded_queries() {
        let d = Dashboard::starter();
        let json = serde_json::to_string(&d).unwrap_or_default();
        let back: Dashboard = serde_json::from_str(&json).unwrap_or_else(|_| Dashboard::starter());
        assert_eq!(back, d);
        // Every starter query is bounded by time, so a first sync of a big
        // site doesn't pull its whole history.
        for f in d.filters() {
            assert!(f.narrowing_jql().contains("updated >= -"), "{}", f.narrowing_jql());
        }
        assert_eq!(d.filters().count(), 3);
    }

    #[test]
    fn rows_default_clamp_and_drive_sync_depth() {
        // Dashboards saved before `rows` existed load with the default.
        let mut d = Dashboard::starter();
        let mut v = serde_json::to_value(&d).unwrap_or_default();
        if let Some(panels) = v["panels"].as_array_mut() {
            for p in panels {
                if let Some(o) = p.as_object_mut() {
                    o.remove("rows");
                }
            }
        }
        let old: Dashboard = serde_json::from_value(v).unwrap_or_else(|_| Dashboard {
            id: String::new(),
            name: String::new(),
            icon: default_dashboard_icon(),
            panels: vec![],
        });
        assert!(old.panels.iter().all(|p| p.rows == PANEL_ROWS_DEFAULT));

        let p = &mut d.panels[0];
        p.rows = 0;
        assert_eq!(p.row_limit(), 1);
        p.rows = 500;
        assert_eq!(p.row_limit(), PANEL_ROWS_MAX);
        assert_eq!(p.sync_depth(), 200);
        p.rows = 10;
        assert_eq!(p.sync_depth(), 40);
        p.rows = 25;
        assert_eq!(p.sync_depth(), 100);
    }

    #[test]
    fn old_saved_dashboard_json_still_loads_with_tasks_added() {
        // A dashboard saved before Tasks panels existed.
        let old = serde_json::json!({
            "id": "support",
            "name": "Support desk",
            "panels": [
                {
                    "id": "tempo-today",
                    "title": "Today in Tempo",
                    "accent": "#1d6b57",
                    "width": "third",
                    "tall": false,
                    "rows": 10,
                    "kind": { "type": "tempoToday" }
                },
                {
                    "id": "notes",
                    "title": "Notes",
                    "accent": "#c48a1c",
                    "width": "third",
                    "tall": false,
                    "rows": 10,
                    "kind": { "type": "notes", "text": "Remember the depot" }
                }
            ]
        });
        let dashboard: Dashboard = serde_json::from_value(old).unwrap();
        assert_eq!(dashboard.panels.len(), 2);
        assert_eq!(dashboard.panels[0].kind, PanelKind::TempoToday);
        assert_eq!(dashboard.panels[1].rows, PANEL_ROWS_DEFAULT);

        let tasks = serde_json::json!({
            "id": "tasks",
            "title": "Tasks",
            "accent": "#1d6b57",
            "width": "third",
            "tall": false,
            "kind": { "type": "tasks", "listId": "list-1" }
        });
        let panel: Panel = serde_json::from_value(tasks).unwrap();
        assert_eq!(panel.kind, PanelKind::Tasks { list_id: Some("list-1".into()) });
        let no_list: Panel = serde_json::from_value(serde_json::json!({
            "id": "tasks-2",
            "title": "Tasks",
            "accent": "#1d6b57",
            "width": "third",
            "tall": false,
            "kind": { "type": "tasks" }
        }))
        .unwrap();
        assert_eq!(no_list.kind, PanelKind::Tasks { list_id: None });
        let round: Dashboard = serde_json::from_str(&serde_json::to_string(&dashboard).unwrap()).unwrap();
        assert_eq!(round, dashboard);
    }

    #[test]
    fn widths_map_to_columns() {
        assert_eq!(PanelWidth::Third.columns() + PanelWidth::TwoThirds.columns(), 12);
        assert_eq!(PanelWidth::Half.columns() * 2, PanelWidth::Full.columns());
    }

    #[test]
    fn old_dashboards_without_height_load_as_fit_content() {
        let old = serde_json::json!({
            "id": "support",
            "name": "Support desk",
            "panels": [{
                "id": "notes",
                "title": "Notes",
                "accent": "#c48a1c",
                "width": "third",
                "tall": false,
                "kind": { "type": "notes", "text": "Hello" }
            }]
        });
        let dashboard: Dashboard = serde_json::from_value(old).unwrap();
        assert_eq!(dashboard.panels[0].height, None);

        let resized = serde_json::json!({
            "id": "support",
            "name": "Support desk",
            "panels": [{
                "id": "notes",
                "title": "Notes",
                "accent": "#c48a1c",
                "width": "third",
                "tall": false,
                "height": 400,
                "kind": { "type": "notes", "text": "Hello" }
            }]
        });
        let dashboard: Dashboard = serde_json::from_value(resized).unwrap();
        assert_eq!(dashboard.panels[0].height, Some(400));
    }

    #[test]
    fn heights_clamp_and_snap_to_the_step() {
        assert_eq!(clamp_panel_height(0), PANEL_HEIGHT_MIN);
        assert_eq!(clamp_panel_height(159), PANEL_HEIGHT_MIN);
        assert_eq!(clamp_panel_height(160), 160);
        assert_eq!(clamp_panel_height(179), 160);
        assert_eq!(clamp_panel_height(180), 200);
        assert_eq!(clamp_panel_height(9999), PANEL_HEIGHT_MAX);
    }

    #[test]
    fn icon_defaults_to_grid_and_unknown_names_fall_back() {
        let old = serde_json::json!({
            "id": "support",
            "name": "Support desk",
            "panels": []
        });
        let dashboard: Dashboard = serde_json::from_value(old).unwrap();
        assert_eq!(dashboard.icon, "grid");

        let mut value = serde_json::to_value(Dashboard::starter()).unwrap();
        value["icon"] = serde_json::json!("rocket");
        let chosen: Dashboard = serde_json::from_value(value).unwrap();
        assert_eq!(chosen.icon, "rocket");
        assert_eq!(normalise_dashboard_icon("rocket"), "rocket");
        assert_eq!(normalise_dashboard_icon("not-an-icon"), "grid");
        assert_eq!(normalise_dashboard_icon(""), "grid");
        assert_eq!(DASHBOARD_ICONS.len(), 24);
        assert!(DASHBOARD_ICONS.contains(&DASHBOARD_ICON_DEFAULT));
    }
}
