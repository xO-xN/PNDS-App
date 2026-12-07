use super::*;
use std::fs;

pub(super) fn shared_libraries() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("resources/shared-libraries")
}

#[test]
fn reviewed_handoff_requires_current_files_and_preserves_task_identity_on_retry() {
    use crate::project::handoff::HandoffTask;
    let temp = tempfile::tempdir().unwrap();
    let root = project(temp.path(), "reviewed-handoff");
    let protection = Protection::default();
    let mut access = CreationAccess::default();
    let identity = access.open(&root, &protection).unwrap().project.identity;
    let task = HandoffTask {
        id: "701a5180-a2dd-47dc-9319-9312f3790f64".into(),
        intent: "Connect two files".into(),
        files: vec!["server.js".into(), "public/new.js".into()],
        acceptance: "Creator tests the result".into(),
        status: "pending".into(),
    };
    let review = access
        .preview_handoff(&identity, task.clone(), &protection)
        .unwrap();
    fs::write(root.join("server.js"), "external work").unwrap();
    assert_eq!(
        access
            .confirm_handoff(&identity, &review.token, &protection)
            .unwrap_err()
            .code,
        CreationErrorCode::VersionConflict
    );
    assert!(access
        .read_handoff(&identity, &protection)
        .unwrap()
        .version
        .is_none());
    let fresh = access
        .preview_handoff(&identity, task, &protection)
        .unwrap();
    let receipt = access
        .confirm_handoff(&identity, &fresh.token, &protection)
        .unwrap();
    assert_eq!(receipt.task.id, review.task.id);
    assert_eq!(receipt.revision, review.revision);
    let retried = access
        .confirm_handoff(&identity, &fresh.token, &protection)
        .unwrap();
    assert_eq!(retried.document.text, receipt.document.text);
    access
        .open(&project(temp.path(), "other-handoff"), &protection)
        .unwrap();
    assert_eq!(
        access
            .confirm_handoff(&identity, &fresh.token, &protection)
            .unwrap_err()
            .code,
        CreationErrorCode::InvalidIdentity
    );
}

#[test]
fn handoff_copy_contains_bundled_rules_for_the_whole_current_list() {
    use crate::project::handoff::{handoff_instructions, HandoffTask, HANDOFF_SKILL};
    let temp = tempfile::tempdir().unwrap();
    let root = project(temp.path(), "whole-handoff");
    let protection = Protection::default();
    let mut access = CreationAccess::default();
    let identity = access.open(&root, &protection).unwrap().project.identity;
    let mut receipts = Vec::new();
    for (id, intent) in [
        ("701a5180-a2dd-47dc-9319-9312f3790f64", "First task"),
        ("701a5180-a2dd-47dc-9319-9312f3790f65", "Second task"),
    ] {
        let task = HandoffTask {
            id: id.into(),
            intent: intent.into(),
            files: vec!["server.js".into()],
            acceptance: "Check the result".into(),
            status: "pending".into(),
        };
        let review = access
            .preview_handoff(&identity, task, &protection)
            .unwrap();
        receipts.push(
            access
                .confirm_handoff(&identity, &review.token, &protection)
                .unwrap(),
        );
    }
    let first = &receipts[0];
    let second = &receipts[1];
    assert_ne!(first.task.id, second.task.id);
    assert!(second.document.text.contains("First task"));
    assert!(second.document.text.contains("Second task"));
    assert_eq!(first.instructions, second.instructions);
    assert_eq!(second.instructions, handoff_instructions());
    assert!(second.instructions.is_ascii());
    assert!(second.instructions.contains("Follow `AGENTS.md`."));
    assert!(second.instructions.contains("Complete every current task"));
    assert!(second.instructions.contains("docs/handoff-history/"));
    assert!(!second.instructions.contains(&second.task.id));
    assert!(!second.instructions.contains("name: pnds-handoff"));
    assert!(HANDOFF_SKILL.starts_with("---\nname: pnds-handoff\n"));
    let config: serde_json::Value =
        serde_json::from_str(include_str!("../../../tauri.conf.json")).unwrap();
    assert_eq!(
        config["bundle"]["resources"]["resources/skills/pnds-handoff/SKILL.md"],
        "skills/pnds-handoff/SKILL.md"
    );
}

#[test]
fn reviewed_handoff_correction_replaces_only_its_task_and_archives_the_saved_document() {
    use crate::project::handoff::{HandoffTask, HANDOFF_PATH};
    let temp = tempfile::tempdir().unwrap();
    let root = project(temp.path(), "handoff-correction");
    let protection = Protection::default();
    let mut access = CreationAccess::default();
    let identity = access.open(&root, &protection).unwrap().project.identity;
    let task = HandoffTask {
        id: "701a5180-a2dd-47dc-9319-9312f3790f64".into(),
        intent: "Keep fixed fundamentals".into(),
        files: vec!["server.js".into()],
        acceptance: "Only tiny detuning".into(),
        status: "pending".into(),
    };
    let first = access
        .preview_handoff(&identity, task.clone(), &protection)
        .unwrap();
    access
        .confirm_handoff(&identity, &first.token, &protection)
        .unwrap();
    let mut other = task.clone();
    other.id = "701a5180-a2dd-47dc-9319-9312f3790f65".into();
    other.intent = "Unrelated unfinished lighting".into();
    other.acceptance = "Keep the lighting task active".into();
    let review = access
        .preview_handoff(&identity, other, &protection)
        .unwrap();
    access
        .confirm_handoff(&identity, &review.token, &protection)
        .unwrap();
    let before = fs::read_to_string(root.join(HANDOFF_PATH)).unwrap();
    let mut corrected = task.clone();
    corrected.acceptance = "At most 17 cents of detuning".into();
    let review = access
        .preview_handoff(&identity, corrected, &protection)
        .unwrap();
    let receipt = access
        .confirm_handoff(&identity, &review.token, &protection)
        .unwrap();
    assert_eq!(receipt.document.text.matches(&task.marker()).count(), 1);
    assert!(!receipt.document.text.contains("Only tiny detuning"));
    assert!(receipt
        .document
        .text
        .contains("Unrelated unfinished lighting"));
    let archive = root.join(super::handoff::archive_path(&before));
    assert_eq!(fs::read_to_string(archive).unwrap(), before);
}

