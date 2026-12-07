//! Start exact maintenance sources in owned directories before certifying compatibility.
use super::*;

pub(super) fn copy_project(source: &Path, destination: &Path) {
    std::fs::create_dir_all(destination).unwrap();
    for entry in std::fs::read_dir(source).unwrap() {
        let entry = entry.unwrap();
        if matches!(
            entry.file_name().to_str(),
            Some(".git" | ".pnds-creation" | ".DS_Store")
        ) {
            continue;
        }
        let target = destination.join(entry.file_name());
        if entry.path().is_dir() {
            copy_project(&entry.path(), &target);
        } else if entry.path().is_file() {
            std::fs::copy(entry.path(), target).unwrap();
        }
    }
}

const SCORES: &[&str] = &[
    "Inarticulate III",
    "inarticulate-iv",
    "All-Sentient-Being-Sounds",
    "runes-pnds",
    "co-here-co-hear",
    "orbital-fugue",
    "splash-ink",
    "nameless-nightmare",
    "orca-pnds",
];

#[test]
#[ignore = "requires the maintained Scores folder and starts the actual Node projects"]
fn maintained_scores_use_direct_project_addresses_and_report_their_capabilities() {
    let sources = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join(std::env::var_os("PNDS_SCORES_SOURCE").expect("set the maintained Scores folder"));
    for name in SCORES {
        let temporary = tempfile::tempdir().unwrap();
        let data = temporary.path().join("app");
        std::fs::create_dir(&data).unwrap();
        let root = temporary.path().join("score");
        copy_project(&sources.join(name), &root);
        let manifest = crate::project::manifest::load_manifest(&root).unwrap();
        let mut lease = crate::test_support::FixturePorts::<2>::reserve(name).unwrap();
        let [performer, monitor] = lease.values();
        let path = root.join("manifest.json");
        let mut runtime: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        runtime["scoreServer"]["performerPort"] = performer.into();
        runtime["scoreServer"]["monitorPort"] = monitor.into();
        std::fs::write(path, runtime.to_string()).unwrap();
        lease.release_for_start();
        println!("Starting {} {}", manifest.id, manifest.version);
        let app = host_app();
        let manager = SessionManager::default();
        let _cleanup = SessionCleanup(&manager, app.clone());
        let legacy = matches!(*name, "co-here-co-hear" | "orbital-fugue" | "splash-ink");
        let osc = UdpSocket::bind(("127.0.0.1", 0)).unwrap();
        let (mode, target) = if legacy {
            // These older works publish the External audio target through health.
            (
                AudioMode::External,
                Some(osc.local_addr().unwrap().to_string()),
            )
        } else {
            (AudioMode::None, None)
        };
        manager
            .start(
                app.clone(),
                data,
                StartRequest::new(root.to_string_lossy().into_owned(), mode, lan(), target),
            )
            .unwrap();
        let snapshot = wait_finished(&manager);
        assert_eq!(
            snapshot.status,
            SessionStatus::Ready,
            "{name}: {snapshot:?}"
        );
        let share = manager.public_entry_snapshot();
        let url = share.url.unwrap();
        let response = agent().get(&url).call().unwrap();
        assert!(
            response.headers()["content-type"]
                .to_str()
                .unwrap()
                .contains("html"),
            "{name}"
        );
        let html = response.into_body().read_to_string().unwrap();
        assert!(!html.is_empty(), "{name}");
        assert!(
            !html.contains("data-pnds-entry"),
            "{name}: remote waiting page"
        );
        let control = share.control_url.unwrap();
        let client = crate::participation_client::ClientCoordinator::default();
        let snapshot =
            tauri::async_runtime::block_on(client.inspect_guarded(control, None, || false))
                .unwrap();
        let performance = snapshot.host.unwrap().performance.unwrap();
        assert_eq!(performance.performer_url, url);
        assert_eq!(
            performance.native_performer_url.is_some(),
            manifest.score_server.direct_participation == Some(1)
        );
        assert_eq!(
            performance.venue_url.is_some(),
            manifest.score_server.client_projection == Some(1)
        );
        if performance.native_performer_url.is_some() {
            let native_data = tempfile::tempdir().unwrap();
            let joined = tauri::async_runtime::block_on(client.join(native_data.path())).unwrap();
            assert_eq!(
                joined.phase,
                crate::participation_client::ClientPhase::Open,
                "{name}: {joined:?}"
            );
            client.leave();
        } else {
            let native_data = tempfile::tempdir().unwrap();
            let error =
                tauri::async_runtime::block_on(client.join(native_data.path())).unwrap_err();
            assert_eq!(
                error, "participation.errors.adaptation",
                "{name}: {error:?}"
            );
        }
        println!(
            "{} {} direct={} native={} venue={}",
            manifest.id,
            manifest.version,
            url,
            performance.native_performer_url.is_some(),
            performance.venue_url.is_some()
        );
        manager.stop(&app).unwrap();
    }
}
