//! PNDS setlist export service (v1.4.0, issues #59 + #63, spec #57).
//!
//! An export directory is a wholly-copyable handover unit: each member
//! project's `.pnds` (packer name `<sanitized name>-<version>.pnds`), a
//! `set.json` describing the set, and the folder's self-description
//! `README.md` (v1.5.0, #126 — the frontend composes it from the
//! folder's name + intro, and the import parses the intro back out;
//! the pre-v1.5.0 import-instructions `README.txt` is retired). The
//! set.json body itself is assembled and serialized by the frontend
//! (`src/lib/setlist.ts` pins the schema — the field set is a UI concern,
//! and hand-editability is the format's point); this module owns the
//! on-disk work: the packability gate, the per-project describe the
//! frontend assembles from, packing into the chosen directory, the two
//! text files, and — for the import (#63) — reading a directory back:
//! the raw set.json body, the README.md body, and the identity probe of
//! every `.pnds` beside it.
//!
//! All functions here are path-based (no AppHandle) so the export and
//! import flows are testable with tempdir fixtures, like `bundle.rs`.

use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::HashSet;
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};

use crate::project::bundle;

/// The setlist's manifest file inside an export directory.
pub const SETLIST_FILE_NAME: &str = "set.json";

/// The folder self-description file beside it — the folder's name + intro
/// in markdown, composed by the frontend (#126) and parsed back on
/// import.
pub const SETLIST_README_FILE_NAME: &str = "README.md";

/// The pre-v1.5.0 import-instructions file (#126 retires it): an export
/// best-effort removes a stale one so a re-export owns its directory's
/// file set. The import never reads it — a directory with only this is
/// a legacy export whose intro lands on the empty state.
const LEGACY_README_FILE_NAME: &str = "README.txt";

/// v1.4.0 (#59): what the frontend needs to assemble one set.json entry —
/// the manifest identity plus the `.pnds` file name the export will
/// produce. `path` rides along so the caller pairs infos with its request
/// order explicitly.
#[derive(Debug, Clone, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SetlistProjectInfo {
    pub path: String,
    pub id: String,
    pub version: String,
    /// The manifest's declared default audio mode.
    pub default_audio_mode: crate::types::AudioMode,
    /// The artifact this export writes, with a suffix when names collide.
    pub file_name: String,
}

/// v1.4.0 (#59): the finished export's location (Finder reveal target).
#[derive(Debug, Clone, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SetlistExportResult {
    pub output_dir: String,
}

/// v1.4.0 (#63): one `.pnds` found in an export directory, with the
/// identity the import matches entries on.
#[derive(Debug, Clone, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SetlistBundleFile {
    pub path: String,
    pub file_name: String,
    pub id: String,
    pub version: String,
}

/// v1.4.0 (#63): what the import reads out of an export directory — the
/// raw set.json body (the frontend's `parseSetlist` is the validation
/// seam; this side only proves the file exists and reads), the README.md
/// body (#126: the folder 自述 the import parses the intro back from),
/// plus every `.pnds` beside it with its probed identity.
#[derive(Debug, Clone, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SetlistReadout {
    pub setlist_json: String,
    pub bundles: Vec<SetlistBundleFile>,
    /// #126: `None` when the directory holds no README.md (pre-v1.5.0
    /// exports carry README.txt only) or it is unreadable — the intro
    /// then lands on its empty state. Lenient by design: this is
    /// matching data, not validation, and an error here would reroute
    /// the open flow away from a valid set.
    pub readme: Option<String>,
}

