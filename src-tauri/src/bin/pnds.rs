//! Terminal workflows for saved PNDS projects.
use pnds_app_lib::{
    diagnose_project, init_blank_project, pack_saved_project, AudioMode, DiagnosticReport,
    NewProjectOptions, PackError, PackErrorCode, PackResult,
};
use serde::Serialize;
use serde_json::json;
use std::ffi::OsString;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::process::ExitCode;

#[path = "pnds/controlled.rs"]
mod controlled;
#[path = "pnds/resources.rs"]
mod resources;

const VERSION: &str = env!("CARGO_PKG_VERSION");
const USAGE: &str = "PNDS project tools

Usage: pnds init <new-project-directory> --name NAME [--template blank]
            [--audio-mode internal|external|none] [--author NAME] [--description TEXT]
            [--locale en|zh-CN] [--json] [--resources-root <shared-library-directory>]
       pnds check <project-directory> [--json] [--resources-root <shared-library-directory>]
       pnds check <project-directory> --run [--mode none|internal] [--compile] [--json]
            [--timeout-ms 30000] [--sample-rate 48000] [--output-device NAME]
            [--app-root PNDS.app] [--resources-root <shared-library-directory>]
       pnds pack <project-directory> [--output FILE.pnds] [--overwrite]
            [--json] [--resources-root <shared-library-directory>]
       pnds resources list <project-directory>
       pnds resources complete <project-directory> --request <FILE|->
       pnds --help
       pnds --version

Init creates Blank in a new directory under an existing parent. Blank, Internal and en are defaults.
Pack defaults to a sibling <name>-<version>.pnds and reports its SHA-256.
Resources default to ../Resources/shared-libraries beside this executable.
Use -- before a project path that begins with a dash.

Exit codes: 0 = success; 1 = operation failed or checks failed/incomplete;
            2 = invalid invocation or output error.
Runtime checks use saved temporary copies and reject an active performance/check.
None is the runtime check default. External uses App manual testing.
Ctrl-C/SIGTERM cancels runtime checks and waits for cleanup (exit 130).
Runtime sidecars come only from the installed or explicit --app-root layout.
Static checks cover saved files; execution, pages, devices, and sound require separate checks.
";

enum ProjectCommand {
    Check,
    Init(NewProjectOptions),
    Pack {
        output: Option<PathBuf>,
        overwrite: bool,
    },
}

fn write_text(text: &str) -> Result<u8, String> {
    let mut output = io::stdout().lock();
    output
        .write_all(text.as_bytes())
        .and_then(|()| output.flush())
        .map_err(|error| format!("Cannot write output: {error}"))?;
    Ok(0)
}

