//! scsynth process management, OSC control, and the App master stage.
//! See `docs/zh-CN/reference/runtime-contract.md` §7, §8 and the App-side
//! audio host rules in `docs/developer/app-behavior.md` (音频 Host 行为).
//!
//! Signal path (internal mode, §7.3/§7.4):
//!   project synths → private buses B..B+N-1 → K mono pndsMaster instances
//!   in the App master group (gain) → hardware buses 0..K-1

use rosc::{OscMessage, OscPacket, OscType};
use serde::{Deserialize, Serialize};
use specta::Type;
use std::io::{BufRead, BufReader};
use std::net::UdpSocket;
use std::os::unix::process::ExitStatusExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::time::{Duration, Instant};

use crate::project::manifest::ScsynthConfig;
use crate::types::AppPreferences;

pub(crate) mod capture;
pub(crate) mod external_volume;
pub(crate) mod spectrum;

#[derive(Debug, Clone, Copy)]
pub(super) struct ScsynthStatus {
    pub average_cpu: f32,
    pub peak_cpu: f32,
    pub synths: i32,
}

/// §7.6: one CoreAudio output device and what it can do at the project's
/// sample rate. `maxOutputChannels` is 0 when no configuration of the
/// device supports that rate.
#[derive(Debug, Clone, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AudioOutputDevice {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub uid: Option<String>,
    pub is_default: bool,
    pub max_output_channels: u32,
}

/// §7.6: sample-rate-aware device capabilities (name = scsynth -H value).
#[derive(Debug, Clone, Default, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AudioDeviceCapabilities {
    pub devices: Vec<AudioOutputDevice>,
    pub sample_rate: u32,
}

/// §7.1: device capability resolved for one Internal start.
pub struct DeviceCapability {
    /// Final output device (the selected one, or the system default).
    pub name: String,
    pub uid: Option<String>,
    /// H: output channels usable at the project sample rate.
    pub channels: u32,
}

/// §7.1: the Internal channel plan computed at session start.
#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ChannelPlan {
    /// N: discrete signals the project produces (manifest audio.outputChannels).
    pub project_channels: u32,
    /// H: channels the output device offers at the project sample rate.
    pub device_channels: u32,
    /// K: channels actually bridged to hardware, min(N, H).
    pub bridged_channels: u32,
    /// B: first private project bus, after all reserved hardware buses.
    pub private_bus_start: u32,
    /// Physical output index for the first master node.
    #[serde(default)]
    #[specta(optional)]
    pub hardware_output_start: u32,
    /// Number of hardware input buses opened by this run.
    #[serde(default)]
    #[specta(optional)]
    pub input_channels: u32,
}

impl ChannelPlan {
    pub fn hardware_output_channels(&self) -> u32 {
        self.hardware_output_start + self.bridged_channels
    }
}

/// §7.1: N/H/K/B. A channel-poor device (H < N) is bridged partially —
/// never an error.
pub fn channel_plan(project_channels: u32, device_channels: u32) -> ChannelPlan {
    let k = project_channels.min(device_channels);
    ChannelPlan {
        project_channels,
        device_channels,
        bridged_channels: k,
        private_bus_start: k,
        hardware_output_start: 0,
        input_channels: 0,
    }
}

/// Process-global cache of the last device enumeration, keyed by sample
/// rate. Preflight may reuse it; every real Internal start and frontend
/// listing refreshes CoreAudio facts because devices and defaults can change.
static DEVICE_CACHE: std::sync::Mutex<Option<(u32, AudioDeviceCapabilities)>> =
    std::sync::Mutex::new(None);

/// §7.6: enumerate CoreAudio output devices via cpal, computing each
/// device's usable output channel count at the project's sample rate.
/// Channel counts come from supported stream configs only — never from
/// parsing scsynth logs. Cached per sample rate.
pub fn list_output_devices(sample_rate: u32) -> Result<AudioDeviceCapabilities, String> {
    output_devices_with(&DEVICE_CACHE, sample_rate, false, enumerate_output_devices)
}

fn output_devices_with(
    cache: &std::sync::Mutex<Option<(u32, AudioDeviceCapabilities)>>,
    sample_rate: u32,
    refresh: bool,
    enumerate: impl FnOnce(u32) -> Result<AudioDeviceCapabilities, String>,
) -> Result<AudioDeviceCapabilities, String> {
    if let Ok(guard) = cache.lock() {
        if let Some((cached_rate, cached)) = guard.as_ref() {
            if !refresh && *cached_rate == sample_rate {
                return Ok(cached.clone());
            }
        }
    }
    // Refresh bypasses cache lookup, rather than clearing and reading it
    // again: a concurrent device query cannot substitute its older list.
    let result = enumerate(sample_rate);
    if let Ok(mut guard) = cache.lock() {
        *guard = result.as_ref().ok().map(|caps| (sample_rate, caps.clone()));
    }
    result
}

/// §7.6: force a fresh enumeration for startup and the frontend device list.
pub fn refresh_output_devices(sample_rate: u32) -> Result<AudioDeviceCapabilities, String> {
    output_devices_with(&DEVICE_CACHE, sample_rate, true, enumerate_output_devices)
}

/// The uncached cpal walk.
fn enumerate_output_devices(sample_rate: u32) -> Result<AudioDeviceCapabilities, String> {
    use cpal::traits::{DeviceTrait, HostTrait};
    let host = cpal::default_host();
    let default_device = host.default_output_device();
    let default_uid = default_device.as_ref().and_then(|d| d.id().ok());
    let default_name = default_device
        .and_then(|device| device.description().ok().map(|desc| desc.name().to_owned()));
    let mut devices = Vec::new();
    for device in host
        .output_devices()
        .map_err(|e| format!("Failed to enumerate audio output devices: {e}"))?
    {
        let Ok(description) = device.description() else {
            continue;
        };
        let name = description.name().to_owned();
        let id = device.id().ok();
        if id
            .as_ref()
            .is_some_and(|id| capture::is_managed_uid(id.id()))
        {
            continue;
        }
        match device.supported_output_configs() {
            Ok(ranges) => {
                let channels = select_max_channels(
                    ranges.map(|r| (r.min_sample_rate(), r.max_sample_rate(), r.channels())),
                    sample_rate,
                );
                devices.push(AudioOutputDevice {
                    is_default: match (&default_uid, &id) {
                        (Some(default), Some(id)) => default == id,
                        _ => default_name.as_deref() == Some(name.as_str()),
                    },
                    name,
                    uid: id.map(|id| id.id().to_owned()),
                    max_output_channels: channels,
                });
            }
            Err(e) => {
                log::warn!("Skipping output device \"{name}\": {e}");
            }
        }
    }
    if devices.is_empty() {
        return Err("No audio output devices found.".to_string());
    }
    Ok(AudioDeviceCapabilities {
        devices,
        sample_rate,
    })
}

/// §7.6: max output channels among the configs supporting `sample_rate`.
/// `ranges` are (min sample rate, max sample rate, channels) tuples.
/// Pure so the selection rule is testable without audio hardware.
pub fn select_max_channels(
    ranges: impl IntoIterator<Item = (u32, u32, u16)>,
    sample_rate: u32,
) -> u32 {
    ranges
        .into_iter()
        .filter(|(min, max, _)| *min <= sample_rate && sample_rate <= *max)
        .map(|(_, _, channels)| u32::from(channels))
        .max()
        .unwrap_or(0)
}

/// Issue #21: the discrete sample rates the Settings Audio section offers.
/// CoreAudio config ranges are continuous (e.g. 44.1k–96k), so the offered
/// list is the standard rates that fall inside some device's supported
/// range — never every integer rate of the range. Also the fallback list
/// when enumeration fails or finds nothing.
pub const STANDARD_SAMPLE_RATES: [u32; 4] = [44_100, 48_000, 88_200, 96_000];

/// Issue #21: the union of standard rates covered by any supported config
/// range, deduplicated and ascending (by construction — `STANDARD_SAMPLE_
/// RATES` is a sorted set). `ranges` are (min, max) pairs across all
/// enumerated output devices. `None` when no range covers any standard
/// rate; the caller falls back to the full standard list.
/// Pure so the union rule is testable without audio hardware.
pub fn supported_standard_rates(ranges: impl IntoIterator<Item = (u32, u32)>) -> Option<Vec<u32>> {
    let ranges: Vec<(u32, u32)> = ranges.into_iter().collect();
    let covered: Vec<u32> = STANDARD_SAMPLE_RATES
        .into_iter()
        .filter(|rate| ranges.iter().any(|(min, max)| min <= rate && rate <= max))
        .collect();
    (!covered.is_empty()).then_some(covered)
}

/// Issue #21: sample rates offered by the Settings Audio section — the
/// standard rates supported by at least one enumerated output device, or
/// the full standard list when enumeration fails or the union is empty.
/// Hot-pluggable devices must be seen, so this always walks cpal fresh.
pub fn supported_sample_rates() -> Vec<u32> {
    let ranges = enumerate_config_ranges().unwrap_or_default();
    supported_standard_rates(ranges).unwrap_or_else(|| STANDARD_SAMPLE_RATES.to_vec())
}

/// The uncached (min, max) range of every config of every output device.
fn enumerate_config_ranges() -> Result<Vec<(u32, u32)>, String> {
    use cpal::traits::{DeviceTrait, HostTrait};
    let host = cpal::default_host();
    let mut ranges = Vec::new();
    for device in host
        .output_devices()
        .map_err(|e| format!("Failed to enumerate audio output devices: {e}"))?
    {
        match device.supported_output_configs() {
            Ok(configs) => {
                ranges.extend(configs.map(|r| (r.min_sample_rate(), r.max_sample_rate())));
            }
            Err(e) => {
                log::warn!("Skipping output device \"{device}\": {e}");
            }
        }
    }
    Ok(ranges)
}

/// §7.1/§7.6: resolve H for the selected (or system default) device.
/// Missing capability or zero usable channels fails Internal startup with a
/// diagnosable error; a channel-poor device (H < N) is NOT an error.
///
/// Pure form over an already-enumerated list.
pub fn resolve_in_list(
    list: &AudioDeviceCapabilities,
    device: Option<&str>,
) -> Result<DeviceCapability, String> {
    resolve_output(list, device, None)
}

