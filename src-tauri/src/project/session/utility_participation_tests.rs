//! Direct browser exercises of the four resource trees packaged with the App.
use super::*;

#[derive(serde::Deserialize)]
struct Tool {
    id: String,
    tag: String,
}

#[test]
#[ignore = "runs the four exact installed resources with WebKit and the native audio engine"]
fn packaged_utilities_use_their_direct_invitation_and_actual_controls() {
    let resources = Path::new(env!("CARGO_MANIFEST_DIR")).join("resources/utilities");
    let registry: serde_json::Value =
        serde_json::from_str(include_str!("../../../../utilities.json")).unwrap();
    let tools: Vec<Tool> = serde_json::from_value(registry["tools"].clone()).unwrap();
    assert_eq!(tools.len(), 4);
    for tool in tools {
        verify_direct_tool(
            &resources.join(&tool.id),
            &tool.id,
            tool.tag.trim_start_matches('v'),
        );
    }
}

#[test]
#[ignore = "requires the current Sensor Meter maintenance source and a WebKit window"]
fn maintained_sensor_meter_uses_its_direct_address_and_local_assets() {
    let source = PathBuf::from(
        std::env::var_os("PNDS_SENSOR_METER_SOURCE")
            .expect("set the Sensor Meter source directory"),
    );
    let manifest = crate::project::manifest::load_manifest(&source).unwrap();
    assert_eq!(manifest.id, "mobile-sensor-meter");
    verify_direct_tool(&source, &manifest.id, &manifest.version);
}

fn verify_direct_tool(source: &Path, id: &str, version: &str) {
    let owned = tempfile::tempdir().unwrap();
    let root = owned.path().join(id);
    maintained_scores::copy_project(source, &root);
    let manifest = crate::project::manifest::load_manifest(&root).unwrap();
    assert_eq!(manifest.id, id);
    assert_eq!(manifest.version, version);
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
                manifest.audio.default_mode,
                lan(),
                None,
            ),
        )
        .unwrap();
    let snapshot = wait_finished(&manager);
    assert_eq!(snapshot.status, SessionStatus::Ready, "{snapshot:?}");
    if let Some(target) = snapshot.osc_target.as_deref() {
        let osc = crate::project::audio::OscClient::connect(target).unwrap();
        crate::project::audio::set_master_gain(&osc, 0.0).unwrap();
    }
    let share = manager.public_entry_snapshot();
    let url = share.url.unwrap();
    assert_ne!(share.control_url.as_deref(), Some(url.as_str()));
    assert_eq!(
        reqwest::Url::parse(&url).unwrap().port(),
        snapshot
            .applied_ports
            .as_ref()
            .map(|ports| ports.performer_port)
    );
    // A pin enabling the new native contract will also publish its native URL.
    assert_eq!(
        share.native_performer_url.is_some(),
        manifest.score_server.direct_participation == Some(1),
        "{id}"
    );
    let fixture = serde_json::json!({ "id": id, "version": version });
    let driver = format!(
        "globalThis.FIXTURE_UTILITY = {fixture};\n{}",
        include_str!("utility-browser-driver.js")
    );
    let mut browser = start_browser(evidence.path(), &url, &driver);
    finish_browser(&mut browser, evidence.path());
    print!(
        "{}",
        std::fs::read_to_string(evidence.path().join("browser.stdout")).unwrap()
    );
}

#[tokio::test]
async fn packaged_sensor_meter_serves_its_published_url_over_trusted_https() {
    use super::super::tests::{import_entry_material, wait_entry_ready};

    let owned = tempfile::tempdir().unwrap();
    let root = owned.path().join("mobile-sensor-meter");
    let resource =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("resources/utilities/mobile-sensor-meter");
    maintained_scores::copy_project(&resource, &root);
    let manifest = load_manifest(&root).unwrap();
    assert_eq!(manifest.score_server.needs_https, Some(true));
    let data = tempfile::tempdir().unwrap();
    let domain = "sensor.example.org";
    let anchors = import_entry_material(data.path(), domain);
    let ca = reqwest::Certificate::from_pem_bundle(
        &std::fs::read(data.path().join("fullchain.pem")).unwrap(),
    )
    .unwrap()
    .pop()
    .unwrap();
    let mut ports = crate::test_support::FixturePorts::<1>::reserve("sensor-meter-https").unwrap();
    let [https_port] = ports.values();
    let app = tauri::test::mock_app().handle().clone();
    crate::events::events_builder().mount_events(&app);
    app.manage(crate::commands::preferences::PreferencesCache::for_test(
        crate::types::AppPreferences {
            node_name: Some("Sensor Host".into()),
            https_enabled: Some(true),
            https_domain: Some(domain.into()),
            https_port: Some(https_port),
            ..Default::default()
        },
    ));
    app.manage(FixtureHttpsRoots(rustls::RootCertStore::from_iter(anchors)));

    let manager = SessionManager::default();
    let _cleanup = SessionCleanup(&manager, app.clone());
    let host = lan();
    ports.release_for_start();
    manager
        .start(
            app.clone(),
            data.path().to_owned(),
            StartRequest::new(
                root.to_string_lossy().into_owned(),
                AudioMode::None,
                host.clone(),
                None,
            ),
        )
        .unwrap();
    let snapshot = wait_finished(&manager);
    assert_eq!(snapshot.status, SessionStatus::Ready, "{snapshot:?}");
    wait_entry_ready(&manager);
    let share = manager.public_entry_snapshot();
    let url = share.url.unwrap();
    assert_eq!(url, format!("https://{domain}:{https_port}/"));
    assert!(share.native_performer_url.is_none());
    assert_ne!(share.control_url.as_deref(), Some(url.as_str()));

    let _ = rustls::crypto::ring::default_provider().install_default();
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(4))
        .tls_certs_only([ca])
        .resolve(domain, format!("{host}:{https_port}").parse().unwrap())
        .build()
        .unwrap();
    let get = |resource: &str| {
        let endpoint = format!("{url}{resource}");
        let request = client.get(endpoint.clone());
        async move {
            let response = request.send().await.unwrap();
            assert_eq!(response.status(), reqwest::StatusCode::OK, "{endpoint}");
            response.text().await.unwrap()
        }
    };
    assert!(get("").await.contains("performer.js"));
    let configuration = get("__config.js").await;
    assert!(configuration.contains(&format!("\"performerUrl\":\"{url}\"")));
    let assets: serde_json::Value =
        serde_json::from_str(&get("handpose/assets.json").await).unwrap();
    assert_eq!(assets["ok"], true, "{assets}");
    assert!(get("socket.io/?EIO=4&transport=polling")
        .await
        .starts_with("0{"));
    println!(
        "{}",
        serde_json::json!({
            "id": manifest.id,
            "version": manifest.version,
            "httpsInvitationVerified": true,
            "sameOriginModelsVerified": true,
            "socketIoNegotiatedOverTls": true
        })
    );
}
