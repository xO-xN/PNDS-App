use pnds_app_lib::{
    default_gate_path, list_cli_pending_media, submit_media_integration, Protection,
};
use serde_json::json;
use std::ffi::OsString;
use std::fs::File;
use std::io::{self, Read};
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};

const HELP: &str = "Usage: pnds resources list <project-directory>
       pnds resources complete <project-directory> --request <FILE|->

List returns Inbox image/audio IDs, names and saved versions as JSON. To copy
an explicitly assigned original, use .pnds-creation/pending-media/<id> inside
the project and give the copy its actual media extension.
After placing and wiring all assigned resources, submit JSON such as:
  { \"sources\": [{ \"id\": \"<id>\", \"version\": \"<version>\", \"path\": \"public/sound.wav\" }],
    \"references\": [\"public/performer.js\"] }
Use - to read this JSON from stdin. Paths in JSON are relative to the project.
PNDS checks the saved project when its editable workspace is open. Passed
resources are marked Integrated in the Inbox for the creator to clear.
";

pub(super) fn run(mut args: impl Iterator<Item = OsString>) -> Result<u8, String> {
    let action = args.next().ok_or(HELP)?;
    if matches!(action.to_str(), Some("--help" | "-h")) {
        return super::write_text(HELP);
    }
    let project = PathBuf::from(args.next().ok_or(HELP)?);
    let gate = default_gate_path()?;
    let data = gate
        .parent()
        .ok_or("Cannot locate the user App-data directory")?;
    let protection = Protection {
        bundles: vec![data.join("bundles"), data.join("bundle-previews")],
        ..Default::default()
    };
    let output = match action.to_str() {
        Some("list") if args.next().is_none() => {
            let entries =
                list_cli_pending_media(&project, &protection).map_err(|error| error.to_string())?;
            json!({ "resources": entries })
        }
        Some("complete") if args.next().as_deref() == Some("--request".as_ref()) => {
            let path = args.next().ok_or(HELP)?;
            if args.next().is_some() {
                return Err(HELP.into());
            }
            let plan = if path == "-" {
                read_plan(io::stdin().lock())?
            } else {
                let file = File::options()
                    .read(true)
                    .custom_flags(libc::O_NONBLOCK)
                    .open(Path::new(&path))
                    .map_err(|error| error.to_string())?;
                if !file.metadata().is_ok_and(|metadata| metadata.is_file()) {
                    return Err("The resource request must be a regular JSON file".into());
                }
                read_plan(file)?
            };
            let id = submit_media_integration(&project, data, plan, &protection)
                .map_err(|error| error.to_string())?;
            json!({ "status": "submitted", "requestId": id })
        }
        _ => return Err(HELP.into()),
    };
    super::write_text(&format!("{output}\n"))
}

fn read_plan(input: impl Read) -> Result<pnds_app_lib::MediaIntegrationPlan, String> {
    const LIMIT: u64 = 512 * 1024;
    let mut bytes = Vec::new();
    input
        .take(LIMIT + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| error.to_string())?;
    if bytes.len() as u64 > LIMIT {
        return Err("The resource request is too large".into());
    }
    serde_json::from_slice(&bytes).map_err(|error| format!("Invalid resource request: {error}"))
}
