//! PNDS project `manifest.json` parsing and validation.
//!
//! Implements the schemaVersion 1/2 contract from
//! `docs/zh-CN/reference/manifest.md`. All user-facing error strings are
//! English (the V1 UI is English-only).

use serde::{Deserialize, Serialize};
use serde_json::Value;
use specta::Type;
use std::path::{Component, Path, PathBuf};

/// Audio mode names defined by the runtime contract (§6).
const VALID_MODES: [&str; 3] = ["internal", "external", "none"];

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct Manifest {
    /// Exact App-provided libraries. Schema 2 advertises this required Host capability.
    #[serde(skip_serializing_if = "Vec::is_empty", default)]
    #[specta(optional)]
    pub shared_libraries: Vec<SharedLibraryReference>,
    pub schema_version: u32,
    pub id: String,
    pub name: String,
    pub version: String,
    pub description: Option<String>,
    pub score_server: ScoreServer,
    pub audio: AudioConfig,
    /// v1.4.0 (issue #58): the work declares cross-internet (telematic)
    /// performance capability. Gates the App's hub-variable injection and
    /// the「设置节点」start gate — carries no hub configuration itself.
    /// Lenient by contract (manifest.md): only an explicit `true` declares;
    /// absent, `null`, `false` and non-boolean values all read as
    /// undeclared and never fail validation.
    #[serde(default, deserialize_with = "lenient_optional_bool")]
    pub telematic: Option<bool>,
    /// v1.4.0 (issue #62): the performer connection address (a host string
    /// like `mywork.local`) that replaces the LAN IPv4 injected as
    /// `PNDS_HOST_IP`. The QR code and the monitor then show this address
    /// instead of the numeric IP; absent falls back to the LAN selection
    /// (today's behavior). Declaration-only — the Project keeps reading
    /// the same variable, zero project changes.
    #[serde(default)]
    pub performer_address: Option<String>,
}

pub const SHARED_LIBRARY_IDS: [&str; 7] = [
    "p5",
    "ml5",
    "express",
    "qrcode",
    "socket.io",
    "socket.io-client",
    "osc-min",
];

#[derive(Debug, Clone, Serialize, Deserialize, Type, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SharedLibraryReference {
    pub id: String,
    pub version: String,
}

pub(crate) fn exact_library_version(version: &str) -> bool {
    let parts: Vec<_> = version.split('.').collect();
    parts.len() == 3
        && parts.iter().all(|part| {
            !part.is_empty()
                && part.bytes().all(|byte| byte.is_ascii_digit())
                && (part.len() == 1 || !part.starts_with('0'))
        })
}

impl Manifest {
    /// True only when the work explicitly declares telematic capability.
    pub fn telematic(&self) -> bool {
        self.telematic == Some(true)
    }

    /// #62: the declared performer connection address — the trimmed string
    /// when a non-empty `performerAddress` is present, `None` otherwise
    /// (absent, `null` and blank all read as undeclared — preflight
    /// tolerance, same shape as `telematic`).
    pub fn performer_address(&self) -> Option<&str> {
        self.performer_address
            .as_deref()
            .map(str::trim)
            .filter(|address| !address.is_empty())
    }
}

