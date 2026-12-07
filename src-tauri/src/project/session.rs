//! Project session: score-server (Node.js) process lifecycle and health
//! polling. See `docs/zh-CN/reference/runtime-contract.md` §3–§12; App-side
//! session behavior in `docs/developer/app-behavior.md` (状态与 Session).
//!
//! Startup order (runtime-contract §8): preflight → (internal: resolve
//! channel plan and boot scsynth) → spawn node → poll health → ready
//! (internal: master stage). Shutdown (§12): SIGTERM → graceful wait →
//! SIGKILL on timeout.

use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::{HashSet, VecDeque};
use std::io::{BufRead, BufReader};
use std::net::UdpSocket;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager};
use tauri_specta::Event as _;

mod stable_entry;
pub use stable_entry::PublicEntrySnapshot;
#[cfg(test)]
use stable_entry::PublicEntryStatus;

mod runtime_health;
pub use runtime_health::RuntimeHealthSnapshot;
#[cfg(test)]
mod runtime_health_tests;
#[cfg(test)]
mod scsynth_tests;
#[cfg(test)]
mod spectrum_tests;

use crate::project::audio::external_volume::{ExternalVolume, ExternalVolumeSnapshot};
use crate::project::audio::{spectrum, BootFailure, BootReadiness, ScsynthStatus};
use crate::project::children::{self, ChildRegistry, ShutdownOutcome, SupervisedChild};
use crate::project::manifest::{load_manifest, Manifest};
use crate::project::preflight;
use crate::types::{AudioMode, SessionStatus};
use runtime_health::{HealthExpectation, ProbeKind, ProbeResult, RuntimeHealthMonitor};

/// Health polling cadence and overall startup timeout (§8).
const HEALTH_POLL_INTERVAL: Duration = Duration::from_millis(500);
const HEALTH_TIMEOUT: Duration = Duration::from_secs(30);
/// Per-request timeout for each health GET.
const HEALTH_REQUEST_TIMEOUT: Duration = Duration::from_millis(800);
/// Number of node stdout/stderr lines kept for error reports (the
/// error-page technical tail, app-behavior「Error Page」).
const OUTPUT_TAIL_LINES: usize = 50;
/// Allow CoreAudio to settle before an explicitly requested Internal boot.
/// Startup and Client participation do not launch an audio prewarm.
const FIRST_BOOT_DELAY: Duration = Duration::from_millis(1500);
const RUNTIME_CLEANUP_PENDING: &str =
    "participation.errors.runtimeCleanup: Previous runtime resources still await cleanup; stop and retry";
/// Issue #93: settle time between the children being reaped and the session
/// log closing, so the output readers can drain the pipes' last buffered
/// lines — losing those final lines is exactly what made past teardown
/// stalls undiagnosable.
const OUTPUT_DRAIN_SETTLE: Duration = Duration::from_millis(100);

// ============================================================================
// Types shared with the frontend
// ============================================================================

/// Runtime-contract §5 health payload. Only the contract fields are modeled; the App must
/// not rely on anything else.
#[derive(Debug, Clone, Serialize, Deserialize, Type, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HealthPayload {
    /// `starting | ready | error | stopping`
    pub status: String,
    #[serde(default)]
    pub project_id: Option<String>,
    #[serde(default)]
    pub audio_mode: Option<String>,
    #[serde(default)]
    pub audio: Option<HealthAudio>,
    #[serde(default)]
    pub score_server: Option<HealthScoreServer>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HealthAudio {
    /// `starting | ready | error | disabled` (disabled = none mode, §9)
    pub status: String,
    #[serde(default)]
    pub target: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HealthScoreServer {
    #[serde(default)]
    #[specta(optional)]
    pub runtime_run_id: Option<String>,
    #[serde(default)]
    pub performer_port: Option<u16>,
    #[serde(default)]
    pub monitor_port: Option<u16>,
    #[serde(default)]
    pub error: Option<String>,
}

/// Session snapshot emitted to the frontend as the `pnds:session` event.
#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SessionSnapshot {
    /// App-owned runtime generation, including legacy managed projects.
    #[serde(default)]
    #[specta(optional)]
    pub runtime_generation: String,
    pub status: SessionStatus,
    pub project_name: Option<String>,
    pub project_path: Option<String>,
    pub audio_mode: Option<AudioMode>,
    pub lan_ip: Option<String>,
    /// #62: the connection address actually injected as `PNDS_HOST_IP` —
    /// the manifest-declared performer address when present, else the
    /// selected LAN IP. The monitor origin and every shareable address
    /// derive from it; `lan_ip` stays the operator's selection fact.
    pub host_address: Option<String>,
    pub osc_target: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub external_volume: Option<ExternalVolumeSnapshot>,
    pub health: Option<HealthPayload>,
    /// Bounded, Rust-owned runtime checks; normal polls do not publish events.
    #[serde(default)]
    #[specta(optional)]
    pub runtime_health: Option<RuntimeHealthSnapshot>,
    /// Actual listeners fixed for this run, independent from selection/drafts.
    #[serde(default)]
    #[specta(optional)]
    pub applied_ports: Option<super::ports::ProjectPorts>,
    pub error: Option<String>,
    pub output_tail: Vec<String>,
    /// Master volume percent for the current session (§7.5).
    pub volume: f32,
    /// Five-stage loading animation dot (1–5); app-behavior「Loading」.
    pub startup_stage: u8,
    /// §7.1: applied channel plan, present for Internal sessions.
    pub channel_plan: Option<crate::project::audio::ChannelPlan>,
    /// Final CoreAudio output device in use (internal sessions).
    pub output_device: Option<String>,
    #[specta(optional)]
    pub output_device_uid: Option<String>,
    #[specta(optional)]
    pub audio_input: Option<crate::project::audio::capture::SessionAudioInput>,
    /// Manifest input count for this Internal run, including runs with input off.
    #[serde(default)]
    #[specta(optional)]
    pub requested_audio_input_channels: u32,
    /// Effective sample rate captured at Internal spawn, independent of pending preferences.
    #[specta(optional)]
    pub applied_sample_rate: Option<u32>,
    /// Operator authorization to show this session in the projection window.
    /// The window waits for an advertised venue page to report readiness.
    pub projection_started: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub projection_venue: Option<ProjectionVenue>,
    /// App-owned QR request/image, restored by both window snapshot mirrors.
    #[serde(default)]
    #[specta(optional)]
    pub performer_qr: Option<super::qr::PerformerQr>,
    /// #140: the trusted-HTTPS entry's own state — independent from the
    /// session status because a healthy local server and a usable entry
    /// are two facts (§15). `off` for every pre-#140-shaped start
    /// (switch off, project undeclared, no session).
    pub https_entry: HttpsEntryState,
    /// App-owned entry for PNDS Clients, including the actual bound LAN port.
    #[serde(default)]
    #[specta(optional)]
    pub client_entry_url: Option<String>,
    #[serde(default)]
    #[specta(optional)]
    pub client_entry_error: Option<String>,
    /// #174: the performance DNS mapping's own state — a mapping the
    /// background daemon holds for THIS session, installed after the
    /// entry gateway binds and verified in-daemon before it counts.
    /// Independent from `https_entry` (DNS reachable ≠ HTTPS serving);
    /// `off` whenever no mapping was requested or the daemon is absent.
    pub dns_mapping: DnsMappingState,
}

/// The active project's audience surface on the local performer listener.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ProjectionVenue {
    pub url: String,
    pub performance_id: String,
}

/// Last successful DSP status observation for the current Internal run.
#[derive(Debug, Clone, Copy, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct CreationAudioStats {
    pub average_cpu: f32,
    pub peak_cpu: f32,
    pub synths: i32,
    #[specta(type = f64)]
    pub observed_at: u64,
}

/// #140: the entry's four states (spec: at least 关闭/准备/就绪/错误).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum HttpsEntryStatus {
    /// No entry this session — the legacy HTTP flow is in effect.
    Off,
    /// Launched and probing; the URL is already fixed and injected.
    Preparing,
    /// The local TLS/HTTP probe succeeded — the URL is served end to
    /// end. This proves the Host-side tunnel only; it never claims
    /// phones' DNS/trust (final device acceptance owns that, §15).
    Ready,
    /// Launch or runtime entry failure — `error` says which step.
    Error,
}

/// #140: the entry facts a snapshot carries (existing session snapshot
/// / typed event — no new channel).
#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct HttpsEntryState {
    pub status: HttpsEntryStatus,
    /// The complete performer root URL fixed for this performance
    /// (`https://domain:port/`) — present from `preparing` on, so the
    /// QR (project-rendered), the menu copy items and this field all
    /// read one value.
    pub url: Option<String>,
    pub error: Option<String>,
}

impl Default for HttpsEntryState {
    fn default() -> Self {
        Self {
            status: HttpsEntryStatus::Off,
            url: None,
            error: None,
        }
    }
}

/// #174: the DNS mapping's three states. There is no `preparing`: the
/// install + in-daemon verify complete synchronously on the local
/// control socket (milliseconds), so a mapping is either live (`ready`,
/// verified) or it failed (`error`, the session itself unaffected).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum DnsMappingStatus {
    /// No mapping this session (switch off, entry off, daemon absent).
    Off,
    /// The daemon holds the mapping and its own verify resolved the
    /// domain to the session's LAN address.
    Ready,
    /// Install or verify failed — `error` says which. The performance
    /// keeps running; phones fall back to manual DNS or the router.
    Error,
}

/// #174: the mapping facts a snapshot carries (existing session
/// snapshot — no new channel).
#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DnsMappingState {
    pub status: DnsMappingStatus,
    pub domain: Option<String>,
    pub ip: Option<String>,
    pub error: Option<String>,
}

impl Default for DnsMappingState {
    fn default() -> Self {
        Self {
            status: DnsMappingStatus::Off,
            domain: None,
            ip: None,
            error: None,
        }
    }
}

// ============================================================================
// Pure / testable helpers
// ============================================================================

/// Locates the bundled Node.js sidecar for the architecture this App was
/// built for. Tauri strips the `-{target-triple}` suffix from `externalBin`
/// sidecars placed next to the executable, so the packaged file is just `node`.
pub fn node_binary_path() -> Result<PathBuf, String> {
    crate::project::sidecars::resolve("node", "node").ok_or_else(|| {
        "Embedded Node.js runtime not found.\nRun `npm run node:fetch` and try again.".to_string()
    })
}

/// What to start (v1.3.2, issue #77): the conceptual inputs of one
/// score-server start as a single record, instead of positional
/// parameters widening through the layers (command → `start` →
/// `start_generation` → `build_score_server_env`). The command boundary
/// constructs it once; v1.4.0's hub variables (spec #57) will land as
/// fields here without widening a single downstream signature.
///
/// The first four fields are the user's intent. The resolved fields fill
/// in along the way — `start_generation` performs internal mode's audio
/// resolution and settles the OSC target actually injected — so the env
/// construction reads everything from this one record.
pub struct StartRequest {
    require_idle: bool,
    /// The named LAN participation route is available only to explicit starts.
    participation_role: Option<crate::lan_discovery::LanNodeRole>,
    /// Exact App resources verified for this start, never guessed from project files.
    pub shared_libraries: crate::project::shared_libraries::ResolvedLibraries,
    /// Score project root directory.
    pub path: String,
    /// Requested audio mode; must be manifest-supported.
    pub mode: AudioMode,
    /// The user-selected LAN IPv4 (§4) — becomes `PNDS_HOST_IP`.
    pub lan_ip: String,
    /// User OSC target (§9); required for external mode. Internal mode
    /// ignores it and allocates the dynamic loopback target.
    pub osc_target: Option<String>,
    /// Resolved during start (internal only, §7.1): the N/H/K/B plan.
    pub channel_plan: Option<crate::project::audio::ChannelPlan>,
    /// Resolved during start (internal only): the CoreAudio device the
    /// session actually runs on.
    pub output_device: Option<String>,
    /// Resolved during start: the OSC target actually injected —
    /// internal's dynamic loopback, external's validated user target.
    pub resolved_osc_target: Option<String>,
    /// Resolved during start (#58): the telematic hub variables injected
    /// when the manifest declares `telematic` and the App-global node
    /// config is complete. Orthogonal to the audio mode — every mode
    /// carries them or none does. `None` injects nothing, silently.
    pub hub: Option<HubInjection>,
    /// Resolved during start (#62): the manifest-declared performer
    /// address that REPLACES the value injected as `PNDS_HOST_IP` (the
    /// Project keeps reading the same variable — zero project changes).
    /// `None` (undeclared) keeps the selected LAN IP, exactly today's
    /// behavior; the snapshot's `host_address` and every URL the App
    /// derives (monitor origin, shareable addresses) follow this value.
    pub performer_address: Option<String>,
    /// Resolved during start (#140): the complete performer root URL
    /// injected as `PNDS_PERFORMER_URL` when the trusted-HTTPS entry is
    /// live for this performance (§3/§15). `None` (entry off / project
    /// undeclared / start not launched it) injects nothing — the
    /// project reads the variable's absence and stays on the HTTP flow.
    pub performer_url: Option<String>,
    participation_run_id: Option<String>,
}

/// #58: the four telematic hub variables one start may inject (TND's
/// frozen contract): `PNDS_NODE_ID` / `PNDS_HUB_URL` / `PNDS_HUB_TOKEN` /
/// `PNDS_HUB_ROOM`. All-or-nothing by construction — the resolver only
/// produces this when the manifest declares capability and the global
/// node config is complete.
#[derive(Debug, Clone)]
pub struct HubInjection {
    pub node_id: String,
    pub url: String,
    pub token: String,
    pub room: String,
}

impl StartRequest {
    /// The command boundary's constructor: intent only, the resolved
    /// fields start empty and fill in during `start_generation`.
    pub fn new(path: String, mode: AudioMode, lan_ip: String, osc_target: Option<String>) -> Self {
        Self {
            require_idle: false,
            participation_role: Some(crate::lan_discovery::LanNodeRole::Host),
            path,
            mode,
            lan_ip,
            osc_target,
            channel_plan: None,
            output_device: None,
            resolved_osc_target: None,
            hub: None,
            performer_address: None,
            performer_url: None,
            participation_run_id: None,
            shared_libraries: Default::default(),
        }
    }

    #[cfg(any(test, feature = "native-client-fixture"))]
    pub fn private(mut self) -> Self {
        self.participation_role = None;
        self
    }

    pub fn for_creation(mut self) -> Self {
        self.participation_role = Some(crate::lan_discovery::LanNodeRole::Creation);
        self
    }

    pub fn for_merge_candidate(mut self) -> Self {
        self.require_idle = true;
        self.participation_role = Some(crate::lan_discovery::LanNodeRole::Creation);
        self
    }

    /// #62: the connection address actually injected as `PNDS_HOST_IP` —
    /// the resolved performer address when declared, else the selected
    /// LAN IP (the frontend's `effectiveHostAddress` mirrors this).
    pub fn host_address(&self) -> &str {
        self.performer_address.as_deref().unwrap_or(&self.lan_ip)
    }
}

/// #58: resolves the hub injection for one start. Injects only when the
/// manifest declares `telematic: true` AND all three global node fields
/// (node name / hub URL / token) hold non-blank values — completeness
/// only, never connectivity. The room is ALWAYS derived, never
/// hand-written: `{manifest.id}_{group}` with the per-project group
/// (「Room」dropdown, 1..=3, default 1) — same work + same group = same
/// room; a different work or group is invisible to this one (ADR-0004).
pub fn resolve_hub_injection(
    manifest: &Manifest,
    prefs: &crate::types::AppPreferences,
) -> Option<HubInjection> {
    if !manifest.telematic() {
        return None;
    }
    let non_blank = |value: Option<&String>| {
        value
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    };
    // All three present or nothing — partial config never injects.
    let node_id = non_blank(prefs.node_name.as_ref())?;
    let url = non_blank(prefs.hub_url.as_ref())?;
    let token = non_blank(prefs.hub_token.as_ref())?;
    let group = prefs.hub_rooms.get(&manifest.id).copied().unwrap_or(1);
    let id = &manifest.id;
    Some(HubInjection {
        node_id,
        url,
        token,
        room: format!("{id}_{group}"),
    })
}

/// #140: the complete performer root URL fixed at start — protocol,
/// domain and the ACTUAL port, trailing slash root. One constructor so
/// the injected env var, the snapshot field and every display read the
/// same spelling.
pub fn performer_entry_url(domain: &str, port: u16) -> String {
    format!("https://{domain}:{port}/")
}

/// #140/#141: the entry facts `start_generation` still needs after the
/// gateway handle is installed — the handle itself goes into the session
/// the moment it binds (see `start_generation`), so no failure window can
/// ever hold a bound listener outside `teardown_children`'s reach.
struct LiveEntry {
    url: String,
    domain: String,
    probe_addr: std::net::SocketAddr,
}

/// Owned HTTPS integration fixtures can trust their own in-process test CA.
#[cfg(test)]
struct FixtureHttpsRoots(rustls::RootCertStore);

/// #140: everything a start needs to open the entry gateway — URL,
/// domain/port and the revalidated chain/key. Computed before any
/// child spawns; consumed by `start_generation`.
#[derive(Debug)]
pub struct EntryLaunch {
    pub url: String,
    pub domain: String,
    pub port: u16,
    pub chain: Vec<rustls::pki_types::CertificateDer<'static>>,
    pub key: rustls::pki_types::PrivateKeyDer<'static>,
}

/// #140: resolves whether this start opens the trusted-HTTPS entry.
///
/// Activation is operator switch × explicit HTTPS need × full-URL
/// compatibility × valid material: `httpsEnabled == true` AND
/// `scoreServer.needsHttps == true` AND
/// `scoreServer.supportsPerformerUrl == true` AND the stored chain/key
/// revalidates for the configured domain right now (public anchors,
/// same rules as the import). A missing switch, need or capability →
/// `Ok(None)`, the HTTP flow, without reading HTTPS configuration.
///
/// Switch on × need on × capability on × configuration broken → `Err`:
/// the start itself fails with the actionable message. A project that
/// needs and supports the entry never silently falls back to HTTP; the
/// operator fixes the material or turns the switch off.
pub fn resolve_entry_launch(
    app_data: &Path,
    prefs: &crate::types::AppPreferences,
    manifest: &Manifest,
    anchors: &[webpki::types::TrustAnchor<'_>],
    now: std::time::SystemTime,
) -> Result<Option<EntryLaunch>, String> {
    if prefs.https_enabled != Some(true) {
        return Ok(None);
    }
    if manifest.score_server.needs_https != Some(true) {
        return Ok(None);
    }
    if manifest.score_server.supports_performer_url != Some(true) {
        return Ok(None);
    }
    let domain = prefs
        .https_domain
        .as_deref()
        .map(str::trim)
        .filter(|d| !d.is_empty())
        .ok_or_else(|| {
            "The HTTPS entry is enabled but no domain is configured — set it in 设置 → 可信 HTTPS."
                .to_string()
        })?;
    let domain = crate::https::validate_https_domain(domain)
        .map_err(|e| format!("The HTTPS entry domain is not usable: {e}"))?;
    let port = prefs.https_port.ok_or_else(|| {
        "The HTTPS entry is enabled but no port is configured — set it in 设置 → 可信 HTTPS."
            .to_string()
    })?;
    crate::https::validate_https_port(port)
        .map_err(|e| format!("The HTTPS entry port is not usable: {e}"))?;
    let (chain, key) =
        crate::https::launch_material(app_data, &domain, anchors, now).map_err(|problem| {
            format!(
                "The HTTPS entry certificate is not launch-ready ({:?}): {}",
                problem.code, problem.detail
            )
        })?;
    Ok(Some(EntryLaunch {
        url: performer_entry_url(&domain, port),
        domain,
        port,
        chain,
        key,
    }))
}

/// #174: whether a start installs the performance DNS mapping. The
/// activation gate is the operator's service switch × the HTTPS entry
/// actually launching this start (`resolve_entry_launch` = `Ok(Some)`):
/// the mapping serves the entry's domain, so an HTTP-flow start never
/// maps. The daemon's own reachability is NOT part of this decision —
/// an absent daemon surfaces as a mapping error on the snapshot
/// (independent fact), never as a start failure.
pub fn resolve_dns_mapping(
    prefs: &crate::types::AppPreferences,
    entry_launch: Option<&EntryLaunch>,
) -> Option<String> {
    if prefs.dns_enabled != Some(true) {
        return None;
    }
    entry_launch.map(|launch| launch.domain.clone())
}

/// Environment variables injected into the score server (§3, §6, §7),
/// read from the start record (issue #77). `none` mode receives only
/// `PNDS_HOST_IP`. Internal receives the dynamic OSC target plus the
/// session channel plan: `PNDS_AUDIO_OUTPUT_BUS = B` (private bus
/// start) and `PNDS_AUDIO_OUTPUT_CHANNELS = N` (declared project
/// outputs) — never a hardcoded stereo pair.
pub fn build_score_server_env(request: &StartRequest) -> Vec<(String, String)> {
    // #62: a manifest-declared performer address replaces the injected
    // host value (the Project keeps reading the same variable); undeclared
    // falls back to the selected LAN IP — exactly today's behavior.
    let mut env = vec![(
        "PNDS_HOST_IP".to_string(),
        request.host_address().to_string(),
    )];
    match request.mode {
        AudioMode::Internal => {
            env.push((
                "PNDS_OSC_TARGET".to_string(),
                request
                    .resolved_osc_target
                    .as_deref()
                    .expect("internal mode requires the resolved OSC target")
                    .to_string(),
            ));
            let plan = request
                .channel_plan
                .as_ref()
                .expect("internal mode requires the resolved channel plan");
            env.push((
                "PNDS_AUDIO_OUTPUT_BUS".to_string(),
                plan.private_bus_start.to_string(),
            ));
            env.push((
                "PNDS_AUDIO_OUTPUT_CHANNELS".to_string(),
                plan.project_channels.to_string(),
            ));
            env.push((
                "PNDS_AUDIO_INPUT_CHANNELS".to_string(),
                plan.input_channels.to_string(),
            ));
        }
        AudioMode::External => {
            env.push((
                "PNDS_OSC_TARGET".to_string(),
                request
                    .resolved_osc_target
                    .as_deref()
                    .expect("external mode requires the validated OSC target")
                    .to_string(),
            ));
        }
        AudioMode::None => {}
    }
    // #58: the telematic hub variables ride every mode — they address the
    // score server's outbound hub connection, not its audio graph. The
    // token travels here as its own variable, never inside the URL.
    if let Some(hub) = &request.hub {
        env.push(("PNDS_NODE_ID".to_string(), hub.node_id.clone()));
        env.push(("PNDS_HUB_URL".to_string(), hub.url.clone()));
        env.push(("PNDS_HUB_TOKEN".to_string(), hub.token.clone()));
        env.push(("PNDS_HUB_ROOM".to_string(), hub.room.clone()));
    }
    // #140 (§3/§15): the complete performer root URL — injected only
    // when the trusted-HTTPS entry is live for this performance. The
    // project's external addresses prefer it over anything derived
    // from PNDS_HOST_IP; absence = the legacy HTTP flow.
    if let Some(url) = &request.performer_url {
        env.push(("PNDS_PERFORMER_URL".to_string(), url.clone()));
    }
    if let Some(run_id) = &request.participation_run_id {
        env.push(("PNDS_PARTICIPATION_RUN_ID".into(), run_id.clone()));
    }
    if !request.shared_libraries.is_empty() {
        env.push((
            "PNDS_SHARED_LIBRARIES".into(),
            serde_json::to_string(&request.shared_libraries)
                .expect("serializable shared libraries"),
        ));
    }
    env
}

/// Allocates a free local UDP port for scsynth (§7.2). The port is released
/// immediately; scsynth binds it at session start.
pub fn allocate_udp_port() -> Result<u16, String> {
    let socket = UdpSocket::bind(("127.0.0.1", 0))
        .map_err(|e| format!("Failed to allocate a local UDP port: {e}"))?;
    socket
        .local_addr()
        .map(|a| a.port())
        .map_err(|e| format!("Failed to read allocated UDP port: {e}"))
}

/// Enumerates usable LAN IPv4 addresses (§4). Loopback and recognized
/// VPN tunnel interfaces cannot serve as the venue's performer address.
pub fn list_lan_addresses() -> Result<Vec<String>, String> {
    let addrs = if_addrs::get_if_addrs().map_err(|e| format!("Failed to list interfaces: {e}"))?;
    Ok(lan_addresses_from_interfaces(addrs))
}

fn lan_addresses_from_interfaces(addrs: Vec<if_addrs::Interface>) -> Vec<String> {
    let mut ips: Vec<String> = addrs
        .into_iter()
        .filter(|iface| {
            // Classify the interface, not its private IP range: a venue
            // may legitimately use 10/8 or 172.16/12. Mesl's macOS TUN
            // adapter is utun, just like other NetworkExtension VPNs.
            !["utun", "tun", "tap", "ppp", "ipsec", "wg", "tailscale"]
                .iter()
                .any(|prefix| iface.name.starts_with(prefix))
        })
        .filter_map(|iface| match iface.addr {
            if_addrs::IfAddr::V4(v4) if !v4.ip.is_loopback() => Some(v4.ip.to_string()),
            _ => None,
        })
        .collect();
    ips.sort();
    ips.dedup();
    ips
}

/// One health GET against the performer port. Errors (connection refused,
/// timeout, bad JSON) all mean "not ready yet" to the polling loop.
pub(crate) fn fetch_health(performer_port: u16) -> Result<HealthPayload, String> {
    fetch_health_with_agent(&health_agent(), performer_port)
}

fn health_agent() -> ureq::Agent {
    ureq::Agent::config_builder()
        .proxy(None)
        .timeout_global(Some(HEALTH_REQUEST_TIMEOUT))
        .max_redirects(0)
        .build()
        .into()
}

fn fetch_health_with_agent(
    agent: &ureq::Agent,
    performer_port: u16,
) -> Result<HealthPayload, String> {
    let url = format!(
        "http://127.0.0.1:{performer_port}{}",
        crate::https::HEALTH_PATH
    );
    let body = agent
        .get(&url)
        .call()
        .map_err(|e| format!("health request failed: {e}"))?
        .into_body()
        .into_with_config()
        .limit(256 * 1024)
        .read_to_string()
        .map_err(|e| format!("health read failed: {e}"))?;
    serde_json::from_str(&body).map_err(|e| format!("health payload is not valid JSON: {e}"))
}

// ============================================================================
// Session manager
// ============================================================================

/// Only confirmed managed-process teardown can mint this run-scoped proof.
#[derive(Clone)]
pub(crate) struct RetiredRecordingRun {
    generation: String,
}
impl RetiredRecordingRun {
    pub(crate) fn generation(&self) -> &str {
        &self.generation
    }
}

struct ScsynthProcess {
    generation: u64,
    child: SupervisedChild,
    port: u16,
    master_ready: bool,
}

impl ScsynthProcess {
    fn new(generation: u64, child: SupervisedChild, port: u16) -> Self {
        Self {
            generation,
            child,
            port,
            master_ready: false,
        }
    }
}

enum CleanupChild {
    ScoreServer(SupervisedChild),
    Scsynth {
        process: ScsynthProcess,
        send_quit: bool,
    },
}

impl CleanupChild {
    fn id(&self) -> u32 {
        match self {
            Self::ScoreServer(child) => child.id(),
            Self::Scsynth { process, .. } => process.child.id(),
        }
    }
}

struct RuntimeTeardown {
    children: Vec<CleanupChild>,
    entries: Vec<Arc<crate::participation_host::HostEntry>>,
    admission: Option<Arc<crate::participation_host::HostEntry>>,
    gateway: Option<crate::gateway::GatewayHandle>,
    dns_mapping: Option<Arc<crate::dns::MappingLease>>,
    analyzer: Option<spectrum::SpectrumAnalyzer>,
    log_generation: Option<u64>,
}

/// The start call owns the route and any booting child until handoff or
/// cleanup. The reservation outlives Stop's retirement of the generation.
struct ScsynthBoot<'a> {
    inner: &'a Mutex<SessionInner>,
    generation: u64,
}

impl Drop for ScsynthBoot<'_> {
    fn drop(&mut self) {
        let mut inner = self.inner.lock().unwrap_or_else(|error| error.into_inner());
        if inner.scsynth_boot == Some(self.generation) {
            inner.scsynth_boot = None;
            inner.release_runtime_if_settled();
        }
    }
}

struct SessionInner {
    status: SessionStatus,
    /// Shared with in-flight start calls, through startup and bounded cleanup.
    runtime_lease: Option<Arc<crate::project::runtime_gate::RuntimeLease>>,
    teardown_count: u32,
    /// Unknown durable ownership cannot be cleared merely by reaping the
    /// handles we still know about in memory.
    registry_cleanup_unconfirmed: bool,
    /// The node score server and the scsynth engine, held through their
    /// `SupervisedChild` lifecycle (spawn-recorded → bounded shutdown).
    child: Option<SupervisedChild>,
    /// scsynth and its OSC state move together through Internal teardown.
    scsynth: Option<ScsynthProcess>,
    scsynth_boot: Option<u64>,
    project_name: Option<String>,
    project_path: Option<String>,
    #[cfg(target_os = "macos")]
    controller_scope: Option<crate::controller_mapping::ControllerScope>,
    /// Ports from the manifest applied at start, never from a later selection/edit.
    applied_score_ports: Option<[u16; 2]>,
    runtime_sockets: Option<[std::net::TcpListener; 2]>,
    runtime_run_id: Option<String>,
    /// Actual score child birth identity, retained while its handle drains.
    applied_score_process: Option<children::ManagedChildIdentity>,
    audio_mode: Option<AudioMode>,
    lan_ip: Option<String>,
    /// #62: the injected connection address (see `SessionSnapshot`).
    host_address: Option<String>,
    osc_target: Option<String>,
    external_volume: Option<ExternalVolume>,
    health: Option<HealthPayload>,
    runtime_health: Option<RuntimeHealthSnapshot>,
    creation_audio_stats: Option<CreationAudioStats>,
    creation_audio_analyzer: Option<spectrum::SpectrumAnalyzer>,
    next_analyzer_serial: u64,
    error: Option<String>,
    output_tail: VecDeque<String>,
    /// Master volume percent; every new session starts at 100 (§7.5).
    volume: f32,
    /// app-behavior「Loading」: five-stage progression (1–5).
    startup_stage: u8,
    /// §7.1: internal channel plan (N/H/K/B) for the running session.
    channel_plan: Option<crate::project::audio::ChannelPlan>,
    /// Final output device name for the running internal session.
    output_device: Option<String>,
    output_device_uid: Option<String>,
    requested_audio_input_channels: u32,
    applied_sample_rate: Option<u32>,
    /// #130: the projection start gate — see `SessionSnapshot`.
    projection_started: bool,
    performer_qr: super::qr::Display,
    /// #140: the running entry gateway, owned exactly as long as the
    /// session (bound before the children spawn; closed by
    /// `teardown_children` on every exit path).
    gateway: Option<crate::gateway::GatewayHandle>,
    /// Retained while the App is online so Stop is distinguishable from a
    /// network outage. Only its current run is revoked during teardown.
    participation_host: Option<Arc<crate::participation_host::HostEntry>>,
    participation_role: Option<crate::lan_discovery::LanNodeRole>,
    host_entry_error: Option<String>,
    supports_client_entry: bool,
    supports_client_projection: bool,
    participation_run_id: Option<String>,
    client_entry_error: Option<String>,
    /// #140: the entry state — see `SessionSnapshot`.
    https_entry: HttpsEntryState,
    /// #174: the DNS mapping state — see `SessionSnapshot`.
    dns_mapping: DnsMappingState,
    /// Owns even an uncertain or still-installing mapping. Report reset
    /// never discards this handle; only teardown takes and revokes it.
    dns_mapping_lease: Option<Arc<crate::dns::MappingLease>>,
    /// Incremented on every start/stop so stale supervisor threads exit.
    generation: u64,
    recording_source: Option<crate::recording::LaunchSource>,
    score_run_generation: Option<u64>,
    retired_recording_runs: Vec<RetiredRecordingRun>,
    pending_recording_retirements: HashSet<u64>,
    cleanup_children: Vec<CleanupChild>,
    cleanup_entries: Vec<Arc<crate::participation_host::HostEntry>>,
    /// §12: per-session log file.
    logger: Option<crate::project::logs::SessionLogger>,
    /// Issue #93: the generation whose children the open logger belongs to.
    /// Output readers persist only while this matches their generation —
    /// through their own session's teardown (the shutdown diagnostics this
    /// log exists for) but never into a newer session's log.
    logger_generation: Option<u64>,
    /// App-Nap prevention held while the session is live (see
    /// process_activity.rs); refreshed on every state publication.
    process_activity: Option<crate::process_activity::ProcessActivity>,
}

