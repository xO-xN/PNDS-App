use super::*;

#[test]
fn adds_the_original_five_modules_with_real_handoffs_from_the_eight_entry_catalog() {
    let temp = tempfile::tempdir().unwrap();
    let root = tests::project(temp.path(), "score");
    let before = fs::read(root.join("manifest.json")).unwrap();
    let protection = Protection::default();
    let mut access = CreationAccess::default();
    let identity = access.open(&root, &protection).unwrap().project.identity;
    let ids = [
        "players",
        "theme-follow",
        "locale-follow",
        "monitor-state",
        "hub",
    ];
    assert_eq!(
        access
            .module_catalog(&identity, &protection)
            .unwrap()
            .modules
            .len(),
        8
    );
    for id in ids {
        let catalog = access.module_catalog(&identity, &protection).unwrap();
        let result = access
            .add_module(
                &identity,
                id,
                None,
                catalog.handoff_version.as_deref(),
                &protection,
            )
            .unwrap();
        assert!(result.handoff_recorded);
        assert!(!result.already_added);
        assert!(result.error.is_none());
        for path in result.files {
            assert!(matches!(
                access.read(&identity, &path, &protection).unwrap(),
                CreationContent::Text { .. }
            ));
        }
        let record =
            fs::read_to_string(root.join(format!("modules/pnds-{id}/pnds-module.json"))).unwrap();
        assert!(record.contains("sha256:"));
        assert!(record.contains("hostProtocol"));
        assert!(record.contains("sha256"));
        assert!(record.contains("pending"));
    }
    assert_eq!(fs::read(root.join("manifest.json")).unwrap(), before);
    assert_eq!(
        fs::read_to_string(root.join("server.js")).unwrap(),
        "// unfinished score server"
    );
    assert!(!root.join("node_modules").exists());
    let handoff = access.read_handoff(&identity, &protection).unwrap();
    assert_eq!(handoff.text.matches("<!-- pnds-task:").count(), 5);
    let source = fs::read_to_string(root.join("modules/pnds-players/protocol.js")).unwrap();
    assert!(source.contains("function attachPlayers"));
    assert!(source.contains("policy.join"));
}

#[test]
fn retired_qr_cannot_be_added_and_existing_custom_files_remain_untouched() {
    let temp = tempfile::tempdir().unwrap();
    let root = tests::project(temp.path(), "score");
    let custom = root.join("modules/pnds-qr/qr.js");
    fs::create_dir_all(custom.parent().unwrap()).unwrap();
    fs::write(&custom, "// existing artist-owned QR").unwrap();
    let protection = Protection::default();
    let mut access = CreationAccess::default();
    let identity = access.open(&root, &protection).unwrap().project.identity;
    let catalog = access.module_catalog(&identity, &protection).unwrap();
    assert!(catalog.modules.iter().all(|entry| entry.id != "qr"));
    assert!(access
        .add_module(&identity, "qr", None, None, &protection)
        .is_err());
    assert_eq!(
        fs::read_to_string(custom).unwrap(),
        "// existing artist-owned QR"
    );
    assert!(!root.join("docs/creator-handoff.md").exists());
}

#[test]
fn repeats_preserve_custom_sources_agent_tasks_and_do_not_duplicate_handoffs() {
    let temp = tempfile::tempdir().unwrap();
    let root = tests::project(temp.path(), "score");
    let protection = Protection::default();
    let mut access = CreationAccess::default();
    let identity = access.open(&root, &protection).unwrap().project.identity;
    access
        .add_module(&identity, "theme-follow", None, None, &protection)
        .unwrap();
    let custom = root.join("modules/pnds-theme-follow/theme-follow.js");
    fs::write(&custom, "// artist customization").unwrap();
    let handoff_path = root.join("docs/creator-handoff.md");
    let before = fs::read_to_string(&handoff_path).unwrap().replace(
        "Status / 状态: pending",
        "Status / 状态: verified by artist",
    );
    fs::write(&handoff_path, &before).unwrap();
    let catalog = access.module_catalog(&identity, &protection).unwrap();
    let entry = catalog
        .modules
        .iter()
        .find(|entry| entry.id == "theme-follow")
        .unwrap();
    let repeated = access
        .add_module(
            &identity,
            "theme-follow",
            entry.record_version.as_deref(),
            catalog.handoff_version.as_deref(),
            &protection,
        )
        .unwrap();
    assert!(repeated.already_added);
    assert_eq!(
        fs::read_to_string(custom).unwrap(),
        "// artist customization"
    );
    assert_eq!(fs::read_to_string(handoff_path).unwrap(), before);
}

