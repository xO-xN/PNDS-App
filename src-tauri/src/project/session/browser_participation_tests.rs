//! Owned performance tests using generated projects and real browser transports.
#[path = "asbs_participation_tests.rs"]
mod asbs;
#[path = "classic_participation_tests.rs"]
mod classic_participation_tests;
#[path = "maintained_scores_participation_tests.rs"]
mod maintained_scores;
#[path = "utility_participation_tests.rs"]
mod utility_participation_tests;

use super::runtime_ports_tests::{wait_finished, SessionCleanup};
use super::*;
use crate::project::creation::{CreationAccess, NewProjectOptions, Protection};
use std::io::Read;
use tauri::Manager;

fn create_blank(parent: &Path) -> PathBuf {
    let mut access = CreationAccess::default();
    let protection = Protection::default();
    let workspace = access
        .create_blank(
            &NewProjectOptions {
                parent: parent.to_string_lossy().into_owned(),
                folder_name: "blank".into(),
                name: "Browser Blank".into(),
                author: String::new(),
                description: String::new(),
                locale: "en".into(),
                audio_mode: Some(AudioMode::None),
                git_name: None,
                git_email: None,
            },
            &Path::new(env!("CARGO_MANIFEST_DIR")).join("resources/shared-libraries"),
            &protection,
        )
        .unwrap();
    access
        .commit(&workspace.project.identity, &protection)
        .unwrap();
    PathBuf::from(workspace.project.root)
}

fn lan() -> String {
    list_lan_addresses()
        .unwrap()
        .into_iter()
        .next()
        .expect("owned Host test requires LAN interface")
}

fn agent() -> ureq::Agent {
    ureq::Agent::config_builder()
        .proxy(None)
        .max_redirects(0)
        .timeout_global(Some(Duration::from_secs(4)))
        .build()
        .into()
}