impl Default for SessionInner {
    fn default() -> Self {
        Self {
            status: SessionStatus::Idle,
            runtime_lease: None,
            teardown_count: 0,
            registry_cleanup_unconfirmed: false,
            child: None,
            scsynth: None,
            scsynth_boot: None,
            project_name: None,
            project_path: None,
            #[cfg(target_os = "macos")]
            controller_scope: None,
            applied_score_ports: None,
            runtime_sockets: None,
            runtime_run_id: None,
            applied_score_process: None,
            audio_mode: None,
            lan_ip: None,
            host_address: None,
            osc_target: None,
            external_volume: None,
            health: None,
            runtime_health: None,
            creation_audio_stats: None,
            creation_audio_analyzer: None,
            next_analyzer_serial: 0,
            error: None,
            output_tail: VecDeque::new(),
            volume: crate::project::audio::DEFAULT_VOLUME_PERCENT,
            startup_stage: 0,
            channel_plan: None,
            output_device: None,
            output_device_uid: None,
            requested_audio_input_channels: 0,
            applied_sample_rate: None,
            projection_started: false,
            performer_qr: super::qr::Display::default(),
            gateway: None,
            participation_host: None,
            participation_role: None,
            host_entry_error: None,
            supports_client_entry: false,
            supports_client_projection: false,
            participation_run_id: None,
            client_entry_error: None,
            https_entry: HttpsEntryState::default(),
            dns_mapping: DnsMappingState::default(),
            dns_mapping_lease: None,
            generation: 0,
            recording_source: None,
            score_run_generation: None,
            retired_recording_runs: Vec::new(),
            pending_recording_retirements: HashSet::new(),
            cleanup_children: Vec::new(),
            cleanup_entries: Vec::new(),
            logger: None,
            logger_generation: None,
            process_activity: None,
        }
    }
}

impl SessionInner {
    #[cfg(target_os = "macos")]
    fn controller_monitor_scope(
        &self,
        generation: &str,
    ) -> Option<&crate::controller_mapping::ControllerScope> {
        if self.generation.to_string() == generation
            && matches!(self.status, SessionStatus::Ready | SessionStatus::Error)
        {
            self.controller_scope.as_ref()
        } else {
            None
        }
    }

    fn is_starting(&self, generation: u64) -> bool {
        self.generation == generation && self.status == SessionStatus::Starting
    }

    fn scsynth_port(&self) -> Option<u16> {
        self.scsynth.as_ref().map(|process| process.port)
    }

    fn has_ready_internal_audio(&self, generation: u64) -> bool {
        self.generation == generation
            && self.status == SessionStatus::Ready
            && self.audio_mode == Some(AudioMode::Internal)
            && self
                .scsynth
                .as_ref()
                .is_some_and(|process| process.master_ready)
    }

    fn has_active_session(&self) -> bool {
        matches!(
            self.status,
            SessionStatus::Starting | SessionStatus::Ready | SessionStatus::Stopping
        ) || self.child.is_some()
            || self.scsynth.is_some()
            || self.gateway.is_some()
            || self.dns_mapping_lease.is_some()
            || self.registry_cleanup_unconfirmed
            || self.has_cleanup_work()
    }

    fn has_cleanup_work(&self) -> bool {
        self.teardown_count > 0
            || self.scsynth_boot.is_some()
            || !self.cleanup_children.is_empty()
            || !self.cleanup_entries.is_empty()
    }

    fn release_runtime_if_settled(&mut self) {
        if matches!(self.status, SessionStatus::Idle | SessionStatus::Error)
            && !self.has_cleanup_work()
            && !self.registry_cleanup_unconfirmed
            && self.child.is_none()
            && self.scsynth.is_none()
            && self.gateway.is_none()
            && self.dns_mapping_lease.is_none()
        {
            self.runtime_lease = None;
        }
    }

    fn snapshot(&self) -> SessionSnapshot {
        SessionSnapshot {
            runtime_generation: self.generation.to_string(),
            status: self.status,
            project_name: self.project_name.clone(),
            project_path: self.project_path.clone(),
            audio_mode: self.audio_mode,
            lan_ip: self.lan_ip.clone(),
            host_address: self.host_address.clone(),
            osc_target: self.osc_target.clone(),
            external_volume: self.external_volume.as_ref().map(ExternalVolume::snapshot),
            health: self.health.clone(),
            runtime_health: self.runtime_health.clone(),
            applied_ports: self
                .applied_score_ports
                .map(|ports| super::ports::ProjectPorts {
                    performer_port: ports[0],
                    monitor_port: ports[1],
                }),
            error: self.error.clone(),
            output_tail: self.output_tail.iter().cloned().collect(),
            volume: self.volume,
            startup_stage: self.startup_stage,
            channel_plan: self.channel_plan.clone(),
            output_device: self.output_device.clone(),
            output_device_uid: self.output_device_uid.clone(),
            audio_input: self
                .scsynth
                .as_ref()
                .and_then(|process| process.child.audio_capture())
                .map(|capture| capture.input.clone()),
            requested_audio_input_channels: self.requested_audio_input_channels,
            applied_sample_rate: self.applied_sample_rate,
            projection_started: self.projection_started,
            projection_venue: self.local_projection_venue(),
            performer_qr: self
                .performer_qr
                .snapshot()
                .filter(|qr| self.performer_url().as_ref() == Some(&qr.url)),
            https_entry: self.https_entry.clone(),
            client_entry_url: self.participation_host.as_ref().map(|entry| entry.url()),
            client_entry_error: self.client_entry_error.clone(),
            dns_mapping: self.dns_mapping.clone(),
        }
    }

    fn queue_children_for_teardown(&mut self) {
        if let Some(child) = self.child.take() {
            if let Some(generation) = self.score_run_generation.take() {
                self.pending_recording_retirements.insert(generation);
            }
            self.cleanup_children.push(CleanupChild::ScoreServer(child));
        }
        if let Some(process) = self.scsynth.take() {
            self.cleanup_children.push(CleanupChild::Scsynth {
                process,
                send_quit: true,
            });
        }
    }

    fn take_teardown(&mut self, retry_pending_audio: bool) -> RuntimeTeardown {
        if let Some(entry) = &self.participation_host {
            entry.clear_run();
        }
        self.teardown_count += 1;
        self.runtime_sockets.take();
        self.creation_audio_stats = None;
        self.queue_children_for_teardown();
        let children = std::mem::take(&mut self.cleanup_children);
        let children = if retry_pending_audio {
            children
        } else {
            // A failed boot has already attempted its own shutdown. Keep that
            // handle for an explicit Stop or Retry instead of waiting twice.
            let (children, pending) = children.into_iter().partition(|child| {
                !matches!(
                    child,
                    CleanupChild::Scsynth {
                        send_quit: false,
                        ..
                    }
                )
            });
            self.cleanup_children = pending;
            children
        };
        RuntimeTeardown {
            children,
            entries: std::mem::take(&mut self.cleanup_entries),
            admission: self.participation_host.clone(),
            gateway: self.gateway.take(),
            dns_mapping: self.dns_mapping_lease.take(),
            analyzer: self.creation_audio_analyzer.take(),
            log_generation: self.logger_generation,
        }
    }

    fn reset_run_state(&mut self) {
        self.performer_qr.reset();
        // Replacement teardown can still use the exact handles even if
        // the registry is unreadable.
        self.queue_children_for_teardown();
        self.project_name = None;
        self.project_path = None;
        #[cfg(target_os = "macos")]
        {
            self.controller_scope = None;
        }
        self.applied_score_ports = None;
        self.runtime_sockets = None;
        self.runtime_run_id = None;
        self.applied_score_process = None;
        self.participation_role = None;
        self.supports_client_entry = false;
        self.supports_client_projection = false;
        self.participation_run_id = None;
        self.client_entry_error = None;
        self.audio_mode = None;
        self.lan_ip = None;
        self.host_address = None;
        self.osc_target = None;
        self.external_volume = None;
        self.health = None;
        self.runtime_health = None;
        self.creation_audio_stats = None;
        self.creation_audio_analyzer = None;
        self.error = None;
        self.output_tail.clear();
        self.volume = crate::project::audio::DEFAULT_VOLUME_PERCENT;
        self.channel_plan = None;
        self.output_device = None;
        self.output_device_uid = None;
        self.requested_audio_input_channels = 0;
        self.applied_sample_rate = None;
        self.startup_stage = 0;
        // #130: every Load/switch re-gates the projection to 简介 — the
        // next work's monitor is never revealed by the previous one's
        // 开演.
        self.projection_started = false;
        // #140: the entry resets with the run (the gateway itself is
        // closed by `teardown_children` — this only clears the reported
        // state for whatever comes next).
        self.https_entry = HttpsEntryState::default();
        // #174: the mapping report clears with the run (the daemon-side
        // revoke itself happens in `teardown_children` — this only
        // clears the snapshot's view for whatever comes next).
        self.dns_mapping = DnsMappingState::default();
    }

    fn performer_url(&self) -> Option<String> {
        super::qr::performer_url(
            self.status,
            self.host_address.as_deref().or(self.lan_ip.as_deref()),
            self.applied_score_ports
                .map(|ports| ports[0])
                .or_else(|| self.health.as_ref()?.score_server.as_ref()?.performer_port),
            &self.https_entry,
        )
    }
}

#[derive(Debug, Clone, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct CreationRuntime {
    pub generation: String,
    pub snapshot: SessionSnapshot,
    pub project_root: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub merge: Option<super::merge_runtime::GitMergeRuntimeOwner>,
}

impl CreationRuntime {
    fn new(generation: u64, snapshot: SessionSnapshot) -> Self {
        let project_root = snapshot
            .project_path
            .as_deref()
            .and_then(|path| std::fs::canonicalize(path).ok())
            .map(|root| root.to_string_lossy().into_owned());
        Self {
            generation: generation.to_string(),
            snapshot,
            project_root,
            merge: None,
        }
    }
}

/// Tauri-managed session state. One running project at a time (app-behavior「状态与 Session」).
pub struct SessionManager {
    inner: Arc<Mutex<SessionInner>>,
    analyzer_control: Mutex<()>,
}

enum RuntimeProbeObservation {
    Project(HealthPayload),
    Audio(ScsynthStatus),
}

/// One set of reusable local clients, owned by the existing running watchdog.
/// No timer threads, process scans or project files are needed for these probes.
struct RuntimeHealthProbes {
    expected: HealthExpectation,
    monitor: RuntimeHealthMonitor,
    http: ureq::Agent,
    audio: Option<crate::project::audio::OscClient>,
    audio_port: Option<u16>,
}

impl RuntimeHealthProbes {
    fn new(inner: &SessionInner) -> Option<Self> {
        inner.child.as_ref()?;
        let health = inner.health.as_ref()?;
        let ports = inner.applied_score_ports?;
        let mode = inner.audio_mode?;
        Some(Self {
            expected: HealthExpectation {
                project_id: health.project_id.clone()?,
                audio_mode: mode,
                osc_target: inner.osc_target.clone(),
                performer_port: ports[0],
                monitor_port: ports[1],
                run_id: inner.runtime_run_id.clone(),
            },
            monitor: RuntimeHealthMonitor::new(
                mode == AudioMode::Internal,
                Instant::now(),
                runtime_timestamp(),
            ),
            http: health_agent(),
            audio: None,
            audio_port: inner.scsynth_port(),
        })
    }

    fn poll(&mut self, kind: ProbeKind) -> (ProbeResult, Option<RuntimeProbeObservation>) {
        match kind {
            ProbeKind::Project => {
                match fetch_health_with_agent(&self.http, self.expected.performer_port) {
                    Ok(health) => {
                        let result = runtime_health::classify_health(&health, &self.expected);
                        (result, Some(RuntimeProbeObservation::Project(health)))
                    }
                    Err(error) => (ProbeResult::Unconfirmed(error), None),
                }
            }
            ProbeKind::Audio => {
                let result = (|| {
                    let port = self
                        .audio_port
                        .ok_or("Internal audio has no owned OSC port")?;
                    if self.audio.is_none() {
                        self.audio = Some(crate::project::audio::OscClient::connect(&format!(
                            "127.0.0.1:{port}"
                        ))?);
                    }
                    self.audio
                        .as_ref()
                        .expect("connected audio probe")
                        .check_status(Duration::from_millis(500))
                })();
                match result {
                    Ok(status) => (
                        ProbeResult::Healthy,
                        Some(RuntimeProbeObservation::Audio(status)),
                    ),
                    Err(error) => (ProbeResult::Unconfirmed(error), None),
                }
            }
        }
    }
}

fn runtime_timestamp() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .try_into()
        .unwrap_or(u64::MAX)
}

impl Default for SessionManager {
    fn default() -> Self {
        Self {
            inner: Arc::new(Mutex::new(SessionInner {
                status: SessionStatus::Idle,
                volume: crate::project::audio::DEFAULT_VOLUME_PERCENT,
                ..Default::default()
            })),
            analyzer_control: Mutex::new(()),
        }
    }
}

impl SessionManager {
    pub(crate) fn creation_audio_stats(
        &self,
        generation: &str,
    ) -> Result<Option<CreationAudioStats>, String> {
        let generation = generation
            .parse()
            .map_err(|_| "Invalid audio runtime generation")?;
        let inner = self.lock();
        if !inner.has_ready_internal_audio(generation) {
            return Err("A current Internal audio runtime is required".into());
        }
        Ok(inner.creation_audio_stats)
    }

    /// The main creation shell enables the analyzer only while it owns a
    /// visible spectrum. Session retirement independently releases its tap.
    pub(crate) fn set_creation_audio_analyzer<R: tauri::Runtime>(
        &self,
        app: AppHandle<R>,
        generation: String,
        enabled: bool,
    ) -> Result<(), String> {
        let expected = generation
            .parse()
            .map_err(|_| "Invalid audio runtime generation")?;
        let _control = self
            .analyzer_control
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let (port, plan, sample_rate, serial) = {
            let mut inner = self.lock();
            if !inner.has_ready_internal_audio(expected) {
                return Err("A current Internal audio runtime is required".into());
            }
            if !enabled {
                inner.creation_audio_analyzer = None;
                return Ok(());
            }
            if inner.creation_audio_analyzer.is_some() {
                return Ok(());
            }
            let port = inner
                .scsynth_port()
                .ok_or("Internal audio has no OSC port")?;
            let plan = inner
                .channel_plan
                .clone()
                .ok_or("Missing audio channel plan")?;
            let sample_rate = inner
                .applied_sample_rate
                .ok_or("Missing audio sample rate")?;
            let serial = inner.next_analyzer_serial;
            inner.next_analyzer_serial = serial.wrapping_add(1);
            (port, plan, sample_rate, serial)
        };

        // Register and load without holding the session lock. A restart can
        // still retire the run while the old scsynth answers these requests.
        let mut analyzer =
            spectrum::SpectrumAnalyzer::prepare(port, serial, plan.project_channels)?;
        let mut inner = self.lock();
        if !inner.has_ready_internal_audio(expected) || inner.scsynth_port() != Some(port) {
            return Err("The Internal audio runtime changed while starting the spectrum".into());
        }
        let state = Arc::downgrade(&self.inner);
        analyzer.start(plan.private_bus_start, move |magnitudes| {
            let Some(state) = state.upgrade() else {
                return;
            };
            let inner = state.lock().unwrap_or_else(|error| error.into_inner());
            if inner.has_ready_internal_audio(expected)
                && inner
                    .creation_audio_analyzer
                    .as_ref()
                    .is_some_and(|current| current.serial() == serial)
            {
                let _ = crate::events::CreationAudioAnalyzerEvent {
                    generation: generation.clone(),
                    sample_rate,
                    fft_size: spectrum::FFT_SIZE,
                    magnitudes,
                }
                .emit_to(&app, "main");
            }
        })?;
        inner.creation_audio_analyzer = Some(analyzer);
        Ok(())
    }

    pub fn recording_target(&self) -> Result<crate::recording::RecordingTarget, String> {
        self.with_recording_target(Ok)
    }

    pub fn with_recording_target<T>(
        &self,
        begin: impl FnOnce(crate::recording::RecordingTarget) -> Result<T, String>,
    ) -> Result<T, String> {
        let inner = self.lock();
        if inner.status != SessionStatus::Ready
            || inner.child.is_none()
            || inner.score_run_generation != Some(inner.generation)
            || inner.registry_cleanup_unconfirmed
            || inner.has_cleanup_work()
        {
            return Err("recording.notRunning".into());
        }
        begin(crate::recording::RecordingTarget {
            project_path: inner.project_path.clone().ok_or("recording.notRunning")?,
            launch: inner
                .recording_source
                .clone()
                .ok_or("recording.unsupported")?,
            port: inner.applied_score_ports.ok_or("recording.notRunning")?[0],
            generation: inner.generation.to_string(),
        })
    }
    fn reconcile_retired_recording(
        inner: &Arc<Mutex<SessionInner>>,
        recording: &crate::recording::RecordingManager,
    ) {
        let retired = inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .retired_recording_runs
            .clone();
        for run in retired {
            recording.retire_runtime(&run);
        }
    }

    /// Reconcile only authoritative same-run retirement before the save barrier.
    pub(crate) fn finish_recording(
        &self,
        recording: &crate::recording::RecordingManager,
    ) -> Result<(), String> {
        Self::reconcile_retired_recording(&self.inner, recording);
        let result = recording.stop(false).map(|_| ());
        Self::reconcile_retired_recording(&self.inner, recording);
        result
    }

