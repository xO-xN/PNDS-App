//! Project-related commands: preflight validation and orphan cleanup.
//!
//! Implements the startup sequence stage that runs before any process is
//! spawned (docs/zh-CN/reference/runtime-contract.md §8 steps 1–2 and §12
//! orphan cleanup; preflight checklist in docs/developer/app-behavior.md).

use std::path::PathBuf;
use tauri::{AppHandle, Manager, State, WebviewWindow};

use crate::project::manifest::{load_manifest, Manifest};
use crate::project::ports::PortStatus;
use crate::project::preflight;
use crate::project::session::{CreationAudioStats, SessionManager, SessionSnapshot, StartRequest};

/// Resolves (and creates) the app data directory used for session records.
pub(crate) fn app_data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("Failed to get app data directory: {e}"))?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("Failed to create app data dir: {e}"))?;
    Ok(dir)
}

/// Cleans up child processes left behind by an abnormal previous exit.
/// Also runs automatically at app startup and at the start of preflight.
/// Children of the live session are never touched (v1.2.3, issue #37).
#[tauri::command]
#[specta::specta]
pub async fn cleanup_orphaned_processes(
    app: AppHandle,
    state: State<'_, SessionManager>,
) -> Result<u32, String> {
    let dir = app_data_dir(&app)?;
    let live_pids = state.active_child_pids();
    crate::project::children::ChildRegistry::new(dir).cleanup_orphans(&live_pids)
}

/// Full preflight for a candidate project directory (§8 step 2):
/// orphan cleanup → manifest validation → dependency check → port check.
/// Returns the validated manifest so the frontend can show project info.
///
/// v1.2.3 (issue #37): preflight never harms the running session — its
/// children are exempt from the orphan cleanup, and ports held only by
/// them pass (they are released when the session stops). Ports held by
/// any other process still conflict.
#[tauri::command]
#[specta::specta]
pub async fn preflight_project(
    app: AppHandle,
    state: State<'_, SessionManager>,
    path: String,
) -> Result<Manifest, String> {
    preflight_candidate(&app, &state, &path)
}

pub(crate) fn preflight_candidate(
    app: &AppHandle,
    state: &SessionManager,
    path: &str,
) -> Result<Manifest, String> {
    let root = PathBuf::from(&path);
    if !root.is_dir() {
        return Err(format!("Project directory not found: {path}"));
    }

    let live_pids = state.active_child_pids();

    // §12: stale children must be gone before port checks are meaningful.
    let dir = app_data_dir(app)?;
    let terminated =
        crate::project::children::ChildRegistry::new(dir.clone()).cleanup_orphans(&live_pids)?;
    if terminated > 0 {
        log::info!("Preflight terminated {terminated} orphaned process(es)");
    }

    let manifest = load_manifest(&root)?;
    crate::project::shared_libraries::resolve_for_app(app, &manifest.shared_libraries)?;
    preflight::check_dependencies_with_shared(&root, &manifest.shared_libraries)?;
    if manifest.score_server.runtime_ports.is_none() {
        preflight::check_ports_available(
            manifest.score_server.performer_port,
            manifest.score_server.monitor_port,
            &live_pids,
        )?;
    }

    log::info!(
        "Preflight passed for project \"{}\" at {path}",
        manifest.name
    );
    Ok(manifest)
}

/// Starts the score server of a validated project (§8). Progress and
/// health updates are delivered via `pnds:session` events. `osc_target` is
/// required (and validated) only for external mode (§9).
///
/// v1.3.2 (issue #77): the command boundary constructs the `StartRequest`
/// record once — everything below this layer reads from the record, and
/// future start inputs (v1.4.0's hub variables) widen fields, not the
/// four-layer positional chain.
#[tauri::command]
#[specta::specta]
pub async fn start_project(
    app: AppHandle,
    state: State<'_, SessionManager>,
    path: String,
    mode: crate::types::AudioMode,
    lan_ip: String,
    osc_target: Option<String>,
) -> Result<(), String> {
    let dir = app_data_dir(&app)?;
    state.start(app, dir, StartRequest::new(path, mode, lan_ip, osc_target))
}