fn check_engine_device_name(
    name: &str,
    names: impl Iterator<Item = impl AsRef<str>>,
) -> Result<(), String> {
    match names
        .filter(|candidate| candidate.as_ref() == name)
        .take(2)
        .count()
    {
        1 => Ok(()),
        0 => Err(format!("audio.errors.outputUnavailable: {name}")),
        _ => Err(format!("audio.errors.duplicateDeviceName: {name}")),
    }
}

pub(super) fn require_unique_engine_device_name(name: &str) -> Result<(), String> {
    use cpal::traits::{DeviceTrait, HostTrait};

    let devices = cpal::default_host()
        .devices()
        .map_err(|error| format!("audio.errors.outputUnavailable: {error}"))?;
    let names = devices
        .filter_map(|device| device.description().ok())
        .map(|description| description.name().to_owned());
    check_engine_device_name(name, names)
}

pub(crate) fn resolve_output(
    list: &AudioDeviceCapabilities,
    name: Option<&str>,
    uid: Option<&str>,
) -> Result<DeviceCapability, String> {
    let found = if let Some(uid) = uid {
        list.devices.iter().find(|d| d.uid.as_deref() == Some(uid))
    } else if let Some(name) = name {
        let mut matching = list.devices.iter().filter(|d| d.name == name);
        let device = matching.next();
        if matching.next().is_some() {
            return Err(format!("audio.errors.duplicateDeviceName: {name}"));
        }
        device
    } else {
        list.devices.iter().find(|d| d.is_default)
    }
    .ok_or_else(|| {
        let rate = list.sample_rate;
        match name {
            Some(name) => format!("Output device \"{name}\" is not available at {rate} Hz"),
            None if uid.is_some() => {
                format!("The selected output device is not available at {rate} Hz")
            }
            None => "No system default output device is available".into(),
        }
    })?;
    if found.max_output_channels == 0 {
        return Err(format!(
            "Output device \"{}\" has no output channels at {} Hz",
            found.name, list.sample_rate
        ));
    }
    Ok(DeviceCapability {
        name: found.name.clone(),
        uid: found.uid.clone(),
        channels: found.max_output_channels,
    })
}

/// §7.4: scsynth node IDs are a shared namespace; the upper part of the
/// i32 range is reserved for the App master stage (contract §7.4:
/// `2147480000..=2147483647` = `..=i32::MAX`). Projects must never use it.
pub const RESERVED_NODE_ID_MIN: i32 = 2_147_480_000;
/// Documented reserved-range upper bound (i32::MAX per contract §7.4);
/// referenced by the node-ID tests.
#[allow(dead_code)]
pub const RESERVED_NODE_ID_MAX: i32 = i32::MAX;
/// Node ID of the App master group.
pub const MASTER_GROUP_ID: i32 = RESERVED_NODE_ID_MIN;
/// Node ID of master instance `i` is `MASTER_NODE_BASE + i`.
pub const MASTER_NODE_BASE: i32 = RESERVED_NODE_ID_MIN + 1;
/// §3.3/spec: outputChannels (and therefore K) never exceeds 64.
pub const MAX_MASTER_INSTANCES: u32 = 64;

pub const MASTER_SYNTHDEF_NAME: &str = "pndsMaster";
pub const DEFAULT_VOLUME_PERCENT: f32 = 100.0;

const SCSYNTH_BOOT_TIMEOUT: Duration = Duration::from_secs(10);
const OSC_REPLY_TIMEOUT: Duration = Duration::from_millis(1500);
/// Issue #92 (+2026-08-30 field revision): session-start retries for a
/// transient scsynth boot crash. Raised from 1 to 3 after field
/// measurement — a machine in a crash storm showed a 53% per-spawn death
/// rate, where one retry still leaves a ~28% chance of back-to-back
/// failures; three retries bring the residual error-page rate to ~8%.
pub const SESSION_BOOT_TRANSIENT_RETRIES: u32 = 3;
/// Issue #92: settle delay before each transient retry — the crash itself
/// is instant, the delay just lets the dead process's resources settle so
/// the fresh spawn starts clean.
pub const TRANSIENT_RETRY_DELAY: Duration = Duration::from_millis(750);
/// 2026-08-30 field revision: how many of a dead boot attempt's last
/// output lines are kept in the `BootFailure` for the session log — the
/// ObjC runtime's own corruption diagnostics land at the END of the
/// output, after the CoreAudio device list.
const CRASH_OUTPUT_TAIL: usize = 8;

/// Locates the bundled scsynth binary for the architecture this App was
/// built for. It lives in Contents/Resources (not Contents/MacOS) so
/// LaunchServices never registers it as a second foreground application
/// with the PNDS Dock icon.
pub fn scsynth_binary_path() -> Result<PathBuf, String> {
    crate::project::sidecars::resolve("scsynth", "../Resources/scsynth").ok_or_else(|| {
        "Embedded scsynth not found.\nRun `npm run scsynth:fetch` and try again.".to_string()
    })
}

/// Locates the master synth definition artifact (built by
/// `npm run synthdefs:build`; bundled as a resource).
pub fn master_synthdef_path() -> Result<PathBuf, String> {
    bundled_synthdef_path("pndsMaster.scsyndef")
}

fn bundled_synthdef_path(file: &str) -> Result<PathBuf, String> {
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let candidate = dir.join("../Resources/synthdefs").join(file);
            if let Ok(path) = candidate.canonicalize() {
                return Ok(path);
            }
        }
    }
    let dev = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("resources/synthdefs")
        .join(file);
    if dev.exists() {
        return Ok(dev);
    }
    Err(format!(
        "{file} not found.\nRun `npm run synthdefs:build` and try again."
    ))
}

/// Locates the bundled UGen plugins directory (passed via -U so the App
/// never depends on the host's SuperCollider installation.
pub fn plugins_dir() -> Result<PathBuf, String> {
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let candidate = dir.join("../Resources/plugins");
            if candidate.is_dir() {
                return Ok(candidate);
            }
        }
    }
    let dev = Path::new(env!("CARGO_MANIFEST_DIR")).join("plugins");
    if dev.is_dir() {
        return Ok(dev);
    }
    Err("UGen plugins not found.\nRun `npm run scsynth:fetch` and try again.".to_string())
}

/// Issue #20: the scsynth config the session actually runs with. The App's
/// global sample-rate preference is the sole audio authority — a legacy
/// `audio.scsynth.sampleRate` still present in the manifest is read and
/// ignored; block size and bus channels still come from the manifest.
/// Pure so the preference → `-S` flow is testable without spawning.
pub fn with_effective_sample_rate(cfg: &ScsynthConfig, prefs: &AppPreferences) -> ScsynthConfig {
    ScsynthConfig {
        sample_rate: prefs.effective_sample_rate(),
        ..cfg.clone()
    }
}

/// §7.2: the exact scsynth command line. `-o` opens K hardware output
/// channels (the session-computed value, never a hardcoded 2). Pure so the
/// flags are testable without spawning a process.
pub fn scsynth_args(
    cfg: &ScsynthConfig,
    plan: &ChannelPlan,
    port: u16,
    plugins: &Path,
    device: Option<&str>,
) -> Vec<String> {
    let mut args = vec![
        "-i".to_string(),
        plan.input_channels.to_string(),
        "-o".to_string(),
        plan.hardware_output_channels().to_string(),
    ];
    if plan.input_channels == 0 {
        args.extend(["-S".to_string(), cfg.sample_rate.to_string()]);
    }
    // Capture routes negotiate the nominal rate in CoreAudio before boot.
    // Avoid entering upstream's explicit-rate branch if a named device
    // vanishes and the server attempts its default-device fallback.
    args.extend([
        "-z".to_string(),
        cfg.block_size.to_string(),
        "-a".to_string(),
        cfg.audio_bus_channels.to_string(),
        "-u".to_string(),
        port.to_string(),
        "-B".to_string(),
        "127.0.0.1".to_string(),
        "-U".to_string(),
        plugins.to_string_lossy().into_owned(),
    ]);
    if let Some(name) = device {
        args.extend(["-H".to_string(), name.to_string()]);
    }
    args
}

/// The §7.2 launch configuration for one scsynth boot (flags + stdio),
/// unspawned — for callers that supervise the spawn themselves (session
/// start hands it to `SupervisedChild`). stdout/stderr are piped for wiring
/// into the session output tail; stdin is closed so a crashed script can
/// never park scsynth on a terminal. `device` selects the output via -H
/// and must be the device name resolved for the current session.
pub fn scsynth_command(
    binary: &Path,
    cfg: &ScsynthConfig,
    plan: &ChannelPlan,
    port: u16,
    plugins: &Path,
    device: Option<&str>,
) -> Command {
    let mut cmd = Command::new(binary);
    cmd.args(scsynth_args(cfg, plan, port, plugins, device))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    cmd
}

/// Direct boot for opt-in hardware tests; application runs use supervised children.
#[cfg(test)]
pub fn spawn_scsynth(
    binary: &Path,
    cfg: &ScsynthConfig,
    hw_output_channels: u32,
    port: u16,
    plugins: &Path,
    device: Option<&str>,
) -> Result<Child, String> {
    scsynth_command(
        binary,
        cfg,
        &channel_plan(hw_output_channels, hw_output_channels),
        port,
        plugins,
        device,
    )
    .spawn()
    .map_err(|e| format!("Failed to start scsynth: {e}"))
}