#[test]
fn external_handoff_and_record_changes_require_fresh_confirmation() {
    let temp = tempfile::tempdir().unwrap();
    let root = tests::project(temp.path(), "score");
    let protection = Protection::default();
    let mut access = CreationAccess::default();
    let identity = access.open(&root, &protection).unwrap().project.identity;
    let catalog = access.module_catalog(&identity, &protection).unwrap();
    fs::create_dir(root.join("docs")).unwrap();
    fs::write(root.join("docs/creator-handoff.md"), "External task").unwrap();
    let error = access
        .add_module(
            &identity,
            "theme-follow",
            None,
            catalog.handoff_version.as_deref(),
            &protection,
        )
        .unwrap_err();
    assert_eq!(error.code, CreationErrorCode::VersionConflict);
    assert!(!root.join("modules").exists());
    let catalog = access.module_catalog(&identity, &protection).unwrap();
    access
        .add_module(
            &identity,
            "theme-follow",
            None,
            catalog.handoff_version.as_deref(),
            &protection,
        )
        .unwrap();
    let catalog = access.module_catalog(&identity, &protection).unwrap();
    let entry = catalog
        .modules
        .iter()
        .find(|entry| entry.id == "theme-follow")
        .unwrap();
    let record = root.join("modules/pnds-theme-follow/pnds-module.json");
    let text = fs::read_to_string(&record).unwrap();
    fs::write(&record, format!("{text}\n")).unwrap();
    assert_eq!(
        access
            .add_module(
                &identity,
                "theme-follow",
                entry.record_version.as_deref(),
                catalog.handoff_version.as_deref(),
                &protection
            )
            .unwrap_err()
            .code,
        CreationErrorCode::VersionConflict
    );
}

#[test]
fn handoff_failure_reports_real_partial_files_and_retry_only_records_the_task() {
    use std::os::unix::fs::PermissionsExt;
    let temp = tempfile::tempdir().unwrap();
    let root = tests::project(temp.path(), "score");
    let protection = Protection::default();
    let mut access = CreationAccess::default();
    let identity = access.open(&root, &protection).unwrap().project.identity;
    let docs = root.join("docs");
    fs::create_dir(&docs).unwrap();
    fs::set_permissions(&docs, fs::Permissions::from_mode(0o555)).unwrap();
    let result = access
        .add_module(&identity, "locale-follow", None, None, &protection)
        .unwrap();
    fs::set_permissions(&docs, fs::Permissions::from_mode(0o755)).unwrap();
    assert!(!result.handoff_recorded);
    assert_eq!(result.error.unwrap().code, CreationErrorCode::Permission);
    assert!(result.files.iter().all(|path| root.join(path).is_file()));
    let source = root.join("modules/pnds-locale-follow/locale-follow.js");
    fs::write(&source, "// external agent already wired this").unwrap();
    let catalog = access.module_catalog(&identity, &protection).unwrap();
    let entry = catalog
        .modules
        .iter()
        .find(|entry| entry.id == "locale-follow")
        .unwrap();
    let retry = access
        .add_module(
            &identity,
            "locale-follow",
            entry.record_version.as_deref(),
            catalog.handoff_version.as_deref(),
            &protection,
        )
        .unwrap();
    assert!(retry.handoff_recorded);
    assert_eq!(
        fs::read_to_string(source).unwrap(),
        "// external agent already wired this"
    );
    assert_eq!(
        access
            .read_handoff(&identity, &protection)
            .unwrap()
            .text
            .matches("<!-- pnds-task:")
            .count(),
        1
    );
    assert!(fs::read_dir(root.join("modules"))
        .unwrap()
        .all(|entry| !entry
            .unwrap()
            .file_name()
            .to_string_lossy()
            .starts_with(".pnds-save-")));
}