/// Stops the running score server (§12). Idempotent.
#[tauri::command]
#[specta::specta]
pub async fn stop_project(app: AppHandle, state: State<'_, SessionManager>) -> Result<(), String> {
    state.stop(&app)
}

/// Stops only the runtime the creator reviewed before switching a Git route.
#[tauri::command]
#[specta::specta]
pub async fn stop_project_generation(
    app: AppHandle,
    state: State<'_, SessionManager>,
    expected_generation: String,
) -> Result<bool, String> {
    state.stop_generation(&app, &expected_generation)
}

/// Current session snapshot (frontend restores state on load).
#[tauri::command]
#[specta::specta]
pub async fn get_session_state(
    state: State<'_, SessionManager>,
) -> Result<SessionSnapshot, String> {
    Ok(state.snapshot())
}

#[tauri::command]
#[specta::specta]
pub async fn set_creation_audio_analyzer(
    app: AppHandle,
    window: WebviewWindow,
    generation: String,
    enabled: bool,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("Only the main creation shell can control the spectrum".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<SessionManager>()
            .set_creation_audio_analyzer(app.clone(), generation, enabled)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
#[specta::specta]
pub fn get_creation_audio_stats(
    window: WebviewWindow,
    state: State<'_, SessionManager>,
    generation: String,
) -> Result<Option<CreationAudioStats>, String> {
    if window.label() != "main" {
        return Err("Only the main creation shell can read audio stats".into());
    }
    state.creation_audio_stats(&generation)
}

/// v1.5.0 (#130): toggles the projection start gate (投影开演 ⇄ 撤回).
/// Rust-authoritative and session-level: the ▶ button in the monitor
/// title bar, the ⌘⏎ menu accelerator and the projection window all
/// read the gate from the session snapshots this publishes — an
/// occluded webview cannot hold a stale view of it.
#[tauri::command]
#[specta::specta]
pub async fn toggle_projection_start(
    app: AppHandle,
    state: State<'_, SessionManager>,
) -> Result<(), String> {
    state.toggle_projection_start(&app)
}

#[tauri::command]
#[specta::specta]
pub async fn toggle_performer_qr(
    app: AppHandle,
    state: State<'_, SessionManager>,
) -> Result<(), String> {
    let Some(request) = state.toggle_performer_qr(&app)? else {
        return Ok(());
    };
    let url = request.url.clone();
    let encoder_app = app.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        crate::project::qr::render_for_app(&encoder_app, &url)
    })
    .await
    .map_err(|error| format!("The App QR encoder task failed: {error}"))
    .and_then(|result| result);
    state.finish_performer_qr(&app, &request, result)
}

#[tauri::command]
#[specta::specta]
pub async fn hide_performer_qr(
    app: AppHandle,
    state: State<'_, SessionManager>,
) -> Result<(), String> {
    state.hide_performer_qr(&app);
    Ok(())
}

/// §7.5: set the master volume (0-100, dB-linear; live via OSC in internal
/// mode).
#[tauri::command]
#[specta::specta]
pub async fn set_master_volume(
    app: AppHandle,
    state: State<'_, SessionManager>,
    percent: f32,
) -> Result<(), String> {
    state.set_master_volume(&app, percent)
}

/// Sends one v1 gain message to this generation's applied project OSC target.
#[tauri::command]
#[specta::specta]
pub async fn set_external_master_volume(
    app: AppHandle,
    expected_generation: String,
    percent: f32,
) -> Result<SessionSnapshot, String> {
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<SessionManager>().set_external_master_volume(
            &app,
            &expected_generation,
            percent,
        )
    })
    .await
    .map_err(|error| error.to_string())?
}

/// Usable LAN IPv4 addresses (§4). The user must choose when more than
/// one exists; loopback is never offered.
#[tauri::command]
#[specta::specta]
pub async fn list_lan_addresses() -> Result<Vec<String>, String> {
    crate::project::session::list_lan_addresses()
}

/// Read-only icon metadata; failure to classify never changes runtime configuration.
#[tauri::command]
#[specta::specta]
pub async fn get_desktop_device_status(
    output_device: Option<String>,
    lan_ip: Option<String>,
    audio_enabled: bool,
) -> Result<crate::project::desktop_devices::DesktopDeviceStatus, String> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::project::desktop_devices::describe(
            output_device.as_deref(),
            lan_ip.as_deref(),
            audio_enabled,
        )
    })
    .await
    .map_err(|error| format!("Failed to read desktop device metadata: {error}"))
}