#[test]
fn blank_project_is_complete_localized_and_prepared_without_replacing_the_old_workspace() {
    let temp = tempfile::tempdir().unwrap();
    let old = project(temp.path(), "old");
    fs::create_dir_all(old.join("public")).unwrap();
    fs::write(
        old.join("public/monitor.html"),
        "legacy page with its own layout",
    )
    .unwrap();
    let mut access = CreationAccess::default();
    let protection = Protection::default();
    let old_identity = access.open(&old, &protection).unwrap().project.identity;
    let options = NewProjectOptions {
        parent: temp.path().to_string_lossy().into_owned(),
        folder_name: "new-score".into(),
        name: "My New Score".into(),
        author: "Composer".into(),
        description: "A new piece.".into(),
        locale: "zh-CN".into(),
        audio_mode: None,
        git_name: None,
        git_email: None,
    };
    let prepared = access
        .create_blank(&options, &super::tests::shared_libraries(), &protection)
        .unwrap();
    assert_eq!(
        fs::read_to_string(old.join("public/monitor.html")).unwrap(),
        "legacy page with its own layout"
    );
    assert!(!old.join("pnds.preview.json").exists());
    assert_eq!(prepared.project.source, CreationSource::Folder);
    assert_eq!(prepared.project.name, "My New Score");
    assert!(access.read(&old_identity, "server.js", &protection).is_ok());
    let mut generated = CreationAccess::default();
    let generated_identity = generated
        .open(&temp.path().join("new-score"), &protection)
        .unwrap()
        .project
        .identity;
    let players = generated
        .module_catalog(&generated_identity, &protection)
        .unwrap()
        .modules
        .into_iter()
        .find(|entry| entry.id == "players")
        .unwrap();
    assert_eq!(players.state, super::modules::ModuleState::Added);
    assert_eq!(players.default_wiring, Some(true));
    let added = generated
        .add_module(
            &generated_identity,
            "players",
            players.record_version.as_deref(),
            None,
            &protection,
        )
        .unwrap();
    assert!(added.already_added);
    assert!(!added.handoff_recorded);
    let path = "modules/pnds-players/client.js";
    let CreationContent::Text { text, version, .. } = generated
        .read(&generated_identity, path, &protection)
        .unwrap()
    else {
        panic!("module source")
    };
    let edited = format!("{text}\n// Creator customization\n");
    generated
        .save(&generated_identity, path, &edited, &version, &protection)
        .unwrap();
    let refreshed = generated
        .module_catalog(&generated_identity, &protection)
        .unwrap()
        .modules
        .into_iter()
        .find(|entry| entry.id == "players")
        .unwrap();
    generated
        .add_module(
            &generated_identity,
            "players",
            refreshed.record_version.as_deref(),
            None,
            &protection,
        )
        .unwrap();
    let CreationContent::Text {
        text: preserved, ..
    } = generated
        .read(&generated_identity, path, &protection)
        .unwrap()
    else {
        panic!("module source")
    };
    assert_eq!(preserved, edited);
    assert!(generated
        .assistant_overview(&generated_identity, &protection)
        .unwrap()
        .content_paths
        .contains(&path.to_string()));

    assert!(generated
        .read_handoff(&generated_identity, &protection)
        .unwrap()
        .version
        .is_none());
    let root = temp.path().join("new-score");
    // Creation is complete only after an independent standard initial version.
    let history = std::process::Command::new("git")
        .args(["log", "-1", "--format=%an <%ae> %s"])
        .current_dir(&root)
        .output()
        .unwrap();
    assert!(
        history.status.success(),
        "new project has no initial version"
    );
    assert_eq!(
        String::from_utf8(history.stdout).unwrap(),
        "Composer <creator@pnds.local> Initial project\n"
    );
    let manifest = crate::project::manifest::load_manifest(&root).unwrap();
    assert!(manifest.id.starts_with("new-score-"));
    assert_eq!(manifest.schema_version, 2);
    assert_eq!(manifest.shared_libraries.len(), 3);
    assert_eq!(
        manifest
            .shared_libraries
            .iter()
            .map(|item| (item.id.as_str(), item.version.as_str()))
            .collect::<Vec<_>>(),
        [
            ("express", "5.3.0"),
            ("socket.io", "4.8.4"),
            ("osc-min", "2.1.2")
        ]
    );
    let package: serde_json::Value =
        serde_json::from_slice(&fs::read(root.join("package.json")).unwrap()).unwrap();
    assert_eq!(
        package["dependencies"],
        serde_json::json!({"express":"5.3.0","socket.io":"4.8.4","osc-min":"2.1.2"})
    );
    assert_eq!(
        manifest.audio.default_mode,
        crate::types::AudioMode::Internal
    );
    assert_eq!(
        manifest.audio.supported_modes,
        [crate::types::AudioMode::Internal]
    );
    assert_eq!(manifest.audio.output_channels, 2);
    crate::project::bundle::validate_packable_with_libraries(&root, Some(&shared_libraries()))
        .unwrap();
    assert!(!root.join("node_modules").exists());
    for path in [
        "public/monitor.js",
        "public/performer.js",
        "public/style.css",
        "public/pnds-preview.mjs",
        "pnds.preview.json",
        "docs/implementation.md",
    ] {
        assert!(root.join(path).is_file(), "missing Blank entry: {path}");
    }
    assert_eq!(
        fs::read_to_string(root.join("public/pnds-preview.mjs")).unwrap(),
        include_str!("../../../resources/parameter-preview/adapter.mjs")
    );
    let declaration: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(root.join("pnds.preview.json")).unwrap()).unwrap();
    assert_eq!(
        declaration,
        serde_json::json!({"schemaVersion":1,"parameters":[]})
    );
    let provenance: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(root.join("docs/template-source.json")).unwrap())
            .unwrap();
    assert_eq!(provenance["version"], "1.7.2");
    assert_eq!(provenance["audioMode"], "internal");
    for role in ["monitor", "performer"] {
        let page = fs::read_to_string(root.join(format!("public/{role}.html"))).unwrap();
        assert!(page.contains("href=\"./style.css\""));
        assert!(page.contains(&format!("src=\"./{role}.js\"")));
        assert!(page.contains("src=\"./socket.io/socket.io.js\""));
        assert!(!page.contains("<style>"));
    }
    let guide = fs::read_to_string(root.join("docs/implementation.md")).unwrap();
    assert!(guide.contains("public/monitor.js") && guide.contains("pnds.preview.json"));
    assert!(guide.contains("刷新") && guide.contains("重启"));
    assert!(access
        .assistant_overview(&old_identity, &protection)
        .is_ok());
    assert!(root.join("README.md").is_file());
    assert!(!root.join("README.zh-CN.md").exists());
    let readme = crate::project::readme::read_project_readme(root.clone(), Some("zh-CN"))
        .unwrap()
        .unwrap();
    assert!(readme.contains("title: My New Score\ncomposer: Composer\n"));
    assert!(!root.join("docs/creator-handoff.md").exists());
    assert!(fs::read_to_string(root.join("AGENTS.md"))
        .unwrap()
        .contains("/Applications/PNDS.app/Contents/Resources/help/en/reference/README.md"));
    access
        .commit(&prepared.project.identity, &protection)
        .unwrap();
    assert!(access
        .read(&prepared.project.identity, "server.js", &protection)
        .is_ok());
    assert_eq!(
        access
            .read(&old_identity, "server.js", &protection)
            .unwrap_err()
            .code,
        CreationErrorCode::InvalidIdentity
    );
}

#[test]
fn blank_readme_has_a_default_language_fallback_and_only_creator_content() {
    let temp = tempfile::tempdir().unwrap();
    for locale in ["en", "zh-CN"] {
        let created = CreationAccess::default()
            .create_blank(
                &NewProjectOptions {
                    parent: temp.path().display().to_string(),
                    folder_name: format!("empty-{locale}").to_lowercase(),
                    name: "Untitled".into(),
                    author: String::new(),
                    description: String::new(),
                    locale: locale.into(),
                    audio_mode: None,
                    git_name: None,
                    git_email: None,
                },
                &shared_libraries(),
                &Protection::default(),
            )
            .unwrap();
        let root = PathBuf::from(created.project.root);
        let heading = if locale == "en" {
            "About the piece"
        } else {
            "作品简介："
        };
        let expected = format!("# Untitled\n\ntitle: Untitled\ncomposer: \n\n## {heading}\n\n\n");
        for display in ["en", "zh-CN"] {
            assert_eq!(
                crate::project::readme::read_project_readme(root.clone(), Some(display)).unwrap(),
                Some(expected.clone()),
            );
        }
        let agents = fs::read_to_string(root.join("AGENTS.md")).unwrap();
        let strings: serde_json::Value = serde_json::from_str(if locale == "en" {
            include_str!("../../../../locales/en.json")
        } else {
            include_str!("../../../../locales/zh-CN.json")
        })
        .unwrap();
        let hint = strings["creation.newProject.agentHint"].as_str().unwrap();
        let conventions = include_str!("../../../resources/creator-project-conventions.md").trim();
        let entry = crate::project::handoff::AGENT_ENTRY.trim();
        assert!(agents.starts_with("# Untitled\n\n"));
        assert!(!conventions.is_empty());
        assert_eq!(agents.matches(conventions).count(), 1);
        assert!(agents.contains("actual random/semantic choices"));
        assert!(agents.contains("Version work data, preserve original recordings"));
        assert!(agents.contains("legacy defaults or bounded inference"));
        assert!(agents.contains("verify existing-record playback"));
        assert_eq!(agents.matches(entry).count(), 1);
        let hint_at = agents.find(hint).unwrap();
        let conventions_at = agents.find(conventions).unwrap();
        let entry_at = agents.find(entry).unwrap();
        assert!(hint_at < conventions_at && conventions_at < entry_at);
        assert!(agents
            .contains("/Applications/PNDS.app/Contents/Resources/help/en/reference/README.md"));
        assert!(agents
            .contains("/Applications/PNDS.app/Contents/Resources/skills/pnds-handoff/SKILL.md"));
        assert!(!root.join("docs/creator-handoff.md").exists());
        let ignored = std::process::Command::new("git")
            .args([
                "check-ignore",
                ".pnds-creation/history.json",
                "node_modules/socket.io/index.js",
                ".DS_Store",
            ])
            .current_dir(&root)
            .output()
            .unwrap();
        assert!(ignored.status.success());
        assert_eq!(
            String::from_utf8(ignored.stdout).unwrap().lines().count(),
            3
        );
        let repo = git2::Repository::open(&root).unwrap();
        let tree = repo.head().unwrap().peel_to_tree().unwrap();
        assert!(tree.get_path(Path::new(".gitignore")).is_ok());
        assert!(tree
            .get_path(Path::new("supercollider/synthdefs/pndsBlank.scsyndef"))
            .is_ok());
    }
}

#[test]
fn blank_requires_verified_default_libraries_before_publishing_and_preserves_the_active_project() {
    let temp = tempfile::tempdir().unwrap();
    let mut access = CreationAccess::default();
    let protection = Protection::default();
    let old = project(temp.path(), "old");
    let identity = access.open(&old, &protection).unwrap().project.identity;
    let resources = temp.path().join("unavailable-libraries");
    let options = NewProjectOptions {
        parent: temp.path().display().to_string(),
        folder_name: "new".into(),
        name: "New".into(),
        author: String::new(),
        description: String::new(),
        locale: "en".into(),
        audio_mode: None,
        git_name: None,
        git_email: None,
    };
    for damaged in [false, true] {
        if damaged {
            fs::create_dir(&resources).unwrap();
            fs::write(resources.join("catalog.json"), "invalid catalog").unwrap();
        }
        let error = access
            .create_blank(&options, &resources, &protection)
            .unwrap_err();
        assert_eq!(error.code, CreationErrorCode::InvalidProject);
        assert!(error.detail.contains("express 5.3.0"), "{}", error.detail);
        assert!(!temp.path().join("new").exists());
        assert!(!fs::read_dir(temp.path()).unwrap().any(|entry| entry
            .unwrap()
            .file_name()
            .to_string_lossy()
            .starts_with(".pnds-create-")));
        assert!(access.read(&identity, "server.js", &protection).is_ok());
    }
}