#[test]
fn protected_sources_unknown_ids_and_escaping_links_cannot_add_modules() {
    use std::os::unix::fs::symlink;
    let temp = tempfile::tempdir().unwrap();
    let root = tests::project(temp.path(), "score");
    for source in [
        CreationSource::Bundle,
        CreationSource::Utility,
        CreationSource::ReadOnlyFolder,
    ] {
        let protection = match source {
            CreationSource::Bundle => Protection {
                bundles: vec![root.clone()],
                ..Default::default()
            },
            CreationSource::Utility => Protection {
                utilities: vec![root.clone()],
                ..Default::default()
            },
            _ => {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(&root, fs::Permissions::from_mode(0o555)).unwrap();
                Protection::default()
            }
        };
        let mut access = CreationAccess::default();
        let opened = access.open(&root, &protection).unwrap();
        assert_eq!(opened.project.source, source);
        assert_eq!(
            access
                .add_module(
                    &opened.project.identity,
                    "theme-follow",
                    None,
                    None,
                    &protection
                )
                .unwrap_err()
                .code,
            CreationErrorCode::Permission
        );
    }
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(&root, fs::Permissions::from_mode(0o755)).unwrap();
    let mut access = CreationAccess::default();
    let protection = Protection::default();
    let identity = access.open(&root, &protection).unwrap().project.identity;
    assert_eq!(
        access
            .add_module(&identity, "../../elsewhere", None, None, &protection)
            .unwrap_err()
            .code,
        CreationErrorCode::InvalidProject
    );
    let outside = temp.path().join("outside");
    fs::create_dir(&outside).unwrap();
    symlink(&outside, root.join("modules")).unwrap();
    assert_eq!(
        access
            .add_module(&identity, "theme-follow", None, None, &protection)
            .unwrap_err()
            .code,
        CreationErrorCode::PathEscape
    );
    assert_eq!(fs::read_dir(outside).unwrap().count(), 0);
}

#[test]
fn existing_unknown_module_files_are_never_replaced_or_claimed_as_added() {
    let temp = tempfile::tempdir().unwrap();
    let root = tests::project(temp.path(), "score");
    fs::create_dir_all(root.join("modules/pnds-theme-follow")).unwrap();
    fs::write(
        root.join("modules/pnds-theme-follow/theme-follow.js"),
        "// custom theme",
    )
    .unwrap();
    let mut access = CreationAccess::default();
    let protection = Protection::default();
    let identity = access.open(&root, &protection).unwrap().project.identity;
    assert_eq!(
        access
            .add_module(&identity, "theme-follow", None, None, &protection)
            .unwrap_err()
            .code,
        CreationErrorCode::TargetExists
    );
    assert_eq!(
        fs::read_to_string(root.join("modules/pnds-theme-follow/theme-follow.js")).unwrap(),
        "// custom theme"
    );
    assert!(!root.join("docs").exists());
}

#[test]
fn default_and_added_sources_round_trip_in_a_real_bundle_while_handoff_stays_in_source() {
    let temp = tempfile::tempdir().unwrap();
    let protection = Protection::default();
    let mut access = CreationAccess::default();
    let prepared = access
        .create_blank(
            &NewProjectOptions {
                parent: temp.path().to_string_lossy().into_owned(),
                folder_name: "score".into(),
                name: "Score".into(),
                author: "".into(),
                description: "".into(),
                locale: "en".into(),
                audio_mode: None,
                git_name: None,
                git_email: None,
            },
            &super::tests::shared_libraries(),
            &protection,
        )
        .unwrap();
    let identity = prepared.project.identity;
    access.commit(&identity, &protection).unwrap();
    let before_manifest = fs::read(temp.path().join("score/manifest.json")).unwrap();
    let catalog = access.module_catalog(&identity, &protection).unwrap();
    assert_eq!(
        catalog
            .modules
            .iter()
            .find(|module| module.id == "players")
            .unwrap()
            .default_wiring,
        Some(true)
    );
    let default_source =
        fs::read(temp.path().join("score/modules/pnds-players/protocol.js")).unwrap();
    access
        .add_module(
            &identity,
            "theme-follow",
            None,
            catalog.handoff_version.as_deref(),
            &protection,
        )
        .unwrap();
    let before = fs::read(
        temp.path()
            .join("score/modules/pnds-theme-follow/theme-follow.js"),
    )
    .unwrap();
    let output = temp.path().join("score.pnds");
    crate::project::bundle::pack_project_at_with_libraries(
        &temp.path().join("score"),
        Some(&output),
        false,
        "1.6.0",
        Some(&super::tests::shared_libraries()),
    )
    .unwrap();
    let installed = crate::project::bundle::install_bundle_with_libraries(
        &temp.path().join("bundles"),
        &output,
        Some(&super::tests::shared_libraries()),
    )
    .unwrap();
    assert_eq!(
        fs::read(installed.join("modules/pnds-theme-follow/theme-follow.js")).unwrap(),
        before
    );
    assert_eq!(
        fs::read(installed.join("modules/pnds-players/protocol.js")).unwrap(),
        default_source
    );
    assert!(!installed.join("docs/creator-handoff.md").exists());
    assert_eq!(
        fs::read(temp.path().join("score/manifest.json")).unwrap(),
        before_manifest
    );
    assert!(temp.path().join("score/docs/creator-handoff.md").is_file());
}

