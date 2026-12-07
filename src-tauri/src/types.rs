//! Shared types for the Tauri application.

use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::HashMap;
use std::fmt;

// ============================================================================
// Session vocabulary
// ============================================================================

/// The session state machine's vocabulary (runtime-contract §8/§9).
/// Previously a bare `String` on `SessionInner`/`SessionSnapshot`, so a
/// typo compiled and only surfaced mid-performance. serde pins the wire
/// format (`idle | starting | ready | error | stopping`) — the frontend
/// snapshot type and runtime-contract.md see no change, but a missed
/// match arm stops compiling instead of shipping.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "lowercase")]
pub enum SessionStatus {
    Idle,
    Starting,
    Ready,
    Error,
    Stopping,
}

impl SessionStatus {
    pub fn as_str(&self) -> &'static str {
        match self {
            SessionStatus::Idle => "idle",
            SessionStatus::Starting => "starting",
            SessionStatus::Ready => "ready",
            SessionStatus::Error => "error",
            SessionStatus::Stopping => "stopping",
        }
    }
}

impl fmt::Display for SessionStatus {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// The audio mode domain (§6.1) shared by the manifest fields, the start
/// request and the session snapshot. The manifest's raw-JSON validation
/// (manifest.rs) still owns the creator-facing error strings; serde pins
/// the wire format (`internal | external | none`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "lowercase")]
pub enum AudioMode {
    Internal,
    External,
    None,
}

impl AudioMode {
    pub fn as_str(&self) -> &'static str {
        match self {
            AudioMode::Internal => "internal",
            AudioMode::External => "external",
            AudioMode::None => "none",
        }
    }
}

impl fmt::Display for AudioMode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

// ============================================================================
// Preferences
// ============================================================================

/// The performance shell role restored on launch, without resuming a performance.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "lowercase")]
pub enum PerformanceRole {
    #[default]
    Host,
    Client,
}

/// Ignore a corrupt role field without discarding the other saved preferences.
fn deserialize_performance_role<'de, D>(deserializer: D) -> Result<PerformanceRole, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let value = serde_json::Value::deserialize(deserializer)?;
    Ok(serde_json::from_value(value).unwrap_or_default())
}

