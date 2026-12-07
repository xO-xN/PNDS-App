use super::tests::{app_with_snapshot_recorder, supervised_sleep};
use super::*;

impl ScsynthProcess {
    pub(super) fn exited_fixture(generation: u64, port: u16, master_ready: bool) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let registry = ChildRegistry::new(dir.path().to_path_buf());
        let mut child = SupervisedChild::spawn_deferred(
            &registry,
            "scsynth fixture",
            &mut Command::new("/usr/bin/true"),
        )
        .unwrap();
        child.child().wait().unwrap();
        let mut process = Self::new(generation, child, port);
        process.master_ready = master_ready;
        process
    }
}

#[test]
fn stop_and_replacement_retire_node_then_scsynth_then_capture() {
    use std::sync::mpsc;

    for replace in [false, true] {
        let app = tauri::test::mock_app().handle().clone();
        crate::events::events_builder().mount_events(&app);
        let manager = SessionManager::default();
        let dir = tempfile::tempdir().unwrap();
        let registry = ChildRegistry::new(dir.path().to_path_buf());
        let receiver = UdpSocket::bind("127.0.0.1:0").unwrap();
        receiver
            .set_read_timeout(Some(Duration::from_secs(2)))
            .unwrap();
        let spawn = |marker| {
            let mut command = Command::new("/bin/sh");
            command
                .args([
                    "-c",
                    "trap 'echo retiring; read -r release; exit 0' TERM; echo ready; \
                     i=0; while [ \"$i\" -lt 300 ]; do sleep 0.1; i=$((i + 1)); done",
                ])
                .stdin(Stdio::piped())
                .stdout(Stdio::piped());
            let mut child =
                SupervisedChild::spawn_deferred(&registry, marker, &mut command).unwrap();
            let release = child.child().stdin.take().unwrap();
            let output = child.child().stdout.take().unwrap();
            let (sender, events) = mpsc::channel();
            std::thread::spawn(move || {
                for line in BufReader::new(output).lines().map_while(Result::ok) {
                    if sender.send(line).is_err() {
                        break;
                    }
                }
            });
            assert_eq!(
                events.recv_timeout(Duration::from_secs(5)).unwrap(),
                "ready"
            );
            (child, release, events)
        };
        let (mut node, release_node, node_events) = spawn("node-fixture".to_string());
        node.register();
        let (capture, receipt) = crate::project::audio::capture::receipt_fixture(dir.path());
        let marker = capture.aggregate_marker().unwrap();
        let (mut engine, release_engine, engine_events) = spawn(marker.clone());
        engine.hold_audio_capture(Arc::new(capture)).unwrap();
        let port = receiver.local_addr().unwrap().port();
        let mut process = ScsynthProcess::new(1, engine, port);
        process.master_ready = true;
        {
            let mut inner = manager.lock();
            inner.generation = 1;
            inner.status = SessionStatus::Ready;
            inner.audio_mode = Some(AudioMode::Internal);
            inner.child = Some(node);
            inner.scsynth = Some(process);
        }

        std::thread::scope(|scope| {
            let retiring = scope.spawn(|| {
                if replace {
                    manager.start(
                        app.clone(),
                        dir.path().to_path_buf(),
                        StartRequest::new(
                            dir.path().join("missing").to_string_lossy().into_owned(),
                            AudioMode::None,
                            "192.168.1.10".into(),
                            None,
                        ),
                    )
                } else {
                    manager.stop(&app)
                }
            });
            assert_eq!(
                node_events.recv_timeout(Duration::from_secs(3)).unwrap(),
                "retiring"
            );
            let mut bytes = [0; 128];
            receiver.set_nonblocking(true).unwrap();
            let first_packet = receiver.recv(&mut bytes);
            receiver.set_nonblocking(false).unwrap();
            drop(release_node);
            assert_eq!(
                first_packet.unwrap_err().kind(),
                std::io::ErrorKind::WouldBlock,
                "Node must finish before any scsynth quit messages"
            );
            for address in ["/n_free", "/quit"] {
                let len = receiver.recv(&mut bytes).expect(address);
                let (_, rosc::OscPacket::Message(message)) =
                    rosc::decoder::decode_udp(&bytes[..len]).unwrap()
                else {
                    panic!("Expected scsynth shutdown message {address}");
                };
                assert_eq!(message.addr, address);
            }
            assert_eq!(
                engine_events.recv_timeout(Duration::from_secs(3)).unwrap(),
                "retiring"
            );
            assert!(receipt.exists());
            assert!(registry.has_record(&marker).unwrap());
            drop(release_engine);
            assert_eq!(retiring.join().unwrap().is_err(), replace);
        });
        assert!(manager.active_child_pids().is_empty());
        assert!(!receipt.exists());
        assert!(!registry.has_record(&marker).unwrap());
        manager.stop(&app).unwrap();
        receiver.set_nonblocking(true).unwrap();
        assert_eq!(
            receiver.recv(&mut [0; 128]).unwrap_err().kind(),
            std::io::ErrorKind::WouldBlock
        );
    }
}