    fn lock(&self) -> MutexGuard<'_, SessionInner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn snapshot(&self) -> SessionSnapshot {
        self.lock().snapshot()
    }

    pub(crate) fn runtime_generation(&self) -> String {
        self.lock().generation.to_string()
    }

    #[cfg(target_os = "macos")]
    pub(crate) fn owns_controller_monitor(&self, generation: &str) -> bool {
        self.lock().controller_monitor_scope(generation).is_some()
    }

    #[cfg(target_os = "macos")]
    pub(crate) fn controller_monitor_scope(
        &self,
        generation: &str,
    ) -> Option<crate::controller_mapping::ControllerScope> {
        self.lock().controller_monitor_scope(generation).cloned()
    }

    pub fn creation_runtime(&self) -> CreationRuntime {
        let (generation, snapshot) = {
            let guard = self.lock();
            (guard.generation, guard.snapshot())
        };
        CreationRuntime::new(generation, snapshot)
    }

    /// Bounded creation commit shares the lifecycle lock: a preparation
    /// from an older start/stop generation cannot take ownership.
    pub fn with_creation_generation<T>(
        &self,
        expected: &str,
        commit: impl FnOnce(CreationRuntime) -> Result<T, String>,
    ) -> Result<T, String> {
        let runtime = self.creation_runtime();
        let guard = self.lock();
        if runtime.generation != expected
            || guard.generation.to_string() != expected
            || matches!(
                guard.status,
                SessionStatus::Starting | SessionStatus::Stopping
            )
        {
            return Err("The runtime changed while preparing the mode switch; try again".into());
        }
        commit(CreationRuntime {
            snapshot: guard.snapshot(),
            ..runtime
        })
    }

    /// Publishes the current snapshot — the `emit` funnel, opened up for
    /// the window-focus regain path (see lib.rs): coming back from
    /// another desktop, the webview's JS was suspended and its queued
    /// `pnds:session` events lag the backend; this pushes the truth.
    pub fn publish<R: tauri::Runtime>(&self, app: &AppHandle<R>) {
        self.emit(app)
    }

    fn emit<R: tauri::Runtime>(&self, app: &AppHandle<R>) {
        Self::publish_snapshot(app, &self.inner);
    }

    /// Starts a score-server session (§8). Validation (manifest, ports)
    /// is re-run here so a stale preflight result cannot start a process.
    ///
    /// §12: this is also the **Retry** entry point — no stop is required
    /// first. The generation is bumped and the previous run's
    /// error/health/output is cleared before anything else, so a retry
    /// always begins from a clean `starting` snapshot. Every failure below
    /// funnels through `fail_start`, which tears down whatever this
    /// generation already spawned *before* the `error` snapshot is
    /// published — the next Retry never inherits a live Node or scsynth.
    pub fn start<R: tauri::Runtime>(
        &self,
        app: AppHandle<R>,
        app_data_dir: PathBuf,
        request: StartRequest,
    ) -> Result<(), String> {
        self.start_request(app, app_data_dir, request).map(|_| ())
    }

    pub(crate) fn start_merge_candidate<R: tauri::Runtime>(
        &self,
        app: AppHandle<R>,
        app_data_dir: PathBuf,
        request: StartRequest,
    ) -> Result<String, String> {
        self.start_request(app, app_data_dir, request.for_merge_candidate())
            .map(|generation| generation.to_string())
    }

    fn start_request<R: tauri::Runtime>(
        &self,
        app: AppHandle<R>,
        app_data_dir: PathBuf,
        request: StartRequest,
    ) -> Result<u64, String> {
        use tauri::Manager as _;
        crate::project::creation::require_no_git_merge_at_root(Path::new(&request.path))
            .map_err(|error| error.detail)?;
        if request.require_idle && self.has_active_session() {
            return Err(
                "Stop the current runtime and confirm cleanup before testing a merge".into(),
            );
        }
        // Check admission before any recording side effects, so a rejected
        // candidate start cannot finalize a run admitted by another window.
        let admission = crate::participation_client::ROLE_ADMISSION
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        if request.require_idle && self.has_active_session() {
            return Err("A runtime started before this merge test; stop it before retrying".into());
        }
        if let Some(recording) = app.try_state::<crate::recording::RecordingManager>() {
            if let Err(error) = self.finish_recording(&recording) {
                // A replacement attempt authorizes ending the old run, but a
                // failed save still refuses to claim a successful restart.
                self.stop_runtime(&app, None)?;
                return Err(error);
            }
        }
        if app
            .try_state::<crate::participation_client::ClientCoordinator>()
            .is_some_and(|client| client.busy())
        {
            return Err("participation.errors.clientActive".into());
        }
        crate::project_media_view::close_all(&app)?;
        let (generation, lease) = {
            let mut inner = self.lock();
            let lease = match &inner.runtime_lease {
                Some(lease) => lease.clone(),
                None => Arc::new(crate::project::runtime_gate::RuntimeLease::acquire(
                    &app_data_dir.join("runtime.lock"),
                )?),
            };
            inner.runtime_lease = Some(lease.clone());
            (inner.generation + 1, lease)
        };
        // §12 + Retry: the opening move (`any → Starting` on a new
        // generation) also resets the previous run's state, so the first
        // snapshot the UI sees is a clean `starting` at stage 1. A
        // rejection means another start/stop opened a generation after we
        // read ours — surface it instead of plowing over the winner.
        let opened = Self::transition(
            &app,
            &self.inner,
            generation,
            SessionStatus::Starting,
            |inner| {
                inner.reset_run_state();
                inner.participation_role = request.participation_role;
                inner.runtime_lease = Some(lease.clone());
                inner.project_path = Some(request.path.clone());
                inner.audio_mode = Some(request.mode);
                inner.lan_ip = Some(request.lan_ip.clone());
                // #62: the pre-manifest default — the declared performer
                // address (if any) overrides this once the manifest is loaded
                // in `start_generation`.
                inner.host_address = Some(request.lan_ip.clone());
                inner.startup_stage = 1;
            },
        );
        drop(admission);
        if !opened {
            return Err(
                "The session changed while starting; wait for it to settle and try again."
                    .to_string(),
            );
        }

        match self.start_generation(&app, &app_data_dir, generation, request) {
            Err(message) if self.fail_start(&app, generation, &message) => Err(message),
            _ => Ok(generation),
        }
    }

    /// The body of `start` for one generation. Never called directly:
    /// `start` owns the `starting` snapshot and the failure teardown.
    /// Takes the start record by value and enriches it along the way
    /// (internal mode's audio resolution, the settled OSC target).
    fn start_generation<R: tauri::Runtime>(
        &self,
        app: &AppHandle<R>,
        app_data_dir: &Path,
        generation: u64,
        mut request: StartRequest,
    ) -> Result<(), String> {
        let mut startup_deadline = Instant::now() + HEALTH_TIMEOUT;
        let retained = {
            let inner = self.lock();
            if !inner.is_starting(generation) {
                return Ok(());
            }
            if inner.scsynth_boot.is_some() || inner.teardown_count > 0 {
                return Err(RUNTIME_CLEANUP_PENDING.into());
            }
            !inner.cleanup_children.is_empty()
                || !inner.cleanup_entries.is_empty()
                || inner.gateway.is_some()
                || inner.dns_mapping_lease.is_some()
        };
        if retained {
            Self::teardown_children_generation(&self.inner, generation, true);
        }
        {
            let inner = self.lock();
            if !inner.is_starting(generation) {
                return Ok(());
            }
            if inner.has_cleanup_work() {
                return Err(RUNTIME_CLEANUP_PENDING.into());
            }
        }
        let root = PathBuf::from(&request.path);
        let mut manifest = load_manifest(&root)?;
        #[cfg(target_os = "macos")]
        let controller_scope = {
            use crate::lan_discovery::LanNodeRole;
            matches!(
                request.participation_role,
                Some(LanNodeRole::Host | LanNodeRole::Creation)
            )
            .then(|| crate::controller_mapping::ControllerScope::host(&root, manifest.name.clone()))
            .transpose()
            .unwrap_or_else(|error| {
                log::warn!("Controller mapping could not identify the running project: {error}");
                None
            })
        };
        let recording_source = crate::recording::launch_source(&root).unwrap_or_else(|error| {
            log::warn!("Recording capability could not be prepared: {error}");
            None
        });
        {
            let mut inner = self.lock();
            if inner.generation != generation || inner.status != SessionStatus::Starting {
                return Ok(());
            }
            inner.recording_source = recording_source;
            #[cfg(target_os = "macos")]
            {
                inner.controller_scope = controller_scope;
            }
        }
        request.shared_libraries =
            crate::project::shared_libraries::resolve_for_app(app, &manifest.shared_libraries)?;

        if !manifest.audio.supported_modes.contains(&request.mode) {
            return Err(format!(
                "Audio mode \"{}\" is not supported by this project (supported: {})",
                request.mode,
                manifest
                    .audio
                    .supported_modes
                    .iter()
                    .map(AudioMode::as_str)
                    .collect::<Vec<_>>()
                    .join(", ")
            ));
        }
        if request.lan_ip.parse::<std::net::Ipv4Addr>().is_err()
            || request.lan_ip.starts_with("127.")
        {
            return Err(format!(
                "participation.errors.invalidHostAddress: {}",
                request.lan_ip
            ));
        }
        // Dynamic port avoidance must never bypass unresolved old process
        // ownership. Confirm cleanup before binding any entry or score socket.
        let registry = ChildRegistry::new(app_data_dir.to_path_buf());
        let cleanup = registry.cleanup_orphans(&HashSet::new());
        {
            let mut inner = self.lock();
            if inner.generation != generation || inner.status != SessionStatus::Starting {
                return Ok(());
            }
            inner.registry_cleanup_unconfirmed = cleanup.is_err();
            cleanup?;
            if inner.has_cleanup_work() {
                return Err(RUNTIME_CLEANUP_PENDING.into());
            }
        }
        crate::project::audio::capture::recover_aggregates(app_data_dir);
        // #62: a declared performer address replaces the injected
        // connection address — the score server's env, the snapshot's
        // `host_address` and every URL the App derives (monitor origin)
        // all follow this one value. Undeclared keeps the LAN IP. Read at
        // spawn, so a manifest edit applies at the next start.
        request.performer_address = manifest.performer_address().map(str::to_string);
        let preferences = crate::commands::preferences::load_preferences_sync(app)?;
        let host_name = preferences.node_name.as_deref().unwrap_or("").trim();
        if request.participation_role.is_some() && !host_name.is_empty() {
            let bind_ip = request
                .lan_ip
                .parse::<std::net::Ipv4Addr>()
                .map_err(|error| format!("participation.errors.invalidHostAddress: {error}"))?;
            self.prepare_host_entry(app_data_dir, host_name, bind_ip);
            let mut inner = self.lock();
            if inner.generation != generation || inner.status != SessionStatus::Starting {
                return Ok(());
            }
            if let Some(entry) = &inner.participation_host {
                if let Err(error) = entry.set_node_name(host_name) {
                    inner.host_entry_error = Some(error);
                }
            }
        }
        {
            let mut inner = self.lock();
            if inner.generation != generation || inner.status != SessionStatus::Starting {
                return Ok(());
            }
            request.participation_run_id = request
                .participation_role
                .map(|_| crate::participation_host::random_id())
                .transpose()?;
            inner.participation_run_id = request.participation_run_id.clone();
            inner.supports_client_entry = manifest.score_server.direct_participation == Some(1);
            inner.supports_client_projection = manifest.score_server.client_projection == Some(1);
            inner.project_name = Some(manifest.name.clone());
            inner.applied_score_ports = Some([
                manifest.score_server.performer_port,
                manifest.score_server.monitor_port,
            ]);
            if let Some(address) = &request.performer_address {
                inner.host_address = Some(address.clone());
            }
        }

        // #58: telematic declaration + complete global node config → the
        // four hub variables ride this start's env (every audio mode).
        // Incomplete config silently skips injection — the frontend's
        // 「设置节点」gate is the UX that forces completeness; this is the
        // injection authority. Values are read at spawn, so config edits
        // apply at the next start, never mid-session.
        if manifest.telematic() {
            let prefs = crate::commands::preferences::load_preferences_sync(app)?;
            request.hub = resolve_hub_injection(&manifest, &prefs);
        }

        let mut runtime_ports = if manifest.score_server.runtime_ports == Some(1) {
            Some(super::runtime_ports::RuntimePorts::allocate([
                manifest.score_server.performer_port,
                manifest.score_server.monitor_port,
            ])?)
        } else {
            preflight::check_ports_available(
                manifest.score_server.performer_port,
                manifest.score_server.monitor_port,
                &HashSet::new(),
            )?;
            None
        };
        if let Some(runtime) = runtime_ports.as_mut() {
            let ports = runtime.ports();
            manifest.score_server.performer_port = ports[0];
            manifest.score_server.monitor_port = ports[1];
            let mut inner = self.lock();
            if inner.generation != generation || inner.status != SessionStatus::Starting {
                return Ok(());
            }
            inner.runtime_sockets = runtime.take_sockets();
            inner.runtime_run_id = Some(runtime.run_id().into());
            inner.applied_score_ports = Some(ports);
        }

        // #140: resolve and BIND the trusted-HTTPS entry before any child
        // spawns — an unusable entry (broken material, occupied port)
        // fails the start through `fail_start` with nothing running yet.
        // `Ok(None)` = the legacy HTTP flow, unchanged.
        let entry_roots = crate::gateway::public_root_store();
        #[cfg(test)]
        let fixture_roots = app.try_state::<FixtureHttpsRoots>();
        #[cfg(test)]
        let entry_roots = fixture_roots.as_ref().map_or(entry_roots, |roots| &roots.0);
        let entry_decision = {
            let prefs = crate::commands::preferences::load_preferences_sync(app)?;
            let entry_launch = resolve_entry_launch(
                app_data_dir,
                &prefs,
                &manifest,
                &entry_roots.roots,
                std::time::SystemTime::now(),
            )?;
            // #174: the DNS mapping decision rides the same gate — one
            // prefs read decides both the entry and the mapping.
            let dns_mapping_domain = resolve_dns_mapping(&prefs, entry_launch.as_ref());
            (entry_launch, dns_mapping_domain)
        };
        let (entry_launch, dns_mapping_domain) = entry_decision;
        let mut live_entry: Option<LiveEntry> = None;
        if let Some(launch) = entry_launch {
            let bind_ip: std::net::IpAddr = request.lan_ip.parse().map_err(|_| {
                format!(
                    "participation.errors.invalidHostAddress: {}",
                    request.lan_ip
                )
            })?;
            // Runtime entry failures (listener death) report through the
            // entry state — the session itself keeps running (spec #140).
            let failure_inner = Arc::clone(&self.inner);
            let failure_app = app.clone();
            let sink: crate::gateway::FailureSink = Arc::new(move |message| {
                Self::mark_entry_failure(&failure_app, &failure_inner, generation, message);
            });
            let mut lifecycle = self.lock();
            if lifecycle.generation != generation || lifecycle.status != SessionStatus::Starting {
                return Ok(());
            }
            let handle = crate::gateway::start_gateway(
                crate::gateway::GatewayConfig {
                    bind_addr: std::net::SocketAddr::new(bind_ip, launch.port),
                    upstream: std::net::SocketAddr::new(
                        std::net::IpAddr::V4(std::net::Ipv4Addr::LOCALHOST),
                        manifest.score_server.performer_port,
                    ),
                    chain: launch.chain,
                    key: launch.key,
                    max_connections: crate::gateway::MAX_CONNECTIONS,
                },
                sink,
            )
            .map_err(|e| format!("The HTTPS entry could not start: {e}"))?;
            let upstream_port = manifest.score_server.performer_port;
            let probe_addr = handle.local_addr();
            log::info!(
                "HTTPS entry bound: {} on {probe_addr} → 127.0.0.1:{upstream_port}",
                launch.url,
            );
            request.performer_url = Some(launch.url.clone());
            // #141: the handle is installed the moment it binds. Every
            // synchronous failure below (internal-mode audio resolution,
            // spawn) funnels through `fail_start` → `teardown_children`,
            // which closes the listener — a handle parked in a local
            // until the publication point would leak the bound port past
            // the failure and block the Retry with its own corpse.
            lifecycle.gateway = Some(handle);
            lifecycle.https_entry = HttpsEntryState {
                status: HttpsEntryStatus::Preparing,
                url: Some(launch.url.clone()),
                error: None,
            };
            drop(lifecycle);
            live_entry = Some(LiveEntry {
                url: launch.url,
                domain: launch.domain,
                probe_addr,
            });
        }

        // §7.1/§7.6: for internal sessions resolve the output device and
        // its capability at the effective sample rate, then compute
        // N/H/K/B. Unreadable capability or H = 0 fails before anything is
        // spawned; a channel-poor device (H < N) is bridged partially,
        // never an error.
        let audio_boot = if request.mode == AudioMode::Internal {
            let Some(boot) = self.begin_scsynth_boot(generation)? else {
                return Ok(());
            };
            Some(boot)
        } else {
            None
        };
        let (device, output_uid, effective_sc_cfg, mut capture) = if request.mode
            == AudioMode::Internal
        {
            let sc_cfg = manifest
                .audio
                .scsynth
                .as_ref()
                .ok_or("manifest is missing audio.scsynth (required for internal mode)")?;
            // The output device comes from app-local preferences (app-behavior「音频 Host 行为」)
            // (never the manifest). A missing saved device falls back to
            // the system default with a warning.
            let sc_cfg = crate::project::audio::with_effective_sample_rate(sc_cfg, &preferences);
            let caps = crate::project::audio::refresh_output_devices(sc_cfg.sample_rate)?;
            let requested_inputs = manifest.audio.input_channels.unwrap_or_default();
            let input_uid = preferences
                .input_device_uid
                .as_deref()
                .filter(|_| requested_inputs > 0);
            let mut output_name = preferences.output_device.as_deref();
            let mut output_uid = preferences.output_device_uid.as_deref();
            let selected_output_missing = !caps.devices.iter().any(|device| {
                if let Some(uid) = output_uid {
                    device.uid.as_deref() == Some(uid)
                } else {
                    output_name.is_some_and(|name| name == device.name)
                }
            });
            if input_uid.is_none()
                && selected_output_missing
                && (output_name.is_some() || output_uid.is_some())
            {
                log::warn!(
                    "Saved output device is unavailable; falling back to the system default"
                );
                output_name = None;
                output_uid = None;
            }
            let cap = crate::project::audio::resolve_output(&caps, output_name, output_uid)
                .map_err(|error| {
                    if input_uid.is_some() && !error.starts_with("audio.errors.") {
                        format!("audio.errors.outputUnavailable: {error}")
                    } else {
                        error
                    }
                })?;
            let capture = if let Some(input_uid) = input_uid {
                let before = Instant::now();
                let capture = crate::project::audio::capture::open(
                    app_data_dir,
                    input_uid,
                    &cap,
                    manifest.audio.output_channels,
                    requested_inputs,
                    &sc_cfg,
                    || {
                        let inner = self.lock();
                        inner.generation != generation || inner.status != SessionStatus::Starting
                    },
                )?;
                // Time spent on the native permission prompt is separate from the health check.
                startup_deadline += before.elapsed();
                let Some(capture) = capture else {
                    return Ok(());
                };
                Some(Arc::new(capture))
            } else {
                crate::project::audio::require_unique_engine_device_name(&cap.name)?;
                None
            };
            let plan = capture.as_ref().map_or_else(
                || {
                    crate::project::audio::channel_plan(
                        manifest.audio.output_channels,
                        cap.channels,
                    )
                },
                |capture| capture.plan.clone(),
            );
            log::info!(
                "Audio channel plan: N={} H={} K={} B={} (device: {})",
                plan.project_channels,
                plan.device_channels,
                plan.bridged_channels,
                plan.private_bus_start,
                cap.name
            );
            request.channel_plan = Some(plan);
            request.output_device = Some(cap.name.clone());
            let device = capture
                .as_ref()
                .map_or(cap.name, |capture| capture.identity.engine_name.clone());
            (Some(device), cap.uid, Some(sc_cfg), capture)
        } else {
            (None, None, None, None)
        };

        if let Some(plan) = &request.channel_plan {
            let mut inner = self.lock();
            if inner.generation != generation || inner.status != SessionStatus::Starting {
                return Ok(());
            }
            inner.channel_plan = Some(plan.clone());
            inner.output_device = request.output_device.clone();
            inner.output_device_uid = output_uid;
            inner.requested_audio_input_channels =
                manifest.audio.input_channels.unwrap_or_default();
            inner.applied_sample_rate = effective_sc_cfg.as_ref().map(|config| config.sample_rate);
        }

        // §12: open the per-session log file. The session owns it from
        // here on, so `teardown_children` closes it on a failed start too.
        let mut session_log = crate::project::logs::SessionLogger::open(
            app_data_dir,
            crate::project::logs::SessionLogParams {
                project_id: &manifest.id,
                project_name: &manifest.name,
                project_path: &request.path,
                audio_mode: request.mode.as_str(),
                lan_ip: &request.lan_ip,
                osc_target: request.osc_target.as_deref().unwrap_or("none"),
                output_device: request.output_device.as_deref().unwrap_or("system default"),
            },
        )
        .ok();
        // #62: both values on one line — the injected address and the LAN
        // selection it replaced.
        if let (Some(log), Some(address)) = (&mut session_log, &request.performer_address) {
            let lan_ip = &request.lan_ip;
            log.write_line(&format!(
                "Performer address from manifest: {address} (replaces LAN IP {lan_ip})"
            ));
        }
        if let (Some(log), Some(plan), Some(device_name)) = (
            &mut session_log,
            &request.channel_plan,
            &request.output_device,
        ) {
            log.write_line(&format!(
                "Audio channel plan: N={} H={} K={} B={} outputStart={} inputs={} device=\"{device_name}\"",
                plan.project_channels,
                plan.device_channels,
                plan.bridged_channels,
                plan.private_bus_start,
                plan.hardware_output_start,
                plan.input_channels
            ));
            if let Some(capture) = &capture {
                log.write_line(&format!(
                    "Audio input: \"{}\" (engine device: \"{}\")",
                    capture.input.name, capture.identity.engine_name
                ));
            }
        }
        // Issue #20: record the authority the session runs at — the App's
        // global setting (or its 48000 fallback), not the manifest rate.
        if let (Some(log), Some(sc_cfg)) = (&mut session_log, &effective_sc_cfg) {
            log.write_line(&format!(
                "Sample rate: {} Hz (App global setting)",
                sc_cfg.sample_rate
            ));
        }
        {
            let mut inner = self.lock();
            if inner.generation != generation || inner.status != SessionStatus::Starting {
                return Ok(());
            }
            inner.logger = session_log;
            // Issue #93: the log belongs to this generation's children —
            // their output readers key off this to persist.
            inner.logger_generation = Some(generation);
        }
        // #140: publish the entry state (URL fixed, probing) and start the
        // probe/mapping supervision — every path from here runs through
        // `teardown_children`, which closes the gateway. (#141: the handle
        // itself already sits in `inner.gateway` since the bind; this block
        // only starts the supervisors and publishes.)
        if let Some(live) = live_entry {
            let url = live.url;
            let upstream_port = manifest.score_server.performer_port;
            Self::write_session_log_line(
                &self.inner,
                Some(generation),
                &format!(
                    "HTTPS entry: {url} on {} → 127.0.0.1:{upstream_port} (probing)",
                    live.probe_addr
                ),
            );
            self.spawn_entry_supervisor(
                app.clone(),
                generation,
                live.probe_addr,
                live.domain.clone(),
                entry_roots.clone(),
            );
            // #174: install the performance DNS mapping for this start
            // (the gate was resolved with the entry launch above). The
            // daemon installs AND verifies (its own A query through the
            // real pipeline) before this counts. A mapping fault is an
            // independent fact: the session keeps running and phones
            // fall back to manual DNS / the router.
            if let Some(mapping_domain) = &dns_mapping_domain {
                let lease = Arc::new(crate::dns::MappingLease::new(generation));
                if !self.install_dns_mapping(
                    app,
                    generation,
                    mapping_domain,
                    &request.lan_ip,
                    lease,
                ) {
                    // Stop/replace owns the current state. Finish this
                    // retired start without spawning or returning a late
                    // command error that React could apply to the new run.
                    return Ok(());
                }
            }
        }
        // Publish the prepared project before audio or score-server boot, even
        // when this run has no HTTPS entry to announce.
        self.emit(app);

        // §8: internal mode boots scsynth first (and waits for /status)
        // before the score server starts. External/none skip this entirely.
        request.resolved_osc_target = match request.mode {
            AudioMode::Internal => {
                // Issue #20: the config resolved above already carries the
                // App's effective sample rate; the manifest rate is never
                // re-read here.
                let sc_cfg = effective_sc_cfg
                    .as_ref()
                    .ok_or("internal mode requires a resolved scsynth config")?;
                let plan = request
                    .channel_plan
                    .as_ref()
                    .ok_or("internal mode requires a resolved channel plan")?;
                // Issue #92 (2026-08-30 field revision): the bundled scsynth
                // 3.14.1 dies probabilistically on macOS 26 — an ObjC runtime
                // corruption race killing the process by signal. ANY signal
                // death is that dice roll (the first implementation also
                // required zero output, which field measurement falsified:
                // real crashes carry the CoreAudio device list on stdout and
                // the ObjC runtime's own diagnostics on stderr, so the retry
                // never fired). Signal deaths retry transparently on a fresh
                // port while the session stays in `starting`; timeouts and
                // clean-exit failures (configuration errors) are real errors
                // and fail straight through to the error page, unmasked.
                //
                // The first attempt still waits out the cold-coreaudiod
                // grace period (§ FIRST_BOOT_DELAY); each failed attempt's
                // scsynth was already reclaimed by `boot_scsynth`'s failure
                // path before the retry spawns.
                std::thread::sleep(FIRST_BOOT_DELAY);
                let logger_inner = Arc::clone(&self.inner);
                let boot = crate::project::audio::boot_with_transient_retries(
                    crate::project::audio::SESSION_BOOT_TRANSIENT_RETRIES,
                    crate::project::audio::TRANSIENT_RETRY_DELAY,
                    || {
                        self.boot_scsynth(
                            generation,
                            app_data_dir,
                            sc_cfg,
                            plan,
                            device.as_deref(),
                            capture.as_ref(),
                        )
                    },
                    |failure| Self::log_transient_retry(&logger_inner, generation, failure),
                );
                let port = match boot {
                    Ok(Some(port)) => port,
                    Ok(None) => return Ok(()),
                    Err(failure) => {
                        // Log the failed child's last words before teardown closes this run's log.
                        Self::log_boot_failure(&logger_inner, generation, &failure);
                        let inner = self.lock();
                        if inner.generation != generation || inner.status != SessionStatus::Starting
                        {
                            return Ok(());
                        }
                        return Err(failure.message);
                    }
                };
                // Drop our route reference before releasing the boot slot.
                drop(capture.take());
                drop(audio_boot);
                self.emit(app);
                Some(format!("127.0.0.1:{port}"))
            }
            AudioMode::External => {
                // §9: external mode requires a valid user-provided target.
                let target = request
                    .osc_target
                    .clone()
                    .ok_or("External mode requires an OSC target (host:port)")?;
                crate::project::audio::validate_osc_target(&target)?;
                Some(target)
            }
            AudioMode::None => None,
        };

        {
            let mut inner = self.lock();
            if inner.generation != generation || inner.status != SessionStatus::Starting {
                return Ok(());
            }
            inner.osc_target = request.resolved_osc_target.clone();
            inner.external_volume =
                (request.mode == AudioMode::External).then(ExternalVolume::default);
        }

        let node = node_binary_path()?;
        let working_dir = root.join(&manifest.score_server.working_directory);
        let entry = root.join(&manifest.score_server.entry);
        let env = build_score_server_env(&request);

        let mut cmd = Command::new(&node);
        cmd.arg(&entry)
            .arg("--audio-mode")
            .arg(request.mode.as_str())
            .current_dir(&working_dir)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .env_remove("PNDS_SHARED_LIBRARIES")
            .env_remove("PNDS_PERFORMER_URL")
            .env_remove("PNDS_PARTICIPATION_RUN_ID")
            .env_remove("PNDS_RUNTIME_PORTS")
            .env_remove("PNDS_AUDIO_INPUT_CHANNELS")
            .envs(env.iter().map(|(k, v)| (k, v)));

        // §12: spawn + ownership record (pid + entry marker) in one step —
        // if the App dies, the next launch's targeted cleanup finds it.
        let mut lifecycle = self.lock();
        if lifecycle.generation != generation || lifecycle.status != SessionStatus::Starting {
            return Ok(());
        }
        if Instant::now() >= startup_deadline {
            return Err("participation.errors.runtimePortsTimeout".into());
        }
        if let Some(runtime) = &runtime_ports {
            runtime.configure(&mut cmd)?;
        }
        let mut child =
            SupervisedChild::spawn(&registry, entry.to_string_lossy().to_string(), &mut cmd)
                .map_err(|e| {
                    format!(
                        "Failed to start the score server with the embedded Node.js runtime: {e}"
                    )
                })?;
        let pid = child.id();
        let stdout = child.child().stdout.take();
        let stderr = child.child().stderr.take();
        lifecycle.applied_score_process = Some(child.identity().clone());
        lifecycle.score_run_generation = Some(generation);
        lifecycle.child = Some(child);
        lifecycle.runtime_sockets.take();
        lifecycle.startup_stage = 3;
        drop(lifecycle);

        log::info!(
            "Score server started (pid {pid}): {} --audio-mode {}",
            entry.display(),
            request.mode
        );

        if let Some(stdout) = stdout {
            self.spawn_output_reader(stdout, "node", generation);
        }
        if let Some(stderr) = stderr {
            self.spawn_output_reader(stderr, "node", generation);
        }
        self.emit(app);
        if let Some(runtime) = &runtime_ports {
            let deadline = startup_deadline;
            loop {
                {
                    let mut inner = self.lock();
                    if inner.generation != generation || inner.status != SessionStatus::Starting {
                        return Ok(());
                    }
                    if let Some(status) = inner
                        .child
                        .as_mut()
                        .and_then(|child| child.try_wait().ok().flatten())
                    {
                        return Err(format!("participation.errors.runtimePortsProtocol: project exited before binding report ({status})"));
                    }
                }
                if runtime.reported(pid)? {
                    break;
                }
                if Instant::now() >= deadline {
                    return Err("participation.errors.runtimePortsTimeout".into());
                }
                std::thread::sleep(Duration::from_millis(20));
            }
        }

        self.spawn_supervisor(
            app.clone(),
            pid,
            manifest,
            generation,
            startup_deadline.saturating_duration_since(Instant::now()),
        );
        Ok(())
    }

    /// §12: a synchronously failing start must leave nothing behind.
    /// Tears down whatever this generation already spawned, clears the
    /// handles, and only then publishes the `error` snapshot — so the
    /// state the user retries from is provably clean.
    fn fail_start<R: tauri::Runtime>(
        &self,
        app: &AppHandle<R>,
        generation: u64,
        message: &str,
    ) -> bool {
        let inner = Arc::clone(&self.inner);
        Self::fail_generation(app, &inner, generation, message.to_string())
    }

    /// §12: the **single** failure exit for a generation, shared by the
    /// synchronous start path, the startup supervisor and the running
    /// watchdog. Order is the contract: cleanup first, `error` snapshot
    /// second. A superseded generation is a no-op — a dying old session
    /// must never overwrite the retry that replaced it.
    fn fail_generation<R: tauri::Runtime>(
        app: &AppHandle<R>,
        inner: &Arc<Mutex<SessionInner>>,
        generation: u64,
        message: String,
    ) -> bool {
        {
            let guard = inner.lock().unwrap_or_else(|e| e.into_inner());
            if guard.generation != generation {
                return false;
            }
        }
        Self::teardown_children_generation(inner, generation, false);
        use tauri::Manager as _;
        if let Some(recording) = app.try_state::<crate::recording::RecordingManager>() {
            Self::reconcile_retired_recording(inner, &recording);
        }
        // Only the status/error write and its publication route through the
        // transition; the teardown ORDER above stays this function's own
        // contract (cleanup first, `error` snapshot second). The lattice
        // covers the second generation check: `Starting`/`Ready → Error` is
        // steady, so a stop/retry that opened a newer generation in between
        // is rejected here.
        Self::transition(app, inner, generation, SessionStatus::Error, |guard| {
            guard.error = Some(message);
            guard.startup_stage = 0;
            // #140: the session died wholesale — its entry (already
            // closed by the teardown above) stops claiming a URL. The
            // session error carries the reason; entry-specific
            // failures while the session lives go through
            // `mark_entry_failure` instead.
            guard.https_entry = HttpsEntryState::default();
            // #174: the mapping is revoked (daemon-side) by the teardown
            // above; the reported state clears with the failed run.
            guard.dns_mapping = DnsMappingState::default();
        })
    }

    /// Pipes one child's stdout/stderr into the in-memory output tail and,
    /// issue #93, line by line into the session log with a `[node]` /
    /// `[scsynth]` source prefix. The two sinks carry different generation
    /// guards: the log accepts a line only while it is the log of the
    /// reader's OWN generation — which stays true through that session's
    /// teardown, so the children's final shutdown lines land (the whole
    /// reason this persistence exists) — while a newer session's log can
    /// never receive an older generation's stragglers. The in-memory tail
    /// keeps the strict current-generation guard (§12): a superseded
    /// generation's late lines must not pollute the retry's error page.
    /// The handle lets tests join the reader deterministically.
    fn spawn_output_reader<R: std::io::Read + Send + 'static>(
        &self,
        reader: R,
        tag: &'static str,
        generation: u64,
    ) -> std::thread::JoinHandle<()> {
        let inner = Arc::clone(&self.inner);
        std::thread::spawn(move || {
            for line in BufReader::new(reader).lines() {
                match line {
                    Ok(line) => {
                        log::debug!("[{tag}] {line}");
                        let mut guard = inner.lock().unwrap_or_else(|e| e.into_inner());
                        if guard.logger_generation == Some(generation) {
                            if let Some(log) = guard.logger.as_mut() {
                                log.write_line(&format!("[{tag}] {line}"));
                            }
                        }
                        if guard.generation != generation {
                            continue;
                        }
                        guard.output_tail.push_back(format!("[{tag}] {line}"));
                        while guard.output_tail.len() > OUTPUT_TAIL_LINES {
                            guard.output_tail.pop_front();
                        }
                    }
                    Err(_) => break,
                }
            }
        })
    }

    /// #140: the entry readiness probe — a dedicated thread per
    /// generation. Waits for the session to reach `ready` (the project
    /// server serving health is the precondition for a meaningful
    /// probe), then probes the entry itself (TLS + HTTP 200 through the
    /// tunnel) with a short deadline: entry `ready` publishes only
    /// after that succeeds, and a probe that never succeeds publishes
    /// entry `error` WITHOUT failing the session (the local audio and
    /// server keep running — spec #140: an entry fault is reported, not
    /// escalated).
    fn spawn_entry_supervisor<R: tauri::Runtime>(
        &self,
        app: AppHandle<R>,
        generation: u64,
        probe_addr: std::net::SocketAddr,
        domain: String,
        probe_roots: rustls::RootCertStore,
    ) {
        const ENTRY_PROBE_INTERVAL: Duration = Duration::from_millis(500);
        const ENTRY_PROBE_DEADLINE: Duration = Duration::from_secs(10);
        let inner = Arc::clone(&self.inner);
        std::thread::Builder::new()
            .name("pnds-https-entry-probe".to_string())
            .spawn(move || {
                let mut deadline: Option<Instant> = None;
                loop {
                    std::thread::sleep(ENTRY_PROBE_INTERVAL);
                    let live = {
                        let guard = inner.lock().unwrap_or_else(|e| e.into_inner());
                        if guard.generation != generation {
                            return; // replaced/stopped — the gateway is gone
                        }
                        match guard.status {
                            SessionStatus::Starting | SessionStatus::Ready => {}
                            _ => return, // failed or stopped: entry follows the teardown
                        }
                        guard.status == SessionStatus::Ready
                    };
                    if !live {
                        continue; // the project server is not serving yet
                    }
                    let deadline =
                        *deadline.get_or_insert_with(|| Instant::now() + ENTRY_PROBE_DEADLINE);
                    match crate::gateway::probe_tls_http(
                        probe_addr,
                        &domain,
                        &probe_roots,
                        HEALTH_REQUEST_TIMEOUT,
                    ) {
                        Ok(()) => {
                            Self::mark_entry_state(&app, &inner, generation, |entry| {
                                if entry.status == HttpsEntryStatus::Preparing {
                                    entry.status = HttpsEntryStatus::Ready;
                                }
                            });
                            return;
                        }
                        Err(e) => {
                            if Instant::now() >= deadline {
                                Self::mark_entry_failure(
                                    &app,
                                    &inner,
                                    generation,
                                    format!("The HTTPS entry did not become reachable: {e}"),
                                );
                                return;
                            }
                        }
                    }
                }
            })
            .expect("entry probe thread spawns");
    }

    /// The single writer for entry-state updates outside the start path:
    /// generation-guarded (a replaced session's probe/failure can never
    /// touch the new run's entry), then published through the normal
    /// snapshot funnel.
    fn mark_entry_state<R: tauri::Runtime>(
        app: &AppHandle<R>,
        inner: &Arc<Mutex<SessionInner>>,
        generation: u64,
        mutate: impl FnOnce(&mut HttpsEntryState),
    ) {
        {
            let mut guard = inner.lock().unwrap_or_else(|e| e.into_inner());
            if guard.generation != generation {
                return;
            }
            mutate(&mut guard.https_entry);
            if let Some(entry) = &guard.participation_host {
                entry.update_performer_url(guard.performer_url());
            }
        }
        Self::emit_static(app, inner);
    }

    /// Own the mapping BEFORE sending mapping.set. Stop can retire this
    /// handle during I/O; late results then revoke only their own holder
    /// and cannot publish into a replacement session.
    fn install_dns_mapping<R: tauri::Runtime>(
        &self,
        app: &AppHandle<R>,
        generation: u64,
        domain: &str,
        ip: &str,
        lease: Arc<crate::dns::MappingLease>,
    ) -> bool {
        let previous = {
            let mut inner = self.lock();
            if inner.generation != generation || inner.status != SessionStatus::Starting {
                return false;
            }
            inner.dns_mapping_lease.replace(Arc::clone(&lease))
        };
        if let Some(previous) = previous {
            previous.revoke();
        }
        let result = lease.install(domain, ip);
        let ready = result.is_ok();
        let message = match &result {
            Ok(()) => format!("DNS mapping installed: {domain} → {ip} (lease supervisor running)"),
            Err(error) => format!("DNS mapping failed: {error}"),
        };
        {
            let mut inner = self.lock();
            if inner.generation != generation || inner.status != SessionStatus::Starting {
                drop(inner);
                lease.revoke();
                return false;
            }
            inner.dns_mapping = DnsMappingState {
                status: if ready {
                    DnsMappingStatus::Ready
                } else {
                    DnsMappingStatus::Error
                },
                domain: Some(domain.to_string()),
                ip: Some(ip.to_string()),
                error: result.err(),
            };
        }
        Self::write_session_log_line(&self.inner, Some(generation), &message);
        if ready {
            self.spawn_dns_mapping_supervisor(app.clone(), generation, lease);
        }
        true
    }

    /// #174: the mapping lease supervisor — one thread per generation,
    /// renewing the daemon lease well inside its bound (20 s against a
    /// 60 s lease). Losing the mapping (daemon restarted with state
    /// gone, another run taking over) is logged and published on the
    /// session's `dns_mapping` state — like every mapping fault, it
    /// never fails the session itself.
    fn spawn_dns_mapping_supervisor<R: tauri::Runtime>(
        &self,
        app: AppHandle<R>,
        generation: u64,
        lease: Arc<crate::dns::MappingLease>,
    ) {
        const LEASE_RENEWAL_INTERVAL: Duration = Duration::from_secs(20);
        let inner = Arc::clone(&self.inner);
        std::thread::Builder::new()
            .name("pnds-dns-mapping-supervisor".to_string())
            .spawn(move || loop {
                std::thread::sleep(LEASE_RENEWAL_INTERVAL);
                {
                    let guard = inner.lock().unwrap_or_else(|e| e.into_inner());
                    if guard.generation != generation {
                        return; // replaced/stopped — teardown owns the revoke
                    }
                    if guard.dns_mapping.status != DnsMappingStatus::Ready {
                        return; // already failed/revoked — nothing to renew
                    }
                }
                if let Err(e) = lease.refresh() {
                    log::warn!("DNS lease renewal failed (generation {generation}): {e}");
                    Self::mark_dns_mapping_failure(&app, &inner, generation, e);
                    return;
                }
            })
            .expect("dns lease supervisor spawns");
    }

    /// #174: generation-guarded mapping-failure publication — a replaced
    /// session's late lease report must not touch the newer run.
    fn mark_dns_mapping_failure<R: tauri::Runtime>(
        app: &AppHandle<R>,
        inner: &Arc<Mutex<SessionInner>>,
        generation: u64,
        message: String,
    ) {
        {
            let mut guard = inner.lock().unwrap_or_else(|e| e.into_inner());
            if guard.generation != generation {
                return;
            }
            if guard.dns_mapping.status == DnsMappingStatus::Ready {
                guard.dns_mapping.status = DnsMappingStatus::Error;
                guard.dns_mapping.error = Some(message);
            }
        }
        Self::emit_static(app, inner);
    }

    /// #140: a runtime entry failure (probe deadline passed, listener
    /// died) — the entry goes to `error` with the message; the session
    /// itself is untouched. Only a still-launching or already-published
    /// entry can fail this way; a superseded generation's late report
    /// is dropped.
    fn mark_entry_failure<R: tauri::Runtime>(
        app: &AppHandle<R>,
        inner: &Arc<Mutex<SessionInner>>,
        generation: u64,
        message: String,
    ) {
        log::warn!("HTTPS entry failure (generation {generation}): {message}");
        // #141: the fault lands in the session log too — the operator's
        // post-mortem (why did the phones lose the entry mid-show) must not
        // depend on the App log. Generation-gated like every other line.
        Self::write_session_log_line(
            inner,
            Some(generation),
            &format!("HTTPS entry failure: {message}"),
        );
        Self::mark_entry_state(app, inner, generation, |entry| {
            if matches!(
                entry.status,
                HttpsEntryStatus::Preparing | HttpsEntryStatus::Ready
            ) {
                entry.status = HttpsEntryStatus::Error;
                entry.error = Some(message);
            }
        });
    }

    fn spawn_supervisor<R: tauri::Runtime>(
        &self,
        app: AppHandle<R>,
        pid: u32,
        manifest: Manifest,
        generation: u64,
        timeout: Duration,
    ) {
        let inner = Arc::clone(&self.inner);
        let performer_port = manifest.score_server.performer_port;

        std::thread::spawn(move || {
            let deadline = Instant::now() + timeout;

            loop {
                std::thread::sleep(HEALTH_POLL_INTERVAL);

                {
                    let guard = inner.lock().unwrap_or_else(|e| e.into_inner());
                    if guard.generation != generation || guard.status != SessionStatus::Starting {
                        return; // stopped or replaced by a newer session
                    }
                }

                // Node died before becoming ready?
                let exited = {
                    let mut guard = inner.lock().unwrap_or_else(|e| e.into_inner());
                    guard
                        .child
                        .as_mut()
                        .and_then(|c| c.try_wait().ok().flatten())
                };
                if let Some(status) = exited {
                    Self::fail_generation(
                        &app,
                        &inner,
                        generation,
                        format!("Score server exited during startup ({status}). See output below."),
                    );
                    return;
                }

                match fetch_health(performer_port) {
                    Ok(health) => {
                        let mut guard = inner.lock().unwrap_or_else(|e| e.into_inner());
                        if guard.applied_score_process.is_some() {
                            let valid = validate_runtime_health(
                                &health,
                                &manifest,
                                guard.audio_mode,
                                guard.osc_target.as_deref(),
                                guard.runtime_run_id.as_deref(),
                            ).and_then(|()| {
                                if health.status == "ready" && [manifest.score_server.performer_port, manifest.score_server.monitor_port].into_iter().any(|port| crate::project::ports::listening_pids(port) != [pid]) {
                                    Err("participation.errors.runtimePortsOwnership: ready service is not held by this child".into())
                                } else { Ok(()) }
                            });
                            if let Err(error) = valid {
                                drop(guard);
                                Self::fail_generation(&app, &inner, generation, error);
                                return;
                            }
                        }
                        if guard.generation != generation || guard.status != SessionStatus::Starting
                        {
                            return;
                        }
                        guard.health = Some(health.clone());
                        match health.status.as_str() {
                            // §5: readiness is the payload field, not HTTP 200.
                            "ready" => {
                                drop(guard);

                                if Self::complete_startup(
                                    &app,
                                    &inner,
                                    generation,
                                    Self::create_master_stage,
                                ) {
                                    Self::watch_running(&app, &inner, pid, generation);
                                }
                                return;
                            }
                            "error" => {
                                drop(guard);
                                Self::fail_generation(
                                    &app,
                                    &inner,
                                    generation,
                                    health_error_message(&health),
                                );
                                return;
                            }
                            _ => {
                                drop(guard);
                                Self::emit_static(&app, &inner);
                            }
                        }
                    }
                    Err(e) => {
                        log::debug!("health not ready yet: {e}");
                    }
                }
                // A valid pending payload is still unfinished startup. Apply
                // the same overall deadline to every nonterminal response.
                if Instant::now() >= deadline {
                    Self::fail_generation(
                        &app,
                        &inner,
                        generation,
                        format!(
                            "Timed out waiting for the project to report ready ({}s).",
                            timeout.as_secs()
                        ),
                    );
                    return;
                }
            }
        });
    }

    /// §8 steps 8–10 (internal) and step 10 (none/external): finish the
    /// health→ready transition once the payload reports ready. Internal
    /// sessions must confirm the master stage BEFORE the session claims
    /// `ready`; a master-stage failure fails the whole generation (§8). For
    /// none/external sessions health ready is the final condition — there is
    /// no App-side master stage. Returns true when the session reached
    /// `ready` (the caller then continues into `watch_running`).
    ///
    /// `create_master` runs at exactly the point production performs the
    /// OSC handshake against scsynth; tests observe the session state
    /// through it to pin the ordering invariant.
    fn complete_startup<R: tauri::Runtime, F>(
        app: &AppHandle<R>,
        inner: &Arc<Mutex<SessionInner>>,
        generation: u64,
        create_master: F,
    ) -> bool
    where
        F: FnOnce(u16, &crate::project::audio::ChannelPlan, f32) -> Result<(), String>,
    {
        let (sc_port, volume, plan, current_generation) = {
            let guard = inner.lock().unwrap_or_else(|e| e.into_inner());
            (
                guard.scsynth_port(),
                guard.volume,
                guard.channel_plan.clone(),
                guard.generation,
            )
        };
        // §12: a stop/retry that landed while health was being polled must
        // not run the OSC handshake on a torn-down engine.
        if current_generation != generation {
            return false;
        }
        // §8 steps 8–9 (internal): the master stage runs after the project
        // group (§7.4) and bridges each intended hardware output.
        let needs_master_stage = matches!((sc_port, &plan), (Some(_), Some(_)));
        if let (Some(port), Some(plan)) = (sc_port, &plan) {
            let gain = crate::project::audio::volume_percent_to_gain(volume);
            if let Err(e) = create_master(port, plan, gain) {
                Self::fail_generation(
                    app,
                    inner,
                    generation,
                    format!("Audio master stage failed: {e}"),
                );
                return false;
            }
        }
        let recording_source = {
            let guard = inner.lock().unwrap_or_else(|e| e.into_inner());
            guard
                .recording_source
                .clone()
                .zip(guard.project_path.clone())
        };
        if let Some((source, path)) = recording_source {
            if let Err(error) = crate::recording::verify_launch_source(Path::new(&path), &source) {
                log::warn!("Recording source could not be verified: {error}");
                let mut guard = inner.lock().unwrap_or_else(|e| e.into_inner());
                if guard.generation == generation {
                    guard.recording_source = None;
                }
            }
        }
        // The lattice is the authority: `Starting → Ready` is a steady
        // move, so a stop/retry that replaced this generation in the
        // meantime (generation or status moved) is rejected — the session
        // stays exactly as the winner left it.
        Self::transition(app, inner, generation, SessionStatus::Ready, |guard| {
            if let Some(process) = guard.scsynth.as_mut().filter(|_| needs_master_stage) {
                process.master_ready = true;
            }
            guard.startup_stage = 4;
        })
    }

    /// After ready: watch for unexpected exits until stop is requested.
    fn watch_running<R: tauri::Runtime>(
        app: &AppHandle<R>,
        inner: &Arc<Mutex<SessionInner>>,
        pid: u32,
        generation: u64,
    ) {
        let (mut probes, capture) = {
            let mut guard = inner.lock().unwrap_or_else(|e| e.into_inner());
            if guard.generation != generation || guard.status != SessionStatus::Ready {
                return;
            }
            let probes = RuntimeHealthProbes::new(&guard);
            guard.runtime_health = probes.as_ref().map(|probes| probes.monitor.snapshot());
            let capture = guard
                .scsynth
                .as_ref()
                .and_then(|process| process.child.audio_capture())
                .map(|capture| capture.identity.clone());
            (probes, capture)
        };
        loop {
            std::thread::sleep(HEALTH_POLL_INTERVAL);
            let mut guard = inner.lock().unwrap_or_else(|e| e.into_inner());
            if guard.generation != generation || guard.status != SessionStatus::Ready {
                return;
            }
            let failure = guard
                .child
                .as_mut()
                .and_then(|c| c.try_wait().ok().flatten())
                .map(|status| format!("Score server exited unexpectedly ({status})."))
                .or_else(|| {
                    guard
                        .scsynth
                        .as_mut()
                        .and_then(|process| process.child.try_wait().ok().flatten())
                        .map(|status| format!("Audio server exited unexpectedly ({status})."))
                });
            if let Some(message) = failure {
                drop(guard);
                log::warn!("Session child failed (score server pid {pid}): {message}");
                // §12: the failed generation must not leave the audio
                // engine behind — node/scsynth stop before the error
                // snapshot is emitted, so Retry starts clean.
                Self::fail_generation(app, inner, generation, message);
                return;
            }
            drop(guard);
            if let Some(probes) = probes.as_mut() {
                if let Some(kind) = probes.monitor.take_due(Instant::now()) {
                    if kind == ProbeKind::Audio {
                        if let Some(capture) = &capture {
                            if let Err(message) = capture.verify() {
                                Self::fail_generation(app, inner, generation, message);
                                return;
                            }
                        }
                    }
                    // All HTTP/UDP I/O is outside the session lock. Only one
                    // bounded probe runs per turn; delayed timers never queue.
                    let (result, observation) = probes.poll(kind);
                    if !Self::apply_runtime_probe(
                        app,
                        inner,
                        generation,
                        &mut probes.monitor,
                        kind,
                        result,
                        observation,
                    ) {
                        return;
                    }
                }
            }
        }
    }

    fn apply_runtime_probe<R: tauri::Runtime>(
        app: &AppHandle<R>,
        inner: &Arc<Mutex<SessionInner>>,
        generation: u64,
        monitor: &mut RuntimeHealthMonitor,
        kind: ProbeKind,
        result: ProbeResult,
        observation: Option<RuntimeProbeObservation>,
    ) -> bool {
        let (changed, diagnostic) = {
            let mut guard = inner.lock().unwrap_or_else(|e| e.into_inner());
            if guard.generation != generation || guard.status != SessionStatus::Ready {
                return false;
            }
            let previous = monitor.snapshot();
            let previously_failing = match kind {
                ProbeKind::Project => previous.project.consecutive_failures > 0,
                ProbeKind::Audio => previous
                    .audio
                    .is_some_and(|check| check.consecutive_failures > 0),
            };
            let observed_at = runtime_timestamp();
            let changed = monitor.observe(kind, &result, observed_at);
            let snapshot = monitor.snapshot();
            // An unrelated/malformed service must not replace the confirmed
            // monitor address or authoritative health of this performance.
            if !matches!(result, ProbeResult::Unconfirmed(_)) {
                match observation {
                    Some(RuntimeProbeObservation::Project(health)) => guard.health = Some(health),
                    Some(RuntimeProbeObservation::Audio(status)) => {
                        guard.creation_audio_stats = Some(CreationAudioStats {
                            average_cpu: status.average_cpu,
                            peak_cpu: status.peak_cpu,
                            synths: status.synths,
                            observed_at,
                        });
                    }
                    None => {}
                }
            }
            let log_observation = changed
                || match &result {
                    ProbeResult::Healthy => previously_failing,
                    ProbeResult::Unconfirmed(_) => !previously_failing,
                    ProbeResult::Fatal(_) => true,
                };
            guard.runtime_health = Some(snapshot.clone());
            let diagnostic = log_observation.then(|| {
                let details = serde_json::json!({
                    "generation": generation,
                    "projectPath": guard.project_path,
                    "audioMode": guard.audio_mode,
                    "oscTarget": guard.osc_target,
                    "outputDevice": guard.output_device,
                    "sampleRate": guard.applied_sample_rate,
                    "scorePid": guard.child.as_ref().map(SupervisedChild::id),
                    "audioPid": guard.scsynth.as_ref().map(|process| process.child.id()),
                    "runtimeHealth": snapshot,
                    "health": guard.health,
                });
                let line = format!("[runtime health] {kind:?}: {result:?}; {details}");
                guard.output_tail.push_back(line.clone());
                while guard.output_tail.len() > OUTPUT_TAIL_LINES {
                    guard.output_tail.pop_front();
                }
                line
            });
            (changed, diagnostic)
        };
        if let Some(line) = diagnostic {
            if matches!(result, ProbeResult::Healthy) {
                log::info!("{line}");
            } else {
                log::warn!("{line}");
            }
            Self::write_session_log_line(inner, Some(generation), &line);
        }
        if let ProbeResult::Fatal(message) = result {
            Self::fail_generation(app, inner, generation, message);
            return false;
        }
        if changed {
            Self::emit_static(app, inner);
        }
        true
    }

    fn emit_static<R: tauri::Runtime>(app: &AppHandle<R>, inner: &Arc<Mutex<SessionInner>>) {
        Self::publish_snapshot(app, inner);
    }

    /// The single authority for production status changes: every
    /// `guard.status = ...` write outside tests routes through here. Owns,
    /// in order, (1) generation validation, (2) the legal-move lattice,
    /// (3) the caller's mutation plus the status write in one critical
    /// section, and (4) publication through the funnel below (App-Nap
    /// refresh included). Returns false — after a `log::warn!` — when the
    /// move is stale or illegal, touching nothing; stale supervisors are
    /// expected life, not bugs, so nothing panics.
    ///
    /// The lattice, derived from the production writers:
    ///
    /// * **Opening moves** — `start` and `stop` open the NEXT generation
    ///   (`generation == current + 1`, installed here), which retires every
    ///   in-flight worker of the old one:
    ///   * `any → Starting` — `start` (first run and Retry from any state)
    ///   * `any → Stopping` — `stop` while child handles are still held
    ///   * `any → Idle` — `stop` with no children (idempotent stop)
    /// * **Steady moves** — the caller acts under the current generation:
    ///   * `Starting → Ready` — `complete_startup`
    ///   * `Starting → Error` / `Ready → Error` — `fail_generation` (startup
    ///     failures and the running watchdog)
    ///   * `Stopping → Idle` — stop's teardown completion (a second `stop`
    ///     racing that teardown re-opens as `any → Idle` above)
    ///
    /// Everything else is rejected: `Idle → Ready` (readiness is claimed
    /// only from `starting`), `Ready → Starting` without a new generation
    /// (a Retry must open one), `Stopping → Error` (a stopped generation
    /// cannot fail — entering `stopping` already retired its supervisors).
    fn transition<R: tauri::Runtime>(
        app: &AppHandle<R>,
        inner: &Arc<Mutex<SessionInner>>,
        generation: u64,
        to: SessionStatus,
        mutate: impl FnOnce(&mut SessionInner),
    ) -> bool {
        let mut guard = inner.lock().unwrap_or_else(|e| e.into_inner());
        let from = guard.status;
        let opens_generation = generation == guard.generation + 1;
        let steady = generation == guard.generation;
        let legal = match (from, to) {
            // start's reset path and stop's openings leave any status —
            // but only by opening a new generation.
            (_, SessionStatus::Starting) | (_, SessionStatus::Stopping) => opens_generation,
            // stop's childless opening (any status, new generation) and
            // stop's teardown completion (`stopping → idle` on the same
            // generation the stop opened).
            (_, SessionStatus::Idle) => {
                opens_generation || (steady && from == SessionStatus::Stopping)
            }
            // complete_startup: readiness is claimed from `starting` only.
            (SessionStatus::Starting, SessionStatus::Ready) => steady,
            // fail_generation: the single failure exit, from startup or the
            // running watchdog.
            (SessionStatus::Starting, SessionStatus::Error)
            | (SessionStatus::Ready, SessionStatus::Error) => steady,
            _ => false,
        };
        if !legal {
            log::warn!(
                "Rejected session transition {from} → {to} \
                 (generation {generation}, current {}): stale or illegal move",
                guard.generation
            );
            return false;
        }
        mutate(&mut guard);
        guard.status = to;
        if to == SessionStatus::Ready {
            guard.publish_host_run();
        }
        if opens_generation {
            guard.generation = generation;
        }
        guard.release_runtime_if_settled();
        drop(guard);
        Self::publish_snapshot(app, inner);
        true
    }

    /// The single funnel every state publication passes through (`emit`,
    /// `emit_static` and the transition authority above route here):
    /// refreshes the App-Nap activity —
    /// hold one while the session is live, release it once idle/error
    /// settles (process_activity.rs) — snapshots under the lock, and
    /// emits `pnds:session`. Previously the App-Nap refresh was inlined
    /// twice (emit + emit_static); a third transition path would have
    /// copied it again.
    fn publish_snapshot<R: tauri::Runtime>(app: &AppHandle<R>, inner: &Mutex<SessionInner>) {
        let snapshot = {
            let mut guard = inner.lock().unwrap_or_else(|e| e.into_inner());
            let generation = guard.generation;
            let url = guard.performer_url();
            guard.performer_qr.reconcile(generation, url.as_deref());
            let live = matches!(
                guard.status,
                SessionStatus::Starting | SessionStatus::Ready | SessionStatus::Stopping
            );
            if live && guard.process_activity.is_none() {
                guard.process_activity = Some(crate::process_activity::ProcessActivity::begin(
                    "PNDS live score session",
                ));
            } else if !live {
                guard.process_activity = None;
            }
            if let Some(discovery) = app.try_state::<crate::lan_discovery::LanDiscovery>() {
                discovery.update_run(guard.lan_run());
            }
            guard.snapshot()
        };
        if let Err(e) = (crate::events::SessionSnapshotEvent { snapshot }).emit(app) {
            log::warn!("Failed to emit session snapshot: {e}");
        }
    }

    /// Issue #92: the transparent auto-retry's audit trail — the App log
    /// and the per-session log both record every transient crash. The crash
    /// rate these lines capture is the evidence base for the future
    /// scsynth binary upgrade decision.
    fn log_transient_retry(
        inner: &Arc<Mutex<SessionInner>>,
        generation: u64,
        failure: &crate::project::audio::BootFailure,
    ) {
        log::warn!(
            "scsynth transient startup crash ({}); auto-retrying",
            failure.describe()
        );
        Self::write_session_log_line(
            inner,
            Some(generation),
            &format!(
                "scsynth transient startup crash ({}); auto-retrying",
                failure.describe()
            ),
        );
    }

    /// Issue #92 (2026-08-30 revision): the FINAL boot failure — after the
    /// retries are spent or on a non-transient shape — leaves its shape and
    /// the dead child's last output lines in the session log. A failed
    /// boot's output never reaches the error page (the output readers attach
    /// only after a successful boot), so without this line the only
    /// machine-readable trace of what a crashed scsynth said was nothing.
    fn log_boot_failure(
        inner: &Arc<Mutex<SessionInner>>,
        generation: u64,
        failure: &crate::project::audio::BootFailure,
    ) {
        log::warn!("scsynth boot failed ({})", failure.describe());
        let mut guard = inner.lock().unwrap_or_else(|e| e.into_inner());
        if guard.logger_generation != Some(generation) {
            return;
        }
        if let Some(log) = guard.logger.as_mut() {
            log.write_line(&format!("scsynth boot failed ({})", failure.describe()));
            for line in &failure.output_tail {
                log.write_line(&format!("  | {line}"));
            }
        }
    }

    fn begin_scsynth_boot(&self, generation: u64) -> Result<Option<ScsynthBoot<'_>>, String> {
        let mut inner = self.lock();
        if !inner.is_starting(generation) {
            return Ok(None);
        }
        if inner.has_cleanup_work() || inner.registry_cleanup_unconfirmed {
            return Err(RUNTIME_CLEANUP_PENDING.into());
        }
        inner.scsynth_boot = Some(generation);
        Ok(Some(ScsynthBoot {
            inner: &self.inner,
            generation,
        }))
    }

    /// Run one boot attempt on a fresh port and settle the child before
    /// allowing the transient-crash policy to make another attempt.
    fn boot_scsynth(
        &self,
        generation: u64,
        app_data_dir: &Path,
        sc_cfg: &crate::project::manifest::ScsynthConfig,
        plan: &crate::project::audio::ChannelPlan,
        device: Option<&str>,
        capture: Option<&Arc<crate::project::audio::capture::CaptureRoute>>,
    ) -> Result<Option<u16>, BootFailure> {
        let cancelled = || !self.lock().is_starting(generation);
        if cancelled() {
            return Ok(None);
        }
        if let Some(capture) = capture {
            capture.identity.verify().map_err(BootFailure::other)?;
        }
        let port = allocate_udp_port().map_err(BootFailure::other)?;
        let binary = crate::project::audio::scsynth_binary_path().map_err(BootFailure::other)?;
        let plugins = crate::project::audio::plugins_dir().map_err(BootFailure::other)?;
        // The aggregate needs a durable engine owner as soon as it is used.
        // Other boots defer registration until the engine proves healthy.
        let registry = ChildRegistry::new(app_data_dir.to_path_buf());
        let mut cmd =
            crate::project::audio::scsynth_command(&binary, sc_cfg, plan, port, &plugins, device);
        // §12 marker: the resolved path is part of the spawned command line
        // in both the packaged and the dev layout, so a later targeted
        // cleanup matches exactly this scsynth — never a performer's own.
        let marker = capture
            .and_then(|capture| capture.aggregate_marker())
            .unwrap_or_else(|| binary.to_string_lossy().into_owned());
        let (child, registration) = {
            // Stop and replacement serialize with this spawn, including every retry.
            let inner = self.lock();
            if !inner.is_starting(generation) {
                return Ok(None);
            }
            let mut child = SupervisedChild::spawn_deferred(&registry, marker, &mut cmd)
                .map_err(|error| BootFailure::other(format!("Failed to start scsynth: {error}")))?;
            let registration = capture.map_or(Ok(()), |capture| {
                child.hold_audio_capture(Arc::clone(capture))
            });
            (child, registration)
        };
        let mut process = ScsynthProcess::new(generation, child, port);
        let pid = process.child.id();
        let boot = (|| {
            registration.map_err(|message| {
                BootFailure::other(format!("audio.errors.ownership: {message}"))
            })?;
            let client = crate::project::audio::OscClient::connect(&format!("127.0.0.1:{port}"))
                .map_err(BootFailure::other)?;
            let readiness =
                crate::project::audio::wait_for_scsynth(&client, process.child.child(), cancelled)
                    .map_err(|error| {
                        crate::project::audio::classify_boot_failure(&error, process.child.child())
                    })?;
            if readiness == BootReadiness::Ready {
                if let Some(capture) = capture {
                    capture.identity.verify().map_err(BootFailure::other)?;
                }
                process.child.register();
            }
            Ok(readiness)
        })();
        let accepted = self.finish_scsynth_boot(process, boot, Self::shutdown_scsynth_child)?;
        if accepted.is_some() {
            let device = device.unwrap_or("system default");
            log::info!("scsynth ready on UDP port {port} (pid {pid}, device: {device})");
        }
        Ok(accepted)
    }

    fn finish_scsynth_boot(
        &self,
        mut process: ScsynthProcess,
        boot: Result<BootReadiness, BootFailure>,
        shutdown: impl FnOnce(&mut SupervisedChild) -> ShutdownOutcome,
    ) -> Result<Option<u16>, BootFailure> {
        let generation = process.generation;
        if matches!(boot, Ok(BootReadiness::Ready)) {
            let mut inner = self.lock();
            if inner.is_starting(generation) && inner.scsynth_boot == Some(generation) {
                let port = process.port;
                let child = process.child.child();
                let stdout = child.stdout.take();
                let stderr = child.stderr.take();
                inner.scsynth = Some(process);
                inner.startup_stage = 2;
                drop(inner);
                if let Some(stdout) = stdout {
                    self.spawn_output_reader(stdout, "scsynth", generation);
                }
                if let Some(stderr) = stderr {
                    self.spawn_output_reader(stderr, "scsynth", generation);
                }
                return Ok(Some(port));
            }
        }
        let shutdown = Self::retire_scsynth(&self.inner, process, false, shutdown);
        let Err(mut failure) = boot else {
            return Ok(None);
        };
        if !self.lock().is_starting(generation) {
            return Ok(None);
        }

        if shutdown == ShutdownOutcome::Unconfirmed {
            failure.message.insert_str(0, "audio.errors.cleanup: ");
            failure.exit = None;
        }
        Err(failure)
    }

    fn retire_scsynth(
        inner: &Arc<Mutex<SessionInner>>,
        mut process: ScsynthProcess,
        send_quit: bool,
        shutdown: impl FnOnce(&mut SupervisedChild) -> ShutdownOutcome,
    ) -> ShutdownOutcome {
        // An exited child or a previously attempted teardown cannot authorize
        // an OSC message to a port that another process may now own.
        if send_quit && matches!(process.child.try_wait(), Ok(None)) {
            let port = process.port;
            if let Ok(client) =
                crate::project::audio::OscClient::connect(&format!("127.0.0.1:{port}"))
            {
                crate::project::audio::quit_scsynth(&client, process.master_ready);
            }
        }
        let outcome = shutdown(&mut process.child);
        Self::log_child_shutdown(
            inner,
            process.child.id(),
            "scsynth",
            Some(process.generation),
            outcome,
        );
        if outcome == ShutdownOutcome::Unconfirmed {
            let mut guard = inner.lock().unwrap_or_else(|error| error.into_inner());
            guard.cleanup_children.push(CleanupChild::Scsynth {
                process,
                send_quit: false,
            });
        }
        outcome
    }

    fn shutdown_scsynth_child(child: &mut SupervisedChild) -> ShutdownOutcome {
        child.shutdown(children::SCSYNTH_SHUTDOWN_GRACE_WINDOW)
    }

    /// §8 steps 8–9 (internal): create the App master group with K mono
    /// instances bridging private bus B+i to hardware bus P+i (§7.4).
    fn create_master_stage(
        port: u16,
        plan: &crate::project::audio::ChannelPlan,
        gain: f32,
    ) -> Result<(), String> {
        let client = crate::project::audio::OscClient::connect(&format!("127.0.0.1:{port}"))?;
        let synthdef = crate::project::audio::master_synthdef_path()?;
        crate::project::audio::create_master_stage(&client, &synthdef, plan, gain)
    }

    /// Stops the node score server and scsynth (§12): node SIGTERM with a
    /// grace window, master synth release, scsynth quit. Keep every handle
    /// whose exit could not be confirmed for the next Stop or Retry (§12).
    ///
    /// Issue #93: the two children have separate grace windows — the score
    /// server is bounded at 2s (healthy projects exit in 0.01–0.2s; a
    /// SIGTERM-ignoring server must not stretch the StopCover), scsynth
    /// keeps 5s for CoreAudio teardown. Order stays node-then-scsynth: the
    /// project's graceful shutdown needs scsynth alive to release its
    /// synths (parallelizing was evaluated and rejected).
    ///
    /// The session log stays open THROUGH the teardown (closed at the very
    /// end): the children's final output lines — the shutdown diagnostics
    /// this log exists for (issue #93) — land between the two markers below.
    ///
    /// The session-children record is only cleared for a **confirmed** kill;
    /// an unconfirmed one keeps its ownership record so the next start
    /// re-runs the targeted orphan cleanup before its port preflight. Both
    /// rules live in `SupervisedChild::shutdown` — teardown only sequences
    /// the two children and mirrors the outcomes into the logs.
    fn teardown_children_generation(
        inner: &Arc<Mutex<SessionInner>>,
        generation: u64,
        retry_pending_audio: bool,
    ) {
        let teardown = {
            let mut guard = inner.lock().unwrap_or_else(|e| e.into_inner());
            if guard.generation != generation {
                return;
            }
            guard.take_teardown(retry_pending_audio)
        };
        Self::finish_teardown(inner, teardown);
    }

    fn finish_teardown(inner: &Arc<Mutex<SessionInner>>, teardown: RuntimeTeardown) {
        let RuntimeTeardown {
            children,
            entries: mut cleanup_entries,
            admission,
            gateway,
            dns_mapping,
            analyzer,
            log_generation,
        } = teardown;
        let had_children = !children.is_empty();
        drop(analyzer);
        let mut unconfirmed_entries = Vec::new();
        let mut unconfirmed_children = Vec::new();
        Self::write_session_log_line(inner, log_generation, "Session ending — stopping processes");

        // Clear the stopped run and recover the control listener if it failed.
        if let Some(entry) = admission {
            if !cleanup_entries
                .iter()
                .any(|pending| Arc::ptr_eq(pending, &entry))
            {
                cleanup_entries.push(entry);
            }
        }
        for entry in cleanup_entries {
            if let Err(error) = entry.stop() {
                log::error!("PNDS Client entry cleanup failed: {error}");
                unconfirmed_entries.push(entry);
            }
        }

        if let Some(gateway) = gateway {
            Self::write_session_log_line(inner, log_generation, "Closing the HTTPS entry");
            gateway.shutdown();
            Self::write_session_log_line(inner, log_generation, "HTTPS entry closed");
        }

        // #174: revoke the DNS mapping right after the entry closes — the
        // daemon clears it, the domain turns NXDOMAIN (never the public
        // address), and ordinary forwarding continues. Best-effort: the
        // lease bounds any residue if the daemon is gone.
        if let Some(lease) = dns_mapping {
            Self::write_session_log_line(inner, log_generation, "Revoking the DNS mapping");
            lease.revoke();
            Self::write_session_log_line(inner, log_generation, "DNS mapping revocation attempted");
        }

        // Retained handles carry the original process identity, never a guessed PID.
        // Node remains before scsynth so its graceful release can still use audio.
        for child in children {
            match child {
                CleanupChild::ScoreServer(mut child) => {
                    let outcome = child.shutdown(children::SCORE_SERVER_SHUTDOWN_GRACE_WINDOW);
                    Self::log_child_shutdown(
                        inner,
                        child.id(),
                        "Score server",
                        log_generation,
                        outcome,
                    );
                    if outcome == ShutdownOutcome::Unconfirmed {
                        unconfirmed_children.push(CleanupChild::ScoreServer(child));
                    }
                }
                CleanupChild::Scsynth { process, send_quit } => {
                    Self::retire_scsynth(inner, process, send_quit, Self::shutdown_scsynth_child);
                }
            }
        }

        // Issue #93: the children are reaped by now; give their output
        // readers a short settle so the pipes' last buffered lines land
        // before the log closes, then write the end marker and close. The
        // close stays generation-gated: if a newer session's log replaced
        // this one mid-teardown, leave that log strictly alone (the
        // superseded log then simply ends without its footer).
        if had_children {
            std::thread::sleep(OUTPUT_DRAIN_SETTLE);
        }
        {
            let mut guard = inner.lock().unwrap_or_else(|e| e.into_inner());
            guard.cleanup_children.extend(unconfirmed_children);
            guard.cleanup_entries.extend(unconfirmed_entries);
            guard.teardown_count -= 1;
            let settled = !guard.has_cleanup_work();
            let cleanup_confirmed = settled && !guard.registry_cleanup_unconfirmed;
            if guard.logger_generation == log_generation {
                if let Some(ref mut log) = guard.logger {
                    log.write_line(if cleanup_confirmed {
                        "All processes stopped"
                    } else {
                        "Runtime cleanup still pending"
                    });
                    log.close();
                }
                guard.logger = None;
                guard.logger_generation = None;
            }
            if settled {
                let retired: Vec<_> = guard.pending_recording_retirements.drain().collect();
                for generation in retired {
                    guard.retired_recording_runs.push(RetiredRecordingRun {
                        generation: generation.to_string(),
                    });
                }
            }
            guard.release_runtime_if_settled();
        }
    }

    /// Issue #93: mirrors the shutdown outcome in the App and session logs
    /// (gated on `log_generation` so a concurrent newer session's log is
    /// never touched). The registry discipline (clear on confirm, keep on
    /// unconfirmed) is `SupervisedChild::shutdown`'s own.
    fn log_child_shutdown(
        inner: &Arc<Mutex<SessionInner>>,
        pid: u32,
        label: &str,
        log_generation: Option<u64>,
        outcome: ShutdownOutcome,
    ) {
        let line = match outcome {
            ShutdownOutcome::Confirmed => {
                log::info!("{label} stopped (pid {pid})");
                format!("{label} stopped (pid {pid})")
            }
            ShutdownOutcome::Unconfirmed => {
                let line = format!(
                    "{label} (pid {pid}) could not be confirmed dead; keeping its handle for the next cleanup"
                );
                log::warn!("{line}");
                line
            }
        };
        Self::write_session_log_line(inner, log_generation, &line);
    }

    /// Issue #93: appends one line to the session log, but only while that
    /// log still belongs to `log_generation` — teardown's own markers and
    /// stop outcomes go through here while the log is still open, and a
    /// newer session's log is never written to.
    fn write_session_log_line(
        inner: &Arc<Mutex<SessionInner>>,
        log_generation: Option<u64>,
        line: &str,
    ) {
        let mut guard = inner.lock().unwrap_or_else(|e| e.into_inner());
        if guard.logger_generation == log_generation {
            if let Some(log) = guard.logger.as_mut() {
                log.write_line(line);
            }
        }
    }

    /// §12 stop sequence. Idempotent.
    ///
    /// NOTE: never call `emit` while holding the inner lock — `emit` takes a
    /// snapshot, which locks again (std Mutex is not reentrant → deadlock).
    pub fn stop<R: tauri::Runtime>(&self, app: &AppHandle<R>) -> Result<(), String> {
        self.stop_session(app, None).map(|_| ())
    }

    pub(crate) fn stop_generation<R: tauri::Runtime>(
        &self,
        app: &AppHandle<R>,
        expected: &str,
    ) -> Result<bool, String> {
        let expected = expected.parse().map_err(|_| "Invalid runtime generation")?;
        // Keep new starts outside the review's media and recording cleanup.
        let _admission = crate::participation_client::ROLE_ADMISSION
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        self.stop_session(app, Some(expected))
    }

    /// Candidate cancellation also owns a still-starting generation. Admission
    /// stays held until cleanup finishes, so this cannot stop a replacement run.
    pub(crate) fn stop_creation_generation<R: tauri::Runtime>(
        &self,
        app: &AppHandle<R>,
        expected: &str,
    ) -> Result<bool, String> {
        let expected: u64 = expected.parse().map_err(|_| "Invalid runtime generation")?;
        let _admission = crate::participation_client::ROLE_ADMISSION
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        if self.lock().generation != expected {
            return Ok(false);
        }
        self.stop_session(app, None)
    }

    fn stop_session<R: tauri::Runtime>(
        &self,
        app: &AppHandle<R>,
        expected: Option<u64>,
    ) -> Result<bool, String> {
        if let Some(expected) = expected {
            let guard = self.lock();
            if guard.generation != expected || guard.status != SessionStatus::Ready {
                return Ok(false);
            }
        }
        crate::project_media_view::close_all(app)?;
        use tauri::Manager as _;
        let result = app
            .try_state::<crate::recording::RecordingManager>()
            .map(|recording| self.finish_recording(&recording))
            .unwrap_or(Ok(()));
        let stopped = self.stop_runtime(app, expected)?;
        result.map(|()| stopped)
    }

    fn stop_runtime<R: tauri::Runtime>(
        &self,
        app: &AppHandle<R>,
        expected: Option<u64>,
    ) -> Result<bool, String> {
        let (generation, had_resources) = {
            let guard = self.lock();
            if expected
                .is_some_and(|id| guard.generation != id || guard.status != SessionStatus::Ready)
            {
                return Ok(false);
            }
            (
                guard.generation + 1,
                guard.child.is_some()
                    || guard.scsynth.is_some()
                    || guard.gateway.is_some()
                    || guard.dns_mapping_lease.is_some(),
            )
        };
        // The opening move: `any → Stopping` while runtime resources are
        // held (including an entry/mapping acquired before children spawn).
        // Clearing mode/ip lets the frontend's ??-guard preserve the
        // user's pending selection across the stop barrier. The direct
        // `any → Idle` of an idempotent stop. Either way a new generation
        // opens, retiring every supervisor of the old one.
        let mut teardown = None;
        Self::transition(
            app,
            &self.inner,
            generation,
            if had_resources {
                SessionStatus::Stopping
            } else {
                SessionStatus::Idle
            },
            |inner| {
                // Claim only the run this transition retires.
                teardown = Some(inner.take_teardown(true));
                if had_resources {
                    inner.audio_mode = None;
                    inner.lan_ip = None;
                    inner.host_address = None;
                } else {
                    inner.reset_run_state();
                }
            },
        );
        let Some(teardown) = teardown else {
            return Ok(false);
        };

        let inner = Arc::clone(&self.inner);
        Self::finish_teardown(&inner, teardown);
        use tauri::Manager as _;
        if let Some(recording) = app.try_state::<crate::recording::RecordingManager>() {
            Self::reconcile_retired_recording(&inner, &recording);
        }

        // The completion move closes `stopping` on the generation this stop
        // opened. If a start interleaved during the kill windows, the
        // generation has moved and this is rejected — a dying stop must
        // never overwrite the retry that replaced it (the same §12 rule
        // `fail_generation` upholds for dying supervisors).
        let stopped = !had_resources
            || Self::transition(app, &self.inner, generation, SessionStatus::Idle, |inner| {
                inner.reset_run_state();
            });
        Ok(stopped)
    }

    /// §7.5: set the session's master volume (0–100, dB-linear). A ready
    /// Internal master applies the gain to all bridged outputs.
    pub fn set_master_volume<R: tauri::Runtime>(
        &self,
        app: &AppHandle<R>,
        percent: f32,
    ) -> Result<(), String> {
        let percent = percent.clamp(0.0, 100.0);
        {
            let mut inner = self.lock();
            // Send and record the gain under the same run's lock.
            if let Some(process) = inner
                .scsynth
                .as_ref()
                .filter(|process| process.master_ready)
            {
                let port = process.port;
                let client =
                    crate::project::audio::OscClient::connect(&format!("127.0.0.1:{port}"))?;
                crate::project::audio::set_master_gain(
                    &client,
                    crate::project::audio::volume_percent_to_gain(percent),
                )?;
            }
            inner.volume = percent;
        }
        self.emit(app);
        Ok(())
    }

    fn lock_ready_external_run(
        &self,
        generation: &str,
    ) -> Result<MutexGuard<'_, SessionInner>, String> {
        let inner = self.lock();
        if inner.status != SessionStatus::Ready
            || inner.audio_mode != Some(AudioMode::External)
            || inner.generation.to_string() != generation
        {
            return Err("The External volume session is no longer current".into());
        }
        Ok(inner)
    }

    /// A delayed fader gesture can only send on the External run it came from.
    pub fn set_external_master_volume<R: tauri::Runtime>(
        &self,
        app: &AppHandle<R>,
        expected_generation: &str,
        percent: f32,
    ) -> Result<SessionSnapshot, String> {
        if !(0.0..=100.0).contains(&percent) {
            return Err("External volume must be between 0 and 100 percent".into());
        }
        let (target, client) = {
            let inner = self.lock_ready_external_run(expected_generation)?;
            let target = inner.osc_target.clone().ok_or("No applied OSC target")?;
            let client = inner
                .external_volume
                .as_ref()
                .and_then(ExternalVolume::client);
            (target, client)
        };
        // Name resolution can block. Recheck run ownership before the UDP write.
        let client = client.map_or_else(|| ExternalVolume::connect(&target), Ok);
        let snapshot = {
            let mut inner = self.lock_ready_external_run(expected_generation)?;
            let volume = inner
                .external_volume
                .as_mut()
                .ok_or("The External volume state is unavailable")?;
            if let Err(error) = volume.set_percent(percent, client) {
                log::warn!("External volume send failed: {error}");
            }
            inner.snapshot()
        };
        self.emit(app);
        Ok(snapshot)
    }

    /// v1.5.0 (#130): flips the projection start gate (投影开演 ⇄ 撤回).
    /// The gate is Rust-authoritative and session-level: both windows and
    /// the ⌘⏎ menu accelerator act through here (an occluded projection
    /// webview can drop frontend-relayed events; a command + snapshot
    /// publication cannot), and `reset_run_state` returns it to 简介 on
    /// every Load/switch. Only a READY session has a stage to reveal —
    /// anything else is a diagnosable error (the UI entries are gated on
    /// ready; this is the defense behind them).
    pub fn toggle_projection_start<R: tauri::Runtime>(
        &self,
        app: &AppHandle<R>,
    ) -> Result<(), String> {
        let started = {
            let mut inner = self.lock();
            if inner.status != SessionStatus::Ready {
                return Err("The projection gate only acts on a ready session.".to_string());
            }
            inner.projection_started = !inner.projection_started;
            inner.projection_started
        };
        log::info!("Projection gate toggled: {started}");
        // Outside the inner lock (the emit funnel takes its own).
        self.emit(app);
        Ok(())
    }

    /// Read-only QR encoding is bound to one ready run, including private tests.
    pub(crate) fn creation_performer_qr_url(
        &self,
        expected_url: &str,
        generation: &str,
    ) -> Result<String, String> {
        let inner = self.lock();
        let url = inner.performer_url();
        if inner.generation.to_string() != generation || url.as_deref() != Some(expected_url) {
            return Err("The test performer entry changed or is unavailable".into());
        }
        url.ok_or_else(|| "A ready test performer entry is required".into())
    }

    pub(crate) fn toggle_performer_qr<R: tauri::Runtime>(
        &self,
        app: &AppHandle<R>,
    ) -> Result<Option<super::qr::Request>, String> {
        let request = {
            let mut inner = self.lock();
            let url = inner
                .performer_url()
                .ok_or("A ready performer entry is required to show its QR code")?;
            let generation = inner.generation;
            inner.performer_qr.reconcile(generation, Some(&url));
            inner.performer_qr.toggle(generation, &url)
        };
        self.emit(app);
        Ok(request)
    }

    pub(crate) fn finish_performer_qr<R: tauri::Runtime>(
        &self,
        app: &AppHandle<R>,
        request: &super::qr::Request,
        result: Result<String, String>,
    ) -> Result<(), String> {
        let result = {
            let mut inner = self.lock();
            let generation = inner.generation;
            let url = inner.performer_url();
            inner.performer_qr.reconcile(generation, url.as_deref());
            inner.performer_qr.finish(request, result)
        };
        self.emit(app);
        result
    }

    pub fn hide_performer_qr<R: tauri::Runtime>(&self, app: &AppHandle<R>) {
        self.lock().performer_qr.hide();
        self.emit(app);
    }

    /// True while a score-server child is (or should be) running.
    pub fn has_active_session(&self) -> bool {
        self.lock().has_active_session()
    }

    /// Serialize a bundle's final atomic publication with session ownership.
    /// Staging and old-tree cleanup happen outside this bounded critical section.
    pub(crate) fn with_inactive_project<T>(
        &self,
        target: &Path,
        publish: impl FnOnce() -> Result<T, String>,
    ) -> Result<T, String> {
        let inner = self.lock();
        if inner.has_active_session() {
            let target = target
                .canonicalize()
                .unwrap_or_else(|_| target.to_path_buf());
            // A vanished alias or unreadable active root leaves ownership
            // uncertain; refuse publication until that session is stopped.
            let running = inner
                .project_path
                .as_ref()
                .and_then(|path| Path::new(path).canonicalize().ok());
            if running.is_none_or(|running| running == target) {
                return Err(
                    "Stop the running project before replacing its installed bundle".into(),
                );
            }
        }
        publish()
    }

    /// PIDs of the child processes this manager currently owns handles for
    /// (node score server + scsynth). Empty when no session is live; empties
    /// as teardown reaps each child. Preflight passes these to the orphan
    /// cleanup and the port check so that checking project B never harms the
    /// running project A (v1.2.3, issue #37).
    pub fn active_child_pids(&self) -> HashSet<u32> {
        let inner = self.lock();
        let mut pids = HashSet::new();
        if let Some(pid) = inner.child.as_ref().map(|c| c.id()) {
            pids.insert(pid);
        }
        if let Some(process) = &inner.scsynth {
            pids.insert(process.child.id());
        }
        pids.extend(inner.cleanup_children.iter().map(CleanupChild::id));
        pids
    }

    pub fn check_port_status(
        &self,
        port: u16,
    ) -> Result<crate::project::ports::PortStatus, String> {
        let inner = self.lock();
        let mut status = crate::project::ports::port_status(port)?;
        Self::attribute_port(&inner, &mut status);
        Ok(status)
    }

    pub fn release_port(
        &self,
        port: u16,
        confirmed: &crate::project::ports::PortOccupant,
    ) -> Result<crate::project::ports::PortReleaseResult, String> {
        let mut result = crate::project::ports::release_port(port, confirmed)?;
        let inner = self.lock();
        Self::attribute_port(&inner, &mut result.status);
        Ok(result)
    }

    fn attribute_port(inner: &SessionInner, status: &mut crate::project::ports::PortStatus) {
        if status.managed_by_app
            && status.occupant.as_ref().is_some_and(|occupant| {
                inner
                    .applied_score_process
                    .as_ref()
                    .is_some_and(|identity| {
                        identity.matches(occupant.pid, Some(&occupant.started_at))
                    })
            })
            && inner
                .applied_score_ports
                .is_some_and(|ports| ports.contains(&status.port))
        {
            status.running_project = inner.project_name.clone();
        }
    }
}

