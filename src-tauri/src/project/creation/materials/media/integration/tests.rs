use super::*;
use crate::project::check_evidence::prepare_snapshot;
use crate::project::controlled_checks::ControlledMediaLoad;

struct Inbox {
    temp: tempfile::TempDir,
    root: PathBuf,
    data: PathBuf,
    access: CreationAccess,
    identity: String,
    protection: Protection,
    sources: Vec<PendingIntegrationSource>,
}

impl Inbox {
    fn new() -> Self {
        let temp = tempfile::tempdir().unwrap();
        let root = crate::project::creation::tests::project(temp.path(), "score")
            .canonicalize()
            .unwrap();
        let data = temp.path().join("app");
        let protection = Protection::default();
        let mut access = CreationAccess::default();
        let identity = access.open(&root, &protection).unwrap().project.identity;
        let fixtures = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/pending-audio");
        let mut sources = vec![];
        fs::create_dir_all(root.join("supercollider/samples")).unwrap();
        fs::create_dir_all(root.join("audio")).unwrap();
        for (fixture, name) in [
            ("tone.aiff", "D.aif"),
            ("tone-float.aiff", "E.aif"),
            ("tone.flac", "F.flac"),
        ] {
            let ImportedCreationResource::Media(media) = access
                .import_creation_resource(&data, &identity, &fixtures.join(fixture), &protection)
                .unwrap()
            else {
                panic!("expected a staged sample");
            };
            let path = format!("supercollider/samples/{name}");
            fs::copy(fixtures.join(fixture), root.join(&path)).unwrap();
            sources.push(PendingIntegrationSource {
                id: media.id,
                version: media.version,
                path,
            });
        }
        fs::write(
            root.join("audio/controller.js"),
            r#"
const samples = new Map([[1, 'D.aif'], [2, 'E.aif'], [3, 'F.flac']]);
for (const [id, name] of samples) {
  const path = fileURLToPath(new URL(`../supercollider/samples/${name}`, import.meta.url));
  await exchange('/b_allocRead', [id, path, 0, -1]);
}
"#,
        )
        .unwrap();
        Self {
            temp,
            root,
            data,
            access,
            identity,
            protection,
            sources,
        }
    }

    fn pending(&self) -> Vec<CreationPendingMedia> {
        self.access
            .list_pending_media(&self.identity, &self.protection)
            .unwrap()
    }

    fn submission(&self) -> Option<MediaIntegrationSubmission> {
        self.access
            .pending_media_submission(&self.identity, &self.data, &self.protection)
            .unwrap()
    }

    fn integrated(&self) -> Vec<PendingIntegrationSource> {
        self.access
            .list_integrated_pending_media(&self.identity, &self.data, &self.protection)
            .unwrap()
    }

    fn clear(&self, sources: &[PendingIntegrationSource]) -> Result<u32, CreationError> {
        self.access.clear_integrated_pending_media(
            &self.identity,
            sources,
            &self.data,
            &self.protection,
        )
    }

    fn submit(&self) -> String {
        submit_media_integration(
            &self.root,
            &self.data,
            MediaIntegrationPlan {
                sources: self.sources.clone(),
                references: vec!["audio/controller.js".into()],
            },
            &self.protection,
        )
        .unwrap()
    }
}