#[test]
fn blank_preview_recipe_binds_saved_literals_and_distinguishes_authored_files_from_template_assets()
{
    let temp = tempfile::tempdir().unwrap();
    for locale in ["en", "zh-CN"] {
        let mut access = CreationAccess::default();
        let protection = Protection::default();
        let options = NewProjectOptions {
            parent: temp.path().to_string_lossy().into_owned(),
            folder_name: format!("recipe-{locale}").to_lowercase(),
            name: "Recipe".into(),
            author: String::new(),
            description: String::new(),
            locale: locale.into(),
            audio_mode: None,
            git_name: None,
            git_email: None,
        };
        let prepared = access
            .create_blank(&options, &super::tests::shared_libraries(), &protection)
            .unwrap();
        let identity = prepared.project.identity;
        access.commit(&identity, &protection).unwrap();
        let root = PathBuf::from(prepared.project.root);
        assert!(access
            .assistant_overview(&identity, &protection)
            .unwrap()
            .content_paths
            .is_empty());
        let guide = fs::read_to_string(root.join("docs/implementation.md")).unwrap();
        assert!(guide.contains("1.7.2") && !guide.contains("{{templateVersion}}"));
        let example = |language: &str| {
            guide
                .split(&format!("```{language}\n"))
                .nth(1)
                .unwrap()
                .split("```")
                .next()
                .unwrap()
                .lines()
                .map(|line| line.strip_prefix("   ").unwrap_or(line))
                .collect::<Vec<_>>()
                .join("\n")
                .trim_end()
                .to_owned()
        };
        let code = example("js");
        let declaration = example("json");
        let source = fs::read_to_string(root.join("public/monitor.js"))
            .unwrap()
            .replace("const previewParameters = {}", &code);
        fs::write(root.join("public/monitor.js"), &source).unwrap();
        fs::write(root.join("pnds.preview.json"), &declaration).unwrap();
        let contract: ParameterContract = serde_json::from_str(&declaration).unwrap();
        let request = ParameterRequest {
            spec: contract.parameters[0].clone(),
            current: serde_json::json!(48),
            suggested_min: None,
            suggested_max: None,
        };
        let binding = access
            .bind_parameters(
                &identity,
                "public/monitor.js",
                &file_version(source.as_bytes()),
                &source,
                &[request],
                &protection,
            )
            .unwrap();
        assert_eq!(binding.parameters[0].value, Some(serde_json::json!(48)));
        fs::write(root.join("public/style.css"), "h1 { color: red; }\n").unwrap();
        fs::write(
            root.join("public/helper.mjs"),
            "export const authored = true\n",
        )
        .unwrap();
        let paths = access
            .assistant_overview(&identity, &protection)
            .unwrap()
            .content_paths;
        for path in ["public/monitor.js", "public/style.css", "public/helper.mjs"] {
            assert!(
                paths.iter().any(|entry| entry == path),
                "missing authored source {path}"
            )
        }
        assert!(!paths.iter().any(|entry| entry == "public/pnds-preview.mjs"));
    }
}

#[test]
fn blank_creation_refuses_existing_targets_protected_roots_escape_and_permission_failure() {
    use std::os::unix::fs::PermissionsExt;
    let temp = tempfile::tempdir().unwrap();
    let mut access = CreationAccess::default();
    let protection = Protection::default();
    let old = project(temp.path(), "old");
    let identity = access.open(&old, &protection).unwrap().project.identity;
    let options = NewProjectOptions {
        parent: temp.path().to_string_lossy().into_owned(),
        folder_name: "existing".into(),
        name: "Score".into(),
        author: String::new(),
        description: String::new(),
        locale: "en".into(),
        audio_mode: None,
        git_name: None,
        git_email: None,
    };
    fs::create_dir(temp.path().join("existing")).unwrap();
    fs::write(
        temp.path().join("existing/author.txt"),
        "author-owned content",
    )
    .unwrap();
    assert_eq!(
        access
            .create_blank(&options, &super::tests::shared_libraries(), &protection)
            .unwrap_err()
            .code,
        CreationErrorCode::TargetExists
    );
    assert_eq!(
        fs::read_to_string(temp.path().join("existing/author.txt")).unwrap(),
        "author-owned content"
    );
    for name in ["../escape", "/absolute", "two/folders", "-invalid", ""] {
        let rejected = NewProjectOptions {
            folder_name: name.into(),
            ..options.clone()
        };
        assert_eq!(
            access
                .create_blank(&rejected, &super::tests::shared_libraries(), &protection)
                .unwrap_err()
                .code,
            CreationErrorCode::InvalidProject
        );
    }
    let managed = temp.path().join("bundles");
    fs::create_dir(&managed).unwrap();
    let locked = Protection {
        bundles: vec![managed.clone()],
        utilities: vec![],
    };
    let rejected = NewProjectOptions {
        parent: managed.to_string_lossy().into_owned(),
        folder_name: "forbidden".into(),
        ..options.clone()
    };
    assert_eq!(
        access
            .create_blank(&rejected, &super::tests::shared_libraries(), &locked)
            .unwrap_err()
            .code,
        CreationErrorCode::Permission
    );
    let denied = temp.path().join("denied");
    fs::create_dir(&denied).unwrap();
    fs::set_permissions(&denied, fs::Permissions::from_mode(0o555)).unwrap();
    let refused = access.create_blank(
        &NewProjectOptions {
            parent: denied.to_string_lossy().into_owned(),
            folder_name: "score".into(),
            ..options
        },
        &super::tests::shared_libraries(),
        &protection,
    );
    fs::set_permissions(&denied, fs::Permissions::from_mode(0o755)).unwrap();
    assert_eq!(refused.unwrap_err().code, CreationErrorCode::Permission);
    assert!(fs::read_dir(&denied).unwrap().next().is_none());
    assert!(access.read(&identity, "server.js", &protection).is_ok());
    assert!(!fs::read_dir(temp.path()).unwrap().any(|entry| entry
        .unwrap()
        .file_name()
        .to_string_lossy()
        .starts_with(".pnds-create-")));
}

#[test]
fn concurrent_blank_creations_publish_exactly_one_complete_project_without_replacing_it() {
    let temp = tempfile::tempdir().unwrap();
    let parent = temp.path().to_path_buf();
    let barrier = std::sync::Arc::new(std::sync::Barrier::new(2));
    let threads: Vec<_> = (0..2)
        .map(|_| {
            let barrier = barrier.clone();
            let parent = parent.clone();
            std::thread::spawn(move || {
                let options = NewProjectOptions {
                    parent: parent.to_string_lossy().into_owned(),
                    folder_name: "new-score".into(),
                    name: "Score".into(),
                    author: String::new(),
                    description: String::new(),
                    locale: "en".into(),
                    audio_mode: None,
                    git_name: None,
                    git_email: None,
                };
                barrier.wait();
                CreationAccess::default().create_blank(
                    &options,
                    &super::tests::shared_libraries(),
                    &Protection::default(),
                )
            })
        })
        .collect();
    let results: Vec<_> = threads
        .into_iter()
        .map(|thread| thread.join().unwrap())
        .collect();
    assert_eq!(results.iter().filter(|result| result.is_ok()).count(), 1);
    assert_eq!(
        results
            .iter()
            .find_map(|result| result.as_ref().err())
            .unwrap()
            .code,
        CreationErrorCode::TargetExists
    );
    crate::project::bundle::validate_packable(&parent.join("new-score")).unwrap();
    assert_eq!(fs::read_dir(&parent).unwrap().count(), 1);
}

#[test]
fn saved_cover_fixture_round_trips_through_the_intro_language_fallback() {
    let temp = tempfile::tempdir().unwrap();
    let root = project(temp.path(), "readme-fixture");
    let before = include_str!("../../../../src/test/fixtures/readme/cover.txt");
    let after = include_str!("../../../../src/test/fixtures/readme/cover-edited.txt");
    fs::write(root.join("README.md"), before).unwrap();
    let protection = Protection::default();
    let mut access = CreationAccess::default();
    let identity = access.open(&root, &protection).unwrap().project.identity;
    let version = text_version(&access, &identity, "README.md", &protection);
    access
        .save(&identity, "README.md", after, &version, &protection)
        .unwrap();
    for locale in ["en", "zh-CN"] {
        assert_eq!(
            crate::project::readme::read_project_readme(root.clone(), Some(locale))
                .unwrap()
                .as_deref(),
            Some(after)
        );
    }
    fs::write(root.join("README.zh-CN.md"), "# 中文\n\n已保存的简介\n").unwrap();
    assert_eq!(
        crate::project::readme::read_project_readme(root.clone(), Some("zh-CN"))
            .unwrap()
            .as_deref(),
        Some("# 中文\n\n已保存的简介\n")
    );
    assert_eq!(
        crate::project::readme::read_project_readme(root, Some("en"))
            .unwrap()
            .as_deref(),
        Some(after)
    );
}