#[test]
fn app_updates_preserve_legacy_module_versions_files_and_original_pending_task() {
    let temp = tempfile::tempdir().unwrap();
    let root = tests::project(temp.path(), "score");
    let directory = root.join("modules/pnds-monitor-state");
    fs::create_dir_all(&directory).unwrap();
    let names = [
        "monitor-state.js",
        "client.js",
        "package.json",
        "README.md",
        "LICENSE.md",
    ];
    for name in names {
        fs::write(directory.join(name), "// author's legacy implementation").unwrap();
    }
    let legacy_hashes: serde_json::Value =
        serde_json::from_str(include_str!("../../../resources/modules/LEGACY.json")).unwrap();
    let record = serde_json::json!({
        "formatVersion": 1, "id": "monitor-state", "version": "0.1.0",
        "source": { "repository": "https://github.com/xO-xN/PNDS-Template",
            "revision": "e3f4769537d6aeb2016b76610e80dea7b639384f", "version": "0.5.1" },
        "files": names.map(|name| serde_json::json!({"path": name, "sha256": legacy_hashes[if name == "LICENSE.md" {name.to_string()} else {format!("monitor-state/{name}")}]})),
        "wiring": "pending", "validation": "pending"
    });
    fs::write(
        directory.join("pnds-module.json"),
        serde_json::to_vec(&record).unwrap(),
    )
    .unwrap();
    let protection = Protection::default();
    let mut access = CreationAccess::default();
    let identity = access.open(&root, &protection).unwrap().project.identity;
    let catalog = access.module_catalog(&identity, &protection).unwrap();
    let module = catalog
        .modules
        .iter()
        .find(|entry| entry.id == "monitor-state")
        .unwrap();
    assert_eq!(module.version, "0.1.0");
    assert_eq!(module.state, modules::ModuleState::NeedsHandoff);
    let result = access
        .add_module(
            &identity,
            "monitor-state",
            module.record_version.as_deref(),
            None,
            &protection,
        )
        .unwrap();
    assert!(result.handoff_recorded);
    assert!(!directory.join("monitor-client.js").exists());
    assert_eq!(
        fs::read_to_string(directory.join("client.js")).unwrap(),
        "// author's legacy implementation"
    );
    assert!(access
        .read_handoff(&identity, &protection)
        .unwrap()
        .text
        .contains("(0.1.0)"));
    assert_eq!(result.files.len(), 6);
    let catalog = access.module_catalog(&identity, &protection).unwrap();
    assert_eq!(
        catalog
            .modules
            .iter()
            .find(|entry| entry.id == "monitor-state")
            .unwrap()
            .state,
        modules::ModuleState::Added
    );
}

