//! App-owned LAN control endpoint for discovery, run verification and introductions.

use std::convert::Infallible;
use std::net::{Ipv4Addr, SocketAddr, TcpListener};
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use http_body_util::Full;
use hyper::body::{Bytes, Incoming};
use hyper::service::service_fn;
use hyper::{Method, Request, Response, StatusCode};
use hyper_util::rt::{TokioIo, TokioTimer};
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::lan_discovery::LanNodeRole;
use crate::project::readme::ParticipationReadmes;

const PUBLIC_TCP_LIMIT: usize = 128;
const HOST_TCP_RESERVE: usize = 2;
const BUSY_TCP_RESERVE: usize = 8;
const IDLE_HTTP_TIMEOUT: Duration = Duration::from_secs(8);
pub(crate) const PROTOCOL_VERSION: u32 = 2;
pub(crate) const ENTRY_BUSY_HEADER: &str = "x-pnds-entry-busy";
pub(crate) const ENTRY_BUSY_RETRY_SECONDS: u64 = 1;

#[derive(Clone, Copy)]
struct EntryLimits {
    connections: usize,
    header_timeout: Duration,
}

fn public_connection_limit(file_limit: libc::rlim_t) -> usize {
    // Leave headroom for the rest of the App and bounded overload replies.
    let reserve = 48 + HOST_TCP_RESERVE + BUSY_TCP_RESERVE;
    file_limit
        .saturating_sub(reserve as libc::rlim_t)
        .clamp(1, PUBLIC_TCP_LIMIT as libc::rlim_t) as usize
}

impl Default for EntryLimits {
    fn default() -> Self {
        let mut file_limit = std::mem::MaybeUninit::<libc::rlimit>::uninit();
        // getrlimit initializes the struct only when it returns success.
        let connections = if unsafe {
            libc::getrlimit(libc::RLIMIT_NOFILE, file_limit.as_mut_ptr())
        } == 0
        {
            public_connection_limit(unsafe { file_limit.assume_init() }.rlim_cur)
        } else {
            log::warn!("Could not read the process file limit for the public performance entry");
            64
        };
        Self {
            connections,
            header_timeout: IDLE_HTTP_TIMEOUT,
        }
    }
}

#[derive(Default)]
struct EntryLoad {
    peak: usize,
    busy: u64,
    accept_waits: u64,
    next_warning: Option<Instant>,
}

