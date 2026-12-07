# Static project diagnostics

## Shared report and internal App diagnostics (#203)

The creation workbench has no manual Static Doctor action, issue-count launcher
or mounted diagnostic report. Assistant tools and the CLI retain the saved-file
diagnostic service. The standalone report component remains covered by isolated
tests; it is not mounted through the App's preview or navigation.

The Tauri commands accept the backend-issued workspace identity, capture the
trusted root, release the creation mutex for filesystem I/O and revalidate the
identity before returning. They do not acquire a session lifecycle lock, so
read-only diagnostics remain available during runtime startup or shutdown.
Reports retain contract error details, machine codes, severity and unverified
categories alongside the observed project/version, checker and input fingerprints.

The report schema is version 1. `project` contains saved manifest ID, name and
version when schema parsing succeeds; otherwise it is null. `projectPath` is the
checked root and `checkerVersion` identifies the compiled checker. `inputs` lists
observed project and App resource paths, kinds and opaque version fingerprints.
`inputFingerprint` identifies these observations; it is not a portable project
content hash or proof of runtime behavior. `checks` records each stable category
with `passed`, `failed` or `skipped` and a reason. `issues` records stable codes,
`error` or `warning`, optional field/path locations and reasons. `unverified`
records runtime, ports, health, sound, artistic quality, source wiring and
dependency execution. `staticPassed` requires every selected check to pass.

Manifest schema parsing, contained path resolution, production declaration rules,
exact shared library verification and bundle output-name rules reuse existing
contract services. Path and artifact existence are checked independently; a valid
manifest can still report missing entry, working directory, SynthDefs and local or
shared dependencies together. Invalid prerequisites produce explicit skipped
checks, rather than fabricated failures or a pass. Artifact existence does not
verify SynthDef sound. Local `node_modules` presence satisfies only the existing
directory contract; imports and dependency execution remain unverified.

Reads use a held root and descriptor-relative no-follow opens after containment
resolution. The same held directory descriptors protect the actual shared
catalog parse reads and SHA-256 resource reads, including cache rechecks;
canonical path checks alone never authorize a later ordinary `File::open`.
Each open and final catalog/resolver/report boundary verifies that the selected
root path is still a directory with the held descriptor's device and inode;
renaming/replacing the root or turning it into a symlink invalidates the check.
Opens are nonblocking and the opened descriptor must name a regular file before
text or hash bytes are read, so a FIFO replacement cannot wait for a writer.
Non-regular and unreadable text inputs are explained, and oversized
inputs cannot silently pass. Limits are 1 MiB per manifest/package text, 32 MiB
per shared catalog, 64 MiB per shared resource and 512 MiB per shared report.
Within one report the integrity resolver verifies each shared path, byte length
and expected SHA-256 combination once. It checks that the file still has the
identity and timestamps recorded during inventory inspection. Every package
gets its own result, including failures on resources it shares with other
packages. Results are deterministic for unchanged observed inputs, and the
checker reads only the declared inventories.

Diagnostic inputs exclude unsaved drafts. Saved disk revisions captured before
dispatch fence changes during a check; later disk changes invalidate the report.
Native fingerprint validation also detects changes outside the ordinary project
watcher. A new check produces a replacement report. The isolated report-component
tests retain coverage for serial background/focus freshness checks, late-result
rejection on workspace replacement or closure, and explicit error retry.

## CLI (#204)

The App and `pnds check` call the same public `diagnose_project` service. A static
check reads saved inputs and can run while a performance remains active. Run the
check again after changing a file or shared resource.

The JSON stdout is the complete `DiagnosticReport`, with no logging mixed in.
It includes the report schema, checker version, project identity, observed input
fingerprints, check outcomes and reasons, error/warning issues, skipped checks,
unverified scope and `staticPassed`. Human output shows the same check outcomes,
issues and unverified scope. Success only means the selected static checks passed;
runtime, pages, network, audio devices and sound still require actual acceptance.

| Exit | Meaning                                                             |
| ---- | ------------------------------------------------------------------- |
| 0    | Selected static checks passed (`staticPassed: true`)                |
| 1    | A report was produced but static checks failed or are incomplete    |
| 2    | Invalid command/arguments or an output error; reason goes to stderr |

### 中文使用说明

安装 PNDS App 后直接调用随 App 分发的命令，不需要启动 App：

```bash
"/Applications/PNDS.app/Contents/MacOS/pnds" check "/path/to/project"
"/Applications/PNDS.app/Contents/MacOS/pnds" check "/path/to/project" --json
"/Applications/PNDS.app/Contents/MacOS/pnds" --help
```

共享包固定从此命令旁的 `../Resources/shared-libraries` 读取；移动整个 App 后
仍按新位置读取。不需要全局 Node、开发服务器、网络或隐含依赖安装。文件夹工程没有
共享引用时不要求共享资源。缺资源、损坏或不匹配会报告阻断问题，不回落维护者路径。
静态检查只读取保存版，可以在演出期间运行。

若单独复制命令文件，须显式指定同一 App 版本的共享包目录：