#[test]
fn handoff_creation_respects_absence_scope_readonly_and_symlink_boundaries() {
    use crate::project::handoff::{HandoffTask, HANDOFF_PATH};
    let temp = tempfile::tempdir().unwrap();
    let root = project(temp.path(), "new-handoff");
    let task = HandoffTask {
        id: "701a5180-a2dd-47dc-9319-9312f3790f64".into(),
        intent: "Connect module".into(),
        files: vec!["public/score.js".into()],
        acceptance: "Creator verifies on a device".into(),
        status: "pending".into(),
    };
    let protection = Protection::default();
    let mut access = CreationAccess::default();
    let identity = access.open(&root, &protection).unwrap().project.identity;
    assert!(access
        .read_handoff(&identity, &protection)
        .unwrap()
        .version
        .is_none());
    assert_eq!(
        access
            .append_handoff("forged", &task, None, &protection)
            .unwrap_err()
            .code,
        CreationErrorCode::InvalidIdentity
    );
    let first = access
        .append_handoff(&identity, &task, None, &protection)
        .unwrap();
    assert!(first
        .text
        .contains("/Applications/PNDS.app/Contents/Resources/help/en/reference/README.md"));
    assert!(access
        .list(&identity, &protection)
        .unwrap()
        .iter()
        .any(|file| file.path == HANDOFF_PATH));
    let other = HandoffTask {
        id: "3927d683-4431-465b-aefc-3f51fe0fdb21".into(),
        ..task.clone()
    };
    assert_eq!(
        access
            .append_handoff(&identity, &other, None, &protection)
            .unwrap_err()
            .code,
        CreationErrorCode::VersionConflict
    );
    assert_eq!(
        access.read_handoff(&identity, &protection).unwrap().text,
        first.text
    );
    assert_eq!(
        fs::read_dir(root.join("docs")).unwrap().count(),
        1,
        "atomic save leaves no temporary files"
    );
    let locked = Protection {
        bundles: vec![root.clone()],
        utilities: vec![],
    };
    let readonly = access.open(&root, &locked).unwrap().project.identity;
    assert_eq!(
        access
            .append_handoff(&readonly, &other, first.version.as_deref(), &locked)
            .unwrap_err()
            .code,
        CreationErrorCode::Permission
    );
    let identity = access.open(&root, &protection).unwrap().project.identity;
    let outside = temp.path().join("outside");
    fs::write(&outside, "external file").unwrap();
    fs::remove_file(root.join(HANDOFF_PATH)).unwrap();
    std::os::unix::fs::symlink(&outside, root.join(HANDOFF_PATH)).unwrap();
    assert_eq!(
        access
            .append_handoff(&identity, &other, None, &protection)
            .unwrap_err()
            .code,
        CreationErrorCode::PathEscape
    );
    assert_eq!(fs::read_to_string(outside).unwrap(), "external file");
}

#[test]
fn handoff_append_preserves_external_agent_work_and_refuses_stale_versions() {
    use crate::project::handoff::{HandoffTask, HANDOFF_PATH};
    let temp = tempfile::tempdir().unwrap();
    let root = project(temp.path(), "handoff");
    fs::create_dir(root.join("docs")).unwrap();
    let original = "# Author notes\r\n\r\n## Existing task\r\nStatus: completed by external agent\r\nUnknown:  preserve\r\n";
    fs::write(root.join(HANDOFF_PATH), original).unwrap();
    let protection = Protection::default();
    let mut access = CreationAccess::default();
    let identity = access.open(&root, &protection).unwrap().project.identity;
    let read = access.read_handoff(&identity, &protection).unwrap();
    let task = HandoffTask {
        id: "8eb92a8a-c9eb-4a4b-84ca-5a64131e4612".into(),
        intent: "更新另一语言 README / Update the other README language".into(),
        files: vec!["README.md".into(), "README.zh-CN.md".into()],
        acceptance: "Preserve metadata and unknown text; author reviews the translation.".into(),
        status: "pending".into(),
    };
    let external = format!("{original}\r\nAgent evidence: native check complete.\r\n");
    fs::write(root.join(HANDOFF_PATH), &external).unwrap();
    assert_eq!(
        access
            .append_handoff(&identity, &task, read.version.as_deref(), &protection)
            .unwrap_err()
            .code,
        CreationErrorCode::VersionConflict
    );
    assert_eq!(
        access.read_handoff(&identity, &protection).unwrap().text,
        external
    );
    let latest = access.read_handoff(&identity, &protection).unwrap();
    let saved = access
        .append_handoff(&identity, &task, latest.version.as_deref(), &protection)
        .unwrap();
    let expected = format!("{external}\n<!-- pnds-task:8eb92a8a-c9eb-4a4b-84ca-5a64131e4612 -->\n## 更新另一语言 README / Update the other README language\n\nStatus: pending\n\n### Intent\n\n更新另一语言 README / Update the other README language\n\n### Files\n\n- README.md\n- README.zh-CN.md\n\n### Acceptance\n\nPreserve metadata and unknown text; author reviews the translation.\n");
    assert_eq!(saved.text, expected);
    assert_eq!(
        access.read_handoff(&identity, &protection).unwrap().text,
        expected
    );
    // A lost response/retry must preserve externally updated task states too.
    assert_eq!(
        access
            .append_handoff(&identity, &task, latest.version.as_deref(), &protection)
            .unwrap()
            .text,
        expected
    );
}

#[test]
fn saved_test_manifest_is_scoped_and_does_not_require_compiled_artifacts() {
    let temp = tempfile::tempdir().unwrap();
    let root = project(temp.path(), "test-modes");
    let protection = Protection::default();
    let mut access = CreationAccess::default();
    let opened = access.open(&root, &protection).unwrap();
    let manifest = access
        .manifest(&opened.project.identity, &protection)
        .unwrap();
    assert_eq!(
        manifest.audio.supported_modes,
        [crate::types::AudioMode::Internal]
    );
    assert_eq!(
        manifest.audio.default_mode,
        crate::types::AudioMode::Internal
    );
    assert!(crate::project::manifest::load_manifest(&root).is_err());
    assert_eq!(
        access.manifest("expired", &protection).unwrap_err().code,
        CreationErrorCode::InvalidIdentity
    );
}

#[test]
fn rename_cannot_replace_a_recoverable_draft_through_a_destination_alias() {
    let temp = tempfile::tempdir().unwrap();
    let root = project(temp.path(), "rename-alias");
    fs::create_dir(root.join("real")).unwrap();
    fs::write(root.join("real/target.js"), "recoverable base").unwrap();
    std::os::unix::fs::symlink(root.join("real"), root.join("alias")).unwrap();
    let protection = Protection::default();
    let mut access = CreationAccess::default();
    let identity = access.open(&root, &protection).unwrap().project.identity;
    access
        .read(&identity, "real/target.js", &protection)
        .unwrap();
    fs::remove_file(root.join("real/target.js")).unwrap();
    let error = access
        .rename(
            &identity,
            "server.js",
            "alias/target.js",
            &["real/target.js".into()],
            &protection,
        )
        .unwrap_err();
    assert_eq!(error.code, CreationErrorCode::TargetExists);
    assert!(access.read(&identity, "server.js", &protection).is_ok());
    assert_eq!(
        access
            .read(&identity, "real/target.js", &protection)
            .unwrap_err()
            .code,
        CreationErrorCode::Missing
    );
}

#[test]
fn watch_reports_add_remove_and_same_size_edits_without_losing_unacknowledged_changes() {
    let temp = tempfile::tempdir().unwrap();
    let root = project(temp.path(), "watched");
    fs::write(root.join("page.html"), "old").unwrap();
    let protection = Protection::default();
    let mut access = CreationAccess::default();
    let opened = access.open(&root, &protection).unwrap();
    let identity = &opened.project.identity;
    assert!(access
        .poll(identity, 0, &protection)
        .unwrap()
        .changed
        .is_empty());
    fs::write(root.join("page.html"), "new").unwrap();
    fs::write(root.join("added.js"), "added").unwrap();
    fs::remove_file(root.join("server.js")).unwrap();
    let change = access.poll(identity, 0, &protection).unwrap();
    assert_eq!(change.changed, ["added.js", "page.html", "server.js"]);
    assert!(change.files.iter().any(|file| file.path == "added.js"));
    assert!(!change.files.iter().any(|file| file.path == "server.js"));
    assert_eq!(
        access.poll(identity, 0, &protection).unwrap().changed,
        change.changed
    );
    assert!(access
        .poll(identity, change.revision, &protection)
        .unwrap()
        .changed
        .is_empty());
    let next = project(temp.path(), "next");
    access.open(&next, &protection).unwrap();
    assert_eq!(
        access.poll(identity, 0, &protection).unwrap_err().code,
        CreationErrorCode::InvalidIdentity
    );
}

#[test]
fn watch_keeps_each_pending_path_revision_until_that_path_changes_again() {
    let temp = tempfile::tempdir().unwrap();
    let root = project(temp.path(), "watched-paths");
    let protection = Protection::default();
    let mut access = CreationAccess::default();
    let opened = access.open(&root, &protection).unwrap();
    let identity = &opened.project.identity;
    fs::write(root.join("first.js"), "first").unwrap();
    let first = access.poll(identity, 0, &protection).unwrap();
    let first_revision = first.change_revisions.as_ref().unwrap()["first.js"];
    let replay = access.poll(identity, 0, &protection).unwrap();
    assert_eq!(first.change_revisions, replay.change_revisions);
    fs::write(root.join("second.js"), "second").unwrap();
    let second = access.poll(identity, 0, &protection).unwrap();
    let revisions = second.change_revisions.as_ref().unwrap();
    assert_eq!(revisions["first.js"], first_revision);
    assert!(revisions["second.js"] > first_revision);
    fs::write(root.join("first.js"), "changed first").unwrap();
    let third = access.poll(identity, 0, &protection).unwrap();
    assert!(third.change_revisions.as_ref().unwrap()["first.js"] > first_revision);
    let acknowledged = access.poll(identity, third.revision, &protection).unwrap();
    assert!(acknowledged.changed.is_empty());
    assert!(acknowledged.change_revisions.unwrap().is_empty());
}

