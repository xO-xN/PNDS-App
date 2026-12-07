//! Stable LAN identity plus the address of the current, ready performer.
use super::*;
use crate::lan_discovery::{LanDiscovery, LanIdentity, LanNodeRole, LanRun};
use crate::participation_host::HostRun;
use std::net::Ipv4Addr;

const VENUE_PATH: &str = "/__pnds/venue";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum PublicEntryStatus {
    Unbound,
    Waiting,
    Preparing,
    Ready,
    Error,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PublicEntrySnapshot {
    pub status: PublicEntryStatus,
    pub url: Option<String>,
    pub error: Option<String>,
    pub port_changed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub project_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub generation: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub control_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub native_performer_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub venue_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub control_error: Option<String>,
}

impl SessionInner {
    pub(super) fn local_projection_venue(&self) -> Option<ProjectionVenue> {
        if self.status != SessionStatus::Ready || !self.supports_client_projection {
            return None;
        }
        let [performer, _] = self.applied_score_ports?;
        Some(ProjectionVenue {
            url: format!("http://127.0.0.1:{performer}{VENUE_PATH}"),
            performance_id: self.participation_run_id.clone()?,
        })
    }

    fn public_entry_snapshot(&self) -> PublicEntrySnapshot {
        let entry = self.participation_host.as_ref();
        let host = self.participation_role == Some(LanNodeRole::Host);
        let ready = host && self.status == SessionStatus::Ready;
        let url = if ready { self.performer_url() } else { None };
        let status = if host && self.https_entry.status == HttpsEntryStatus::Error {
            PublicEntryStatus::Error
        } else if url.is_some() {
            PublicEntryStatus::Ready
        } else if host
            && (self.status == SessionStatus::Starting
                || (ready && self.https_entry.status == HttpsEntryStatus::Preparing))
        {
            PublicEntryStatus::Preparing
        } else if entry.is_some() || host {
            PublicEntryStatus::Waiting
        } else {
            PublicEntryStatus::Unbound
        };
        let run = entry
            .filter(|_| ready)
            .and_then(|entry| entry.info().performance);
        let control_error = self
            .host_entry_error
            .clone()
            .or_else(|| entry.and_then(|entry| entry.failure()))
            .or_else(|| self.client_entry_error.clone());
        PublicEntrySnapshot {
            status,
            url,
            error: if host {
                self.https_entry.error.clone()
            } else {
                None
            },
            port_changed: entry.is_some_and(|entry| entry.port_changed()),
            control_url: entry
                .filter(|_| control_error.is_none())
                .map(|entry| entry.url()),
            control_error,
            project_name: if ready {
                self.project_name.clone()
            } else {
                None
            },
            generation: ready.then(|| self.generation.to_string()),
            native_performer_url: run
                .as_ref()
                .and_then(|run| run.native_performer_url.clone()),
            venue_url: run.and_then(|run| run.venue_url),
        }
    }

    pub(super) fn publish_host_run(&mut self) {
        let (Some(role), Some(entry), Some(root), Some(name), Some(id), Some(ports)) = (
            self.participation_role,
            &self.participation_host,
            &self.project_path,
            &self.project_name,
            &self.participation_run_id,
            self.applied_score_ports,
        ) else {
            return;
        };
        if !matches!(role, LanNodeRole::Host | LanNodeRole::Creation) {
            return;
        }
        let origin = format!("http://{}:{}", entry.local_addr().ip(), ports[0]);
        let run = HostRun {
            project_root: Path::new(root),
            project_name: name,
            performance_id: id,
            performer_url: self.performer_url(),
            native_performer_url: self.supports_client_entry.then(|| format!("{origin}/")),
            venue_url: self
                .supports_client_projection
                .then(|| format!("{origin}{VENUE_PATH}")),
        };
        self.client_entry_error = entry.begin_for_role(run, role).err();
    }

    pub(super) fn lan_run(&self) -> LanRun {
        let role = self.participation_role;
        let status = self.status;
        LanRun {
            role: role.filter(|_| matches!(status, SessionStatus::Starting | SessionStatus::Ready)),
            loading: role.is_some() && status == SessionStatus::Starting,
            project_name: self.participation_host.as_ref().and_then(|entry| {
                (status == SessionStatus::Ready
                    && self.client_entry_error.is_none()
                    && entry.failure().is_none())
                .then(|| entry.info().performance.map(|run| run.project_name))
                .flatten()
            }),
        }
    }

    fn prepare_host_entry(&mut self, app_data: &Path, node_name: &str, bind_ip: Ipv4Addr) {
        if node_name.trim().is_empty() {
            return;
        }
        if let Some(entry) = &self.participation_host {
            if (entry.local_addr().ip() == bind_ip && entry.failure().is_none())
                || Arc::strong_count(entry) != 1
                || !matches!(
                    self.status,
                    SessionStatus::Idle | SessionStatus::Error | SessionStatus::Starting
                )
                || (self.status == SessionStatus::Starting
                    && self.lan_ip.as_deref() != Some(&bind_ip.to_string()))
            {
                return;
            }
        }
        match crate::participation_host::HostEntry::bind(app_data, node_name, bind_ip) {
            Ok(entry) => {
                self.participation_host = Some(Arc::new(entry));
                self.host_entry_error = None;
            }
            Err(error) => {
                if matches!(self.status, SessionStatus::Idle | SessionStatus::Error)
                    && self
                        .participation_host
                        .as_ref()
                        .is_some_and(|entry| entry.failure().is_none())
                {
                    log::warn!(
                        "Retaining the current Host control listener after a bind failure: {error}"
                    );
                } else {
                    self.participation_host = None;
                    self.host_entry_error = Some(error);
                }
            }
        }
    }
}

impl SessionManager {
    pub fn public_entry_snapshot(&self) -> PublicEntrySnapshot {
        self.lock().public_entry_snapshot()
    }

    /// Check the exact ready generation before and after encoding.
    pub fn public_entry_qr_url(
        &self,
        expected_url: &str,
        generation: &str,
    ) -> Result<String, String> {
        let snapshot = self.public_entry_snapshot();
        if snapshot.generation.as_deref() != Some(generation) {
            return Err("participation.errors.changed".into());
        }
        snapshot
            .url
            .filter(|url| url == expected_url)
            .ok_or_else(|| "participation.errors.changed".into())
    }

    pub(crate) fn prepare_host_entry(
        &self,
        app_data: &Path,
        node_name: &str,
        bind_ip: Ipv4Addr,
    ) -> PublicEntrySnapshot {
        let mut inner = self.lock();
        inner.prepare_host_entry(app_data, node_name, bind_ip);
        inner.public_entry_snapshot()
    }

    pub(crate) fn sync_client_lan(
        &self,
        discovery: &LanDiscovery,
        app_data: &Path,
        node_name: &str,
        role: LanNodeRole,
        selected: Option<Ipv4Addr>,
        interface_for_ip: impl Fn(Ipv4Addr) -> Option<u32>,
    ) -> Result<(), String> {
        let interface_for_entry = |entry: &crate::participation_host::HostEntry| {
            let std::net::IpAddr::V4(ip) = entry.local_addr().ip() else {
                return None;
            };
            interface_for_ip(ip)
        };
        let mut inner = self.lock();
        if let Some(ip) = selected.filter(|ip| interface_for_ip(*ip).is_some()) {
            inner.prepare_host_entry(app_data, node_name, ip);
        }
        let identity = inner
            .participation_host
            .as_ref()
            .and_then(|entry| Some((entry, interface_for_entry(entry)?)));
        let identity = identity
            .filter(|_| !node_name.trim().is_empty())
            .map(|(entry, interface)| {
                entry.set_node_name(node_name)?;
                entry.set_idle_role(role);
                let info = entry.info();
                Ok::<_, String>(LanIdentity {
                    node_id: info.host_id,
                    node_name: info.node_name,
                    role,
                    address: entry.local_addr(),
                    interface,
                })
            })
            .transpose()?;
        discovery.sync(identity, inner.lan_run())
    }
}