/// Application preferences that persist to disk.
/// Only contains settings that should be saved between sessions.
#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AppPreferences {
    #[serde(default)]
    pub controller_mapping: Option<crate::controller_mapping::ControllerMappingPreferences>,
    #[serde(default)]
    pub recent_hosts: Vec<crate::participation_client::RecentHost>,
    /// Last explicitly selected role. Missing or invalid legacy values use Host.
    /// This never restores a project session, Client connection or media access.
    #[serde(default, deserialize_with = "deserialize_performance_role")]
    pub last_performance_role: PerformanceRole,
    /// Legacy light/dark/system field — load-only since v1.2.3: the App is
    /// fixed-light and the UI theme lives in `color_theme` below. Kept (and
    /// still validated) so pre-v1.2.3 files round-trip losslessly; reserved
    /// for a future "follow the system" mode.
    pub theme: String,
    /// v1.2.3 (issue #38): the app color theme driving the root node's
    /// `data-color-theme` attribute. Enum-validated at the save boundary;
    /// the legacy `midnight` (renamed to `brutal` in #41's second
    /// redirect) and `glass` (abandoned ticket) values stay accepted so
    /// stored preferences keep validating — the frontend maps renamed
    /// values to their successors and falls back to `pond` for anything
    /// its build cannot render. App-local, never touches project manifests.
    #[serde(default = "default_color_theme")]
    pub color_theme: String,
    /// Hide secondary detail text in the shared bottom bar.
    #[serde(default)]
    pub hide_bottom_bar_text: bool,
    /// Hidden optional bottom bar entry points. Unknown future IDs are preserved.
    #[serde(default)]
    pub hidden_bottom_bar_items: Vec<String>,
    /// User's preferred language (V1 ships English-only)
    /// If None, uses system locale detection
    pub language: Option<String>,
    /// Chosen CoreAudio output device name. `None` = system default.
    /// This is an app-local preference and never touches project manifests.
    #[serde(default)]
    pub output_device: Option<String>,
    /// Stable CoreAudio identity for newly selected output devices. Old settings use the name above.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_device_uid: Option<String>,
    /// Explicitly selected CoreAudio input. An absent preference disables capture.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_device_uid: Option<String>,
    /// Issue #20: global audio sample rate (Hz). The App's sole audio
    /// authority — scsynth boots and device capabilities resolve at this
    /// rate; a manifest's legacy `audio.scsynth.sampleRate` (when still
    /// present) is read and ignored. `None` = unset → 48000. App-local,
    /// never touches project manifests.
    #[serde(default)]
    pub sample_rate: Option<u32>,
    /// Last valid external OSC target per project id.
    #[serde(default)]
    pub osc_targets: HashMap<String, String>,
    /// Recently-opened project paths. Appended on open, kept across
    /// launches. Removing from the sidebar drops it here.
    #[serde(default)]
    pub recent_projects: Vec<String>,
    /// Creation folder history, independent of performance selection.
    #[serde(default)]
    pub recent_creation_projects: Vec<String>,
    /// Last owned native parent selection for new-project creation. It may
    /// no longer exist; creation reports that failure without replacing it.
    #[serde(default)]
    pub last_creation_parent: Option<String>,
    /// v1.1.2: one-level performance folders (set lists). Membership only —
    /// the trusted list above stays the master list, so deleting a folder
    /// merely returns its projects to the ungrouped section.
    #[serde(default)]
    pub project_folders: Vec<ProjectFolder>,
    /// v1.1.2 T6: user-chosen display name per project path (spec issue #10).
    /// Absent entry = derived path-basename name. Never touches manifests.
    #[serde(default)]
    pub project_display_names: HashMap<String, String>,
    /// v1.2.0 (issue #16): manifest-declared project name per path, learned
    /// on every successful preflight. The project listings show it (a user
    /// override above always wins) so a bundle install reads as its manifest
    /// name, not its `<id>-<version>` directory. Never touches manifests.
    #[serde(default)]
    pub project_manifest_names: HashMap<String, String>,
    /// v1.3.0 (issue #55): resource paths of the built-in utilities this
    /// install has already offered to the Utilities folder. Every shipped
    /// tool is offered exactly once — a newly shipped tool (TND joining
    /// in v1.3.0) reaches upgrade installs on their next launch, while a
    /// user's later removal sticks because the path stays recorded.
    /// Absent in pre-v1.3.0 files: a shipped path already present in the
    /// index counts as offered, so the record backfills silently.
    #[serde(default)]
    pub offered_utilities: Vec<String>,
    /// v1.4.0 (issue #58): this machine's node identity for telematic
    /// performance — global, set once in the Settings「节点」section, never
    /// per-project. `None`/blank = never set (the「设置节点」gate blocks
    /// telematic starts until all three node fields are filled).
    /// Whitespace-only counts as unset at the injection seam.
    #[serde(default)]
    pub node_name: Option<String>,
    /// v1.4.0 (issue #58): the telematic hub's full URL (`wss://host[:port]`).
    /// The token NEVER rides this string — it has its own field below and
    /// only ever travels in the injected `PNDS_HUB_TOKEN` variable.
    #[serde(default)]
    pub hub_url: Option<String>,
    /// v1.4.0 (issue #58): the hub access token, stored as its own field,
    /// displayed masked in the UI and never logged, never concatenated
    /// into URLs. Injection is the only consumer.
    #[serde(default)]
    pub hub_token: Option<String>,
    /// v1.4.0 (issue #58): telematic room group number (1..=3) per project
    /// manifest id — the user-visible「Room」dropdown. The App derives
    /// the wire room as `{manifest.id}_{group}`; absent entry = group 1.
    /// Persisted per project and never reset: crash recovery must land a
    /// machine back in its own group's room (ADR-0004).
    #[serde(default)]
    pub hub_rooms: HashMap<String, u8>,
    /// v1.5.0 (user request after #131): the PROJECTION window's zoom
    /// percent (50–200, §v1.1.1 browser-zoom bounds) — remembered across
    /// window reopens and app launches, applying to the projection's
    /// monitor AND its 简介 screen (the main window's own zoom stays
    /// session-local and never rides here). The projection page owns the
    /// live value; the MAIN window is the sole preferences writer, so
    /// the value reaches storage by event → the serialized queue — two
    /// webviews whole-file-writing preferences would race each other.
    /// `None` = never set → 100.
    #[serde(default)]
    pub projection_zoom: Option<u8>,
    /// #139: the trusted-HTTPS entry's DNS domain (normalized lowercase,
    /// validated at the save boundary by `validate_https_domain_field`).
    /// App-local normal config — it rides the preference round-trip like
    /// every other settings field; the certificate MATERIAL never does
    /// (backend-protected storage, see `https.rs`). `None`/blank = not
    /// configured; the entry takes effect only from the next project
    /// start (the gateway itself arrives with #140).
    #[serde(default)]
    pub https_domain: Option<String>,
    /// #139: the entry's non-privileged listen port (1024..=65535,
    /// validated at the save boundary by `validate_https_port_field`).
    /// `None` = not configured.
    #[serde(default)]
    pub https_port: Option<u16>,
    /// #140: the operator's entry switch — `Some(true)` activates the
    /// trusted-HTTPS gateway for starts of projects declaring both
    /// `scoreServer.needsHttps` and `scoreServer.supportsPerformerUrl`.
    /// Ordinary projects keep HTTP without checking HTTPS configuration.
    /// Domain, port and material are validated at START for projects
    /// needing and supporting HTTPS. `None`/`Some(false)` = off, the
    /// HTTP flow. Like every entry setting: next start, never a running
    /// session.
    #[serde(default)]
    pub https_enabled: Option<bool>,
    /// #174: the operator's DNS-service switch — `Some(true)` means the
    /// background LAN-DNS LaunchDaemon is registered (ordinary
    /// forwarding + performance mappings). Plain intent, like
    /// `https_enabled`: the service call itself may still fail and the
    /// status section reports the real registration state.
    #[serde(default)]
    pub dns_enabled: Option<bool>,
    /// #147 (user report from the dual-machine acceptance): the
    /// operator's chosen LAN address (the「节点」section's selector).
    /// Persisted so the choice survives launches — before this field the
    /// selection lived only in the session store, so every app start
    /// began unselected and the Load button sat gated gray with no hint.
    /// `None` = never chosen; the frontend then auto-picks the address
    /// list's first entry (session-level, never persisted) until the
    /// operator chooses one by hand. A persisted address the current
    /// interfaces no longer list shows until the first address refresh,
    /// which replaces it with the first current address — a session must
    /// never start bound to a dead interface. App-local, never touches
    /// project manifests.
    #[serde(default)]
    pub lan_ip: Option<String>,
    /// #165: app-local endpoint/model only; the credential lives in Keychain.
    #[serde(default)]
    pub model_service: Option<ModelServiceConfig>,
    #[serde(default)]
    pub git_name: Option<String>,
    #[serde(default)]
    pub git_email: Option<String>,
    #[serde(default)]
    pub model_context_profiles: Vec<ModelServiceConfig>,
    /// Monitor fraction within the resizable creation workspace (not sidebar).
    #[serde(default)]
    pub assistant_monitor_ratio: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ModelServiceConfig {
    pub base_url: String,
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context: Option<crate::model::ModelContextConfig>,
}