#[test]
fn cleanup_requires_current_media_and_a_saved_reference_for_every_source() {
    let inbox = Inbox::new();
    let originals = inbox.pending();
    assert_eq!(inbox.integrated(), inbox.sources);
    let first = inbox.root.join(&inbox.sources[0].path);
    let alternate = inbox.root.join("alternate.aif");
    fs::copy(&first, &alternate).unwrap();
    assert_eq!(inbox.integrated(), inbox.sources);
    let controller = inbox.root.join("audio/controller.js");
    let saved = fs::read_to_string(&controller).unwrap();
    fs::write(&controller, saved.replace("[1, 'D.aif'], ", "")).unwrap();
    assert_eq!(inbox.integrated(), inbox.sources[1..]);
    assert!(inbox.clear(&inbox.sources).is_err());
    assert_eq!(inbox.pending(), originals);
    fs::write(&controller, saved).unwrap();

    fs::write(&first, b"changed project copy").unwrap();
    assert!(inbox.clear(&inbox.sources).is_err());
    assert_eq!(inbox.pending(), originals);
    fs::rename(&alternate, &first).unwrap();
    assert_eq!(inbox.clear(&inbox.sources[..2]).unwrap(), 2);
    assert_eq!(inbox.pending(), originals[2..]);
    let private = inbox.root.join(crate::creation_data::DIRECTORY);
    assert!(!private
        .join("pending-media")
        .join(&originals[0].id)
        .exists());
    assert!(first.is_file());
    assert_eq!(inbox.clear(&inbox.sources[2..]).unwrap(), 1);
    assert!(inbox.pending().is_empty());
}

#[test]
fn submitted_media_stays_pending_until_all_current_loads_are_observed() {
    let inbox = Inbox::new();
    let superseded = inbox.submit();
    let original_request = inbox
        .access
        .prepare_media_submission(&inbox.identity, &superseded, &inbox.data, &inbox.protection)
        .unwrap();
    let id = inbox.submit();
    let request = inbox
        .access
        .prepare_media_submission(&inbox.identity, &id, &inbox.data, &inbox.protection)
        .unwrap();
    assert_eq!(inbox.pending().len(), 3);
    assert_eq!(inbox.submission().unwrap().id, id);
    assert!(inbox.integrated().is_empty());
    assert!(inbox.clear(&inbox.sources).is_err());
    let mode = crate::types::AudioMode::None;
    let mut report = ControlledCheckReport::not_executed(
        "test-check",
        &inbox.root,
        mode,
        "No runtime available".into(),
    );
    let finish = |request: &MediaIntegrationRequest, report: &ControlledCheckReport| {
        inbox.access.finish_media_submission(
            &inbox.identity,
            request,
            report,
            &inbox.data,
            None,
            &inbox.protection,
        )
    };
    assert!(finish(&original_request, &report).is_err());
    finish(&request, &report).unwrap();
    assert_eq!(
        inbox.submission().unwrap().error.as_deref(),
        Some("No runtime available")
    );
    assert_eq!(inbox.pending().len(), 3);
    assert!(inbox.integrated().is_empty());

    let snapshot = tempfile::tempdir_in(inbox.temp.path()).unwrap();
    let prepared = prepare_snapshot(
        &inbox.root,
        None,
        snapshot.path(),
        &AtomicBool::new(false),
        |_, _| {},
    )
    .unwrap();
    report.status = ControlledCheckStatus::Passed;
    report.error = None;
    report.evidence = Some(prepared.evidence);
    let loads = inbox
        .sources
        .iter()
        .map(|source| ControlledMediaLoad {
            path: source.path.clone(),
            sha256: source.version.clone(),
        })
        .collect::<Vec<_>>();
    report.loaded_media = Some(loads[..2].to_vec());
    finish(&request, &report).unwrap();
    assert!(inbox
        .submission()
        .unwrap()
        .error
        .unwrap()
        .contains("F.flac"));
    assert_eq!(inbox.pending().len(), 3);
    report.loaded_media = Some(loads);
    let controller = inbox.root.join("audio/controller.js");
    let text = fs::read_to_string(&controller).unwrap();
    fs::write(&controller, "// current editor changes").unwrap();
    finish(&request, &report).unwrap();
    assert!(inbox
        .submission()
        .unwrap()
        .error
        .unwrap()
        .contains("changed"));
    assert_eq!(inbox.pending().len(), 3);
    fs::write(&controller, &text).unwrap();
    finish(&request, &report).unwrap();
    assert_eq!(inbox.pending().len(), 3);
    assert!(inbox.submission().is_none());
    assert_eq!(inbox.integrated(), inbox.sources);
    assert_eq!(inbox.clear(&inbox.sources).unwrap(), 3);
    assert!(inbox.pending().is_empty());
    assert!(inbox.submission().is_none());
}
