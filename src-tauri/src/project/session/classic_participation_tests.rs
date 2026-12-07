//! Created Classic runs on its direct browser and native score paths.
use super::*;

fn create_classic(parent: &Path) -> PathBuf {
    let mut access = CreationAccess::default();
    let protection = Protection::default();
    let workspace = access
        .create_classic(
            &NewProjectOptions {
                parent: parent.to_string_lossy().into_owned(),
                folder_name: "classic".into(),
                name: "Browser Classic".into(),
                author: String::new(),
                description: String::new(),
                locale: "en".into(),
                audio_mode: None,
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

#[tokio::test]
async fn newly_created_classic_uses_the_applied_port_for_browser_and_native_score() {
    use crate::participation_client::{ClientCoordinator, ClientPhase};
    let projects = tempfile::tempdir().unwrap();
    let root = create_classic(projects.path());
    let data = tempfile::tempdir().unwrap();
    let app = host_app();
    let manager = SessionManager::default();
    let _cleanup = SessionCleanup(&manager, app.clone());
    // Force the default performer preference to move without touching another process.
    let busy = std::net::TcpListener::bind(("0.0.0.0", 0)).unwrap();
    let busy_port = busy.local_addr().unwrap().port();
    let manifest_path = root.join("manifest.json");
    let mut manifest: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&manifest_path).unwrap()).unwrap();
    manifest["scoreServer"]["performerPort"] = busy_port.into();
    std::fs::write(&manifest_path, serde_json::to_vec(&manifest).unwrap()).unwrap();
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
    assert_ne!(
        snapshot.applied_ports.as_ref().unwrap().performer_port,
        busy_port
    );
    let entry = snapshot.client_entry_url.unwrap();
    let browser_url = manager.public_entry_snapshot().url.unwrap();
    assert_ne!(entry, browser_url);
    for resource in [
        "",
        "__config.js?proof=classic",
        "style.css",
        "performer.js",
        "client.js",
        "__pnds/shared/p5.js",
        "__pnds/shared/socket.io.js",
        "__pnds/context.js",
    ] {
        let response = agent()
            .get(format!("{browser_url}{resource}"))
            .call()
            .unwrap()
            .into_body()
            .read_to_string()
            .unwrap();
        assert!(!response.is_empty(), "{resource}");
        if resource.starts_with("__config.js") {
            assert!(response.contains(
                &snapshot
                    .applied_ports
                    .as_ref()
                    .unwrap()
                    .performer_port
                    .to_string()
            ));
        }
    }
    let client_app = tauri::test::mock_app().handle().clone();
    client_app.manage(SessionManager::default());
    client_app.manage(ClientCoordinator::default());
    let client = client_app.state::<ClientCoordinator>();
    client
        .inspect_guarded(entry.clone(), None, || {
            client_app.state::<SessionManager>().has_active_session()
        })
        .await
        .unwrap();
    let client_data = tempfile::tempdir().unwrap();
    assert_eq!(
        client.join(client_data.path()).await.unwrap().phase,
        ClientPhase::Open
    );
    let target = client.view_target().unwrap();
    let browser = reqwest::Client::builder()
        .no_proxy()
        .proxy(reqwest::Proxy::all(format!("http://{}", target.proxy_address)).unwrap())
        .build()
        .unwrap();
    let private = reqwest::Url::parse(&target.page_url).unwrap();
    assert_ne!(
        private.origin(),
        reqwest::Url::parse(&entry).unwrap().origin()
    );
    for resource in [
        "__config.js",
        "performer.js",
        "__pnds/shared/p5.js",
        "__pnds/context.js",
    ] {
        let response = browser
            .get(private.join(resource).unwrap())
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .text()
            .await
            .unwrap();
        assert!(!response.is_empty(), "{resource}");
        if resource == "__pnds/context.js" {
            assert!(response.contains("\"basePath\":\"/\""));
        }
    }
    assert!(!client_app.state::<SessionManager>().has_active_session());
    client.leave();
    // The fixture-owned conflict listener remains ours and alive.
    assert!(busy.local_addr().is_ok());
}

#[test]
#[ignore = "opens owned plain WKWebView; actual Classic canvas, resources and transport"]
fn plain_browser_created_classic_draws_its_canvas_and_uses_direct_claim() {
    let projects = tempfile::tempdir().unwrap();
    let root = create_classic(projects.path());
    verify_classic_browser(&root, true);
}

#[test]
#[ignore = "uses explicitly selected maintained Template and owned WKWebView"]
fn plain_browser_maintained_template_prepares_actual_canvas() {
    let source =
        std::env::var_os("PNDS_TEMPLATE_SOURCE").expect("set the exact maintained Template path");
    // Execute exact maintained bytes in an owned directory: claim files never
    // write into a creator's source, and no local dependencies are inherited.
    let owned = tempfile::tempdir().unwrap();
    let inventory = include_str!("../../../resources/classic-project/source.sha256");
    for line in inventory.lines() {
        let (_, relative) = line.split_once("  ").unwrap();
        let target = owned.path().join(relative);
        std::fs::create_dir_all(target.parent().unwrap()).unwrap();
        std::fs::copy(Path::new(&source).join(relative), target).unwrap();
    }
    verify_classic_browser(owned.path(), false);
}

fn verify_classic_browser(root: &Path, expect_venue: bool) {
    let data = tempfile::tempdir().unwrap();
    let evidence = tempfile::tempdir().unwrap();
    let app = host_app();
    let manager = SessionManager::default();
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
    let driver = r#"async function verifyBrowserEntry() {
        const deadline = Date.now() + 10000;
        while (!window.p5?.instance || !document.querySelector('canvas') || !window.eval('typeof client!=="undefined" && client.joined')) {
          if (Date.now() > deadline) throw new Error('Direct Classic never joined');
          await new Promise(resolve => setTimeout(resolve, 25));
        }
        await window.p5.instance.redraw(2);
        const claim = localStorage.getItem(window.PNDS.tokenKey);
        const pixel = Array.from(document.querySelector('canvas').getContext('2d').getImageData(0,0,1,1).data);
        if (window.PNDS_PARTICIPATION || !claim || JSON.stringify(pixel) !== '[20,22,28,255]') throw new Error('Direct Classic claim or canvas failed');
        const proof = await fetch('/__pnds/performance');
        const performanceId = proof.ok ? (await proof.json()).performanceId : null;
        const venue = performanceId ? window.io('/__pnds/venue', {
          forceNew: true, query: { pndsPerformanceId: performanceId },
        }) : null;
        let point;
        venue?.on('pnds:venue', ({points}) => { point = points[0]; });
        const observer = window.io({forceNew: true});
        let voice;
        const id = window.eval('client.myId');
        observer.on(window.PNDS.events.state, state => {
          voice = state.clients.find(candidate => candidate.id === id);
        });
        try {
          while (!observer.connected || (venue && !point)) {
            if (Date.now() > deadline) throw new Error('Classic observers did not connect');
            await new Promise(resolve => setTimeout(resolve, 25));
          }
          const initialY = point?.y;
          if (!window.eval('client.sendControls({amp:0.4,freq:0.25,range:2})')) throw new Error('Classic performer did not send the controls');
          while (voice?.register !== 2 || voice.amp <= 0 || (venue && point?.y === initialY)) {
            if (Date.now() > deadline) throw new Error('Direct Classic control was not applied');
            await new Promise(resolve => setTimeout(resolve, 25));
          }
          return {passed: true, project: window.PNDS.projectId, pixel, voice, venueVerified: !!venue};
        } finally {
          observer.close();
          venue?.close();
        }
    }"#;
    let url = manager.public_entry_snapshot().url.unwrap();
    let mut browser = start_browser(evidence.path(), &url, driver);
    finish_browser(&mut browser, evidence.path());
    if expect_venue {
        let result = std::fs::read_to_string(evidence.path().join("browser.stdout")).unwrap();
        assert!(result.contains("\"venueVerified\":true"), "{result}");
    }
}