/// Builds a readable error line from a health payload in `error` status (§5).
pub(crate) fn validate_runtime_health(
    health: &HealthPayload,
    manifest: &Manifest,
    mode: Option<AudioMode>,
    target: Option<&str>,
    run_id: Option<&str>,
) -> Result<(), String> {
    let server = health
        .score_server
        .as_ref()
        .ok_or("participation.errors.runtimePortsHealth: scoreServer missing")?;
    let audio = health
        .audio
        .as_ref()
        .ok_or("participation.errors.runtimePortsHealth: audio missing")?;
    if health.project_id.as_deref() != Some(manifest.id.as_str())
        || health.audio_mode.as_deref() != mode.as_ref().map(AudioMode::as_str)
        || server.performer_port != Some(manifest.score_server.performer_port)
        || server.monitor_port != Some(manifest.score_server.monitor_port)
        || run_id.is_some_and(|run_id| server.runtime_run_id.as_deref() != Some(run_id))
        || server.error.is_some()
        || audio.error.is_some()
        || !["starting", "ready"].contains(&health.status.as_str())
    {
        return Err("participation.errors.runtimePortsHealth: run, project, audio mode or service assignment does not match".into());
    }
    let expected = if mode == Some(AudioMode::None) {
        "disabled"
    } else {
        "ready"
    };
    let awaiting = health.status == "starting" && audio.status == "starting";
    if (!awaiting && (audio.status != expected || audio.target.as_deref() != target))
        || (health.status == "ready" && audio.status != expected)
    {
        return Err(
            "participation.errors.runtimePortsHealth: audio is not ready for this run".into(),
        );
    }
    Ok(())
}

