//! Derive Inbox cleanup eligibility from current saved media and references.
use super::*;
use crate::project::controlled_checks::{ControlledCheckReport, ControlledCheckStatus};
use std::collections::HashSet;
use std::sync::atomic::AtomicBool;

#[cfg(all(test, target_os = "macos"))]
mod tests;

const REQUEST_LIMIT: u64 = 512 * 1024;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct CompletedMediaIntegration {
    pub(super) id: String,
    pub(super) originals: Vec<CreationPendingMedia>,
    verified: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MediaIntegrationPlan {
    sources: Vec<PendingIntegrationSource>,
    references: Vec<String>,
}

#[derive(PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct MediaIntegrationRequest {
    pub id: String,
    directory_identity: String,
    pub sources: Vec<PendingIntegrationSource>,
    references: Vec<PendingIntegrationTarget>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct SubmissionResult {
    id: String,
    error: Option<String>,
}

#[derive(Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct MediaIntegrationSubmission {
    pub id: String,
    pub error: Option<String>,
    pub checking: bool,
}

fn material_error(error: MaterialError) -> CreationError {
    let code = match error {
        MaterialError::Missing => CreationErrorCode::Missing,
        MaterialError::VersionConflict | MaterialError::NameConflict => {
            CreationErrorCode::VersionConflict
        }
        _ => CreationErrorCode::Io,
    };
    CreationError::new(code, format!("Creative resources: {error:?}"))
}

fn invalid(detail: impl Into<String>) -> CreationError {
    CreationError::new(CreationErrorCode::TestValidation, detail)
}

fn mime(path: &str) -> Option<&'static str> {
    audio_format(path)
        .map(|(mime, _)| mime)
        .or_else(|| image_mime(path))
}

fn verified_originals(
    project: &OpenProject,
    catalog: &MediaCatalog,
    sources: &[PendingIntegrationSource],
) -> Result<Vec<CreationPendingMedia>, CreationError> {
    if sources.is_empty() || sources.len() > MATERIAL_COUNT {
        return Err(invalid("Select one or more pending media resources"));
    }
    let mut ids = HashSet::new();
    sources
        .iter()
        .map(|source| {
            if !ids.insert(&source.id) {
                return Err(invalid("Each pending resource may only be confirmed once"));
            }
            let original = catalog
                .entries
                .iter()
                .find(|entry| entry.id == source.id && entry.version == source.version)
                .ok_or_else(|| {
                    invalid("A pending resource is missing or its saved version changed")
                })?;
            if mime(&source.path) != Some(original.mime.as_str())
                || !assistant_tasks::media_digest(project, &source.path)?.is_some_and(|copy| {
                    copy.size == u64::from(original.size) && copy.hash == original.version
                })
            {
                let path = &source.path;
                return Err(CreationError::new(
                    CreationErrorCode::VersionConflict,
                    format!("The saved project copy changed: {path}"),
                ));
            }
            Ok(original.clone())
        })
        .collect()
}

fn submission_file(project: &OpenProject, kind: &str) -> String {
    let key = digest(project.root.as_os_str().as_bytes());
    format!("pending-media-{kind}-{key}.json")
}

