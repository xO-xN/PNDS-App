//! Exercise the installed CLI layout with the same resources as the App.
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::os::unix::fs::{symlink, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::{Command, Output};
use zip::ZipArchive;

struct InstalledCli {
    home: tempfile::TempDir,
    binary: PathBuf,
}

impl InstalledCli {
    fn new() -> Self {
        let home = tempfile::tempdir().unwrap();
        let contents = home.path().join("Moved PNDS.app/Contents");
        let macos = contents.join("MacOS");
        fs::create_dir_all(&macos).unwrap();
        fs::create_dir(contents.join("Resources")).unwrap();
        let binary = macos.join("pnds");
        fs::copy(env!("CARGO_BIN_EXE_pnds"), &binary).unwrap();
        let source = Path::new(env!("CARGO_MANIFEST_DIR"));
        symlink(
            source.join("resources/shared-libraries"),
            contents.join("Resources/shared-libraries"),
        )
        .unwrap();
        let architecture = std::env::consts::ARCH;
        symlink(
            source.join(format!("binaries/node-{architecture}-apple-darwin")),
            macos.join("node"),
        )
        .unwrap();
        Self { home, binary }
    }

    fn run(&self, cwd: &Path, args: &[&str]) -> Output {
        Command::new(&self.binary)
            .current_dir(cwd)
            .env_clear()
            .env("HOME", self.home.path())
            .args(args)
            .output()
            .unwrap()
    }
}

fn report(output: Output, status: i32) -> Value {
    assert_eq!(
        output.status.code(),
        Some(status),
        "stdout: {}\nstderr: {}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(output.stderr.is_empty());
    serde_json::from_slice(&output.stdout).unwrap()
}

fn read_json(path: &Path) -> Value {
    serde_json::from_slice(&fs::read(path).unwrap()).unwrap()
}

#[test]
fn resources_cli_lists_saved_media_and_submits_only_a_local_app_request() {
    let cli = InstalledCli::new();
    let parent = cli.home.path();
    let root = parent.join("resource-project");
    report(
        cli.run(
            parent,
            &[
                "init",
                "resource-project",
                "--name",
                "Samples",
                "--audio-mode",
                "none",
                "--json",
            ],
        ),
        0,
    );
    let empty = report(cli.run(&root, &["resources", "list", "."]), 0);
    assert_eq!(empty["resources"], serde_json::json!([]));
    let private = root.join(".pnds-creation");
    let bodies = private.join("pending-media");
    fs::create_dir(&private).unwrap();
    fs::set_permissions(&private, fs::Permissions::from_mode(0o700)).unwrap();
    fs::create_dir(&bodies).unwrap();
    fs::set_permissions(&bodies, fs::Permissions::from_mode(0o700)).unwrap();
    let id = "d".repeat(32);
    let bytes = include_bytes!("fixtures/pending-audio/tone.aiff");
    let hash = Sha256::digest(bytes);
    let version = format!("{hash:x}");
    fs::write(bodies.join(&id), bytes).unwrap();
    let catalog = serde_json::json!({ "entries": [
        { "id": id, "version": version, "name": "source.aif", "size": bytes.len(), "mime": "audio/aiff", "durationMs": 50 }
    ]});
    let index = private.join("pending-media.json");
    fs::write(&index, catalog.to_string()).unwrap();
    fs::set_permissions(&index, fs::Permissions::from_mode(0o600)).unwrap();
    let listed = report(cli.run(&root, &["resources", "list", "."]), 0);
    assert_eq!(listed["resources"], catalog["entries"]);
    fs::write(root.join("public/take.aif"), bytes).unwrap();
    fs::write(root.join("public/loader.js"), "const clip = '/take.aif';").unwrap();
    let plan = parent.join("resource-plan.json");
    fs::write(
        &plan,
        serde_json::json!({
            "sources": [{ "id": id, "version": version, "path": "public/take.aif" }],
            "references": ["public/loader.js"]
        })
        .to_string(),
    )
    .unwrap();
    let response = report(
        cli.run(
            &root,
            &[
                "resources",
                "complete",
                ".",
                "--request",
                plan.to_str().unwrap(),
            ],
        ),
        0,
    );
    assert_eq!(response["status"], "submitted");
    assert_eq!(response["requestId"].as_str().unwrap().len(), 32);
    assert_eq!(read_json(&index), catalog);
    assert_eq!(fs::read(bodies.join(&id)).unwrap(), bytes);
    let data = parent.join("Library/Application Support/com.xo-xn.pnds-app");
    let mut requests = fs::read_dir(data).unwrap();
    let request = read_json(&requests.next().unwrap().unwrap().path());
    assert!(requests.next().is_none());
    assert_eq!(request["id"], response["requestId"]);
    assert_eq!(request["references"][0]["path"], "public/loader.js");
}

#[test]
fn blank_shared_project_checks_packs_and_starts_after_extraction() {
    let cli = InstalledCli::new();
    let parent = cli.home.path().join("巡演 Scores");
    fs::create_dir(&parent).unwrap();
    let project = parent.join("谱面");
    let init = report(
        cli.run(
            &parent,
            &[
                "init",
                "谱面",
                "--template",
                "blank",
                "--audio-mode",
                "none",
                "--name",
                "巡演谱",
                "--author",
                "Composer",
                "--description",
                "Rehearsal test",
                "--locale",
                "zh-CN",
                "--json",
            ],
        ),
        0,
    );
    assert_eq!(init["schemaVersion"], 1);
    assert_eq!(init["cliVersion"], env!("CARGO_PKG_VERSION"));
    assert_eq!(init["command"], "init");
    assert_eq!(init["status"], "passed");
    let created = &init["result"];
    let manifest = read_json(&project.join("manifest.json"));
    let provenance = read_json(&project.join("docs/template-source.json"));
    assert_eq!(
        created["projectPath"],
        project.canonicalize().unwrap().to_str().unwrap()
    );
    assert_eq!(created["templateVersion"], provenance["version"]);
    assert_eq!(created["audioMode"], "none");
    assert_eq!(created["projectId"], manifest["id"]);
    assert_eq!(manifest["name"], "巡演谱");
    assert_eq!(manifest["description"], "Rehearsal test");
    assert_eq!(
        read_json(&project.join("package.json"))["name"],
        manifest["id"]
    );
    assert_eq!(
        read_json(&project.join("package.json"))["author"],
        "Composer"
    );
    assert_eq!(
        read_json(&project.join("public/pnds-player.json"))["projectId"],
        manifest["id"]
    );
    assert!(project.join("AGENTS.md").is_file());
    assert!(project.join("docs/implementation.md").is_file());
    for path in [".git", ".pnds-creation", "node_modules"] {
        assert!(!project.join(path).exists());
    }

    let monitor = project.join("public/monitor.html");
    let edited = fs::read_to_string(&monitor)
        .unwrap()
        .replace("</body>", "<p>Rehearsal cue</p></body>");
    assert!(edited.contains("Rehearsal cue"));
    fs::write(&monitor, &edited).unwrap();
    fs::create_dir(project.join(".pnds-creation")).unwrap();
    fs::write(
        project.join(".pnds-creation/local.txt"),
        "private rehearsal note",
    )
    .unwrap();
    let checked = report(cli.run(&project, &["check", ".", "--json"]), 0);
    assert_eq!(checked["staticPassed"], true);
    let packed = report(
        cli.run(
            &project,
            &["pack", ".", "--output", "../dist/巡演.pnds", "--json"],
        ),
        0,
    );
    assert_eq!(packed["command"], "pack");
    assert_eq!(packed["status"], "passed");
    let archive_path = parent.join("dist/巡演.pnds").canonicalize().unwrap();
    assert_eq!(
        packed["result"]["outputPath"],
        archive_path.to_str().unwrap()
    );
    let digest = Sha256::digest(fs::read(&archive_path).unwrap());
    assert_eq!(packed["result"]["sha256"], format!("{digest:x}"));
    let mut archive = ZipArchive::new(File::open(&archive_path).unwrap()).unwrap();
    assert!(archive
        .file_names()
        .all(|name| { !name.contains("/docs/") && !name.contains("/.pnds-creation/") }));
    let extracted = parent.join("extracted");
    archive.extract(&extracted).unwrap();
    let unpacked = extracted.join("巡演谱");
    assert_eq!(
        read_json(&extracted.join("pnds-bundle.json"))["packedWith"],
        env!("CARGO_PKG_VERSION")
    );
    assert_eq!(read_json(&unpacked.join("manifest.json")), manifest);
    assert_eq!(
        fs::read_to_string(unpacked.join("public/monitor.html")).unwrap(),
        edited
    );
    assert_eq!(fs::read_to_string(&monitor).unwrap(), edited);
    assert_eq!(
        fs::read_to_string(project.join(".pnds-creation/local.txt")).unwrap(),
        "private rehearsal note"
    );
    let run = report(cli.run(&unpacked, &["check", ".", "--run", "--json"]), 0);
    assert_eq!(run["status"], "passed");
    assert_eq!(run["health"]["projectId"], manifest["id"]);
    assert_eq!(run["cleanup"]["temporaryFilesRemoved"], true);
}

#[test]
fn init_variants_and_pack_failures_preserve_existing_files() {
    let cli = InstalledCli::new();
    let parent = cli.home.path();
    let internal = report(
        cli.run(
            parent,
            &["init", "internal", "--name", "Internal", "--json"],
        ),
        0,
    );
    let external = report(
        cli.run(
            parent,
            &[
                "init",
                "external",
                "--name",
                "External",
                "--audio-mode",
                "external",
                "--json",
            ],
        ),
        0,
    );
    assert_eq!(internal["result"]["audioMode"], "internal");
    assert_eq!(external["result"]["audioMode"], "external");
    assert_ne!(
        internal["result"]["projectId"],
        external["result"]["projectId"]
    );
    assert!(parent
        .join("internal/supercollider/synthdefs/pndsBlank.scsyndef")
        .is_file());
    assert!(!parent.join("external/supercollider").exists());

    let invalid = cli.run(parent, &["init", "invalid", "--name", "--json"]);
    assert_eq!(invalid.status.code(), Some(2));
    assert!(invalid.stdout.is_empty());
    assert!(!parent.join("invalid").exists());
    let empty = parent.join("empty");
    fs::create_dir(&empty).unwrap();
    let occupied = report(
        cli.run(parent, &["init", "empty", "--name", "Occupied", "--json"]),
        1,
    );
    assert_eq!(occupied["error"]["code"], "targetExists");
    assert_eq!(fs::read_dir(&empty).unwrap().count(), 0);
    let missing = report(
        cli.run(
            parent,
            &[
                "init",
                "missing",
                "--name",
                "Missing",
                "--resources-root",
                "missing-catalog",
                "--json",
            ],
        ),
        1,
    );
    assert_eq!(missing["error"]["code"], "invalidProject");
    assert!(!parent.join("missing").exists());
    assert!(fs::read_dir(parent).unwrap().all(|entry| !entry
        .unwrap()
        .file_name()
        .to_string_lossy()
        .starts_with(".pnds-create-")));

    let packed = report(cli.run(parent, &["pack", "internal", "--json"]), 0);
    let archive = parent.join("Internal-0.1.0.pnds").canonicalize().unwrap();
    assert_eq!(packed["result"]["outputPath"], archive.to_str().unwrap());
    let conflict = report(cli.run(parent, &["pack", "internal", "--json"]), 1);
    assert_eq!(conflict["error"]["code"], "targetExists");
    let inside = report(
        cli.run(
            parent,
            &[
                "pack",
                "internal",
                "--output",
                "internal/out.pnds",
                "--overwrite",
                "--json",
            ],
        ),
        1,
    );
    assert_eq!(inside["error"]["code"], "invalidOutput");
    assert!(!parent.join("internal/out.pnds").exists());

    let previous = fs::read(&archive).unwrap();
    let mismatch = report(
        cli.run(
            parent,
            &[
                "pack",
                "internal",
                "--overwrite",
                "--resources-root",
                "missing-catalog",
                "--json",
            ],
        ),
        1,
    );
    assert_eq!(mismatch["error"]["code"], "invalidProject");
    assert_eq!(fs::read(&archive).unwrap(), previous);
    fs::write(parent.join("internal/README.md"), "# Revised score\n").unwrap();
    let replaced = report(
        cli.run(parent, &["pack", "internal", "--overwrite", "--json"]),
        0,
    );
    assert_ne!(replaced["result"]["sha256"], packed["result"]["sha256"]);
    let mut zip = ZipArchive::new(File::open(&archive).unwrap()).unwrap();
    let def = "supercollider/synthdefs/pndsBlank.scsyndef";
    let packed_def = zip.by_name(&format!("Internal/{def}")).unwrap();
    assert_eq!(
        packed_def.size(),
        fs::metadata(parent.join("internal").join(def))
            .unwrap()
            .len()
    );
}
