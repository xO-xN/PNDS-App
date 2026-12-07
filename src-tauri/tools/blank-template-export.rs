use std::path::Path;
use std::process::ExitCode;

fn main() -> ExitCode {
    let mut args = std::env::args_os().skip(1);
    let first = args.next();
    let mode = if first.as_deref().is_some_and(|arg| arg == "--audio-mode") {
        match args.next().as_deref().and_then(|arg| arg.to_str()) {
            Some("internal") => Some(AudioMode::Internal),
            Some("external") => Some(AudioMode::External),
            Some("none") => Some(AudioMode::None),
            _ => None,
        }
    } else {
        Some(AudioMode::Internal)
    };
    let target = if first.as_deref().is_some_and(|arg| arg == "--audio-mode") {
        args.next()
    } else {
        first
    };
    let (Some(mode), Some(target), None) = (mode, target, args.next()) else {
        eprintln!("Usage: blank-template-export [--audio-mode internal|external|none] <new-output-directory>");
        return ExitCode::from(2);
    };
    match pnds_app_lib::export_blank_template(Path::new(&target), mode) {
        Ok(tag) => {
            println!("{tag}");
            ExitCode::SUCCESS
        }
        Err(error) => {
            eprintln!("Could not export Blank: {}", error.detail);
            ExitCode::FAILURE
        }
    }
}
use pnds_app_lib::AudioMode;