/// `Option<bool>` that never fails: a present non-boolean value (or null)
/// deserializes as `None` instead of erroring — preflight tolerance for a
/// declaration field that must not break legacy manifests (manifest.md).
fn lenient_optional_bool<'de, D>(deserializer: D) -> Result<Option<bool>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Option::<Value>::deserialize(deserializer)?.and_then(|value| value.as_bool()))
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ScoreServer {
    /// Version 1 transfers actual App-owned listening sockets to the Node child.
    /// Full performer URL support is a separate capability.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub runtime_ports: Option<u32>,
    /// Version 1 uses immutable confirmed URL prefixes for browser resources.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub browser_participation: Option<u32>,
    /// Supports v1 verification and guards native score traffic by the run ID.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub direct_participation: Option<u32>,
    /// Provides the run-scoped read-only venue surface on the performer listener.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub client_projection: Option<u32>,
    pub entry: String,
    pub working_directory: String,
    pub performer_port: u16,
    pub monitor_port: u16,
    /// #138: the work reads the Host-provided full performer URL
    /// (`PNDS_PERFORMER_URL`) — QR, copied address and browser config
    /// from that one URL, page scripts and Socket.IO same-origin under
    /// the external HTTPS entry, monitor on its internal connection.
    /// This declares compatibility, not a request to enable HTTPS:
    /// the gateway also requires `needs_https` and the operator switch.
    /// Lenient by contract (manifest.md): absent, `null`, `false` and
    /// non-boolean values all read as undeclared and never fail validation.
    #[serde(default, deserialize_with = "lenient_optional_bool")]
    pub supports_performer_url: Option<bool>,
    /// User request after #174: does this work need the HTTPS entry to
    /// perform? Opt-in — only an explicit `true` declares the need;
    /// absent, `null`, `false` and non-boolean values all mean the work
    /// performs without the entry (every legacy project), so the「not
    /// adapted」notice and the HTTP-fallback question never appear for
    /// it. With `true`, full-URL support and the operator switch enable
    /// HTTPS, subject to valid configuration; without full-URL support
    /// the work gets the explicit HTTP choice instead of a silent downgrade.
    #[serde(default, deserialize_with = "lenient_optional_bool")]
    pub needs_https: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AudioConfig {
    /// The raw-JSON validation below has already rejected unknown mode
    /// strings with the contract's error wording before serde ever sees
    /// the value; the typed field keeps the rest of the App from
    /// re-comparing strings (AudioMode in types.rs).
    pub default_mode: crate::types::AudioMode,
    pub supported_modes: Vec<crate::types::AudioMode>,
    /// Discrete project output signals (manifest.md): 1..=64, default 2.
    /// Not a speaker layout — the App never downmixes.
    #[serde(default = "default_output_channels")]
    pub output_channels: u32,
    /// Optional hardware inputs for Internal mode. The Host operator selects the device.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_channels: Option<u32>,
    pub synthdefs: Option<Vec<String>>,
    pub scsynth: Option<ScsynthConfig>,
    /// Debug-only fallback for standalone runs. The App must never use it;
    /// internal mode OSC targets are always dynamically assigned (manifest.md).
    pub standalone_target: Option<String>,
}

/// manifest.md: `audio.outputChannels` defaults to 2 when omitted.
fn default_output_channels() -> u32 {
    2
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ScsynthConfig {
    /// Issue #20: legacy field, read and ignored. The App's global
    /// sample-rate preference is the sole boot authority; manifests no
    /// longer declare `sampleRate` and validation never requires it. Kept
    /// on the struct (with a placeholder default) so manifests that still
    /// carry it — existing works, bundled .pnds — load losslessly.
    #[serde(default = "default_scsynth_sample_rate")]
    pub sample_rate: u32,
    pub block_size: u32,
    pub audio_bus_channels: u32,
}

/// Issue #20: placeholder for manifests that omit the legacy `sampleRate`;
/// never authoritative (see [`ScsynthConfig::sample_rate`]).
fn default_scsynth_sample_rate() -> u32 {
    crate::types::DEFAULT_SAMPLE_RATE
}

/// Loads and fully validates the manifest of the project at `project_root`.
pub fn load_manifest(project_root: &Path) -> Result<Manifest, String> {
    let manifest = load_manifest_lenient(project_root)?;
    validate_paths(&manifest, project_root)?;
    Ok(manifest)
}

/// Loads and validates the manifest schema without the filesystem checks
/// of [`load_manifest`]. Used by the SynthDef compile runner (issue #17),
/// whose whole purpose is to (re)create the `audio.synthdefs` artifacts
/// whose absence `load_manifest` would reject.
pub fn load_manifest_lenient(project_root: &Path) -> Result<Manifest, String> {
    let path = project_root.join("manifest.json");
    let raw = std::fs::read_to_string(&path)
        .map_err(|_| format!("manifest.json not found or unreadable: {}", path.display()))?;
    parse_manifest(&raw)
}

/// Schema validation shared by bounded creation reads and runtime loading.
pub fn parse_manifest(raw: &str) -> Result<Manifest, String> {
    let value: Value =
        serde_json::from_str(raw).map_err(|e| format!("manifest.json is not valid JSON: {e}"))?;
    validate_schema(&value)?;
    serde_json::from_value(value)
        .map_err(|e| format!("manifest.json does not match the schema: {e}"))
}

/// Returns true if a dotted field path exists and is not null.
fn field_present(mut cur: &Value, path: &str) -> bool {
    for part in path.split('.') {
        match cur.get(part) {
            Some(next) => cur = next,
            None => return false,
        }
    }
    !cur.is_null()
}

/// #62: validates a manifest-declared host address (RFC 1123 shape,
/// tolerant of an IPv4 literal): dot-separated labels of letters, digits
/// and hyphens — no scheme, port, path or empty labels. The reason string
/// names the exact violation for the preflight error.
fn validate_host_address(host: &str) -> Result<(), &str> {
    if host.len() > 253 {
        return Err("longer than the 253-character host limit");
    }
    for label in host.split('.') {
        if label.is_empty() {
            return Err("empty label — check for a leading, trailing or doubled dot");
        }
        if label.len() > 63 {
            return Err("a label longer than 63 characters");
        }
        if !label.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
            return Err("only letters, digits and hyphens are allowed");
        }
        if label.starts_with('-') || label.ends_with('-') {
            return Err("a label must not start or end with a hyphen");
        }
    }
    Ok(())
}

fn get<'a>(value: &'a Value, path: &str) -> Option<&'a Value> {
    let mut cur = value;
    for part in path.split('.') {
        cur = cur.get(part)?;
    }
    Some(cur)
}

