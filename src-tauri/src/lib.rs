//! Quay's Tauri shell: wires commands, events and background tasks together.
#![forbid(unsafe_code)]

pub mod actions;
pub mod activity;
pub mod ai;
pub mod appearance;
pub mod commands;
pub mod dashboard_io;
pub mod error;
pub mod integrations;
pub mod jump_remote;
pub mod media;
pub mod navigation;
pub mod notifications;
pub mod panels;
pub mod space;
pub mod state;
pub mod supervisor;
pub mod sync;
pub mod tempo;
pub mod tempo_log;
pub mod ticket;
pub mod titlebar;
pub mod tray;

use std::time::Duration;

use tauri::Manager;
use tauri_specta::{Builder, ErrorHandlingMode, collect_commands, collect_events};

/// The single source of truth for the interface contract. `bindings.ts` is
/// generated from this, both on debug startup and by the `bindings` test.
#[must_use]
pub fn specta_builder() -> Builder<tauri::Wry> {
    Builder::<tauri::Wry>::new()
        .commands(collect_commands![
            commands::app_info,
            commands::connection,
            notifications::notification_settings,
            notifications::save_notification_settings,
            notifications::notification_counts,
            notifications::list_notifications,
            notifications::mark_notification_read,
            notifications::mark_all_notifications_read,
            notifications::notification_permission,
            notifications::open_notification_settings,
            notifications::send_test_notification,
            commands::connect_jira,
            commands::disconnect_jira,
            commands::tempo_connection,
            commands::connect_tempo,
            commands::disconnect_tempo,
            commands::tempo_week,
            commands::cached_tickets,
            commands::search_jump,
            jump_remote::search_jump_remote,
            commands::tempo_daily_target,
            commands::set_tempo_daily_target,
            commands::sync_status,
            commands::sync_now,
            commands::spaces,
            commands::space_count_statuses,
            commands::set_space_count_statuses,
            appearance::set_space_colour,
            appearance::reset_space_colour,
            appearance::space_logos,
            commands::dashboards,
            commands::save_dashboards,
            dashboard_io::export_dashboard,
            dashboard_io::import_dashboard,
            commands::panel_rows,
            commands::panel_jql,
            commands::ui_state,
            commands::set_ui_state,
            ticket::ticket,
            ticket::refresh_ticket,
            ticket::open_in_jira,
            ticket::open_external,
            ticket::ticket_transitions,
            ticket::ticket_priorities,
            ticket::assignable_users,
            ticket::reporter_users,
            ticket::transition_ticket,
            ticket::assign_ticket,
            ticket::set_ticket_priority,
            ticket::ticket_fields,
            ticket::label_suggestions,
            ticket::set_ticket_labels,
            ticket::set_ticket_resolution,
            ticket::set_ticket_components,
            ticket::set_ticket_fix_versions,
            ticket::set_ticket_due_date,
            ticket::set_ticket_reporter,
            ticket::set_ticket_participants,
            ticket::set_ticket_approvers,
            ticket::set_ticket_custom_field,
            ticket::add_comment,
            ticket::add_comment_adf,
            ticket::add_comment_with_images,
            space::space_tickets,
            space::space_issue_types,
            space::space_statuses,
            space::ticket_children,
            tempo_log::ticket_tempo,
            tempo_log::log_time,
            ai::ai_overview,
            ai::ai_save_settings,
            ai::ai_set_key,
            ai::ai_clear_key,
            ai::ai_models,
            ai::ai_go_usage,
            ai::ai_test_other,
            ai::ai_chatgpt_start,
            ai::ai_chatgpt_cancel,
            ai::ai_chatgpt_sign_out,
            ai::ai_ticket_state,
            ai::ai_set_ticket_override,
            ai::ai_summarize,
            ai::ai_tidy,
            ai::ai_tidy_tones,
            ai::ai_similar,
            ai::ai_timesheet_suggestions,
            ai::ai_cancel,
            actions::quick_actions,
            actions::save_quick_actions,
            actions::quick_action_statuses,
            actions::quick_action_people,
            actions::quick_action_priorities,
            actions::quick_action_resolutions,
            actions::quick_action_user_fields,
            actions::plan_quick_action,
            actions::run_quick_action,
            actions::undo_quick_action,
            integrations::github_connection,
            integrations::connect_github,
            integrations::disconnect_github,
            integrations::calendar_connection,
            integrations::connect_calendar,
            integrations::disconnect_calendar,
            integrations::google_connection,
            integrations::google_client_id,
            integrations::set_google_client_id,
            integrations::set_google_client_secret,
            integrations::google_sign_in,
            integrations::cancel_google_sign_in,
            integrations::disconnect_google,
            integrations::google_task_lists,
            integrations::google_tasks,
            integrations::set_task_completed,
            integrations::calendar_events,
            integrations::github_activity,
            activity::tracking_settings,
            activity::save_tracking_settings,
            activity::tracking_status,
            activity::set_tracking_recording,
            activity::request_activity_permission,
            activity::open_activity_settings,
            activity::activity_spans,
            activity::activity_rules,
            activity::add_activity_rule,
            activity::remove_activity_rule,
            activity::activity_recent_apps,
            activity::activity_recent_sites,
            activity::installed_browsers,
            activity::set_disabled_browsers,
            activity::set_read_browser_sites,
            activity::set_read_chromium_history,
            activity::set_activity_context,
            activity::clear_activity_context,
            activity::delete_activity_day,
            tray::tray_activity,
            tray::tray_available,
            tray::keep_running,
            tray::set_keep_running,
            tray::set_tracking_mode,
            tray::tray_popover_ready,
            tray::open_main_window,
            tray::hide_tray_popover,
            tray::quit_app,
            titlebar::title_bar,
            titlebar::set_title_bar_style,
            titlebar::title_bar_click,
            titlebar::title_bar_scheme,
            titlebar::restart_app,
        ])
        .events(collect_events![
            sync::SyncStatus,
            sync::CacheChanged,
            ai::AiStream,
            notifications::NotificationsChanged,
            notifications::NotificationSettingsChanged,
            notifications::NotificationClicked,
            activity::TrackingStatusChanged,
            tray::TrayPopoverShown,
            tray::TrayPopoverHidden,
            titlebar::TitleBar
        ])
        // Commands resolve to `{ status: "ok", data } | { status: "error", error: CommandError }`.
        .error_handling(ErrorHandlingMode::Result)
        .constant("PANEL_ROWS_DEFAULT", quay_core::dashboard::PANEL_ROWS_DEFAULT)
        .constant("PANEL_ROWS_SENSIBLE", quay_core::dashboard::PANEL_ROWS_SENSIBLE)
        .constant("PANEL_ROWS_MAX", quay_core::dashboard::PANEL_ROWS_MAX)
        .constant("TEMPO_DAILY_TARGET_DEFAULT", quay_core::tempo::TEMPO_DAILY_TARGET_DEFAULT)
        .constant("OPENCODE_KEY_URL", ai::OPENCODE_KEY_URL)
        .typ::<quay_core::Issue>()
        .typ::<quay_core::Attachment>()
        .typ::<quay_core::Comment>()
        .typ::<quay_core::ChangelogEntry>()
        .typ::<quay_core::Worklog>()
        .typ::<quay_core::tempo::TempoEntry>()
        .typ::<quay_core::tempo::TempoDay>()
        .typ::<quay_core::tempo::TempoWeek>()
        .typ::<quay_ai::features::SummaryContent>()
        .typ::<quay_ai::features::SummaryAction>()
        .typ::<quay_ai::features::SimilarStrength>()
        .typ::<quay_ai::TidyTone>()
        .typ::<quay_ai::ProviderKind>()
        .typ::<quay_ai::AiSettings>()
        .typ::<quay_ai::PrivacySettings>()
        .typ::<quay_ai::OtherProviderSettings>()
        .typ::<quay_ai::settings::RunMode>()
        .typ::<quay_ai::SimilarScope>()
        .typ::<quay_ai::privacy::SensitiveLocation>()
        .typ::<quay_core::ActivityRule>()
        .typ::<quay_core::ActivityRuleDraft>()
        .typ::<quay_core::ActivitySpan>()
        .typ::<quay_core::RecentActivityApp>()
        .typ::<quay_core::ExternalItem>()
        .typ::<quay_core::GoogleTask>()
        .typ::<quay_core::GoogleTaskList>()
        .typ::<integrations::GitHubConnection>()
        .typ::<integrations::CalendarConnection>()
        .typ::<integrations::GoogleConnection>()
        // Timestamps are epoch milliseconds, well inside a JS number's exact range.
        .dangerously_cast_bigints_to_number()
        // One shape per type: Option<T> is `T | null` both ways.
        .disable_serde_phases()
}

