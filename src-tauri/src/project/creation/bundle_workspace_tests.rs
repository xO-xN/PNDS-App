use super::*;
use crate::project::bundle;

fn package(parent: &Path) -> PathBuf {
    let source = parent.join("source");
    fs::create_dir(&source).unwrap();
    fs::write(
        source.join("manifest.json"),
        r#"{
            "schemaVersion": 1, "id": "bundle-workbench", "name": "Nights", "version": "1.2.3",
            "scoreServer": { "entry": "server.js", "workingDirectory": ".", "performerPort": 6868, "monitorPort": 6869 },
            "audio": { "defaultMode": "none", "supportedModes": ["none"] }
        }"#,
    )
    .unwrap();
    fs::write(source.join("README.md"), "# Current performance").unwrap();
    fs::write(source.join("server.js"), "// packaged performer").unwrap();
    fs::write(source.join("cover.png"), b"PNDS cover fixture").unwrap();
    let archive = parent.join("Nights 1.2.3.pnds");
    bundle::pack_project_at(&source, Some(&archive), false, "1.7.0").unwrap();
    archive
}

#[test]
fn viewing_a_bundle_preserves_its_source_and_access_to_the_actual_files() {
    let temp = tempfile::tempdir().unwrap();
    let archive = package(temp.path());
    let original = fs::read(&archive).unwrap();
    let installs = temp.path().join(bundle::BUNDLES_DIR);
    let previews = temp.path().join(BUNDLE_PREVIEWS_DIR);
    let protection = Protection {
        bundles: vec![installs.clone(), previews.clone()],
        ..Protection::default()
    };
    let mut access = CreationAccess::default();

    let workspace = access
        .prepare_path(&archive, &previews, &protection)
        .unwrap();
    let project = workspace.project;
    assert_eq!(project.source, CreationSource::Bundle);
    assert_eq!(project.name, "Nights");
    access.commit(&project.identity, &protection).unwrap();
    let identity = &project.identity;
    for (path, expected) in [
        ("README.md", "# Current performance"),
        ("server.js", "// packaged performer"),
    ] {
        let CreationContent::Text { text, .. } = access.read(identity, path, &protection).unwrap()
        else {
            panic!("{path} must remain readable");
        };
        assert_eq!(text, expected);
    }
    assert_eq!(
        access.manifest(identity, &protection).unwrap().version,
        "1.2.3"
    );
    assert!(matches!(
        access.read(identity, "cover.png", &protection).unwrap(),
        CreationContent::Image { url } if url.starts_with("data:image/png;base64,")
    ));
    assert_eq!(
        access
            .save(identity, "server.js", "// attempted edit", "", &protection)
            .unwrap_err()
            .code,
        CreationErrorCode::Permission
    );
    let bad_bundle = temp.path().join("broken.pnds");
    fs::write(&bad_bundle, b"broken").unwrap();
    assert!(access
        .prepare_path(&bad_bundle, &previews, &protection)
        .is_err());
    assert!(access.read(identity, "README.md", &protection).is_ok());
    assert_eq!(fs::read(&archive).unwrap(), original);
    assert!(!installs.exists());

    access.close(identity);
    assert!(!Path::new(&project.root).exists());
}

#[test]
fn creation_rejects_an_ambiguous_archive_directory_without_replacing_the_workspace() {
    let temp = tempfile::tempdir().unwrap();
    let good = package(temp.path());
    let previews = temp.path().join(BUNDLE_PREVIEWS_DIR);
    let protection = Protection {
        bundles: vec![previews.clone()],
        ..Protection::default()
    };
    let mut access = CreationAccess::default();
    let current = access.prepare_path(&good, &previews, &protection).unwrap();
    access
        .commit(&current.project.identity, &protection)
        .unwrap();

    // An extra empty path segment leaves an absolute separator after the root.
    // The malformed entry names no additional directory.
    let invalid = temp.path().join("invalid.pnds");
    let mut archive = zip::ZipArchive::new(fs::File::open(&good).unwrap()).unwrap();
    let root = archive
        .file_names()
        .find_map(|name| name.strip_suffix("/manifest.json"))
        .unwrap()
        .to_owned();
    let mut output = zip::ZipWriter::new(fs::File::create(&invalid).unwrap());
    for index in 0..archive.len() {
        let entry = archive.by_index(index).unwrap();
        output.raw_copy_file(entry).unwrap();
    }
    output
        .add_directory(
            format!("{root}//"),
            zip::write::SimpleFileOptions::default(),
        )
        .unwrap();
    output.finish().unwrap();

    let error = access
        .prepare_path(&invalid, &previews, &protection)
        .unwrap_err();
    assert_eq!(error.code, CreationErrorCode::InvalidProject);
    assert!(error.detail.contains("unsafe entry"), "{error:?}");
    assert!(access
        .read(&current.project.identity, "README.md", &protection)
        .is_ok());
    assert_eq!(fs::read_dir(&previews).unwrap().count(), 1);
}