/// Schema-level validation with friendly, field-specific errors (manifest.md).
fn validate_schema(value: &Value) -> Result<(), String> {
    // manifest.md: the schema version gate runs before anything else.
    match value.get("schemaVersion").and_then(Value::as_u64) {
        Some(1 | 2) => {}
        _ => {
            return Err(
                "Unsupported schema version: manifest.json must declare \"schemaVersion\": 1 or 2"
                    .to_string(),
            );
        }
    }

    if let Some(references) = value.get("sharedLibraries") {
        let references: Vec<SharedLibraryReference> = serde_json::from_value(references.clone())
            .map_err(|error| {
                format!("sharedLibraries must be an array of exact id/version references: {error}")
            })?;
        if !references.is_empty() && value["schemaVersion"] != 2 {
            return Err("sharedLibraries requires schemaVersion 2; older Apps do not support shared libraries".into());
        }
        let mut seen = std::collections::HashSet::new();
        for reference in references {
            let id = reference.id;
            let version = reference.version;
            if !SHARED_LIBRARY_IDS.contains(&id.as_str()) {
                return Err(format!("Unsupported shared library: {id}"));
            }
            if !exact_library_version(&version) {
                return Err(format!(
                    "Shared library {id} requires an exact version (x.y.z): {version}"
                ));
            }
            if !seen.insert(id.clone()) {
                return Err(format!("sharedLibraries declares {id} more than once"));
            }
        }
    }

    const REQUIRED: [&str; 9] = [
        "id",
        "name",
        "version",
        "scoreServer.entry",
        "scoreServer.workingDirectory",
        "scoreServer.performerPort",
        "scoreServer.monitorPort",
        "audio.defaultMode",
        "audio.supportedModes",
    ];
    for field in REQUIRED {
        if !field_present(value, field) {
            return Err(format!("manifest.json missing required field: {field}"));
        }
    }

    // Ports: positive integers within u16 range, and distinct.
    let mut ports = [0u64; 2];
    for (i, field) in ["scoreServer.performerPort", "scoreServer.monitorPort"]
        .iter()
        .enumerate()
    {
        match get(value, field).and_then(Value::as_u64) {
            Some(p) if (1..=65535).contains(&p) => ports[i] = p,
            _ => return Err(format!("{field} must be an integer between 1 and 65535")),
        }
    }
    if ports[0] == ports[1] {
        return Err(
            "scoreServer.performerPort and scoreServer.monitorPort must differ".to_string(),
        );
    }

    if let Some(capability) = get(value, "scoreServer.runtimePorts") {
        if capability.as_u64() != Some(1) {
            return Err("participation.errors.runtimePortsVersion: scoreServer.runtimePorts must be integer 1; fixed-port fallback is not allowed".into());
        }
    }
    if let Some(capability) = get(value, "scoreServer.browserParticipation") {
        if capability.as_u64() != Some(1) {
            return Err("scoreServer.browserParticipation must be integer 1; this browser participation protocol needs adaptation".into());
        }
    }

    for field in [
        "scoreServer.directParticipation",
        "scoreServer.clientProjection",
    ] {
        if let Some(capability) = get(value, field) {
            if capability.as_u64() != Some(1) {
                return Err(format!("{field} must be integer 1"));
            }
        }
    }

    // Audio modes.
    let modes: Vec<&str> = match get(value, "audio.supportedModes").and_then(Value::as_array) {
        Some(arr) if !arr.is_empty() => arr.iter().filter_map(Value::as_str).collect(),
        _ => {
            return Err("audio.supportedModes must be a non-empty array of mode names".to_string());
        }
    };
    if modes.len()
        != get(value, "audio.supportedModes").map_or(0, |v| v.as_array().map_or(0, |a| a.len()))
    {
        return Err("audio.supportedModes must contain only strings".to_string());
    }
    for mode in &modes {
        if !VALID_MODES.contains(mode) {
            return Err(format!(
                "audio.supportedModes contains an unknown mode: \"{mode}\" (expected one of: internal, external, none)"
            ));
        }
    }
    let default_mode = get(value, "audio.defaultMode")
        .and_then(Value::as_str)
        .ok_or("audio.defaultMode must be a string")?;
    if !modes.contains(&default_mode) {
        return Err(format!(
            "audio.defaultMode \"{default_mode}\" is not listed in audio.supportedModes"
        ));
    }

    // manifest.md: optional, integer 1..=64, default 2.
    let output_channels = match get(value, "audio.outputChannels") {
        None | Some(Value::Null) => 2u64,
        Some(v) => match v.as_u64() {
            Some(n) if (1..=64).contains(&n) => n,
            _ => {
                return Err(format!(
                    "audio.outputChannels must be an integer between 1 and 64 (declared: {v})"
                ));
            }
        },
    };
    let input_channels = match get(value, "audio.inputChannels") {
        None => 0,
        Some(v) => v
            .as_u64()
            .filter(|&channels| channels <= 2)
            .ok_or("audio.inputChannels must be an integer between 0 and 2")?,
    };
    if input_channels > 0 && !modes.contains(&"internal") {
        return Err("audio.inputChannels requires Internal mode support".into());
    }

    // #62: the optional performer connection address. Absent/null is
    // undeclared (LAN IP fallback); a blank string is tolerated as
    // undeclared; anything present but malformed is a readable preflight
    // error — the value lands verbatim in URLs, so a scheme, port or path
    // must fail here, never at show time.
    match get(value, "performerAddress") {
        None | Some(Value::Null) => {}
        Some(Value::String(raw)) => {
            let trimmed = raw.trim();
            if !trimmed.is_empty() {
                if let Err(reason) = validate_host_address(trimmed) {
                    return Err(format!(
                        "performerAddress is not a valid host address ({reason}): \"{trimmed}\" — expected a bare host name like \"mywork.local\", without scheme, port or path"
                    ));
                }
            }
        }
        Some(other) => {
            return Err(format!(
                "performerAddress must be a string (a host address like \"mywork.local\"), not {other}"
            ));
        }
    }

    // manifest.md conditional requirements for internal mode.
    if modes.contains(&"internal") {
        match get(value, "audio.synthdefs").and_then(Value::as_array) {
            Some(arr) if !arr.is_empty() && arr.iter().all(|v| v.as_str().is_some()) => {}
            _ => {
                return Err(
                    "audio.synthdefs is required (non-empty array of paths) when \"internal\" is supported"
                        .to_string(),
                );
            }
        }
        // Issue #20: `audio.scsynth.sampleRate` is no longer required (the
        // App's global sample-rate setting owns the boot rate); a legacy
        // value still present in the manifest is read and ignored below.
        for field in ["audio.scsynth.blockSize", "audio.scsynth.audioBusChannels"] {
            match get(value, field).and_then(Value::as_u64) {
                Some(n) if n > 0 => {}
                _ => {
                    return Err(format!(
                        "{field} is required (positive integer) for internal mode"
                    ))
                }
            }
        }

        // manifest.md: bus capacity must cover hardware buses plus the N
        // private project buses.
        let bus_channels = get(value, "audio.scsynth.audioBusChannels")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        let required = 2 * output_channels;
        if bus_channels < required {
            return Err(format!(
                "audio.scsynth.audioBusChannels ({bus_channels}) is too small for audio.outputChannels ({output_channels}): at least {required} (2 × outputChannels) is required"
            ));
        }
        if bus_channels < required + input_channels {
            let total = required + input_channels;
            return Err(format!(
                "audio.scsynth.audioBusChannels ({bus_channels}) must be at least {total} (2 × outputChannels + inputChannels)"
            ));
        }
    }

    Ok(())
}

/// Resolves a manifest-relative path, enforcing manifest.md: relative only, no
/// escape, and the real (symlink-resolved) path must stay inside the project.
pub(crate) fn resolve_within(
    root: &Path,
    canonical_root: &Path,
    rel: &str,
    field: &str,
) -> Result<PathBuf, String> {
    let rel_path = Path::new(rel);
    if rel_path.is_absolute() {
        return Err(format!("{field} must be a relative path: \"{rel}\""));
    }
    if rel_path
        .components()
        .any(|c| matches!(c, Component::ParentDir))
    {
        return Err(format!(
            "{field} must not escape the project directory: \"{rel}\""
        ));
    }
    let joined = root.join(rel_path);
    let canonical = joined
        .canonicalize()
        .map_err(|_| format!("{field} not found: {}", joined.display()))?;
    if !canonical.starts_with(canonical_root) {
        return Err(format!(
            "{field} points outside the project directory: \"{rel}\""
        ));
    }
    Ok(canonical)
}