#[tokio::test]
async fn newly_created_blank_serves_the_invitation_and_verified_native_score_directly() {
    let projects = tempfile::tempdir().unwrap();
    let root = create_blank(projects.path());
    let data = tempfile::tempdir().unwrap();
    let app = tauri::test::mock_app().handle().clone();
    crate::events::events_builder().mount_events(&app);
    app.manage(crate::commands::preferences::PreferencesCache::for_test(
        crate::types::AppPreferences {
            node_name: Some("Blank Host".into()),
            ..Default::default()
        },
    ));
    app.manage(SessionManager::default());
    let manager = app.state::<SessionManager>();
    let _cleanup = SessionCleanup(&manager, app.clone());
    manager
        .start(
            app.clone(),
            data.path().to_owned(),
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
    let entry = snapshot.client_entry_url.unwrap();
    let url = manager.public_entry_snapshot().url.unwrap();
    assert_ne!(entry, url);
    assert!(matches!(
        &agent().get(&entry).call(),
        Err(ureq::Error::StatusCode(404 | 410))
    ));
    assert!(matches!(
        &agent().get(format!("{entry}performer.js")).call(),
        Err(ureq::Error::StatusCode(404 | 410))
    ));
    let page = agent()
        .get(&url)
        .call()
        .unwrap()
        .into_body()
        .read_to_string()
        .unwrap();
    assert!(page.contains("./performer.js"));
    for resource in [
        "performer.js",
        "style.css",
        "socket.io/socket.io.js",
        "__pnds/context.js",
    ] {
        let mut response = agent()
            .get(format!("{url}{resource}"))
            .call()
            .unwrap()
            .into_body()
            .into_reader();
        let mut bytes = Vec::new();
        response.read_to_end(&mut bytes).unwrap();
        assert!(!bytes.is_empty(), "{resource}");
    }
    assert!(manager.snapshot().channel_plan.is_none());

    // The Host and Client must use independent App state: the same-App role
    // gate remains active while a different App inspects this public address.
    use crate::participation_client::{ClientCoordinator, ClientHostInfo, ClientPhase};
    let metadata: ClientHostInfo = serde_json::from_str(
        &agent()
            .get(format!("{entry}__pnds/participation"))
            .call()
            .unwrap()
            .into_body()
            .read_to_string()
            .unwrap(),
    )
    .unwrap();
    let performance = metadata.performance.as_ref().unwrap();
    assert_eq!(performance.performer_url, url);
    let direct = performance.native_performer_url.as_deref().unwrap();
    assert_eq!(
        reqwest::Url::parse(direct).unwrap().port(),
        snapshot.applied_ports.map(|ports| ports.performer_port)
    );
    let mut venue_url = reqwest::Url::parse(performance.venue_url.as_deref().unwrap()).unwrap();
    venue_url
        .query_pairs_mut()
        .append_pair("pndsPerformanceId", &performance.performance_id);
    let venue = agent()
        .get(venue_url.as_str())
        .call()
        .unwrap()
        .into_body()
        .read_to_string()
        .unwrap();
    assert!(venue.contains("pnds-venue.js"));
    let client_app = tauri::test::mock_app().handle().clone();
    client_app.manage(SessionManager::default());
    client_app.manage(ClientCoordinator::default());
    let client = client_app.state::<ClientCoordinator>();
    struct ClientCleanup<'a>(&'a ClientCoordinator);
    impl Drop for ClientCleanup<'_> {
        fn drop(&mut self) {
            self.0.leave();
        }
    }
    let _client_cleanup = ClientCleanup(&client);
    assert!(app.state::<SessionManager>().has_active_session());
    let inspected = client
        .inspect_guarded(entry.clone(), None, || {
            client_app.state::<SessionManager>().has_active_session()
        })
        .await
        .unwrap();
    assert_eq!(inspected.phase, ClientPhase::Confirm);
    assert_eq!(inspected.host.as_ref(), Some(&metadata));
    let client_data = tempfile::tempdir().unwrap();
    let joined = client.join(client_data.path()).await.unwrap();
    assert_eq!(joined.phase, ClientPhase::Open, "{joined:?}");
    assert_eq!(joined.host.as_ref(), Some(&metadata));
    let native = client.view_target().unwrap();
    assert_eq!(joined.page_url.as_deref(), Some(native.page_url.as_str()));
    assert_ne!(native.page_url, url);
    let private_origin = reqwest::Url::parse(&native.page_url).unwrap();
    assert_ne!(
        private_origin.origin(),
        reqwest::Url::parse(&entry).unwrap().origin()
    );
    let native_browser = reqwest::Client::builder()
        .no_proxy()
        .proxy(reqwest::Proxy::all(format!("http://{}", native.proxy_address)).unwrap())
        .build()
        .unwrap();
    let page = native_browser
        .get(&native.page_url)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(page.contains("./performer.js"));
    let context = native_browser
        .get(private_origin.join("__pnds/context.js").unwrap())
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .text()
        .await
        .unwrap();
    let performance = metadata.performance.as_ref().unwrap();
    for (field, expected) in [
        ("hostId", metadata.host_id.as_str()),
        ("projectId", performance.project_id.as_str()),
        ("performanceId", performance.performance_id.as_str()),
        ("basePath", "/"),
    ] {
        let value = serde_json::to_string(expected).unwrap();
        assert!(
            context.contains(&format!("\"{field}\":{value}")),
            "{context}"
        );
    }
    let local_host = client_app.state::<SessionManager>();
    assert!(!local_host.has_active_session());
    assert_eq!(local_host.snapshot().status, SessionStatus::Idle);
    assert!(local_host.snapshot().channel_plan.is_none());
    assert!(local_host.active_child_pids().is_empty());
    assert!(app.state::<SessionManager>().has_active_session());
    assert_eq!(client.leave().phase, ClientPhase::Idle);
    assert!(client.view_target().is_none());
}

