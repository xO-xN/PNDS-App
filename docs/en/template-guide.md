# PNDS Creator's Guide

[Create a Blank project](#create-a-blank-project) → [Author](#2-the-authoring-and-iteration-workflow) → [Test](#3-dress-rehearsal-self-check) → [Generate a .pnds bundle](#4-packaging-and-publishing).

## Create a Blank project

Choose **Blank** from Creation Home or the project picker. Enter the project name and location, then select its audio mode. Internal starts with silence on the App's audio engine. External uses the configured OSC device. None runs score pages and interactions. The chosen mode determines the manifest, audio files and agent instructions. Start a test from the workspace.

From a terminal, use the CLI bundled with your target PNDS App. Choose a new directory under an existing parent. The default audio mode is Internal and this example selects None. The JSON result includes the project path, independent ID and Blank template version.

```sh
"/Applications/PNDS.app/Contents/MacOS/pnds" init ./my-score \
  --name "My Score" --audio-mode none --json
```

## Start from GitHub

To work in an external editor or Codespaces, choose the official template for your audio mode and use **Use this template → Create a new repository** to copy its default branch. Initialize the new project, then run `npm run preview:score` to check the score and performer pages without audio. [Internal](https://github.com/xO-xN/PNDS-Template) · [External](https://github.com/xO-xN/PNDS-Template-External) · [None](https://github.com/xO-xN/PNDS-Template-None)

If you already created a Blank project in the App, use the [first template backup workflow](./app-tutorial.md#verify-an-official-template-repository-for-the-first-backup).

## App local versions and history

Save, browse or switch [project versions](./app-tutorial.md#project-versions-and-history) in the workspace.

## Prerequisites

The App includes an editor, Node and local Git. [Configure a model service](./app-tutorial.md#configuring-a-model-service) to use Discussion or Work. After changing SynthDef source, [compile the artifact](./reference/supercollider.md) with SuperCollider.

## 1. Creating and initialising a Project

The project's `docs/implementation.md` describes files and work rules. `AGENTS.md` points to installed contracts. The root [README](./readme-guide.md) introduces the performance. Blank supplies the identity, input, view, recording and preview foundations.

## 2. The authoring and iteration workflow

1. Set the goal in [Discussion and Work](./app-tutorial.md#discussion-and-work), then make the changes in Work.
2. Integrate documents from [Creation resources](./app-tutorial.md#creation-resources) or adopt [modules and shared packages](./app-tutorial.md#add-modules-and-shared-packages) as needed.
3. [Save and test](./app-tutorial.md#drafts-saved-files-and-running-content), then save a project version. [Record a handoff](./app-tutorial.md#record-a-handoff-and-continue-externally) to continue externally.

### Adding an optional hub through chat

See [hub](./modules/hub.md) for integration and dependencies.

### Selecting the work's connection protocol

Ordinary touch participation uses HTTP. Set up [trusted HTTPS](./reference/https.md) when browser APIs require a secure context. See [native media](./reference/native-media.md) for native device input.

### Wire External master volume

Authors and agents reserve `/pnds/v1/master/gain` for the PNDS Host and give the work's parameters their own OSC addresses. Register the volume handler on the same UDP listener as the work at `PNDS_OSC_TARGET`. Validate one float32 linear gain in `[0.0, 1.0]` and apply it with a short ramp to every channel of the work's mix bus. A gain of `0.0` mutes the bus. Set the single project OSC target in the App. During rehearsal, exercise the work's messages, the bottom-bar fader and `⌘M` to verify the wiring. [Protocol and SuperCollider example](./reference/osc.md#external-master-volume-v1)

## 3. Dress rehearsal self-check

Start the saved project with [live testing](./app-tutorial.md#real-time-testing-and-performer-windows). Compile edited SynthDefs and confirm they are loaded. Record each operator's entry, first action and observable result in the project's `docs/implementation.md`. Exercise the main App monitor and creation test QR as the work requires, and check projection and sound.

For works that use the performance QR, open the full performer URL on a phone, follow the project's own admission flow and verify the effect of a real action. When delivering a `.pnds`, repeat these checks from the installed project. [QR codes](./modules/qr.md) · [Browser participation protocol](./reference/browser-participation.md)

## 4. Packaging and publishing

Choose **Generate .pnds** in the workspace project menu, confirm the saved version and select the output. See the [bundle contract](./reference/pnds-bundle.md).

The terminal command uses the same packer on saved files. It defaults to a sibling `<name>-<version>.pnds`. Use `--output` to choose a path outside the project and `--overwrite` to replace an existing bundle. The JSON result includes the actual path and SHA-256.

```sh
"/Applications/PNDS.app/Contents/MacOS/pnds" pack ./my-score \
  --output ./dist/my-score.pnds --json
```

## Discuss, edit and check independently

The workspace provides [temporary preview](./app-tutorial.md#change-proposals-and-temporary-preview) and [saved-copy runtime checks](./app-tutorial.md#controlled-saved-copy-checks).

## Default performer input

Blank wires single-point mouse and multitouch input after performer admission. Use the common live and playback entry for work effects and state. See the project's `docs/implementation.md` and the [recording protocol](./reference/performance-recording.md).