pub const BINDINGS_PATH: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../src/bindings.ts");

/// Writes `src/bindings.ts`.
pub fn export_bindings(builder: &Builder<tauri::Wry>) -> Result<(), String> {
    builder
        .export(
            specta_typescript::Typescript::default()
                .header("// Generated by tauri-specta from src-tauri. Do not edit.\n/* eslint-disable */"),
            BINDINGS_PATH,
        )
        .map_err(|e| e.to_string())
}

/// Runs the normal quit on SIGTERM, SIGINT or SIGHUP (session end, `kill`,
/// Ctrl+C), so shutdown still restores what Quay changed, such as the Linux
/// accessibility flag, and saves the open activity span. Without this the
/// default action kills the process and nothing is restored until the next
/// start. A second signal exits at once in case shutdown is stuck.
#[cfg(unix)]
fn quit_on_signals(app: tauri::AppHandle) {
    use tokio::signal::unix::{SignalKind, signal};
    tauri::async_runtime::spawn(async move {
        let (Ok(mut term), Ok(mut int), Ok(mut hup)) =
            (signal(SignalKind::terminate()), signal(SignalKind::interrupt()), signal(SignalKind::hangup()))
        else {
            tracing::warn!("could not listen for quit signals");
            return;
        };
        let mut quitting = false;
        loop {
            tokio::select! {
                _ = term.recv() => {}
                _ = int.recv() => {}
                _ = hup.recv() => {}
            }
            if quitting {
                std::process::exit(1);
            }
            quitting = true;
            tracing::info!("quit signal received; shutting down");
            app.exit(0);
        }
    });
}