#[test]
fn watch_omits_dependencies_and_rejects_external_symlinks_and_replaced_roots() {
    let temp = tempfile::tempdir().unwrap();
    let root = project(temp.path(), "bounded");
    let protection = Protection::default();
    let mut access = CreationAccess::default();
    let opened = access.open(&root, &protection).unwrap();
    for name in ["node_modules", ".git"] {
        fs::create_dir(root.join(name)).unwrap();
        fs::write(root.join(name).join("ignored.js"), "ignored").unwrap();
    }
    assert!(access
        .poll(&opened.project.identity, 0, &protection)
        .unwrap()
        .changed
        .is_empty());
    let outside = temp.path().join("secret.txt");
    fs::write(&outside, "not project content").unwrap();
    std::os::unix::fs::symlink(&outside, root.join("escape.txt")).unwrap();
    assert_eq!(
        access
            .poll(&opened.project.identity, 0, &protection)
            .unwrap_err()
            .code,
        CreationErrorCode::PathEscape
    );
    fs::remove_file(root.join("escape.txt")).unwrap();
    fs::rename(&root, temp.path().join("old-root")).unwrap();
    project(temp.path(), "bounded");
    assert_eq!(
        access
            .poll(&opened.project.identity, 0, &protection)
            .unwrap_err()
            .code,
        CreationErrorCode::InvalidIdentity
    );
}

#[test]
fn runtime_generation_change_rejects_a_prepared_mode_commit() {
    let manager = crate::project::session::SessionManager::default();
    let initial = manager.creation_runtime();
    let app = tauri::test::mock_app();
    crate::events::events_builder::<tauri::test::MockRuntime>().mount_events(app.handle());
    manager.stop(app.handle()).unwrap();
    assert!(manager
        .with_creation_generation(&initial.generation, |_| Ok(()))
        .is_err());
    let current = manager.creation_runtime();
    assert_ne!(initial.generation, current.generation);
    manager
        .with_creation_generation(&current.generation, |_| Ok(()))
        .unwrap();
}

#[test]
fn preparing_then_cancelling_keeps_the_active_project_readable() {
    let temp = tempfile::tempdir().unwrap();
    let first = project(temp.path(), "first");
    let second = project(temp.path(), "second");
    let protection = Protection::default();
    let mut access = CreationAccess::default();
    let original = access.open(&first, &protection).unwrap().project;
    let pending = access.prepare(&second, &protection).unwrap().project;
    access
        .read(&original.identity, "server.js", &protection)
        .unwrap();
    access.close(&pending.identity);
    access
        .read(&original.identity, "server.js", &protection)
        .unwrap();
    assert!(access.commit(&pending.identity, &protection).is_err());
    let pending = access.prepare(&second, &protection).unwrap().project;
    access.commit(&pending.identity, &protection).unwrap();
    access
        .read(&pending.identity, "server.js", &protection)
        .unwrap();
    assert_eq!(
        access
            .read(&original.identity, "server.js", &protection)
            .unwrap_err()
            .code,
        CreationErrorCode::InvalidIdentity
    );
}

pub(super) fn project(parent: &std::path::Path, name: &str) -> std::path::PathBuf {
    let root = parent.join(name);
    fs::create_dir_all(&root).unwrap();
    fs::write(root.join("server.js"), "// unfinished score server").unwrap();
    fs::write(root.join("manifest.json"), r#"{
        "schemaVersion": 1, "id": "draft", "name": "Draft", "version": "0.1.0",
        "scoreServer": { "entry": "server.js", "workingDirectory": ".", "performerPort": 6868, "monitorPort": 6869 },
        "audio": { "defaultMode": "internal", "supportedModes": ["internal"], "synthdefs": ["not-compiled.scsyndef"], "scsynth": { "blockSize": 64, "audioBusChannels": 128 } }
    }"#).unwrap();
    root
}

#[test]
fn opens_an_agent_draft_without_runtime_or_compile_acceptance() {
    let temp = tempfile::tempdir().unwrap();
    let root = project(temp.path(), "draft");
    fs::write(
        root.join("package.json"),
        r#"{"dependencies":{"socket.io":"4"}}"#,
    )
    .unwrap();
    let mut workspace = CreationAccess::default();
    let opened = workspace
        .open(&root, &Protection::default())
        .unwrap()
        .project;
    assert_eq!(opened.source, CreationSource::Folder);
    assert_eq!(opened.name, "Draft");
    assert_eq!(
        workspace
            .read(&opened.identity, "server.js", &Protection::default())
            .unwrap(),
        CreationContent::Text {
            text: "// unfinished score server".into(),
            version: file_version(b"// unfinished score server"),
        }
    );
}

#[test]
fn reopening_installs_and_registered_tools_through_symlinks_keeps_their_source() {
    let temp = tempfile::tempdir().unwrap();
    let installed = project(temp.path(), "bundles/draft");
    let tool = project(temp.path(), "utilities/tool");
    let protection = Protection {
        bundles: vec![temp.path().join("bundles")],
        utilities: vec![tool.clone()],
    };
    std::os::unix::fs::symlink(&installed, temp.path().join("alias")).unwrap();
    let mut workspace = CreationAccess::default();
    for path in [&installed, &temp.path().join("alias")] {
        assert_eq!(
            workspace.open(path, &protection).unwrap().project.source,
            CreationSource::Bundle
        );
    }
    assert_eq!(
        workspace.open(&tool, &protection).unwrap().project.source,
        CreationSource::Utility
    );
    let enclosing = project(temp.path(), "enclosing");
    let contained = project(&enclosing, "bundles/installed");
    assert_eq!(
        workspace
            .open(
                &enclosing,
                &Protection {
                    bundles: vec![contained],
                    utilities: vec![]
                }
            )
            .unwrap()
            .project
            .source,
        CreationSource::Bundle
    );
}

#[test]
fn an_unwritable_folder_explains_its_read_only_identity() {
    use std::os::unix::fs::PermissionsExt;
    let temp = tempfile::tempdir().unwrap();
    let root = project(temp.path(), "readonly");
    fs::set_permissions(&root, fs::Permissions::from_mode(0o555)).unwrap();
    let mut workspace = CreationAccess::default();
    assert_eq!(
        workspace
            .open(&root, &Protection::default())
            .unwrap()
            .project
            .source,
        CreationSource::ReadOnlyFolder
    );
}

#[test]
fn excessive_file_count_or_depth_cannot_replace_the_current_project() {
    let temp = tempfile::tempdir().unwrap();
    let first = project(temp.path(), "first");
    let many = project(temp.path(), "many");
    let deep = project(temp.path(), "deep");
    for index in 0..4096 {
        fs::write(many.join(format!("file-{index}.txt")), "").unwrap();
    }
    let mut nested = deep.clone();
    for _ in 0..33 {
        nested = nested.join("child");
        fs::create_dir(&nested).unwrap();
    }
    let protection = Protection::default();
    let mut workspace = CreationAccess::default();
    let identity = workspace
        .open(&first, &protection)
        .unwrap()
        .project
        .identity;
    for rejected in [many, deep] {
        assert_eq!(
            workspace.open(&rejected, &protection).unwrap_err().code,
            CreationErrorCode::TooLarge
        );
        workspace.read(&identity, "server.js", &protection).unwrap();
    }
}

#[test]
fn all_file_operations_reject_escape_and_unknown_or_replaced_identities() {
    let temp = tempfile::tempdir().unwrap();
    let root = project(temp.path(), "draft");
    fs::write(temp.path().join("secret.txt"), "outside").unwrap();
    let mut workspace = CreationAccess::default();
    let protection = Protection::default();
    let opened = workspace.open(&root, &protection).unwrap().project;
    std::os::unix::fs::symlink(temp.path().join("secret.txt"), root.join("escape.txt")).unwrap();
    for path in ["../secret.txt", "/etc/passwd", "escape.txt"] {
        assert_eq!(
            workspace
                .read(&opened.identity, path, &protection)
                .unwrap_err()
                .code,
            CreationErrorCode::PathEscape
        );
        assert_eq!(
            workspace
                .finder_target(&opened.identity, Some(path), &protection)
                .unwrap_err()
                .code,
            CreationErrorCode::PathEscape
        );
    }
    assert_eq!(
        workspace
            .list(&opened.identity, &protection)
            .unwrap_err()
            .code,
        CreationErrorCode::PathEscape
    );
    assert_eq!(
        workspace.list("forged", &protection).unwrap_err().code,
        CreationErrorCode::InvalidIdentity
    );
    assert_eq!(
        workspace
            .read("forged", "server.js", &protection)
            .unwrap_err()
            .code,
        CreationErrorCode::InvalidIdentity
    );
    assert_eq!(
        workspace
            .finder_target("forged", None, &protection)
            .unwrap_err()
            .code,
        CreationErrorCode::InvalidIdentity
    );
    fs::rename(&root, temp.path().join("old")).unwrap();
    project(temp.path(), "draft");
    assert_eq!(
        workspace
            .list(&opened.identity, &protection)
            .unwrap_err()
            .code,
        CreationErrorCode::InvalidIdentity
    );
}

#[test]
fn failed_switch_preserves_identity_and_successful_switch_revokes_it() {
    let temp = tempfile::tempdir().unwrap();
    let root = project(temp.path(), "first");
    let second = project(temp.path(), "second");
    let mut workspace = CreationAccess::default();
    let protection = Protection::default();
    let first = workspace.open(&root, &protection).unwrap().project;
    assert!(workspace.open(temp.path(), &protection).is_err());
    workspace
        .read(&first.identity, "server.js", &protection)
        .unwrap();
    let next = workspace.open(&second, &protection).unwrap().project;
    workspace.close(&first.identity);
    workspace
        .read(&next.identity, "server.js", &protection)
        .unwrap();
    assert_eq!(
        workspace
            .read(&first.identity, "server.js", &protection)
            .unwrap_err()
            .code,
        CreationErrorCode::InvalidIdentity
    );
    workspace.close(&next.identity);
    assert_eq!(
        workspace
            .list(&next.identity, &protection)
            .unwrap_err()
            .code,
        CreationErrorCode::InvalidIdentity
    );
}