impl EntryLoad {
    fn warn(&mut self, limit: usize) {
        let now = Instant::now();
        if self.next_warning.is_some_and(|next| now < next) {
            return;
        }
        self.next_warning = Some(now + Duration::from_secs(5));
        let Self {
            peak,
            busy,
            accept_waits,
            ..
        } = self;
        log::warn!("Host control endpoint under pressure (peak={peak}, limit={limit}, busy={busy}, accept_waits={accept_waits})");
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HostInfo {
    pub protocol_version: u32,
    pub host_id: String,
    pub node_name: String,
    pub role: LanNodeRole,
    pub performance: Option<HostPerformance>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HostPerformance {
    pub project_id: String,
    pub performance_id: String,
    pub project_name: String,
    pub performer_url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub native_performer_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub venue_url: Option<String>,
    pub supports_performer_url: bool,
}

pub(crate) struct HostRun<'a> {
    pub project_root: &'a Path,
    pub project_name: &'a str,
    pub performance_id: &'a str,
    pub performer_url: Option<String>,
    pub native_performer_url: Option<String>,
    pub venue_url: Option<String>,
}

struct EntryState {
    info: HostInfo,
    error: Option<String>,
    readmes: ParticipationReadmes,
    readme_cover: Option<(&'static str, Bytes)>,
}

struct Server {
    shutdown: tokio::sync::watch::Sender<bool>,
    done: std::sync::mpsc::Receiver<()>,
    thread: std::thread::JoinHandle<()>,
}

/// The bound listener stays online across runs so a Client can verify that a
/// performance ended without keeping a route to the old project.
pub(crate) struct HostEntry {
    listener: TcpListener,
    port_changed: bool,
    limits: EntryLimits,
    state: Arc<Mutex<EntryState>>,
    server: Mutex<Option<Server>>,
}

impl HostEntry {
    pub(crate) fn bind(
        app_data: &Path,
        node_name: &str,
        bind_ip: Ipv4Addr,
    ) -> Result<Self, String> {
        Self::bind_with_limits(app_data, node_name, bind_ip, EntryLimits::default())
    }

    fn bind_with_limits(
        app_data: &Path,
        node_name: &str,
        bind_ip: Ipv4Addr,
        limits: EntryLimits,
    ) -> Result<Self, String> {
        let node_name = validate_node_name(node_name)?;
        let identity_path = app_data.join("participation-host.json");
        let host_id = if identity_path.exists() {
            let bytes = std::fs::read(&identity_path)
                .map_err(|error| format!("participation.errors.hostIdentityRead: {error}"))?;
            let id: String = serde_json::from_slice(&bytes)
                .map_err(|error| format!("participation.errors.hostIdentityInvalid: {error}"))?;
            if id.len() != 64 || !id.bytes().all(|byte| byte.is_ascii_hexdigit()) {
                return Err("participation.errors.hostIdentityInvalid".into());
            }
            id
        } else {
            let id = random_id()?;
            std::fs::create_dir_all(app_data)
                .map_err(|error| format!("participation.errors.hostIdentitySave: {error}"))?;
            // A second App instance must never silently replace an identity.
            let mut file = tempfile::NamedTempFile::new_in(app_data)
                .map_err(|error| format!("participation.errors.hostIdentitySave: {error}"))?;
            use std::io::Write as _;
            file.write_all(serde_json::to_string(&id).unwrap().as_bytes())
                .and_then(|()| file.as_file().sync_all())
                .map_err(|error| format!("participation.errors.hostIdentitySave: {error}"))?;
            file.persist_noclobber(&identity_path)
                .map_err(|error| format!("participation.errors.hostIdentitySave: {error}"))?;
            std::fs::File::open(app_data)
                .and_then(|directory| directory.sync_all())
                .map_err(|error| format!("participation.errors.hostIdentitySave: {error}"))?;
            id
        };
        let port_path = app_data.join("participation-host-port.json");
        let preferred = match std::fs::read(&port_path) {
            Ok(bytes) => serde_json::from_slice::<u16>(&bytes)
                .ok()
                .filter(|port| *port > 0)
                .ok_or("participation.errors.hostEntryBind: invalid saved entry port")?,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => 0,
            Err(error) => return Err(format!("participation.errors.hostEntryBind: {error}")),
        };
        let listener = crate::project::ports::bind_available_listener(bind_ip, preferred)
            .map_err(|error| format!("participation.errors.hostEntryBind: {error}"))?;
        let mut saved_port = tempfile::NamedTempFile::new_in(app_data)
            .map_err(|error| format!("participation.errors.hostEntryBind: {error}"))?;
        use std::io::Write as _;
        saved_port
            .write_all(
                listener
                    .local_addr()
                    .map_err(|error| error.to_string())?
                    .port()
                    .to_string()
                    .as_bytes(),
            )
            .and_then(|()| saved_port.as_file().sync_all())
            .map_err(|error| format!("participation.errors.hostEntryBind: {error}"))?;
        saved_port
            .persist(&port_path)
            .map_err(|error| format!("participation.errors.hostEntryBind: {error}"))?;
        std::fs::File::open(app_data)
            .and_then(|directory| directory.sync_all())
            .map_err(|error| format!("participation.errors.hostEntryBind: {error}"))?;
        listener
            .set_nonblocking(true)
            .map_err(|error| format!("participation.errors.hostEntryRuntime: {error}"))?;
        let port_changed = preferred != 0
            && listener
                .local_addr()
                .map_err(|error| error.to_string())?
                .port()
                != preferred;
        let entry = Self {
            listener,
            port_changed,
            limits,
            state: Arc::new(Mutex::new(EntryState {
                info: HostInfo {
                    protocol_version: PROTOCOL_VERSION,
                    host_id,
                    node_name: node_name.into(),
                    role: LanNodeRole::Host,
                    performance: None,
                },
                error: None,
                readmes: ParticipationReadmes::default(),
                readme_cover: None,
            })),
            server: Mutex::new(None),
        };
        *entry
            .server
            .lock()
            .unwrap_or_else(|error| error.into_inner()) = Some(entry.spawn_server()?);
        Ok(entry)
    }

    pub(crate) fn local_addr(&self) -> SocketAddr {
        self.listener
            .local_addr()
            .expect("owned bound participation listener")
    }

    pub(crate) fn port_changed(&self) -> bool {
        self.port_changed
    }

    pub(crate) fn url(&self) -> String {
        format!("http://{}/", self.local_addr())
    }

    pub(crate) fn info(&self) -> HostInfo {
        self.state
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .info
            .clone()
    }

    pub(crate) fn failure(&self) -> Option<String> {
        let reported = self
            .state
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .error
            .clone();
        if reported.is_some() {
            return reported;
        }
        let server = self
            .server
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        if server
            .as_ref()
            .is_none_or(|server| server.thread.is_finished())
        {
            Some("participation.errors.hostEntryRuntime".into())
        } else {
            None
        }
    }

    pub(crate) fn set_node_name(&self, node_name: &str) -> Result<(), String> {
        let name = validate_node_name(node_name)?;
        self.state
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .info
            .node_name = name.into();
        Ok(())
    }

    pub(crate) fn set_idle_role(&self, role: LanNodeRole) {
        let mut state = self.state.lock().unwrap_or_else(|error| error.into_inner());
        if state.info.performance.is_none() {
            state.info.role = role;
        }
    }

    #[cfg(test)]
    pub(crate) fn begin(&self, run: HostRun<'_>) -> Result<(), String> {
        self.begin_for_role(run, LanNodeRole::Host)
    }

    pub(crate) fn begin_for_role(&self, run: HostRun<'_>, role: LanNodeRole) -> Result<(), String> {
        let root = std::fs::canonicalize(run.project_root)
            .map_err(|error| format!("participation.errors.hostProjectIdentity: {error}"))?;
        use std::os::unix::fs::MetadataExt as _;
        let physical_root = std::fs::metadata(&root)
            .map_err(|error| format!("participation.errors.hostProjectIdentity: {error}"))?;
        let readmes = ParticipationReadmes::capture(&root);
        let readme_cover = crate::project::cover::capture_participation_cover(&root)
            .map(|(mime, bytes)| (mime, Bytes::from(bytes)));
        if let Some(error) = self.failure() {
            return Err(error);
        }
        let mut state = self.state.lock().unwrap_or_else(|error| error.into_inner());
        let mut digest = Sha256::new();
        digest.update(state.info.host_id.as_bytes());
        digest.update([0]);
        digest.update(root.as_os_str().as_encoded_bytes());
        digest.update(physical_root.dev().to_le_bytes());
        digest.update(physical_root.ino().to_le_bytes());
        state.info.role = role;
        state.info.performance = Some(HostPerformance {
            project_id: format!("{:x}", digest.finalize()),
            performance_id: run.performance_id.into(),
            project_name: run.project_name.into(),
            performer_url: run.performer_url.unwrap_or_default(),
            supports_performer_url: run.native_performer_url.is_some(),
            native_performer_url: run.native_performer_url,
            venue_url: run.venue_url,
        });
        state.readmes = readmes;
        state.readme_cover = readme_cover;
        Ok(())
    }

    pub(crate) fn update_performer_url(&self, url: Option<String>) {
        if let Some(run) = self
            .state
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .info
            .performance
            .as_mut()
        {
            run.performer_url = url.unwrap_or_default();
        }
    }

    pub(crate) fn stop(&self) -> Result<(), String> {
        self.clear_run();
        if self.failure().is_none() {
            return Ok(());
        }
        let mut server = self
            .server
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        Self::stop_server(&mut server)?;
        self.state
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .error = None;
        *server = Some(self.spawn_server()?);
        Ok(())
    }

    pub(crate) fn clear_run(&self) {
        let mut state = self.state.lock().unwrap_or_else(|error| error.into_inner());
        state.info.performance = None;
        state.readmes = ParticipationReadmes::default();
        state.readme_cover = None;
    }

    fn stop_server(server: &mut Option<Server>) -> Result<(), String> {
        if let Some(running) = server.take() {
            let _ = running.shutdown.send(true);
            if running.done.recv_timeout(Duration::from_secs(4)).is_err() {
                *server = Some(running);
                return Err("participation.errors.hostCleanup".into());
            }
            running
                .thread
                .join()
                .map_err(|_| "participation.errors.hostEntryRuntime")?;
        }
        Ok(())
    }

    fn spawn_server(&self) -> Result<Server, String> {
        let listener = self
            .listener
            .try_clone()
            .map_err(|error| format!("participation.errors.hostEntryRuntime: {error}"))?;
        let state = Arc::clone(&self.state);
        let limits = self.limits;
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .map_err(|error| format!("participation.errors.hostEntryRuntime: {error}"))?;
        let (shutdown, mut stopped) = tokio::sync::watch::channel(false);
        let (done_tx, done) = std::sync::mpsc::channel();
        let thread = std::thread::Builder::new()
            .name("pnds-participation-host".into())
            .spawn(move || {
                runtime.block_on(async move {
                    let listener = match tokio::net::TcpListener::from_std(listener) {
                        Ok(listener) => listener,
                        Err(error) => {
                            let mut state =
                                state.lock().unwrap_or_else(|poison| poison.into_inner());
                            state.error =
                                Some(format!("participation.errors.hostEntryRuntime: {error}"));
                            return;
                        }
                    };
                    let capacity = Arc::new(tokio::sync::Semaphore::new(limits.connections));
                    // The Host probes the real public address. Keep a bounded reserve
                    // for same-host traffic so LAN clients cannot crowd out the probe.
                    let local_capacity = Arc::new(tokio::sync::Semaphore::new(HOST_TCP_RESERVE));
                    let busy_capacity = Arc::new(tokio::sync::Semaphore::new(BUSY_TCP_RESERVE));
                    let mut load = EntryLoad::default();
                    loop {
                        let connection = tokio::select! {
                            biased;
                            _ = stopped.changed() => break,
                            accepted = listener.accept() => accepted,
                        };
                        let (stream, peer) = match connection {
                            Ok(connection) => connection,
                            Err(error) if matches!(error.raw_os_error(), Some(libc::EMFILE | libc::ENFILE)) => {
                                load.accept_waits += 1;
                                load.warn(limits.connections);
                                tokio::select! {
                                    _ = stopped.changed() => break,
                                    _ = tokio::time::sleep(Duration::from_millis(250)) => {}
                                }
                                continue;
                            }
                            Err(error) => {
                                let mut state =
                                    state.lock().unwrap_or_else(|poison| poison.into_inner());
                                    state.error =
                                    Some(format!("participation.errors.hostEntryRuntime: {error}"));
                                break;
                            }
                        };
                        let permit = capacity.clone().try_acquire_owned().ok().or_else(|| {
                            if stream.local_addr().ok()?.ip() != peer.ip() {
                                return None;
                            }
                            local_capacity.clone().try_acquire_owned().ok()
                        });
                        let Some(permit) = permit else {
                            load.peak = limits.connections;
                            load.busy += 1;
                            load.warn(limits.connections);
                            if let Ok(slot) = busy_capacity.clone().try_acquire_owned() {
                                tokio::spawn(serve_busy(stream, slot));
                            }
                            continue;
                        };
                        load.peak = load
                            .peak
                            .max(limits.connections - capacity.available_permits());
                        let state = Arc::clone(&state);
                        tokio::spawn(async move {
                            let _permit = permit;
                            let service = service_fn(move |request: Request<Incoming>| {
                                let state = state.lock().unwrap_or_else(|error| error.into_inner());
                                std::future::ready(Ok::<_, Infallible>(route(&state, &request)))
                            });
                            let _ = hyper::server::conn::http1::Builder::new()
                                .timer(TokioTimer::new())
                                .header_read_timeout(limits.header_timeout)
                                .keep_alive(false)
                                .serve_connection(TokioIo::new(stream), service)
                                .await;
                        });
                    }
                    let EntryLoad { peak, busy, accept_waits, .. } = load;
                    if peak > 0 || accept_waits > 0 {
                        let limit = limits.connections;
                        log::info!("Host control endpoint connection summary (peak={peak}, limit={limit}, busy={busy}, accept_waits={accept_waits})");
                    }
                });
                runtime.shutdown_timeout(Duration::from_secs(2));
                let _ = done_tx.send(());
            })
            .map_err(|error| format!("participation.errors.hostEntryRuntime: {error}"))?;
        Ok(Server {
            shutdown,
            done,
            thread,
        })
    }
}

async fn serve_busy(stream: tokio::net::TcpStream, _permit: tokio::sync::OwnedSemaphorePermit) {
    let service = service_fn(|_: Request<Incoming>| async {
        let body = Full::new(Bytes::from_static(br#"{"error":"entryBusy"}"#));
        Ok::<_, Infallible>(
            Response::builder()
                .status(StatusCode::SERVICE_UNAVAILABLE)
                .header(ENTRY_BUSY_HEADER, "1")
                .header("retry-after", ENTRY_BUSY_RETRY_SECONDS.to_string())
                .header("cache-control", "no-store")
                .header("content-type", "application/json")
                .body(body)
                .expect("static public entry busy response"),
        )
    });
    let connection = hyper::server::conn::http1::Builder::new()
        .keep_alive(false)
        .serve_connection(TokioIo::new(stream), service);
    let _ = tokio::time::timeout(Duration::from_secs(1), connection).await;
}

impl Drop for HostEntry {
    fn drop(&mut self) {
        let server = self
            .server
            .get_mut()
            .unwrap_or_else(|error| error.into_inner());
        if let Err(error) = Self::stop_server(server) {
            log::error!("{error}");
        }
    }
}

type ControlResponse = Response<Full<Bytes>>;

fn control_reply(status: StatusCode, content_type: &str, body: Bytes) -> ControlResponse {
    Response::builder()
        .status(status)
        .header("content-type", content_type)
        .header("cache-control", "no-store")
        .body(Full::new(body))
        .expect("static participation response headers")
}

fn reply(status: StatusCode, value: serde_json::Value) -> ControlResponse {
    control_reply(status, "application/json", value.to_string().into())
}

fn route(state: &EntryState, request: &Request<Incoming>) -> ControlResponse {
    let path = request.uri().path();
    if !matches!(
        path,
        "/__pnds/participation"
            | "/__pnds/participation/readme"
            | "/__pnds/participation/readme-cover"
    ) {
        return reply(
            StatusCode::NOT_FOUND,
            serde_json::json!({"error":"controlRouteMissing"}),
        );
    }
    if request.method() != Method::GET {
        return reply(
            StatusCode::METHOD_NOT_ALLOWED,
            serde_json::json!({"error":"readOnly"}),
        );
    }
    if state.error.is_some() {
        return reply(
            StatusCode::SERVICE_UNAVAILABLE,
            serde_json::json!({"error":"entryUnavailable"}),
        );
    }
    if path == "/__pnds/participation" {
        return reply(StatusCode::OK, serde_json::to_value(&state.info).unwrap());
    }
    let Some(run) = &state.info.performance else {
        return reply(
            StatusCode::GONE,
            serde_json::json!({"error":"performanceEnded"}),
        );
    };
    let matches = [
        ("x-pnds-host-id", state.info.host_id.as_str()),
        ("x-pnds-project-id", run.project_id.as_str()),
        ("x-pnds-performance-id", run.performance_id.as_str()),
    ]
    .into_iter()
    .all(|(header, expected)| {
        request
            .headers()
            .get(header)
            .and_then(|value| value.to_str().ok())
            == Some(expected)
    });
    if !matches {
        return reply(
            StatusCode::CONFLICT,
            serde_json::json!({"error":"participationChanged"}),
        );
    }
    if path == "/__pnds/participation/readme" {
        let locale = request
            .headers()
            .get("accept-language")
            .and_then(|value| value.to_str().ok())
            .unwrap_or_default();
        return state.readmes.for_locale(locale).map_or_else(
            || {
                reply(
                    StatusCode::NOT_FOUND,
                    serde_json::json!({"error":"readmeMissing"}),
                )
            },
            |markdown| {
                control_reply(
                    StatusCode::OK,
                    "text/markdown; charset=utf-8",
                    Bytes::copy_from_slice(markdown.as_bytes()),
                )
            },
        );
    }
    state.readme_cover.as_ref().map_or_else(
        || {
            reply(
                StatusCode::NOT_FOUND,
                serde_json::json!({"error":"coverMissing"}),
            )
        },
        |(mime, bytes)| control_reply(StatusCode::OK, mime, bytes.clone()),
    )
}

fn validate_node_name(name: &str) -> Result<&str, String> {
    let name = name.trim();
    if name.is_empty() || name.len() > 160 || name.chars().any(char::is_control) {
        return Err("participation.errors.invalidNodeName".into());
    }
    Ok(name)
}

pub(crate) fn random_id() -> Result<String, String> {
    let mut bytes = [0; 32];
    SystemRandom::new()
        .fill(&mut bytes)
        .map_err(|_| "participation.errors.hostRandom")?;
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn control_listener_serves_only_identity_and_the_current_introduction() {
        let data = tempfile::tempdir().unwrap();
        let project = tempfile::tempdir().unwrap();
        std::fs::write(project.path().join("README.md"), "# Stage score").unwrap();
        let entry = HostEntry::bind(data.path(), "Stage Host", Ipv4Addr::LOCALHOST).unwrap();
        let agent: ureq::Agent = ureq::Agent::config_builder()
            .proxy(None)
            .http_status_as_error(false)
            .build()
            .into();
        let get = |path| agent.get(format!("{}{path}", entry.url())).call().unwrap();
        assert_eq!(get("").status(), StatusCode::NOT_FOUND);
        assert_eq!(
            get("socket.io/?transport=polling").status(),
            StatusCode::NOT_FOUND
        );
        assert_eq!(get("__pnds/enter/old-link").status(), StatusCode::NOT_FOUND);
        let metadata = || {
            serde_json::from_slice::<serde_json::Value>(
                &get("__pnds/participation")
                    .into_body()
                    .read_to_vec()
                    .unwrap(),
            )
            .unwrap()
        };
        assert!(metadata()["performance"].is_null());

        let performer_url = "https://stage.example.org/perform?piece=2";
        entry
            .begin(HostRun {
                project_root: project.path(),
                project_name: "Stage score",
                performance_id: "run-1",
                performer_url: Some(performer_url.into()),
                native_performer_url: Some("http://127.0.0.1:54192/".into()),
                venue_url: None,
            })
            .unwrap();
        let info = metadata();
        assert_eq!(info["protocolVersion"], 2);
        assert_eq!(info["performance"]["performerUrl"], performer_url);
        assert_eq!(
            info["performance"]["nativePerformerUrl"],
            "http://127.0.0.1:54192/"
        );
        assert_eq!(get("assets/sheet.png").status(), StatusCode::NOT_FOUND);
        let intro = |performance_id| {
            agent
                .get(format!("{}__pnds/participation/readme", entry.url()))
                .header("x-pnds-host-id", info["hostId"].as_str().unwrap())
                .header(
                    "x-pnds-project-id",
                    info["performance"]["projectId"].as_str().unwrap(),
                )
                .header("x-pnds-performance-id", performance_id)
                .call()
                .unwrap()
        };
        assert_eq!(intro("previous").status(), StatusCode::CONFLICT);
        assert_eq!(
            intro("run-1").into_body().read_to_string().unwrap(),
            "# Stage score"
        );
        entry.stop().unwrap();
        assert!(metadata()["performance"].is_null());
        assert_eq!(intro("run-1").status(), StatusCode::GONE);
    }
}
