//! Monotonic timings for the opt-in local test runner.
use std::fs::File;
use std::io::Write;
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use std::time::Instant;

struct Recorder {
    origin: Instant,
    file: Mutex<File>,
}

static RECORDER: OnceLock<Option<Recorder>> = OnceLock::new();

pub(crate) struct Span {
    fixture: &'static str,
    phase: &'static str,
    start: Option<Instant>,
    end: Option<Instant>,
}

impl Span {
    pub(crate) fn start(fixture: &'static str, phase: &'static str) -> Self {
        let recorder = RECORDER.get_or_init(|| {
            let directory = PathBuf::from(std::env::var_os("PNDS_TEST_TIMING_DIR")?);
            let pid = std::process::id();
            match File::create(directory.join(format!("rust-{pid}.jsonl"))) {
                Ok(file) => Some(Recorder {
                    origin: Instant::now(),
                    file: Mutex::new(file),
                }),
                Err(error) => {
                    eprintln!("Could not open fixture timing log: {error}");
                    None
                }
            }
        });
        Self {
            fixture,
            phase,
            start: recorder.as_ref().map(|_| Instant::now()),
            end: None,
        }
    }

    /// Capture the end while holding a fixture lock. Drop after releasing it.
    pub(crate) fn stop(&mut self) {
        if self.start.is_some() && self.end.is_none() {
            self.end = Some(Instant::now());
        }
    }
}

impl Drop for Span {
    fn drop(&mut self) {
        self.stop();
        let (Some(start), Some(end), Some(Some(recorder))) = (self.start, self.end, RECORDER.get())
        else {
            return;
        };
        let thread = std::thread::current();
        let line = serde_json::json!({
            "pid": std::process::id(),
            "test": thread.name(),
            "fixture": self.fixture,
            "phase": self.phase,
            "startMs": start.duration_since(recorder.origin).as_secs_f64() * 1000.0,
            "durationMs": end.duration_since(start).as_secs_f64() * 1000.0,
        });
        if let Ok(mut file) = recorder.file.lock() {
            if let Err(error) = writeln!(file, "{line}") {
                eprintln!("Could not write fixture timing log: {error}");
            }
        }
    }
}