/// Filesystem-level validation (manifest.md).
fn validate_paths(manifest: &Manifest, root: &Path) -> Result<(), String> {
    let canonical_root = root
        .canonicalize()
        .map_err(|e| format!("Cannot resolve project directory: {e}"))?;

    let entry = resolve_within(
        root,
        &canonical_root,
        &manifest.score_server.entry,
        "scoreServer.entry",
    )?;
    if !entry.is_file() {
        return Err("scoreServer.entry is not a file".to_string());
    }

    let working_dir = resolve_within(
        root,
        &canonical_root,
        &manifest.score_server.working_directory,
        "scoreServer.workingDirectory",
    )?;
    if !working_dir.is_dir() {
        return Err("scoreServer.workingDirectory is not a directory".to_string());
    }

    if manifest
        .audio
        .supported_modes
        .contains(&crate::types::AudioMode::Internal)
    {
        validate_synthdef_paths(manifest, root)?;
    }

    Ok(())
}

/// Packaging checks every declared artifact, independently of supported or
/// selected audio mode. Runtime loading retains its internal-mode gate.
pub(crate) fn validate_synthdef_paths(manifest: &Manifest, root: &Path) -> Result<(), String> {
    let canonical_root = root
        .canonicalize()
        .map_err(|e| format!("Cannot resolve project directory: {e}"))?;
    for synthdef in manifest.audio.synthdefs.as_deref().unwrap_or(&[]) {
        let path = resolve_within(root, &canonical_root, synthdef, "audio.synthdefs[]")?;
        if !path.is_file() {
            return Err(format!(
                "audio.synthdefs entry is not a file: \"{synthdef}\""
            ));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn shared_references_require_capability_and_exact_unique_versions() {
        let temp = tempfile::tempdir().unwrap();
        write_valid_project(temp.path());
        let raw = fs::read_to_string(temp.path().join("manifest.json")).unwrap();
        let mut value: Value = serde_json::from_str(&raw).unwrap();
        value["sharedLibraries"] = serde_json::json!([{ "id": "p5", "version": "2.3.4" }]);
        assert!(parse_manifest(&value.to_string())
            .unwrap_err()
            .contains("schemaVersion"));
        value["schemaVersion"] = serde_json::json!(2);
        let parsed = parse_manifest(&value.to_string()).unwrap();
        assert_eq!(parsed.shared_libraries[0].id, "p5");
        assert_eq!(parsed.shared_libraries[0].version, "2.3.4");
        for references in [
            serde_json::json!([{ "id": "p5", "version": "^2.3.4" }]),
            serde_json::json!([{ "id": "arbitrary", "version": "1.0.0" }]),
            serde_json::json!([{ "id": "p5", "version": "2.3.4" }, { "id": "p5", "version": "2.3.4" }]),
        ] {
            value["sharedLibraries"] = references;
            assert!(parse_manifest(&value.to_string()).is_err());
        }
    }

    /// The Multichannel Signal Generator — the App's bundled validation tool (app-behavior「内置验证工具」)
    /// verification project, unpacked from its pinned `.pnds` by
    /// `npm run utilities:fetch` — must keep passing the App parser and
    /// preflight. Skipped in a checkout that has not staged the tools.
    #[test]
    fn tone_test_example_passes_app_parser() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("resources/utilities/multichannel-signal-generator");
        if !root.join("manifest.json").is_file() {
            eprintln!(
                "skipped: {} is not staged — run `npm run utilities:fetch`",
                root.display()
            );
            return;
        }
        let manifest = load_manifest(&root).unwrap();
        assert_eq!(manifest.audio.output_channels, 16);
        assert_eq!(
            manifest.audio.supported_modes,
            vec![crate::types::AudioMode::Internal]
        );
        assert!(manifest.audio.scsynth.as_ref().unwrap().audio_bus_channels >= 32);
        // Both published self-contained and shared-reference candidates must
        // meet the same dependency gate used by the App's public preflight.
        crate::project::preflight::check_dependencies_with_shared(
            &root,
            &manifest.shared_libraries,
        )
        .unwrap();
        // (Port availability is checked at session start, not here: a
        // running PNDS App legitimately occupies the example ports.)
    }

    /// Writes a valid manifest.md manifest plus the files it references.
    fn write_valid_project(dir: &Path) {
        fs::create_dir_all(dir.join("supercollider/synthdefs")).unwrap();
        fs::write(dir.join("server.js"), "// score server").unwrap();
        fs::write(
            dir.join("supercollider/synthdefs/inarticulate-iii.scsyndef"),
            b"SCgf",
        )
        .unwrap();
        fs::write(
            dir.join("manifest.json"),
            r#"{
              "schemaVersion": 1,
              "id": "inarticulate-iii",
              "name": "Inarticulate III",
              "version": "0.1.0",
              "scoreServer": {
                "entry": "server.js",
                "workingDirectory": ".",
                "performerPort": 6868,
                "monitorPort": 6869
              },
              "audio": {
                "defaultMode": "internal",
                "supportedModes": ["internal", "external", "none"],
                "synthdefs": ["supercollider/synthdefs/inarticulate-iii.scsyndef"],
                "scsynth": { "sampleRate": 48000, "blockSize": 64, "audioBusChannels": 128 },
                "standaloneTarget": "127.0.0.1:57110"
              }
            }"#,
        )
        .unwrap();
    }

    fn write_manifest(dir: &Path, body: &str) {
        fs::write(dir.join("manifest.json"), body).unwrap();
    }

    #[test]
    fn valid_manifest_loads() {
        let dir = tempfile::tempdir().unwrap();
        write_valid_project(dir.path());
        let manifest = load_manifest(dir.path()).unwrap();
        assert_eq!(manifest.id, "inarticulate-iii");
        assert_eq!(manifest.score_server.performer_port, 6868);
        assert_eq!(manifest.audio.scsynth.as_ref().unwrap().sample_rate, 48000);
        assert_eq!(manifest.audio.input_channels, None);
    }

    #[test]
    fn internal_capture_declaration_validates_channel_count_and_bus_capacity() {
        let dir = tempfile::tempdir().unwrap();
        write_valid_project(dir.path());
        let raw = fs::read_to_string(dir.path().join("manifest.json")).unwrap();
        let mut value: Value = serde_json::from_str(&raw).unwrap();
        for channels in 0..=2 {
            value["audio"]["inputChannels"] = channels.into();
            assert_eq!(
                parse_manifest(&value.to_string())
                    .unwrap()
                    .audio
                    .input_channels,
                Some(channels)
            );
        }
        for invalid in [
            serde_json::json!(3),
            serde_json::json!(-1),
            Value::Null,
            "2".into(),
        ] {
            value["audio"]["inputChannels"] = invalid;
            assert!(parse_manifest(&value.to_string())
                .unwrap_err()
                .contains("audio.inputChannels"));
        }
        value["audio"]["inputChannels"] = 2.into();
        value["audio"]["scsynth"]["audioBusChannels"] = 5.into();
        assert!(parse_manifest(&value.to_string())
            .unwrap_err()
            .contains("at least 6"));
        value["audio"]["supportedModes"] = serde_json::json!(["none"]);
        value["audio"]["defaultMode"] = "none".into();
        assert!(parse_manifest(&value.to_string())
            .unwrap_err()
            .contains("requires Internal"));
    }

    #[test]
    fn missing_manifest_is_readable_error() {
        let dir = tempfile::tempdir().unwrap();
        let err = load_manifest(dir.path()).unwrap_err();
        assert!(err.contains("manifest.json not found"), "unexpected: {err}");
    }

    #[test]
    fn invalid_json_is_readable_error() {
        let dir = tempfile::tempdir().unwrap();
        write_manifest(dir.path(), "{ not json");
        let err = load_manifest(dir.path()).unwrap_err();
        assert!(err.contains("not valid JSON"), "unexpected: {err}");
    }

    #[test]
    fn wrong_schema_version_rejected() {
        let dir = tempfile::tempdir().unwrap();
        write_manifest(dir.path(), r#"{ "schemaVersion": 3 }"#);
        let err = load_manifest(dir.path()).unwrap_err();
        assert!(
            err.contains("Unsupported schema version"),
            "unexpected: {err}"
        );
    }

    #[test]
    fn missing_required_field_named() {
        let dir = tempfile::tempdir().unwrap();
        write_valid_project(dir.path());
        write_manifest(
            dir.path(),
            r#"{
              "schemaVersion": 1, "id": "x", "name": "X", "version": "0.1.0",
              "scoreServer": { "entry": "server.js", "workingDirectory": ".", "performerPort": 6868 },
              "audio": { "defaultMode": "none", "supportedModes": ["none"] }
            }"#,
        );
        let err = load_manifest(dir.path()).unwrap_err();
        assert!(err.contains("scoreServer.monitorPort"), "unexpected: {err}");
    }

    #[test]
    fn default_mode_must_be_supported() {
        let dir = tempfile::tempdir().unwrap();
        write_valid_project(dir.path());
        write_manifest(
            dir.path(),
            r#"{
              "schemaVersion": 1, "id": "x", "name": "X", "version": "0.1.0",
              "scoreServer": { "entry": "server.js", "workingDirectory": ".", "performerPort": 6868, "monitorPort": 6869 },
              "audio": { "defaultMode": "internal", "supportedModes": ["none"] }
            }"#,
        );
        let err = load_manifest(dir.path()).unwrap_err();
        assert!(err.contains("defaultMode"), "unexpected: {err}");
    }

    #[test]
    fn internal_requires_synthdefs_and_scsynth_params() {
        let dir = tempfile::tempdir().unwrap();
        write_valid_project(dir.path());
        // Missing synthdefs
        write_manifest(
            dir.path(),
            r#"{
              "schemaVersion": 1, "id": "x", "name": "X", "version": "0.1.0",
              "scoreServer": { "entry": "server.js", "workingDirectory": ".", "performerPort": 6868, "monitorPort": 6869 },
              "audio": { "defaultMode": "internal", "supportedModes": ["internal"],
                "scsynth": { "sampleRate": 48000, "blockSize": 64, "audioBusChannels": 128 } }
            }"#,
        );
        assert!(load_manifest(dir.path()).unwrap_err().contains("synthdefs"));

        // Missing scsynth.blockSize
        write_manifest(
            dir.path(),
            r#"{
              "schemaVersion": 1, "id": "x", "name": "X", "version": "0.1.0",
              "scoreServer": { "entry": "server.js", "workingDirectory": ".", "performerPort": 6868, "monitorPort": 6869 },
              "audio": { "defaultMode": "internal", "supportedModes": ["internal"],
                "synthdefs": ["supercollider/synthdefs/inarticulate-iii.scsyndef"],
                "scsynth": { "sampleRate": 48000, "audioBusChannels": 128 } }
            }"#,
        );
        let err = load_manifest(dir.path()).unwrap_err();
        assert!(err.contains("blockSize"), "unexpected: {err}");
    }

    /// Issue #20: `audio.scsynth.sampleRate` is no longer part of the
    /// schema's live surface — an internal manifest validates with the
    /// field absent (placeholder fills in) and with a legacy value present
    /// (read and ignored, never a rejection, never used for boot).
    #[test]
    fn internal_manifest_validates_with_and_without_sample_rate() {
        for (declared, parsed) in [(None, 48_000), (Some(96_000u32), 96_000)] {
            let dir = tempfile::tempdir().unwrap();
            write_valid_project(dir.path());
            let sample_rate_json = declared
                .map(|n| format!("\"sampleRate\": {n}, "))
                .unwrap_or_default();
            write_manifest(
                dir.path(),
                &format!(
                    r#"{{
                      "schemaVersion": 1, "id": "x", "name": "X", "version": "0.1.0",
                      "scoreServer": {{ "entry": "server.js", "workingDirectory": ".", "performerPort": 6868, "monitorPort": 6869 }},
                      "audio": {{ "defaultMode": "internal", "supportedModes": ["internal"],
                        "synthdefs": ["supercollider/synthdefs/inarticulate-iii.scsyndef"],
                        "scsynth": {{ {sample_rate_json}"blockSize": 64, "audioBusChannels": 128 }} }}
                    }}"#
                ),
            );
            let manifest = load_manifest(dir.path())
                .unwrap_or_else(|e| panic!("declared={declared:?} must validate: {e}"));
            let sc = manifest.audio.scsynth.as_ref().unwrap();
            assert_eq!(sc.sample_rate, parsed, "declared={declared:?}");
            assert_eq!(sc.block_size, 64);
        }
    }

    #[test]
    fn output_channels_defaults_to_two() {
        let dir = tempfile::tempdir().unwrap();
        write_valid_project(dir.path());
        let manifest = load_manifest(dir.path()).unwrap();
        assert_eq!(manifest.audio.output_channels, 2);
    }

    #[test]
    fn output_channels_accepts_1_to_64() {
        for n in [1u32, 2, 16, 64] {
            let dir = tempfile::tempdir().unwrap();
            write_valid_project(dir.path());
            write_manifest(
                dir.path(),
                &format!(
                    r#"{{
                      "schemaVersion": 1, "id": "x", "name": "X", "version": "0.1.0",
                      "scoreServer": {{ "entry": "server.js", "workingDirectory": ".", "performerPort": 6868, "monitorPort": 6869 }},
                      "audio": {{ "defaultMode": "none", "supportedModes": ["none"], "outputChannels": {n} }}
                    }}"#
                ),
            );
            let manifest = load_manifest(dir.path()).unwrap();
            assert_eq!(manifest.audio.output_channels, n);
        }
    }

    #[test]
    fn output_channels_rejects_out_of_range_and_non_integers() {
        for declared in ["0", "65", "2.5", "\"16\"", "-1"] {
            let dir = tempfile::tempdir().unwrap();
            write_valid_project(dir.path());
            write_manifest(
                dir.path(),
                &format!(
                    r#"{{
                      "schemaVersion": 1, "id": "x", "name": "X", "version": "0.1.0",
                      "scoreServer": {{ "entry": "server.js", "workingDirectory": ".", "performerPort": 6868, "monitorPort": 6869 }},
                      "audio": {{ "defaultMode": "none", "supportedModes": ["none"], "outputChannels": {declared} }}
                    }}"#
                ),
            );
            let err = load_manifest(dir.path()).unwrap_err();
            assert!(err.contains("audio.outputChannels"), "{declared}: {err}");
        }
    }

    #[test]
    fn internal_bus_capacity_must_cover_two_times_output_channels() {
        for (bus, expected_ok) in [(32u32, true), (31, false)] {
            let dir = tempfile::tempdir().unwrap();
            write_valid_project(dir.path());
            write_manifest(
                dir.path(),
                &format!(
                    r#"{{
                      "schemaVersion": 1, "id": "x", "name": "X", "version": "0.1.0",
                      "scoreServer": {{ "entry": "server.js", "workingDirectory": ".", "performerPort": 6868, "monitorPort": 6869 }},
                      "audio": {{ "defaultMode": "internal", "supportedModes": ["internal"],
                        "outputChannels": 16,
                        "synthdefs": ["supercollider/synthdefs/inarticulate-iii.scsyndef"],
                        "scsynth": {{ "sampleRate": 48000, "blockSize": 64, "audioBusChannels": {bus} }} }}
                    }}"#
                ),
            );
            let result = load_manifest(dir.path());
            assert_eq!(result.is_ok(), expected_ok, "bus={bus}");
            if let Err(err) = result {
                assert!(err.contains("audio.scsynth.audioBusChannels (31)"), "{err}");
                assert!(err.contains("audio.outputChannels (16)"), "{err}");
                assert!(err.contains("at least 32"), "{err}");
            }
        }
    }

    #[test]
    fn external_only_project_needs_no_synthdefs() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("server.js"), "//").unwrap();
        write_manifest(
            dir.path(),
            r#"{
              "schemaVersion": 1, "id": "x", "name": "X", "version": "0.1.0",
              "scoreServer": { "entry": "server.js", "workingDirectory": ".", "performerPort": 6868, "monitorPort": 6869 },
              "audio": { "defaultMode": "external", "supportedModes": ["external", "none"] }
            }"#,
        );
        load_manifest(dir.path()).unwrap();
    }

    #[test]
    fn absolute_entry_path_rejected() {
        let dir = tempfile::tempdir().unwrap();
        write_valid_project(dir.path());
        write_manifest(
            dir.path(),
            r#"{
              "schemaVersion": 1, "id": "x", "name": "X", "version": "0.1.0",
              "scoreServer": { "entry": "/etc/passwd", "workingDirectory": ".", "performerPort": 6868, "monitorPort": 6869 },
              "audio": { "defaultMode": "none", "supportedModes": ["none"] }
            }"#,
        );
        let err = load_manifest(dir.path()).unwrap_err();
        assert!(err.contains("relative path"), "unexpected: {err}");
    }

    #[test]
    fn parent_escape_rejected() {
        let dir = tempfile::tempdir().unwrap();
        write_valid_project(dir.path());
        write_manifest(
            dir.path(),
            r#"{
              "schemaVersion": 1, "id": "x", "name": "X", "version": "0.1.0",
              "scoreServer": { "entry": "../outside.js", "workingDirectory": ".", "performerPort": 6868, "monitorPort": 6869 },
              "audio": { "defaultMode": "none", "supportedModes": ["none"] }
            }"#,
        );
        let err = load_manifest(dir.path()).unwrap_err();
        assert!(err.contains("escape"), "unexpected: {err}");
    }

    #[cfg(unix)]
    #[test]
    fn symlink_escaping_project_rejected() {
        let dir = tempfile::tempdir().unwrap();
        write_valid_project(dir.path());
        // Point the synthdef at a file outside the project root.
        let outside = tempfile::NamedTempFile::new().unwrap();
        std::os::unix::fs::symlink(
            outside.path(),
            dir.path()
                .join("supercollider/synthdefs/inarticulate-iii.scsyndef"),
        )
        .unwrap_err(); // target already exists from write_valid_project
        fs::remove_file(
            dir.path()
                .join("supercollider/synthdefs/inarticulate-iii.scsyndef"),
        )
        .unwrap();
        std::os::unix::fs::symlink(
            outside.path(),
            dir.path()
                .join("supercollider/synthdefs/inarticulate-iii.scsyndef"),
        )
        .unwrap();
        let err = load_manifest(dir.path()).unwrap_err();
        assert!(err.contains("outside the project"), "unexpected: {err}");
    }

    #[test]
    fn missing_entry_file_named() {
        let dir = tempfile::tempdir().unwrap();
        write_valid_project(dir.path());
        fs::remove_file(dir.path().join("server.js")).unwrap();
        let err = load_manifest(dir.path()).unwrap_err();
        assert!(
            err.contains("scoreServer.entry not found"),
            "unexpected: {err}"
        );
    }

    #[test]
    fn equal_ports_rejected() {
        let dir = tempfile::tempdir().unwrap();
        write_valid_project(dir.path());
        write_manifest(
            dir.path(),
            r#"{
              "schemaVersion": 1, "id": "x", "name": "X", "version": "0.1.0",
              "scoreServer": { "entry": "server.js", "workingDirectory": ".", "performerPort": 6868, "monitorPort": 6868 },
              "audio": { "defaultMode": "none", "supportedModes": ["none"] }
            }"#,
        );
        let err = load_manifest(dir.path()).unwrap_err();
        assert!(err.contains("must differ"), "unexpected: {err}");
    }

    #[test]
    fn zero_port_rejected() {
        let dir = tempfile::tempdir().unwrap();
        write_valid_project(dir.path());
        write_manifest(
            dir.path(),
            r#"{
              "schemaVersion": 1, "id": "x", "name": "X", "version": "0.1.0",
              "scoreServer": { "entry": "server.js", "workingDirectory": ".", "performerPort": 0, "monitorPort": 6869 },
              "audio": { "defaultMode": "none", "supportedModes": ["none"] }
            }"#,
        );
        let err = load_manifest(dir.path()).unwrap_err();
        assert!(err.contains("between 1 and 65535"), "unexpected: {err}");
    }

    /// v1.4.0 (#58): `telematic` is optional, lenient and declaration-only.
    /// Absent/null/false/non-boolean all read as undeclared without
    /// erroring; only an explicit `true` declares.
    #[test]
    fn telematic_declaration_is_lenient_optional_boolean() {
        for (declared, expected) in [
            (None, false),
            (Some("null"), false),
            (Some("false"), false),
            (Some("\"true\""), false),
            (Some("1"), false),
            (Some("true"), true),
        ] {
            let dir = tempfile::tempdir().unwrap();
            write_valid_project(dir.path());
            let field = declared
                .map(|v| format!("\"telematic\": {v}, "))
                .unwrap_or_default();
            write_manifest(
                dir.path(),
                &format!(
                    r#"{{
                      "schemaVersion": 1, {field}"id": "x", "name": "X", "version": "0.1.0",
                      "scoreServer": {{ "entry": "server.js", "workingDirectory": ".", "performerPort": 6868, "monitorPort": 6869 }},
                      "audio": {{ "defaultMode": "none", "supportedModes": ["none"] }}
                    }}"#
                ),
            );
            let manifest = load_manifest(dir.path())
                .unwrap_or_else(|e| panic!("declared={declared:?} must validate: {e}"));
            assert_eq!(manifest.telematic(), expected, "declared={declared:?}");
        }
    }

    /// The declaration survives a parse→serialize round trip (the App never
    /// writes manifests, but the struct must stay lossless for tooling).
    #[test]
    fn telematic_roundtrips() {
        let dir = tempfile::tempdir().unwrap();
        write_valid_project(dir.path());
        write_manifest(
            dir.path(),
            r#"{
              "schemaVersion": 1, "id": "x", "name": "X", "version": "0.1.0", "telematic": true,
              "scoreServer": { "entry": "server.js", "workingDirectory": ".", "performerPort": 6868, "monitorPort": 6869 },
              "audio": { "defaultMode": "none", "supportedModes": ["none"] }
            }"#,
        );
        let manifest = load_manifest(dir.path()).unwrap();
        assert!(manifest.telematic());
        let reserialized = serde_json::to_string(&manifest).unwrap();
        assert!(reserialized.contains("\"telematic\":true"));
    }

    /// Writes a none-mode manifest with a chosen `performerAddress` JSON
    /// fragment (#62) prepended to the audio section.
    fn write_manifest_with_address(dir: &Path, address_json: &str) {
        write_manifest(
            dir,
            &format!(
                r#"{{
                  "schemaVersion": 1, "id": "x", "name": "X", "version": "0.1.0", {address_json}
                  "scoreServer": {{ "entry": "server.js", "workingDirectory": ".", "performerPort": 6868, "monitorPort": 6869 }},
                  "audio": {{ "defaultMode": "none", "supportedModes": ["none"] }}
                }}"#
            ),
        );
    }

    /// #62: `performerAddress` is optional and tolerant — absent, `null`
    /// and blank all read as undeclared (LAN IP fallback); a valid host
    /// parses trimmed, and an IPv4 literal is a legal value.
    #[test]
    fn performer_address_absent_null_and_blank_read_as_undeclared() {
        for (declared, expected) in [
            (None, None),
            (Some("null"), None),
            (Some("\"   \""), None),
            (Some("\" mywork.local \""), Some("mywork.local")),
            (Some("\"stage.example.org\""), Some("stage.example.org")),
            (Some("\"192.168.1.50\""), Some("192.168.1.50")),
        ] {
            let dir = tempfile::tempdir().unwrap();
            write_valid_project(dir.path());
            let field = declared
                .map(|v| format!("\"performerAddress\": {v}, "))
                .unwrap_or_default();
            write_manifest_with_address(dir.path(), &field);
            let manifest = load_manifest(dir.path())
                .unwrap_or_else(|e| panic!("declared={declared:?} must validate: {e}"));
            assert_eq!(
                manifest.performer_address(),
                expected,
                "declared={declared:?}"
            );
        }
    }

    /// #62: malformed values fail preflight with readable errors naming the
    /// field and the exact violation — the string lands verbatim in URLs,
    /// so scheme/port/path/label mistakes must surface at load time.
    #[test]
    fn performer_address_rejects_malformed_values_readably() {
        for (declared, reason) in [
            ("\"http://mywork.local\"", "letters, digits and hyphens"),
            ("\"mywork.local:6868\"", "letters, digits and hyphens"),
            ("\"my work.local\"", "letters, digits and hyphens"),
            ("\".local\"", "empty label"),
            ("\"mywork..local\"", "empty label"),
            ("\"-mywork.local\"", "must not start or end with a hyphen"),
            ("\"mywork-.local\"", "must not start or end with a hyphen"),
            ("42", "must be a string"),
            ("[\"mywork.local\"]", "must be a string"),
        ] {
            let dir = tempfile::tempdir().unwrap();
            write_valid_project(dir.path());
            write_manifest_with_address(dir.path(), &format!("\"performerAddress\": {declared}, "));
            let err = match load_manifest(dir.path()) {
                Err(err) => err,
                Ok(_) => panic!("declared={declared} must fail"),
            };
            assert!(err.contains("performerAddress"), "{declared}: {err}");
            assert!(err.contains(reason), "{declared}: {err}");
        }
    }

    /// #62: the declared address survives a parse→serialize round trip.
    #[test]
    fn performer_address_roundtrips() {
        let dir = tempfile::tempdir().unwrap();
        write_valid_project(dir.path());
        write_manifest_with_address(dir.path(), "\"performerAddress\": \"mywork.local\", ");
        let manifest = load_manifest(dir.path()).unwrap();
        assert_eq!(manifest.performer_address(), Some("mywork.local"));
        let reserialized = serde_json::to_string(&manifest).unwrap();
        assert!(reserialized.contains("\"performerAddress\":\"mywork.local\""));
    }

    /// Writes a none-mode manifest whose scoreServer carries an extra
    /// JSON fragment (#138) after the required fields.
    fn write_manifest_with_score_server_extra(dir: &Path, extra_json: &str) {
        write_manifest(
            dir,
            &format!(
                r#"{{
                  "schemaVersion": 1, "id": "x", "name": "X", "version": "0.1.0",
                  "scoreServer": {{ "entry": "server.js", "workingDirectory": ".", "performerPort": 6868, "monitorPort": 6869{extra_json} }},
                  "audio": {{ "defaultMode": "none", "supportedModes": ["none"] }}
                }}"#
            ),
        );
    }

    #[test]
    fn browser_participation_requires_the_verified_protocol_version() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("server.js"), "").unwrap();
        write_manifest_with_score_server_extra(dir.path(), ",\"browserParticipation\":1");
        assert_eq!(
            load_manifest(dir.path())
                .unwrap()
                .score_server
                .browser_participation,
            Some(1)
        );
        for version in ["0", "2", "null", "true", "\"1\""] {
            write_manifest_with_score_server_extra(
                dir.path(),
                &format!(",\"browserParticipation\":{version}"),
            );
            assert!(
                load_manifest(dir.path()).is_err(),
                "accepted unsupported {version}"
            );
        }
        write_manifest_with_score_server_extra(dir.path(), "");
        assert_eq!(
            load_manifest(dir.path())
                .unwrap()
                .score_server
                .browser_participation,
            None
        );
    }

    /// #138: `scoreServer.supportsPerformerUrl` is optional, lenient and
    /// declaration-only — same shape as `telematic`: absent, null, false
    /// and non-boolean all read as undeclared without erroring; only an
    /// explicit `true` declares. (Parsed as the raw Option<bool> — the
    /// `== Some(true)` gate gets its first real caller with the HTTPS
    /// entry patch.)
    #[test]
    fn supports_performer_url_is_lenient_optional_boolean() {
        for (declared, expected) in [
            (None, None),
            (Some("null"), None),
            (Some("false"), Some(false)),
            (Some("\"true\""), None),
            (Some("1"), None),
            (Some("true"), Some(true)),
        ] {
            let dir = tempfile::tempdir().unwrap();
            write_valid_project(dir.path());
            let extra = declared
                .map(|v| format!(", \"supportsPerformerUrl\": {v}"))
                .unwrap_or_default();
            write_manifest_with_score_server_extra(dir.path(), &extra);
            let manifest = load_manifest(dir.path())
                .unwrap_or_else(|e| panic!("declared={declared:?} must validate: {e}"));
            assert_eq!(
                manifest.score_server.supports_performer_url, expected,
                "declared={declared:?}"
            );
            assert_eq!(
                manifest.score_server.supports_performer_url == Some(true),
                expected == Some(true),
                "declared={declared:?}"
            );
        }
    }

    /// #138: the declaration survives a parse→serialize round trip (the
    /// struct must stay lossless for tooling, same as `telematic`).
    #[test]
    fn supports_performer_url_roundtrips() {
        let dir = tempfile::tempdir().unwrap();
        write_valid_project(dir.path());
        write_manifest_with_score_server_extra(dir.path(), ", \"supportsPerformerUrl\": true");
        let manifest = load_manifest(dir.path()).unwrap();
        assert_eq!(manifest.score_server.supports_performer_url, Some(true));
        let reserialized = serde_json::to_string(&manifest).unwrap();
        assert!(reserialized.contains("\"supportsPerformerUrl\":true"));
    }

    /// `needsHttps` (user request after #174) is lenient like its
    /// sibling: only an explicit boolean reads as a declaration, and
    /// only `Some(true)` requests HTTPS (or raises the compat notice
    /// for an unsupported work). Everything else — absent, null,
    /// `"true"` as a string, `0`, `false` — means the work performs
    /// without the entry: legacy manifests are silent by default.
    #[test]
    fn needs_https_is_lenient_optional_boolean() {
        for (declared, expected) in [
            (None, None),
            (Some("null"), None),
            (Some("\"true\""), None),
            (Some("0"), None),
            (Some("false"), Some(false)),
            (Some("true"), Some(true)),
        ] {
            let dir = tempfile::tempdir().unwrap();
            write_valid_project(dir.path());
            let extra = declared
                .map(|v| format!(", \"needsHttps\": {v}"))
                .unwrap_or_default();
            write_manifest_with_score_server_extra(dir.path(), &extra);
            let manifest = load_manifest(dir.path())
                .unwrap_or_else(|e| panic!("declared={declared:?} must validate: {e}"));
            assert_eq!(
                manifest.score_server.needs_https, expected,
                "declared={declared:?}"
            );
            assert_eq!(
                manifest.score_server.needs_https == Some(true),
                expected == Some(true),
                "declared={declared:?}"
            );
        }
    }

    /// `needsHttps: true` survives the parse→serialize round trip —
    /// the one load-bearing value must not be lost to tooling.
    #[test]
    fn needs_https_roundtrips() {
        let dir = tempfile::tempdir().unwrap();
        write_valid_project(dir.path());
        write_manifest_with_score_server_extra(dir.path(), ", \"needsHttps\": true");
        let manifest = load_manifest(dir.path()).unwrap();
        assert_eq!(manifest.score_server.needs_https, Some(true));
        let reserialized = serde_json::to_string(&manifest).unwrap();
        assert!(reserialized.contains("\"needsHttps\":true"));
    }
}
