//! Tauri application library entry point.
//!
//! Command implementations are organized in the `commands` module,
//! project/session logic in `project`, and shared types in `types`.

mod assistant_history;
mod bindings;
mod client_score_input;
mod client_score_view;
#[cfg(all(feature = "native-client-fixture", target_os = "macos"))]
mod native_client_entry_fixture;
mod project_media_view;
#[cfg(all(feature = "native-client-fixture", target_os = "macos"))]
pub use native_client_entry_fixture::run as run_native_client_entry_fixture;
mod commands;
mod controller_mapping;
mod creation_console;
mod creation_data;
mod dns;
mod events;
mod file_drag;
mod gateway;
mod github_auth;
mod https;
mod lan_discovery;
mod model;
#[cfg(target_os = "macos")]
mod native_locale;
mod notification_plugin;
mod open_panel;
mod participation_client;
mod participation_host;
mod performer;
mod process_activity;
mod project;
mod recording;
#[cfg(target_os = "macos")]
mod sidebar_trackpad;
mod supercollider_open;
#[cfg(test)]
pub(crate) mod test_support;
#[cfg(any(test, all(feature = "native-client-fixture", target_os = "macos")))]
#[path = "test_support/timing.rs"]
mod test_timing;
mod types;

pub use project::audio::STANDARD_SAMPLE_RATES;
pub use project::bundle::{pack_saved_project, PackError, PackErrorCode, PackResult};
pub use project::controlled_checks::{
    run_controlled_check, ControlledCheckContext, ControlledCheckOptions, ControlledCheckReport,
    ControlledCheckStatus,
};
#[cfg(feature = "blank-template-export")]
pub use project::creation::export_blank_template;
pub use project::creation::{init_blank_project, BlankProject, NewProjectOptions};
pub use project::creation::{
    list_cli_pending_media, submit_media_integration, MediaIntegrationPlan, Protection,
};
pub use project::diagnostics::{
    diagnose_project, DiagnosticCheck, DiagnosticInput, DiagnosticIssue, DiagnosticProject,
    DiagnosticReport, DiagnosticSeverity, DiagnosticStatus,
};
pub use project::runtime_gate::{default_gate_path, OwnedRuntimeGroup, RuntimeLease};
pub use types::AudioMode;
mod window;

use std::collections::HashSet;
use tauri::{Manager, RunEvent, WindowEvent};
use tauri_specta::Event as _;