/// Batched read-only metadata for the addresses offered in LAN menus.
#[tauri::command]
#[specta::specta]
pub async fn get_lan_interface_kinds(
    addresses: Vec<String>,
) -> Result<
    std::collections::BTreeMap<String, crate::project::desktop_devices::NetworkInterfaceKind>,
    String,
> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::project::desktop_devices::network_interface_kinds(addresses)
    })
    .await
    .map_err(|error| format!("Failed to read LAN interface metadata: {error}"))
}

/// §7.6: CoreAudio output devices with their usable output channel count
/// at the given project sample rate, plus the system default. Always
/// re-enumerates (the settings UI must see hot-plugged devices), while
/// session start reuses the process cache.
#[tauri::command]
#[specta::specta]
pub async fn list_output_devices(
    sample_rate: u32,
) -> Result<crate::project::audio::AudioDeviceCapabilities, String> {
    crate::project::audio::refresh_output_devices(sample_rate)
}

#[tauri::command]
#[specta::specta]
pub async fn list_input_devices(
    sample_rate: u32,
) -> Result<Vec<crate::project::audio::capture::AudioInputDevice>, String> {
    crate::project::audio::capture::list_input_devices(sample_rate)
}

/// Issue #21: the sample rates the Settings Audio section offers — the
/// standard rates supported across all enumerated output devices
/// (deduplicated, ascending). Enumeration failure or an empty union already
/// falls back to the full standard list inside, so the frontend never has
/// to handle an error or an empty list.
#[tauri::command]
#[specta::specta]
pub async fn list_supported_sample_rates() -> Vec<u32> {
    crate::project::audio::supported_sample_rates()
}

/// v1.2.0 (issue #14): occupancy of one TCP port — the listening process's
/// pid, name and full command line, or None when free. The Settings port
/// section queries this on open / manual refresh (no polling).
#[tauri::command]
#[specta::specta]
pub async fn check_port_status(
    port: u16,
    state: State<'_, SessionManager>,
) -> Result<PortStatus, String> {
    state.check_port_status(port)
}

/// #163: saved target ports without runtime preflight or process side effects.
#[tauri::command]
#[specta::specta]
pub async fn get_project_ports(
    path: String,
) -> Result<crate::project::ports::ProjectPorts, String> {
    crate::project::ports::project_ports(std::path::Path::new(&path))
}

/// #163: release only the confirmed external process identity. Backend-owned
/// children and the App itself are protected before both shutdown signals.
/// Cancellation returns fresh occupancy without terminating a replacement.
#[tauri::command]
#[specta::specta]
pub async fn release_port(
    port: u16,
    confirmed: crate::project::ports::PortOccupant,
    state: State<'_, SessionManager>,
) -> Result<crate::project::ports::PortReleaseResult, String> {
    state.release_port(port, &confirmed)
}

/// v1.5.0 (#125): reads a project's root README.md for the main area's
/// display routing — the read policy (missing pieces, size cap, readable
/// errors) lives in `project::readme`. `locale` (user report after #127)
/// is the App's resolved UI language: a `README.<locale>.md` variant is
/// preferred when the project ships one, else the plain `README.md`.
#[tauri::command]
#[specta::specta]
pub async fn read_project_readme(
    path: String,
    locale: Option<String>,
) -> Result<Option<String>, String> {
    crate::project::readme::read_project_readme(PathBuf::from(&path), locale.as_deref())
}

/// v1.5.0 (README cover page): reads the project's optional cover image
/// (`cover.png` → `cover.jpg` → `cover.jpeg` → `cover.webp`) as a base64
/// data URL for the README panel's band. The read policy (probe order,
/// missing pieces, size cap, readable errors) lives in `project::cover`.
#[tauri::command]
#[specta::specta]
pub async fn read_project_cover(path: String) -> Result<Option<String>, String> {
    crate::project::cover::read_project_cover(PathBuf::from(&path))
}