```bash
/path/to/pnds check "/path/to/project" --json \
  --resources-root "/path/to/PNDS.app/Contents/Resources/shared-libraries"
```

`--resources-root` 指共享包目录本身（含 `catalog.json`），不是 App 的 Resources
总目录。路径以 `-` 开头时，用 `--` 后接工程路径；选项放在 `--` 前。
退出码 0 只证明所选静态检查通过，不能代替真实页面、设备或声音验收。

### English usage

Invoke the installed command without starting the App:

```bash
"/Applications/PNDS.app/Contents/MacOS/pnds" check "/path/to/project"
"/Applications/PNDS.app/Contents/MacOS/pnds" check "/path/to/project" --json
```

The executable discovers the fixed `../Resources/shared-libraries` directory
beside itself, including after moving the complete App. No global Node, developer
server, network or implicit dependency installation is needed. Projects without
shared references do not need this directory. Missing, damaged or incompatible
resources remain explicit report failures. No maintainer checkout is searched.
A static check reads saved files and can run during a performance.

When copying the binary separately, pass `--resources-root` pointing to the
matching App version's shared-library directory containing `catalog.json`, as in
the example above. Put options before `--` when checking a leading-dash path.
Exit 0 only confirms static checks; actual pages, devices and sound remain
unverified.

### Initialize and package projects

```sh
PNDS_CLI="/Applications/PNDS.app/Contents/MacOS/pnds"
"$PNDS_CLI" init ./my-score --name "My Score" --audio-mode none --json
"$PNDS_CLI" check ./my-score --json
"$PNDS_CLI" pack ./my-score --output ./dist/my-score.pnds --json
```

`init` runs the App's Blank generator and validates the staged project against
the selected App resources before publishing its directory. Use an existing
parent and a new folder name of up to 64 lowercase Unicode letters, numbers and
hyphens. A hyphen can only appear inside the name. Blank is the default template,
Internal is the default audio mode, and `en` is the default locale. Use
`--audio-mode internal|external|none`, `--locale en|zh-CN`, and optional
`--author` and `--description` to supply the project metadata. CLI initialization
creates source files with an independent ID and Blank provenance. The App
adapter handles workspace adoption, chat and Git initialization.

`pack` invokes the App's bundle service on saved files. It defaults to a sibling
`<name>-<version>.pnds` and also accepts a relative or absolute `--output` path
outside the source tree. Replacing an existing bundle requires `--overwrite`.
Shared references are verified against the selected catalog and stay in the
manifest. The archive includes the project's runtime assets according to the
bundle contract. Use the target App's executable, or pass `--resources-root`
with its shared catalog when running a matching standalone binary.
[Bundle exclusions](../en/reference/pnds-bundle.md#packing)

With `--json`, `init` and `pack` write one schema-1 report to stdout. It includes
`cliVersion`, `command`, the supplied `projectPath` and `status`. Exit 0 gives
`status: passed` and a `result`. For `init` the result includes the absolute
`projectPath`, `projectId`, `templateVersion` and `audioMode`. For `pack` the
result includes the absolute `outputPath` and `sha256`. Exit 1 gives
`status: failed` and `error.code` with human-readable `error.detail`. Pack errors
use `invalidProject`, `invalidOutput`, `targetExists` or `packFailed`.
Init failures use the creation service's codes, including `targetExists` for an
occupied target and `invalidProject` for invalid metadata or project validation
failure. Invalid invocations and output failures use exit 2 and stderr. Use
the static and controlled check reports for diagnostics and runtime evidence.

### Build and distribution

`pnds` is an additional Rust binary in the App crate; `default-run = "pnds-app"`
preserves normal Tauri builds. `npm run cli:build` builds and stages the host
architecture; `npm run cli:build:all` stages both `aarch64-apple-darwin` and
`x86_64-apple-darwin`. `PNDS_TARGET` or `--target` selects one supported target;
`--debug` explicitly chooses the debug profile. Both executable slices declare
the App's macOS 13.5 deployment floor. The script copies only the requested
profile's fresh successful build, never a stale alternate profile.

Use the existing [release prerequisites](./releases.md), then run `npm run build`,
`npm run libraries:fetch`, `npm run utilities:fetch` and the CLI build script.
The release workflow does this for both slices before its two Tauri lanes. Local
App builds must stage the matching CLI slice, just as they stage dnsd. The base
macOS file mapping installs the arm64 binary at `Contents/MacOS/pnds`; the Intel
configuration replaces that source with the x86_64 slice. These mappings avoid
making an unbuilt CLI an `externalBin` prerequisite of its own Cargo build.

Public CLI integration tests use the actual binary and temporary projects, a
moved App-like resource layout, deterministic JSON equality against the public
App service, exit status, fixed-resource failures, unchanged project bytes,
occupied ports and an independently running process. They do not claim native
installer, App, physical device or sound acceptance.

The project CLI integration tests initialize all three audio modes, exercise an
existing target and a missing catalog, and verify output paths, overwrite
behavior and archive SHA-256. They check preservation of shared references and
the startup of a Blank-based project extracted from its archive.
