# Runtime Contract

The App starts the project, checks health, and releases managed resources at shutdown. Projects define their performance data and sound.

## 1. Participants and ownership

**Monitor** is the monitoring and conducting page in the Host's main window. **Performer** is the page musicians open on a device or in a creation test window. The [audience view](./browser-participation.md#client-projection) is the live picture for the venue.

The App owns Node, Internal scsynth, the audio device and the master stage. The project owns its two HTTP services, performance protocol, OSC sockets and audio nodes. Each releases its own resources. Runtime operations and App updates preserve project source and manifest files.

## 2. The fixed runtime

The App runs `<bundled-node> <scoreServer.entry> --audio-mode <mode>` with bundled Node.js 24.18.1 from `<project-root>/<scoreServer.workingDirectory>`. `--audio-mode` takes precedence over `manifest.audio.defaultMode`. Projects supply their dependencies. The App skips npm installation and `package.json#engines` checks.

## 3. Environment variables the App injects

| Variable                                               | When provided and value                                                                                                            |
| ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| `PNDS_HOST_IP`                                         | All modes. The manifest's `performerAddress` or the selected LAN IPv4 by default. The monitor uses the same address.               |
| `PNDS_OSC_TARGET`                                      | A dynamic `127.0.0.1:<port>` for Internal, the user's `host:port` for External, absent in None.                                    |
| `PNDS_AUDIO_OUTPUT_BUS` / `PNDS_AUDIO_OUTPUT_CHANNELS` | Internal only. First private bus and the project's declared channel count.                                                         |
| `PNDS_AUDIO_INPUT_CHANNELS`                            | Internal only. The number of inputs opened by the engine, or `0` when input is off.                                                |
| `PNDS_SHARED_LIBRARIES`                                | Exact-version JSON for declared App shared packages.                                                                               |
| `PNDS_RUNTIME_PORTS`                                   | [Listener assignment](./runtime-ports.md) when declared by the project.                                                            |
| `PNDS_PERFORMER_URL`                                   | Full performer root URL when the [trusted HTTPS entry](./browser-participation.md#full-performer-url-and-trusted-https) is active. |
| `PNDS_PARTICIPATION_RUN_ID`                            | The current run identity for a managed performance or test that declares native Client or Client projection support.               |

Each shared package entry is keyed by package name and supplies `version`, `kind` (`browser` or `node`), a verified absolute local `path` and optional `browserPath`. Node loads the absolute entry. ESM can use `pathToFileURL`. The project serves browser files on same-origin HTTP routes. Missing or corrupt exact versions fail startup. With no references, the App clears the inherited variable. See [shared packages](./structure.md#app-shared-packages).

For `telematic: true` with a configured App node name, hub URL and token, every audio mode receives `PNDS_NODE_ID`, `PNDS_HUB_URL`, `PNDS_HUB_TOKEN` and `PNDS_HUB_ROOM`. The four variables are supplied together. The room is `{manifest.id}_{group}` with groups 1–3, default 1, saved per project. Node and group changes apply at the next start. The token travels separately and stays out of logs. See [hub integration](../modules/hub.md).

## 4. HTTP and networking

The project provides separate performer and monitor HTTP services. Projects without `scoreServer.runtimePorts: 1` use the fixed `performerPort` and `monitorPort` in the manifest. A third-party port conflict fails startup.

### Runtime ports v1

See [listener handoff](./runtime-ports.md#runtime-ports-v1).

## 5. Health contract

The App checks the actual performer port at `GET http://127.0.0.1:<performerPort>/__pnds/health`. This example shows Internal with fixed ports.

```json
{
  "status": "ready",
  "projectId": "my-score",
  "audioMode": "internal",
  "audio": {
    "status": "ready",
    "target": "127.0.0.1:49328",
    "error": null
  },
  "scoreServer": {
    "performerPort": 6868,
    "monitorPort": 6869,
    "error": null
  }
}
```

- `status` is `starting | ready | error | stopping`. `audio.status` is `starting | ready | error | disabled`. None uses `disabled` and `target: null`. Both `error` fields accept a string or `null`.
- `projectId`, `audioMode`, OSC target and ports must match the current run. With [listener handoff](./runtime-ports.md), `scoreServer` also returns the current `runtimeRunId`.
- The App waits for `status: "ready"`. Startup timeout, invalid JSON, an explicit error or early process exit fails startup. Responses are limited to 256 KiB and redirects are rejected.
- A project may supply a [connected performer roster](./browser-participation.md#connected-performer-roster). Extension fields do not determine basic readiness.

### Runtime supervision

Once ready, the App checks project health every three seconds and Internal scsynth's OSC `/status` every five seconds. An error status, a non-null health error field from the current run or a managed process exit triggers cleanup and manual Retry. Three consecutive failed probes on either check raise a warning while the project continues. A valid reply clears that warning. External checks project health only. A successful probe does not establish audible output.

## 6. Audio modes

| Mode       | scsynth          | Project OSC target | App master volume         |
| ---------- | ---------------- | ------------------ | ------------------------- |
| `internal` | App starts it    | Dynamic loopback   | Local master stage        |
| `external` | User supplies it | User specified     | OSC to the project target |
| `none`     | None             | Absent             | Disabled                  |

Changes to mode, External target, input device, output device and sample rate apply at the next start.

## 7. Internal multichannel audio

The project writes to private buses. The App sends the first K available channels to separate hardware buses.

### 7.1 Terminology

`N` is `audio.outputChannels` (1–64, default 2), and `H` is the selected output device's channel count at the effective sample rate. `K = min(N, H)`. `P` is the selected output's first engine channel, `0` for a directly opened device. The engine opens an output span of `O = P + K` and `I` input channels. Its first private bus is `B = O + I`. With input off, `I = 0` and `B = K`. Internal startup fails if output is unavailable or the App cannot determine device capacity.

### 7.2 scsynth arguments

```text
-i I                              hardware input channels opened
-o O                              hardware output span
-S <App effective sample rate>     passed when input is off
-z <audio.scsynth.blockSize>
-a <audio.scsynth.audioBusChannels>
-u <dynamic UDP port>
-B 127.0.0.1
-U <App bundled UGen plugins>
-H <resolved device name>         one name, for a direct device or a session aggregate
```

The App sets the effective sample rate, defaulting to 48000 Hz. With input enabled, the App validates and applies that rate via CoreAudio before starting scsynth. It ignores legacy `audio.scsynth.sampleRate`. `audio.scsynth.audioBusChannels` must satisfy both the [manifest minimum](./manifest.md#conditionally-required-fields-for-internal-mode) and the current route's `B + N`. `-z` sets the scsynth synthesis block size. The CoreAudio device or another app sharing it controls the device IO buffer. See [audio and communication settings](../app-tutorial.md#3-audio-and-communication-settings).

### 7.3 Bus model

Hardware output buses are `0 .. O-1`, hardware input buses are `O .. B-1`, and private project buses are `B .. B+N-1`. The App maps private bus `B+i` to the selected device's output bus `P+i` for `0 ≤ i < K`. It discards the remaining project outputs. The project decides how to use hardware input.

When enabled, `SoundIn.ar(0)` reads the selected input device's first channel. With two active inputs from a device that also has two outputs, and two outputs routed to a separate device, `P = 2`, `O = 4`, `I = 2`, and `B = 6`. The App routes project buses 6 and 7 to hardware output buses 2 and 3.

### 7.4 App master stage

Create at least one project audio root group before reporting health ready. All project synths and subsequent groups descend from those groups. After health is ready, the App appends its master group to the scsynth root group so it reads after the project writes. Node IDs `2147480000..=2147483647` are reserved for the App.

### 7.5 Master gain

Internal sessions start at 100% (0 dB). Once the session is ready, master volume applies the same gain to all `K` bridged outputs. A setting of 80% is −6 dB, and 0% mutes the outputs. See [External master volume v1](./osc.md#external-master-volume-v1) for the External wiring.

### 7.6 Devices with too few channels

Startup still works when `H < N`. The App displays `Nch → Hch` and sends only the first `H` channels to hardware. The project keeps writing all `N` channels.

### 7.7 Internal Project obligations

- Load compiled `.scsyndef` files. See [SynthDef compilation](./supercollider.md).
- Send standard OSC to `PNDS_OSC_TARGET`. Set the synth's `out` to `PNDS_AUDIO_OUTPUT_BUS` and write `PNDS_AUDIO_OUTPUT_CHANNELS` contiguous channels. Standalone runs without a bus variable can use `out = 0`.
- Read `PNDS_AUDIO_INPUT_CHANNELS` before creating capture synths and use indices `0` through `I-1`. Use an input-free path when `I = 0`. A project that can use mono can declare `audio.inputChannels: 1`.
- Follow §7.4 when creating nodes. Release project-owned groups, synths, buffers and OSC sockets at shutdown.

### 7.8 Input devices and permission

When an Internal project declares a positive `audio.inputChannels` and the operator selects an input device, the App requests macOS microphone permission and opens the declared number of inputs. A shared input and output device opens directly. Separate devices use a session-owned CoreAudio aggregate with the output as the clock source and drift correction on the input. Startup fails if the requested channels, selected device, sample rate or permission are unavailable. The App stops a running session if the device disappears or the route changes.

## 8. Internal startup sequence

The App validates the project and device, starts scsynth, and waits for `/status`. It starts Node and waits for performer health. Once health is ready it loads the monitor and builds the master stage. A successful master stage is required for the run to become ready. Startup failure cleans up managed child processes.

## 9. External and None

External needs a valid `host:port` from the App's per-project preferences. `audio.standaloneTarget` is for independent runs. None still runs the project and monitor, with `audio.status: "disabled"`.

Once the External session is ready, the App's [master volume OSC](./osc.md#external-master-volume-v1) shares the project's applied `PNDS_OSC_TARGET`. The project health endpoint reports that target. The receiver handles the Host-reserved address `/pnds/v1/master/gain` on the same port. The App reports the local UDP send result. Verify the device level at the receiver. The App disables master volume in None sessions.

## 10. Monitor runtime

The monitor source URL is `http://<PNDS_HOST_IP>:<monitorPort>/`. The macOS App hosts a [native page](./native-media.md). Iframe previews must allow embedding. Project pages use standard browser APIs.

Window resize and fullscreen preserve the current document and connections. Handle standard resize events to update layout, drawing buffers and coordinate mapping. Explicit Refresh replaces the document and adds `?_r=<n>`. Ignore unknown query parameters. Project HTTP responses still control resource caching.

For keyboard, context menu and touch behavior, see [page interaction](./page-interaction.md).

## 11. Theme and locale push (the theme/locale bridge)

Theme and locale following are optional. Initial URL parameters are set at navigation. Later updates use `postMessage`. Apply the latest value idempotently and tolerate missing parameters. The main monitor, projection and creation performer test pages receive both messages. The native Client score also receives its local App palette when shown and when the local theme changes. Device browsers use project settings.

### Theme push

Read `?theme=<name>` for the initial value if needed. `palette` supplies the App's semantic colours.

```json
{
  "type": "pnds:theme",
  "version": 1,
  "theme": "pond",
  "palette": {
    "bg": "#eef0f8",
    "sidebar-bg": "#e2e5f3",
    "card": "#ffffff",
    "pill": "#e8ebf7",
    "accent": "#5a4ff3",
    "accent-hover": "#4a3fe0",
    "accent-foreground": "#ffffff",
    "text": "#171a2b",
    "text-secondary": "#5d6484",
    "danger": "#e11d48",
    "danger-hover": "#c2143c",
    "danger-foreground": "#ffffff",
    "warning": "#ffb020",
    "warning-hover": "#f0a20c",
    "warning-foreground": "#171a2b"
  }
}
```

See [theme following](../modules/theme-follow.md).

### Locale push

Read `?lang=<code>` for the initial value if needed. `locale` is the resolved language code, currently `en` or `zh-CN`.

```json
{
  "type": "pnds:locale",
  "version": 1,
  "locale": "zh-CN"
}
```

See [locale following](../modules/locale-follow.md).

## 12. Shutdown contract

On `SIGINT` or `SIGTERM`, the project stops accepting connections, closes HTTP, Socket.IO and OSC sockets, releases its synths, groups and buffers, and exits.

The App revokes performance forwarding and requests Node shutdown, forcing termination on timeout. It releases its master group, stops managed scsynth, and retires the session's aggregate device once scsynth exits. Startup and runtime failure also clean up the current run. If termination cannot be verified, the App retains ownership records and checks ownership before cleaning up remaining processes and idle aggregate devices at the next start.

## 13. Runtime compliance verification

With bundled Node, check startup and health in the declared modes. For Internal, check private buses and output channels. Resize should preserve the page and connections. Shutdown should release project resources.

### Optional creation-preview Host origin

See [Preview Host origin](./parameter-preview.md#optional-creation-preview-host-origin).

## 14. The projection-surface protocol (?surface=venue and the zoom-ownership handshake)

This protocol applies to projects without `clientProjection: 1`. The Host projection loads a separate monitor copy. The App owns zoom in the main window. The shared audience view uses its [readiness report](./browser-participation.md#client-projection) and the App owns its input and zoom.

### The surface parameter (?surface=venue)

The projection URL includes `?surface=venue` on load or refresh. Projects can use it to select a venue view. Missing or unknown values use the regular monitor view.

### The zoom-ownership handshake ({type:"pnds-projection", zoom:"page"})

```js
window.parent.postMessage({ type: 'pnds-projection', zoom: 'page' }, '*')
```

The App accepts matching declarations from the current projection page only. For that navigation the App returns zoom to 100% and the page handles zoom keys. The next navigation restores App zoom until the page declares ownership again.

## 15. The full performer URL and the external entry (#138 frozen contract)

See [Full performer URL](./browser-participation.md#full-performer-url-and-trusted-https).

### The variable and the capability declaration

See [Full performer URL](./browser-participation.md#full-performer-url-and-trusted-https).

### Project identity and the entry access context

See [Full performer URL](./browser-participation.md#full-performer-url-and-trusted-https).

### Claim tokens and origins

See [Full performer URL](./browser-participation.md#full-performer-url-and-trusted-https).

### Faults, retries and isolation (frozen by #141)

See [Full performer URL](./browser-participation.md#full-performer-url-and-trusted-https).

## 16. Performance DNS and the background daemon (#174)

See [Performance DNS](./dns.md).

### Mapping lifecycle

See [Performance DNS](./dns.md).

### Network boundary and scope of promises

See [Performance DNS](./dns.md).

## Optional temporary parameter preview (protocol 1)

See [Temporary parameter preview](./parameter-preview.md).

## Optional connected performer roster

See [Connected performer roster](./browser-participation.md#connected-performer-roster).

### App-owned performer QR

See [Connected performer roster](./browser-participation.md#connected-performer-roster).

## Optional performance recording adapter (protocol 1)

See [Performance recording and replay](./performance-recording.md).

## Direct project entry

See [Browser participation protocol](./browser-participation.md#direct-project-entry).

## Native Host monitor and creation performer media

See [Native pages and media](./native-media.md).