/// Issue #92, revised 2026-08-30 after field measurement: the
/// transient-crash gate. The bundled scsynth 3.14.1 rolls the dice on
/// every spawn on macOS 26 — an ObjC runtime corruption race (observed
/// frames: AVAudioSession/objc_initWeak, `_objc_fatalv`, method-cache
/// insert, SCSession symbol interning) that kills the process by signal
/// (SIGTRAP / SIGABRT / SIGSEGV).
///
/// The original #92 gate additionally required ZERO output. Field
/// measurement falsified that premise: on a machine with 12 audio
/// devices, every crashed spawn had already printed the 24-line CoreAudio
/// device list to stdout, and SIGABRT deaths carry the ObjC runtime's own
/// diagnostics ("bad weak table", "Method cache corrupted") on unbuffered
/// stderr — so no real transient crash can ever present zero output, and
/// the retry never fired. The gate is now SIGNAL DEATH alone: every
/// signal-terminated boot is a per-spawn dice roll worth retrying, while
/// the real failures the zero-output clause existed to protect stay
/// excluded — a configuration error (e.g. an output device rejected by
/// `-H`) prints its error and exits CLEANLY (exit code, no signal), and a
/// boot timeout never exits at all. Pure so every shape (signals × exit
/// codes × timeout) is table-testable.
fn is_transient_boot_crash(exit: Option<&ExitStatus>) -> bool {
    matches!(exit, Some(status) if status.signal().is_some())
}

/// Issue #92: how a failed /status boot wait ended. The retry gate needs
/// the failure's shape, not just a display message.
#[derive(Debug)]
pub enum BootWaitFailure {
    /// The child exited during the wait — by exit code or by signal. Only
    /// the signal form can pass the transient-crash gate.
    Exited(ExitStatus),
    /// The child stayed alive but never answered /status in time.
    TimedOut,
    /// The OSC probe itself failed (send/connect error); not retryable.
    Osc(String),
}

impl BootWaitFailure {
    /// The error-page wording — unchanged from the pre-retry behavior.
    pub fn message(&self) -> String {
        match self {
            Self::Exited(status) => {
                format!("Audio engine exited during startup ({status}). See output below.")
            }
            Self::TimedOut => {
                "Audio engine failed to start (scsynth did not answer /status in time).".to_string()
            }
            Self::Osc(e) => e.clone(),
        }
    }
}

/// Issue #92: one failed scsynth boot attempt — the unchanged error-page
/// message, the transient-gate input, and what the dead child printed
/// (the blind spot of the first field diagnosis: a failed boot's output
/// used to be counted and discarded, so no log ever showed what a crashed
/// scsynth said).
#[derive(Debug)]
pub struct BootFailure {
    /// Exact error-page wording (the retry policy must not mask or reword
    /// real failures).
    pub message: String,
    /// The child's exit status when it died during the boot wait; `None`
    /// for a timeout or a failure before/without a child exit.
    pub exit: Option<ExitStatus>,
    /// stdout + stderr lines the dead child left in its pipes (for the
    /// log line's shape description).
    pub output_lines: usize,
    /// The last `CRASH_OUTPUT_TAIL` of those lines — the ObjC runtime's
    /// corruption diagnostics land here, after the device list.
    pub output_tail: Vec<String>,
}

impl BootFailure {
    /// A failure with no child exit to inspect (port/spawn/OSC) — never
    /// transient-retryable.
    pub fn other(message: String) -> Self {
        Self {
            message,
            exit: None,
            output_lines: 0,
            output_tail: Vec::new(),
        }
    }

    /// Issue #92 gate (2026-08-30 revision): signal death.
    pub fn is_transient_crash(&self) -> bool {
        is_transient_boot_crash(self.exit.as_ref())
    }

    /// One-line description for the retry log lines — the crash rate these
    /// capture is the evidence base for the future scsynth binary upgrade
    /// decision (issue #92).
    pub fn describe(&self) -> String {
        let death = match self.exit.as_ref().and_then(|s| s.signal()) {
            Some(signal) => format!("signal {signal}"),
            None if self.exit.is_some() => "exited without a signal".to_string(),
            None => "no exit (timeout)".to_string(),
        };
        format!("{death}, {} output lines", self.output_lines)
    }
}

/// Issue #92: reduces a failed /status wait to the gate's input plus the
/// dead child's output, draining its pipes to EOF. Only an exited
/// (already reaped) child is drained — reading a live child's pipe would
/// block until its next output.
pub fn classify_boot_failure(wait: &BootWaitFailure, child: &mut Child) -> BootFailure {
    let exit = match wait {
        BootWaitFailure::Exited(status) => Some(*status),
        _ => None,
    };
    let (output_lines, output_tail) = if exit.is_some() {
        let lines = drain_output_lines(child);
        let count = lines.len();
        let tail = if count > CRASH_OUTPUT_TAIL {
            lines[count - CRASH_OUTPUT_TAIL..].to_vec()
        } else {
            lines
        };
        (count, tail)
    } else {
        (0, Vec::new())
    };
    BootFailure {
        message: wait.message(),
        exit,
        output_lines,
        output_tail,
    }
}

/// Collects the lines a dead child left in its pipes: both write ends
/// close with the reaped process, so reading runs to EOF after the
/// buffered output (a trailing unterminated chunk still counts as one
/// line). stdout then stderr — cross-stream ordering is unrecoverable,
/// but the tail (stderr diagnostics after the stdout device list) is what
/// matters.
fn drain_output_lines(child: &mut Child) -> Vec<String> {
    fn drain_pipe(pipe: impl std::io::Read, lines: &mut Vec<String>) {
        for line in BufReader::new(pipe).lines() {
            match line {
                Ok(line) => lines.push(line),
                Err(_) => break,
            }
        }
    }
    let mut lines = Vec::new();
    if let Some(pipe) = child.stdout.take() {
        drain_pipe(pipe, &mut lines);
    }
    if let Some(pipe) = child.stderr.take() {
        drain_pipe(pipe, &mut lines);
    }
    lines
}

/// Issue #92: the shared transient-crash retry policy. Runs boot attempts,
/// retrying ONLY the transient signature (signal death — a per-spawn dice
/// roll, so an immediate fresh spawn is the correct recovery) at most
/// `retries` times. Any other failure — and any failure once the retries
/// are spent — surfaces immediately: real errors must reach the error page
/// unmasked. `on_retry` fires on every accepted retry (the logging seam).
/// Session start passes 3 retries (a 53%
/// crash-storm spawn rate leaves ~8% residual after 3 retries).
pub fn boot_with_transient_retries<T>(
    retries: u32,
    retry_delay: Duration,
    mut boot: impl FnMut() -> Result<T, BootFailure>,
    mut on_retry: impl FnMut(&BootFailure),
) -> Result<T, BootFailure> {
    let mut attempt = 0;
    loop {
        if attempt > 0 {
            std::thread::sleep(retry_delay);
        }
        attempt += 1;
        match boot() {
            Ok(booted) => return Ok(booted),
            Err(failure) => {
                if failure.is_transient_crash() && attempt <= retries {
                    on_retry(&failure);
                    continue;
                }
                return Err(failure);
            }
        }
    }
}

// ============================================================================
// Minimal OSC client (UDP, blocking with timeouts)
// ============================================================================

pub struct OscClient {
    socket: UdpSocket,
}

impl OscClient {
    pub fn connect(target: &str) -> Result<Self, String> {
        let socket = UdpSocket::bind("127.0.0.1:0")
            .map_err(|e| format!("Failed to create OSC socket: {e}"))?;
        Self::connect_socket(socket, target, || UdpSocket::bind("127.0.0.1:0"))
    }

    fn connect_socket(
        mut socket: UdpSocket,
        target: &str,
        bind_replacement: impl FnOnce() -> std::io::Result<UdpSocket>,
    ) -> Result<Self, String> {
        socket
            .connect(target)
            .map_err(|e| format!("Failed to connect OSC socket to {target}: {e}"))?;
        let local = socket
            .local_addr()
            .map_err(|e| format!("Failed to read OSC source address: {e}"))?;
        let peer = socket
            .peer_addr()
            .map_err(|e| format!("Failed to read OSC target address: {e}"))?;
        if local == peer {
            // Keep the self-target socket bound until the replacement has
            // its own source port, so allocation cannot select this target.
            let replacement =
                bind_replacement().map_err(|e| format!("Failed to create OSC socket: {e}"))?;
            replacement
                .connect(peer)
                .map_err(|e| format!("Failed to connect OSC socket to {target}: {e}"))?;
            socket = replacement;
        }
        socket
            .set_read_timeout(Some(Duration::from_millis(250)))
            .map_err(|e| format!("Failed to configure OSC socket: {e}"))?;
        Ok(Self { socket })
    }

    pub fn send(&self, msg: OscMessage) -> Result<(), String> {
        self.send_packet(OscPacket::Message(msg))
    }

    fn send_packet(&self, packet: OscPacket) -> Result<(), String> {
        let bytes = rosc::encoder::encode(&packet)
            .map_err(|e| format!("Failed to encode OSC message: {e}"))?;
        self.socket
            .send(&bytes)
            .map_err(|e| format!("Failed to send OSC message: {e}"))?;
        Ok(())
    }

