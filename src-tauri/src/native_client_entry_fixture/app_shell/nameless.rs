use super::*;
use base64::Engine;
use std::process::Command;

const MONITOR_GATE: &str = r#"JSON.stringify((() => {
  const gate = document.querySelector('#gate');
  if (!gate || gate.disabled) return null;
  const r = gate.getBoundingClientRect();
  return {url: location.href, active: gate.getAttribute('aria-pressed') === 'true',
    point: [r.x + r.width / 2, r.y + r.height / 2]};
})())"#;

const DIRECT_BROWSER: &str = r#"async function verifyBrowserEntry() {
  async function waitFor(description, read) {
    const deadline = Date.now() + 12000;
    do {
      const result = read();
      if (result) return result;
      await new Promise(resolve => setTimeout(resolve, 30));
    } while (Date.now() < deadline);
    throw new Error(description);
  }
  const project = document.querySelector('h1')?.textContent;
  if (project !== 'Nameless Nightmare' || document.querySelector('iframe'))
    throw new Error('Invitation did not open the project directly');
  const gate = await waitFor('Monitor action did not reach the performer', () => {
    const button = document.querySelector('#gate');
    return button && !button.disabled && button.getAttribute('aria-pressed') === 'true'
      ? button
      : null;
  });
  gate.click();
  await waitFor('Performer command did not update the gate', () =>
    gate.getAttribute('aria-pressed') === 'false');
  return {passed: true, project, action: gate.textContent.trim()};
}"#;

async fn gate_state(app: &AppHandle, active: bool) -> Value {
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let state = project_media_view::fixture_evaluate(app.clone(), "main".into(), MONITOR_GATE)
            .await
            .unwrap();
        if state["active"] == active {
            return state;
        }
        assert!(
            Instant::now() < deadline,
            "Monitor gate did not update: {state}"
        );
        tokio::time::sleep(Duration::from_millis(30)).await;
    }
}

fn visit_direct_invitation(directory: &Path, url: &str) -> Value {
    let browser = directory.join("browser-fixture");
    let fixture =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../scripts/browser-participation-fixture.m");
    let compile = Command::new("clang")
        .args(["-fobjc-arc", "-mmacosx-version-min=13.5"])
        .arg(fixture)
        .args(["-framework", "Cocoa", "-framework", "WebKit", "-o"])
        .arg(&browser)
        .output()
        .unwrap();
    assert!(
        compile.status.success(),
        "{}",
        String::from_utf8_lossy(&compile.stderr)
    );
    let driver = directory.join("browser-driver.js");
    std::fs::write(&driver, DIRECT_BROWSER).unwrap();
    let result = Command::new(browser)
        .arg(url)
        .arg(driver)
        .arg(directory)
        .arg("--visible")
        .output()
        .unwrap();
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    let report: Value = serde_json::from_slice(&result.stdout).unwrap();
    assert_eq!(report["passed"], true, "{report}");
    report
}

pub(super) async fn exercise(app: AppHandle, directory: &Path, frontend: &Value) -> Value {
    let before = gate_state(&app, false).await;
    let viewport = &frontend["ancestors"][0]["rect"];
    let hit = project_media_view::fixture_click(
        app.clone(),
        "main".into(),
        viewport["x"].as_f64().unwrap() + before["point"][0].as_f64().unwrap(),
        viewport["y"].as_f64().unwrap() + before["point"][1].as_f64().unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(hit["hitNativePage"], true, "{hit}");
    let monitor_on = gate_state(&app, true).await;
    project_media_view::fixture_shell_evaluate(
        app.clone(),
        "main",
        "document.querySelector('[data-interface-kind]').click();JSON.stringify(true)",
    )
    .await
    .unwrap();
    let deadline = Instant::now() + Duration::from_secs(10);
    let entry = loop {
        let state = project_media_view::fixture_shell_evaluate(
            app.clone(),
            "main",
            "JSON.stringify((()=>{const entry=document.querySelector('.public-entry-compact');return {url:entry?.querySelector('bdi')?.title,qr:entry?.querySelector('img.public-entry-qr')?.src,error:entry?.querySelector('[role=alert]')?.textContent,status:entry?.querySelector('[role=status]')?.textContent};})())",
        )
        .await
        .unwrap();
        if state["qr"].is_string() {
            break state;
        }
        assert!(
            Instant::now() < deadline && state["error"].is_null(),
            "App entry QR missing: {state}"
        );
        tokio::time::sleep(Duration::from_millis(30)).await;
    };
    let snapshot = app.state::<SessionManager>().snapshot();
    let url = entry["url"].as_str().unwrap();
    assert_eq!(
        app.state::<SessionManager>()
            .public_entry_snapshot()
            .url
            .as_deref(),
        Some(url)
    );
    let png = entry["qr"]
        .as_str()
        .unwrap()
        .strip_prefix("data:image/png;base64,")
        .unwrap();
    std::fs::write(
        directory.join("app-performer-invitation.png"),
        base64::engine::general_purpose::STANDARD
            .decode(png)
            .unwrap(),
    )
    .unwrap();

    let url = url.to_owned();
    let evidence = directory.to_owned();
    let browser = tokio::task::spawn_blocking(move || visit_direct_invitation(&evidence, &url))
        .await
        .unwrap();
    let monitor_off = gate_state(&app, false).await;
    json!({"result":"passed","project":snapshot.project_path,"entry":entry["url"],
        "monitorBefore":before,"monitorOn":monitor_on,"monitorAfterPerformer":monitor_off,
        "nativeClick":hit,"browser":browser})
}