/// The export pre-flight: every path through the same packability gate a
/// pack would run (full manifest validation, dependency check), plus the
/// identity and derived file name the frontend needs for set.json. The
/// first failing path aborts with its name in the error — nothing has
/// been written yet.
pub fn describe_projects(project_paths: &[String]) -> Result<Vec<SetlistProjectInfo>, String> {
    if project_paths.is_empty() {
        return Err("The export holds no projects".to_string());
    }
    let mut infos = Vec::with_capacity(project_paths.len());
    let mut names = HashSet::new();
    for path in project_paths {
        let (manifest, output) =
            bundle::validate_packable(&PathBuf::from(path)).map_err(|e| format!("{path}: {e}"))?;
        let original = output_file_name(&output)?;
        let stem = original.trim_end_matches(".pnds");
        let mut file_name = original.clone();
        let mut suffix = 1;
        while !names.insert(file_name.to_lowercase()) {
            suffix += 1;
            file_name = format!("{stem}-{suffix}.pnds");
        }
        infos.push(SetlistProjectInfo {
            path: path.clone(),
            id: manifest.id,
            version: manifest.version,
            default_audio_mode: manifest.audio.default_mode,
            file_name,
        });
    }
    Ok(infos)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExportPlan {
    format_version: u32,
    projects: Vec<PlannedBundle>,
}

#[derive(Deserialize)]
struct PlannedBundle {
    id: String,
    version: String,
    file: String,
}

/// Resolve the same naming plan as preflight, then privately pack and verify
/// every selected version before publishing the new export.
pub fn export_setlist(
    dest_dir: &Path,
    project_paths: &[String],
    setlist_json: &str,
    readme_md: &str,
    packed_with: &str,
    progress: &dyn Fn(usize, usize, &str),
) -> Result<SetlistExportResult, String> {
    let projects = describe_projects(project_paths)?;
    let plan: ExportPlan = serde_json::from_str(setlist_json)
        .map_err(|error| format!("Invalid setlist export plan: {error}"))?;
    let mut identities = HashSet::new();
    if plan.format_version != 1
        || plan.projects.len() != projects.len()
        || projects
            .iter()
            .zip(&plan.projects)
            .any(|(actual, expected)| {
                actual.id != expected.id
                    || actual.version != expected.version
                    || actual.file_name != expected.file
                    || !identities.insert((&actual.id, &actual.version))
            })
    {
        return Err(
            "The setlist projects or versions changed after checking. Retry exporting.".into(),
        );
    }
    fs::create_dir_all(dest_dir)
        .map_err(|error| format!("Failed to create {}: {error}", dest_dir.display()))?;
    let staging = tempfile::Builder::new()
        .prefix(".pnds-setlist-")
        .tempdir_in(dest_dir)
        .map_err(|error| format!("Could not stage the setlist export: {error}"))?;
    for (index, project) in projects.iter().enumerate() {
        progress(index, projects.len(), &project.file_name);
        bundle::pack_project_at(
            Path::new(&project.path),
            Some(&staging.path().join(&project.file_name)),
            false,
            packed_with,
        )?;
    }
    for project in &projects {
        let actual = probe_bundle_identity(&staging.path().join(&project.file_name));
        if actual.is_none_or(|(id, version)| id != project.id || version != project.version) {
            return Err(format!(
                "The project ID or version changed during export: {}",
                project.path
            ));
        }
    }
    for (name, text) in [
        (SETLIST_README_FILE_NAME, readme_md),
        (SETLIST_FILE_NAME, setlist_json),
    ] {
        fs::write(staging.path().join(name), text)
            .map_err(|error| format!("Failed to write {name}: {error}"))?;
    }
    let files = projects
        .iter()
        .map(|project| project.file_name.as_str())
        .chain([SETLIST_README_FILE_NAME, SETLIST_FILE_NAME]);
    publish_export(dest_dir, staging, files)?;
    let _ = fs::remove_file(dest_dir.join(LEGACY_README_FILE_NAME));
    Ok(SetlistExportResult {
        output_dir: dest_dir.to_string_lossy().into_owned(),
    })
}

fn publish_export<'a>(
    dest: &Path,
    staging: tempfile::TempDir,
    files: impl Iterator<Item = &'a str>,
) -> Result<(), String> {
    let backups = staging.path().join("previous");
    fs::create_dir(&backups).map_err(|error| error.to_string())?;
    let mut published = Vec::new();
    let result = (|| {
        for name in files {
            let target = dest.join(name);
            let has_backup = match fs::symlink_metadata(&target) {
                Ok(metadata) if metadata.file_type().is_file() => {
                    fs::rename(&target, backups.join(name))?;
                    true
                }
                Ok(_) => {
                    return Err(std::io::Error::other(format!(
                        "Export target is not a regular file: {}",
                        target.display()
                    )))
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => false,
                Err(error) => return Err(error),
            };
            let promoted = fs::rename(staging.path().join(name), &target);
            published.push((name, has_backup, promoted.is_ok()));
            promoted?;
        }
        Ok(())
    })();
    if let Err(error) = result {
        let mut restored = true;
        for (name, has_backup, promoted) in published.into_iter().rev() {
            let target = dest.join(name);
            if has_backup {
                restored &= fs::rename(backups.join(name), &target).is_ok();
            } else if promoted {
                restored &= fs::remove_file(&target).is_ok();
            }
        }
        if !restored {
            let recovery = staging.keep();
            return Err(format!(
                "Setlist export failed: {error}. Recovery files are in {}",
                recovery.display()
            ));
        }
        return Err(format!("Setlist export failed: {error}"));
    }
    Ok(())
}

/// The file name half of `bundle_output_path` — the one derivation shared
/// by describe and export so a set.json `file` hint always matches the
/// artifact the export actually writes.
fn output_file_name(output: &Path) -> Result<String, String> {
    output
        .file_name()
        .and_then(|name| name.to_str())
        .map(str::to_string)
        .ok_or_else(|| format!("No file name in {}", output.display()))
}

// ─────────────────────────── reading (#63) ───────────────────────────

/// v1.4.0 (#63): reads an export directory for the import. The raw
/// set.json body comes back untouched (the frontend's `parseSetlist`
/// validates); the README.md body rides along for the intro read-back
/// (#126 — leniently: absent or unreadable reads as `None`, never an
/// error); every `.pnds` beside it is probed for its manifest
/// identity, in file-name order so duplicate identities resolve
/// deterministically. Directories without a `set.json` are an error —
/// the routing seam reads exactly that as "not a setlist export".
pub fn read_setlist(dir: &Path) -> Result<SetlistReadout, String> {
    let setlist_path = dir.join(SETLIST_FILE_NAME);
    if !setlist_path.is_file() {
        return Err(format!("No {SETLIST_FILE_NAME} in {}", dir.display()));
    }
    let setlist_json = fs::read_to_string(&setlist_path)
        .map_err(|e| format!("Failed to read {}: {e}", setlist_path.display()))?;
    let readme = fs::read_to_string(dir.join(SETLIST_README_FILE_NAME)).ok();

    let mut names: Vec<String> = Vec::new();
    let entries =
        fs::read_dir(dir).map_err(|e| format!("Failed to read {}: {e}", dir.display()))?;
    for entry in entries.filter_map(|e| e.ok()) {
        let name = entry.file_name().to_string_lossy().into_owned();
        if entry.path().is_file() && name.to_lowercase().ends_with(".pnds") {
            names.push(name);
        }
    }
    names.sort();

    let mut bundles = Vec::with_capacity(names.len());
    for name in &names {
        let path = dir.join(name);
        // A lenient probe: an unreadable archive is skipped, not fatal —
        // the install (the real gate) reports the readable error for a
        // bundle the set actually claims.
        if let Some((id, version)) = probe_bundle_identity(&path) {
            bundles.push(SetlistBundleFile {
                path: path.to_string_lossy().into_owned(),
                file_name: name.clone(),
                id,
                version,
            });
        }
    }
    Ok(SetlistReadout {
        setlist_json,
        readme,
        bundles,
    })
}

/// The single-root-zip identity probe: a bundle whose one root directory
/// holds a readable `manifest.json` yields its `id` + `version`. Anything
/// else reads as `None` — this is matching data, not validation; the
/// install step remains the gate.
fn probe_bundle_identity(path: &Path) -> Option<(String, String)> {
    let file = File::open(path).ok()?;
    let mut archive = zip::ZipArchive::new(file).ok()?;
    let root = single_root_name(&mut archive)?;
    let mut entry = archive.by_name(&format!("{root}/manifest.json")).ok()?;
    let mut body = String::new();
    entry.read_to_string(&mut body).ok()?;
    let manifest: serde_json::Value = serde_json::from_str(&body).ok()?;
    let id = manifest.get("id")?.as_str()?.to_string();
    let version = manifest.get("version")?.as_str()?.to_string();
    Some((id, version))
}

/// The one top-level directory every entry lives under, or `None` for
/// anything else (multiple roots, stray top-level files). Standard zip
/// writers emit explicit `<root>/` directory entries; those count as the
/// root, not as strays.
fn single_root_name(archive: &mut zip::ZipArchive<File>) -> Option<String> {
    let mut roots: Vec<String> = Vec::new();
    for index in 0..archive.len() {
        let entry = archive.by_index(index).ok()?;
        let is_dir_entry = entry.name().ends_with('/');
        let name = entry.name().trim_end_matches('/');
        let mut components = Path::new(name).components();
        let Some(top) = components.next() else {
            continue;
        };
        let top = top.as_os_str().to_string_lossy().into_owned();
        let deeper = components.next().is_some();
        if !deeper && !is_dir_entry {
            // Only the metadata entry may sit at the top level — and it is
            // not a root.
            if name == bundle::METADATA_ENTRY {
                continue;
            }
            return None; // a stray top-level file — not our layout
        }
        if !roots.contains(&top) {
            roots.push(top);
        }
    }
    if roots.len() == 1 {
        roots.pop()
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    const APP_VERSION: &str = "1.4.0-test";

    /// A minimal packable project (the bundle tests' fixture shape) with
    /// parameterized identity and audio mode. `internal` mode demands a
    /// synthdef artifact, so the fixture declares one only for it.
    fn fixture_project(dir: &Path, id: &str, name: &str, version: &str, mode: &str) {
        fs::create_dir_all(dir.join("node_modules/ws")).unwrap();
        fs::write(dir.join("server.js"), "// score server").unwrap();
        fs::write(dir.join("node_modules/ws/index.js"), "// ws").unwrap();
        fs::write(
            dir.join("package.json"),
            r#"{ "dependencies": { "ws": "^8.0.0" } }"#,
        )
        .unwrap();
        let synthdefs = if mode == "internal" {
            fs::create_dir_all(dir.join("supercollider/synthdefs")).unwrap();
            fs::write(dir.join("supercollider/synthdefs/p.scsyndef"), b"SCgf").unwrap();
            let path = "supercollider/synthdefs/p.scsyndef";
            format!(
                ", \"synthdefs\": [\"{path}\"], \"scsynth\": {{ \"sampleRate\": 48000, \"blockSize\": 64, \"audioBusChannels\": 128 }}"
            )
        } else {
            String::new()
        };
        fs::write(
            dir.join("manifest.json"),
            format!(
                r#"{{
                  "schemaVersion": 1,
                  "id": "{id}",
                  "name": "{name}",
                  "version": "{version}",
                  "scoreServer": {{ "entry": "server.js", "workingDirectory": ".", "performerPort": 6868, "monitorPort": 6869 }},
                  "audio": {{ "defaultMode": "{mode}", "supportedModes": ["{mode}"]{synthdefs} }}
                }}"#
            ),
        )
        .unwrap();
    }

    fn export_json(name: &str, projects: &[(&str, &str, &str)]) -> String {
        serde_json::json!({
            "formatVersion": 1,
            "name": name,
            "projects": projects.iter().map(|&(id, version, file)| {
                serde_json::json!({ "id": id, "version": version, "file": file })
            }).collect::<Vec<_>>(),
        })
        .to_string()
            + "\n"
    }

    fn describe(path: &str) -> SetlistProjectInfo {
        let infos = describe_projects(&[path.to_string()]).unwrap();
        infos.into_iter().next().unwrap()
    }

    #[test]
    fn describe_reports_identity_mode_and_derived_file_name() {
        let parent = tempfile::tempdir().unwrap();
        let project = parent.path().join("Proj A");
        fs::create_dir_all(&project).unwrap();
        fixture_project(&project, "proj-a", "Proj A", "1.2.0", "external");

        let info = describe(&project.to_string_lossy());
        assert_eq!(info.path, project.to_string_lossy());
        assert_eq!(info.id, "proj-a");
        assert_eq!(info.version, "1.2.0");
        assert_eq!(info.default_audio_mode, crate::types::AudioMode::External);
        assert_eq!(info.file_name, "Proj A-1.2.0.pnds");
    }

    #[test]
    fn describe_refuses_empty_and_unpackable_projects() {
        let err = describe_projects(&[]).unwrap_err();
        assert!(err.contains("no projects"), "unexpected: {err}");

        let parent = tempfile::tempdir().unwrap();
        let project = parent.path().join("Broken");
        fs::create_dir_all(&project).unwrap();
        // No manifest at all — the error must name the project path.
        let err = describe_projects(&[project.to_string_lossy().into_owned()]).unwrap_err();
        assert!(
            err.contains("Broken") && err.contains("manifest"),
            "unexpected: {err}"
        );
    }

    /// v1.4.0 (user report after #59): one progress step per project, in
    /// list order, naming the artifact about to be packed — and a failed
    /// export stops announcing at the failure.
    #[test]
    fn export_reports_progress_per_project_and_stops_on_failure() {
        let parent = tempfile::tempdir().unwrap();
        let good = parent.path().join("Good");
        let other = parent.path().join("Other");
        let broken = parent.path().join("Broken");
        for dir in [&good, &other, &broken] {
            fs::create_dir_all(dir).unwrap();
        }
        fixture_project(&good, "good", "Good", "1.0.0", "external");
        fixture_project(&other, "other", "Other", "2.0.0", "external");
        fixture_project(&broken, "broken", "Broken", "3.0.0", "external");
        fs::remove_dir_all(broken.join("node_modules")).unwrap();

        let dest = parent.path().join("Export");
        type Steps = std::sync::Arc<std::sync::Mutex<Vec<(usize, usize, String)>>>;
        let recorder = |steps: Steps| {
            move |done: usize, total: usize, name: &str| {
                steps.lock().unwrap().push((done, total, name.to_string()));
            }
        };

        let ok_steps: Steps = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        export_setlist(
            &dest,
            &[
                good.to_string_lossy().into_owned(),
                other.to_string_lossy().into_owned(),
            ],
            &export_json(
                "Progress",
                &[
                    ("good", "1.0.0", "Good-1.0.0.pnds"),
                    ("other", "2.0.0", "Other-2.0.0.pnds"),
                ],
            ),
            "readme\n",
            APP_VERSION,
            &recorder(ok_steps.clone()),
        )
        .unwrap();
        assert_eq!(
            ok_steps.lock().unwrap().as_slice(),
            &[
                (0, 2, "Good-1.0.0.pnds".to_string()),
                (1, 2, "Other-2.0.0.pnds".to_string()),
            ]
        );

        // Preflight checks the whole set before announcing a pack.
        let fail_steps: Steps = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let err = export_setlist(
            &dest,
            &[
                good.to_string_lossy().into_owned(),
                broken.to_string_lossy().into_owned(),
            ],
            &export_json(
                "Progress",
                &[
                    ("good", "1.0.0", "Good-1.0.0.pnds"),
                    ("broken", "3.0.0", "Broken-3.0.0.pnds"),
                ],
            ),
            "readme\n",
            APP_VERSION,
            &recorder(fail_steps.clone()),
        )
        .unwrap_err();
        assert!(err.contains("Broken"), "unexpected: {err}");
        assert!(fail_steps.lock().unwrap().is_empty());
    }

    #[test]
    fn export_writes_pnds_setlist_and_readme_in_the_directory() {
        let parent = tempfile::tempdir().unwrap();
        let first = parent.path().join("First");
        let second = parent.path().join("Second");
        fs::create_dir_all(&first).unwrap();
        fs::create_dir_all(&second).unwrap();
        fixture_project(&first, "first", "First", "1.0.0", "internal");
        fixture_project(&second, "second", "Second", "2.0.0", "external");

        let dest = parent.path().join("Export");
        let setlist_json = export_json(
            "Gig",
            &[
                ("second", "2.0.0", "Second-2.0.0.pnds"),
                ("first", "1.0.0", "First-1.0.0.pnds"),
            ],
        );
        let readme_md = "# Gig\n\nSpring tour set\n";
        let result = export_setlist(
            &dest,
            &[
                second.to_string_lossy().into_owned(),
                first.to_string_lossy().into_owned(),
            ],
            &setlist_json,
            readme_md,
            APP_VERSION,
            &|_, _, _| {},
        )
        .unwrap();

        assert_eq!(result.output_dir, dest.to_string_lossy());
        // Every artifact the format pins is present, byte-exact for the
        // text files. #126: the folder 自述 travels as README.md, and the
        // retired README.txt instructions file is never produced.
        assert_eq!(
            fs::read_to_string(dest.join(SETLIST_FILE_NAME)).unwrap(),
            setlist_json
        );
        assert_eq!(
            fs::read_to_string(dest.join(SETLIST_README_FILE_NAME)).unwrap(),
            readme_md
        );
        assert!(!dest.join(LEGACY_README_FILE_NAME).exists());
        for file in ["First-1.0.0.pnds", "Second-2.0.0.pnds"] {
            assert!(dest.join(file).is_file(), "missing {file}");
        }
        // The packed bundles are real installable .pnds archives.
        let bundles = parent.path().join("bundles");
        let installed = bundle::install_bundle(&bundles, &dest.join("First-1.0.0.pnds")).unwrap();
        assert!(installed.join("manifest.json").is_file());
    }

    /// #126: a README.txt left by a pre-v1.5.0 export of the same set
    /// would sit beside the new README.md with retired instructions —
    /// the export removes it best-effort.
    #[test]
    fn export_removes_a_legacy_readme_txt() {
        let parent = tempfile::tempdir().unwrap();
        let project = parent.path().join("P");
        fs::create_dir_all(&project).unwrap();
        fixture_project(&project, "p", "P", "1.0.0", "internal");

        let dest = parent.path().join("Export");
        fs::create_dir_all(&dest).unwrap();
        fs::write(
            dest.join(LEGACY_README_FILE_NAME),
            "old import instructions",
        )
        .unwrap();

        export_setlist(
            &dest,
            &[project.to_string_lossy().into_owned()],
            &export_json("Gig", &[("p", "1.0.0", "P-1.0.0.pnds")]),
            "# Gig\n\nSpring tour set\n",
            APP_VERSION,
            &|_, _, _| {},
        )
        .unwrap();

        assert!(dest.join(SETLIST_README_FILE_NAME).is_file());
        assert!(!dest.join(LEGACY_README_FILE_NAME).exists());
    }

    #[test]
    fn export_replaces_a_previous_run_same_named_artifacts() {
        let parent = tempfile::tempdir().unwrap();
        let project = parent.path().join("P");
        fs::create_dir_all(&project).unwrap();
        fixture_project(&project, "p", "P", "1.0.0", "internal");

        let dest = parent.path().join("Export");
        let run = |setlist_json: &str| {
            export_setlist(
                &dest,
                &[project.to_string_lossy().into_owned()],
                setlist_json,
                "readme\n",
                APP_VERSION,
                &|_, _, _| {},
            )
            .unwrap()
        };
        run(&export_json("first", &[("p", "1.0.0", "P-1.0.0.pnds")]));
        // A second run into the same directory (idempotent re-export)
        // replaces its own artifacts with the new content.
        let next = export_json("second", &[("p", "1.0.0", "P-1.0.0.pnds")]);
        run(&next);
        assert!(dest.join("P-1.0.0.pnds").is_file());
        assert_eq!(
            fs::read_to_string(dest.join(SETLIST_FILE_NAME)).unwrap(),
            next
        );
    }

    #[test]
    fn export_failure_cleans_up_this_run_artifacts() {
        let parent = tempfile::tempdir().unwrap();
        let good = parent.path().join("Good");
        let broken = parent.path().join("Broken");
        fs::create_dir_all(&good).unwrap();
        fs::create_dir_all(&broken).unwrap();
        fixture_project(&good, "good", "Good", "1.0.0", "internal");
        // The broken project packs nothing — missing node_modules fails
        // the dependency gate.
        fixture_project(&broken, "broken", "Broken", "2.0.0", "internal");
        fs::remove_dir_all(broken.join("node_modules")).unwrap();

        let dest = parent.path().join("Export");
        let err = export_setlist(
            &dest,
            &[
                good.to_string_lossy().into_owned(),
                broken.to_string_lossy().into_owned(),
            ],
            &export_json(
                "Gig",
                &[
                    ("good", "1.0.0", "Good-1.0.0.pnds"),
                    ("broken", "2.0.0", "Broken-2.0.0.pnds"),
                ],
            ),
            "readme\n",
            APP_VERSION,
            &|_, _, _| {},
        )
        .unwrap_err();
        assert!(err.contains("Broken"), "unexpected: {err}");

        // A failed export publishes nothing.
        assert!(!dest.join("Good-1.0.0.pnds").exists());
        assert!(!dest.join(SETLIST_FILE_NAME).exists());
        assert!(!dest.join(SETLIST_README_FILE_NAME).exists());
    }

    #[test]
    fn read_returns_the_setlist_body_readme_and_bundle_identities() {
        let parent = tempfile::tempdir().unwrap();
        let first = parent.path().join("First");
        let second = parent.path().join("Second");
        fs::create_dir_all(&first).unwrap();
        fs::create_dir_all(&second).unwrap();
        fixture_project(&first, "first", "First", "1.0.0", "internal");
        fixture_project(&second, "second", "Second", "2.0.0", "external");

        let dest = parent.path().join("Export");
        let setlist_json = export_json(
            "Gig",
            &[
                ("first", "1.0.0", "First-1.0.0.pnds"),
                ("second", "2.0.0", "Second-2.0.0.pnds"),
            ],
        );
        let readme_md = "# Gig\n\nSpring tour set\n";
        export_setlist(
            &dest,
            &[
                first.to_string_lossy().into_owned(),
                second.to_string_lossy().into_owned(),
            ],
            &setlist_json,
            readme_md,
            APP_VERSION,
            &|_, _, _| {},
        )
        .unwrap();

        let readout = read_setlist(&dest).unwrap();
        // The body comes back byte-exact — validation is the frontend's
        // parse seam, this side only proves it reads. #126: the README.md
        // body rides along for the intro read-back.
        assert_eq!(readout.setlist_json, setlist_json);
        assert_eq!(readout.readme.as_deref(), Some(readme_md));
        assert_eq!(readout.bundles.len(), 2);
        assert_eq!(readout.bundles[0].file_name, "First-1.0.0.pnds");
        assert_eq!(readout.bundles[0].id, "first");
        assert_eq!(readout.bundles[0].version, "1.0.0");
        assert_eq!(
            readout.bundles[0].path,
            dest.join("First-1.0.0.pnds").to_string_lossy()
        );
        assert_eq!(readout.bundles[1].id, "second");
        assert_eq!(readout.bundles[1].version, "2.0.0");
    }

    #[test]
    fn distinct_same_name_projects_round_trip_with_their_own_files() {
        let parent = tempfile::tempdir().unwrap();
        let first = parent.path().join("First");
        let second = parent.path().join("Second");
        fixture_project(&first, "first", "Shared Name", "1.0.0", "none");
        fixture_project(&second, "second", "Shared Name", "1.0.0", "none");
        let paths = [first, second].map(|path| path.to_string_lossy().into_owned());
        let projects = describe_projects(&paths).unwrap();
        assert_ne!(projects[0].file_name, projects[1].file_name);
        let setlist = serde_json::json!({ "formatVersion": 1, "projects": projects.iter().map(|project| serde_json::json!({
            "id": project.id, "version": project.version, "file": project.file_name
        })).collect::<Vec<_>>() }).to_string();
        let target = parent.path().join("Export");
        export_setlist(
            &target,
            &paths,
            &setlist,
            "# Lineup",
            APP_VERSION,
            &|_, _, _| {},
        )
        .unwrap();
        let readout = read_setlist(&target).unwrap();
        assert_eq!(readout.bundles.len(), 2);
        for project in projects {
            assert!(readout.bundles.iter().any(|bundle| {
                bundle.id == project.id
                    && bundle.version == project.version
                    && bundle.file_name == project.file_name
            }));
        }
    }

    #[test]
    fn export_rejects_a_version_change_after_checking_and_preserves_the_previous_export() {
        let parent = tempfile::tempdir().unwrap();
        let source = parent.path().join("Score");
        fixture_project(&source, "piece", "Score", "1.0.0", "none");
        let paths = [source.to_string_lossy().into_owned()];
        let info = describe_projects(&paths).unwrap();
        let setlist = serde_json::json!({ "formatVersion": 1, "projects": [{
            "id": "piece", "version": "1.0.0", "file": info[0].file_name
        }] })
        .to_string();
        let target = parent.path().join("Export");
        export_setlist(
            &target,
            &paths,
            &setlist,
            "# Previous",
            APP_VERSION,
            &|_, _, _| {},
        )
        .unwrap();
        let archive = target.join(&info[0].file_name);
        let previous = fs::read(&archive).unwrap();

        let err = export_setlist(
            &target,
            &paths,
            &setlist,
            "# New",
            APP_VERSION,
            &|_, _, _| {
                fixture_project(&source, "piece", "Score", "2.0.0", "none");
            },
        )
        .unwrap_err();
        assert!(err.contains("version"), "{err}");
        assert_eq!(fs::read(&archive).unwrap(), previous);
        assert_eq!(
            fs::read_to_string(target.join(SETLIST_README_FILE_NAME)).unwrap(),
            "# Previous"
        );
    }

    #[test]
    fn export_restores_existing_files_if_publication_fails() {
        let parent = tempfile::tempdir().unwrap();
        let source = parent.path().join("Score");
        fixture_project(&source, "score", "Score", "1.0.0", "none");
        let paths = [source.to_string_lossy().into_owned()];
        let plan = export_json("Gig", &[("score", "1.0.0", "Score-1.0.0.pnds")]);
        let dest = parent.path().join("Export");
        export_setlist(&dest, &paths, &plan, "# Old", APP_VERSION, &|_, _, _| {}).unwrap();
        let artifact = dest.join("Score-1.0.0.pnds");
        let previous = fs::read(&artifact).unwrap();

        let conflicting_target = dest.join(SETLIST_README_FILE_NAME);
        fs::remove_file(&conflicting_target).unwrap();
        fs::create_dir(&conflicting_target).unwrap();
        fs::write(source.join("server.js"), "// revised").unwrap();
        let error =
            export_setlist(&dest, &paths, &plan, "# New", APP_VERSION, &|_, _, _| {}).unwrap_err();
        assert!(error.contains("not a regular file"), "{error}");
        assert_eq!(fs::read(&artifact).unwrap(), previous);
        assert_eq!(
            fs::read_to_string(dest.join(SETLIST_FILE_NAME)).unwrap(),
            plan
        );
        assert!(conflicting_target.is_dir());
    }

    #[test]
    fn selected_bundle_version_survives_renamed_setlist_export_and_install() {
        let parent = tempfile::tempdir().unwrap();
        let source = parent.path().join("Source");
        let library = parent.path().join("Library");
        fs::create_dir(&source).unwrap();
        let install = |version: &str, document: &str| {
            fixture_project(&source, "score", "Score", version, "none");
            fs::write(source.join("README.md"), document).unwrap();
            let package = parent.path().join(format!("score-{version}.pnds"));
            bundle::pack_project_at(&source, Some(&package), false, APP_VERSION).unwrap();
            bundle::install_bundle(&library, &package).unwrap()
        };
        let earlier = install("1.0.0", "# Earlier");
        let latest = install("2.0.0", "# Latest");
        let export = parent.path().join("Gig");
        let json = export_json("Gig", &[("score", "1.0.0", "Score-1.0.0.pnds")]);
        export_setlist(
            &export,
            &[earlier.to_string_lossy().into_owned()],
            &json,
            "# Gig",
            APP_VERSION,
            &|_, _, _| {},
        )
        .unwrap();
        let renamed = export.join("Give this to the performer.pnds");
        fs::rename(export.join("Score-1.0.0.pnds"), &renamed).unwrap();
        let read = read_setlist(&export).unwrap();
        assert_eq!(read.setlist_json, json);
        assert_eq!(read.bundles.len(), 1);
        let transferred = &read.bundles[0];
        assert_eq!(transferred.id, "score");
        assert_eq!(transferred.version, "1.0.0");
        assert_eq!(Path::new(&transferred.path), renamed);
        let received = bundle::install_bundle(
            &parent.path().join("Receiver"),
            Path::new(&transferred.path),
        )
        .unwrap();
        assert_eq!(
            fs::read_to_string(received.join("README.md")).unwrap(),
            "# Earlier"
        );
        assert_eq!(
            fs::read_to_string(latest.join("README.md")).unwrap(),
            "# Latest"
        );
    }

    /// #126: a pre-v1.5.0 export (README.txt instructions only, no
    /// README.md) reads back with no readme — the import lands the intro
    /// on its empty state, and the missing file is never an error that
    /// could reroute the open flow.
    #[test]
    fn read_returns_no_readme_for_a_legacy_export() {
        let parent = tempfile::tempdir().unwrap();
        let dest = parent.path().join("OldExport");
        fs::create_dir_all(&dest).unwrap();
        fs::write(
            dest.join(SETLIST_FILE_NAME),
            "{\"formatVersion\":1,\"name\":\"Gig\"}\n",
        )
        .unwrap();
        fs::write(
            dest.join(LEGACY_README_FILE_NAME),
            "old import instructions",
        )
        .unwrap();

        let readout = read_setlist(&dest).unwrap();
        assert_eq!(readout.readme, None);
        assert!(readout.setlist_json.contains("Gig"));
        assert!(readout.bundles.is_empty());
    }

    #[test]
    fn read_refuses_directories_without_set_json() {
        let parent = tempfile::tempdir().unwrap();
        let plain = parent.path().join("Plain");
        fs::create_dir_all(&plain).unwrap();
        let err = read_setlist(&plain).unwrap_err();
        assert!(err.contains("set.json"), "unexpected: {err}");
        // A plain project directory reads the same way — the routing seam
        // falls through to the normal open flow on this error.
        let project = parent.path().join("Proj");
        fs::create_dir_all(&project).unwrap();
        fixture_project(&project, "proj", "Proj", "1.0.0", "external");
        assert!(read_setlist(&project).is_err());
    }

    #[test]
    fn read_skips_unreadable_archives_and_ignores_other_files() {
        let parent = tempfile::tempdir().unwrap();
        let project = parent.path().join("P");
        fs::create_dir_all(&project).unwrap();
        fixture_project(&project, "p", "P", "1.0.0", "external");
        let dest = parent.path().join("Export");
        export_setlist(
            &dest,
            &[project.to_string_lossy().into_owned()],
            &export_json("Gig", &[("p", "1.0.0", "P-1.0.0.pnds")]),
            "readme\n",
            APP_VERSION,
            &|_, _, _| {},
        )
        .unwrap();

        // A corrupt .pnds beside the real one is skipped (the install
        // reports the readable error for a bundle the set claims); other
        // files never enter the scan.
        fs::write(dest.join("Broken-9.9.9.pnds"), b"not a zip").unwrap();
        fs::write(dest.join("notes.txt"), b"operator notes").unwrap();

        let readout = read_setlist(&dest).unwrap();
        assert_eq!(readout.bundles.len(), 1);
        assert_eq!(readout.bundles[0].id, "p");
    }
}