struct BrowserProcess(crate::project::children::SupervisedChild);
impl Drop for BrowserProcess {
    fn drop(&mut self) {
        self.0.shutdown(Duration::from_secs(2));
    }
}
fn start_browser(directory: &Path, url: &str, driver: &str) -> BrowserProcess {
    start_browser_with_visibility(directory, url, driver, false)
}
fn start_browser_with_visibility(
    directory: &Path,
    url: &str,
    driver: &str,
    visible: bool,
) -> BrowserProcess {
    let binary = directory.join("browser-fixture");
    let source =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../scripts/browser-participation-fixture.m");
    let output = Command::new("clang")
        .args(["-fobjc-arc", "-mmacosx-version-min=13.5"])
        .arg(source)
        .args(["-framework", "Cocoa", "-framework", "WebKit", "-o"])
        .arg(&binary)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let source = directory.join("driver.js");
    std::fs::write(&source, driver).unwrap();
    let mut command = Command::new(binary);
    command
        .arg(url)
        .arg(source)
        .arg(directory)
        .stdout(std::fs::File::create(directory.join("browser.stdout")).unwrap())
        .stderr(std::fs::File::create(directory.join("browser.stderr")).unwrap());
    if visible {
        command.arg("--visible");
    }
    let registry =
        crate::project::children::ChildRegistry::new(directory.join("browser-registry.json"));
    BrowserProcess(
        crate::project::children::SupervisedChild::spawn(
            &registry,
            "browser-participation-proof",
            &mut command,
        )
        .unwrap(),
    )
}
fn wait_browser_phase(browser: &mut BrowserProcess, directory: &Path, phase: &str) {
    let deadline = Instant::now() + Duration::from_secs(35);
    while !directory.join(format!("{phase}.json")).exists() {
        let status = browser.0.try_wait().unwrap();
        assert!(
            status.is_none() && Instant::now() < deadline,
            "browser {status:?}: {}",
            std::fs::read_to_string(directory.join("browser.stderr")).unwrap()
        );
        std::thread::sleep(Duration::from_millis(30));
    }
}

fn finish_browser(browser: &mut BrowserProcess, directory: &Path) {
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        if let Some(status) = browser.0.try_wait().unwrap() {
            assert!(
                status.success(),
                "{}",
                std::fs::read_to_string(directory.join("browser.stderr")).unwrap()
            );
            assert!(std::fs::read_to_string(directory.join("browser.stdout"))
                .unwrap()
                .contains("\"passed\":true"));
            break;
        }
        assert!(
            Instant::now() < deadline,
            "browser did not finish: {}",
            std::fs::read_to_string(directory.join("browser.stderr")).unwrap()
        );
        std::thread::sleep(Duration::from_millis(30));
    }
}
fn host_app() -> AppHandle<tauri::test::MockRuntime> {
    let app = tauri::test::mock_app().handle().clone();
    crate::events::events_builder().mount_events(&app);
    app.manage(crate::commands::preferences::PreferencesCache::for_test(
        crate::types::AppPreferences {
            node_name: Some("Browser Host".into()),
            ..Default::default()
        },
    ));
    app
}
#[test]
#[ignore = "opens a plain WKWebView to exercise the generated Blank invitation"]
fn plain_browser_created_blank_uses_the_direct_invitation() {
    let projects = tempfile::tempdir().unwrap();
    let root = create_blank(projects.path());
    let data = tempfile::tempdir().unwrap();
    let evidence = tempfile::tempdir().unwrap();
    let app = host_app();
    let manager = SessionManager::default();
    let _cleanup = SessionCleanup(&manager, app.clone());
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
    assert_eq!(wait_finished(&manager).status, SessionStatus::Ready);
    let url = manager.public_entry_snapshot().url.unwrap();
    let driver = r#"async function verifyBrowserEntry() {
        const deadline = Date.now() + 10000;
        while (!window.PNDS_PLAYER?.joined) {
          if (Date.now() > deadline) throw new Error('Direct Blank never joined');
          await new Promise(resolve => setTimeout(resolve, 25));
        }
        if (window.PNDS_PARTICIPATION || document.querySelector('iframe')) throw new Error('Unexpected Host shell');
        return {passed: true, title: document.querySelector('h1').textContent, player: window.PNDS_PLAYER.identity.id};
    }"#;
    let mut browser = start_browser(evidence.path(), &url, driver);
    finish_browser(&mut browser, evidence.path());
}