/// A named one-level group of project paths (spec issue #4).
#[derive(Debug, Clone, Serialize, Deserialize, Type, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ProjectFolder {
    pub id: String,
    pub name: String,
    pub project_paths: Vec<String>,
    /// v1.5.0 (#124): the folder's self-written intro (文件夹自述) — plain
    /// text the in-app form edits; the setlist export later synthesizes it
    /// into the exported README.md. `None` = never written (empty state);
    /// pre-v1.5.0 preference files serde-default here, so old data loads
    /// as the empty state with no migration step. App-local, never touches
    /// project manifests; rides the project-index persistence.
    #[serde(default)]
    pub intro: Option<String>,
}

impl Default for AppPreferences {
    fn default() -> Self {
        Self {
            recent_hosts: Vec::new(),
            controller_mapping: None,
            last_performance_role: PerformanceRole::default(),
            theme: "system".to_string(),
            color_theme: default_color_theme(),
            hide_bottom_bar_text: false,
            hidden_bottom_bar_items: Vec::new(),
            language: None, // None means use system locale
            output_device: None,
            output_device_uid: None,
            input_device_uid: None,
            sample_rate: None,
            osc_targets: HashMap::new(),
            recent_projects: Vec::new(),
            recent_creation_projects: Vec::new(),
            last_creation_parent: None,
            project_folders: Vec::new(),
            project_display_names: HashMap::new(),
            project_manifest_names: HashMap::new(),
            offered_utilities: Vec::new(),
            node_name: None,
            hub_url: None,
            hub_token: None,
            hub_rooms: HashMap::new(),
            projection_zoom: None,
            https_domain: None,
            https_port: None,
            https_enabled: None,
            dns_enabled: None,
            lan_ip: None,
            model_service: None,
            git_name: None,
            git_email: None,
            model_context_profiles: Vec::new(),
            assistant_monitor_ratio: None,
        }
    }
}

impl AppPreferences {
    /// Issue #20: the App's effective audio sample rate. An unset
    /// preference resolves to [`DEFAULT_SAMPLE_RATE`] so existing installs
    /// see no behaviour change.
    pub fn effective_sample_rate(&self) -> u32 {
        self.sample_rate.unwrap_or(DEFAULT_SAMPLE_RATE)
    }
}

#[cfg(test)]
mod performance_role_preferences_tests {
    use super::*;

    #[test]
    fn legacy_preferences_default_to_host_without_losing_saved_fields() {
        let legacy: AppPreferences = serde_json::from_str(
            r#"{"theme":"dark","nodeName":"Stage Mac","recentProjects":["/score"]}"#,
        )
        .unwrap();
        assert_eq!(
            AppPreferences::default().last_performance_role,
            PerformanceRole::Host
        );
        assert_eq!(legacy.last_performance_role, PerformanceRole::Host);
        assert_eq!(legacy.theme, "dark");
        assert_eq!(legacy.node_name.as_deref(), Some("Stage Mac"));
        assert_eq!(legacy.recent_projects, vec!["/score"]);
    }

    #[test]
    fn typed_performance_roles_round_trip_through_camel_case_preferences() {
        for (role, wire) in [
            (PerformanceRole::Host, "host"),
            (PerformanceRole::Client, "client"),
        ] {
            let saved = AppPreferences {
                last_performance_role: role,
                node_name: Some("Stage Mac".into()),
                ..AppPreferences::default()
            };
            let value = serde_json::to_value(&saved).unwrap();
            assert_eq!(value["lastPerformanceRole"], wire);
            assert!(value.get("last_performance_role").is_none());
            let restored: AppPreferences = serde_json::from_value(value).unwrap();
            assert_eq!(restored.last_performance_role, role);
            assert_eq!(restored.node_name, saved.node_name);
        }
    }

    #[test]
    fn invalid_role_fields_fall_back_to_host_without_resetting_other_preferences() {
        for invalid in [
            serde_json::Value::Null,
            serde_json::json!("unknown"),
            serde_json::json!("HOST"),
            serde_json::json!(""),
            serde_json::json!(false),
            serde_json::json!(1),
            serde_json::json!([]),
            serde_json::json!({ "role": "client" }),
        ] {
            let value = serde_json::json!({
                "theme": "dark",
                "colorTheme": "sand",
                "nodeName": "Stage Mac",
                "sampleRate": 96000,
                "recentProjects": ["/score"],
                "lastPerformanceRole": invalid,
            });
            let restored: AppPreferences = serde_json::from_value(value).unwrap();
            assert_eq!(restored.last_performance_role, PerformanceRole::Host);
            assert_eq!(restored.theme, "dark");
            assert_eq!(restored.color_theme, "sand");
            assert_eq!(restored.node_name.as_deref(), Some("Stage Mac"));
            assert_eq!(restored.sample_rate, Some(96000));
            assert_eq!(restored.recent_projects, vec!["/score"]);
        }
    }

    #[test]
    fn performance_role_type_accepts_only_host_or_client() {
        for role in ["host", "client"] {
            assert!(serde_json::from_value::<PerformanceRole>(serde_json::json!(role)).is_ok());
        }
        for invalid in [
            serde_json::json!("unknown"),
            serde_json::json!(null),
            serde_json::json!(true),
        ] {
            assert!(serde_json::from_value::<PerformanceRole>(invalid).is_err());
        }
    }
}

#[cfg(test)]
mod model_preferences_tests {
    use super::*;