fn run() -> Result<u8, String> {
    let invocation: Vec<_> = std::env::args_os().skip(1).collect();
    if invocation
        .first()
        .is_some_and(|argument| argument == "__controlled-check-worker")
    {
        return controlled::run_worker(invocation.into_iter().skip(1).collect());
    }
    if invocation
        .first()
        .is_some_and(|argument| argument == "check")
        && invocation
            .iter()
            .skip(1)
            .take_while(|argument| *argument != "--")
            .any(|argument| argument == "--run")
    {
        return controlled::supervise(invocation.into_iter().skip(1).collect());
    }
    let mut args = invocation.into_iter();
    let command = args.next().ok_or_else(|| USAGE.to_owned())?;
    if command == "resources" {
        return resources::run(args);
    }
    let mut command = match command.to_str() {
        Some("--help" | "-h") => return write_text(USAGE),
        Some("--version") => return write_text(&format!("pnds {VERSION}\n")),
        Some("check") => ProjectCommand::Check,
        Some("init") => ProjectCommand::Init(NewProjectOptions {
            parent: String::new(),
            folder_name: String::new(),
            name: String::new(),
            author: String::new(),
            description: String::new(),
            locale: "en".into(),
            audio_mode: None,
            git_name: None,
            git_email: None,
        }),
        Some("pack") => ProjectCommand::Pack {
            output: None,
            overwrite: false,
        },
        _ => {
            return Err(format!(
                "Unknown command: {}\n\n{USAGE}",
                command.to_string_lossy()
            ))
        }
    };

    let mut project = None;
    let mut resources = None;
    let mut json = false;
    let mut paths_only = false;
    while let Some(argument) = args.next() {
        match (&mut command, argument.to_str().filter(|_| !paths_only)) {
            (_, Some("--")) => paths_only = true,
            (_, Some("--help" | "-h")) => return write_text(USAGE),
            (_, Some("--json")) => json = true,
            (_, Some("--resources-root")) => {
                resources = Some(PathBuf::from(option_value(&mut args, "--resources-root")?));
            }
            (ProjectCommand::Init(_), Some("--template")) => {
                if option_value(&mut args, "--template")? != "blank" {
                    return Err("--template requires blank".into());
                }
            }
            (ProjectCommand::Init(options), Some("--name")) => {
                options.name = text_option(&mut args, "--name")?;
            }
            (ProjectCommand::Init(options), Some("--author")) => {
                options.author = text_option(&mut args, "--author")?;
            }
            (ProjectCommand::Init(options), Some("--description")) => {
                options.description = text_option(&mut args, "--description")?;
            }
            (ProjectCommand::Init(options), Some("--locale")) => {
                options.locale = text_option(&mut args, "--locale")?;
                if !matches!(options.locale.as_str(), "en" | "zh-CN") {
                    return Err("--locale requires en or zh-CN".into());
                }
            }
            (ProjectCommand::Init(options), Some("--audio-mode")) => {
                options.audio_mode = Some(match text_option(&mut args, "--audio-mode")?.as_str() {
                    "internal" => AudioMode::Internal,
                    "external" => AudioMode::External,
                    "none" => AudioMode::None,
                    _ => return Err("--audio-mode requires internal, external or none".into()),
                });
            }
            (ProjectCommand::Pack { output, .. }, Some("--output")) => {
                *output = Some(PathBuf::from(option_value(&mut args, "--output")?));
            }
            (ProjectCommand::Pack { overwrite, .. }, Some("--overwrite")) => *overwrite = true,
            (_, Some(value)) if value.starts_with('-') => {
                return Err(format!("Unknown option: {value}\n\n{USAGE}"));
            }
            _ => {
                if project.replace(PathBuf::from(argument)).is_some() {
                    return Err(format!(
                        "Exactly one project directory is required\n\n{USAGE}"
                    ));
                }
            }
        }
    }
    let project = project.ok_or_else(|| format!("A project directory is required\n\n{USAGE}"))?;
    let resources = resources_root(resources)?;
    match command {
        ProjectCommand::Check => static_check(&project, &resources, json),
        ProjectCommand::Init(mut options) => {
            if options.name.is_empty() {
                return Err("init requires --name NAME".into());
            }
            options.folder_name = project
                .file_name()
                .and_then(|name| name.to_str())
                .ok_or("init requires a new project directory with a UTF-8 name")?
                .into();
            options.parent = project
                .parent()
                .filter(|parent| !parent.as_os_str().is_empty())
                .unwrap_or_else(|| Path::new("."))
                .to_str()
                .ok_or("init requires a UTF-8 parent path")?
                .into();
            write_result(
                "init",
                &project,
                json,
                init_blank_project(&options, &resources),
                |created| {
                    format!(
                        "Created Blank {} ({}) at {}\nProject ID: {}\n",
                        created.template_version,
                        created.audio_mode,
                        created.project_path,
                        created.project_id
                    )
                },
            )
        }
        ProjectCommand::Pack { output, overwrite } => write_result(
            "pack",
            &project,
            json,
            pack_project(&project, output.as_deref(), overwrite, &resources),
            |packed| {
                format!(
                    "Packed {}\nSHA-256: {}\n",
                    packed.output_path, packed.sha256
                )
            },
        ),
    }
}

fn option_value(args: &mut impl Iterator<Item = OsString>, flag: &str) -> Result<OsString, String> {
    args.next()
        .filter(|arg| !arg.as_encoded_bytes().starts_with(b"--") && arg != "-h")
        .ok_or_else(|| format!("{flag} requires a value"))
}

fn text_option(args: &mut impl Iterator<Item = OsString>, flag: &str) -> Result<String, String> {
    option_value(args, flag)?
        .into_string()
        .map_err(|_| format!("{flag} requires UTF-8 text"))
}

fn resources_root(override_path: Option<PathBuf>) -> Result<PathBuf, String> {
    if let Some(root) = override_path {
        return Ok(root);
    }
    let executable = std::env::current_exe()
        .and_then(|path| path.canonicalize())
        .map_err(|error| format!("Cannot locate this executable: {error}"))?;
    Ok(executable
        .parent()
        .and_then(|path| path.parent())
        .ok_or("Cannot locate the installed resource directory")?
        .join("Resources/shared-libraries"))
}