#[test]
fn bounded_reads_distinguish_missing_permission_utf8_and_size() {
    use std::os::unix::fs::PermissionsExt;
    let temp = tempfile::tempdir().unwrap();
    let root = project(temp.path(), "draft");
    let protection = Protection::default();
    let mut workspace = CreationAccess::default();
    let identity = workspace.open(&root, &protection).unwrap().project.identity;
    fs::write(root.join("invalid.txt"), [0xff]).unwrap();
    fs::write(
        root.join("large.txt"),
        vec![b'a'; TEXT_MAX_BYTES as usize + 1],
    )
    .unwrap();
    fs::write(root.join("denied.txt"), "private").unwrap();
    fs::set_permissions(root.join("denied.txt"), fs::Permissions::from_mode(0o0)).unwrap();
    for (path, code) in [
        ("gone.txt", CreationErrorCode::Missing),
        ("invalid.txt", CreationErrorCode::InvalidUtf8),
        ("large.txt", CreationErrorCode::TooLarge),
        ("denied.txt", CreationErrorCode::Permission),
    ] {
        assert_eq!(
            workspace
                .read(&identity, path, &protection)
                .unwrap_err()
                .code,
            code
        );
    }
}

#[test]
fn listing_preserves_paths_internal_links_and_asset_types_with_bounded_previews() {
    let temp = tempfile::tempdir().unwrap();
    let root = project(temp.path(), "draft");
    fs::create_dir_all(root.join("public/images")).unwrap();
    fs::create_dir_all(root.join("audio")).unwrap();
    fs::create_dir_all(root.join("node_modules/hidden")).unwrap();
    fs::write(root.join("public/images/score.PNG"), b"image").unwrap();
    fs::write(root.join("audio/track.wav"), b"audio").unwrap();
    std::os::unix::fs::symlink(root.join("server.js"), root.join("linked.js")).unwrap();
    let mut workspace = CreationAccess::default();
    let protection = Protection::default();
    let opened = workspace.open(&root, &protection).unwrap();
    let identity = opened.project.identity;
    assert_eq!(
        workspace.list(&identity, &protection).unwrap().len(),
        opened.files.len()
    );
    let image = opened
        .files
        .iter()
        .find(|f| f.path == "public/images/score.PNG")
        .unwrap();
    assert_eq!(image.category, CreationCategory::Assets);
    assert_eq!(image.kind, CreationFileKind::Image);
    assert_eq!(image.size, 5.0);
    assert_eq!(
        workspace
            .read(&identity, "audio/track.wav", &protection)
            .unwrap(),
        CreationContent::Binary
    );
    assert_eq!(
        workspace
            .read(&identity, "public/images/score.PNG", &protection)
            .unwrap(),
        CreationContent::Image {
            url: "data:image/png;base64,aW1hZ2U=".into()
        }
    );
    assert!(workspace.read(&identity, "linked.js", &protection).is_ok());
    assert_eq!(
        workspace
            .finder_target(&identity, Some("linked.js"), &protection)
            .unwrap(),
        fs::canonicalize(root.join("server.js")).unwrap()
    );
    fs::write(
        root.join("public/images/score.PNG"),
        vec![0; IMAGE_MAX_BYTES as usize + 1],
    )
    .unwrap();
    assert_eq!(
        workspace
            .read(&identity, "public/images/score.PNG", &protection)
            .unwrap_err()
            .code,
        CreationErrorCode::TooLarge
    );
}

#[test]
fn saves_atomically_with_version_checking_and_reports_new_versions() {
    let temp = tempfile::tempdir().unwrap();
    let root = project(temp.path(), "draft");
    let protection = Protection::default();
    let mut workspace = CreationAccess::default();
    let identity = workspace.open(&root, &protection).unwrap().project.identity;
    let read = match workspace.read(&identity, "server.js", &protection).unwrap() {
        CreationContent::Text { text, version } => (text, version),
        other => panic!("unexpected content: {other:?}"),
    };
    let saved = workspace
        .save(&identity, "server.js", "// edited", &read.1, &protection)
        .unwrap();
    assert_eq!(saved, file_version(b"// edited"));
    assert_eq!(
        fs::read_to_string(root.join("server.js")).unwrap(),
        "// edited"
    );
    assert_eq!(
        workspace.read(&identity, "server.js", &protection).unwrap(),
        CreationContent::Text {
            text: "// edited".into(),
            version: saved,
        }
    );
    // No atomic-save temp litter survives a successful write.
    assert!(!fs::read_dir(&root).unwrap().any(|entry| entry
        .unwrap()
        .file_name()
        .to_string_lossy()
        .starts_with(".pnds-")));
}

#[test]
fn manifest_saves_validate_schema_without_requiring_compiled_artifacts() {
    let temp = tempfile::tempdir().unwrap();
    let root = project(temp.path(), "form-save");
    let protection = Protection::default();
    let mut workspace = CreationAccess::default();
    let identity = workspace.open(&root, &protection).unwrap().project.identity;
    let version = text_version(&workspace, &identity, "manifest.json", &protection);
    // A legal declaration edit saves even though the referenced artifact
    // has never been compiled (#158): saving is its own gate. The saved
    // text carries unrecognized fields the way the form produces them.
    let edited = r#"{
  "schemaVersion": 1,
  "id": "form-save",
  "name": "Form Save",
  "version": "0.2.0",
  "roles": ["alpha"],
  "scoreServer": {
    "entry": "server.js",
    "workingDirectory": ".",
    "performerPort": 6870,
    "monitorPort": 6869,
    "routes": { "/health": "stub" }
  },
  "audio": {
    "defaultMode": "internal",
    "supportedModes": ["internal"],
    "synthdefs": ["not-compiled.scsyndef"],
    "scsynth": { "sampleRate": 96000, "blockSize": 64, "audioBusChannels": 128 }
  }
}
"#;
    let saved = workspace
        .save(&identity, "manifest.json", edited, &version, &protection)
        .unwrap();
    assert_eq!(saved, file_version(edited.as_bytes()));
    // Disk output keeps the unknown fields and the legacy sampleRate.
    let on_disk = fs::read_to_string(root.join("manifest.json")).unwrap();
    assert_eq!(on_disk, edited);
    assert!(on_disk.contains("\"roles\""));
    assert!(on_disk.contains("\"routes\""));
    assert!(on_disk.contains("\"sampleRate\": 96000"));
    // Save success is not runnability or packability: the launch and bundle
    // gates still refuse the missing artifact.
    assert!(crate::project::manifest::load_manifest(&root)
        .unwrap_err()
        .contains("not-compiled.scsyndef"));
    assert!(crate::project::bundle::validate_packable(&root).is_err());
    // Once the artifact exists the same saved declaration passes both
    // gates — the form never blocked it, the compiler caught it up.
    fs::write(root.join("not-compiled.scsyndef"), b"compiled").unwrap();
    crate::project::manifest::load_manifest(&root).unwrap();
    crate::project::bundle::validate_packable(&root).unwrap();
    // Schema violations are refused with the field-specific reason and
    // never touch disk.
    let invalid = edited.replace("6870", "6869");
    let error = workspace
        .save(&identity, "manifest.json", &invalid, &saved, &protection)
        .unwrap_err();
    assert_eq!(error.code, CreationErrorCode::ManifestInvalid);
    assert!(error.detail.contains("must differ"));
    assert_eq!(
        fs::read_to_string(root.join("manifest.json")).unwrap(),
        edited
    );
}

#[test]
fn manifest_save_validation_scopes_to_the_root_manifest_only() {
    let temp = tempfile::tempdir().unwrap();
    let root = project(temp.path(), "scoped");
    fs::create_dir(root.join("notes")).unwrap();
    fs::write(root.join("notes/manifest.json"), "draft notes").unwrap();
    let protection = Protection::default();
    let mut workspace = CreationAccess::default();
    let identity = workspace.open(&root, &protection).unwrap().project.identity;
    let version = text_version(&workspace, &identity, "notes/manifest.json", &protection);
    // A manifest.json in a subdirectory is an ordinary text file: schema
    // validation must not reach it.
    workspace
        .save(
            &identity,
            "notes/manifest.json",
            "not json at all",
            &version,
            &protection,
        )
        .unwrap();
    assert_eq!(
        fs::read_to_string(root.join("notes/manifest.json")).unwrap(),
        "not json at all"
    );
}

#[test]
fn manifest_save_reports_schema_problems_before_version_conflicts() {
    let temp = tempfile::tempdir().unwrap();
    let root = project(temp.path(), "precedence");
    let protection = Protection::default();
    let mut workspace = CreationAccess::default();
    let identity = workspace.open(&root, &protection).unwrap().project.identity;
    let version = text_version(&workspace, &identity, "manifest.json", &protection);
    // The disk changes externally while the draft holds a schema violation:
    // the fixable content error comes first — a confirm-and-overwrite must
    // never be able to land an invalid manifest.
    fs::write(
        root.join("manifest.json"),
        fs::read_to_string(root.join("manifest.json"))
            .unwrap()
            .replace("6868", "6870"),
    )
    .unwrap();
    let error = workspace
        .save(
            &identity,
            "manifest.json",
            "{\"schemaVersion\": 1}",
            &version,
            &protection,
        )
        .unwrap_err();
    assert_eq!(error.code, CreationErrorCode::ManifestInvalid);
}