#[test]
fn failed_scsynth_boot_keeps_unconfirmed_ownership_until_a_later_stop() {
    use std::os::unix::process::ExitStatusExt;

    let app = tauri::test::mock_app().handle().clone();
    crate::events::events_builder().mount_events(&app);
    let manager = SessionManager::default();
    let dir = tempfile::tempdir().unwrap();
    let registry = ChildRegistry::new(dir.path().to_path_buf());
    let (capture, receipt) = crate::project::audio::capture::receipt_fixture(dir.path());
    let marker = capture.aggregate_marker().unwrap();
    let mut child = SupervisedChild::spawn_deferred(
        &registry,
        marker.clone(),
        Command::new("/bin/sleep").arg("30"),
    )
    .unwrap();
    child.hold_audio_capture(Arc::new(capture)).unwrap();
    let pid = child.id();
    {
        let mut inner = manager.lock();
        inner.generation = 1;
        inner.status = SessionStatus::Starting;
    }

    let boot = manager.begin_scsynth_boot(1).unwrap().unwrap();
    let mut process = Some(ScsynthProcess::new(1, child, 0));
    let failure = crate::project::audio::boot_with_transient_retries(
        1,
        Duration::ZERO,
        || {
            manager.finish_scsynth_boot(
                process.take().unwrap(),
                Err(BootFailure {
                    message: "scsynth boot wait reported a signal".into(),
                    exit: Some(std::process::ExitStatus::from_raw(libc::SIGABRT)),
                    output_lines: 0,
                    output_tail: Vec::new(),
                }),
                |_| ShutdownOutcome::Unconfirmed,
            )
        },
        |_| panic!("an unconfirmed attempt may still own its device"),
    )
    .unwrap_err();
    drop(boot);
    assert!(failure.message.starts_with("audio.errors.cleanup:"));
    manager.fail_start(&app, 1, &failure.message);
    let snapshot = manager.snapshot();
    let owned = manager.active_child_pids();
    let record_retained = registry.has_record(&marker).unwrap();
    let receipt_retained = receipt.exists();
    manager.stop(&app).unwrap();

    assert_eq!(snapshot.status, SessionStatus::Error);
    assert!(snapshot.osc_target.is_none());
    assert_eq!(owned, HashSet::from([pid]));
    assert!(record_retained && receipt_retained);
    assert!(manager.active_child_pids().is_empty());
    assert!(!registry.has_record(&marker).unwrap());
    assert!(!receipt.exists());
}

#[test]
fn stop_retires_a_booting_scsynth_before_admitting_a_new_run() {
    use crate::project::runtime_gate::RuntimeLease;
    use std::sync::mpsc;

    for old_boot in [
        Ok(BootReadiness::Ready),
        Err(BootFailure::other("old /status timeout".into())),
    ] {
        let (app, snapshots) = app_with_snapshot_recorder();
        let manager = SessionManager::default();
        let dir = tempfile::tempdir().unwrap();
        let lock_path = dir.path().join("runtime.lock");
        {
            let mut inner = manager.lock();
            inner.status = SessionStatus::Starting;
            inner.generation = 1;
            inner.startup_stage = 1;
            inner.runtime_lease = Some(Arc::new(RuntimeLease::acquire(&lock_path).unwrap()));
        }

        let (spawned_tx, spawned_rx) = mpsc::channel();
        let (finish_tx, finish_rx) = mpsc::channel();
        let (active, lease_held, retry_error, replacement, old_result) =
            std::thread::scope(|scope| {
                let manager = &manager;
                let path = dir.path();
                let worker = scope.spawn(move || {
                    let _boot = manager.begin_scsynth_boot(1).unwrap().unwrap();
                    let child = supervised_sleep(path, 30);
                    spawned_tx.send(()).unwrap();
                    finish_rx.recv_timeout(Duration::from_secs(15)).unwrap();
                    manager.finish_scsynth_boot(
                        ScsynthProcess::new(1, child, 0),
                        old_boot,
                        SessionManager::shutdown_scsynth_child,
                    )
                });
                spawned_rx.recv_timeout(Duration::from_secs(5)).unwrap();
                manager.stop(&app).unwrap();
                let active = manager.has_active_session();
                let lease_held = RuntimeLease::acquire(&lock_path).is_err();
                let result = manager.start(
                    app.clone(),
                    path.to_path_buf(),
                    StartRequest::new(
                        path.join("missing").to_string_lossy().into_owned(),
                        AudioMode::Internal,
                        "192.168.1.10".into(),
                        None,
                    ),
                );
                let replacement = manager.snapshot();
                finish_tx.send(()).unwrap();
                (
                    active,
                    lease_held,
                    result,
                    replacement,
                    worker.join().unwrap(),
                )
            });

        assert!(active && lease_held, "Stop still has owned audio to retire");
        assert_eq!(retry_error.unwrap_err(), RUNTIME_CLEANUP_PENDING);
        assert_eq!(old_result.unwrap(), None);
        let snapshot = manager.snapshot();
        assert_eq!(snapshot.runtime_generation, replacement.runtime_generation);
        assert_eq!(snapshot.error, replacement.error);
        assert!(snapshot.osc_target.is_none());
        assert!(snapshots
            .lock()
            .unwrap()
            .iter()
            .all(|state| state.startup_stage < 2 && state.osc_target.is_none()));
        assert!(manager.active_child_pids().is_empty());
        assert!(!manager.has_active_session());
        assert!(!ChildRegistry::new(dir.path().to_path_buf())
            .has_record("sleep 30")
            .unwrap());
        assert!(RuntimeLease::acquire(&lock_path).is_ok());
    }
}