#[test]
fn prior_modern_snapshot_keeps_all_five_custom_modules_and_original_handoffs() {
    let temp = tempfile::tempdir().unwrap();
    let root = tests::project(temp.path(), "score");
    let snapshots: serde_json::Value =
        serde_json::from_str(include_str!("../../../resources/modules/PREVIOUS.json")).unwrap();
    let previous = &snapshots[0];
    assert_eq!(
        previous["revision"],
        "sha256:5d136e820c0d9cf8d206694c44b79665e60e21849352a619be86b1a5ed566c72"
    );
    let protection = Protection::default();
    let mut access = CreationAccess::default();
    let identity = access.open(&root, &protection).unwrap().project.identity;
    for id in [
        "players",
        "theme-follow",
        "locale-follow",
        "monitor-state",
        "hub",
    ] {
        let catalog = access.module_catalog(&identity, &protection).unwrap();
        access
            .add_module(
                &identity,
                id,
                None,
                catalog.handoff_version.as_deref(),
                &protection,
            )
            .unwrap();
        let directory = root.join(format!("modules/pnds-{id}"));
        let record_path = directory.join("pnds-module.json");
        let mut record: serde_json::Value =
            serde_json::from_slice(&fs::read(&record_path).unwrap()).unwrap();
        record["source"] = serde_json::json!({"repository": previous["repository"], "revision": previous["revision"], "version": previous["version"]});
        for file in record["files"].as_array_mut().unwrap() {
            let name = file["path"].as_str().unwrap().to_string();
            let path = if name == "LICENSE.md" {
                name.to_string()
            } else {
                format!("{id}/{name}")
            };
            file["sha256"] = previous["files"][path].clone();
            fs::write(
                directory.join(name),
                "// author's custom previous-release source",
            )
            .unwrap();
        }
        let original_record = serde_json::to_vec(&record).unwrap();
        fs::write(&record_path, &original_record).unwrap();
        let original_task = record["handoffTaskId"].as_str().unwrap();
        let catalog = access.module_catalog(&identity, &protection).unwrap();
        let entry = catalog.modules.iter().find(|entry| entry.id == id).unwrap();
        assert_eq!(entry.state, modules::ModuleState::Added, "{id}");
        assert_eq!(entry.version, "0.2.0");
        let handoff_path = root.join("docs/creator-handoff.md");
        let handoff = fs::read_to_string(&handoff_path).unwrap();
        let retry_text = handoff.replace(
            &format!("<!-- pnds-task:{original_task} -->"),
            "<!-- task removed externally -->",
        );
        fs::write(&handoff_path, retry_text).unwrap();
        let catalog = access.module_catalog(&identity, &protection).unwrap();
        let entry = catalog.modules.iter().find(|entry| entry.id == id).unwrap();
        assert_eq!(entry.state, modules::ModuleState::NeedsHandoff);
        let retry = access
            .add_module(
                &identity,
                id,
                entry.record_version.as_deref(),
                catalog.handoff_version.as_deref(),
                &protection,
            )
            .unwrap();
        assert!(retry.handoff_recorded);
        let handoff = access.read_handoff(&identity, &protection).unwrap();
        assert_eq!(
            handoff
                .text
                .matches(&format!("<!-- pnds-task:{original_task} -->"))
                .count(),
            1
        );
        assert_eq!(fs::read(&record_path).unwrap(), original_record);
        for file in record["files"].as_array().unwrap() {
            assert_eq!(
                fs::read_to_string(directory.join(file["path"].as_str().unwrap())).unwrap(),
                "// author's custom previous-release source"
            );
        }
        for forged in [
            {
                let mut value = record.clone();
                value["source"]["revision"] = "sha256:unknown-release".into();
                value
            },
            {
                let mut value = record.clone();
                value["files"][0]["sha256"] = "0".repeat(64).into();
                value
            },
        ] {
            fs::write(&record_path, serde_json::to_vec(&forged).unwrap()).unwrap();
            let catalog = access.module_catalog(&identity, &protection).unwrap();
            assert_eq!(
                catalog
                    .modules
                    .iter()
                    .find(|entry| entry.id == id)
                    .unwrap()
                    .state,
                modules::ModuleState::Conflict
            );
        }
        fs::write(&record_path, &original_record).unwrap();
    }
}