fn open_app_data(data: &Path) -> Result<Option<File>, CreationError> {
    match File::options()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
        .open(data)
    {
        Ok(directory) => Ok(Some(directory)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(io_error(error)),
    }
}

fn directory_identity(project: &OpenProject) -> Result<String, CreationError> {
    let metadata = project.directory.metadata().map_err(io_error)?;
    let (device, inode) = (metadata.dev(), metadata.ino());
    Ok(format!("{device}:{inode}"))
}

fn load_submission(
    data: &File,
    project: &OpenProject,
) -> Result<Option<MediaIntegrationRequest>, CreationError> {
    let request: Option<MediaIntegrationRequest> =
        read_private(data, &submission_file(project, "request"), REQUEST_LIMIT)
            .map_err(material_error)?;
    let owner = directory_identity(project)?;
    Ok(request.filter(|request| request.directory_identity == owner && valid_id(&request.id)))
}

fn pending_submission(
    data: &Path,
    project: &OpenProject,
    catalog: &MediaCatalog,
) -> Result<Option<(MediaIntegrationRequest, Option<String>)>, CreationError> {
    let Some(data) = open_app_data(data)? else {
        return Ok(None);
    };
    let Some(request) = load_submission(&data, project)? else {
        return Ok(None);
    };
    if catalog
        .last_integration
        .as_ref()
        .is_some_and(|record| record.id == request.id)
    {
        return Ok(None);
    }
    let result: Option<SubmissionResult> =
        read_private(&data, &submission_file(project, "result"), 32 * 1024)
            .map_err(material_error)?;
    Ok(match result.filter(|result| result.id == request.id) {
        Some(result) if result.error.is_none() => None,
        result => Some((request, result.and_then(|result| result.error))),
    })
}

impl CreationAccess {
    pub fn list_integrated_pending_media(
        &self,
        identity: &str,
        data: &Path,
        protection: &Protection,
    ) -> Result<Vec<PendingIntegrationSource>, CreationError> {
        let project = self.current(identity, protection)?;
        let directory = self
            .pending_media_directory(identity, protection)
            .map_err(material_error)?;
        let catalog = load_catalog(&directory).map_err(material_error)?;
        if catalog.entries.is_empty() {
            return Ok(vec![]);
        }
        let blocked = pending_submission(data, project, &catalog)?;
        let mut entries = catalog.entries;
        if let Some((request, _)) = blocked {
            entries.retain(|entry| {
                !request
                    .sources
                    .iter()
                    .any(|source| source.id == entry.id && source.version == entry.version)
            });
        }
        if entries.is_empty() {
            return Ok(vec![]);
        }
        let mut matches = BTreeMap::<_, Vec<String>>::new();
        let files = self.list(identity, protection)?;
        let mut budget = AUDIO_COLLECTION_LIMIT + IMAGE_COLLECTION_LIMIT;
        for file in &files {
            let Some(file_mime) = mime(&file.path) else {
                continue;
            };
            if !entries
                .iter()
                .any(|entry| entry.mime == file_mime && f64::from(entry.size) == file.size)
            {
                continue;
            }
            // A path that leaves the direct editable tree is never a candidate.
            budget = budget
                .checked_sub(file.size as u64)
                .ok_or_else(|| invalid("Too many possible media copies to compare"))?;
            let Some(copy) = assistant_tasks::media_digest(project, &file.path)
                .ok()
                .flatten()
            else {
                continue;
            };
            matches
                .entry((file_mime, copy.hash))
                .or_default()
                .push(file.path.clone());
        }
        let referenced = self.find_media_references(
            identity,
            files,
            matches.values().flatten().map(String::as_str).collect(),
            protection,
        );
        Ok(entries
            .into_iter()
            .filter_map(|entry| {
                let paths = matches.get(&(mime(&entry.name)?, entry.version.clone()))?;
                let path = paths
                    .iter()
                    .find(|path| referenced.contains(path.as_str()))?;
                Some(PendingIntegrationSource {
                    id: entry.id,
                    version: entry.version,
                    path: path.clone(),
                })
            })
            .collect())
    }

    fn find_media_references<'a>(
        &self,
        identity: &str,
        files: Vec<CreationFile>,
        mut remaining: HashSet<&'a str>,
        protection: &Protection,
    ) -> HashSet<&'a str> {
        let mut referenced = HashSet::new();
        // Bound a sidebar scan even in a project full of large source files.
        let mut budget = 32 * TEXT_MAX_BYTES;
        for file in files {
            if remaining.is_empty() {
                break;
            }
            if !assistant_tasks::media_reference_file(&file.path)
                || file.size as u64 > budget.min(TEXT_MAX_BYTES)
            {
                continue;
            }
            let Ok(CreationContent::Text { text, .. }) =
                self.read(identity, &file.path, protection)
            else {
                continue;
            };
            let Some(remaining_budget) = budget.checked_sub(text.len() as u64) else {
                break;
            };
            budget = remaining_budget;
            let references = assistant_tasks::SavedMediaReferences::new(&file.path, &text);
            remaining.retain(|path| {
                if references.contains(path) {
                    referenced.insert(*path);
                    false
                } else {
                    true
                }
            });
        }
        referenced
    }

    pub fn clear_integrated_pending_media(
        &self,
        identity: &str,
        sources: &[PendingIntegrationSource],
        data: &Path,
        protection: &Protection,
    ) -> Result<u32, CreationError> {
        let eligible = self.list_integrated_pending_media(identity, data, protection)?;
        let mut ids = HashSet::new();
        if sources.is_empty()
            || sources.len() > MATERIAL_COUNT
            || sources
                .iter()
                .any(|source| !ids.insert(&source.id) || !eligible.contains(source))
        {
            return Err(CreationError::new(
                CreationErrorCode::VersionConflict,
                "The saved copies or references changed. Refresh Creation resources before clearing.",
            ));
        }
        let directory = self
            .pending_media_directory(identity, protection)
            .map_err(material_error)?;
        let mut catalog = load_catalog(&directory).map_err(material_error)?;
        let originals = sources
            .iter()
            .map(|source| {
                catalog
                    .entries
                    .iter()
                    .find(|entry| entry.id == source.id && entry.version == source.version)
                    .cloned()
                    .ok_or_else(|| material_error(MaterialError::VersionConflict))
            })
            .collect::<Result<Vec<_>, _>>()?;
        apply_media_originals(&directory, &mut catalog, &originals, false)
            .map_err(material_error)?;
        self.current(identity, protection)?;
        save_catalog(&directory, &catalog).map_err(material_error)?;
        reclaim_retired_media_originals(&directory, &originals, &[]);
        Ok(originals.len() as u32)
    }

    pub fn pending_media_submission(
        &self,
        identity: &str,
        data: &Path,
        protection: &Protection,
    ) -> Result<Option<MediaIntegrationSubmission>, CreationError> {
        let project = self.current(identity, protection)?;
        let directory = self
            .pending_media_directory(identity, protection)
            .map_err(material_error)?;
        let catalog = load_catalog(&directory).map_err(material_error)?;
        Ok(
            pending_submission(data, project, &catalog)?.map(|(request, error)| {
                MediaIntegrationSubmission {
                    id: request.id,
                    error,
                    checking: false,
                }
            }),
        )
    }

    fn validate_media_submission(
        &self,
        identity: &str,
        request: &MediaIntegrationRequest,
        protection: &Protection,
    ) -> Result<(), CreationError> {
        let project = self.current(identity, protection)?;
        let directory = self
            .pending_media_directory(identity, protection)
            .map_err(material_error)?;
        let catalog = load_catalog(&directory).map_err(material_error)?;
        verified_originals(project, &catalog, &request.sources)?;
        if request.references.is_empty() || request.references.len() > MATERIAL_COUNT {
            return Err(invalid(
                "Provide the saved files that load the selected resources",
            ));
        }
        for target in &request.references {
            if !matches!(self.read(identity, &target.path, protection)?, CreationContent::Text { version, .. } if target.version.as_ref() == Some(&version))
            {
                let path = &target.path;
                return Err(invalid(format!("The saved reference changed: {path}")));
            }
        }
        for source in &request.sources {
            self.verify_saved_media_reference(
                identity,
                &request.references,
                &source.path,
                protection,
            )?;
        }
        Ok(())
    }

    pub(crate) fn prepare_media_submission(
        &self,
        identity: &str,
        id: &str,
        data: &Path,
        protection: &Protection,
    ) -> Result<MediaIntegrationRequest, CreationError> {
        if !self
            .pending_media_submission(identity, data, protection)?
            .is_some_and(|request| request.id == id)
        {
            return Err(invalid(
                "The Agent resource submission is no longer pending",
            ));
        }
        let project = self.current(identity, protection)?;
        let data =
            open_app_data(data)?.ok_or_else(|| invalid("No Agent resource submission exists"))?;
        let request = load_submission(&data, project)?
            .filter(|request| request.id == id)
            .ok_or_else(|| invalid("The Agent resource submission changed"))?;
        self.validate_media_submission(identity, &request, protection)?;
        Ok(request)
    }

    pub(crate) fn finish_media_submission(
        &self,
        identity: &str,
        checked: &MediaIntegrationRequest,
        report: &ControlledCheckReport,
        data: &Path,
        shared_root: Option<&Path>,
        protection: &Protection,
    ) -> Result<(), CreationError> {
        let project = self.current(identity, protection)?;
        let app_data =
            open_app_data(data)?.ok_or_else(|| invalid("No Agent resource submission exists"))?;
        let request = load_submission(&app_data, project)?
            .filter(|request| request == checked)
            .ok_or_else(|| invalid("The Agent resource submission changed"))?;
        let outcome = (|| {
            if report.status != ControlledCheckStatus::Passed
                || !report.cleanup.node_confirmed
                || !report.cleanup.audio_confirmed
                || !report.cleanup.temporary_files_removed
                || !report.cleanup.errors.is_empty()
            {
                return Err(invalid(
                    report
                        .error
                        .as_deref()
                        .unwrap_or("The resource check did not finish successfully"),
                ));
            }
            let evidence = report
                .evidence
                .as_ref()
                .ok_or_else(|| invalid("The check has no saved-input evidence"))?;
            let freshness = crate::project::check_evidence::source_freshness(
                &project.root,
                shared_root,
                evidence,
                &AtomicBool::new(false),
            );
            if freshness.stale || !freshness.complete {
                return Err(invalid("Project files changed during the resource check"));
            }
            for source in &request.sources {
                if !report.loaded_media.as_ref().is_some_and(|loaded| {
                    loaded
                        .iter()
                        .any(|item| item.path == source.path && item.sha256 == source.version)
                }) {
                    let path = &source.path;
                    return Err(invalid(format!("The controlled check did not load {path}")));
                }
            }
            self.validate_media_submission(identity, &request, protection)
        })();
        let result = SubmissionResult {
            id: request.id,
            error: outcome
                .err()
                .map(|error| error.detail.chars().take(4096).collect()),
        };
        let bytes = serde_json::to_vec(&result).map_err(|error| invalid(error.to_string()))?;
        publish_bytes(&app_data, &submission_file(project, "result"), &bytes)
            .map_err(material_error)
    }
}

