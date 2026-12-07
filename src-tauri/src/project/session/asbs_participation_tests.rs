//! Explicit real maintained-ASBS/browser acceptance; no development server.
use super::*;
#[path = "../../asbs_fixture.rs"]
mod source;

#[test]
#[ignore = "opens an owned WK browser and requires built PNDS_ASBS_SOURCE"]
fn plain_browser_actual_asbs_plays_directly_and_scrolls_after_host_stop() {
    let projects = tempfile::tempdir().unwrap();
    let asbs = source::project(projects.path());
    let data = tempfile::tempdir().unwrap();
    let evidence = tempfile::Builder::new()
        .prefix("pnds-asbs-browser-")
        .tempdir()
        .unwrap()
        .keep();
    println!("ASBS browser evidence: {}", evidence.display());
    let app = host_app();
    let manager = SessionManager::default();
    let _cleanup = SessionCleanup(&manager, app.clone());
    let start = |root: &Path| {
        manager
            .start(
                app.clone(),
                data.path().into(),
                StartRequest::new(
                    root.to_string_lossy().into_owned(),
                    AudioMode::None,
                    lan(),
                    None,
                ),
            )
            .unwrap();
        let snapshot = wait_finished(&manager);
        assert_eq!(snapshot.status, SessionStatus::Ready, "{snapshot:?}");
        snapshot
    };
    start(&asbs);
    let url = manager.public_entry_snapshot().url.unwrap();
    let driver = include_str!("asbs-browser-driver.js");
    let mut browser = start_browser_with_visibility(&evidence, &url, driver, true);
    wait_browser_phase(&mut browser, &evidence, "prepared");
    manager.stop(&app).unwrap();
    // The real full-part render deliberately advances thousands of frames.
    // This fixture deadline is separate from the unchanged 20s entry contract.
    let deadline = Instant::now() + Duration::from_secs(60);
    loop {
        if let Some(status) = browser.0.try_wait().unwrap() {
            assert!(
                status.success(),
                "{}",
                std::fs::read_to_string(evidence.join("browser.stderr")).unwrap()
            );
            assert!(std::fs::read_to_string(evidence.join("browser.stdout"))
                .unwrap()
                .contains("\"passed\":true"));
            break;
        }
        assert!(
            Instant::now() < deadline,
            "ASBS full-part render exceeded fixture deadline: {}",
            std::fs::read_to_string(evidence.join("browser.stderr")).unwrap()
        );
        std::thread::sleep(Duration::from_millis(30));
    }
}