    #[test]
    fn assistant_layout_preferences_restore_and_validate_readable_ratios() {
        let legacy: AppPreferences = serde_json::from_str(r#"{"theme":"system"}"#).unwrap();
        assert_eq!(legacy.assistant_monitor_ratio, None);
        let saved: AppPreferences =
            serde_json::from_str(r#"{"theme":"system","assistantMonitorRatio":0.4}"#).unwrap();
        assert_eq!(saved.assistant_monitor_ratio, Some(0.4));
        assert!(validate_assistant_monitor_ratio(None).is_ok());
        for ratio in [0.25, 0.4, 0.6] {
            assert!(validate_assistant_monitor_ratio(Some(ratio)).is_ok());
        }
        for ratio in [0.0, 0.249, 0.601, f64::NAN, f64::INFINITY] {
            assert!(validate_assistant_monitor_ratio(Some(ratio)).is_err());
        }
    }

    #[test]
    fn model_config_restores_without_a_credential_field() {
        let legacy: AppPreferences = serde_json::from_str(r#"{"theme":"system"}"#).unwrap();
        assert!(legacy.model_service.is_none());
        let saved: AppPreferences = serde_json::from_str(
            r#"{"theme":"system","modelService":{"baseUrl":"https://model.example/v1","model":"chosen-model"}}"#,
        ).unwrap();
        let config = saved.model_service.as_ref().unwrap();
        assert_eq!(config.model, "chosen-model");
        assert_eq!(config.base_url, "https://model.example/v1");
        let value = serde_json::to_value(saved).unwrap();
        assert_eq!(value["modelService"].as_object().unwrap().len(), 2);
    }
}

/// Assistant monitor share of the available discussion/monitor columns.
/// Pixel minimums are additionally enforced by the workspace layout.
pub fn validate_assistant_monitor_ratio(ratio: Option<f64>) -> Result<(), String> {
    if ratio.is_some_and(|ratio| !ratio.is_finite() || !(0.25..=0.6).contains(&ratio)) {
        return Err("Invalid assistant layout ratio".into());
    }
    Ok(())
}

/// New-project parent is an absolute native path, not a filesystem lease.
/// A removed or inaccessible directory remains a valid remembered preference.
pub fn validate_creation_parent_field(parent: Option<&str>) -> Result<(), String> {
    if parent.is_some_and(|path| !std::path::Path::new(path).is_absolute() || path.contains('\0')) {
        return Err("Invalid creation parent: choose an absolute folder path".into());
    }
    Ok(())
}

/// Issue #20: the rate an unset sample-rate preference resolves to. Also
/// the placeholder the manifest parser fills in for a legacy
/// `audio.scsynth.sampleRate` that is absent (see `ScsynthConfig`).
pub const DEFAULT_SAMPLE_RATE: u32 = 48_000;

/// v1.2.3 (issue #38): the value an absent `colorTheme` resolves to — the
/// Pond theme (id renamed from `lavender` in #91; the look is unchanged),
/// which is the pre-v1.2.3 look, so existing installs see no change.
pub fn default_color_theme() -> String {
    "pond".to_string()
}

// ============================================================================
// Validation Functions
// ============================================================================

/// Validates theme value.
pub fn validate_theme(theme: &str) -> Result<(), String> {
    match theme {
        "light" | "dark" | "system" => Ok(()),
        _ => Err("Invalid theme: must be 'light', 'dark', or 'system'".to_string()),
    }
}

/// v1.2.3 (issue #38): validates the color-theme preference against the
/// v1.2.3 theme enum. `midnight` (renamed to `brutal` in #41's second
/// redirect), `lavender` (renamed to `pond` in #91) and `glass` (the
/// abandoned liquid-glass ticket) stay valid persisted values; the
/// frontend maps the first two to their successors and the rest to Pond
/// at render, so no stored preference ever renders wrong. Unsupported
/// values are rejected at the save boundary.
pub fn validate_color_theme(theme: &str) -> Result<(), String> {
    match theme {
        "pond" | "lavender" | "sand" | "stage" | "brutal" | "midnight" | "glass" => Ok(()),
        _ => Err(
            "Invalid colorTheme: must be 'pond', 'lavender', 'sand', 'stage', 'brutal', 'midnight', or 'glass'"
                .to_string(),
        ),
    }
}

/// Issue #20: validates the global sample-rate preference. `Option<u32>`
/// already rules out non-integers and negatives at the serde boundary;
/// this rejects 0 with a readable error.
pub fn validate_sample_rate(rate: Option<u32>) -> Result<(), String> {
    match rate {
        None | Some(1..) => Ok(()),
        Some(0) => Err("Invalid sampleRate: must be a positive integer (Hz)".to_string()),
    }
}

/// #58: validates the per-project telematic room group numbers. The wire
/// room derives as `{manifest.id}_{group}`; groups outside 1..=3 have no
///「Room」dropdown entry and are rejected at the save boundary with a
/// readable error. Non-integers/negatives never get here — `u8` rejects
/// them at the serde boundary.
pub fn validate_hub_rooms(rooms: &HashMap<String, u8>) -> Result<(), String> {
    for (project_id, group) in rooms {
        if !(1..=3).contains(group) {
            return Err(format!(
                "Invalid hubRooms entry for \"{project_id}\": room group must be 1, 2 or 3 (got {group})"
            ));
        }
    }
    Ok(())
}

/// #139: validates the HTTPS-domain preference at the save boundary.
/// `None` and blank are the unset state; a set value must pass the
/// domain rules (`validate_https_domain` in https.rs). The stored value
/// is normalized (lowercased, trimmed) so revalidation and the entry
/// URL never see variant spellings.
pub fn validate_https_domain_field(domain: Option<&str>) -> Result<(), String> {
    match domain.map(str::trim).filter(|d| !d.is_empty()) {
        None => Ok(()),
        Some(domain) => crate::https::validate_https_domain(domain).map(|_| ()),
    }
}

/// #139: validates the HTTPS-port preference. `None` = unset; a set
/// value must be non-privileged (the Host never installs a 443 helper).
pub fn validate_https_port_field(port: Option<u16>) -> Result<(), String> {
    match port {
        None => Ok(()),
        Some(port) => crate::https::validate_https_port(port),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn creation_parent_preferences_keep_legacy_defaults_and_roundtrip_missing_directories() {
        let legacy: AppPreferences = serde_json::from_str(r#"{ "theme": "dark" }"#).unwrap();
        assert_eq!(legacy.last_creation_parent, None);
        let modern: AppPreferences = serde_json::from_str(
            r#"{ "theme": "dark", "lastCreationParent": "/no-longer-existing/工程" }"#,
        )
        .unwrap();
        assert_eq!(
            modern.last_creation_parent.as_deref(),
            Some("/no-longer-existing/工程")
        );
        let restored: AppPreferences =
            serde_json::from_str(&serde_json::to_string(&modern).unwrap()).unwrap();
        assert_eq!(restored.last_creation_parent, modern.last_creation_parent);
        assert!(validate_creation_parent_field(None).is_ok());
        assert!(validate_creation_parent_field(Some("/no-longer-existing/工程")).is_ok());
        for invalid in ["", "relative/folder", "/nul\0path"] {
            assert!(validate_creation_parent_field(Some(invalid)).is_err());
        }
    }

    /// v1.1.2: preference files written before `projectFolders` existed must
    /// load losslessly (serde defaults fill the field in).
    #[test]
    fn deserializes_preferences_without_project_folders() {
        let legacy = r#"{
            "theme": "dark",
            "language": null,
            "outputDevice": "BlackHole 16ch",
            "oscTargets": { "inarticulate-iii": "127.0.0.1:3333" },
            "recentProjects": ["/Users/test/Inarticulate III"]
        }"#;
        let prefs: AppPreferences = serde_json::from_str(legacy).expect("legacy prefs parse");
        assert!(prefs.project_folders.is_empty());
        assert_eq!(prefs.recent_projects, vec!["/Users/test/Inarticulate III"]);
        assert_eq!(prefs.output_device.as_deref(), Some("BlackHole 16ch"));
    }

    #[test]
    fn deserializes_preferences_with_project_folders() {
        let modern = r#"{
            "theme": "system",
            "language": null,
            "recentProjects": ["/a", "/b"],
            "projectFolders": [
                { "id": "f1", "name": "Gig", "projectPaths": ["/a"] }
            ]
        }"#;
        let prefs: AppPreferences = serde_json::from_str(modern).expect("modern prefs parse");
        assert_eq!(prefs.project_folders.len(), 1);
        assert!(prefs.project_display_names.is_empty());
    }

    #[test]
    fn legacy_many_folders_roundtrip_through_a_temporary_preferences_file() {
        let legacy = r#"{
            "theme": "system",
            "recentProjects": ["/one", "/two"],
            "projectFolders": [
                {"id": "a", "name": "Opening", "projectPaths": ["/one"]},
                {"id": "b", "name": "Middle", "projectPaths": ["/two"], "intro": "Tour notes"},
                {"id": "c", "name": "Third", "projectPaths": []},
                {"id": "d", "name": "Finale", "projectPaths": []},
                {"id": "utilities", "name": "Utilities", "projectPaths": []}
            ]
        }"#;
        let prefs: AppPreferences = serde_json::from_str(legacy).unwrap();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("preferences.json");
        std::fs::write(&path, serde_json::to_vec(&prefs).unwrap()).unwrap();
        let restored: AppPreferences =
            serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
        let ids: Vec<_> = restored
            .project_folders
            .iter()
            .map(|folder| folder.id.as_str())
            .collect();
        assert_eq!(ids, ["a", "b", "c", "d", "utilities"]);
        assert_eq!(restored.project_folders[0].project_paths, ["/one"]);
        assert_eq!(restored.project_folders[0].intro, None);
        assert_eq!(
            restored.project_folders[1].intro.as_deref(),
            Some("Tour notes")
        );
        assert_eq!(restored.recent_projects, ["/one", "/two"]);
    }

    /// #147: preference files written before `lanIp` existed must load
    /// losslessly (serde default), and a stored choice must round-trip.
    #[test]
    fn deserializes_preferences_without_lan_ip_and_round_trips_it() {
        let legacy = r#"{
            "theme": "system",
            "language": null,
            "recentProjects": ["/a"]
        }"#;
        let prefs: AppPreferences = serde_json::from_str(legacy).expect("legacy prefs parse");
        assert_eq!(prefs.lan_ip, None);

        let with_choice = serde_json::to_string(&AppPreferences {
            lan_ip: Some("192.168.11.31".to_string()),
            ..AppPreferences::default()
        })
        .expect("prefs serialize");
        let restored: AppPreferences = serde_json::from_str(&with_choice).expect("prefs re-parse");
        assert_eq!(restored.lan_ip.as_deref(), Some("192.168.11.31"));
    }

    /// v1.1.2 T6: preference files written before `projectDisplayNames`
    /// existed must load losslessly (serde default fills the field in).
    #[test]
    fn deserializes_preferences_without_project_display_names() {
        let legacy = r#"{
            "theme": "dark",
            "language": null,
            "recentProjects": ["/Users/test/Inarticulate III"],
            "projectFolders": [
                { "id": "f1", "name": "Gig", "projectPaths": ["/Users/test/Inarticulate III"] }
            ]
        }"#;
        let prefs: AppPreferences = serde_json::from_str(legacy).expect("legacy prefs parse");
        assert!(prefs.project_display_names.is_empty());
        assert_eq!(prefs.project_folders.len(), 1);
    }

