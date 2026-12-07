//! LAN control listener preparation and read-only performer invitations.
use crate::lan_discovery::{ClientLanNode, LanDiscovery, LanNodeRole};
use crate::project::session::{PublicEntrySnapshot, SessionManager};
use std::net::{IpAddr, Ipv4Addr};
use tauri::{AppHandle, Manager, State};

#[tauri::command]
#[specta::specta]
pub async fn sync_host_entry(
    app: AppHandle,
    lan_ip: Option<String>,
) -> Result<PublicEntrySnapshot, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let manager = app.state::<SessionManager>();
        let preferences = super::preferences::load_preferences_sync(&app)?;
        let Some(ip) = lan_ip else {
            return Ok(manager.public_entry_snapshot());
        };
        let ip: Ipv4Addr = ip
            .parse()
            .map_err(|error| format!("participation.errors.invalidHostAddress: {error}"))?;
        if ip.is_loopback() || ip.is_unspecified() || ip.is_multicast() {
            return Err("participation.errors.invalidHostAddress".into());
        }
        let data = super::project::app_data_dir(&app)?;
        Ok(manager.prepare_host_entry(&data, preferences.node_name.as_deref().unwrap_or(""), ip))
    })
    .await
    .map_err(|error| format!("participation.errors.hostEntryRuntime: {error}"))?
}

#[tauri::command]
#[specta::specta]
pub async fn sync_client_lan(
    app: AppHandle,
    lan_ip: Option<String>,
    role: LanNodeRole,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let manager = app.state::<SessionManager>();
        let discovery = app.state::<LanDiscovery>();
        let preferences = super::preferences::load_preferences_sync(&app)?;
        let name = preferences.node_name.as_deref().unwrap_or("");
        let interfaces = if_addrs::get_if_addrs().unwrap_or_else(|error| {
            log::warn!("Could not read LAN interfaces for discovery: {error}");
            Vec::new()
        });
        let interface_for_ip = |ip: Ipv4Addr| {
            if !(ip.is_private() || ip.is_link_local()) {
                return None;
            }
            let interface = interfaces.iter().find(|item| item.ip() == IpAddr::V4(ip))?;
            let name = std::ffi::CString::new(interface.name.as_str()).ok()?;
            // SAFETY: the function reads one NUL-terminated interface name.
            let index = unsafe { libc::if_nametoindex(name.as_ptr()) };
            (index != 0).then_some(index)
        };
        let data = super::project::app_data_dir(&app)?;
        let selected = lan_ip.and_then(|ip| ip.parse().ok());
        manager.sync_client_lan(&discovery, &data, name, role, selected, interface_for_ip)
    })
    .await
    .map_err(|error| format!("participation.errors.lanDiscovery: {error}"))?
}

#[tauri::command]
#[specta::specta]
pub fn get_client_lan_nodes(state: State<'_, LanDiscovery>) -> Result<Vec<ClientLanNode>, String> {
    Ok(state.nodes())
}

#[tauri::command]
#[specta::specta]
pub async fn get_host_entry(
    state: State<'_, SessionManager>,
) -> Result<PublicEntrySnapshot, String> {
    Ok(state.public_entry_snapshot())
}

#[tauri::command]
#[specta::specta]
pub async fn get_host_entry_qr(
    app: AppHandle,
    expected_url: String,
    generation: String,
) -> Result<String, String> {
    app.state::<SessionManager>()
        .public_entry_qr_url(&expected_url, &generation)?;
    let image = encode_invitation(app.clone(), expected_url.clone()).await?;
    app.state::<SessionManager>()
        .public_entry_qr_url(&expected_url, &generation)?;
    Ok(image)
}

/// Encode the current test's actual entry without publishing a performance or an overlay.
#[tauri::command]
#[specta::specta]
pub async fn get_creation_performer_qr(
    app: AppHandle,
    expected_url: String,
    generation: String,
) -> Result<String, String> {
    app.state::<SessionManager>()
        .creation_performer_qr_url(&expected_url, &generation)?;
    let image = encode_invitation(app.clone(), expected_url.clone()).await?;
    app.state::<SessionManager>()
        .creation_performer_qr_url(&expected_url, &generation)?;
    Ok(image)
}

#[tauri::command]
#[specta::specta]
pub async fn get_client_entry_qr(
    app: AppHandle,
    address: String,
    host_id: String,
    performance_id: String,
    expected_url: String,
) -> Result<String, String> {
    use crate::participation_client::confirm_client_invitation;
    confirm_client_invitation(&address, &host_id, &performance_id, &expected_url).await?;
    let image = encode_invitation(app, expected_url.clone()).await?;
    confirm_client_invitation(&address, &host_id, &performance_id, &expected_url).await?;
    Ok(image)
}

async fn encode_invitation(app: AppHandle, url: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || crate::project::qr::render_for_app(&app, &url))
        .await
        .map_err(|error| format!("The App QR encoder task failed: {error}"))?
}