    /// Waits for a message whose address matches `address` (e.g. "/done",
    /// "/synced", "/status.reply"), returning it and ignoring other packets
    /// until timeout.
    fn wait_for_msg(&self, address: &str, timeout: Duration) -> Result<OscMessage, String> {
        let deadline = Instant::now() + timeout;
        let mut buf = [0u8; 8192];
        loop {
            match self.socket.recv(&mut buf) {
                Ok(n) => {
                    if let Ok((_remaining, OscPacket::Message(msg))) =
                        rosc::decoder::decode_udp(&buf[..n])
                    {
                        if msg.addr == address {
                            return Ok(msg);
                        }
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {}
                Err(e) if e.kind() == std::io::ErrorKind::TimedOut => {}
                Err(e) => return Err(format!("OSC receive failed: {e}")),
            }
            if Instant::now() >= deadline {
                return Err(format!("Timed out waiting for {address} from scsynth"));
            }
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    /// Like `wait_for_msg` but discards the payload (presence check only).
    pub(crate) fn wait_for(&self, address: &str, timeout: Duration) -> Result<(), String> {
        self.wait_for_msg(address, timeout).map(|_| ())
    }

    /// This client owns its socket exclusively; discard
    /// replies left by an earlier timed-out poll before issuing a fresh check.
    pub(super) fn check_status(&self, timeout: Duration) -> Result<ScsynthStatus, String> {
        self.socket
            .set_nonblocking(true)
            .map_err(|e| format!("Failed to drain OSC replies: {e}"))?;
        let mut buf = [0; 8192];
        let mut drained = false;
        for _ in 0..32 {
            if self.socket.recv(&mut buf).is_err() {
                drained = true;
                break;
            }
        }
        self.socket
            .set_nonblocking(false)
            .map_err(|e| format!("Failed to restore OSC socket: {e}"))?;
        if !drained {
            return Err("Too many pending OSC replies to confirm a fresh status".into());
        }
        self.send(OscMessage {
            addr: "/status".into(),
            args: vec![],
        })?;
        let reply = self.wait_for_msg("/status.reply", timeout)?;
        use OscType::{Double, Float, Int};
        match reply.args.as_slice() {
            [Int(_), Int(ugens), Int(synths), Int(groups), Int(definitions), Float(average), Float(peak), Double(nominal), Double(actual)]
                if [ugens, synths, groups, definitions]
                    .into_iter()
                    .all(|value| *value >= 0)
                    && average.is_finite()
                    && peak.is_finite()
                    && nominal.is_finite()
                    && *nominal > 0.0
                    && actual.is_finite()
                    && *actual > 0.0 =>
            {
                Ok(ScsynthStatus {
                    average_cpu: *average,
                    peak_cpu: *peak,
                    synths: *synths,
                })
            }
            _ => Err("Invalid /status.reply from scsynth".into()),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum BootReadiness {
    Ready,
    Cancelled,
}

/// §8 step 4: wait until scsynth answers /status (it is fully booted).
/// Fails fast when the process exits during boot (e.g. an output-only
/// device rejected by -H) instead of waiting out the full timeout. The
/// failure carries its shape (issue #92) — exit status vs timeout — so the
/// caller can classify it for the transient-crash gate.
pub(super) fn wait_for_scsynth(
    client: &OscClient,
    child: &mut Child,
    cancelled: impl Fn() -> bool,
) -> Result<BootReadiness, BootWaitFailure> {
    let deadline = Instant::now() + SCSYNTH_BOOT_TIMEOUT;
    loop {
        if cancelled() {
            return Ok(BootReadiness::Cancelled);
        }
        client
            .send(OscMessage {
                addr: "/status".to_string(),
                args: vec![],
            })
            .map_err(BootWaitFailure::Osc)?;
        let ready = client
            .wait_for("/status.reply", Duration::from_millis(500))
            .is_ok();
        if cancelled() {
            return Ok(BootReadiness::Cancelled);
        }
        if ready {
            return Ok(BootReadiness::Ready);
        }
        if let Ok(Some(status)) = child.try_wait() {
            return Err(BootWaitFailure::Exited(status));
        }
        if Instant::now() >= deadline {
            return Err(BootWaitFailure::TimedOut);
        }
    }
}

/// §7.4: (node ID, input bus, hardware output bus) for master instance `i`.
/// Instance `i` reads private bus `B + i` and writes hardware bus `i`.
/// Pure so the mapping and reserved-range invariant are testable.
pub fn master_instance_spec(plan: &ChannelPlan, i: u32) -> (i32, i32, i32) {
    debug_assert!(i < plan.bridged_channels && plan.bridged_channels <= MAX_MASTER_INSTANCES);
    (
        MASTER_NODE_BASE + i as i32,
        (plan.private_bus_start + i) as i32,
        (plan.hardware_output_start + i) as i32,
    )
}

/// §8 steps 8–9 (internal): load the mono pndsMaster SynthDef, create the
/// App master group at the tail of the root group (so it runs after the
/// project's pre-created audio root group), and create K mono instances
/// bridging private bus B+i to hardware bus i. Only returns Ok once the
/// server confirms all K instances exist; on any failure the partial stage
/// is freed before the error propagates (§8: session must fail cleanly).
pub fn create_master_stage(
    client: &OscClient,
    synthdef: &Path,
    plan: &ChannelPlan,
    gain: f32,
) -> Result<(), String> {
    let k = plan.bridged_channels;
    if k == 0 || k > MAX_MASTER_INSTANCES {
        return Err(format!(
            "Master stage needs 1..={MAX_MASTER_INSTANCES} instances, got {k}"
        ));
    }
    let result = create_master_stage_inner(client, synthdef, plan, gain);
    if result.is_err() {
        // Best effort: never leave a partial master stage behind.
        let _ = client.send(OscMessage {
            addr: "/n_free".to_string(),
            args: vec![OscType::Int(MASTER_GROUP_ID)],
        });
    }
    result
}

fn create_master_stage_inner(
    client: &OscClient,
    synthdef: &Path,
    plan: &ChannelPlan,
    gain: f32,
) -> Result<(), String> {
    let k = plan.bridged_channels;
    client.send(OscMessage {
        addr: "/d_load".to_string(),
        args: vec![OscType::String(synthdef.to_string_lossy().to_string())],
    })?;
    client
        .wait_for("/done", OSC_REPLY_TIMEOUT)
        .map_err(|e| format!("Failed to load {}: {e}", synthdef.display()))?;

    // Master group at the tail of the root group (addAction 1, target 0).
    client.send(OscMessage {
        addr: "/g_new".to_string(),
        args: vec![
            OscType::Int(MASTER_GROUP_ID),
            OscType::Int(1),
            OscType::Int(0),
        ],
    })?;

    for i in 0..k {
        let (node_id, in_bus, out_bus) = master_instance_spec(plan, i);
        client.send(OscMessage {
            addr: "/s_new".to_string(),
            args: vec![
                OscType::String(MASTER_SYNTHDEF_NAME.to_string()),
                OscType::Int(node_id),
                // addAction 1 = add to tail of the master group
                OscType::Int(1),
                OscType::Int(MASTER_GROUP_ID),
                OscType::String("in".to_string()),
                OscType::Int(in_bus),
                OscType::String("out".to_string()),
                OscType::Int(out_bus),
                OscType::String("gain".to_string()),
                OscType::Float(gain),
            ],
        })?;
    }

    // /sync confirms the queue was processed; the tree query below confirms
    // every instance actually exists (§8: ready requires all K confirmed).
    client.send(OscMessage {
        addr: "/sync".to_string(),
        args: vec![OscType::Int(1)],
    })?;
    client
        .wait_for("/synced", OSC_REPLY_TIMEOUT)
        .map_err(|e| format!("Master stage creation was not confirmed: {e}"))?;

    let instances = query_group_children(client, MASTER_GROUP_ID)
        .map_err(|e| format!("Master stage verification failed: {e}"))?;
    for i in 0..k {
        let (node_id, _, _) = master_instance_spec(plan, i);
        if !instances.contains(&node_id) {
            return Err(format!(
                "Master instance {i}/{k} (node {node_id}) was not created"
            ));
        }
    }
    log::info!(
        "Master stage ready (group {MASTER_GROUP_ID}, {k} mono instances, bus {}..{} -> hw {}..{}, gain={gain})",
        plan.private_bus_start,
        plan.private_bus_start + k - 1,
        plan.hardware_output_start,
        plan.hardware_output_channels() - 1,
    );
    Ok(())
}

/// Queries a group's direct child node IDs via /g_queryTree.
pub fn query_group_children(client: &OscClient, group_id: i32) -> Result<Vec<i32>, String> {
    client.send(OscMessage {
        addr: "/g_queryTree".to_string(),
        args: vec![OscType::Int(group_id), OscType::Int(0)],
    })?;
    let reply = client.wait_for_msg("/g_queryTree.reply", OSC_REPLY_TIMEOUT)?;
    // Reply layout: [flag, groupID, childCount, ...children]. Accept a
    // flagless form as a fallback (parsing the flagged form as flagless
    // fails cleanly because the "child count" would exceed the arg list).
    let args = reply.args.as_slice();
    let parsed = parse_query_tree(args.get(1..).unwrap_or(&[]))
        .filter(|(id, _)| *id == group_id)
        .or_else(|| parse_query_tree(args).filter(|(id, _)| *id == group_id));
    let (_, children) =
        parsed.ok_or_else(|| format!("Malformed /g_queryTree.reply for group {group_id}"))?;
    Ok(children)
}

/// Parses flat /g_queryTree.reply args into (root id, direct child ids),
/// walking nested subtrees so malformed replies are rejected. Reply layout
/// (flag 0): groups are `(nodeID, childCount, ...children)`; synth leaves
/// are `(nodeID, -1, synthName)`.
fn parse_query_tree(args: &[OscType]) -> Option<(i32, Vec<i32>)> {
    fn walk(args: &[OscType], cursor: &mut usize) -> Option<(i32, Vec<i32>)> {
        let id = match args.get(*cursor) {
            Some(OscType::Int(id)) => *id,
            _ => return None,
        };
        *cursor += 1;
        match args.get(*cursor) {
            // Synth leaf: (nodeID, -1, synthName).
            Some(OscType::Int(-1)) => {
                *cursor += 1;
                match args.get(*cursor) {
                    Some(OscType::String(_)) => *cursor += 1,
                    _ => return None,
                }
                Some((id, Vec::new()))
            }
            // Group node: (nodeID, childCount, ...children).
            Some(OscType::Int(count)) if *count >= 0 => {
                *cursor += 1;
                let count = *count as usize;
                let mut children = Vec::with_capacity(count);
                for _ in 0..count {
                    let (child_id, _) = walk(args, cursor)?;
                    children.push(child_id);
                }
                Some((id, children))
            }
            _ => None,
        }
    }
    let mut cursor = 0;
    walk(args, &mut cursor)
}

/// §7.5: set the master gain on the whole master group with one group
/// /n_set (scsynth applies a group-targeted /n_set to every child synth).
pub fn set_master_gain(client: &OscClient, gain: f32) -> Result<(), String> {
    client.send(OscMessage {
        addr: "/n_set".to_string(),
        args: vec![
            OscType::Int(MASTER_GROUP_ID),
            OscType::String("gain".to_string()),
            OscType::Float(gain),
        ],
    })
}

/// §12: free the entire master group (instances go with it), then quit.
pub fn release_master_and_quit(client: &OscClient) {
    let _ = client.send(OscMessage {
        addr: "/n_free".to_string(),
        args: vec![OscType::Int(MASTER_GROUP_ID)],
    });
    let _ = client.send(OscMessage {
        addr: "/quit".to_string(),
        args: vec![],
    });
}

/// §12: ask scsynth to quit (releasing the master stage first when up).
pub fn quit_scsynth(client: &OscClient, release_master: bool) {
    if release_master {
        release_master_and_quit(client);
    } else {
        let _ = client.send(OscMessage {
            addr: "/quit".to_string(),
            args: vec![],
        });
    }
}

/// §7.5 volume curve: linear in dB. `100% = 0 dB`, `80% = -6 dB`,
/// `0%` = mute. Intermediate values interpolate in dB.
pub fn volume_percent_to_gain(percent: f32) -> f32 {
    let p = percent.clamp(0.0, 100.0);
    if p <= 0.0 {
        return 0.0;
    }
    let db = 30.0 * (p / 100.0 - 1.0);
    10f32.powf(db / 20.0)
}

/// §9: validate an external OSC target in `host:port` form.
pub fn validate_osc_target(target: &str) -> Result<(), String> {
    let (host, port) = target
        .rsplit_once(':')
        .ok_or("OSC target must be host:port (e.g. 127.0.0.1:3333)")?;
    if host.trim().is_empty() {
        return Err("OSC target host must not be empty".to_string());
    }
    if host.chars().any(char::is_whitespace) {
        return Err("OSC target host must not contain whitespace".to_string());
    }
    match port.parse::<u16>() {
        Ok(p) if p > 0 => Ok(()),
        _ => Err("OSC target port must be a number between 1 and 65535".to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::project::session::allocate_udp_port;
    use std::io::Read;

    fn status_reply() -> Vec<u8> {
        rosc::encoder::encode(&OscPacket::Message(OscMessage {
            addr: "/status.reply".into(),
            args: vec![
                OscType::Int(1),
                OscType::Int(120),
                OscType::Int(12),
                OscType::Int(3),
                OscType::Int(9),
                OscType::Float(2.5),
                OscType::Float(5.0),
                OscType::Double(48_000.0),
                OscType::Double(48_000.0),
            ],
        }))
        .unwrap()
    }

    #[test]
    fn osc_client_releases_a_self_target_only_after_binding_its_replacement() {
        // Reproduce the allocator choosing the just-released audio target as
        // the OSC source deterministically, without requiring random reuse.
        let selected = UdpSocket::bind("127.0.0.1:0").unwrap();
        let target = selected.local_addr().unwrap();
        selected.connect(target).unwrap();
        selected
            .set_read_timeout(Some(Duration::from_secs(2)))
            .unwrap();
        selected.send(b"self-loop").unwrap();
        let mut echo = [0; 32];
        let size = selected.recv(&mut echo).unwrap();
        assert_eq!(&echo[..size], b"self-loop");
        let replacement_bound = std::cell::Cell::new(false);
        let client = OscClient::connect_socket(selected, &target.to_string(), || {
            assert!(
                UdpSocket::bind(target).is_err(),
                "the self-target socket must remain held during replacement allocation"
            );
            let replacement = UdpSocket::bind("127.0.0.1:0")?;
            replacement_bound.set(true);
            Ok(replacement)
        })
        .unwrap();
        assert_ne!(client.socket.local_addr().unwrap(), target);
        assert!(replacement_bound.get());
        assert_eq!(client.socket.peer_addr().unwrap(), target);

        // The audio server can now own that exact target, and real OSC goes
        // there instead of being consumed by the client's own UDP socket.
        let server = UdpSocket::bind(target).unwrap();
        server
            .set_read_timeout(Some(Duration::from_secs(2)))
            .unwrap();
        client
            .send(OscMessage {
                addr: "/status".into(),
                args: vec![],
            })
            .unwrap();
        let mut bytes = [0; 128];
        let (size, source) = server.recv_from(&mut bytes).unwrap();
        assert_eq!(source, client.socket.local_addr().unwrap());
        assert_eq!(&bytes[..size], b"/status\0,\0\0\0");
    }

    #[test]
    fn osc_client_preserves_a_different_ipv4_host_even_at_the_same_port() {
        let selected = UdpSocket::bind("127.0.0.1:0").unwrap();
        let source = selected.local_addr().unwrap();
        let target = std::net::SocketAddr::from(([127, 0, 0, 2], source.port()));
        let client = OscClient::connect_socket(selected, &target.to_string(), || {
            panic!("a matching port on another IPv4 host is not a self-target")
        })
        .unwrap();
        assert_eq!(client.socket.local_addr().unwrap(), source);
        assert_eq!(client.socket.peer_addr().unwrap(), target);
    }

    #[test]
    fn check_status_accepts_a_fresh_loopback_scsynth_reply() {
        let server = UdpSocket::bind("127.0.0.1:0").unwrap();
        server
            .set_read_timeout(Some(Duration::from_secs(2)))
            .unwrap();
        let client = OscClient::connect(&server.local_addr().unwrap().to_string()).unwrap();
        let responder = std::thread::spawn(move || {
            let mut bytes = [0; 1024];
            let (size, sender) = server.recv_from(&mut bytes).unwrap();
            let (_, packet) = rosc::decoder::decode_udp(&bytes[..size]).unwrap();
            assert!(
                matches!(packet, OscPacket::Message(message) if message.addr == "/status" && message.args.is_empty())
            );
            server.send_to(&status_reply(), sender).unwrap();
        });
        let status = client.check_status(Duration::from_millis(500)).unwrap();
        assert_eq!(status.average_cpu, 2.5);
        assert_eq!(status.peak_cpu, 5.0);
        assert_eq!(status.synths, 12);
        responder.join().unwrap();
    }

    #[test]
    fn scsynth_boot_discards_a_status_reply_received_after_cancellation() {
        use std::sync::atomic::{AtomicBool, Ordering};

        let server = UdpSocket::bind("127.0.0.1:0").unwrap();
        server
            .set_read_timeout(Some(Duration::from_secs(2)))
            .unwrap();
        let client = OscClient::connect(&server.local_addr().unwrap().to_string()).unwrap();
        let cancelled = AtomicBool::new(false);
        std::thread::scope(|scope| {
            let waiter = scope.spawn(|| {
                let mut child = Command::new("/usr/bin/true").spawn().unwrap();
                child.wait().unwrap();
                wait_for_scsynth(&client, &mut child, || cancelled.load(Ordering::Acquire))
            });
            let mut probe = [0_u8; 128];
            let (size, peer) = server.recv_from(&mut probe).unwrap();
            let (_, OscPacket::Message(message)) =
                rosc::decoder::decode_udp(&probe[..size]).unwrap()
            else {
                panic!("scsynth boot should poll /status");
            };
            assert_eq!(message.addr, "/status");
            cancelled.store(true, Ordering::Release);
            server.send_to(&status_reply(), peer).unwrap();
            assert_eq!(waiter.join().unwrap().unwrap(), BootReadiness::Cancelled);
        });
    }

    #[test]
    fn check_status_does_not_reuse_a_reply_queued_after_the_previous_timeout() {
        let server = UdpSocket::bind("127.0.0.1:0").unwrap();
        server
            .set_read_timeout(Some(Duration::from_secs(2)))
            .unwrap();
        let client = OscClient::connect(&server.local_addr().unwrap().to_string()).unwrap();
        client
            .socket
            .set_read_timeout(Some(Duration::from_millis(10)))
            .unwrap();
        assert!(client
            .check_status(Duration::from_millis(40))
            .unwrap_err()
            .contains("Timed out waiting for /status.reply"));
        let mut bytes = [0; 1024];
        let (size, sender) = server.recv_from(&mut bytes).unwrap();
        let (_, packet) = rosc::decoder::decode_udp(&bytes[..size]).unwrap();
        assert!(matches!(packet, OscPacket::Message(message) if message.addr == "/status"));
        server.send_to(&status_reply(), sender).unwrap();
        // Peek confirms that the old reply has actually arrived without
        // consuming it. The next probe receives no fresh server reply.
        client.socket.peek(&mut bytes).unwrap();
        assert!(client
            .check_status(Duration::from_millis(40))
            .unwrap_err()
            .contains("Timed out waiting for /status.reply"));
        let (size, _) = server.recv_from(&mut bytes).unwrap();
        let (_, packet) = rosc::decoder::decode_udp(&bytes[..size]).unwrap();
        assert!(matches!(packet, OscPacket::Message(message) if message.addr == "/status"));
    }

    #[test]
    fn check_status_rejects_an_empty_status_reply() {
        let server = UdpSocket::bind("127.0.0.1:0").unwrap();
        server
            .set_read_timeout(Some(Duration::from_secs(2)))
            .unwrap();
        let client = OscClient::connect(&server.local_addr().unwrap().to_string()).unwrap();
        let responder = std::thread::spawn(move || {
            let mut bytes = [0; 1024];
            let (_, sender) = server.recv_from(&mut bytes).unwrap();
            let invalid = rosc::encoder::encode(&OscPacket::Message(OscMessage {
                addr: "/status.reply".into(),
                args: vec![],
            }))
            .unwrap();
            server.send_to(&invalid, sender).unwrap();
        });
        assert_eq!(
            client.check_status(Duration::from_millis(500)).unwrap_err(),
            "Invalid /status.reply from scsynth"
        );
        responder.join().unwrap();
    }

    #[test]
    fn osc_target_validation() {
        assert!(validate_osc_target("127.0.0.1:3333").is_ok());
        assert!(validate_osc_target("192.168.1.20:57120").is_ok());
        assert!(validate_osc_target("localhost:9000").is_ok());
        assert!(validate_osc_target("127.0.0.1").is_err());
        assert!(validate_osc_target("127.0.0.1:").is_err());
        assert!(validate_osc_target(":3333").is_err());
        assert!(validate_osc_target("127.0.0.1:0").is_err());
        assert!(validate_osc_target("127.0.0.1:70000").is_err());
        assert!(validate_osc_target("my host:3333").is_err());
        assert!(validate_osc_target("127.0.0.1:abc").is_err());
    }

    #[test]
    fn volume_curve_matches_contract() {
        // 100% = 0 dB → gain 1.0
        assert!((volume_percent_to_gain(100.0) - 1.0).abs() < 1e-6);
        // 80% = -6 dB → gain ≈ 0.501
        assert!((volume_percent_to_gain(80.0) - 0.501_187_2).abs() < 1e-4);
        // 0% = mute
        assert_eq!(volume_percent_to_gain(0.0), 0.0);
        // Clamping
        assert_eq!(volume_percent_to_gain(-10.0), 0.0);
        assert!((volume_percent_to_gain(150.0) - 1.0).abs() < 1e-6);
    }

    #[test]
    fn channel_plan_computes_n_h_k_b() {
        // Full bridge: 16ch project on a 16ch device.
        let plan = channel_plan(16, 16);
        assert_eq!(plan.project_channels, 16);
        assert_eq!(plan.device_channels, 16);
        assert_eq!(plan.bridged_channels, 16);
        assert_eq!(plan.private_bus_start, 16);
        // Channel-poor device: 16ch project on a 2ch device bridges only 2.
        let plan = channel_plan(16, 2);
        assert_eq!(plan.bridged_channels, 2);
        assert_eq!(plan.private_bus_start, 2);
        // Device with headroom: stereo project on an 8ch device.
        let plan = channel_plan(2, 8);
        assert_eq!(plan.bridged_channels, 2);
        assert_eq!(plan.private_bus_start, 2);
        // Mono project.
        let plan = channel_plan(1, 2);
        assert_eq!(plan.bridged_channels, 1);
        assert_eq!(plan.private_bus_start, 1);
    }

    #[test]
    fn direct_engine_route_requires_a_unique_device_name() {
        let name = "USB Interface";
        assert!(check_engine_device_name(name, [name, "Built-in"].into_iter()).is_ok());
        assert_eq!(
            check_engine_device_name(name, [name, "Built-in", name].into_iter()).unwrap_err(),
            "audio.errors.duplicateDeviceName: USB Interface"
        );
        assert_eq!(
            check_engine_device_name(name, ["Built-in"].into_iter()).unwrap_err(),
            "audio.errors.outputUnavailable: USB Interface"
        );
    }

    #[test]
    fn resolve_output_rejects_ambiguous_saved_name_and_accepts_uid() {
        let list = AudioDeviceCapabilities {
            sample_rate: 48_000,
            devices: vec![
                AudioOutputDevice {
                    uid: Some("first".into()),
                    name: "USB Interface".into(),
                    is_default: true,
                    max_output_channels: 2,
                },
                AudioOutputDevice {
                    uid: Some("second".into()),
                    name: "USB Interface".into(),
                    is_default: false,
                    max_output_channels: 4,
                },
            ],
        };
        let name = Some("USB Interface");
        assert_eq!(
            resolve_output(&list, name, None).err().as_deref(),
            Some("audio.errors.duplicateDeviceName: USB Interface")
        );
        let selected = resolve_output(&list, name, Some("second")).unwrap();
        assert_eq!(selected.uid.as_deref(), Some("second"));
        assert_eq!(selected.channels, 4);
    }

    #[test]
    fn resolve_in_list_picks_selected_or_default_device() {
        let list = AudioDeviceCapabilities {
            sample_rate: 48_000,
            devices: vec![
                AudioOutputDevice {
                    uid: None,
                    name: "Built-in".to_string(),
                    is_default: true,
                    max_output_channels: 2,
                },
                AudioOutputDevice {
                    uid: None,
                    name: "Interface".to_string(),
                    is_default: false,
                    max_output_channels: 16,
                },
                AudioOutputDevice {
                    uid: None,
                    name: "Muted".to_string(),
                    is_default: false,
                    max_output_channels: 0,
                },
            ],
        };
        assert_eq!(resolve_in_list(&list, None).unwrap().channels, 2);
        let cap = resolve_in_list(&list, Some("Interface")).unwrap();
        assert_eq!(cap.channels, 16);
        assert_eq!(cap.name, "Interface");
        // Unknown device and zero-channel device are diagnosable errors.
        assert!(resolve_in_list(&list, Some("Missing")).is_err());
        assert!(resolve_in_list(&list, Some("Muted")).is_err());
    }

    #[test]
    fn refresh_replaces_cached_default_and_removed_device_before_start_resolution() {
        let capabilities = |name: &str, channels| AudioDeviceCapabilities {
            sample_rate: 48_000,
            devices: vec![AudioOutputDevice {
                uid: None,
                name: name.into(),
                is_default: true,
                max_output_channels: channels,
            }],
        };
        let cache = std::sync::Mutex::new(Some((48_000, capabilities("Old default", 16))));
        let cached = output_devices_with(&cache, 48_000, false, |_| {
            panic!("unchanged preflight may reuse the cache")
        })
        .unwrap();
        assert_eq!(resolve_in_list(&cached, None).unwrap().name, "Old default");

        let fresh = output_devices_with(&cache, 48_000, true, |sample_rate| {
            assert_eq!(sample_rate, 48_000);
            Ok(capabilities("Current default", 2))
        })
        .unwrap();
        assert!(resolve_in_list(&fresh, Some("Old default")).is_err());
        let current = resolve_in_list(&fresh, None).unwrap();
        assert_eq!(current.name, "Current default");
        assert_eq!(current.channels, 2);
        let next = output_devices_with(&cache, 48_000, false, |_| {
            panic!("preflight should now see the refreshed facts")
        })
        .unwrap();
        assert_eq!(
            resolve_in_list(&next, None).unwrap().name,
            "Current default"
        );

        assert!(output_devices_with(&cache, 48_000, true, |_| {
            Err("CoreAudio unavailable".into())
        })
        .is_err());
        let recovered = output_devices_with(&cache, 48_000, false, |_| {
            Ok(capabilities("Reconnected default", 8))
        })
        .unwrap();
        assert_eq!(resolve_in_list(&recovered, None).unwrap().channels, 8);
    }

    #[test]
    fn sample_rate_filters_configs_and_takes_max_channels() {
        // (min rate, max rate, channels) per supported config range.
        let ranges = [
            (44_100, 44_100, 2u16), // 2ch at 44.1k only
            (48_000, 96_000, 16),   // 16ch across 48k–96k
            (48_000, 48_000, 8),    // a second 48k config with fewer channels
        ];
        assert_eq!(select_max_channels(ranges, 48_000), 16);
        assert_eq!(select_max_channels(ranges, 44_100), 2);
        // Unsupported sample rate → 0 usable channels (diagnosable upstream).
        assert_eq!(select_max_channels(ranges, 22_050), 0);
        // No configs at all → 0.
        assert_eq!(select_max_channels([], 48_000), 0);
    }

    /// Issue #21: the offered rates are the standard list intersected with
    /// the devices' continuous ranges — unioned across devices, deduplicated
    /// and ascending by construction.
    #[test]
    fn supported_standard_rates_union_devices() {
        // Two devices with different coverage overlap at 44.1k and 48k.
        let rates = supported_standard_rates([(8_000, 48_000), (44_100, 96_000)]).unwrap();
        assert_eq!(rates, vec![44_100, 48_000, 88_200, 96_000]);
        // A single narrow device yields only the rates it covers.
        assert_eq!(
            supported_standard_rates([(44_100, 48_000)]).unwrap(),
            vec![44_100, 48_000]
        );
        // Range bounds are inclusive.
        assert_eq!(
            supported_standard_rates([(48_000, 88_200)]).unwrap(),
            vec![48_000, 88_200]
        );
        // No device covers any standard rate (or no devices at all) → None,
        // the caller's cue to fall back to the full standard list.
        assert_eq!(supported_standard_rates([(8_000, 22_050)]), None);
        assert_eq!(supported_standard_rates([]), None);
    }

    /// Issue #21: whatever the hardware says, the offered list is always a
    /// non-empty, ascending, deduplicated subset of the standard rates
    /// (enumeration failure degrades to the full standard list).
    #[test]
    fn supported_sample_rates_is_sorted_standard_subset() {
        let rates = supported_sample_rates();
        assert!(!rates.is_empty());
        assert!(rates.windows(2).all(|w| w[0] < w[1]));
        assert!(rates
            .iter()
            .all(|rate| STANDARD_SAMPLE_RATES.contains(rate)));
    }

    #[test]
    fn scsynth_args_use_session_output_channel_count() {
        let cfg = ScsynthConfig {
            sample_rate: 48000,
            block_size: 64,
            audio_bus_channels: 128,
        };
        let args = scsynth_args(
            &cfg,
            &channel_plan(16, 16),
            57110,
            Path::new("/plugins"),
            Some("My Device"),
        );
        let value_after = |flag: &str| {
            let pos = args.iter().position(|a| a == flag).unwrap();
            args[pos + 1].clone()
        };
        assert_eq!(value_after("-o"), "16");
        assert_eq!(value_after("-i"), "0");
        assert_eq!(value_after("-S"), "48000");
        assert_eq!(value_after("-z"), "64");
        assert_eq!(value_after("-a"), "128");
        assert_eq!(value_after("-u"), "57110");
        assert_eq!(value_after("-B"), "127.0.0.1");
        assert_eq!(value_after("-U"), "/plugins");
        assert_eq!(value_after("-H"), "My Device");
        // No device → no -H flag at all.
        let args = scsynth_args(
            &cfg,
            &channel_plan(2, 2),
            57110,
            Path::new("/plugins"),
            None,
        );
        assert!(!args.iter().any(|a| a == "-H"));
    }

    /// Issue #100: every real spawn carries `-H` with the session's
    /// resolved device name — the saved preference or the resolved system
    /// default — so scsynth never takes its own default-device resolution
    /// path (the #99 ObjC race: default path 47% crash, explicit name 0%).
    /// Table-driven over both provenances: whichever way the name was
    /// obtained, it must ride -H.
    #[test]
    fn scsynth_args_pass_resolved_device_name_via_h() {
        let cfg = ScsynthConfig {
            sample_rate: 48000,
            block_size: 64,
            audio_bus_channels: 128,
        };
        for name in ["Saved Preference", "Resolved System Default"] {
            let args = scsynth_args(
                &cfg,
                &channel_plan(2, 2),
                57110,
                Path::new("/plugins"),
                Some(name),
            );
            let pos = args
                .iter()
                .position(|a| a == "-H")
                .unwrap_or_else(|| panic!("device \"{name}\" produced no -H"));
            assert_eq!(args[pos + 1], name);
        }
    }

    /// Issue #20: `-S` carries the App's effective sample rate — the global
    /// preference when set, 48000 when unset — never a legacy manifest
    /// rate that is still present. Block size and bus channels stay from
    /// the manifest.
    #[test]
    fn scsynth_args_use_effective_sample_rate() {
        let manifest_cfg = ScsynthConfig {
            sample_rate: 44_100,
            block_size: 512,
            audio_bus_channels: 128,
        };
        let s_flag = |prefs: &AppPreferences| {
            let cfg = with_effective_sample_rate(&manifest_cfg, prefs);
            let args = scsynth_args(
                &cfg,
                &channel_plan(2, 2),
                57110,
                Path::new("/plugins"),
                None,
            );
            let pos = args.iter().position(|a| a == "-S").unwrap();
            (args[pos + 1].clone(), args)
        };

        // (a) a set preference is the effective rate.
        let prefs = AppPreferences {
            sample_rate: Some(96_000),
            ..Default::default()
        };
        let (s, args) = s_flag(&prefs);
        assert_eq!(s, "96000");
        // Manifest-declared fields pass through untouched.
        let z = args.iter().position(|a| a == "-z").unwrap();
        assert_eq!(args[z + 1], "512");

        // (b) unset → 48000, not the manifest rate.
        let (s, _) = s_flag(&AppPreferences::default());
        assert_eq!(s, "48000");

        // (c) a preference that differs from the manifest rate still wins.
        let prefs = AppPreferences {
            sample_rate: Some(48_000),
            ..Default::default()
        };
        let (s, _) = s_flag(&prefs);
        assert_eq!(s, "48000");
    }

    /// Issue #92: exit statuses synthesized like waitpid's raw values.
    fn signaled(signal: i32) -> ExitStatus {
        use std::os::unix::process::ExitStatusExt;
        ExitStatus::from_raw(signal)
    }

    fn exited_with(code: i32) -> ExitStatus {
        use std::os::unix::process::ExitStatusExt;
        ExitStatus::from_raw(code << 8)
    }

    fn transient_failure(signal: i32) -> BootFailure {
        BootFailure {
            message: format!("Audio engine exited during startup (signal: {signal})."),
            exit: Some(signaled(signal)),
            output_lines: 0,
            output_tail: Vec::new(),
        }
    }

    /// A signal death that already printed (the 2026-08-30 field shape:
    /// CoreAudio device list on stdout, ObjC runtime diagnostics on
    /// stderr) — the first gate version rejected this as a real failure
    /// and the retry never fired.
    fn printing_transient_failure(signal: i32) -> BootFailure {
        BootFailure {
            message: format!("Audio engine exited during startup (signal: {signal})."),
            exit: Some(signaled(signal)),
            output_lines: 24,
            output_tail: vec!["objc[1]: Method cache corrupted.".to_string()],
        }
    }

    /// Issue #92 (2026-08-30 revision): the gate accepts ANY signal death —
    /// clean exits and timeouts stay excluded. Table-driven across the
    /// observed crash flavors and the real-failure shapes.
    #[test]
    fn transient_crash_gate_accepts_signal_deaths_regardless_of_output() {
        // Signal deaths → retryable, with or without output (field
        // measurement: real crashes carry the CoreAudio device list and
        // ObjC runtime diagnostics, so "zero output" never happens).
        for signal in [5, 6, 10, 11, 9] {
            assert!(
                is_transient_boot_crash(Some(&signaled(signal))),
                "signal {signal} death must be retryable"
            );
        }
        // Clean exits are NOT signal deaths — a configuration error (e.g. a
        // device rejected by -H) prints its error and exits with a code.
        assert!(!is_transient_boot_crash(Some(&exited_with(1))));
        assert!(!is_transient_boot_crash(Some(&exited_with(0))));
        // A boot timeout (the child never exited during the wait) is a real
        // failure.
        assert!(!is_transient_boot_crash(None));
        // The field-shaped failure (signal + output) passes through
        // BootFailure too.
        assert!(printing_transient_failure(6).is_transient_crash());
        assert!(transient_failure(5).is_transient_crash());
        assert!(!BootFailure::other("Failed to start scsynth".into()).is_transient_crash());
    }

    /// Issue #92 product decision: 3 retries for the session start —
    /// measured at a 53% per-spawn crash rate, one retry
    /// leaves ~28% back-to-back failures, three leave ~8%.
    #[test]
    fn session_transient_retry_budget_matches_the_field_revision() {
        assert_eq!(SESSION_BOOT_TRANSIENT_RETRIES, 3);
    }

    /// Issue #92 (2026-08-30 revision): classify_boot_failure counts what
    /// the dead child printed AND keeps its last words — the ObjC runtime's
    /// corruption diagnostics land at the end of the output and are the
    /// diagnosis that the first field investigation never had.
    #[test]
    fn classify_boot_failure_keeps_the_dead_childs_last_words() {
        use std::process::Command;

        // Killed by a signal before printing anything → transient, empty tail.
        let mut silent = Command::new("/bin/sh")
            .arg("-c")
            .arg("kill -9 $$")
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let status = silent.wait().unwrap();
        let failure = classify_boot_failure(&BootWaitFailure::Exited(status), &mut silent);
        assert_eq!(failure.exit, Some(status));
        assert_eq!(failure.output_lines, 0);
        assert!(failure.output_tail.is_empty());
        assert!(failure.is_transient_crash());
        assert_eq!(
            failure.message,
            format!("Audio engine exited during startup ({status}). See output below.")
        );

        // The field shape: device list on stdout, runtime diagnostic at the
        // end of stderr → counted, tail keeps the LAST CRASH_OUTPUT_TAIL
        // lines, still transient (signal death).
        let mut chatty = Command::new("/bin/sh")
            .arg("-c")
            .arg("seq 1 12; echo 'objc[1]: bad weak table' >&2; kill -9 $$")
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let status = chatty.wait().unwrap();
        let failure = classify_boot_failure(&BootWaitFailure::Exited(status), &mut chatty);
        assert_eq!(failure.output_lines, 13);
        assert_eq!(failure.output_tail.len(), CRASH_OUTPUT_TAIL);
        assert_eq!(
            failure.output_tail.last().unwrap(),
            "objc[1]: bad weak table"
        );
        assert!(failure.is_transient_crash(), "signal death stays retryable");

        // A timeout is classified without touching the (live) child's pipes.
        let mut live = Command::new("sleep").arg("30").spawn().unwrap();
        let failure = classify_boot_failure(&BootWaitFailure::TimedOut, &mut live);
        assert_eq!(failure.exit, None);
        assert_eq!(failure.output_lines, 0);
        assert!(!failure.is_transient_crash());
        let _ = live.kill();
        let _ = live.wait();
    }

    /// Issue #92: the retry runner retries ONLY the transient signature,
    /// at most `retries` times, and otherwise surfaces the failure
    /// unchanged. Injection-based — no real scsynth involved.
    #[test]
    fn retry_runner_retries_a_transient_crash_then_succeeds() {
        let calls = std::cell::Cell::new(0u32);
        let retries = std::cell::Cell::new(0u32);
        let result = boot_with_transient_retries(
            SESSION_BOOT_TRANSIENT_RETRIES,
            Duration::ZERO,
            || {
                calls.set(calls.get() + 1);
                if calls.get() == 1 {
                    Err(transient_failure(5))
                } else {
                    Ok("booted")
                }
            },
            |_| retries.set(retries.get() + 1),
        );
        assert_eq!(result.unwrap(), "booted");
        assert_eq!(calls.get(), 2, "one attempt then the retry");
        assert_eq!(retries.get(), 1);
    }

    #[test]
    fn retry_runner_does_not_retry_a_timeout() {
        let calls = std::cell::Cell::new(0u32);
        let result: Result<(), BootFailure> = boot_with_transient_retries(
            SESSION_BOOT_TRANSIENT_RETRIES,
            Duration::ZERO,
            || {
                calls.set(calls.get() + 1);
                Err(BootFailure::other(
                    "Audio engine failed to start (scsynth did not answer /status in time)."
                        .to_string(),
                ))
            },
            |_| panic!("a timeout must not be retried"),
        );
        assert_eq!(calls.get(), 1);
        assert_eq!(
            result.unwrap_err().message,
            "Audio engine failed to start (scsynth did not answer /status in time)."
        );
    }

    /// 2026-08-30 field regression: a signal death THAT PRINTED must be
    /// retried — the first gate version rejected exactly this shape (every
    /// real crash on the measured machine carried output), so the retry
    /// never fired in production.
    #[test]
    fn retry_runner_retries_a_signal_death_that_printed() {
        let calls = std::cell::Cell::new(0u32);
        let result = boot_with_transient_retries(
            SESSION_BOOT_TRANSIENT_RETRIES,
            Duration::ZERO,
            || {
                calls.set(calls.get() + 1);
                if calls.get() == 1 {
                    Err(printing_transient_failure(6))
                } else {
                    Ok("booted")
                }
            },
            |_| {},
        );
        assert_eq!(result.unwrap(), "booted");
        assert_eq!(calls.get(), 2);
    }

    /// A clean-exit failure (configuration error, e.g. a `-H` device
    /// rejection: prints its error, exits with a code) is NOT retried.
    #[test]
    fn retry_runner_does_not_retry_a_clean_exit() {
        let calls = std::cell::Cell::new(0u32);
        let result: Result<(), BootFailure> = boot_with_transient_retries(
            SESSION_BOOT_TRANSIENT_RETRIES,
            Duration::ZERO,
            || {
                calls.set(calls.get() + 1);
                Err(BootFailure {
                    message: "Audio engine exited during startup (exit status: 1).".to_string(),
                    exit: Some(exited_with(1)),
                    output_lines: 3,
                    output_tail: vec!["requested device not found".to_string()],
                })
            },
            |_| panic!("a clean exit must not be retried"),
        );
        assert_eq!(calls.get(), 1);
        assert!(!result.unwrap_err().is_transient_crash());
    }

    #[test]
    fn retry_runner_surfaces_the_error_when_the_retry_also_crashes() {
        let calls = std::cell::Cell::new(0u32);
        let result: Result<(), BootFailure> = boot_with_transient_retries(
            SESSION_BOOT_TRANSIENT_RETRIES,
            Duration::ZERO,
            || {
                calls.set(calls.get() + 1);
                Err(transient_failure(6))
            },
            |_| {},
        );
        assert_eq!(
            calls.get(),
            1 + SESSION_BOOT_TRANSIENT_RETRIES,
            "the full retry budget is spent before the error surfaces"
        );
        let failure = result.unwrap_err();
        assert!(failure.is_transient_crash());
        assert_eq!(
            failure.message,
            "Audio engine exited during startup (signal: 6)."
        );
    }

    #[test]
    fn master_instances_map_private_bus_to_hardware_bus() {
        // K = B = 2 (stereo device): instance 0 reads bus 2 -> hw 0, etc.
        assert_eq!(
            master_instance_spec(&channel_plan(2, 2), 0),
            (MASTER_NODE_BASE, 2, 0)
        );
        assert_eq!(
            master_instance_spec(&channel_plan(2, 2), 1),
            (MASTER_NODE_BASE + 1, 3, 1)
        );
        // K = B = 16 (multichannel device).
        assert_eq!(
            master_instance_spec(&channel_plan(16, 16), 15),
            (MASTER_NODE_BASE + 15, 31, 15)
        );
    }

    #[test]
    // The bounds below are deliberately against constants (documentation
    // the compiler cannot check); newer clippy denies that by default.
    #[allow(clippy::assertions_on_constants, clippy::absurd_extreme_comparisons)]
    fn master_node_ids_stay_inside_the_reserved_range() {
        assert!(RESERVED_NODE_ID_MIN >= 2_147_480_000);
        assert!(MASTER_GROUP_ID == RESERVED_NODE_ID_MIN);
        let (last_id, _, _) = master_instance_spec(
            &ChannelPlan {
                private_bus_start: 0,
                ..channel_plan(MAX_MASTER_INSTANCES, MAX_MASTER_INSTANCES)
            },
            MAX_MASTER_INSTANCES - 1,
        );
        assert!(last_id <= RESERVED_NODE_ID_MAX);
        assert!(MASTER_GROUP_ID < MASTER_NODE_BASE);
    }

    /// End-to-end against the real bundled scsynth: boot → project group →
    /// master stage → ordering → group gain → release → quit. Skipped when
    /// the sidecar or the synthdef artifact has not been fetched/built yet.
    #[test]
    fn scsynth_internal_lifecycle() {
        let (Ok(binary), Ok(synthdef), Ok(plugins)) =
            (scsynth_binary_path(), master_synthdef_path(), plugins_dir())
        else {
            eprintln!("skipping: scsynth binary, synthdef, or plugins missing");
            return;
        };

        // A 16-channel project on whatever hardware is present: K = min(16, H).
        // Prefer a stable virtual device (BlackHole) when one exists — the
        // system default can be an unreliable network/display device whose
        // CoreAudio init stalls scsynth. The default is the fallback.
        let sample_rate = 48_000;
        let attempts: Vec<Option<String>> = {
            let mut v = Vec::new();
            if let Ok(list) = list_output_devices(sample_rate) {
                for name in ["BlackHole 16ch", "BlackHole 2ch", "BlackHole 64ch"] {
                    if list.devices.iter().any(|d| d.name == name) {
                        v.push(Some(name.to_string()));
                    }
                }
            }
            v.push(None);
            v
        };

        let (mut child, client, k, b) = {
            let mut last_err = None;
            let mut booted = None;
            'outer: for device in &attempts {
                for _ in 0..3 {
                    let cap = match list_output_devices(sample_rate)
                        .ok()
                        .and_then(|list| resolve_in_list(&list, device.as_deref()).ok())
                    {
                        Some(c) => c,
                        None => {
                            last_err = Some(format!(
                                "no usable capability for device {device:?} at {sample_rate} Hz"
                            ));
                            continue;
                        }
                    };
                    let k = 16u32.min(cap.channels);
                    let port = allocate_udp_port().unwrap();
                    let mut c = spawn_scsynth(
                        &binary,
                        &ScsynthConfig {
                            sample_rate,
                            block_size: 64,
                            audio_bus_channels: 128,
                        },
                        k,
                        port,
                        &plugins,
                        device.as_deref(),
                    )
                    .unwrap();

                    // Drain scsynth output so it cannot block on a full pipe.
                    let mut stdout = c.stdout.take().unwrap();
                    std::thread::spawn(move || {
                        let mut buf = [0u8; 1024];
                        while stdout.read(&mut buf).is_ok_and(|n| n > 0) {}
                    });
                    let mut stderr = c.stderr.take().unwrap();
                    std::thread::spawn(move || {
                        let mut buf = [0u8; 1024];
                        while stderr.read(&mut buf).is_ok_and(|n| n > 0) {}
                    });

                    let client = OscClient::connect(&format!("127.0.0.1:{port}")).unwrap();
                    match wait_for_scsynth(&client, &mut c, || false) {
                        Ok(BootReadiness::Ready) => {
                            booted = Some((c, client, k, k));
                            break 'outer;
                        }
                        Err(e) => {
                            last_err = Some(e.message());
                            let pid = c.id();
                            let _ = Command::new("/bin/kill").arg(pid.to_string()).status();
                            let _ = c.wait();
                        }
                        Ok(BootReadiness::Cancelled) => unreachable!("fixture did not cancel"),
                    }
                }
            }
            match booted {
                Some(v) => v,
                None => panic!("scsynth should boot and answer /status: {last_err:?}"),
            }
        };

        // The whole scenario runs in a nested scope so that any panic or
        // failure leaves NO scsynth behind: the guard's Drop always quits
        // (and kills) the booted instance before the process is reaped.
        let outcome = std::panic::catch_unwind(|| {
            // The project creates its audio root group BEFORE reporting
            // ready (contract §7.4), i.e. before the App creates the master
            // stage.
            client
                .send(OscMessage {
                    addr: "/g_new".to_string(),
                    args: vec![OscType::Int(1000), OscType::Int(0), OscType::Int(0)],
                })
                .unwrap();

            let plan = ChannelPlan {
                private_bus_start: b,
                ..channel_plan(k, k)
            };
            create_master_stage(&client, &synthdef, &plan, 0.5)
                .expect("master stage should be created");

            // All K instances confirmed in the master group.
            let instances = query_group_children(&client, MASTER_GROUP_ID).unwrap();
            assert_eq!(instances.len(), k as usize);
            for i in 0..k {
                let (node_id, _, _) = master_instance_spec(&plan, i);
                assert!(instances.contains(&node_id), "missing instance {i}");
            }

            // §7.4: the master group runs after the project group.
            let root_children = query_group_children(&client, 0).unwrap();
            assert_eq!(root_children.last(), Some(&MASTER_GROUP_ID));
            assert!(root_children.contains(&1000));

            // A dynamic synth the project creates inside its existing group
            // after ready still executes before the master stage. The
            // bundled scsynth has no built-in "default" SynthDef, so reuse
            // the loaded pndsMaster; in/out point at empty high buses so
            // the node is silent.
            client
                .send(OscMessage {
                    addr: "/s_new".to_string(),
                    args: vec![
                        OscType::String(MASTER_SYNTHDEF_NAME.to_string()),
                        OscType::Int(1001),
                        OscType::Int(1),
                        OscType::Int(1000),
                        OscType::String("in".to_string()),
                        OscType::Int(101),
                        OscType::String("out".to_string()),
                        OscType::Int(100),
                        OscType::String("gain".to_string()),
                        OscType::Float(0.0),
                    ],
                })
                .unwrap();
            client
                .send(OscMessage {
                    addr: "/sync".to_string(),
                    args: vec![OscType::Int(2)],
                })
                .unwrap();
            client.wait_for("/synced", OSC_REPLY_TIMEOUT).unwrap();
            let root_children = query_group_children(&client, 0).unwrap();
            assert_eq!(root_children.last(), Some(&MASTER_GROUP_ID));
            assert!(query_group_children(&client, 1000).unwrap().contains(&1001));

            // §7.5: one group /n_set updates every instance's gain.
            set_master_gain(&client, 0.25).unwrap();
            std::thread::sleep(Duration::from_millis(100));
            client
                .send(OscMessage {
                    addr: "/s_get".to_string(),
                    args: vec![
                        OscType::Int(MASTER_NODE_BASE),
                        OscType::String("gain".to_string()),
                    ],
                })
                .unwrap();
            // /s_get replies on /n_set (not /n_set.info) in SC 3.14.
            let reply = client.wait_for_msg("/n_set", OSC_REPLY_TIMEOUT).unwrap();
            let gain = reply.args.iter().find_map(|a| match a {
                OscType::Float(g) => Some(*g),
                _ => None,
            });
            assert!((gain.unwrap() - 0.25).abs() < 1e-6, "gain reply: {gain:?}");

            // §12: freeing the master group removes it and all instances.
            client
                .send(OscMessage {
                    addr: "/n_free".to_string(),
                    args: vec![OscType::Int(MASTER_GROUP_ID)],
                })
                .unwrap();
            std::thread::sleep(Duration::from_millis(100));
            let root_children = query_group_children(&client, 0).unwrap();
            assert!(!root_children.contains(&MASTER_GROUP_ID));
        });
        // Any panic above must not leak scsynth: force-quit it before the
        // panic propagates, then surface the original failure.
        if let Err(failure) = outcome {
            let pid = child.id();
            let _ = Command::new("/bin/kill").arg(pid.to_string()).status();
            let _ = child.wait();
            std::panic::resume_unwind(failure);
        }

        // §12: quit politely, then verify the process is actually gone.
        // A CoreAudio stall can hang /quit; force-kill after the grace
        // window so a hung engine can never leak out of this test.
        release_master_and_quit(&client);
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            if let Ok(Some(_)) = child.try_wait() {
                break;
            }
            if Instant::now() >= deadline {
                let pid = child.id();
                let _ = Command::new("/bin/kill").arg(pid.to_string()).status();
                let _ = child.wait();
                break;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        assert!(child.try_wait().unwrap().is_some());
    }
}