    /// v1.5.0 (#124): folders persisted before the `intro` field existed
    /// (both bare and inside preferences) must load losslessly as the
    /// empty state — serde default, no migration step.
    #[test]
    fn deserializes_project_folder_without_intro() {
        let legacy = r#"{
            "theme": "dark",
            "language": null,
            "recentProjects": ["/a"],
            "projectFolders": [
                { "id": "f1", "name": "Gig", "projectPaths": ["/a"] }
            ]
        }"#;
        let prefs: AppPreferences = serde_json::from_str(legacy).expect("legacy prefs parse");
        assert_eq!(prefs.project_folders.len(), 1);
        assert_eq!(prefs.project_folders[0].intro, None);
    }

    /// v1.5.0 (#124): a written intro survives a load-save round trip,
    /// serialized camelCase inside the folder entry like every other
    /// preference field.
    #[test]
    fn roundtrips_project_folder_intro() {
        let modern = r#"{
            "theme": "system",
            "language": null,
            "recentProjects": ["/a"],
            "projectFolders": [
                { "id": "f1", "name": "Gig", "projectPaths": ["/a"], "intro": "Spring tour set" }
            ]
        }"#;
        let prefs: AppPreferences = serde_json::from_str(modern).expect("modern prefs parse");
        assert_eq!(
            prefs.project_folders[0].intro.as_deref(),
            Some("Spring tour set")
        );
        let reserialized = serde_json::to_string(&prefs).expect("prefs serialize");
        assert!(reserialized.contains("\"intro\":\"Spring tour set\""));
    }

    #[test]
    fn roundtrips_project_display_names() {
        let modern = r#"{
            "theme": "system",
            "language": null,
            "recentProjects": ["/a", "/b"],
            "projectDisplayNames": { "/a": "Opening Set" }
        }"#;
        let prefs: AppPreferences = serde_json::from_str(modern).expect("modern prefs parse");
        assert_eq!(
            prefs.project_display_names.get("/a").map(String::as_str),
            Some("Opening Set")
        );
        let reserialized = serde_json::to_string(&prefs).expect("prefs serialize");
        assert!(reserialized.contains("\"projectDisplayNames\""));
    }

    /// v1.2.0 (issue #16): preference files written before
    /// `projectManifestNames` existed must load losslessly (serde default).
    #[test]
    fn deserializes_preferences_without_project_manifest_names() {
        let legacy = r#"{
            "theme": "dark",
            "language": null,
            "recentProjects": ["/a"],
            "projectDisplayNames": { "/a": "Opening Set" }
        }"#;
        let prefs: AppPreferences = serde_json::from_str(legacy).expect("legacy prefs parse");
        assert!(prefs.project_manifest_names.is_empty());
        assert_eq!(prefs.project_display_names.len(), 1);
    }

    #[test]
    fn roundtrips_project_manifest_names() {
        let modern = r#"{
            "theme": "system",
            "language": null,
            "recentProjects": ["/bundles/inarticulate-iii-0.1.0"],
            "projectManifestNames": { "/bundles/inarticulate-iii-0.1.0": "Inarticulate III" }
        }"#;
        let prefs: AppPreferences = serde_json::from_str(modern).expect("modern prefs parse");
        assert_eq!(
            prefs
                .project_manifest_names
                .get("/bundles/inarticulate-iii-0.1.0")
                .map(String::as_str),
            Some("Inarticulate III")
        );
        let reserialized = serde_json::to_string(&prefs).expect("prefs serialize");
        assert!(reserialized.contains("\"projectManifestNames\""));
    }

    /// v1.3.0 (issue #55): preference files written before
    /// `offeredUtilities` existed must load losslessly (serde default).
    #[test]
    fn deserializes_preferences_without_offered_utilities() {
        let legacy = r#"{
            "theme": "dark",
            "language": null,
            "recentProjects": ["/a"]
        }"#;
        let prefs: AppPreferences = serde_json::from_str(legacy).expect("legacy prefs parse");
        assert!(prefs.offered_utilities.is_empty());
    }

    #[test]
    fn roundtrips_offered_utilities() {
        let modern = r#"{
            "theme": "system",
            "language": null,
            "recentProjects": [],
            "offeredUtilities": ["/Applications/PNDS.app/Contents/Resources/utilities/telematic-network-diagnostics"]
        }"#;
        let prefs: AppPreferences = serde_json::from_str(modern).expect("modern prefs parse");
        assert_eq!(prefs.offered_utilities.len(), 1);
        let reserialized = serde_json::to_string(&prefs).expect("prefs serialize");
        assert!(reserialized.contains("\"offeredUtilities\""));
    }

    /// Issue #20: preference files written before `sampleRate` existed must
    /// load losslessly (serde default fills the field in), and an unset
    /// preference resolves to the 48000 fallback.
    #[test]
    fn deserializes_preferences_without_sample_rate() {
        let legacy = r#"{
            "theme": "dark",
            "language": null,
            "recentProjects": ["/a"]
        }"#;
        let prefs: AppPreferences = serde_json::from_str(legacy).expect("legacy prefs parse");
        assert_eq!(prefs.sample_rate, None);
        assert_eq!(prefs.effective_sample_rate(), 48_000);
    }

    #[test]
    fn defaults_and_roundtrips_hide_bottom_bar_text() {
        let legacy: AppPreferences =
            serde_json::from_str(r#"{ "theme": "system" }"#).expect("legacy prefs parse");
        assert!(!legacy.hide_bottom_bar_text);
        assert!(!AppPreferences::default().hide_bottom_bar_text);

        let saved = AppPreferences {
            hide_bottom_bar_text: true,
            ..legacy
        };
        let written = serde_json::to_string(&saved).expect("prefs serialize");
        let restored: AppPreferences = serde_json::from_str(&written).expect("prefs reparse");
        assert!(restored.hide_bottom_bar_text);
    }

    #[test]
    fn hidden_bottom_bar_items_default_to_visible_and_preserve_future_ids() {
        let legacy: AppPreferences =
            serde_json::from_str(r#"{ "theme": "system" }"#).expect("legacy prefs parse");
        assert!(legacy.hidden_bottom_bar_items.is_empty());
        assert!(AppPreferences::default().hidden_bottom_bar_items.is_empty());
        let saved = AppPreferences {
            hidden_bottom_bar_items: vec!["audio".to_string(), "future-control".to_string()],
            ..legacy
        };
        let written = serde_json::to_string(&saved).expect("prefs serialize");
        let restored: AppPreferences = serde_json::from_str(&written).expect("prefs reparse");
        assert_eq!(
            restored.hidden_bottom_bar_items,
            saved.hidden_bottom_bar_items
        );
    }

    /// v1.5.0: preference files written before `projectionZoom` existed
    /// load as the unset zoom (serde default), and the value round-trips.
    #[test]
    fn deserializes_and_roundtrips_projection_zoom() {
        let legacy = r#"{ "theme": "dark" }"#;
        let prefs: AppPreferences = serde_json::from_str(legacy).expect("legacy prefs parse");
        assert_eq!(prefs.projection_zoom, None);

        let modern = r#"{ "theme": "dark", "projectionZoom": 130 }"#;
        let prefs: AppPreferences = serde_json::from_str(modern).expect("modern prefs parse");
        assert_eq!(prefs.projection_zoom, Some(130));
        let written = serde_json::to_string(&prefs).expect("prefs serialize");
        let reread: AppPreferences = serde_json::from_str(&written).expect("prefs reparse");
        assert_eq!(reread.projection_zoom, Some(130));
    }

    #[test]
    fn roundtrips_sample_rate() {
        let modern = r#"{
            "theme": "system",
            "language": null,
            "recentProjects": ["/a"],
            "sampleRate": 96000
        }"#;
        let prefs: AppPreferences = serde_json::from_str(modern).expect("modern prefs parse");
        assert_eq!(prefs.sample_rate, Some(96_000));
        assert_eq!(prefs.effective_sample_rate(), 96_000);
        let reserialized = serde_json::to_string(&prefs).expect("prefs serialize");
        assert!(reserialized.contains("\"sampleRate\""));
    }

    /// Issue #20: the save path must reject a non-positive sample rate with
    /// a readable error. Non-integers/negatives never get here — the
    /// `Option<u32>` type rejects them at the serde boundary.
    #[test]
    fn validates_sample_rate() {
        assert!(validate_sample_rate(None).is_ok());
        assert!(validate_sample_rate(Some(48_000)).is_ok());
        let err = validate_sample_rate(Some(0)).expect_err("0 Hz must be rejected");
        assert!(
            err.contains("positive integer"),
            "readable error, got: {err}"
        );
    }

    /// v1.2.3 (issue #38): preference files written before `colorTheme`
    /// existed must load as the default Lavender theme (serde default fills
    /// the field in), and the legacy `theme` field round-trips untouched.
    #[test]
    fn deserializes_preferences_without_color_theme() {
        let legacy = r#"{
            "theme": "dark",
            "language": null,
            "recentProjects": ["/a"]
        }"#;
        let prefs: AppPreferences = serde_json::from_str(legacy).expect("legacy prefs parse");
        assert_eq!(prefs.color_theme, "pond");
        assert_eq!(prefs.theme, "dark");
    }

    /// v1.2.3 (issue #38): a saved color theme survives a load-save round
    /// trip, and the field serializes camelCase like every other preference.
    #[test]
    fn roundtrips_color_theme() {
        let modern = r#"{
            "theme": "system",
            "colorTheme": "sand",
            "language": null,
            "recentProjects": ["/a"]
        }"#;
        let prefs: AppPreferences = serde_json::from_str(modern).expect("modern prefs parse");
        assert_eq!(prefs.color_theme, "sand");
        let reserialized = serde_json::to_string(&prefs).expect("prefs serialize");
        assert!(reserialized.contains("\"colorTheme\":\"sand\""));
    }

    /// v1.2.3 (issue #38): the whole v1.2.3 theme enum validates — the
    /// shipped names plus the legacy persisted values (`midnight` renamed
    /// to `brutal`, `lavender` renamed to `pond` in #91, `glass`
    /// abandoned); anything else is rejected with a readable error at
    /// the save boundary.
    #[test]
    fn validates_color_theme() {
        for theme in [
            "pond", "lavender", "sand", "stage", "brutal", "midnight", "glass",
        ] {
            assert!(validate_color_theme(theme).is_ok(), "{theme} must be valid");
        }
        assert_eq!(default_color_theme(), "pond");
        let err = validate_color_theme("banana").expect_err("must be rejected");
        assert!(
            err.contains("Invalid colorTheme"),
            "readable error, got: {err}"
        );
    }

    /// v1.4.0 (#58): preference files written before the telematic node
    /// fields existed must load losslessly (serde defaults fill them in).
    #[test]
    fn deserializes_preferences_without_node_fields() {
        let legacy = r#"{
            "theme": "dark",
            "language": null,
            "recentProjects": ["/a"]
        }"#;
        let prefs: AppPreferences = serde_json::from_str(legacy).expect("legacy prefs parse");
        assert_eq!(prefs.node_name, None);
        assert_eq!(prefs.hub_url, None);
        assert_eq!(prefs.hub_token, None);
        assert!(prefs.hub_rooms.is_empty());
    }

    /// v1.4.0 (#58): the node identity trio and the per-project room groups
    /// survive a load-save round trip, each in its own field — the token
    /// never rides the hub URL.
    #[test]
    fn roundtrips_node_fields_and_hub_rooms() {
        let modern = r#"{
            "theme": "system",
            "language": null,
            "recentProjects": [],
            "nodeName": "Concert-MacBook",
            "hubUrl": "wss://hub.example.org:3000",
            "hubToken": "secret-token",
            "hubRooms": { "telematic-network-diagnostics": 2, "inarticulate-iii": 3 }
        }"#;
        let prefs: AppPreferences = serde_json::from_str(modern).expect("modern prefs parse");
        assert_eq!(prefs.node_name.as_deref(), Some("Concert-MacBook"));
        assert_eq!(prefs.hub_url.as_deref(), Some("wss://hub.example.org:3000"));
        assert_eq!(prefs.hub_token.as_deref(), Some("secret-token"));
        assert_eq!(
            prefs.hub_rooms.get("telematic-network-diagnostics"),
            Some(&2)
        );
        let reserialized = serde_json::to_string(&prefs).expect("prefs serialize");
        assert!(reserialized.contains("\"nodeName\":\"Concert-MacBook\""));
        assert!(reserialized.contains("\"hubToken\":\"secret-token\""));
        assert!(reserialized.contains("\"hubRooms\""));
        // The token stays its own field — it never leaks into the URL.
        assert!(!prefs.hub_url.unwrap().contains("secret-token"));
    }

    /// v1.4.0 (#58): the save boundary rejects room groups outside the
    ///「Room」dropdown's 1..=3 with a readable error naming the project.
    #[test]
    fn validates_hub_rooms() {
        let ok = [
            ("a".to_string(), 1u8),
            ("b".to_string(), 2),
            ("c".to_string(), 3),
        ]
        .into_iter()
        .collect();
        assert!(validate_hub_rooms(&ok).is_ok());

        let bad = [("telematic-network-diagnostics".to_string(), 0u8)]
            .into_iter()
            .collect();
        let err = validate_hub_rooms(&bad).expect_err("group 0 must be rejected");
        assert!(err.contains("room group must be 1, 2 or 3"), "got: {err}");
        assert!(err.contains("telematic-network-diagnostics"), "got: {err}");

        let bad = [("x".to_string(), 4u8)].into_iter().collect();
        assert!(validate_hub_rooms(&bad).is_err());
    }

    /// #139: preference files written before the HTTPS fields existed
    /// load as the unset state (serde defaults), and the fields
    /// round-trip camelCase like every other preference.
    #[test]
    fn deserializes_and_roundtrips_https_fields() {
        let legacy = r#"{ "theme": "dark" }"#;
        let prefs: AppPreferences = serde_json::from_str(legacy).expect("legacy prefs parse");
        assert_eq!(prefs.https_domain, None);
        assert_eq!(prefs.https_port, None);

        let modern = r#"{ "theme": "dark", "httpsDomain": "show.example.org", "httpsPort": 8443 }"#;
        let prefs: AppPreferences = serde_json::from_str(modern).expect("modern prefs parse");
        assert_eq!(prefs.https_domain.as_deref(), Some("show.example.org"));
        assert_eq!(prefs.https_port, Some(8443));
        let written = serde_json::to_string(&prefs).expect("prefs serialize");
        let reread: AppPreferences = serde_json::from_str(&written).expect("prefs reparse");
        assert_eq!(reread.https_domain.as_deref(), Some("show.example.org"));
        assert_eq!(reread.https_port, Some(8443));
    }

    /// #139: the save boundary validates the HTTPS fields — a real DNS
    /// domain (blank = unset) and a non-privileged port. Readable errors
    /// name the rejection.
    #[test]
    fn validates_https_preference_fields() {
        assert!(validate_https_domain_field(None).is_ok());
        assert!(validate_https_domain_field(Some("")).is_ok());
        assert!(validate_https_domain_field(Some("  ")).is_ok());
        assert!(validate_https_domain_field(Some("show.example.org")).is_ok());
        let err = validate_https_domain_field(Some("https://show.example.org"))
            .expect_err("URL spelling must be rejected");
        assert!(err.contains("bare domain"), "got: {err}");
        let err =
            validate_https_domain_field(Some("192.168.1.10")).expect_err("IP must be rejected");
        assert!(err.contains("IP address"), "got: {err}");

        assert!(validate_https_port_field(None).is_ok());
        assert!(validate_https_port_field(Some(8443)).is_ok());
        let err = validate_https_port_field(Some(443)).expect_err("443 must be rejected");
        assert!(err.contains("non-privileged"), "got: {err}");
    }
}