pub fn run() {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info,quay=debug")),
        )
        .init();

    let builder = specta_builder();

    #[cfg(debug_assertions)]
    if let Err(e) = export_bindings(&builder) {
        tracing::error!("failed to export bindings: {e}");
    }

    quay_platform::text_input::disable_automatic_text_changes();
    let app = tauri::Builder::default();
    // Launching Quay again shows the running copy instead of starting a second
    // one on the same data. First, so the second copy exits before it opens
    // anything. macOS already does this itself.
    #[cfg(target_os = "linux")]
    let app = app.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
        let handle = app.clone();
        if let Err(error) = app.run_on_main_thread(move || tray::show_main_window(&handle)) {
            tracing::warn!("could not show the running window: {error}");
        }
    }));
    let app = app
        .plugin(navigation::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .register_asynchronous_uri_scheme_protocol("quay-media", |ctx, request, responder| {
            let app = ctx.app_handle().clone();
            tauri::async_runtime::spawn(async move {
                let response = media::handle_request(&app, request).await;
                responder.respond(response);
            });
        })
        .invoke_handler(builder.invoke_handler())
        .setup(move |app| {
            builder.mount_events(app)?;
            let tauri::async_runtime::RuntimeHandle::Tokio(handle) = tauri::async_runtime::handle();
            let supervisor = supervisor::Supervisor::new(handle);

            let dir = app.path().app_data_dir()?;
            std::fs::create_dir_all(&dir)?;
            let store = quay_store::Store::open(&dir.join("quay.db"))?;
            let keep_running = tray::load_keep_running(&store);
            let title_bar_style = titlebar::load_style(&store);
            let media_dir = app.path().app_cache_dir()?.join("attachments");
            app.manage(std::sync::Arc::new(media::MediaCache::new(media_dir)));
            // Dev builds keep tokens in an owner-only file: their keychain
            // access would reset on every rebuild. Release builds use the keychain.
            let secrets = if cfg!(debug_assertions) {
                quay_platform::Secrets::with_dev_file("default", dir.join("dev-secrets.json"))
            } else {
                quay_platform::Secrets::new("default")
            };
            let state = state::AppState::new(store, secrets, supervisor.clone());
            ticket::remember_app(app.handle().clone());
            app.manage(supervisor);
            app.manage(tray::TrayState::new(keep_running));
            app.manage(titlebar::TitleBarState::new(title_bar_style));
            app.manage(state);
            {
                let state = app.state::<state::AppState>();
                state.notifications.use_system_notifier();
                notifications::install_click_handler(app.handle().clone(), state.notifications.clone());
                state.tracking.activate_from_saved(app.handle());
            }
            if let Err(error) = tray::setup(app.handle()) {
                tracing::warn!("could not set up the tray icon: {error}");
            }
            #[cfg(unix)]
            quit_on_signals(app.handle().clone());
            #[cfg(target_os = "linux")]
            titlebar::apply_to_main_window(app.handle(), title_bar_style);

            // Resume the saved session without blocking the window.
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let state = handle.state::<state::AppState>();
                if let Err(e) = state.resume(&handle).await {
                    tracing::warn!("could not resume the Jira session: {e}");
                }
                state.resume_integrations(&handle).await;
            });
            Ok(())
        })
        .build(tauri::generate_context!());

    let app = match app {
        Ok(app) => app,
        Err(e) => {
            tracing::error!("failed to start: {e}");
            std::process::exit(1);
        }
    };

    app.run(|handle, event| match event {
        tauri::RunEvent::Exit => {
            let sup = handle.state::<supervisor::Supervisor>().inner().clone();
            tauri::async_runtime::block_on(sup.shutdown(Duration::from_secs(3)));
        }
        #[cfg(target_os = "macos")]
        tauri::RunEvent::Reopen { .. } => tray::show_main_window(handle),
        _ => {}
    });
}

#[cfg(test)]
mod tests {
    /// Regenerates the bindings. CI fails if the result differs from the
    /// committed file, so the contract can't drift silently.
    #[test]
    fn bindings() {
        if let Err(e) = super::export_bindings(&super::specta_builder()) {
            panic!("export failed: {e}");
        }
    }
}