#[test]
fn external_disk_changes_conflict_and_repeated_changes_rerequire_confirmation() {
    let temp = tempfile::tempdir().unwrap();
    let root = project(temp.path(), "draft");
    let protection = Protection::default();
    let mut workspace = CreationAccess::default();
    let identity = workspace.open(&root, &protection).unwrap().project.identity;
    let first = text_version(&workspace, &identity, "server.js", &protection);
    // First external change: the version read at open time no longer matches.
    fs::write(root.join("server.js"), "// external one").unwrap();
    assert_eq!(
        workspace
            .save(&identity, "server.js", "// mine", &first, &protection)
            .unwrap_err()
            .code,
        CreationErrorCode::VersionConflict
    );
    assert_eq!(
        fs::read_to_string(root.join("server.js")).unwrap(),
        "// external one"
    );
    assert!(!fs::read_dir(&root).unwrap().any(|entry| entry
        .unwrap()
        .file_name()
        .to_string_lossy()
        .starts_with(".pnds-")));
    // The user re-reads and confirms overwriting the displayed version…
    let second = text_version(&workspace, &identity, "server.js", &protection);
    // …but the disk changes again before the write: a new confirmation is
    // required, the overwrite is refused.
    fs::write(root.join("server.js"), "// external two").unwrap();
    assert_eq!(
        workspace
            .save(&identity, "server.js", "// mine", &second, &protection)
            .unwrap_err()
            .code,
        CreationErrorCode::VersionConflict
    );
    // Re-reading the newest version finally lets the explicit overwrite land.
    let third = text_version(&workspace, &identity, "server.js", &protection);
    workspace
        .save(&identity, "server.js", "// mine", &third, &protection)
        .unwrap();
    assert_eq!(
        fs::read_to_string(root.join("server.js")).unwrap(),
        "// mine"
    );
    // Idempotent external writes keep the version stable — no false conflict.
    let stable = text_version(&workspace, &identity, "server.js", &protection);
    fs::write(root.join("server.js"), "// mine").unwrap();
    workspace
        .save(
            &identity,
            "server.js",
            "// mine again",
            &stable,
            &protection,
        )
        .unwrap();
}

fn text_version(
    workspace: &CreationAccess,
    identity: &str,
    path: &str,
    protection: &Protection,
) -> String {
    match workspace.read(identity, path, protection).unwrap() {
        CreationContent::Text { version, .. } => version,
        other => panic!("unexpected content: {other:?}"),
    }
}

#[test]
fn saves_reject_escape_symlinks_read_only_sources_and_bad_targets() {
    use std::os::unix::fs::PermissionsExt;
    let temp = tempfile::tempdir().unwrap();
    let root = project(temp.path(), "draft");
    fs::write(temp.path().join("secret.txt"), "outside").unwrap();
    fs::write(root.join("track.wav"), b"audio").unwrap();
    fs::write(root.join("gone.js"), "bye").unwrap();
    let protection = Protection::default();
    let mut workspace = CreationAccess::default();
    let identity = workspace.open(&root, &protection).unwrap().project.identity;
    // Symlinks out of the project join after opening: the tree walk that
    // gates opening refuses them up front.
    std::os::unix::fs::symlink(temp.path().join("secret.txt"), root.join("escape.txt")).unwrap();
    let version = file_version(b"bye");
    for (path, code) in [
        ("../server.js", CreationErrorCode::PathEscape),
        ("/etc/passwd", CreationErrorCode::PathEscape),
        ("escape.txt", CreationErrorCode::PathEscape),
        ("missing.js", CreationErrorCode::Missing),
        ("track.wav", CreationErrorCode::InvalidProject),
    ] {
        assert_eq!(
            workspace
                .save(&identity, path, "// x", &version, &protection)
                .unwrap_err()
                .code,
            code,
            "case {path}"
        );
    }
    assert_eq!(
        workspace
            .save("forged", "server.js", "// x", &version, &protection)
            .unwrap_err()
            .code,
        CreationErrorCode::InvalidIdentity
    );
    fs::remove_file(root.join("gone.js")).unwrap();
    assert_eq!(
        workspace
            .save(&identity, "gone.js", "// x", &version, &protection)
            .unwrap_err()
            .code,
        CreationErrorCode::Missing
    );
    // A read-only folder opens as a read-only source: writing is refused
    // with readable feedback, not a silent pass-through.
    let readonly = project(temp.path(), "readonly");
    fs::set_permissions(&readonly, fs::Permissions::from_mode(0o555)).unwrap();
    let read_only_identity = workspace
        .open(&readonly, &protection)
        .unwrap()
        .project
        .identity;
    let version = text_version(&workspace, &read_only_identity, "server.js", &protection);
    assert_eq!(
        workspace
            .save(
                &read_only_identity,
                "server.js",
                "// x",
                &version,
                &protection
            )
            .unwrap_err()
            .code,
        CreationErrorCode::Permission
    );
    assert_eq!(
        workspace
            .rename(
                &read_only_identity,
                "server.js",
                "next.js",
                &[],
                &protection
            )
            .unwrap_err()
            .code,
        CreationErrorCode::Permission
    );
    fs::set_permissions(&readonly, fs::Permissions::from_mode(0o755)).unwrap();
}

#[test]
fn saves_over_the_text_limit_are_refused_before_touching_disk() {
    let temp = tempfile::tempdir().unwrap();
    let root = project(temp.path(), "draft");
    let protection = Protection::default();
    let mut workspace = CreationAccess::default();
    let identity = workspace.open(&root, &protection).unwrap().project.identity;
    let version = text_version(&workspace, &identity, "server.js", &protection);
    let huge = "a".repeat(TEXT_MAX_BYTES as usize + 1);
    assert_eq!(
        workspace
            .save(&identity, "server.js", &huge, &version, &protection)
            .unwrap_err()
            .code,
        CreationErrorCode::TooLarge
    );
    assert_eq!(
        fs::read_to_string(root.join("server.js")).unwrap(),
        "// unfinished score server"
    );
}

#[test]
fn saves_into_an_unwritable_directory_report_permission_and_change_nothing() {
    use std::os::unix::fs::PermissionsExt;
    let temp = tempfile::tempdir().unwrap();
    let root = project(temp.path(), "draft");
    fs::create_dir_all(root.join("locked")).unwrap();
    fs::write(root.join("locked/page.js"), "// page").unwrap();
    // The project root stays writable (still an editable Folder source);
    // only the target directory refuses the atomic-save temp file.
    fs::set_permissions(root.join("locked"), fs::Permissions::from_mode(0o555)).unwrap();
    let protection = Protection::default();
    let mut workspace = CreationAccess::default();
    let identity = workspace.open(&root, &protection).unwrap().project.identity;
    let version = text_version(&workspace, &identity, "locked/page.js", &protection);
    assert_eq!(
        workspace
            .save(
                &identity,
                "locked/page.js",
                "// edited",
                &version,
                &protection
            )
            .unwrap_err()
            .code,
        CreationErrorCode::Permission
    );
    assert_eq!(
        fs::read_to_string(root.join("locked/page.js")).unwrap(),
        "// page"
    );
    fs::set_permissions(root.join("locked"), fs::Permissions::from_mode(0o755)).unwrap();
    workspace
        .save(
            &identity,
            "locked/page.js",
            "// edited",
            &version,
            &protection,
        )
        .unwrap();
}

#[test]
fn renames_move_files_without_overwriting_targets_or_fixing_references() {
    let temp = tempfile::tempdir().unwrap();
    let root = project(temp.path(), "draft");
    fs::create_dir_all(root.join("public")).unwrap();
    fs::create_dir_all(root.join("pages")).unwrap();
    fs::write(root.join("public/page.js"), "// page").unwrap();
    let protection = Protection::default();
    let mut workspace = CreationAccess::default();
    let identity = workspace.open(&root, &protection).unwrap().project.identity;
    let moved = workspace
        .rename(
            &identity,
            "public/page.js",
            "pages/page.js",
            &[],
            &protection,
        )
        .unwrap();
    assert_eq!(moved, "pages/page.js");
    assert_eq!(
        fs::read_to_string(root.join("pages/page.js")).unwrap(),
        "// page"
    );
    assert!(!root.join("public/page.js").exists());
    // Existing targets are never replaced — the original stays intact.
    fs::write(root.join("target.js"), "// existing").unwrap();
    assert_eq!(
        workspace
            .rename(&identity, "pages/page.js", "target.js", &[], &protection)
            .unwrap_err()
            .code,
        CreationErrorCode::TargetExists
    );
    assert_eq!(
        fs::read_to_string(root.join("target.js")).unwrap(),
        "// existing"
    );
    assert_eq!(
        fs::read_to_string(root.join("pages/page.js")).unwrap(),
        "// page"
    );
    // The manifest keeps pointing at the old name — references are the
    // external agent's job, never rewritten by the rename itself.
    workspace
        .rename(
            &identity,
            "server.js",
            "renamed-server.js",
            &[],
            &protection,
        )
        .unwrap();
    assert!(fs::read_to_string(root.join("manifest.json"))
        .unwrap()
        .contains("\"entry\": \"server.js\""));
    for (path, code) in [
        ("../page.js", CreationErrorCode::PathEscape),
        ("/tmp/page.js", CreationErrorCode::PathEscape),
        ("", CreationErrorCode::InvalidProject),
        (".", CreationErrorCode::PathEscape),
        ("..", CreationErrorCode::PathEscape),
        ("no-such-dir/page.js", CreationErrorCode::Missing),
        ("manifest.json/../new.js", CreationErrorCode::PathEscape),
    ] {
        assert_eq!(
            workspace
                .rename(&identity, "pages/page.js", path, &[], &protection)
                .unwrap_err()
                .code,
            code,
            "case {path}"
        );
    }
    // A missing source and an escaping source symlink read clearly.
    assert_eq!(
        workspace
            .rename(&identity, "gone.js", "next.js", &[], &protection)
            .unwrap_err()
            .code,
        CreationErrorCode::Missing
    );
    fs::write(temp.path().join("secret.txt"), "outside").unwrap();
    std::os::unix::fs::symlink(temp.path().join("secret.txt"), root.join("out.js")).unwrap();
    assert_eq!(
        workspace
            .rename(&identity, "out.js", "in.js", &[], &protection)
            .unwrap_err()
            .code,
        CreationErrorCode::PathEscape
    );
    // Directories are not rename targets through the file workspace.
    assert_eq!(
        workspace
            .rename(&identity, "public", "renamed", &[], &protection)
            .unwrap_err()
            .code,
        CreationErrorCode::InvalidProject
    );
    assert_eq!(
        workspace
            .rename("forged", "pages/page.js", "next.js", &[], &protection)
            .unwrap_err()
            .code,
        CreationErrorCode::InvalidIdentity
    );
}