pub fn validate_git_identity_fields(name: Option<&str>, email: Option<&str>) -> Result<(), String> {
    for (field, value, limit) in [("name", name, 128), ("email", email, 254)] {
        if value.is_some_and(|value| {
            value.chars().count() > limit
                || value
                    .chars()
                    .any(|char| char.is_control() || matches!(char, '<' | '>'))
        }) {
            return Err(format!("Invalid Git {field}"));
        }
    }
    Ok(())
}

#[cfg(test)]
mod git_identity_tests {
    use super::*;
    #[test]
    fn defaults_round_trip_without_affecting_legacy_preferences() {
        let legacy: AppPreferences = serde_json::from_str(r#"{"theme":"system"}"#).unwrap();
        assert!(legacy.git_name.is_none());
        assert!(legacy.git_email.is_none());
        let saved = AppPreferences {
            git_name: Some("Composer".into()),
            git_email: Some("composer@example.com".into()),
            ..legacy
        };
        let restored: AppPreferences =
            serde_json::from_str(&serde_json::to_string(&saved).unwrap()).unwrap();
        assert_eq!(restored.git_name.as_deref(), Some("Composer"));
        assert_eq!(restored.git_email.as_deref(), Some("composer@example.com"));
        assert!(validate_git_identity_fields(Some("bad\nname"), None).is_err());
        assert!(validate_git_identity_fields(None, Some(&"a".repeat(255))).is_err());
    }
}

#[cfg(test)]
mod removed_terminal_command_tests {
    use super::AppPreferences;

    #[test]
    fn ignores_the_removed_command_without_losing_other_preferences() {
        let restored: AppPreferences = serde_json::from_str(
            r#"{"theme":"system","language":"zh-CN","terminalLaunchCommand":"codex --resume"}"#,
        )
        .unwrap();
        let saved = serde_json::to_value(restored).unwrap();
        assert_eq!(saved["theme"], "system");
        assert_eq!(saved["language"], "zh-CN");
        assert!(saved.get("terminalLaunchCommand").is_none());
    }
}