#[test]
fn published_modules_wire_together_through_real_node_http_and_socket_clients() {
    let temp = tempfile::tempdir().unwrap();
    let root = tests::project(temp.path(), "score");
    let protection = Protection::default();
    let mut access = CreationAccess::default();
    let identity = access.open(&root, &protection).unwrap().project.identity;
    for id in [
        "players",
        "theme-follow",
        "locale-follow",
        "monitor-state",
        "hub",
    ] {
        let catalog = access.module_catalog(&identity, &protection).unwrap();
        let result = access
            .add_module(
                &identity,
                id,
                None,
                catalog.handoff_version.as_deref(),
                &protection,
            )
            .unwrap();
        assert!(result.handoff_recorded);
    }
    let script =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("src/project/creation/modules_runtime.mjs");
    let output = std::process::Command::new("node")
        .arg(script)
        .arg(root)
        .output()
        .expect("Node 24 for the published-module fixture");
    assert!(
        output.status.success(),
        "{}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
}

#[test]
fn approved_hub_runs_without_project_dependencies_through_verified_shared_entry() {
    let temp = tempfile::tempdir().unwrap();
    let root = tests::project(temp.path(), "hub-score");
    let original_manifest = fs::read(root.join("manifest.json")).unwrap();
    let data = temp.path().join("data");
    let resources = tests::shared_libraries();
    let protection = Protection::default();
    let mut access = CreationAccess::default();
    let identity = access.open(&root, &protection).unwrap().project.identity;
    let task = access
        .begin_assistant_task(&identity, AssistantMode::Edit, None, &data, &protection)
        .unwrap();
    let proposed = access
        .propose_assistant_resources(
            &identity,
            &task.id,
            &AssistantResourceRequest {
                modules: vec!["hub".into()],
                libraries: vec![],
                reason: "Connect this score to the configured existing hub".into(),
                alternative: None,
            },
            &data,
            &resources,
            &protection,
        )
        .unwrap();
    assert!(!root.join("modules").exists());
    access
        .decide_assistant_resources(
            &identity,
            &task.id,
            &proposed.resource_plans[0].id,
            AssistantResourceDecision::Approved,
            &data,
            &protection,
        )
        .unwrap();
    access
        .adopt_assistant_module(&identity, &task.id, "hub", &data, &resources, &protection)
        .unwrap();
    let package: serde_json::Value =
        serde_json::from_slice(&fs::read(root.join("package.json")).unwrap()).unwrap();
    assert_eq!(package["dependencies"]["socket.io-client"], "4.8.4");
    let CreationContent::Text { text, version } = access
        .read(&identity, "manifest.json", &protection)
        .unwrap()
    else {
        panic!("manifest must be text");
    };
    let mut value: serde_json::Value = serde_json::from_str(&text).unwrap();
    value["telematic"] = serde_json::json!(true);
    value["scoreServer"]["entry"] = serde_json::json!("server.mjs");
    access
        .write_assistant_file(
            &identity,
            &task.id,
            &AssistantWrite {
                path: "manifest.json".into(),
                version: Some(version),
                text: Some(value.to_string()),
                edits: None,
            },
            &data,
            &protection,
        )
        .unwrap();
    access
        .write_assistant_file(
            &identity,
            &task.id,
            &AssistantWrite {
                path: "server.mjs".into(),
                version: None,
                text: Some(include_str!("hub_project.mjs").into()),
                edits: None,
            },
            &data,
            &protection,
        )
        .unwrap();
    let manifest = crate::project::manifest::load_manifest_lenient(&root).unwrap();
    assert!(manifest.telematic());
    let resolved = crate::project::shared_libraries::LibraryCatalog::load(&resources)
        .unwrap()
        .resolve(&resources, &manifest.shared_libraries)
        .unwrap();
    assert!(!root.join("node_modules").exists());
    let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("src/project/creation/hub_runtime.mjs");
    let output = std::process::Command::new("node")
        .arg(script)
        .arg(&root)
        .env(
            "PNDS_SHARED_LIBRARIES",
            serde_json::to_string(&resolved).unwrap(),
        )
        .env_remove("NODE_PATH")
        .output()
        .expect("Node 24 for the approved-hub fixture");
    assert!(
        output.status.success(),
        "{}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    access.end_assistant_task(&identity, &task.id);
    let undone = access
        .undo_assistant_task(&identity, &task.id, None, &data, &protection)
        .unwrap();
    assert!(undone.files.iter().all(|file| file.undone));
    assert!(!root.join("modules/pnds-hub").exists());
    assert!(!root.join("server.mjs").exists());
    assert!(!root.join("package.json").exists());
    assert_eq!(
        fs::read(root.join("manifest.json")).unwrap(),
        original_manifest
    );
    assert_eq!(
        fs::read_to_string(root.join("server.js")).unwrap(),
        "// unfinished score server"
    );
}