/// The CLI publishes intent in local App data. Only the active App workspace
/// consumes its media catalog, including when both processes are open.
pub fn submit_media_integration(
    root: &Path,
    data: &Path,
    plan: MediaIntegrationPlan,
    protection: &Protection,
) -> Result<String, CreationError> {
    let mut access = CreationAccess::default();
    let identity = access.open(root, protection)?.project.identity;
    let project = access.current(&identity, protection)?;
    if plan.references.is_empty() || plan.references.len() > MATERIAL_COUNT {
        return Err(invalid(
            "Provide the saved files that load the selected resources",
        ));
    }
    let references = plan
        .references
        .into_iter()
        .map(|path| {
            let CreationContent::Text { version, .. } =
                access.read(&identity, &path, protection)?
            else {
                return Err(invalid("Media references must be saved text files"));
            };
            Ok(PendingIntegrationTarget {
                path,
                version: Some(version),
            })
        })
        .collect::<Result<_, _>>()?;
    let request = MediaIntegrationRequest {
        id: new_material_id().map_err(material_error)?,
        directory_identity: directory_identity(project)?,
        sources: plan.sources,
        references,
    };
    access.validate_media_submission(&identity, &request, protection)?;
    let bytes = serde_json::to_vec(&request).map_err(|error| invalid(error.to_string()))?;
    if bytes.len() as u64 > REQUEST_LIMIT {
        return Err(invalid("The media integration request is too large"));
    }
    fs::create_dir_all(data).map_err(io_error)?;
    let directory =
        open_app_data(data)?.ok_or_else(|| invalid("The App-data directory disappeared"))?;
    publish_bytes(&directory, &submission_file(project, "request"), &bytes)
        .map_err(material_error)?;
    Ok(request.id)
}

pub fn list_cli_pending_media(
    root: &Path,
    protection: &Protection,
) -> Result<Vec<CreationPendingMedia>, CreationError> {
    let mut access = CreationAccess::default();
    let identity = access.open(root, protection)?.project.identity;
    let project = access.current(&identity, protection)?;
    ensure_editable(project)?;
    match crate::creation_data::open_existing(&project.directory) {
        Ok(directory) => Ok(load_catalog(&directory).map_err(material_error)?.entries),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(vec![]),
        Err(error) => Err(io_error(error)),
    }
}