fn pack_project(
    project: &Path,
    output: Option<&Path>,
    overwrite: bool,
    resources: &Path,
) -> Result<PackResult, PackError> {
    let project = project.canonicalize().map_err(|error| PackError {
        code: PackErrorCode::InvalidProject,
        detail: format!("Cannot resolve project {}: {error}", project.display()),
    })?;
    let output = output
        .map(|path| {
            resolve_output_path(path).map_err(|error| PackError {
                code: PackErrorCode::InvalidOutput,
                detail: format!("Cannot resolve bundle output {}: {error}", path.display()),
            })
        })
        .transpose()?;
    pack_saved_project(
        &project,
        output.as_deref(),
        overwrite,
        VERSION,
        Some(resources),
    )
}

fn resolve_output_path(path: &Path) -> io::Result<PathBuf> {
    let absolute = std::path::absolute(path)?;
    // Resolve an existing ancestor so paths such as ../dist/score.pnds work
    // from an embedded project terminal. The packer checks the final component.
    for ancestor in absolute.ancestors().skip(1) {
        match ancestor.canonicalize() {
            Ok(resolved) => {
                let suffix = absolute.strip_prefix(ancestor).expect("ancestor prefix");
                return Ok(resolved.join(suffix));
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
    }
    Ok(absolute)
}

fn write_result<T: Serialize, E: Serialize + std::fmt::Display>(
    command: &str,
    project: &Path,
    json: bool,
    result: Result<T, E>,
    describe: impl FnOnce(&T) -> String,
) -> Result<u8, String> {
    let failed = result.is_err();
    if json {
        let mut report = json!({
            "schemaVersion": 1,
            "cliVersion": VERSION,
            "command": command,
            "projectPath": project.to_string_lossy(),
            "status": if failed { "failed" } else { "passed" },
        });
        let (key, value) = match result {
            Ok(value) => ("result", serde_json::to_value(value)),
            Err(error) => ("error", serde_json::to_value(error)),
        };
        report[key] = value.map_err(|error| format!("Cannot encode {command} result: {error}"))?;
        let mut text = serde_json::to_string_pretty(&report)
            .map_err(|error| format!("Cannot encode {command} report: {error}"))?;
        text.push('\n');
        write_text(&text)?;
    } else {
        match result {
            Ok(value) => {
                write_text(&describe(&value))?;
            }
            Err(error) => writeln!(io::stderr().lock(), "{error}")
                .map_err(|error| format!("Cannot write error: {error}"))?,
        }
    }
    Ok(u8::from(failed))
}

fn static_check(project: &Path, resources: &Path, json: bool) -> Result<u8, String> {
    // Always explicit, including when absent: the core's development fallback
    // must never make the installed CLI depend on a maintainer checkout.
    let report = diagnose_project(project, Some(resources));
    let mut output = io::stdout().lock();
    if json {
        serde_json::to_writer_pretty(&mut output, &report)
            .map_err(|error| format!("Cannot write diagnostic JSON: {error}"))?;
        writeln!(output).map_err(|error| format!("Cannot write diagnostic JSON: {error}"))?;
    } else {
        write_human(&mut output, &report)
            .map_err(|error| format!("Cannot write diagnostic report: {error}"))?;
    }
    output
        .flush()
        .map_err(|error| format!("Cannot write diagnostic report: {error}"))?;
    Ok(u8::from(!report.static_passed))
}

fn write_human(output: &mut impl Write, report: &DiagnosticReport) -> io::Result<()> {
    writeln!(output, "PNDS static project check")?;
    writeln!(output, "Project: {}", report.project_path)?;
    if let Some(project) = &report.project {
        writeln!(
            output,
            "Identity: {} ({}) {}",
            project.name, project.id, project.version
        )?;
    }
    writeln!(
        output,
        "Checker: {} / report schema {}",
        report.checker_version, report.schema_version
    )?;
    writeln!(output, "Input fingerprint: {}", report.input_fingerprint)?;
    writeln!(output, "Static checks passed: {}", report.static_passed)?;
    for check in &report.checks {
        writeln!(
            output,
            "[{:?}] {}: {}",
            check.status, check.code, check.reason
        )?;
    }
    for issue in &report.issues {
        writeln!(
            output,
            "[{:?}] {}: {}",
            issue.severity, issue.code, issue.reason
        )?;
        if let Some(field) = &issue.field {
            writeln!(output, "  Field: {field}")?;
        }
        if let Some(path) = &issue.path {
            writeln!(output, "  Path: {path}")?;
        }
    }
    for reason in &report.unverified {
        writeln!(output, "[Unverified] {reason}")?;
    }
    Ok(())
}

fn main() -> ExitCode {
    match run() {
        Ok(code) => ExitCode::from(code),
        Err(error) => {
            let _ = writeln!(io::stderr().lock(), "{error}");
            ExitCode::from(2)
        }
    }
}