#[test]
fn native_drag_exports_only_current_saved_contained_files() {
    let temp = tempfile::tempdir().unwrap();
    let root = project(temp.path(), "drag-source");
    let mut access = CreationAccess::default();
    let protection = Protection::default();
    let id = access.open(&root, &protection).unwrap().project.identity;
    assert_eq!(
        access.drag_target(&id, "server.js", &protection).unwrap(),
        fs::canonicalize(root.join("server.js")).unwrap()
    );
    assert!(access.drag_target(&id, ".", &protection).is_err());
    assert!(access
        .drag_target(&id, "../outside.txt", &protection)
        .is_err());
    assert!(access.drag_target(&id, "missing.js", &protection).is_err());
    std::os::unix::fs::symlink(temp.path(), root.join("escape")).unwrap();
    assert!(access
        .drag_target(&id, "escape/outside.txt", &protection)
        .is_err());
    access
        .open(&project(temp.path(), "another"), &protection)
        .unwrap();
    assert!(access.drag_target(&id, "server.js", &protection).is_err());
}

#[test]
fn unicode_work_folders_keep_independent_ascii_manifest_and_package_ids() {
    let temp = tempfile::tempdir().unwrap();
    let mut access = CreationAccess::default();
    let options = NewProjectOptions {
        parent: temp.path().to_string_lossy().into_owned(),
        folder_name: "我的作品-pnds".into(),
        name: "我的作品".into(),
        author: "Composer".into(),
        description: "".into(),
        locale: "zh-CN".into(),
        audio_mode: None,
        git_name: Some("Git Composer".into()),
        git_email: Some("composer@example.com".into()),
    };
    let project = access
        .create_blank(
            &options,
            &super::tests::shared_libraries(),
            &Protection::default(),
        )
        .unwrap();
    assert_eq!(project.project.name, "我的作品");
    let manifest: serde_json::Value =
        serde_json::from_slice(&fs::read(temp.path().join("我的作品-pnds/manifest.json")).unwrap())
            .unwrap();
    assert!(manifest["id"].as_str().unwrap().is_ascii());
    let repo = git2::Repository::open(temp.path().join("我的作品-pnds")).unwrap();
    let commit = repo.head().unwrap().peel_to_commit().unwrap();
    assert_eq!(commit.author().name().unwrap(), "Git Composer");
    assert_eq!(commit.author().email().unwrap(), "composer@example.com");
}

#[test]
fn supercollider_opens_only_the_current_saved_scd_with_unicode_and_spaces() {
    let temp = tempfile::tempdir().unwrap();
    let root = project(temp.path(), "scd-open");
    let path = "潮汐 synth.scd";
    fs::write(root.join(path), "// saved source").unwrap();
    let protection = Protection::default();
    let mut access = CreationAccess::default();
    let id = access.open(&root, &protection).unwrap().project.identity;
    let target = access
        .open_scd(&id, path, &protection, |target| {
            assert_eq!(fs::read_to_string(target).unwrap(), "// saved source");
            Ok(target.to_path_buf())
        })
        .unwrap();
    assert_eq!(target, fs::canonicalize(root.join(path)).unwrap());
}

#[test]
fn supercollider_rejects_untrusted_non_scd_missing_and_non_regular_targets_before_dispatch() {
    let temp = tempfile::tempdir().unwrap();
    let root = project(temp.path(), "scd-targets");
    fs::write(root.join("source.scd"), "// source").unwrap();
    fs::create_dir(root.join("directory.scd")).unwrap();
    let protection = Protection::default();
    let mut access = CreationAccess::default();
    let id = access.open(&root, &protection).unwrap().project.identity;
    fs::write(temp.path().join("outside.scd"), "// outside").unwrap();
    std::os::unix::fs::symlink(temp.path().join("outside.scd"), root.join("escape.scd")).unwrap();
    std::os::unix::fs::symlink(temp.path(), root.join("escape-directory")).unwrap();
    std::os::unix::fs::symlink(root.join("server.js"), root.join("disguised.scd")).unwrap();
    for (identity, path, code) in [
        ("forged", "source.scd", CreationErrorCode::InvalidIdentity),
        (id.as_str(), "missing.scd", CreationErrorCode::Missing),
        (id.as_str(), "server.js", CreationErrorCode::InvalidProject),
        (
            id.as_str(),
            "directory.scd",
            CreationErrorCode::InvalidProject,
        ),
        (id.as_str(), "../outside.scd", CreationErrorCode::PathEscape),
        (
            id.as_str(),
            "/tmp/outside.scd",
            CreationErrorCode::PathEscape,
        ),
        (id.as_str(), "escape.scd", CreationErrorCode::PathEscape),
        (
            id.as_str(),
            "escape-directory/outside.scd",
            CreationErrorCode::PathEscape,
        ),
        (
            id.as_str(),
            "disguised.scd",
            CreationErrorCode::InvalidProject,
        ),
    ] {
        let error = access
            .open_scd(
                identity,
                path,
                &protection,
                |_| -> Result<(), CreationError> {
                    panic!("invalid source reached native dispatch")
                },
            )
            .unwrap_err();
        assert_eq!(error.code, code, "{path}");
    }
}

#[test]
fn supercollider_refuses_obsolete_or_replaced_projects_and_protected_sources() {
    let temp = tempfile::tempdir().unwrap();
    let root = project(temp.path(), "scd-identity");
    fs::write(root.join("source.scd"), "// source").unwrap();
    let protection = Protection::default();
    let mut access = CreationAccess::default();
    let id = access.open(&root, &protection).unwrap().project.identity;
    access
        .open(&project(temp.path(), "next"), &protection)
        .unwrap();
    assert_eq!(
        access
            .open_scd(
                &id,
                "source.scd",
                &protection,
                |_| -> Result<(), CreationError> { panic!("obsolete identity dispatched") }
            )
            .unwrap_err()
            .code,
        CreationErrorCode::InvalidIdentity
    );
    let id = access.open(&root, &protection).unwrap().project.identity;
    fs::rename(&root, temp.path().join("replaced")).unwrap();
    project(temp.path(), "scd-identity");
    assert_eq!(
        access
            .open_scd(
                &id,
                "source.scd",
                &protection,
                |_| -> Result<(), CreationError> { panic!("replaced project dispatched") }
            )
            .unwrap_err()
            .code,
        CreationErrorCode::InvalidIdentity
    );
    let protected = Protection {
        bundles: vec![root.clone()],
        utilities: vec![],
    };
    let id = access.open(&root, &protected).unwrap().project.identity;
    assert_eq!(
        access
            .open_scd(
                &id,
                "source.scd",
                &protected,
                |_| -> Result<(), CreationError> { panic!("protected source dispatched") }
            )
            .unwrap_err()
            .code,
        CreationErrorCode::Permission
    );
}

#[test]
fn supercollider_rechecks_the_saved_file_on_retry_after_a_system_open_failure() {
    let temp = tempfile::tempdir().unwrap();
    let root = project(temp.path(), "scd-retry");
    fs::write(root.join("source.scd"), "// saved source").unwrap();
    let protection = Protection::default();
    let mut access = CreationAccess::default();
    let id = access.open(&root, &protection).unwrap().project.identity;
    for code in [
        CreationErrorCode::SupercolliderMissing,
        CreationErrorCode::ExternalOpen,
    ] {
        let error = access
            .open_scd(
                &id,
                "source.scd",
                &protection,
                |_| -> Result<(), CreationError> {
                    Err(CreationError::new(code, "system failure"))
                },
            )
            .unwrap_err();
        assert_eq!(error.code, code);
        assert!(
            matches!(access.read(&id, "source.scd", &protection).unwrap(), CreationContent::Text { text, .. } if text == "// saved source")
        );
    }
    fs::rename(root.join("source.scd"), root.join("renamed.scd")).unwrap();
    assert_eq!(
        access
            .open_scd(
                &id,
                "source.scd",
                &protection,
                |_| -> Result<(), CreationError> { panic!("missing retry dispatched") }
            )
            .unwrap_err()
            .code,
        CreationErrorCode::Missing
    );
    access
        .open_scd(&id, "renamed.scd", &protection, |target| {
            assert_eq!(target, fs::canonicalize(root.join("renamed.scd")).unwrap());
            Ok(())
        })
        .unwrap();
    access.close(&id);
    assert_eq!(
        access
            .open_scd(
                &id,
                "renamed.scd",
                &protection,
                |_| -> Result<(), CreationError> { panic!("closed workspace dispatched") }
            )
            .unwrap_err()
            .code,
        CreationErrorCode::InvalidIdentity
    );
}