/// Application entry point. Sets up all plugins and initializes the app.
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // SAFETY: The app has not started workers or used Git yet.
    let git_timeouts = unsafe { project::creation::github_git::configure_github_git_timeouts() };
    let builder = bindings::generate_bindings();

    // Export TypeScript bindings in debug builds
    #[cfg(debug_assertions)]
    bindings::export_ts_bindings();

    // Build with common plugins
    let mut app_builder = tauri::Builder::default();
    #[cfg(target_os = "macos")]
    {
        app_builder =
            app_builder.manage(crate::commands::materials::PendingAudioRequest::default());
    }

    // Single instance plugin must be registered FIRST
    // When user tries to open a second instance, focus the existing window instead
    #[cfg(desktop)]
    {
        app_builder = app_builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.set_focus();
                let _ = window.unminimize();
            }
        }));
    }

    // Window state plugin - saves/restores window position and size
    #[cfg(desktop)]
    {
        app_builder = app_builder.plugin(
            tauri_plugin_window_state::Builder::new()
                // #51: VISIBLE excluded — the plugin's restore path would
                // show the window itself, bypassing the hidden-create
                // reveal gate (the theme-gated first frame).
                .with_state_flags(crate::window::persisted_state_flags())
                // v1.5.0 (#129): the projection window places itself on
                // the App's current monitor at EVERY open; cross-launch
                // geometry persistence is out of scope (spec #128) and a
                // restored stale position would fight that placement.
                // The console also centers on every open. The help center
                // stays tracked (its size/position persisting is documented behavior).
                .with_denylist(&["projection", crate::creation_console::LABEL])
                .with_filter(|label| !crate::performer::is_performer_label(label))
                .build(),
        );
    }

    // Updater plugin — check-only since v1.4.3 (#121): the app queries
    // latest.json and points at Releases; it never downloads, installs,
    // or relaunches (the plugin's built-in dialog stays off).
    #[cfg(desktop)]
    {
        app_builder = app_builder.plugin(tauri_plugin_updater::Builder::new().build());
    }

    app_builder = app_builder
        .plugin(notification_plugin::init())
        .manage(crate::project::session::SessionManager::default())
        .manage(crate::project::merge_runtime::MergeRuntimeState::default())
        .manage(crate::recording::RecordingManager::default())
        .manage(crate::window::WindowManager::default())
        .manage(crate::creation_console::ConsoleWindow::default())
        .manage(crate::performer::VisibilityIntent::default())
        .manage(crate::participation_client::ClientCoordinator::default())
        .manage(crate::lan_discovery::LanDiscovery::default())
        .manage(crate::client_score_view::ClientScoreView::default())
        .manage(crate::project_media_view::ProjectMediaViews::default())
        .manage(crate::controller_mapping::ControllerMappings::default())
        .manage(crate::commands::preferences::PreferencesCache::default())
        .manage(crate::assistant_history::AssistantHistoryStore::default())
        .manage(crate::model::ModelService::new(
            crate::model::KeychainCredentials,
        ))
        .manage(crate::commands::bundle::PendingBundleOpens::default())
        .manage(crate::commands::creation::CreationState::default())
        .manage(crate::commands::controlled_checks::ControlledCheckState::default())
        .manage(crate::github_auth::GithubAuth::new())
        .manage(crate::commands::github_sync::GithubSync::default())
        .plugin({
            #[allow(unused_mut)]
            let mut targets = vec![
                // Always log to stdout for development
                tauri_plugin_log::Target::new(tauri_plugin_log::TargetKind::Stdout),
                // Log to system logs on macOS (appears in Console.app)
                #[cfg(target_os = "macos")]
                tauri_plugin_log::Target::new(tauri_plugin_log::TargetKind::LogDir {
                    file_name: None,
                }),
            ];
            // Log to webview console — excluded on Linux where the WebKitGTK webview
            // doesn't exist during setup(), causing app.emit() to deadlock on the IPC socket.
            #[cfg(not(target_os = "linux"))]
            targets.push(tauri_plugin_log::Target::new(
                tauri_plugin_log::TargetKind::Webview,
            ));
            tauri_plugin_log::Builder::new()
                // Use Debug level in development, Info in production
                .level(if cfg!(debug_assertions) {
                    log::LevelFilter::Debug
                } else {
                    log::LevelFilter::Info
                })
                // v1.2.0 (issue #13): the default 40KB cap rotated away most
                // of a gig's logs. ~2MB keeps a whole performance day on disk
                // while staying bounded.
                .max_file_size(2 * 1024 * 1024)
                .targets(targets)
                .build()
        });

    // The setup closure below takes ownership of `builder` (it is not
    // Clone), so hoist the invoke handler — a boxed fn with no borrow —
    // out first.
    let invoke_handler = builder.invoke_handler();

    app_builder
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_persisted_scope::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_os::init())
        .on_page_load(|webview, payload| {
            if webview.label() == "main"
                && payload.event() == tauri::webview::PageLoadEvent::Started
            {
                window::reset_main_performance_key_owner();
            }
        })
        .setup(move |app| {
            log::info!("Application starting up");
            if let Err(error) = &git_timeouts {
                log::warn!("Could not configure Git transport timeouts: {error}");
            }
            log::debug!(
                "App handle initialized for package: {}",
                app.package_info().name
            );

            // terminate child processes left behind by an abnormal
            // previous exit (crash, force-quit). Best-effort at startup.
            // No session can be live yet, so nothing is exempt.
            let app_data_dir = commands::project::app_data_dir(app.handle());
            let terminal = match &app_data_dir {
                Ok(dir) => crate::project::terminal::ProjectTerminalManager::new(dir.clone()),
                Err(error) => {
                    crate::project::terminal::ProjectTerminalManager::unavailable(error.clone())
                }
            };
            if let Err(error) = terminal.recover() {
                log::warn!("Startup terminal cleanup failed; ownership retained: {error}");
            }
            app.manage(terminal);
            if let Ok(dir) = app_data_dir {
                let registry = crate::project::children::ChildRegistry::new(dir.clone());
                match registry.cleanup_orphans(&HashSet::new()) {
                    Ok(n) => {
                        if n > 0 {
                            log::info!("Startup cleanup terminated {n} orphan(s)");
                        }
                        crate::project::audio::capture::recover_aggregates(&dir);
                    }
                    Err(e) => log::warn!("Startup orphan cleanup failed: {e}"),
                }
            }

            // Role selection and Client participation never launch local audio.
            // scsynth starts only for an explicit Internal project run.

            // NOTE: Application menu is built from JavaScript for i18n support
            // See src/lib/menu.ts for the menu implementation

            // the native window corner radius must match the shared
            // frontend token (16px) so the window's real edge aligns with
            // the content rounding. Fullscreen windows are square. The
            // square-corners flag is still false here — the frontend sets
            // it right after applying the saved Brutal theme.
            if let Some(window) = app.get_webview_window("main") {
                #[cfg(target_os = "macos")]
                {
                    crate::window::configure_main_chrome(&window);
                    crate::window::install_close_window_repeat_guard(&window);
                }
                let square = app
                    .state::<crate::window::WindowManager>()
                    .square_corners
                    .load(std::sync::atomic::Ordering::SeqCst);
                crate::window::sync_corner_radius(&window, square);
                // v1.2.3 (user request): no default web right-click menu
                // anywhere — right-click belongs to the designed context
                // menus only (all frames, incl. the monitor iframes).
                #[cfg(target_os = "macos")]
                crate::window::suppress_default_context_menu(&window);
                // v1.3.5 (#105): the monitor pages report their focus
                // state so the app's keyboard-reclaim machinery never
                // interrupts page interaction (typing, dropdowns) — the
                // gate itself lives in MonitorView.
                #[cfg(target_os = "macos")]
                crate::window::inject_guest_focus_reporter(&window);
            }

            // v1.3.3 (#79): the native belt of that suppression —
            // `preventDefault()` is not honored consistently inside
            // WKWebView (WebKit bug 244149), so the menu is stopped at
            // the NSMenu level as well. Class-level: every window, every
            // frame; no window handle needed.
            #[cfg(target_os = "macos")]
            crate::window::install_native_context_menu_guard();

            // v1.3.3 (#89): WKWebView claims exactly-⌘ horizontal arrows
            // as its back/forward equivalents before the page can see
            // them — reroute that pair into the normal keyDown path so
            // project pages retain their ordinary keyDown behavior. Class-level,
            // every window; #202 also preserves native main-window Cmd+Opt+up/down
            // menu delivery while WK holds focus. Call once at startup.
            #[cfg(target_os = "macos")]
            crate::window::install_cmd_arrow_webview_passthrough(app.handle());

            // v1.3.0 (#51): cold-start reveal backstop. The main window is
            // created hidden and the frontend reveals it (fade_in_window)
            // once the saved theme has landed; if that signal never
            // arrives — early JS error, hung IPC — force the window
            // visible after the grace period. The app must never stay
            // invisible-but-running.
            {
                let handle = app.handle().clone();
                std::thread::spawn(move || {
                    std::thread::sleep(crate::window::COLD_START_REVEAL_BACKSTOP);
                    crate::window::force_show_if_hidden(&handle);
                });
            }

            // macOS may deliver document-open events before setup. Mount the
            // typed registry before enabling notifications for queued opens.
            builder.mount_events(app);
            #[cfg(target_os = "macos")]
            if let Some(window) = app.get_webview_window("main") {
                sidebar_trackpad::install(&window);
            }
            crate::commands::recording::start_driver(app.handle().clone());
            commands::github_sync::start_driver(app.handle().clone());
            commands::bundle::enable_pending_bundle_open_events(app.handle());

            Ok(())
        })
        .invoke_handler(invoke_handler)
        .build(app_context())
        .expect("error while building tauri application")
        .run(|app_handle, event| match &event {
            // keep the cached fullscreen flag in sync regardless of
            // how the user left fullscreen (menu/⌃⌘F/sidebar command, the
            // native green button, or Escape). Without this, exiting via
            // the native controls would leave the sidebar's custom traffic
            // lights hidden forever.
            RunEvent::WindowEvent {
                label,
                event: WindowEvent::Resized(_),
                ..
            } if label == "main" => {
                if let Some(window) = app_handle.get_webview_window("main") {
                    let state = app_handle.state::<crate::window::WindowManager>();
                    let is_fs = window.is_fullscreen().unwrap_or(false);
                    let cached = state.fullscreen.load(std::sync::atomic::Ordering::SeqCst);
                    if is_fs != cached {
                        state
                            .fullscreen
                            .store(is_fs, std::sync::atomic::Ordering::SeqCst);
                        state.fade_gen.next();
                        let _ = (crate::events::WindowStateEvent {
                            snapshot: state.snapshot(),
                        })
                        .emit(app_handle);
                        log::info!("Fullscreen state synced via resize: {is_fs}");
                        // square the native corners in fullscreen and
                        // restore the 16px radius on the way back (#41:
                        // unless the square-corners theme flag is set).
                        crate::window::sync_corner_radius(
                            &window,
                            state
                                .square_corners
                                .load(std::sync::atomic::Ordering::SeqCst),
                        );
                    }
                }
            }

            #[cfg(target_os = "macos")]
            RunEvent::WindowEvent {
                label,
                event: WindowEvent::ScaleFactorChanged { .. },
                ..
            } if label == "main" => {
                if let Some(window) = app_handle.get_webview_window("main") {
                    crate::window::schedule_main_control_position(&window);
                }
            }

            // v1.5.0 polish (Intel / macOS 13 venue-screen report: the
            // projection window fullscreened with an unpainted white
            // strip at the bottom): the projection window's fullscreen
            // EDGE — after the native transition settles, jog the
            // webview's bounds 1px and back to force the WKWebView
            // relayout it intermittently loses (Tauri #14264; the
            // window itself is untouched). Covers every entry point
            // (green button, ⌃⌘F, the sidebar command) because they all
            // end in this Resized event.
            RunEvent::WindowEvent {
                label,
                event: WindowEvent::Resized(_),
                ..
            } if label == "projection" => {
                if let Some(window) = app_handle.get_webview_window("projection") {
                    let state = app_handle.state::<crate::window::WindowManager>();
                    let is_fs = window.is_fullscreen().unwrap_or(false);
                    let was = state
                        .projection_fullscreen
                        .swap(is_fs, std::sync::atomic::Ordering::SeqCst);
                    if was != is_fs {
                        let handle = app_handle.clone();
                        std::thread::spawn(move || {
                            // The native transition takes ~400ms but the
                            // strip shows up as it SETTLES — wait a full
                            // second before jogging (window.rs), else the
                            // jog lands before the lag does.
                            std::thread::sleep(std::time::Duration::from_millis(1000));
                            if let Some(window) = handle.get_webview_window("projection") {
                                // The inner Webview (bounds are the
                                // webview's, not the window's).
                                crate::window::jog_webview_layout(window.as_ref());
                            }
                        });
                    }
                }
            }

            // Coming back from another desktop/space (the window becomes
            // key again): the webview's JS was suspended while occluded,
            // so its queued `pnds:session` events lag the backend, and
            // macOS may have handed the keyboard first responder to the
            // monitor's out-of-process iframe — killing every
            // window-level key until the next click. WKWebView does not
            // reliably surface DOM focus/visibility events for space
            // switches, so the shell learns about the regain here and
            // catches up on both fronts.
            RunEvent::WindowEvent {
                label,
                event: WindowEvent::Focused(true),
                ..
            } if label == "main" => {
                #[cfg(target_os = "macos")]
                if let Some(window) = app_handle.get_webview_window("main") {
                    crate::window::schedule_main_control_position(&window);
                }
                let session = app_handle.state::<crate::project::session::SessionManager>();
                session.publish(app_handle);
                let _ = crate::events::WindowFocusEvent {}.emit(app_handle);
                // The first emit can land while the webview is still
                // resuming from occlusion suspension — an emit into a
                // suspended webview is dropped outright, taking the
                // catch-up with it (user retest: both fixes inert).
                // Re-fire at +300ms / +1s / +2.5s so at least one
                // certainly arrives after the webview is back.
                let handle = app_handle.clone();
                std::thread::spawn(move || {
                    for delay_ms in [300u64, 700, 1500] {
                        std::thread::sleep(std::time::Duration::from_millis(delay_ms));
                        let _ = crate::events::WindowFocusEvent {}.emit(&handle);
                    }
                });
            }

            RunEvent::WindowEvent {
                label,
                event: WindowEvent::CloseRequested { api, .. },
                ..
            } if crate::performer::is_performer_label(label) => {
                api.prevent_close();
                if let Err(error) = crate::performer::set_visibility(app_handle, label, false) {
                    log::warn!("Failed to hide performer window: {error}");
                }
            }
            RunEvent::WindowEvent {
                label,
                event: WindowEvent::Focused(_),
                ..
            } if crate::performer::is_performer_label(label) => {
                if let Some(window) = app_handle.get_webview_window(label) {
                    if let Ok(visible) = window.is_visible() {
                        let _ = crate::events::PerformerVisibilityEvent {
                            label: label.clone(),
                            visible,
                        }
                        .emit(app_handle);
                    }
                }
            }

            // macOS: Hide the main window instead of quitting so the dock icon can
            // reopen it. On other platforms, the close proceeds normally.
            RunEvent::WindowEvent {
                label,
                event: WindowEvent::CloseRequested { api, .. },
                ..
            } if label == "main" => {
                #[cfg(target_os = "macos")]
                {
                    api.prevent_close();

                    // Save window state before hiding
                    use tauri_plugin_window_state::AppHandleExt;
                    // #51: VISIBLE excluded — see persisted_state_flags.
                    if let Err(e) =
                        app_handle.save_window_state(crate::window::persisted_state_flags())
                    {
                        log::warn!("Failed to save window state: {e}");
                    }

                    // fade out, then hide — unless the app is
                    // quitting (⌘Q), which hides immediately.
                    if let Some(window) = app_handle.get_webview_window("main") {
                        let quitting = {
                            let state = app_handle.state::<crate::window::WindowManager>();
                            state.quitting.load(std::sync::atomic::Ordering::SeqCst)
                        };
                        if quitting {
                            let _ = window.hide();
                            crate::project::terminal::visibility::notify_window_change(&window);
                        } else {
                            let gen = {
                                let state = app_handle.state::<crate::window::WindowManager>();
                                state.fade_gen.next()
                            };
                            let fade_gen = {
                                let state = app_handle.state::<crate::window::WindowManager>();
                                std::sync::Arc::clone(&state.fade_gen)
                            };
                            crate::window::set_opacity_public(&window, 0.0);
                            crate::window::spawn_ramp(window, fade_gen, gen, 0.0);
                        }
                        log::info!("Main window hidden");
                    }
                }
            }

            // macOS: Dock icon clicked — reopen the main window if it was hidden
            #[cfg(target_os = "macos")]
            RunEvent::Reopen { .. } => {
                if let Some(window) = app_handle.get_webview_window("main") {
                    if !window.is_visible().unwrap_or(true) {
                        // Restore geometry and theme chrome before revealing the frame.
                        crate::window::set_opacity_public(&window, 0.0);
                        crate::window::restore_main_window_on_reopen(&window);
                        let _ = window.show();
                        crate::project::terminal::visibility::notify_window_change(&window);
                        let _ = window.set_focus();

                        // Fade in over the normal duration.
                        let (gen, fade_gen) = {
                            let state = app_handle.state::<crate::window::WindowManager>();
                            (
                                state.fade_gen.next(),
                                std::sync::Arc::clone(&state.fade_gen),
                            )
                        };
                        crate::window::spawn_ramp(window, fade_gen, gen, 1.0);
                        log::info!("Main window reopened from dock");
                    }
                }
            }

            // v1.5.0 (#130): the projection window's destruction drives
            // the ▶ gate button out of the main window — observed here,
            // at the run-event level, so every close path (the ⌘W
            // dispatch, the red traffic light, app quit) is seen, not
            // just the ones passing through frontend code. Creation is
            // announced by the opener (projection-window.ts, on the
            // webview's own `tauri://created`) — Tauri 2 has no
            // run-level window-created event.
            RunEvent::WindowEvent {
                label,
                event: WindowEvent::Destroyed,
                ..
            } if label == "main" => {
                #[cfg(target_os = "macos")]
                {
                    crate::window::release_main_chrome();
                    crate::project::terminal::visibility::shutdown();
                }
            }
            RunEvent::WindowEvent {
                label,
                event: WindowEvent::Destroyed,
                ..
            } if label == "projection" => {
                let _ = crate::project_media_view::close_window(app_handle, label);
                let _ = crate::events::ProjectionWindowEvent { exists: false }.emit(app_handle);
            }

            RunEvent::WindowEvent {
                label,
                event: WindowEvent::Destroyed,
                ..
            } if label == crate::creation_console::LABEL => {
                crate::creation_console::notify_destroyed(app_handle);
            }

            // macOS: a document the App was asked to open — i.e. a
            // double-clicked .pnds bundle (v1.2.0, issue #16). Queue it and
            // wake the frontend; the frontend drains the queue both on this
            // event and once at mount, so a cold start (listener not yet
            // registered) races safely.
            #[cfg(target_os = "macos")]
            RunEvent::Opened { urls } => {
                for url in urls {
                    let Ok(path) = url.to_file_path() else {
                        continue;
                    };
                    let is_bundle = path
                        .extension()
                        .and_then(|ext| ext.to_str())
                        .is_some_and(|ext| ext.eq_ignore_ascii_case("pnds"));
                    if is_bundle {
                        log::info!("Bundle open requested: {}", path.display());
                        commands::bundle::record_pending_bundle_open(app_handle, &path);
                    }
                }
            }

            // Cleanup on actual exit (Cmd+Q, menu Quit, or window close on non-macOS).
            // macOS ⌘Q terminates via NSApp: tao destroys the windows, which
            // emits ExitRequested and sets ControlFlow::Exit — RunEvent::Exit
            // is NOT guaranteed on that path (observed: orphans left behind
            // after ⌘Q). Clean up in ExitRequested (sync, before the loop
            // ends) AND keep Exit as a belt-and-braces fallback.
            RunEvent::WindowEvent {
                label,
                event: WindowEvent::Destroyed,
                ..
            } if crate::performer::is_performer_label(label) => {
                let _ = crate::project_media_view::close_window(app_handle, label);
                crate::performer::forget_visibility(app_handle, label);
                let _ = crate::events::PerformerDestroyedEvent {
                    label: label.clone(),
                }
                .emit(app_handle);
            }
            RunEvent::ExitRequested { api, .. } => {
                match crate::window::defer_terminal_quit(app_handle) {
                    Ok(true) => {
                        api.prevent_exit();
                        return;
                    }
                    Err(error) => {
                        api.prevent_exit();
                        log::warn!("Terminal quit confirmation was not completed: {error}");
                        crate::window::notify_terminal_exit_failure(app_handle, &error);
                        return;
                    }
                    Ok(false) => {}
                }
                match crate::window::prepare_exit(app_handle) {
                    Ok(true) => {}
                    Ok(false) => {
                        api.prevent_exit();
                        if let Err(error) = crate::window::defer_terminal_quit(app_handle) {
                            crate::window::notify_terminal_exit_failure(app_handle, &error);
                        }
                        return;
                    }
                    Err(error) => {
                        log::warn!(
                            "Exit deferred because native cleanup did not complete: {error}"
                        );
                        api.prevent_exit();
                        if error.starts_with("creation.terminal.exitFailed:") {
                            crate::window::notify_terminal_exit_failure(app_handle, &error);
                        } else {
                            crate::recording::notify_exit_failure(
                                app_handle,
                                error.starts_with("participation.errors."),
                            );
                        }
                        return;
                    }
                }
                app_handle
                    .state::<crate::commands::creation::CreationState>()
                    .shutdown_assistant_operations();
                app_handle
                    .state::<crate::commands::controlled_checks::ControlledCheckState>()
                    .shutdown();
                if let Err(error) = crate::performer::close_windows(app_handle, None) {
                    log::warn!("Failed to close performer windows on exit: {error}");
                }
                log::info!("Application exit requested — performing cleanup");
                {
                    let session = app_handle.state::<crate::project::session::SessionManager>();
                    if session.has_active_session() {
                        if let Err(e) = session.stop(app_handle) {
                            log::warn!("Failed to stop score server on exit: {e}");
                        }
                    }
                }
                log::info!("Cleanup complete");
            }
            RunEvent::Exit => {
                if let Err(error) = app_handle
                    .state::<crate::project::terminal::ProjectTerminalManager>()
                    .shutdown()
                {
                    log::error!("Terminal cleanup was not confirmed on final exit: {error}");
                }
                #[cfg(target_os = "macos")]
                crate::project::terminal::visibility::shutdown();
                #[cfg(target_os = "macos")]
                crate::project::audio_preview::shutdown();
                app_handle
                    .state::<crate::participation_client::ClientCoordinator>()
                    .leave();
                app_handle
                    .state::<crate::commands::creation::CreationState>()
                    .shutdown_assistant_operations();
                app_handle
                    .state::<crate::commands::controlled_checks::ControlledCheckState>()
                    .shutdown();
                log::info!("Application exiting — performing cleanup");

                // never leave an orphaned score server behind.
                {
                    let session = app_handle.state::<crate::project::session::SessionManager>();
                    if session.has_active_session() {
                        if let Err(e) = session.stop(app_handle) {
                            log::warn!("Failed to stop score server on exit: {e}");
                        }
                    }
                }

                log::info!("Cleanup complete");
            }

            _ => {}
        });
}

fn app_context() -> tauri::Context<tauri::Wry> {
    tauri::generate_context!()
}