fn health_error_message(health: &HealthPayload) -> String {
    let mut parts = Vec::new();
    if let Some(audio) = &health.audio {
        if let Some(err) = &audio.error {
            parts.push(format!("Audio: {err}"));
        }
    }
    if let Some(server) = &health.score_server {
        if let Some(err) = &server.error {
            parts.push(format!("Score server: {err}"));
        }
    }
    if parts.is_empty() {
        "Project reported an error during startup.".to_string()
    } else {
        parts.join("\n")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn competing_controlled_check_does_not_change_the_session() {
        let dir = tempfile::tempdir().unwrap();
        let _check =
            crate::project::runtime_gate::RuntimeLease::acquire(&dir.path().join("runtime.lock"))
                .unwrap();
        let app = tauri::test::mock_app().handle().clone();
        crate::events::events_builder().mount_events(&app);
        let manager = SessionManager::default();
        let before = manager.creation_runtime();
        let error = manager
            .start(
                app,
                dir.path().to_path_buf(),
                StartRequest::new("/missing".into(), AudioMode::None, "127.0.0.1".into(), None),
            )
            .unwrap_err();
        assert!(error.contains("active"), "{error}");
        let after = manager.creation_runtime();
        assert_eq!(after.generation, before.generation);
        assert_eq!(after.snapshot.status, before.snapshot.status);
        let report = crate::project::diagnostics::diagnose_project(dir.path(), None);
        assert!(!report.static_passed);
    }

    /// A supervised `sleep` child recorded in `dir`'s registry — the test
    /// stand-in for a session child (node score server / scsynth).
    pub(super) fn supervised_sleep(dir: &Path, seconds: u32) -> SupervisedChild {
        let registry = ChildRegistry::new(dir.to_path_buf());
        let mut cmd = Command::new("sleep");
        cmd.arg(seconds.to_string());
        SupervisedChild::spawn(&registry, format!("sleep {seconds}"), &mut cmd).unwrap()
    }

    #[test]
    fn shared_library_environment_reports_exact_verified_files() {
        let mut request =
            StartRequest::new("/score".into(), AudioMode::None, "192.168.1.2".into(), None);
        request.shared_libraries.insert(
            "p5".into(),
            crate::project::shared_libraries::ResolvedLibrary {
                version: "2.3.4".into(),
                kind: crate::project::shared_libraries::SharedLibraryKind::Browser,
                path: "/app/shared/p5.min.js".into(),
                browser_path: None,
            },
        );
        let environment = build_score_server_env(&request);
        let (_, encoded) = environment
            .iter()
            .find(|(key, _)| key == "PNDS_SHARED_LIBRARIES")
            .unwrap();
        let value: serde_json::Value = serde_json::from_str(encoded).unwrap();
        assert_eq!(value["p5"]["version"], "2.3.4");
        assert_eq!(value["p5"]["path"], "/app/shared/p5.min.js");
        assert_eq!(value["p5"]["kind"], "browser");
    }

    #[test]
    fn applied_sample_rate_is_reported_until_run_cleanup() {
        let mut inner = SessionInner {
            status: SessionStatus::Ready,
            applied_sample_rate: Some(48_000),
            ..SessionInner::default()
        };
        assert_eq!(inner.snapshot().applied_sample_rate, Some(48_000));
        inner.reset_run_state();
        assert_eq!(inner.snapshot().applied_sample_rate, None);
    }

    #[test]
    fn env_internal_injects_osc_bus_and_channels() {
        let mut request = StartRequest::new(
            "/p".to_string(),
            crate::types::AudioMode::Internal,
            "192.168.1.10".to_string(),
            None,
        );
        request.resolved_osc_target = Some("127.0.0.1:49328".to_string());
        // A 16ch project fully bridged: B = K = 16, N = 16 — never fixed 2.
        request.channel_plan = Some(crate::project::audio::channel_plan(16, 16));
        let env = build_score_server_env(&request);
        let get = |k: &str| {
            env.iter()
                .find(|(key, _)| key == k)
                .map(|(_, v)| v.as_str())
        };
        assert_eq!(get("PNDS_OSC_TARGET"), Some("127.0.0.1:49328"));
        assert_eq!(get("PNDS_AUDIO_OUTPUT_BUS"), Some("16"));
        assert_eq!(get("PNDS_AUDIO_OUTPUT_CHANNELS"), Some("16"));
        assert_eq!(get("PNDS_AUDIO_INPUT_CHANNELS"), Some("0"));
        assert_eq!(get("PNDS_HOST_IP"), Some("192.168.1.10"));
        // Channel-poor bridge: 16ch project on a 2ch device → B = K = 2, N = 16.
        request.channel_plan = Some(crate::project::audio::channel_plan(16, 2));
        let env = build_score_server_env(&request);
        let get = |k: &str| {
            env.iter()
                .find(|(key, _)| key == k)
                .map(|(_, v)| v.as_str())
        };
        assert_eq!(get("PNDS_AUDIO_OUTPUT_BUS"), Some("2"));
        assert_eq!(get("PNDS_AUDIO_OUTPUT_CHANNELS"), Some("16"));
    }

    #[test]
    fn env_internal_capture_uses_actual_input_count_and_private_bus_offset() {
        let mut request = StartRequest::new(
            "/p".into(),
            crate::types::AudioMode::Internal,
            "192.168.1.10".into(),
            None,
        );
        request.resolved_osc_target = Some("127.0.0.1:49328".into());
        request.channel_plan =
            Some(crate::project::audio::capture::input_channel_plan(2, 2, 2, 2, 2, 8).unwrap());
        let env = build_score_server_env(&request)
            .into_iter()
            .collect::<std::collections::HashMap<_, _>>();
        assert_eq!(env["PNDS_AUDIO_INPUT_CHANNELS"], "2");
        assert_eq!(env["PNDS_AUDIO_OUTPUT_BUS"], "6");
        assert_eq!(env["PNDS_AUDIO_OUTPUT_CHANNELS"], "2");
    }

    #[test]
    fn env_external_injects_target_only() {
        let mut request = StartRequest::new(
            "/p".to_string(),
            crate::types::AudioMode::External,
            "192.168.1.10".to_string(),
            Some("127.0.0.1:3333".to_string()),
        );
        request.resolved_osc_target = Some("127.0.0.1:3333".to_string());
        let env = build_score_server_env(&request);
        let get = |k: &str| {
            env.iter()
                .find(|(key, _)| key == k)
                .map(|(_, v)| v.as_str())
        };
        assert_eq!(get("PNDS_OSC_TARGET"), Some("127.0.0.1:3333"));
        assert_eq!(get("PNDS_AUDIO_OUTPUT_BUS"), None);
        assert_eq!(get("PNDS_HOST_IP"), Some("192.168.1.10"));
    }

    #[test]
    fn env_none_injects_host_only() {
        let request = StartRequest::new(
            "/p".to_string(),
            crate::types::AudioMode::None,
            "192.168.1.10".to_string(),
            None,
        );
        let env = build_score_server_env(&request);
        assert_eq!(env.len(), 1);
        assert_eq!(env[0].0, "PNDS_HOST_IP");
    }

    /// #58: a minimal manifest with a chosen `telematic` declaration.
    fn manifest_with(id: &str, telematic_json: &str) -> Manifest {
        serde_json::from_str(&format!(
            r#"{{ "schemaVersion": 1, "id": "{id}", "name": "X", "version": "0.1.0", {telematic_json}
                "scoreServer": {{ "entry": "s.js", "workingDirectory": ".", "performerPort": 1, "monitorPort": 2 }},
                "audio": {{ "defaultMode": "none", "supportedModes": ["none"] }} }}"#
        ))
        .unwrap()
    }

    /// #58: global node config of the Settings「节点」section.
    fn node_prefs(
        name: Option<&str>,
        url: Option<&str>,
        token: Option<&str>,
    ) -> crate::types::AppPreferences {
        crate::types::AppPreferences {
            node_name: name.map(str::to_string),
            hub_url: url.map(str::to_string),
            hub_token: token.map(str::to_string),
            ..Default::default()
        }
    }

    const NODE_NAME: Option<&str> = Some("Concert-MacBook");
    const HUB_URL: Option<&str> = Some("wss://hub.example.org:3000");
    const HUB_TOKEN: Option<&str> = Some("secret-token");

    /// #58: the resolver injects only on declaration × completeness, and
    /// the room is always the derivation `{manifest.id}_{group}` — default
    /// group 1, the project's own「Room」choice when saved, never another
    /// project's.
    #[test]
    fn hub_resolution_requires_declaration_and_complete_config() {
        let declared = manifest_with("my-work", "\"telematic\": true,");
        let undeclared = manifest_with("my-work", "");

        // No declaration → never injected, whatever the config.
        assert!(
            resolve_hub_injection(&undeclared, &node_prefs(NODE_NAME, HUB_URL, HUB_TOKEN))
                .is_none()
        );

        // Declared + complete → all four, derived room at the default group.
        let injection =
            resolve_hub_injection(&declared, &node_prefs(NODE_NAME, HUB_URL, HUB_TOKEN)).unwrap();
        assert_eq!(injection.node_id, "Concert-MacBook");
        assert_eq!(injection.url, "wss://hub.example.org:3000");
        assert_eq!(injection.token, "secret-token");
        assert_eq!(injection.room, "my-work_1");

        // Declared but any field missing/blank → nothing (all-or-nothing).
        for incomplete in [
            node_prefs(None, HUB_URL, HUB_TOKEN),
            node_prefs(NODE_NAME, None, HUB_TOKEN),
            node_prefs(NODE_NAME, HUB_URL, None),
            node_prefs(Some("   "), HUB_URL, HUB_TOKEN),
            node_prefs(NODE_NAME, Some(""), HUB_TOKEN),
            node_prefs(NODE_NAME, HUB_URL, Some(" \t ")),
        ] {
            assert!(
                resolve_hub_injection(&declared, &incomplete).is_none(),
                "must not inject: {incomplete:?}"
            );
        }

        // Saved group of THIS project picks the suffix; another project's
        // entry is irrelevant; the range's top end works.
        let mut prefs = node_prefs(NODE_NAME, HUB_URL, HUB_TOKEN);
        prefs.hub_rooms.insert("my-work".to_string(), 3);
        let injection = resolve_hub_injection(&declared, &prefs).unwrap();
        assert_eq!(injection.room, "my-work_3");
        prefs.hub_rooms.insert("other-work".to_string(), 2);
        let injection = resolve_hub_injection(&declared, &prefs).unwrap();
        assert_eq!(injection.room, "my-work_3");
        prefs.hub_rooms.insert("my-work".to_string(), 2);
        let injection = resolve_hub_injection(&declared, &prefs).unwrap();
        assert_eq!(injection.room, "my-work_2");
    }

    /// #58: the four hub variables are orthogonal to the audio mode —
    /// every mode carries all four when resolved, none when not; the token
    /// arrives as its own variable, the URL stays exactly the configured
    /// string.
    #[test]
    fn hub_env_rides_every_audio_mode_or_none_at_all() {
        let hub = resolve_hub_injection(
            &manifest_with("my-work", "\"telematic\": true,"),
            &node_prefs(NODE_NAME, HUB_URL, HUB_TOKEN),
        )
        .unwrap();
        for mode in [AudioMode::Internal, AudioMode::External, AudioMode::None] {
            let mut request =
                StartRequest::new("/p".to_string(), mode, "192.168.1.10".to_string(), None);
            request.resolved_osc_target = Some("127.0.0.1:49328".to_string());
            request.channel_plan = Some(crate::project::audio::channel_plan(2, 2));
            request.hub = Some(hub.clone());
            let env = build_score_server_env(&request);
            let get = |k: &str| {
                env.iter()
                    .find(|(key, _)| key == k)
                    .map(|(_, v)| v.as_str())
            };
            assert_eq!(get("PNDS_NODE_ID"), Some("Concert-MacBook"), "{mode}");
            assert_eq!(
                get("PNDS_HUB_URL"),
                Some("wss://hub.example.org:3000"),
                "{mode}"
            );
            assert_eq!(get("PNDS_HUB_TOKEN"), Some("secret-token"), "{mode}");
            assert_eq!(get("PNDS_HUB_ROOM"), Some("my-work_1"), "{mode}");

            // Unresolved (undeclared or incomplete) → not one of them, any mode.
            request.hub = None;
            let env = build_score_server_env(&request);
            assert!(
                env.iter()
                    .all(|(key, _)| !key.starts_with("PNDS_HUB_") && key != "PNDS_NODE_ID"),
                "{mode}"
            );
        }
    }

    /// #62: a manifest-declared performer address replaces the injected
    /// `PNDS_HOST_IP` in every audio mode — the Project keeps reading the
    /// same variable; undeclared keeps the selected LAN IP (the earlier
    /// env tests pin that fallback with plain IPs for all three modes).
    #[test]
    fn declared_performer_address_replaces_host_ip_in_every_mode() {
        for mode in [AudioMode::Internal, AudioMode::External, AudioMode::None] {
            let mut request =
                StartRequest::new("/p".to_string(), mode, "192.168.1.10".to_string(), None);
            request.resolved_osc_target = Some("127.0.0.1:49328".to_string());
            request.channel_plan = Some(crate::project::audio::channel_plan(2, 2));
            request.performer_address = Some("mywork.local".to_string());
            let env = build_score_server_env(&request);
            let host = env
                .iter()
                .find(|(key, _)| key == "PNDS_HOST_IP")
                .unwrap_or_else(|| panic!("{mode}: PNDS_HOST_IP missing"));
            assert_eq!(host.1, "mywork.local", "{mode}");
            // Declared + none mode still injects ONLY the host variable —
            // the replacement never widens the none-mode surface.
            if mode == AudioMode::None {
                assert_eq!(env.len(), 1, "{mode}: {env:?}");
            }

            // Undeclared → exactly the selected LAN IP.
            request.performer_address = None;
            let env = build_score_server_env(&request);
            let host = env
                .iter()
                .find(|(key, _)| key == "PNDS_HOST_IP")
                .unwrap_or_else(|| panic!("{mode}: PNDS_HOST_IP missing"));
            assert_eq!(host.1, "192.168.1.10", "{mode}");
        }
    }

    #[test]
    fn multichannel_volume_updates_the_master_group_and_resets_between_runs() {
        use rosc::{OscMessage, OscPacket, OscType};

        let app = tauri::test::mock_app().handle().clone();
        crate::events::events_builder().mount_events(&app);
        let manager = SessionManager::default();
        for device_channels in [16, 4] {
            let receiver = UdpSocket::bind(("127.0.0.1", 0)).unwrap();
            receiver
                .set_read_timeout(Some(Duration::from_secs(1)))
                .unwrap();
            {
                let mut inner = manager.lock();
                inner.status = SessionStatus::Ready;
                inner.audio_mode = Some(AudioMode::Internal);
                inner.scsynth = Some(ScsynthProcess::exited_fixture(
                    inner.generation,
                    receiver.local_addr().unwrap().port(),
                    true,
                ));
                inner.channel_plan = Some(crate::project::audio::channel_plan(16, device_channels));
            }
            assert_eq!(manager.snapshot().volume, 100.0);
            for percent in [80.0, 0.0, 80.0] {
                manager.set_master_volume(&app, percent).unwrap();
                let mut bytes = [0; 128];
                let size = receiver.recv(&mut bytes).unwrap();
                let (_, packet) = rosc::decoder::decode_udp(&bytes[..size]).unwrap();
                assert_eq!(
                    packet,
                    OscPacket::Message(OscMessage {
                        addr: "/n_set".into(),
                        args: vec![
                            OscType::Int(crate::project::audio::MASTER_GROUP_ID),
                            OscType::String("gain".into()),
                            OscType::Float(crate::project::audio::volume_percent_to_gain(percent)),
                        ],
                    })
                );
                assert_eq!(manager.snapshot().volume, percent);
            }
            manager.lock().reset_run_state();
            assert_eq!(manager.snapshot().volume, 100.0);
        }
    }

    #[test]
    fn stereo_volume_starts_at_100_and_resets_between_runs() {
        let app = tauri::test::mock_app().handle().clone();
        // tauri-specta emits resolve their registry entry at call time;
        // mount the real event set on the mock app.
        crate::events::events_builder().mount_events(&app);
        let manager = SessionManager::default();
        assert_eq!(manager.snapshot().volume, 100.0);
        {
            let mut inner = manager.lock();
            inner.channel_plan = Some(crate::project::audio::channel_plan(2, 2));
        }
        manager.set_master_volume(&app, 40.0).unwrap();
        assert_eq!(manager.snapshot().volume, 40.0);
        manager.lock().reset_run_state();
        assert_eq!(manager.snapshot().volume, 100.0);
    }

    /// #130: the projection gate — ready-gated toggling, session-level
    /// reset through `reset_run_state` (the Load/switch reset point).
    #[test]
    fn projection_gate_toggles_on_ready_and_resets_per_session() {
        let app = tauri::test::mock_app().handle().clone();
        crate::events::events_builder().mount_events(&app);
        let manager = SessionManager::default();

        // Not a ready session: a diagnosable error, never a silent flip.
        let err = manager.toggle_projection_start(&app).unwrap_err();
        assert!(err.contains("ready"), "unexpected: {err}");
        assert!(!manager.snapshot().projection_started);

        {
            let mut inner = manager.lock();
            inner.status = SessionStatus::Ready;
        }
        manager.toggle_projection_start(&app).unwrap();
        assert!(manager.snapshot().projection_started);
        // 撤回 — the same action reverses.
        manager.toggle_projection_start(&app).unwrap();
        assert!(!manager.snapshot().projection_started);

        // 开演 again, then a Load/switch (reset_run_state) re-gates the
        // NEXT work to 简介 even if the previous one was revealed.
        manager.toggle_projection_start(&app).unwrap();
        {
            let mut inner = manager.lock();
            inner.reset_run_state();
        }
        assert!(!manager.snapshot().projection_started);
    }

    #[test]
    fn udp_port_allocation_returns_free_port() {
        let port = allocate_udp_port().unwrap();
        assert!(port > 1023);
    }

    #[test]
    fn lan_addresses_exclude_loopback() {
        let ips = list_lan_addresses().unwrap();
        assert!(ips.iter().all(|ip| !ip.starts_with("127.")));
    }

    #[test]
    fn lan_addresses_exclude_vpn_tunnels_but_keep_physical_private_addresses() {
        let interface = |name: &str, ip: &str| if_addrs::Interface {
            name: name.to_string(),
            addr: if_addrs::IfAddr::V4(if_addrs::Ifv4Addr {
                ip: ip.parse().unwrap(),
                netmask: "255.255.255.0".parse().unwrap(),
                prefixlen: 24,
                broadcast: None,
            }),
            index: None,
            #[cfg(windows)]
            adapter_name: name.to_string(),
        };
        let ips = lan_addresses_from_interfaces(vec![
            interface("utun6", "172.19.0.1"),
            interface("tun0", "10.8.0.1"),
            interface("en0", "192.168.11.31"),
            interface("en1", "10.0.0.5"),
            interface("en0", "192.168.11.31"),
            interface("lo0", "127.0.0.1"),
        ]);
        assert_eq!(ips, vec!["10.0.0.5", "192.168.11.31"]);
    }

    #[test]
    fn graceful_stop_kills_child() {
        let mut child = Command::new("sleep").arg("30").spawn().unwrap();
        let pid = child.id();
        assert!(children::kill_escalate(
            &mut child,
            pid,
            Duration::from_secs(2)
        ));
        assert!(child.try_wait().unwrap().is_some());
    }

    #[tokio::test]
    async fn ports_use_applied_runtime_and_direct_command_cannot_kill_managed_child() {
        use crate::project::ports::{test_support, PortReleaseOutcome};
        use tauri::Manager;

        let app = tauri::test::mock_app();
        app.manage(SessionManager::default());
        let manager = app.state::<SessionManager>();
        let dir = tempfile::tempdir().unwrap();
        let registry = ChildRegistry::new(dir.path().into());
        let mut child = SupervisedChild::spawn(
            &registry,
            "ports-fixture",
            &mut test_support::listener_command(0),
        )
        .unwrap();
        let port_a = test_support::read_port(child.child());
        let external_b = test_support::Listener::spawn(0);
        {
            let mut inner = manager.lock();
            inner.project_name = Some("Running A".into());
            inner.project_path = Some("/running/A".into());
            inner.applied_score_ports = Some([port_a, port_a]);
            inner.applied_score_process = Some(child.identity().clone());
            inner.child = Some(child);
        }

        let a = crate::commands::project::check_port_status(port_a, app.state())
            .await
            .unwrap();
        assert!(a.managed_by_app);
        assert_eq!(a.running_project.as_deref(), Some("Running A"));
        let b = crate::commands::project::check_port_status(external_b.port, app.state())
            .await
            .unwrap();
        assert!(!b.managed_by_app);
        assert_eq!(b.running_project, None);
        assert_eq!(b.occupant.unwrap().pid, external_b.pid);

        let confirmed = a.occupant.unwrap();
        let result = crate::commands::project::release_port(port_a, confirmed.clone(), app.state())
            .await
            .unwrap();
        assert_eq!(result.outcome, PortReleaseOutcome::Cancelled);
        assert_eq!(result.status.occupant, Some(confirmed.clone()));

        // Teardown moves real handles out of SessionInner before waiting.
        // That temporary move must not revoke protection or runtime attribution.
        let mut draining = manager.lock().child.take().unwrap();
        let result = crate::commands::project::release_port(port_a, confirmed, app.state())
            .await
            .unwrap();
        assert_eq!(result.outcome, PortReleaseOutcome::Cancelled);
        assert_eq!(result.status.running_project.as_deref(), Some("Running A"));
        assert_eq!(
            draining.shutdown(Duration::from_secs(2)),
            ShutdownOutcome::Confirmed
        );
        drop(draining);

        // The same applied port later held by an external process is external.
        let replacement = test_support::Listener::spawn(port_a);
        let status = manager.check_port_status(port_a).unwrap();
        assert!(!status.managed_by_app);
        assert_eq!(status.running_project, None);
        assert_eq!(status.occupant.unwrap().pid, replacement.pid);
    }

    /// Regression: stop() with no running child deadlocked before (emit was
    /// called while holding the inner lock).
    #[test]
    fn stop_without_child_returns_ok() {
        let app = tauri::test::mock_app().handle().clone();
        // tauri-specta emits resolve their registry entry at call time;
        // mount the real event set on the mock app.
        crate::events::events_builder().mount_events(&app);
        let manager = SessionManager::default();
        manager.stop(&app).unwrap();
        assert_eq!(manager.snapshot().status, SessionStatus::Idle);
        // Idempotent: a second stop is fine too.
        manager.stop(&app).unwrap();
    }

    #[test]
    fn generation_bound_stop_leaves_a_newer_running_session_intact() {
        let app = tauri::test::mock_app().handle().clone();
        crate::events::events_builder().mount_events(&app);
        let manager = SessionManager::default();
        let dir = tempfile::tempdir().unwrap();
        {
            let mut inner = manager.lock();
            inner.child = Some(supervised_sleep(dir.path(), 30));
            inner.status = SessionStatus::Ready;
            inner.generation = 11;
        }
        assert!(!manager.stop_generation(&app, "10").unwrap());
        assert!(manager.has_active_session());
        assert_eq!(manager.runtime_generation(), "11");
        assert!(manager.stop_generation(&app, "11").unwrap());
        assert_eq!(manager.snapshot().status, SessionStatus::Idle);
    }

    #[test]
    fn stop_with_child_terminates_and_resets() {
        let app = tauri::test::mock_app().handle().clone();
        // tauri-specta emits resolve their registry entry at call time;
        // mount the real event set on the mock app.
        crate::events::events_builder().mount_events(&app);
        let manager = SessionManager::default();
        let dir = tempfile::tempdir().unwrap();

        let pid = {
            let mut inner = manager.lock();
            let child = supervised_sleep(dir.path(), 30);
            let pid = child.id();
            inner.child = Some(child);
            inner.status = SessionStatus::Ready;
            pid
        };
        assert!(manager.has_active_session());

        manager.stop(&app).unwrap();

        assert!(!manager.has_active_session());
        assert_eq!(manager.snapshot().status, SessionStatus::Idle);
        let alive = Command::new("/bin/kill")
            .args(["-0", &pid.to_string()])
            .status()
            .map(|s| s.success())
            .unwrap_or(false);
        assert!(!alive);
    }

    /// v1.2.3 (issue #37): the manager exposes exactly the pids it owns
    /// handles for, so preflight can exempt the live session's children
    /// (node + scsynth) from orphan cleanup and port conflicts. The set
    /// empties once stop() has reaped the children.
    #[test]
    fn active_child_pids_track_owned_children_until_stop() {
        let app = tauri::test::mock_app().handle().clone();
        // tauri-specta emits resolve their registry entry at call time;
        // mount the real event set on the mock app.
        crate::events::events_builder().mount_events(&app);
        let manager = SessionManager::default();
        let dir = tempfile::tempdir().unwrap();
        assert!(manager.active_child_pids().is_empty());

        let expected: HashSet<u32> = {
            let mut inner = manager.lock();
            let node = supervised_sleep(dir.path(), 30);
            let scsynth = supervised_sleep(dir.path(), 31);
            let expected: HashSet<u32> = [node.id(), scsynth.id()].into_iter().collect();
            inner.child = Some(node);
            inner.scsynth = Some(ScsynthProcess::new(inner.generation, scsynth, 0));
            inner.status = SessionStatus::Ready;
            expected
        };
        assert_eq!(manager.active_child_pids(), expected);

        manager.stop(&app).unwrap();
        assert!(manager.active_child_pids().is_empty());
    }

    #[test]
    fn bundle_publication_preserves_the_running_install_and_uncleared_resources() {
        let manager = SessionManager::default();
        let dir = tempfile::tempdir().unwrap();
        let installed = dir.path().join("installed");
        let other = dir.path().join("other");
        let alias = dir.path().join("alias");
        std::fs::create_dir(&installed).unwrap();
        std::fs::create_dir(&other).unwrap();
        std::os::unix::fs::symlink(&installed, &alias).unwrap();
        let published = std::cell::Cell::new(false);
        let publish = || {
            published.set(true);
            Ok(())
        };
        for status in [
            SessionStatus::Starting,
            SessionStatus::Ready,
            SessionStatus::Stopping,
        ] {
            manager.lock().status = status;
            manager.lock().project_path = Some(installed.to_string_lossy().into_owned());
            for target in [&installed, &alias] {
                published.set(false);
                assert!(manager.with_inactive_project(target, publish).is_err());
                assert!(!published.get());
            }
            manager.with_inactive_project(&other, publish).unwrap();
            assert!(published.get());
        }
        for (teardown_count, registry_cleanup_unconfirmed) in [(1, false), (0, true)] {
            let mut inner = manager.lock();
            inner.status = SessionStatus::Error;
            inner.teardown_count = teardown_count;
            inner.registry_cleanup_unconfirmed = registry_cleanup_unconfirmed;
            drop(inner);
            assert!(manager.with_inactive_project(&installed, publish).is_err());
        }
        {
            let mut inner = manager.lock();
            inner.status = SessionStatus::Ready;
            inner.project_path = None;
        }
        assert!(manager.with_inactive_project(&other, publish).is_err());
        // A removed source alias cannot turn an active install into an
        // apparently unrelated path while its processes are still alive.
        manager.lock().project_path = Some(alias.to_string_lossy().into_owned());
        std::fs::remove_file(&alias).unwrap();
        published.set(false);
        assert!(manager.with_inactive_project(&installed, publish).is_err());
        assert!(!published.get());
        {
            let mut inner = manager.lock();
            inner.status = SessionStatus::Idle;
            inner.registry_cleanup_unconfirmed = false;
        }
        manager
            .with_inactive_project(&installed, || {
                assert!(
                    manager.inner.try_lock().is_err(),
                    "publish must hold the session lock"
                );
                Ok(())
            })
            .unwrap();
    }

    #[test]
    fn bundle_publication_refuses_an_error_session_that_still_owns_a_child() {
        let app = tauri::test::mock_app().handle().clone();
        crate::events::events_builder().mount_events(&app);
        let manager = SessionManager::default();
        let dir = tempfile::tempdir().unwrap();
        {
            let mut inner = manager.lock();
            inner.project_path = Some(dir.path().to_string_lossy().into_owned());
            inner.status = SessionStatus::Error;
            inner.child = Some(supervised_sleep(dir.path(), 30));
            inner.scsynth = Some(ScsynthProcess::new(
                inner.generation,
                supervised_sleep(dir.path(), 31),
                0,
            ));
        }
        let published = std::cell::Cell::new(false);
        let result = manager.with_inactive_project(dir.path(), || {
            published.set(true);
            Ok(())
        });
        manager.stop(&app).unwrap();
        assert!(result.is_err());
        assert!(!published.get());
    }

    #[test]
    fn reinstalling_a_live_bundle_keeps_its_installed_bytes_until_stop() {
        use crate::project::bundle::{install_bundle, install_bundle_for_session, pack_project_at};

        let app = tauri::test::mock_app().handle().clone();
        crate::events::events_builder().mount_events(&app);
        let manager = SessionManager::default();
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("source");
        std::fs::create_dir(&source).unwrap();
        let manifest = manifest_with("live-fixture", "");
        std::fs::write(
            source.join("manifest.json"),
            serde_json::to_vec(&manifest).unwrap(),
        )
        .unwrap();
        std::fs::write(source.join("s.js"), "// installed performance A").unwrap();
        std::fs::write(source.join("package.json"), r#"{"dependencies":{}}"#).unwrap();
        let archive = dir.path().join("current.pnds");
        pack_project_at(&source, Some(&archive), false, env!("CARGO_PKG_VERSION")).unwrap();
        let bundles = dir.path().join("bundles");
        let installed = install_bundle(&bundles, &archive).unwrap();

        std::fs::write(source.join("s.js"), "// replacement performance B").unwrap();
        pack_project_at(&source, Some(&archive), true, env!("CARGO_PKG_VERSION")).unwrap();
        let creation = crate::commands::creation::CreationState::default();
        for status in [
            SessionStatus::Starting,
            SessionStatus::Ready,
            SessionStatus::Stopping,
        ] {
            {
                let mut inner = manager.lock();
                inner.status = status;
                inner.project_path = Some(installed.to_string_lossy().into_owned());
            }
            let result = install_bundle_for_session(&bundles, &archive, &manager, None, None);
            assert!(
                result.is_err(),
                "live install must be protected in {status}"
            );
            assert!(crate::project::bundle::reclaim_bundle_dir_for_session(
                &bundles, &installed, &manager, &creation,
            )
            .is_err());
            assert_eq!(
                std::fs::read_to_string(installed.join("s.js")).unwrap(),
                "// installed performance A"
            );
        }

        // Opening a different installed slot does not interrupt the live tree.
        let other_archive = dir.path().join("other.pnds");
        let mut other_manifest = manifest.clone();
        other_manifest.version = "2.0.0".into();
        std::fs::write(
            source.join("manifest.json"),
            serde_json::to_vec(&other_manifest).unwrap(),
        )
        .unwrap();
        pack_project_at(
            &source,
            Some(&other_archive),
            false,
            env!("CARGO_PKG_VERSION"),
        )
        .unwrap();
        let other =
            install_bundle_for_session(&bundles, &other_archive, &manager, None, None).unwrap();
        assert_ne!(other, installed);
        assert_eq!(
            std::fs::read_to_string(installed.join("s.js")).unwrap(),
            "// installed performance A"
        );

        manager.stop(&app).unwrap();
        assert_eq!(
            install_bundle_for_session(&bundles, &archive, &manager, None, None).unwrap(),
            installed
        );
        assert_eq!(
            std::fs::read_to_string(installed.join("s.js")).unwrap(),
            "// replacement performance B"
        );
    }

    /// §12: an error-state session has NO lingering children — the failed
    /// generation was torn down before the error snapshot. Retry starts
    /// from a clean slate.
    #[test]
    fn teardown_clears_children_for_retry() {
        let manager = SessionManager::default();
        let dir = tempfile::tempdir().unwrap();

        let pid = {
            let mut inner = manager.lock();
            let child = supervised_sleep(dir.path(), 30);
            let pid = child.id();
            inner.child = Some(child);
            inner.status = SessionStatus::Error;
            pid
        };

        // Simulate the supervisor's failure path: teardown, then the
        // error snapshot.
        let inner = std::sync::Arc::clone(&manager.inner);
        SessionManager::teardown_children_generation(&inner, 0, false);

        let snapshot = manager.snapshot();
        assert_eq!(snapshot.status, SessionStatus::Error);
        assert!(!manager.has_active_session());
        let alive = Command::new("/bin/kill")
            .args(["-0", &pid.to_string()])
            .status()
            .map(|s| s.success())
            .unwrap_or(false);
        assert!(!alive, "teardown must kill the lingering node");
    }

    /// §12: every asynchronous failure (health timeout, health `error`,
    /// master-stage failure, early Node/scsynth exit) funnels through
    /// `fail_generation`. Its contract: children are gone and the handles
    /// are cleared BEFORE the `error` snapshot becomes observable.
    #[test]
    fn fail_generation_cleans_up_before_publishing_error() {
        let app = tauri::test::mock_app().handle().clone();
        // tauri-specta emits resolve their registry entry at call time;
        // mount the real event set on the mock app.
        crate::events::events_builder().mount_events(&app);
        let manager = SessionManager::default();
        let dir = tempfile::tempdir().unwrap();

        let node = supervised_sleep(dir.path(), 30);
        let scsynth = supervised_sleep(dir.path(), 30);
        let (node_pid, sc_pid) = (node.id(), scsynth.id());
        let generation = {
            let mut inner = manager.lock();
            inner.generation += 1;
            inner.child = Some(node);
            inner.scsynth = Some(ScsynthProcess::new(inner.generation, scsynth, 0));
            inner.status = SessionStatus::Starting;
            inner.startup_stage = 3;
            inner.generation
        };

        let inner = std::sync::Arc::clone(&manager.inner);
        SessionManager::fail_generation(
            &app,
            &inner,
            generation,
            "Timed out waiting for the project to report ready (30s).".to_string(),
        );

        let snapshot = manager.snapshot();
        assert_eq!(snapshot.status, SessionStatus::Error);
        assert_eq!(
            snapshot.error.as_deref(),
            Some("Timed out waiting for the project to report ready (30s).")
        );
        assert_eq!(snapshot.startup_stage, 0);
        assert!(!manager.has_active_session());
        {
            let guard = manager.lock();
            assert!(guard.scsynth.is_none(), "scsynth handle must be cleared");
            assert!(
                guard.scsynth_port().is_none(),
                "scsynth port must be cleared"
            );
        }
        for pid in [node_pid, sc_pid] {
            let alive = Command::new("/bin/kill")
                .args(["-0", &pid.to_string()])
                .status()
                .map(|s| s.success())
                .unwrap_or(false);
            assert!(!alive, "pid {pid} must be gone before the error snapshot");
        }
    }

    /// #23 / §8 step 10 regression: `ready` must be claimed only AFTER the
    /// master stage is confirmed. The closure observes the session state at
    /// exactly the point production performs the OSC handshake — with the
    /// pre-fix ordering (status flipped on health ready) it would observe
    /// "ready" while the audio chain is not yet built.
    #[test]
    fn ready_is_claimed_only_after_the_master_stage_confirms() {
        let app = tauri::test::mock_app().handle().clone();
        // tauri-specta emits resolve their registry entry at call time;
        // mount the real event set on the mock app.
        crate::events::events_builder().mount_events(&app);
        let manager = SessionManager::default();
        let generation = {
            let mut inner = manager.lock();
            inner.generation += 1;
            inner.status = SessionStatus::Starting;
            inner.startup_stage = 3;
            inner.scsynth = Some(ScsynthProcess::exited_fixture(
                inner.generation,
                57110,
                false,
            ));
            inner.channel_plan = Some(crate::project::audio::channel_plan(2, 2));
            inner.generation
        };

        let inner = std::sync::Arc::clone(&manager.inner);
        let observed = std::sync::Mutex::new(SessionStatus::Idle);
        let reached_ready =
            SessionManager::complete_startup(&app, &inner, generation, |_port, _plan, gain| {
                assert_eq!(gain, 1.0, "the stereo master starts at unity gain");
                *observed.lock().unwrap() = manager.lock().status;
                Ok(())
            });

        assert!(reached_ready);
        assert_eq!(
            *observed.lock().unwrap(),
            SessionStatus::Starting,
            "the session must still be `starting` while the master stage is being confirmed"
        );
        let guard = manager.lock();
        assert_eq!(guard.status, SessionStatus::Ready);
        assert_eq!(guard.startup_stage, 4);
        assert!(guard.scsynth.as_ref().unwrap().master_ready);
    }

    /// §8: a master-stage failure fails the whole generation — from
    /// `starting`, never leaving a phantom ready state behind.
    #[test]
    fn master_stage_failure_fails_the_generation_instead_of_ready() {
        let app = tauri::test::mock_app().handle().clone();
        // tauri-specta emits resolve their registry entry at call time;
        // mount the real event set on the mock app.
        crate::events::events_builder().mount_events(&app);
        let manager = SessionManager::default();
        let generation = {
            let mut inner = manager.lock();
            inner.generation += 1;
            inner.status = SessionStatus::Starting;
            inner.startup_stage = 3;
            inner.scsynth = Some(ScsynthProcess::exited_fixture(
                inner.generation,
                57110,
                false,
            ));
            inner.channel_plan = Some(crate::project::audio::channel_plan(2, 2));
            inner.generation
        };

        let inner = std::sync::Arc::clone(&manager.inner);
        let reached_ready =
            SessionManager::complete_startup(&app, &inner, generation, |_port, _plan, _gain| {
                Err("synthdef load timed out".to_string())
            });

        assert!(!reached_ready);
        let snapshot = manager.snapshot();
        assert_eq!(snapshot.status, SessionStatus::Error);
        assert_eq!(
            snapshot.error.as_deref(),
            Some("Audio master stage failed: synthdef load timed out")
        );
        assert_eq!(snapshot.startup_stage, 0);
        assert!(manager.lock().scsynth.is_none());
    }

    /// None mode has no App-side master stage (§9): health ready is the
    /// final condition, and the session must never claim master readiness.
    #[test]
    fn none_mode_ready_needs_no_master_stage() {
        let app = tauri::test::mock_app().handle().clone();
        // tauri-specta emits resolve their registry entry at call time;
        // mount the real event set on the mock app.
        crate::events::events_builder().mount_events(&app);
        let manager = SessionManager::default();
        let generation = {
            let mut inner = manager.lock();
            inner.generation += 1;
            inner.status = SessionStatus::Starting;
            inner.startup_stage = 3;
            inner.generation
        };

        let inner = std::sync::Arc::clone(&manager.inner);
        let reached_ready =
            SessionManager::complete_startup(&app, &inner, generation, |_port, _plan, _gain| {
                panic!("none mode must not touch scsynth")
            });

        assert!(reached_ready);
        let snapshot = manager.snapshot();
        assert_eq!(snapshot.status, SessionStatus::Ready);
        assert_eq!(snapshot.startup_stage, 4);
        assert!(manager.lock().scsynth.is_none());
    }

    /// §12: a dying old generation must never overwrite the retry that
    /// replaced it — the late failure is dropped, not published.
    #[test]
    fn stale_generation_failure_does_not_touch_the_new_session() {
        let app = tauri::test::mock_app().handle().clone();
        // tauri-specta emits resolve their registry entry at call time;
        // mount the real event set on the mock app.
        crate::events::events_builder().mount_events(&app);
        let manager = SessionManager::default();

        let stale_generation = {
            let mut inner = manager.lock();
            inner.generation = 7;
            inner.generation
        };
        // A Retry bumped the generation; the new session is already starting.
        {
            let mut inner = manager.lock();
            inner.generation = 8;
            inner.status = SessionStatus::Starting;
            inner.startup_stage = 2;
        }

        let inner = std::sync::Arc::clone(&manager.inner);
        SessionManager::fail_generation(
            &app,
            &inner,
            stale_generation,
            "stale supervisor error".to_string(),
        );

        let snapshot = manager.snapshot();
        assert_eq!(snapshot.status, SessionStatus::Starting);
        assert_eq!(snapshot.error, None);
        assert_eq!(snapshot.startup_stage, 2);
    }

    /// A mock app with the real event set mounted plus a typed
    /// `SessionSnapshotEvent` recorder. Tauri's Rust listeners live in the
    /// app manager — runtime-agnostic — and are invoked synchronously
    /// during emit, so a committed transition's snapshot is already in the
    /// vec by the time the call returns.
    pub(super) fn app_with_snapshot_recorder() -> (
        tauri::AppHandle<tauri::test::MockRuntime>,
        Arc<Mutex<Vec<SessionSnapshot>>>,
    ) {
        let app = tauri::test::mock_app().handle().clone();
        // tauri-specta emits resolve their registry entry at call time;
        // mount the real event set on the mock app.
        crate::events::events_builder().mount_events(&app);
        let received: Arc<Mutex<Vec<SessionSnapshot>>> = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::clone(&received);
        crate::events::SessionSnapshotEvent::listen_any(&app, move |event| {
            sink.lock().unwrap().push(event.payload.snapshot);
        });
        (app, received)
    }

    #[test]
    fn qr_uses_applied_ports_preserves_projection_gate_and_invalidates_on_entry_failure() {
        let (app, received) = app_with_snapshot_recorder();
        let manager = SessionManager::default();
        {
            let mut inner = manager.lock();
            inner.status = SessionStatus::Ready;
            inner.generation = 7;
            inner.host_address = Some("stage.local".into());
            inner.applied_score_ports = Some([7123, 7124]);
            inner.projection_started = false;
        }
        let request = manager.toggle_performer_qr(&app).unwrap().unwrap();
        assert_eq!(request.url, "http://stage.local:7123/");
        assert!(received
            .lock()
            .unwrap()
            .last()
            .unwrap()
            .performer_qr
            .is_some());
        manager
            .finish_performer_qr(&app, &request, Ok("image".into()))
            .unwrap();
        assert!(!manager.snapshot().projection_started);
        assert!(manager.snapshot().performer_qr.is_some());
        {
            let mut inner = manager.lock();
            inner.https_entry.status = HttpsEntryStatus::Error;
        }
        manager.emit(&app);
        assert!(manager.snapshot().performer_qr.is_none());
        manager.lock().https_entry.status = HttpsEntryStatus::Off;
        manager.emit(&app);
        assert!(manager.snapshot().performer_qr.is_none());
        manager
            .finish_performer_qr(&app, &request, Ok("late image".into()))
            .unwrap();
        assert!(manager.snapshot().performer_qr.is_none());
    }

    /// The production lattice: every legal move commits — the status lands,
    /// the mutation ran, and an opening move installed the new generation
    /// it acted on. `true` = the move opens the next generation (start,
    /// stop); `false` = a steady move under the current one.
    #[test]
    fn transition_commits_every_legal_production_move() {
        let (app, _received) = app_with_snapshot_recorder();
        let cases: &[(SessionStatus, SessionStatus, bool)] = &[
            // start's reset path: any status → Starting on a new generation.
            (SessionStatus::Idle, SessionStatus::Starting, true),
            (SessionStatus::Starting, SessionStatus::Starting, true),
            (SessionStatus::Ready, SessionStatus::Starting, true),
            (SessionStatus::Error, SessionStatus::Starting, true),
            (SessionStatus::Stopping, SessionStatus::Starting, true),
            // complete_startup.
            (SessionStatus::Starting, SessionStatus::Ready, false),
            // fail_generation from startup and from the running watchdog.
            (SessionStatus::Starting, SessionStatus::Error, false),
            (SessionStatus::Ready, SessionStatus::Error, false),
            // stop's opening with children held.
            (SessionStatus::Idle, SessionStatus::Stopping, true),
            (SessionStatus::Starting, SessionStatus::Stopping, true),
            (SessionStatus::Ready, SessionStatus::Stopping, true),
            (SessionStatus::Error, SessionStatus::Stopping, true),
            // stop's opening without children (idempotent stop).
            (SessionStatus::Idle, SessionStatus::Idle, true),
            (SessionStatus::Error, SessionStatus::Idle, true),
            // stop's teardown completion, and a second stop racing it.
            (SessionStatus::Stopping, SessionStatus::Idle, false),
            (SessionStatus::Stopping, SessionStatus::Idle, true),
        ];
        for &(from, to, opens_generation) in cases {
            let manager = SessionManager::default();
            let generation = {
                let mut inner = manager.lock();
                inner.status = from;
                inner.generation + u64::from(opens_generation)
            };
            let committed =
                SessionManager::transition(&app, &manager.inner, generation, to, |inner| {
                    inner.output_tail.push_back("mutated".to_string())
                });
            assert!(committed, "{from} → {to} is a legal production move");
            let guard = manager.lock();
            assert_eq!(guard.status, to, "{from} → {to}");
            assert_eq!(guard.generation, generation, "{from} → {to}");
            assert_eq!(
                guard.output_tail.back().map(String::as_str),
                Some("mutated"),
                "{from} → {to}: the mutation must run"
            );
        }
    }

    /// Everything off the lattice is rejected and logged: no status write,
    /// no mutation, no publication. The last two cases pin the generation
    /// discipline — readiness is claimed under the CURRENT generation, and
    /// a Retry MUST open a new one (Ready → Starting same generation is the
    /// stale-supervisor shape).
    #[test]
    fn transition_rejects_illegal_moves_and_touches_nothing() {
        let (app, received) = app_with_snapshot_recorder();
        // (from, to, generation offset from the current one)
        let cases: &[(SessionStatus, SessionStatus, u64)] = &[
            (SessionStatus::Idle, SessionStatus::Ready, 0),
            (SessionStatus::Idle, SessionStatus::Error, 0),
            (SessionStatus::Error, SessionStatus::Ready, 0),
            (SessionStatus::Error, SessionStatus::Error, 0),
            (SessionStatus::Stopping, SessionStatus::Error, 0),
            (SessionStatus::Stopping, SessionStatus::Ready, 0),
            (SessionStatus::Ready, SessionStatus::Ready, 0),
            (SessionStatus::Ready, SessionStatus::Idle, 0),
            // A Retry that did not open a new generation.
            (SessionStatus::Ready, SessionStatus::Starting, 0),
            // A steady move claiming the NEXT generation.
            (SessionStatus::Starting, SessionStatus::Ready, 1),
        ];
        for &(from, to, offset) in cases {
            let manager = SessionManager::default();
            {
                let mut inner = manager.lock();
                inner.status = from;
            }
            let generation = manager.lock().generation + offset;
            let committed =
                SessionManager::transition(&app, &manager.inner, generation, to, |inner| {
                    inner.output_tail.push_back("must not run".to_string())
                });
            assert!(
                !committed,
                "{from} → {to} (generation +{offset}) must be rejected"
            );
            let guard = manager.lock();
            assert_eq!(
                guard.status, from,
                "{from} → {to}: the state must be untouched"
            );
            assert!(
                guard.output_tail.is_empty(),
                "{from} → {to}: the mutation must not run"
            );
        }
        assert!(
            received.lock().unwrap().is_empty(),
            "a rejected transition must not publish"
        );
    }

    /// A stale generation is the expected life of superseded supervisor
    /// threads: the move is a no-op — no status change, no mutation, no
    /// publication — whatever the target.
    #[test]
    fn transition_with_a_stale_generation_is_a_noop() {
        let (app, received) = app_with_snapshot_recorder();
        let manager = SessionManager::default();
        {
            let mut inner = manager.lock();
            inner.generation = 8;
            inner.status = SessionStatus::Starting;
        }
        // One behind: the supervisor's captured generation.
        assert!(!SessionManager::transition(
            &app,
            &manager.inner,
            7,
            SessionStatus::Ready,
            |inner| inner.startup_stage = 4,
        ));
        // Skipping ahead is just as stale: generations only advance by one.
        assert!(!SessionManager::transition(
            &app,
            &manager.inner,
            10,
            SessionStatus::Starting,
            |_| {},
        ));
        let guard = manager.lock();
        assert_eq!(guard.status, SessionStatus::Starting);
        assert_eq!(guard.generation, 8);
        assert_eq!(guard.startup_stage, 0);
        drop(guard);
        assert!(
            received.lock().unwrap().is_empty(),
            "a stale transition must not publish"
        );
    }

    /// A committed transition publishes exactly one snapshot, through the
    /// same funnel as every other publication, carrying the new status and
    /// the mutation's fields.
    #[test]
    fn committed_transition_publishes_exactly_one_snapshot() {
        let (app, received) = app_with_snapshot_recorder();
        let manager = SessionManager::default();
        {
            let mut inner = manager.lock();
            inner.generation = 3;
            inner.status = SessionStatus::Starting;
        }
        assert!(SessionManager::transition(
            &app,
            &manager.inner,
            3,
            SessionStatus::Ready,
            |inner| inner.startup_stage = 4,
        ));
        let events = received.lock().unwrap();
        assert_eq!(events.len(), 1, "one committed transition, one snapshot");
        assert_eq!(events[0].status, SessionStatus::Ready);
        assert_eq!(events[0].startup_stage, 4);
    }

    /// §12: `start` opens a new generation before it does any work — the
    /// previous run's error/health/output tail never bleeds into the retry,
    /// and the very first snapshot the UI sees is `starting` at stage 1.
    #[test]
    fn start_failure_opens_a_clean_generation_then_reports_the_new_error() {
        let app = tauri::test::mock_app().handle().clone();
        // tauri-specta emits resolve their registry entry at call time;
        // mount the real event set on the mock app.
        crate::events::events_builder().mount_events(&app);
        let manager = SessionManager::default();
        let dir = tempfile::tempdir().unwrap();

        {
            let mut inner = manager.lock();
            inner.status = SessionStatus::Error;
            inner.error = Some("Port 6868 is already in use".to_string());
            inner.health = Some(HealthPayload {
                status: "error".to_string(),
                project_id: None,
                audio_mode: None,
                audio: None,
                score_server: None,
            });
            inner
                .output_tail
                .push_back("stale line from the failed run".into());
        }
        let before = manager.lock().generation;

        // Missing project directory: fails inside start_generation, i.e.
        // after the `starting` snapshot was already published.
        let err = manager
            .start(
                app,
                dir.path().to_path_buf(),
                StartRequest::new(
                    dir.path().join("missing").to_string_lossy().to_string(),
                    crate::types::AudioMode::None,
                    "192.168.1.10".to_string(),
                    None,
                ),
            )
            .unwrap_err();

        assert!(
            manager.lock().generation > before,
            "generation must advance"
        );
        let snapshot = manager.snapshot();
        assert_eq!(snapshot.status, SessionStatus::Error);
        assert_eq!(snapshot.error.as_deref(), Some(err.as_str()));
        assert_ne!(
            snapshot.error.as_deref(),
            Some("Port 6868 is already in use"),
            "the retry must surface its own error, not the previous one"
        );
        assert!(snapshot.health.is_none(), "stale health must be cleared");
        assert!(
            snapshot.output_tail.is_empty(),
            "stale output must be cleared"
        );
        assert!(!manager.has_active_session());
    }

    /// Opens a fixture session log in `dir` and returns it with its file
    /// path (the fresh tempdir holds exactly one log file).
    fn open_session_log(dir: &Path) -> (crate::project::logs::SessionLogger, PathBuf) {
        let logger = crate::project::logs::SessionLogger::open(
            dir,
            crate::project::logs::SessionLogParams {
                project_id: "fixture",
                project_name: "fixture",
                project_path: "/p",
                audio_mode: "internal",
                lan_ip: "192.168.1.10",
                osc_target: "none",
                output_device: "fixture",
            },
        )
        .unwrap();
        let log_path = std::fs::read_dir(dir.join("session-logs"))
            .unwrap()
            .next()
            .unwrap()
            .unwrap()
            .path();
        (logger, log_path)
    }

    /// Issue #92: the transparent scsynth auto-retry leaves its audit trail
    /// in the per-session log — the crash-rate record the future scsynth
    /// binary upgrade decision will be judged from.
    #[test]
    fn transient_retry_is_written_to_the_session_log() {
        use std::os::unix::process::ExitStatusExt;
        use std::process::ExitStatus;

        let manager = SessionManager::default();
        let dir = tempfile::tempdir().unwrap();
        let (logger, log_path) = open_session_log(dir.path());
        {
            let mut inner = manager.lock();
            inner.logger = Some(logger);
            inner.logger_generation = Some(7);
        }
        let failure = crate::project::audio::BootFailure {
            message: "Audio engine exited during startup (signal: 5 (SIGTRAP)). See output below."
                .to_string(),
            exit: Some(ExitStatus::from_raw(5)),
            output_lines: 0,
            output_tail: Vec::new(),
        };

        let inner = std::sync::Arc::clone(&manager.inner);
        SessionManager::log_transient_retry(&inner, 6, &failure);
        SessionManager::log_transient_retry(&inner, 7, &failure);

        manager.lock().logger.as_mut().unwrap().close();
        let content = std::fs::read_to_string(&log_path).unwrap();
        assert!(
            content.contains(
                "scsynth transient startup crash (signal 5, 0 output lines); auto-retrying"
            ),
            "session log must record the retry: {content}"
        );
        assert_eq!(
            content.matches("scsynth transient startup crash").count(),
            1
        );
    }

    /// Issue #92 (2026-08-30 revision): the FINAL boot failure leaves its
    /// shape and the dead child's last words in the session log — the
    /// record whose absence let the zero-output premise go unchallenged
    /// through the first field diagnosis.
    #[test]
    fn final_boot_failure_is_logged_with_the_dead_childs_last_words() {
        use std::os::unix::process::ExitStatusExt;
        use std::process::ExitStatus;

        let manager = SessionManager::default();
        let dir = tempfile::tempdir().unwrap();
        let (logger, log_path) = open_session_log(dir.path());
        {
            let mut inner = manager.lock();
            inner.logger = Some(logger);
            inner.logger_generation = Some(7);
        }
        let failure = crate::project::audio::BootFailure {
            message: "Audio engine exited during startup (signal: 6 (SIGABRT)). See output below."
                .to_string(),
            exit: Some(ExitStatus::from_raw(6)),
            output_lines: 24,
            output_tail: vec![
                "Number of Devices: 12".to_string(),
                "objc[94757]: bad weak table".to_string(),
            ],
        };

        let inner = std::sync::Arc::clone(&manager.inner);
        SessionManager::log_boot_failure(&inner, 7, &failure);

        manager.lock().logger.as_mut().unwrap().close();
        let content = std::fs::read_to_string(&log_path).unwrap();
        assert!(
            content.contains("scsynth boot failed (signal 6, 24 output lines)"),
            "log: {content}"
        );
        assert!(
            content.contains("  | objc[94757]: bad weak table"),
            "the dead child's last words must land: {content}"
        );
    }

    /// Issue #93: node/scsynth stdout/stderr lands line by line in the
    /// session log with a source prefix — and a superseded generation's
    /// lines land in neither the log nor the in-memory tail.
    #[test]
    fn child_output_lands_in_the_session_log_with_source_prefix() {
        let manager = SessionManager::default();
        let dir = tempfile::tempdir().unwrap();
        let (logger, log_path) = open_session_log(dir.path());
        {
            let mut inner = manager.lock();
            inner.generation = 7;
            inner.logger = Some(logger);
            inner.logger_generation = Some(7);
        }

        let mut child = Command::new("/bin/sh")
            .arg("-c")
            .arg("echo one; echo two")
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let reader = manager.spawn_output_reader(child.stdout.take().unwrap(), "node", 7);
        let mut stale = Command::new("/bin/sh")
            .arg("-c")
            .arg("echo stale-line")
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let stale_reader = manager.spawn_output_reader(stale.stdout.take().unwrap(), "scsynth", 6);
        reader.join().unwrap();
        stale_reader.join().unwrap();
        let _ = child.wait();
        let _ = stale.wait();

        // write_line flushes per line (issue #93), so the log is readable
        // live — no close needed for the assertions.
        let content = std::fs::read_to_string(&log_path).unwrap();
        assert!(content.contains("[node] one"), "log: {content}");
        assert!(content.contains("[node] two"), "log: {content}");
        assert!(!content.contains("stale-line"), "log: {content}");
        let tail = manager.snapshot().output_tail;
        assert!(tail.iter().any(|l| l == "[node] one"));
        assert!(
            !tail.iter().any(|l| l == "stale-line"),
            "a stale generation must not pollute the tail: {tail:?}"
        );
    }

    /// Issue #93: teardown keeps the session log open until both children
    /// are stopped — the dying session's final output lines (the shutdown
    /// diagnostics this persistence exists for) land BETWEEN the teardown
    /// markers even though the generation was already bumped, the tail
    /// never sees them, and teardown closes and clears the log at the end.
    #[test]
    fn teardown_closes_the_session_log_after_the_childrens_final_output() {
        let manager = SessionManager::default();
        let dir = tempfile::tempdir().unwrap();
        let (logger, log_path) = open_session_log(dir.path());
        {
            // Production order: the log exists before the children spawn.
            // stop() has already bumped the generation (3 → 4) at this point.
            let mut inner = manager.lock();
            inner.generation = 4;
            inner.logger = Some(logger);
            inner.logger_generation = Some(3);
        }
        // Graceful-shutdown fixture: registers its TERM trap, reports
        // ready, and only then keeps running — so the teardown SIGTERM
        // always arrives at an armed, listening process (exactly like the
        // real score server; a bare `echo` would race the signal and lose).
        let mut child = {
            let registry = ChildRegistry::new(dir.path().to_path_buf());
            let mut cmd = Command::new("/bin/sh");
            cmd.arg("-c")
                .arg(
                    "trap 'echo shutting-down; exit 0' TERM; echo ready; \
                 while :; do sleep 0.1; done",
                )
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            SupervisedChild::spawn(&registry, "graceful-shutdown-fixture", &mut cmd).unwrap()
        };
        let reader = manager.spawn_output_reader(child.child().stdout.take().unwrap(), "node", 3);
        {
            let mut inner = manager.lock();
            inner.status = SessionStatus::Stopping;
            inner.child = Some(child);
        }
        // The fixture's ready line is already persisted output (write_line
        // flushes per line) — seeing it proves the trap is armed before the
        // teardown starts signaling.
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let content = std::fs::read_to_string(&log_path).unwrap_or_default();
            if content.contains("[node] ready") {
                break;
            }
            assert!(
                Instant::now() < deadline,
                "graceful-shutdown fixture never became ready: {content}"
            );
            std::thread::sleep(Duration::from_millis(20));
        }

        let inner = std::sync::Arc::clone(&manager.inner);
        SessionManager::teardown_children_generation(&inner, 4, true);
        reader.join().unwrap();

        {
            let guard = manager.lock();
            assert!(
                guard.logger.is_none(),
                "teardown must close and clear the log"
            );
            assert_eq!(guard.logger_generation, None);
        }
        assert!(
            manager.snapshot().output_tail.is_empty(),
            "teardown-window lines must not enter the tail"
        );
        let content = std::fs::read_to_string(&log_path).unwrap();
        let position = |needle: &str| {
            content
                .find(needle)
                .unwrap_or_else(|| panic!("session log must contain {needle:?}: {content}"))
        };
        let ending = position("Session ending — stopping processes");
        let output = position("[node] shutting-down");
        let stopped = position("Score server stopped");
        let all = position("All processes stopped");
        let end = position("[session end]");
        assert!(ending < output, "log: {content}");
        assert!(output < stopped, "log: {content}");
        assert!(all < end, "log: {content}");
        assert!(stopped < all, "log: {content}");
    }

    /// Issue #93: teardown's session-log writes are gated on the log's own
    /// generation — a start() interleaving during the kill windows installs
    /// the next session's log, and the dying generation's teardown must
    /// never write into (or later close) that newer log.
    #[test]
    fn session_log_writes_are_gated_on_the_log_generation() {
        let manager = SessionManager::default();
        let dir = tempfile::tempdir().unwrap();
        let (logger, log_path) = open_session_log(dir.path());
        {
            let mut inner = manager.lock();
            inner.logger = Some(logger);
            inner.logger_generation = Some(9); // a newer session's log
        }

        let inner = std::sync::Arc::clone(&manager.inner);
        SessionManager::write_session_log_line(&inner, Some(3), "stale teardown line");
        assert!(
            manager.lock().logger.is_some(),
            "the newer session's log must stay untouched and open"
        );
        let content = std::fs::read_to_string(&log_path).unwrap();
        assert!(
            !content.contains("stale teardown line"),
            "a stale generation must not write into a newer log: {content}"
        );

        SessionManager::write_session_log_line(&inner, Some(9), "current line");
        let content = std::fs::read_to_string(&log_path).unwrap();
        assert!(
            content.contains("current line"),
            "the owning generation still writes: {content}"
        );
    }

    #[test]
    fn supervisor_times_out_even_when_health_keeps_reporting_starting() {
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

        let app = tauri::test::mock_app().handle().clone();
        crate::events::events_builder().mount_events(&app);
        let manager = SessionManager::default();
        let dir = tempfile::tempdir().unwrap();
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        listener.set_nonblocking(true).unwrap();
        let port = listener.local_addr().unwrap().port();
        let finished = Arc::new(AtomicBool::new(false));
        let requests = Arc::new(AtomicUsize::new(0));
        let server = {
            let finished = Arc::clone(&finished);
            let requests = Arc::clone(&requests);
            std::thread::spawn(move || {
                while !finished.load(Ordering::Acquire) {
                    if let Ok((mut stream, _)) = listener.accept() {
                        stream
                            .set_read_timeout(Some(Duration::from_secs(1)))
                            .unwrap();
                        let mut request = [0; 512];
                        let _ = std::io::Read::read(&mut stream, &mut request);
                        let body = r#"{"status":"starting","projectId":"fixture"}"#;
                        let response = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}",
                            body.len()
                        );
                        std::io::Write::write_all(&mut stream, response.as_bytes()).unwrap();
                        requests.fetch_add(1, Ordering::Release);
                    } else {
                        std::thread::sleep(Duration::from_millis(10));
                    }
                }
            })
        };
        let mut manifest = manifest_with("fixture", "");
        manifest.score_server.performer_port = port;
        let (pid, generation) = {
            let mut inner = manager.lock();
            let child = supervised_sleep(dir.path(), 30);
            let pid = child.id();
            inner.child = Some(child);
            inner.generation += 1;
            inner.status = SessionStatus::Starting;
            (pid, inner.generation)
        };
        manager.spawn_supervisor(
            app.clone(),
            pid,
            manifest,
            generation,
            Duration::from_millis(50),
        );
        let deadline = Instant::now() + Duration::from_secs(2);
        while manager.snapshot().status == SessionStatus::Starting && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(10));
        }
        let snapshot = manager.snapshot();
        let active = manager.has_active_session();
        manager.stop(&app).unwrap();
        finished.store(true, Ordering::Release);
        server.join().unwrap();

        assert!(
            requests.load(Ordering::Acquire) > 0,
            "health must have replied"
        );
        assert_eq!(snapshot.status, SessionStatus::Error);
        assert!(snapshot.error.unwrap().contains("Timed out waiting"));
        assert!(!active, "timeout must clean up before publishing error");
    }

    #[test]
    fn running_supervisor_fails_when_only_the_audio_child_exits() {
        let app = tauri::test::mock_app().handle().clone();
        crate::events::events_builder().mount_events(&app);
        let manager = SessionManager::default();
        let dir = tempfile::tempdir().unwrap();
        let (pid, generation) = {
            let mut inner = manager.lock();
            let node = supervised_sleep(dir.path(), 30);
            let pid = node.id();
            inner.child = Some(node);
            inner.generation += 1;
            inner.scsynth = Some(ScsynthProcess::new(
                inner.generation,
                supervised_sleep(dir.path(), 0),
                0,
            ));
            inner.status = SessionStatus::Ready;
            (pid, inner.generation)
        };
        let watcher = {
            let inner = Arc::clone(&manager.inner);
            let app = app.clone();
            std::thread::spawn(move || {
                SessionManager::watch_running(&app, &inner, pid, generation);
            })
        };
        let deadline = Instant::now() + Duration::from_secs(2);
        while manager.snapshot().status == SessionStatus::Ready && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(10));
        }
        let snapshot = manager.snapshot();
        let active = manager.has_active_session();
        manager.stop(&app).unwrap();
        watcher.join().unwrap();

        assert_eq!(snapshot.status, SessionStatus::Error);
        assert!(snapshot.error.unwrap().contains("Audio server exited"));
        assert!(!active, "audio failure must tear down the live Node child");
        assert!(manager.active_child_pids().is_empty());
    }

    /// Integration: the REAL supervisor thread polling a live (stdlib) HTTP
    /// health server — none mode, so readiness needs no master stage. Pins
    /// the full §8 step 6 → step 10 transition including the ready snapshot
    /// fields, then tears the session down through the public stop path.
    #[test]
    fn supervisor_reports_ready_for_a_healthy_none_mode_session() {
        let app = tauri::test::mock_app().handle().clone();
        // tauri-specta emits resolve their registry entry at call time;
        // mount the real event set on the mock app.
        crate::events::events_builder().mount_events(&app);
        let manager = SessionManager::default();
        let dir = tempfile::tempdir().unwrap();

        // Minimal /__pnds/health responder (§5: readiness is the payload
        // field, not HTTP 200 — no status-line tricks needed).
        let port = {
            let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
            let port = listener.local_addr().unwrap().port();
            std::thread::spawn(move || {
                let body =
                    r#"{"status":"ready","projectId":"fixture","audio":{"status":"disabled"}}"#;
                let response = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}",
                    body.len()
                );
                for conn in listener.incoming() {
                    let Ok(mut stream) = conn else { break };
                    let mut buf = [0u8; 512];
                    let _ = std::io::Read::read(&mut stream, &mut buf);
                    let _ = std::io::Write::write_all(&mut stream, response.as_bytes());
                }
            });
            port
        };

        let manifest: Manifest = serde_json::from_str(&format!(
            r#"{{
                "schemaVersion": 1,
                "id": "fixture",
                "name": "fixture",
                "version": "0.0.0",
                "scoreServer": {{
                    "entry": "fixture.js",
                    "workingDirectory": ".",
                    "performerPort": {port},
                    "monitorPort": {port}
                }},
                "audio": {{"defaultMode": "none", "supportedModes": ["none"]}}
            }}"#
        ))
        .unwrap();

        let (pid, generation) = {
            let mut inner = manager.lock();
            let child = supervised_sleep(dir.path(), 30);
            let pid = child.id();
            inner.generation += 1;
            inner.status = SessionStatus::Starting;
            inner.startup_stage = 3;
            inner.child = Some(child);
            (pid, inner.generation)
        };

        manager.spawn_supervisor(app.clone(), pid, manifest, generation, HEALTH_TIMEOUT);

        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            let status = manager.lock().status;
            if status == SessionStatus::Ready {
                break;
            }
            assert!(
                Instant::now() < deadline,
                "supervisor never reached ready (status: {status})"
            );
            std::thread::sleep(Duration::from_millis(100));
        }
        {
            let guard = manager.lock();
            assert_eq!(guard.startup_stage, 4);
            assert!(guard.scsynth.is_none(), "none mode has no master stage");
        }
        let snapshot = manager.snapshot();
        assert_eq!(snapshot.status, SessionStatus::Ready);
        assert_eq!(snapshot.startup_stage, 4);
        assert_eq!(
            snapshot.health.as_ref().map(|h| h.status.as_str()),
            Some("ready")
        );

        manager.stop(&app).unwrap();
        assert_eq!(manager.snapshot().status, SessionStatus::Idle);
        assert!(!manager.has_active_session());
    }

    /// Integration: health polling against a real (fixture) score server.
    /// Skipped when the embedded Node runtime has not been fetched.
    #[test]
    fn health_polling_parses_ready_payload() {
        let Ok(node) = node_binary_path() else {
            eprintln!("skipping: node sidecar not fetched");
            return;
        };
        let dir = tempfile::tempdir().unwrap();
        let port = {
            let l = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
            l.local_addr().unwrap().port()
        };
        std::fs::write(
            dir.path().join("fixture.js"),
            r#"
            const http = require('http');
            const port = Number(process.env.FIXTURE_PORT);
            http.createServer((req, res) => {
              res.setHeader('content-type', 'application/json');
              res.end(JSON.stringify({
                status: 'ready', projectId: 'fixture', audioMode: 'none',
                audio: { status: 'disabled', target: null },
                scoreServer: { performerPort: port, monitorPort: port + 1 }
              }));
            }).listen(port, '0.0.0.0');
            "#,
        )
        .unwrap();

        let mut child = Command::new(node)
            .arg(dir.path().join("fixture.js"))
            .env("FIXTURE_PORT", port.to_string())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();

        // Poll until the fixture is up (same semantics as the supervisor).
        let deadline = Instant::now() + Duration::from_secs(10);
        let health = loop {
            if let Ok(h) = fetch_health(port) {
                break h;
            }
            assert!(Instant::now() < deadline, "fixture never became ready");
            std::thread::sleep(Duration::from_millis(200));
        };
        assert_eq!(health.status, "ready");
        assert_eq!(health.audio.as_ref().unwrap().status, "disabled");

        let pid = child.id();
        assert!(children::kill_escalate(
            &mut child,
            pid,
            Duration::from_secs(2)
        ));
        assert!(child.try_wait().unwrap().is_some());
    }

    // ------------------------------------------------------------------
    // #140: the trusted-HTTPS entry
    // ------------------------------------------------------------------

    #[test]
    fn env_carries_performer_url_only_when_the_entry_is_active() {
        // The entry rides every audio mode identically (#141: the mode
        // choice never gates the entry); `None` is the bare shape.
        let mut request = StartRequest::new(
            "/p".to_string(),
            AudioMode::None,
            "192.168.1.10".to_string(),
            None,
        );
        let env = build_score_server_env(&request);
        assert!(!env.iter().any(|(k, _)| k == "PNDS_PERFORMER_URL"));

        request.performer_url = Some("https://show.example.org:8443/".to_string());
        let get = |request: &StartRequest| {
            build_score_server_env(request)
                .into_iter()
                .find(|(key, _)| key == "PNDS_PERFORMER_URL")
                .map(|(_, v)| v)
        };
        assert_eq!(
            get(&request),
            Some("https://show.example.org:8443/".to_string())
        );
        // §3: the host variables are untouched by the entry.
        assert_eq!(
            build_score_server_env(&request)
                .iter()
                .find(|(key, _)| key == "PNDS_HOST_IP")
                .map(|(_, v)| v.as_str()),
            Some("192.168.1.10")
        );

        let mut internal = StartRequest::new(
            "/p".to_string(),
            AudioMode::Internal,
            "192.168.1.10".to_string(),
            None,
        );
        internal.resolved_osc_target = Some("127.0.0.1:49328".to_string());
        internal.channel_plan = Some(crate::project::audio::channel_plan(2, 2));
        internal.performer_url = Some("https://show.example.org:8443/".to_string());
        assert_eq!(
            get(&internal),
            Some("https://show.example.org:8443/".to_string())
        );

        let mut external = StartRequest::new(
            "/p".to_string(),
            AudioMode::External,
            "192.168.1.10".to_string(),
            Some("127.0.0.1:3333".to_string()),
        );
        external.resolved_osc_target = Some("127.0.0.1:3333".to_string());
        external.performer_url = Some("https://show.example.org:8443/".to_string());
        assert_eq!(
            get(&external),
            Some("https://show.example.org:8443/".to_string())
        );
    }

    #[test]
    fn performer_entry_url_spells_the_full_root() {
        assert_eq!(
            performer_entry_url("show.example.org", 8443),
            "https://show.example.org:8443/"
        );
    }

    /// A minimal HTTPS-needing manifest with/without full-URL support.
    fn entry_manifest(declared: bool) -> Manifest {
        let declaration = if declared {
            ", \"needsHttps\": true, \"supportsPerformerUrl\": true"
        } else {
            ", \"needsHttps\": true"
        };
        serde_json::from_str(&format!(
            r#"{{ "schemaVersion": 1, "id": "my-work", "name": "X", "version": "0.1.0",
                "scoreServer": {{ "entry": "s.js", "workingDirectory": ".", "performerPort": 1, "monitorPort": 2{declaration} }},
                "audio": {{ "defaultMode": "none", "supportedModes": ["none"] }} }}"#
        ))
        .unwrap()
    }

    fn entry_prefs(
        enabled: Option<bool>,
        domain: Option<&str>,
        port: Option<u16>,
    ) -> crate::types::AppPreferences {
        crate::types::AppPreferences {
            https_enabled: enabled,
            https_domain: domain.map(str::to_string),
            https_port: port,
            ..Default::default()
        }
    }

    /// Imports real rcgen certificate material into the tempdir's
    /// protected storage through the #139 pipeline, returning the test
    /// anchors it installed (the resolution call sites trust exactly
    /// these — never the system, never Mozilla).
    pub(super) fn import_entry_material(
        dir: &Path,
        domain: &str,
    ) -> Vec<webpki::types::TrustAnchor<'static>> {
        let ca_key = rcgen::KeyPair::generate().unwrap();
        let mut ca_params = rcgen::CertificateParams::new(Vec::<String>::new()).unwrap();
        ca_params.is_ca = rcgen::IsCa::Ca(rcgen::BasicConstraints::Unconstrained);
        ca_params
            .distinguished_name
            .push(rcgen::DnType::CommonName, "PNDS Entry Test CA");
        let ca = ca_params.self_signed(&ca_key).unwrap();
        let leaf_key = rcgen::KeyPair::generate().unwrap();
        let mut leaf_params = rcgen::CertificateParams::new(vec![domain.to_string()]).unwrap();
        leaf_params
            .distinguished_name
            .push(rcgen::DnType::CommonName, domain);
        let leaf = leaf_params.signed_by(&leaf_key, &ca, &ca_key).unwrap();

        let cert_path = dir.join("fullchain.pem");
        let key_path = dir.join("privkey.pem");
        std::fs::write(&cert_path, format!("{}{}", leaf.pem(), ca.pem())).unwrap();
        std::fs::write(&key_path, leaf_key.serialize_pem()).unwrap();

        let ca_der: &'static webpki::types::CertificateDer = Box::leak(Box::new(ca.der().clone()));
        let anchors = vec![webpki::anchor_from_trusted_cert(ca_der).unwrap()];
        crate::https::import_material(
            dir,
            domain,
            &cert_path,
            &key_path,
            &anchors,
            std::time::SystemTime::now(),
        )
        .unwrap();
        anchors
    }

    #[test]
    fn ordinary_project_keeps_http_with_a_healthy_enabled_https_entry() {
        let dir = tempfile::tempdir().unwrap();
        let test_anchors = import_entry_material(dir.path(), "show.example.org");
        let mut ordinary = entry_manifest(true);
        ordinary.score_server.needs_https = None;

        let launch = resolve_entry_launch(
            dir.path(),
            &entry_prefs(Some(true), Some("show.example.org"), Some(8443)),
            &ordinary,
            &test_anchors,
            std::time::SystemTime::now(),
        )
        .unwrap();

        assert!(launch.is_none(), "ordinary projects must retain HTTP");
    }

    #[test]
    fn ordinary_projects_ignore_https_config_and_do_not_request_dns_mapping() {
        let dir = tempfile::tempdir().unwrap();
        let test_anchors = import_entry_material(dir.path(), "show.example.org");
        let now = std::time::SystemTime::now();

        for need in [
            None,
            Some(serde_json::Value::Null),
            Some(serde_json::json!(false)),
            Some(serde_json::json!("true")),
            Some(serde_json::json!(1)),
            Some(serde_json::json!({ "enabled": true })),
        ] {
            let mut raw = serde_json::to_value(entry_manifest(true)).unwrap();
            let score_server = raw["scoreServer"].as_object_mut().unwrap();
            match &need {
                Some(value) => {
                    score_server.insert("needsHttps".into(), value.clone());
                }
                None => {
                    score_server.remove("needsHttps");
                }
            }
            let ordinary: Manifest = serde_json::from_value(raw).unwrap();

            for (domain, port) in [
                (Some("show.example.org"), Some(8443)),
                (None, None),
                (Some("show.example.org"), None),
                (Some("https://show.example.org"), Some(443)),
                (Some("other.example.org"), Some(8443)),
            ] {
                let mut prefs = entry_prefs(Some(true), domain, port);
                prefs.dns_enabled = Some(true);
                let launch =
                    resolve_entry_launch(dir.path(), &prefs, &ordinary, &test_anchors, now)
                        .unwrap_or_else(|e| {
                            panic!("need={need:?}, domain={domain:?}, port={port:?}: {e}")
                        });

                assert!(
                    launch.is_none(),
                    "need={need:?}, domain={domain:?}, port={port:?}: ordinary projects retain HTTP"
                );
                assert!(resolve_dns_mapping(&prefs, launch.as_ref()).is_none());
            }
        }
    }

    #[test]
    fn entry_resolution_requires_switch_need_capability_and_valid_config() {
        let dir = tempfile::tempdir().unwrap();
        let test_anchors = import_entry_material(dir.path(), "show.example.org");
        let declared = entry_manifest(true);
        let undeclared = entry_manifest(false);
        let now = std::time::SystemTime::now();

        // Switch off or a work needing HTTPS without full-URL support →
        // None (HTTP), no matter what else is configured. The frontend
        // retains the explicit HTTP confirmation for unsupported works.
        assert!(resolve_entry_launch(
            dir.path(),
            &entry_prefs(None, Some("show.example.org"), Some(8443)),
            &declared,
            &test_anchors,
            now
        )
        .unwrap()
        .is_none());
        assert!(resolve_entry_launch(
            dir.path(),
            &entry_prefs(Some(false), Some("show.example.org"), Some(8443)),
            &declared,
            &test_anchors,
            now
        )
        .unwrap()
        .is_none());
        assert!(resolve_entry_launch(
            dir.path(),
            &entry_prefs(Some(true), Some("show.example.org"), Some(8443)),
            &undeclared,
            &test_anchors,
            now
        )
        .unwrap()
        .is_none());

        // Switch on × explicit need × capability × config missing → the
        // start fails with the actionable message (no silent fallback).
        let err = resolve_entry_launch(
            dir.path(),
            &entry_prefs(Some(true), None, None),
            &declared,
            &test_anchors,
            now,
        )
        .unwrap_err();
        assert!(err.contains("domain"), "{err}");
        let err = resolve_entry_launch(
            dir.path(),
            &entry_prefs(Some(true), Some("show.example.org"), None),
            &declared,
            &test_anchors,
            now,
        )
        .unwrap_err();
        assert!(err.contains("port"), "{err}");

        // Fully configured → the launch facts (URL + material).
        let launch = resolve_entry_launch(
            dir.path(),
            &entry_prefs(Some(true), Some("show.example.org"), Some(8443)),
            &declared,
            &test_anchors,
            now,
        )
        .unwrap()
        .expect("activated");
        assert_eq!(launch.url, "https://show.example.org:8443/");
        assert_eq!(launch.domain, "show.example.org");
        assert_eq!(launch.port, 8443);
        assert!(!launch.chain.is_empty());

        // Material valid for ANOTHER domain (operator changed the
        // domain preference since import) → launch refuses.
        let err = resolve_entry_launch(
            dir.path(),
            &entry_prefs(Some(true), Some("other.example.org"), Some(8443)),
            &declared,
            &test_anchors,
            now,
        )
        .unwrap_err();
        assert!(err.to_lowercase().contains("domain"), "{err}");
    }

    #[test]
    fn entry_resolution_fails_when_no_material_is_stored() {
        let dir = tempfile::tempdir().unwrap();
        let err = resolve_entry_launch(
            dir.path(),
            &entry_prefs(Some(true), Some("show.example.org"), Some(8443)),
            &entry_manifest(true),
            crate::https::public_trust_anchors(),
            std::time::SystemTime::now(),
        )
        .unwrap_err();
        assert!(
            err.to_lowercase().contains("certificate"),
            "the error should point at the missing material: {err}"
        );
    }

    /// A raw TCP /__pnds/health responder — the same stand-in the
    /// supervisor tests use, now standing behind the real gateway.
    fn spawn_health_responder() -> u16 {
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        std::thread::spawn(move || {
            let body = r#"{"status":"ready","projectId":"fixture"}"#;
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}",
                body.len()
            );
            for conn in listener.incoming() {
                let Ok(mut stream) = conn else { break };
                let mut buf = [0u8; 512];
                let _ = std::io::Read::read(&mut stream, &mut buf);
                let _ = std::io::Write::write_all(&mut stream, response.as_bytes());
            }
        });
        port
    }

    /// The launch-shaped gateway the lifecycle tests install into a
    /// session: real listener, real TLS, test CA (trusted only by the
    /// probe's injected root store). #141: `bind_port` 0 asks the OS for
    /// an ephemeral port; the restart/isolation tests pass a FIXED port
    /// so two sequential runs share one origin, exactly like a Retry.
    fn launch_test_gateway_on(
        bind_port: u16,
        upstream_port: u16,
    ) -> (crate::gateway::GatewayHandle, rustls::RootCertStore) {
        let ca_key = rcgen::KeyPair::generate().unwrap();
        let mut ca_params = rcgen::CertificateParams::new(Vec::<String>::new()).unwrap();
        ca_params.is_ca = rcgen::IsCa::Ca(rcgen::BasicConstraints::Unconstrained);
        ca_params
            .distinguished_name
            .push(rcgen::DnType::CommonName, "PNDS Entry Test CA");
        let ca = ca_params.self_signed(&ca_key).unwrap();
        let leaf_key = rcgen::KeyPair::generate().unwrap();
        let mut leaf_params =
            rcgen::CertificateParams::new(vec!["entry.test".to_string()]).unwrap();
        leaf_params
            .distinguished_name
            .push(rcgen::DnType::CommonName, "entry.test");
        let leaf = leaf_params.signed_by(&leaf_key, &ca, &ca_key).unwrap();
        let mut roots = rustls::RootCertStore::empty();
        roots.add(ca.der().clone()).unwrap();
        let handle = crate::gateway::start_gateway(
            crate::gateway::GatewayConfig {
                bind_addr: format!("127.0.0.1:{bind_port}").parse().unwrap(),
                upstream: format!("127.0.0.1:{upstream_port}").parse().unwrap(),
                chain: vec![leaf.der().clone()],
                key: webpki::types::PrivateKeyDer::Pkcs8(leaf_key.serialize_der().into()),
                max_connections: crate::gateway::MAX_CONNECTIONS,
            },
            Arc::new(|_| {}),
        )
        .unwrap();
        (handle, roots)
    }

    fn launch_test_gateway(
        upstream_port: u16,
    ) -> (crate::gateway::GatewayHandle, rustls::RootCertStore) {
        launch_test_gateway_on(0, upstream_port)
    }

    #[test]
    fn entry_supervisor_publishes_ready_through_a_real_gateway() {
        let app = tauri::test::mock_app().handle().clone();
        crate::events::events_builder().mount_events(&app);
        let manager = SessionManager::default();

        let upstream_port = spawn_health_responder();
        let (gateway, probe_roots) = launch_test_gateway(upstream_port);
        let probe_addr = gateway.local_addr();

        let generation = {
            let mut inner = manager.lock();
            inner.generation += 1;
            inner.status = SessionStatus::Ready;
            inner.gateway = Some(gateway);
            inner.https_entry = HttpsEntryState {
                status: HttpsEntryStatus::Preparing,
                url: Some("https://entry.test:8443/".to_string()),
                error: None,
            };
            inner.generation
        };
        manager.spawn_entry_supervisor(
            app.clone(),
            generation,
            probe_addr,
            "entry.test".to_string(),
            probe_roots,
        );

        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            let status = manager.lock().https_entry.status;
            if status == HttpsEntryStatus::Ready {
                break;
            }
            assert!(
                Instant::now() < deadline,
                "entry never became ready (status: {status:?})"
            );
            std::thread::sleep(Duration::from_millis(100));
        }
        let snapshot = manager.snapshot();
        assert_eq!(snapshot.https_entry.status, HttpsEntryStatus::Ready);
        assert_eq!(
            snapshot.https_entry.url.as_deref(),
            Some("https://entry.test:8443/")
        );

        manager.stop(&app).unwrap();
        let snapshot = manager.snapshot();
        assert_eq!(snapshot.https_entry.status, HttpsEntryStatus::Off);
        assert!(snapshot.https_entry.url.is_none());
        // The listener really is gone.
        let mut refused = false;
        for _ in 0..20 {
            if std::net::TcpStream::connect_timeout(&probe_addr, Duration::from_millis(200))
                .is_err()
            {
                refused = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        assert!(refused, "stop must release the entry port");
    }

    #[test]
    fn dns_mapping_resolution_matrix() {
        // The gate: service switch × the entry actually launching this
        // start. Domain/IP arrive from the entry launch; the daemon's
        // reachability is checked at install time, not here.
        let on = entry_prefs(Some(true), Some("show.example.org"), Some(8443));
        let dns_on = crate::types::AppPreferences {
            dns_enabled: Some(true),
            ..Default::default()
        };
        let dns_off = crate::types::AppPreferences {
            dns_enabled: Some(false),
            ..Default::default()
        };
        let launch = EntryLaunch {
            url: "https://show.example.org:8443/".to_string(),
            domain: "show.example.org".to_string(),
            port: 8443,
            chain: Vec::new(),
            key: webpki::types::PrivateKeyDer::Pkcs8(vec![].into()),
        };
        // Switch off (either knob) → no mapping, whatever else says.
        assert!(resolve_dns_mapping(&dns_off, Some(&launch)).is_none());
        assert!(resolve_dns_mapping(&on, None).is_none());
        // Switch on × entry launching → the entry's domain.
        assert_eq!(
            resolve_dns_mapping(&dns_on, Some(&launch)).as_deref(),
            Some("show.example.org")
        );
        // Switch unset (never touched) → off.
        assert!(
            resolve_dns_mapping(&crate::types::AppPreferences::default(), Some(&launch)).is_none()
        );
    }

    #[test]
    fn dns_mapping_failure_is_reported_without_failing_the_session() {
        let app = tauri::test::mock_app().handle().clone();
        crate::events::events_builder().mount_events(&app);
        let manager = SessionManager::default();
        let (generation, inner) = {
            let mut guard = manager.lock();
            guard.generation += 1;
            guard.status = SessionStatus::Ready;
            guard.dns_mapping = DnsMappingState {
                status: DnsMappingStatus::Ready,
                domain: Some("show.example.org".to_string()),
                ip: Some("192.168.11.31".to_string()),
                error: None,
            };
            (guard.generation, Arc::clone(&manager.inner))
        };
        // A lease-renewal fault flips ONLY the mapping state — the
        // session stays exactly where it was.
        SessionManager::mark_dns_mapping_failure(
            &app,
            &inner,
            generation,
            "lease refresh refused".to_string(),
        );
        let snapshot = manager.snapshot();
        assert_eq!(snapshot.status, SessionStatus::Ready);
        assert_eq!(snapshot.dns_mapping.status, DnsMappingStatus::Error);
        assert_eq!(
            snapshot.dns_mapping.error.as_deref(),
            Some("lease refresh refused")
        );
        // A stale generation's late report must not touch the new run.
        let (new_generation, inner) = {
            let mut guard = manager.lock();
            guard.generation += 1;
            guard.dns_mapping = DnsMappingState::default();
            (guard.generation, Arc::clone(&manager.inner))
        };
        SessionManager::mark_dns_mapping_failure(
            &app,
            &inner,
            generation,
            "stale report".to_string(),
        );
        let snapshot = manager.snapshot();
        assert_eq!(snapshot.dns_mapping.status, DnsMappingStatus::Off);
        let _ = new_generation;
    }

    #[test]
    fn stop_before_children_spawn_revokes_the_real_dns_mapping() {
        use crate::dns::test_support::{ControlFixture, Reply};
        let fixture = ControlFixture::new(|_| Reply::Normal);
        let (app, snapshots) = app_with_snapshot_recorder();
        let manager = SessionManager::default();
        let lease = Arc::new(crate::dns::MappingLease::new_on(1, fixture.socket.clone()));
        lease.install("show.example.org", "192.168.11.31").unwrap();
        {
            let mut guard = manager.lock();
            guard.generation = 1;
            guard.status = SessionStatus::Starting;
            guard.dns_mapping = DnsMappingState {
                status: DnsMappingStatus::Ready,
                domain: Some("show.example.org".to_string()),
                ip: Some("192.168.11.31".to_string()),
                error: None,
            };
            guard.dns_mapping_lease = Some(lease);
        }
        manager.stop(&app).unwrap();
        assert_eq!(manager.snapshot().status, SessionStatus::Idle);
        assert_eq!(manager.snapshot().dns_mapping.status, DnsMappingStatus::Off);
        assert!(manager.lock().dns_mapping_lease.is_none());
        assert_eq!(
            snapshots
                .lock()
                .unwrap()
                .iter()
                .map(|snapshot| snapshot.status)
                .collect::<Vec<_>>(),
            [SessionStatus::Stopping, SessionStatus::Idle]
        );
        assert_eq!(
            fixture.operations(),
            ["mapping.set", "verify", "mapping.clear"]
        );
        assert_eq!(
            fixture.response_code("show.example.org"),
            hickory_proto::op::ResponseCode::NXDomain
        );
    }

    #[test]
    fn failed_dns_install_preserves_the_session_and_stop_retries_failed_rollback() {
        use crate::dns::test_support::{ControlFixture, Reply};
        let mut clears = 0;
        let fixture = ControlFixture::new(move |request| {
            if request["op"] == "verify" {
                Reply::Drop
            } else if request["op"] == "mapping.clear" {
                clears += 1;
                if clears == 1 {
                    Reply::Respond(serde_json::json!({ "ok": false, "code": "injectedRefusal" }))
                } else {
                    Reply::Normal
                }
            } else {
                Reply::Normal
            }
        });
        let (app, _) = app_with_snapshot_recorder();
        let manager = SessionManager::default();
        {
            let mut inner = manager.lock();
            inner.generation = 1;
            inner.status = SessionStatus::Starting;
        }
        let lease = Arc::new(crate::dns::MappingLease::new_on(1, fixture.socket.clone()));
        assert!(manager.install_dns_mapping(&app, 1, "show.example.org", "192.168.11.31", lease));
        let snapshot = manager.snapshot();
        assert_eq!(snapshot.status, SessionStatus::Starting);
        assert_eq!(snapshot.error, None);
        assert_eq!(snapshot.dns_mapping.status, DnsMappingStatus::Error);
        assert!(fixture.engine.mapping_snapshot().is_some());
        manager.stop(&app).unwrap();
        assert_eq!(
            fixture.operations(),
            ["mapping.set", "verify", "mapping.clear", "mapping.clear"]
        );
        assert_eq!(
            fixture.response_code("show.example.org"),
            hickory_proto::op::ResponseCode::NXDomain
        );
    }

    #[test]
    fn stopping_during_dns_install_revokes_it_and_rejects_late_publication() {
        assert_late_dns_install_is_isolated(false);
    }

    #[test]
    fn stopping_during_failed_dns_install_rejects_the_late_error() {
        assert_late_dns_install_is_isolated(true);
    }

    fn assert_late_dns_install_is_isolated(fail_verification: bool) {
        use crate::dns::test_support::{ControlFixture, Reply};
        let (arrived_tx, arrived_rx) = std::sync::mpsc::channel();
        let (resume_tx, resume_rx) = std::sync::mpsc::channel();
        let fixture = ControlFixture::new(move |request| {
            if request["op"] == "verify" {
                arrived_tx.send(()).unwrap();
                resume_rx.recv_timeout(Duration::from_secs(2)).unwrap();
                if fail_verification {
                    return Reply::Drop;
                }
            }
            Reply::Normal
        });
        let (app, _) = app_with_snapshot_recorder();
        let manager = Arc::new(SessionManager::default());
        {
            let mut inner = manager.lock();
            inner.generation = 1;
            inner.status = SessionStatus::Starting;
        }
        let lease = Arc::new(crate::dns::MappingLease::new_on(1, fixture.socket.clone()));
        let install_manager = Arc::clone(&manager);
        let install_app = app.clone();
        let install = std::thread::spawn(move || {
            install_manager.install_dns_mapping(
                &install_app,
                1,
                "show.example.org",
                "192.168.11.31",
                lease,
            )
        });
        arrived_rx.recv_timeout(Duration::from_secs(2)).unwrap();
        let stop_manager = Arc::clone(&manager);
        let stop = std::thread::spawn(move || stop_manager.stop(&app));
        let deadline = Instant::now() + Duration::from_secs(2);
        while {
            let inner = manager.lock();
            inner.generation == 1 || inner.dns_mapping_lease.is_some()
        } {
            assert!(
                Instant::now() < deadline,
                "Stop did not retire the generation"
            );
            std::thread::sleep(Duration::from_millis(2));
        }
        // A replacement starts while the old mapping exchange returns.
        // Its state and cleanup handle must not be overwritten by either
        // the old install result or the old stop's final state.
        let replacement = Arc::new(crate::dns::MappingLease::new_on(3, fixture.socket.clone()));
        {
            let mut inner = manager.lock();
            inner.generation = 3;
            inner.status = SessionStatus::Starting;
            inner.dns_mapping = DnsMappingState {
                status: DnsMappingStatus::Ready,
                domain: Some("next.example.org".to_string()),
                ip: Some("192.168.11.32".to_string()),
                error: None,
            };
            inner.dns_mapping_lease = Some(Arc::clone(&replacement));
        }
        resume_tx.send(()).unwrap();
        assert!(!install.join().unwrap());
        stop.join().unwrap().unwrap();
        assert_eq!(
            fixture.response_code("show.example.org"),
            hickory_proto::op::ResponseCode::NXDomain
        );
        let snapshot = manager.snapshot();
        assert_eq!(snapshot.status, SessionStatus::Starting);
        assert_eq!(
            snapshot.dns_mapping.domain.as_deref(),
            Some("next.example.org")
        );
        assert!(Arc::ptr_eq(
            manager.lock().dns_mapping_lease.as_ref().unwrap(),
            &replacement
        ));
    }

    #[test]
    fn fail_generation_returns_the_entry_to_off() {
        let app = tauri::test::mock_app().handle().clone();
        crate::events::events_builder().mount_events(&app);
        let manager = SessionManager::default();
        let inner = {
            let mut guard = manager.lock();
            guard.generation += 1;
            guard.status = SessionStatus::Starting;
            guard.https_entry = HttpsEntryState {
                status: HttpsEntryStatus::Preparing,
                url: Some("https://entry.test:8443/".to_string()),
                error: None,
            };
            Arc::clone(&manager.inner)
        };
        let generation = {
            let guard = manager.lock();
            guard.generation
        };
        SessionManager::fail_generation(&app, &inner, generation, "boom".to_string());
        let snapshot = manager.snapshot();
        assert_eq!(snapshot.status, SessionStatus::Error);
        assert_eq!(snapshot.https_entry.status, HttpsEntryStatus::Off);
        assert!(snapshot.https_entry.url.is_none());
    }

    #[test]
    fn runtime_entry_failure_is_reported_without_failing_the_session() {
        let app = tauri::test::mock_app().handle().clone();
        crate::events::events_builder().mount_events(&app);
        let manager = SessionManager::default();
        let (generation, inner) = {
            let mut guard = manager.lock();
            guard.generation += 1;
            guard.status = SessionStatus::Ready;
            guard.https_entry = HttpsEntryState {
                status: HttpsEntryStatus::Preparing,
                url: Some("https://entry.test:8443/".to_string()),
                error: None,
            };
            (guard.generation, Arc::clone(&manager.inner))
        };
        SessionManager::mark_entry_failure(
            &app,
            &inner,
            generation,
            "The HTTPS entry did not become reachable".to_string(),
        );
        let snapshot = manager.snapshot();
        // The session lives on; only the entry reports the fault.
        assert_eq!(snapshot.status, SessionStatus::Ready);
        assert_eq!(snapshot.https_entry.status, HttpsEntryStatus::Error);
        assert_eq!(
            snapshot.https_entry.error.as_deref(),
            Some("The HTTPS entry did not become reachable")
        );
        // The URL survives the fault — it is still the entry's origin
        // (the operator decides how to recover; no silent HTTP swap).
        assert_eq!(
            snapshot.https_entry.url.as_deref(),
            Some("https://entry.test:8443/")
        );

        // A stale generation's late report changes nothing.
        SessionManager::mark_entry_failure(&app, &inner, generation + 5, "late".to_string());
        assert_eq!(
            manager.snapshot().https_entry.error.as_deref(),
            Some("The HTTPS entry did not become reachable")
        );
    }

    // ------------------------------------------------------------------
    // #141: failure recovery & project-switch isolation
    // ------------------------------------------------------------------

    /// A /__pnds/health responder that COUNTS the requests it served —
    /// the isolation tests read the counter to prove which upstream a
    /// connection actually reached (and that a torn-down one received
    /// nothing after its performance ended).
    fn spawn_counting_health_responder(
        project_id: &'static str,
    ) -> (u16, Arc<std::sync::atomic::AtomicUsize>) {
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counter = Arc::clone(&count);
        std::thread::spawn(move || {
            let body = format!(r#"{{"status":"ready","projectId":"{project_id}"}}"#);
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}",
                body.len()
            );
            for conn in listener.incoming() {
                let Ok(mut stream) = conn else { break };
                let mut buf = [0u8; 512];
                let _ = std::io::Read::read(&mut stream, &mut buf);
                counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                let _ = std::io::Write::write_all(&mut stream, response.as_bytes());
            }
        });
        (port, count)
    }

    /// Installs one performance's worth of entry state the way
    /// `start_generation` leaves it after the bind: the gateway held by
    /// the session, the entry `preparing` with its fixed URL, the session
    /// `ready` so the probe supervisor starts immediately.
    fn install_entry_run(
        manager: &SessionManager,
        gateway: crate::gateway::GatewayHandle,
        url: &str,
    ) -> (u64, std::net::SocketAddr) {
        let probe_addr = gateway.local_addr();
        let mut inner = manager.lock();
        inner.generation += 1;
        inner.status = SessionStatus::Ready;
        inner.gateway = Some(gateway);
        inner.https_entry = HttpsEntryState {
            status: HttpsEntryStatus::Preparing,
            url: Some(url.to_string()),
            error: None,
        };
        (inner.generation, probe_addr)
    }

    pub(super) fn wait_entry_ready(manager: &SessionManager) {
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            let status = manager.lock().https_entry.status;
            if status == HttpsEntryStatus::Ready {
                return;
            }
            assert!(
                Instant::now() < deadline,
                "entry never became ready (status: {status:?})"
            );
            std::thread::sleep(Duration::from_millis(100));
        }
    }

    /// Waits until TCP connects to `addr` are refused — the listener (and
    /// every active connection) is really gone.
    fn wait_port_refused(addr: std::net::SocketAddr) {
        let mut refused = false;
        for _ in 0..30 {
            if std::net::TcpStream::connect_timeout(&addr, Duration::from_millis(200)).is_err() {
                refused = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        assert!(refused, "the entry port must be released ({addr})");
    }

    /// #141 AC2/AC5: a runtime entry fault is reported on the entry (the
    /// session and its origin live on), and recovery is the operator's
    /// EXPLICIT restart — stop releases the port, the next start rebinds
    /// the SAME origin and re-probes to ready. No hot recovery, no HTTP
    /// fallback anywhere in the loop.
    #[test]
    fn entry_fault_recovery_is_an_explicit_restart_on_a_stable_origin() {
        let app = tauri::test::mock_app().handle().clone();
        crate::events::events_builder().mount_events(&app);
        let manager = SessionManager::default();

        let (upstream_port, _count) = spawn_counting_health_responder("fixture");
        let port = {
            let l = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
            let p = l.local_addr().unwrap().port();
            drop(l);
            p
        };
        let url = format!("https://entry.test:{port}/");

        // Run 1: the entry binds, probes and reaches ready.
        let (gateway, roots) = launch_test_gateway_on(port, upstream_port);
        let (generation, probe_addr) = install_entry_run(&manager, gateway, &url);
        manager.spawn_entry_supervisor(
            app.clone(),
            generation,
            probe_addr,
            "entry.test".to_string(),
            roots.clone(),
        );
        wait_entry_ready(&manager);

        // A runtime fault (e.g. the interface vanished): entry error, the
        // session keeps running, the origin (URL) survives the fault.
        let inner = Arc::clone(&manager.inner);
        SessionManager::mark_entry_failure(
            &app,
            &inner,
            generation,
            "HTTPS entry stopped accepting connections".to_string(),
        );
        let snapshot = manager.snapshot();
        assert_eq!(snapshot.status, SessionStatus::Ready);
        assert_eq!(snapshot.https_entry.status, HttpsEntryStatus::Error);
        assert_eq!(snapshot.https_entry.url.as_deref(), Some(url.as_str()));

        // The explicit restart: stop tears the entry down and releases
        // the port — the Retry's precondition.
        manager.stop(&app).unwrap();
        assert_eq!(manager.snapshot().status, SessionStatus::Idle);
        assert_eq!(manager.snapshot().https_entry.status, HttpsEntryStatus::Off);
        wait_port_refused(probe_addr);

        // Run 2: the same port, the same URL — one stable origin across
        // the restart (§15: a Retry is not an origin change; claim tokens
        // keep their recovery semantics) — and the probe reaches ready
        // again through the fresh listener.
        let (gateway, roots) = launch_test_gateway_on(port, upstream_port);
        let (generation, probe_addr) = install_entry_run(&manager, gateway, &url);
        manager.spawn_entry_supervisor(
            app.clone(),
            generation,
            probe_addr,
            "entry.test".to_string(),
            roots,
        );
        wait_entry_ready(&manager);
        let snapshot = manager.snapshot();
        assert_eq!(snapshot.https_entry.url.as_deref(), Some(url.as_str()));

        manager.stop(&app).unwrap();
        wait_port_refused(probe_addr);
    }

    /// #141 AC1: a start that fails AFTER the gateway binds must leave no
    /// listener behind — the handle sits in the session from the bind on,
    /// so `fail_generation`'s teardown closes it and the very next Retry
    /// is not blocked by its own corpse.
    #[test]
    fn failed_start_after_bind_releases_the_listener() {
        let app = tauri::test::mock_app().handle().clone();
        crate::events::events_builder().mount_events(&app);
        let manager = SessionManager::default();
        let (upstream_port, _count) = spawn_counting_health_responder("fixture");

        let (gateway, _roots) = launch_test_gateway(upstream_port);
        let probe_addr = gateway.local_addr();
        let (generation, inner) = {
            let mut guard = manager.lock();
            guard.generation += 1;
            guard.status = SessionStatus::Starting;
            guard.gateway = Some(gateway);
            guard.https_entry = HttpsEntryState {
                status: HttpsEntryStatus::Preparing,
                url: Some("https://entry.test:8443/".to_string()),
                error: None,
            };
            (guard.generation, Arc::clone(&manager.inner))
        };

        // The failure the window can produce (internal-mode audio
        // resolution, a spawn error): cleanup first, error snapshot
        // second — and the listener is closed by that same teardown.
        SessionManager::fail_generation(
            &app,
            &inner,
            generation,
            "Audio device resolution failed".to_string(),
        );
        let snapshot = manager.snapshot();
        assert_eq!(snapshot.status, SessionStatus::Error);
        assert_eq!(snapshot.https_entry.status, HttpsEntryStatus::Off);
        assert!(snapshot.https_entry.url.is_none());
        wait_port_refused(probe_addr);
    }

    /// #141 AC4/AC6: replacing the performance closes the old entry (and
    /// its upstream) before the new one opens — an old QR's gateway no
    /// longer exists, nothing routes into the replaced project, and the
    /// new run probes ready on the same origin while late reports from
    /// the old generation change nothing.
    #[test]
    fn replacement_isolates_the_old_entry_and_its_upstream() {
        use std::sync::atomic::Ordering;
        let app = tauri::test::mock_app().handle().clone();
        crate::events::events_builder().mount_events(&app);
        let manager = SessionManager::default();

        let (upstream_a, count_a) = spawn_counting_health_responder("work-a");
        let (upstream_b, count_b) = spawn_counting_health_responder("work-b");
        let port = {
            let l = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
            let p = l.local_addr().unwrap().port();
            drop(l);
            p
        };
        let url = format!("https://entry.test:{port}/");

        // Performance A reaches entry ready through ITS gateway/upstream.
        let (gateway_a, roots_a) = launch_test_gateway_on(port, upstream_a);
        let (generation_a, probe_addr) = install_entry_run(&manager, gateway_a, &url);
        manager.spawn_entry_supervisor(
            app.clone(),
            generation_a,
            probe_addr,
            "entry.test".to_string(),
            roots_a,
        );
        wait_entry_ready(&manager);
        let a_served = count_a.load(Ordering::SeqCst);
        assert!(a_served > 0, "the probe reached upstream A");

        // The replace: the old performance ends FIRST — its listener and
        // active connections are gone before anything new opens.
        manager.stop(&app).unwrap();
        wait_port_refused(probe_addr);

        // Performance B opens its own entry on the same origin, routed at
        // ITS upstream — and upstream A never hears from the new run.
        let (gateway_b, roots_b) = launch_test_gateway_on(port, upstream_b);
        let (generation_b, probe_addr) = install_entry_run(&manager, gateway_b, &url);
        manager.spawn_entry_supervisor(
            app.clone(),
            generation_b,
            probe_addr,
            "entry.test".to_string(),
            roots_b,
        );
        wait_entry_ready(&manager);
        assert!(
            count_b.load(Ordering::SeqCst) > 0,
            "the new run's probe reached upstream B"
        );
        assert_eq!(
            count_a.load(Ordering::SeqCst),
            a_served,
            "the replaced project's upstream must not receive the new run's traffic"
        );

        // Late async results from generation A cannot touch B's run.
        let inner = Arc::clone(&manager.inner);
        SessionManager::mark_entry_failure(&app, &inner, generation_a, "late".to_string());
        let snapshot = manager.snapshot();
        assert_eq!(snapshot.https_entry.status, HttpsEntryStatus::Ready);
        assert_eq!(snapshot.https_entry.url.as_deref(), Some(url.as_str()));

        manager.stop(&app).unwrap();
        wait_port_refused(probe_addr);
    }

    /// #141 AC4: a probe thread whose run was replaced mid-flight exits on
    /// the generation check — its late success can never publish readiness
    /// for the new performance or overwrite the new origin.
    #[test]
    fn superseded_probe_cannot_flip_the_new_runs_entry() {
        let app = tauri::test::mock_app().handle().clone();
        crate::events::events_builder().mount_events(&app);
        let manager = SessionManager::default();
        let (upstream_port, _count) = spawn_counting_health_responder("fixture");

        // Generation N's supervisor starts against a HEALTHY gateway…
        let (gateway, roots) = launch_test_gateway(upstream_port);
        let (generation, probe_addr) =
            install_entry_run(&manager, gateway, "https://entry.test:8443/");
        manager.spawn_entry_supervisor(
            app.clone(),
            generation,
            probe_addr,
            "entry.test".to_string(),
            roots,
        );

        // …but the run is replaced before its probe lands: a NEW
        // generation with a fresh preparing entry on the next origin.
        let next_url = "https://next.test:9443/".to_string();
        {
            let mut inner = manager.lock();
            inner.generation += 1;
            inner.https_entry = HttpsEntryState {
                status: HttpsEntryStatus::Preparing,
                url: Some(next_url.clone()),
                error: None,
            };
        }

        // Past a probe interval (500 ms) the old thread has had every
        // chance to publish — it must have exited on the generation check.
        std::thread::sleep(Duration::from_millis(1500));
        let snapshot = manager.snapshot();
        assert_eq!(
            snapshot.https_entry.status,
            HttpsEntryStatus::Preparing,
            "the replaced run's probe must not publish readiness"
        );
        assert_eq!(
            snapshot.https_entry.url.as_deref(),
            Some(next_url.as_str()),
            "the new run's origin must be untouched"
        );

        manager.stop(&app).unwrap();
    }

    /// #141 AC4: a stale lease report cannot flip a NEWER run's live
    /// mapping — the DNS mapping never crosses generations on the App
    /// side (the daemon's holder rules are the wire-side twin).
    #[test]
    fn late_dns_failure_cannot_touch_a_newer_mapping() {
        let app = tauri::test::mock_app().handle().clone();
        crate::events::events_builder().mount_events(&app);
        let manager = SessionManager::default();
        let (stale_generation, inner) = {
            let mut guard = manager.lock();
            guard.generation += 1;
            guard.dns_mapping = DnsMappingState {
                status: DnsMappingStatus::Ready,
                domain: Some("show.example.org".to_string()),
                ip: Some("192.168.11.31".to_string()),
                error: None,
            };
            (guard.generation, Arc::clone(&manager.inner))
        };
        // The performance is replaced; the new run installs its own
        // mapping (a different address, a fresh generation).
        {
            let mut guard = manager.lock();
            guard.generation += 1;
            guard.dns_mapping = DnsMappingState {
                status: DnsMappingStatus::Ready,
                domain: Some("show.example.org".to_string()),
                ip: Some("192.168.11.99".to_string()),
                error: None,
            };
        }
        SessionManager::mark_dns_mapping_failure(
            &app,
            &inner,
            stale_generation,
            "stale lease report".to_string(),
        );
        let snapshot = manager.snapshot();
        assert_eq!(snapshot.dns_mapping.status, DnsMappingStatus::Ready);
        assert_eq!(snapshot.dns_mapping.ip.as_deref(), Some("192.168.11.99"));
        assert!(snapshot.dns_mapping.error.is_none());
    }

    /// #141 AC6: the entry is a LOCAL fact — hub configuration (and by
    /// extension a hub outage) plays no part in its launch resolution or
    /// its env injection; the four hub variables and the performer URL
    /// ride the same env without interacting.
    #[test]
    fn entry_launch_and_env_are_independent_of_hub_config() {
        let dir = tempfile::tempdir().unwrap();
        let test_anchors = import_entry_material(dir.path(), "show.example.org");
        let declared = entry_manifest(true);
        let now = std::time::SystemTime::now();

        let mut hubbed = entry_prefs(Some(true), Some("show.example.org"), Some(8443));
        hubbed.node_name = Some("violin-1".to_string());
        hubbed.hub_url = Some("https://hub.example.org".to_string());
        hubbed.hub_token = Some("secret".to_string());
        let plain = entry_prefs(Some(true), Some("show.example.org"), Some(8443));

        let without_hub = resolve_entry_launch(dir.path(), &plain, &declared, &test_anchors, now)
            .unwrap()
            .expect("launches without hub config");
        let with_hub = resolve_entry_launch(dir.path(), &hubbed, &declared, &test_anchors, now)
            .unwrap()
            .expect("launches with hub config");
        assert_eq!(without_hub.url, with_hub.url);
        assert_eq!(without_hub.domain, with_hub.domain);
        assert_eq!(without_hub.port, with_hub.port);

        // And the env carries both variable families side by side.
        let mut request = StartRequest::new(
            "/p".to_string(),
            AudioMode::None,
            "192.168.1.10".to_string(),
            None,
        );
        request.hub = Some(HubInjection {
            node_id: "violin-1".to_string(),
            url: "https://hub.example.org".to_string(),
            token: "secret".to_string(),
            room: "work_1".to_string(),
        });
        request.performer_url = Some("https://show.example.org:8443/".to_string());
        let env = build_score_server_env(&request);
        let keys: Vec<&str> = env.iter().map(|(k, _)| k.as_str()).collect();
        for expected in [
            "PNDS_HOST_IP",
            "PNDS_NODE_ID",
            "PNDS_HUB_URL",
            "PNDS_HUB_TOKEN",
            "PNDS_HUB_ROOM",
            "PNDS_PERFORMER_URL",
        ] {
            assert!(keys.contains(&expected), "env misses {expected}: {keys:?}");
        }
    }
}

#[cfg(test)]
#[path = "session/runtime_ports_tests.rs"]
mod runtime_ports_tests;

#[cfg(test)]
#[path = "session/browser_participation_tests.rs"]
mod browser_participation_tests;

#[cfg(test)]
#[path = "session/stable_entry_tests.rs"]
mod stable_entry_tests;