#[test]
fn creating_from_a_bundle_keeps_the_distribution_identity_and_records_a_local_baseline() {
    let temp = tempfile::tempdir().unwrap();
    let archive = package(temp.path());
    let archive_bytes = fs::read(&archive).unwrap();
    let install_root = temp.path().join(bundle::BUNDLES_DIR);
    let installed = bundle::install_bundle(&install_root, &archive).unwrap();
    let protection = Protection {
        bundles: vec![install_root],
        ..Protection::default()
    };
    let mut access = CreationAccess::default();
    let bundle_view = access.open(&installed, &protection).unwrap();
    let identity = bundle_view.project.identity;
    assert_eq!(
        access
            .editable_descriptor(&identity, &protection)
            .unwrap_err()
            .code,
        CreationErrorCode::Permission
    );

    let conflict = temp.path().join("exists");
    fs::create_dir(&conflict).unwrap();
    fs::write(conflict.join("original"), "existing content").unwrap();
    let signature = ("Studio Composer", "");
    assert_eq!(
        access
            .create_from_bundle(&identity, temp.path(), "exists", signature, &protection)
            .unwrap_err()
            .code,
        CreationErrorCode::TargetExists
    );
    assert_eq!(
        fs::read_to_string(conflict.join("original")).unwrap(),
        "existing content"
    );
    assert!(access.read(&identity, "server.js", &protection).is_ok());

    let generated = access
        .create_from_bundle(
            &identity,
            temp.path(),
            "nights-pnds",
            signature,
            &protection,
        )
        .unwrap();
    assert_eq!(generated.project.source, CreationSource::Folder);
    let root = Path::new(&generated.project.root);
    for file in ["README.md", "manifest.json", "server.js", "cover.png"] {
        assert_eq!(
            fs::read(root.join(file)).unwrap(),
            fs::read(installed.join(file)).unwrap()
        );
    }
    let repo = git2::Repository::open(root).unwrap();
    let initial = repo.head().unwrap().peel_to_commit().unwrap();
    assert_eq!(Some(initial.id().to_string()), generated.initial_git_head);
    assert_eq!(initial.parent_count(), 0);
    assert_eq!(initial.message().unwrap(), "Initial project");
    assert_eq!(initial.author().name().unwrap(), "Studio Composer");
    assert_eq!(
        initial.author().email().unwrap(),
        local_git::GIT_PLACEHOLDER_EMAIL
    );
    assert!(initial.tree().unwrap().get_name("server.js").is_some());

    let generated_identity = generated.project.identity;
    access.commit(&generated_identity, &protection).unwrap();
    let project = access
        .editable_descriptor(&generated_identity, &protection)
        .unwrap();
    assert_eq!(project.root, generated.project.root);
    let manifest = access.manifest(&generated_identity, &protection).unwrap();
    assert_eq!(manifest.id, "bundle-workbench");
    assert_eq!(manifest.version, "1.2.3");
    let CreationContent::Text { text, version } = access
        .read(&generated_identity, "manifest.json", &protection)
        .unwrap()
    else {
        panic!("manifest must remain editable");
    };
    access
        .save(
            &generated_identity,
            "manifest.json",
            &text.replace("1.2.3", "1.2.4"),
            &version,
            &protection,
        )
        .unwrap();
    let revised = temp.path().join("Nights 1.2.4.pnds");
    bundle::pack_project_at(root, Some(&revised), false, "1.7.0").unwrap();
    let installed_new = bundle::install_bundle(&temp.path().join("fresh"), &revised).unwrap();
    let revised = crate::project::manifest::load_manifest(&installed_new).unwrap();
    assert_eq!(revised.id, manifest.id);
    assert_eq!(revised.version, "1.2.4");
    assert_eq!(fs::read(&archive).unwrap(), archive_bytes);
}
