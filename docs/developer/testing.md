# Testing

Testing patterns for Rust and TypeScript, with focus on Tauri-specific mocking.

## Running Tests

```bash
npm run check:all      # All tests and checks
npm run test           # TypeScript tests (watch mode)
npm run test:run       # TypeScript tests (single run)
npm run rust:test      # Rust tests
```

To verify the Nameless Nightmare performance entries in an isolated macOS
AppShell with the real Host, supply the source project or an installable bundle.
The fixture clicks the main monitor, opens the public QR and uses a fresh browser
to change the same layer through the advertised entry.

```sh
PNDS_APP_SHELL_NAMELESS="/path/to/Nameless Nightmare-0.1.1.pnds" node scripts/verify-native-app-shell.mjs
```

## Test timing

Run one timing command at a time from a fixed checkout. Keep the same machine,
toolchain and test concurrency across samples. The baseline reuses Cargo build
artifacts across three runs and uses four Rust test threads by default.
Set `RUST_TEST_THREADS` explicitly to reproduce a different baseline.

The Rust test profile optimizes the `sha2` package for the real file hashing in
snapshot and shared library tests. Published application builds use the release
profile.

```sh
npm run test:timing
npm run test:timing -- --group process --runs 3
npm run test:timing -- --group ports --runs 3
npm run test:timing -- --group webkit --runs 3
```

The baseline runs the configured Vitest suite and the Rust workspace suite.
The process group runs real controlled checks, the blank score runtime and
the installed CLI tests. The ports group runs the existing reservation,
handoff and conflicting-listener tests. The WebKit group runs the real macOS
AppShell and Project Media verifiers. It needs an active desktop and runs
separately from the normal checks.

The command prints the path to a JSON report alongside the command logs and
fixture events from Rust and Node. Cargo build time, Rust harness time and
Vitest wall time are reported separately. Fixture timestamps use a monotonic
clock within each process. Vitest worker totals and fixture spans can overlap.
Use their counts, medians and longest observations to locate the slow paths,
then compare wall time and test counts between runs. The blank Monitor fixture
records assertion time and the time it takes Node to exit after its assertions.
For WebKit, compare build time with the bootstrap, readiness, cleanup and event
loop spans produced by the App process.

The report records the checked-out commit, a working-tree status fingerprint,
the Node and Cargo versions and the configured Rust thread count. Restricted
loopback access or missing toolchain prerequisites show up as blocked runs.
Only successful runs with test or native acceptance evidence contribute to
the wall-time summary. Keep the raw logs when a sample fails.

## TypeScript Testing

Uses **Vitest** + **@testing-library/react**. Configuration in `vitest.config.ts` (jsdom environment, tests colocated under `src/`).

### Test File Location

Place tests next to the code they test:

```
src/components/ui/Button.tsx
src/components/ui/Button.test.tsx
```

### What src/test/setup.ts Provides

`vitest.config.ts` loads `src/test/setup.ts` for every test file. It contains two kinds of setup.

When a suite leaves a Radix dialog mounted, unmount it and await one real timer
turn during cleanup before jsdom tears down its realm. Radix restores focus on
a zero-delay timer; letting it escape teardown can dispatch a new realm's
`CustomEvent` to an old element. See `src/App.test.tsx`.

**jsdom polyfills and globals** — jsdom lacks the layout and pointer APIs the UI stack assumes:

- Pointer-capture stubs (`hasPointerCapture` / `setPointerCapture` / `releasePointerCapture`) that Radix Select relies on
- `scrollIntoView` and `scrollTo` no-ops (no scroll layout in jsdom)
- A `window.matchMedia` mock
- A test `__APP_VERSION__` global
- An `afterEach` that resets `document.body.style.pointerEvents`, which Radix modal layers set while open and an abrupt cleanup can leave behind

**Global Tauri mocks** — so no test performs real IPC:

- `@tauri-apps/api/event` (`listen` resolves a no-op unlisten) and `@tauri-apps/api/webviewWindow` (`onDragDropEvent`)
- `@tauri-apps/plugin-updater`, `plugin-dialog` (cancelled by default), `plugin-clipboard-manager`, and `plugin-log`
- One global `vi.mock('@/lib/tauri-bindings')` stubbing every typed command with a default resolved value, plus `unwrapResult`:

```typescript
// src/test/setup.ts (excerpt)
vi.mock('@/lib/tauri-bindings', () => ({
  commands: {
    loadPreferences: vi
      .fn()
      .mockResolvedValue({ status: 'ok', data: { theme: 'system' } }),
    savePreferences: vi.fn().mockResolvedValue({ status: 'ok', data: null }),
    sendNativeNotification: vi
      .fn()
      .mockResolvedValue({ status: 'ok', data: null }),
    preflightProject: vi.fn().mockResolvedValue({
      status: 'error',
      error: 'preflightProject not mocked',
    }),
    getSessionState: vi.fn().mockResolvedValue({
      status: 'ok',
      data: {
        /* idle session snapshot */
      },
    }),
    stopProject: vi.fn().mockResolvedValue({ status: 'ok', data: null }),
    // ...one default per command
  },
  unwrapResult: vi.fn((result: { status: string; data?: unknown }) => {
    if (result.status === 'ok') return result.data
    throw result
  }),
}))
```

Note `preflightProject`: commands whose default would silently satisfy an assertion are mocked to an explicit error, so a test that forgot to set up its data fails loudly.

### Overriding Command Mocks Per Test

Test files do not re-mock the module — they override the global stub where needed. Import `commands`, type it with `vi.mocked`, and set the value the test means (see `src/components/shell/AppShell.test.tsx` and `src/lib/preferences.test.ts`):

```typescript
import { vi } from 'vitest'
import { commands } from '@/lib/tauri-bindings'

beforeEach(() => {
  vi.clearAllMocks() // clears call history; keeps the setup.ts implementations
})

test('restores projects from saved preferences', async () => {
  vi.mocked(commands.loadPreferences).mockResolvedValueOnce({
    status: 'ok',
    data: {
      theme: 'system',
      language: null,
      outputDevice: null,
      oscTargets: {},
      recentProjects: ['/Users/test/Inarticulate III'],
    },
  })

  render(<AppShell />)
  await screen.findByTestId('project-entry')
})
```

For load-modify-write flows, `src/lib/preferences.test.ts` swaps both preferences commands for a tiny in-memory disk via `mockImplementation`, so the save queue's cycles are observable through what survives on "disk".

Successful audio-preview fixtures must also provide successful status replies.
Await the first status request before asserting steady playback; otherwise a
later poll can consume the default error stub and make the result depend on
how quickly the test reaches its assertions.

### Test Wrapper for Providers

`render` from `@/test/test-utils` wraps components in the i18n provider and a mock theme provider, and exposes geometry helpers like `mockBoundingClientRect` and `mockOffsets`. There is no query-client wrapper — the app has no query-cache layer; tests mock `@/lib/tauri-bindings` as described above.

Usage:

```typescript
import { render } from '@/test/test-utils'

test('component renders', () => {
  render(<MyComponent />)
})
```

### Query Scope and Input Events

Scope role queries to the active artwork, dialog, or other known surface with
`within(surface)`. Whole-workbench queries repeatedly compute jsdom styles;
label queries are preferable for already-labelled inputs. Keep visibility and
interaction assertions at their original seams. For workflows about switching
or saving documents, `user.paste(text)` can enter a complete name through a real
input event; keep individual keystrokes when keyboard delivery is the behavior
under test.

### Testing Zustand Stores

The stores in `src/store/` (project, session, settings, window, keyboard, updater) are plain Zustand stores — tests seed state with `setState`, call actions through `getState()`, and assert on `getState()` (see `src/store/settings-store.test.ts`):

```typescript
import { useSettingsStore } from '@/store/settings-store'

beforeEach(() => {
  useSettingsStore.setState({ settingsOpen: false, focusSection: null })
})

test('openSettings records the section to reveal', () => {
  useSettingsStore.getState().openSettings('about')

  expect(useSettingsStore.getState().settingsOpen).toBe(true)
  expect(useSettingsStore.getState().focusSection).toBe('about')
})
```

### Testing Pointer-Drag Geometry (e.g. Sidebar Reorder)

jsdom has no layout and no hit-testing, so pointer dragging cannot be simulated end-to-end. Since v1.3.2 (issue #75) the work splits across three modules — test each at its own seam:

- All drop/yield decisions — midpoint halves, insertion index, per-card yield offsets, static hit-testing — are pure functions in `src/lib/drag-reorder.ts`, unit-tested with plain numbers.
- The gesture machine (press slack activation, clone transform, edge auto-scroll, scroll re-anchoring, post-commit transition suppression) is `src/hooks/use-card-drag.ts`. It consumes only injected geometry: its tests (`src/hooks/use-card-drag.test.tsx`) pass a numeric `CardDragAdapter` and a scroll container whose `scrollTop`/`scrollHeight` are pinned via `Object.defineProperty` — no `getBoundingClientRect` pinning, no rect math in the machine.
- The host (Sidebar) measures the DOM through `src/components/shell/sidebar-drag-adapter.ts` and commits through store actions. Its end-to-end drag tests still pin the rects the adapter derives geometry from via `mockBoundingClientRect` (`src/test/test-utils.tsx`) and fire pointer events with explicit coordinates. The drag "feel" remains a manual acceptance step.

### Testing Imperative Indicator Pills

The pill engine (`src/hooks/use-indicator-pill.ts`, v1.3.2 issue #78) is scheduling-only: its tests inject spy configs, fire `resize` on `window`, and drive a stubbed `document.fonts.ready`. The shared geometry writes read `offsetLeft`/`offsetTop`/`offsetWidth`/`offsetHeight`, which the test DOM leaves at 0 — pin them with `mockOffsets` (`src/test/test-utils.tsx`), which covers both axis pairs. End-to-end pill behavior (slide, snap, hide) stays covered by the Sidebar tests asserting the `card-selection-pill` testid (the folder dropdown has replaced segmented folder pills).

### Testing Development Watch Isolation

`src/lib/dev-watch.test.mjs` loads the repository's Vite watch configuration and
replays the captured `docs/prototypes/pnds-ui-prototype.html` edit in a temporary
fixture. It uses Vite's actual watcher and HTML HMR path in middleware mode,
with HTTP/WebSocket listeners disabled and dependency discovery disabled. It
asserts that documentation is not watched and produces no extra full-reload
notification. Edits to all three real app entries provide positive controls;
disabling all hot updates cannot satisfy the test. The fixture contains no real
project, Node score server or audio process.

## Rust Testing

For real CLI fixtures, wait for the fixture's HTTP listen callbacks before
actively polling its ports. Startup preflight briefly binds those same ports;
an early probe can connect to that temporary listener and disturb the check.
The fixture-only readiness marker in `src-tauri/tests/controlled_cli.rs` gates
polling but never replaces the actual health response, process ownership or
cleanup assertions. Transient socket errors remain under the original deadline.

For a model probe timeout, let the local server read the actual HTTP request
before pausing Tokio time. Keep the socket open and confirm the probe is pending
before advancing to the deadline and asserting the typed timeout.

### Local Node integration fixtures

The library's test-only `test_support::local_fixture` module owns the shared
fixture mechanics used by controlled checks, shared-library reads and bundle
execution. Its `FixturePorts` and the installed CLI fixture both use
`test_support::tcp_ranges::TcpPortReservation`. Each port acquires a real
nonblocking advisory file lease before binding an exclusive `0.0.0.0`
reservation listener. On Darwin, std's `TcpListener::bind` enables
`SO_REUSEADDR`, allowing wildcard/specific-address overlap. The test-only shared
helper therefore creates its listener with libc, explicitly disables
`SO_REUSEADDR` and `SO_REUSEPORT`, sets `FD_CLOEXEC` and owns the descriptor with
RAII throughout bind/listen setup. The exclusive wildcard bind rejects occupancy
on a single LAN IPv4 address as well as loopback. Only a busy lease or
`AddrInUse` advances to another candidate; other I/O failures remain visible
fixture errors.

Lease files live at the stable host/user path `/tmp/pnds-test-tcp-ports-<uid>`;
they do not depend on a fixture's HOME, temporary project or checkout. Never
unlink these files: replacing an inode could split ownership between processes.
A guard holds the open locked file until the complete fixture is dropped.
`release_for_start` releases only its listener so the real Node/CLI process can
bind; both library and `InstalledFixture` retain their guards through runtime
cleanup. Participating fixtures therefore remain distinct across test processes
and worktrees, including the listener-to-child handoff gap, without serializing
whole tests or reducing default suite concurrency.

Ports are selected by real binds outside the kernel's current automatic TCP
ranges (macOS default/high/low ranges, read without changing them), so unrelated
`:0` listeners and outbound client source ports do not reuse a handed-off server
number. Range-query failures remain Ports errors. Advisory leases coordinate
only participating fixtures: noncooperating software or a test using another
allocation path can still explicitly bind during handoff and is reported
normally. No failed runtime is replayed. Optional GUI browser/native runs still
coordinate their actual window and input ownership separately.

A completed proxy listener shutdown does not promise its automatic port number can
be rebound: an established outbound connection can now own that source port, and
a known pre-exec child can temporarily hold a CLOEXEC copy until exec. Exclusive
binds can reject the outbound owner; Darwin's reusable std listener can permit
that overlap instead. Neither bind policy is the listener-release contract. Client
Leave cleanup tests therefore keep the completed production ownership/transaction
assertions, fence managed spawn transitions and observe bounded TCP
`ConnectionRefused` with `wait_for_tcp_listener_release`. Reset remains unsettled;
a held listener still fails. This test-only observation creates no listening
probe, retries no runtime startup and changes neither shutdown deadlines nor
suite concurrency. Deterministic outbound-source and held-listener cases establish
those boundaries; they do not identify the historical full-suite failure's sole
cause. Tests intentionally proving a foreign port is occupied retain real binds.

The installed CLI fixture keeps its installed-resource/process/cancellation
protocol and all health/cleanup assertions. A real two-test-process regression
pauses both `InstalledFixture` instances after releasing their listeners and
checks that their active leases select disjoint ports; no Node or allocator mock
replaces this handoff. A separate owned single-LAN-address listener proves that
a loopback probe alone misses occupancy and the shared wildcard reservation
rejects it. Production port inspection and runtime retry policy are unchanged.

A file lease does not stop an in-flight fork from temporarily copying a live
listener, even when that descriptor is correctly CLOEXEC. Such a copy disappears
at exec, not when another thread drops the parent's listener. `FixturePorts` uses
the existing `children::with_managed_child_pids` spawn mutex only while releasing
its reservation listeners: an earlier managed `cmd.spawn` must finish exec first,
and a later fork cannot copy listeners already closed. The file leases remain
held. Host-entry drop/rebind tests use the same boundary around each original
single bind after a drop; they do not retry. Those closures must not call
`SupervisedChild` operations that re-enter the registry lock. Host entry binding only
queries lsof and creates threads, so it does not re-enter that lock.

The deterministic handoff regression pauses a real managed child in `pre_exec`
through an owned Unix control pipe. Listener release must stay blocked until the
parent allows exec; the original single rebind then succeeds while the executed
child is still alive. Pipe timeouts and an owned-child guard unblock and reap on
failure. This coordinates only the short descriptor handoff, keeps normal suite
parallelism, and does not change production CLOEXEC, Drop, shutdown deadlines or
child ownership. Failure-only listener/all-TCP/kernel-state snapshots remain
available; the temporary opt-in SDK libproc/dlopen instrumentation used for the
diagnosis is not part of the shipped test support.

Assertions about a fixture's own descriptor/PID topology run through
`run_isolated_test`: it executes the current test binary with an exact filter
and a single case-valued recursion guard. Sockets are created only after that
exec, so another parent-suite test cannot fork a copy while these assertions
run. The current test thread supplies the exact case name in both library and
CLI binaries; child output must prove one matched, passed, non-ignored case.
Zero filtered matches never count as success. The parent suite retains its
default concurrency. This applies to the controlled pre-exec handoff, own-PID
preflight and single-LAN-address topology cases; ordinary Node workflows keep
their real process and listener handoff paths.

When a test needs a foreign occupant rather than a child-owned service, keep the
original reservation sockets and move them with `FixturePorts::take_listeners`.
Do not release and rebind those ports: an in-flight fork may still hold a
CLOEXEC descriptor, and the production allocator does not honor fixture number
leases. Direct transfer has no unbound interval and retains each number lease.
The held fixture setup is separate from ordinary Node startup, which still uses
`release_for_start`. Legacy fixed-port tests drop every transferred socket at
the existing managed-spawn boundary before retrying their actual fixed-port run.
IPv6-only occupancy is established before releasing the IPv4 reservations.
The deterministic regression transfers live listeners while a real child is
paused before exec and confirms that the real production allocator chooses
other ports. It preserves default concurrency and the public HTTP, polling,
WebSocket, context-revocation and fixed-port assertions.

`OwnedNodeFixture` owns only a Node child directly spawned by a test. Its
`ready` method checks both real HTTP health responses and child exit; its loopback
client ignores proxies while the child's original environment stays intact.
Output goes to private temporary files, with bounded tails in failure diagnostics.
The default ready and graceful-stop deadlines remain five and three seconds.
`finish` reports a missed graceful-stop deadline even if fallback cleanup succeeds.
Drop provides a non-panicking cleanup fallback without replacing the original
assertion failure. Existing resource, page, health and port-release assertions
remain part of each test's workflow.

Controlled-check tests use a private `ControlledFixture` adapter and the same port
lease. Their real `run_controlled_check` / observed entry still owns processes,
health and cleanup. Original options, cancellation, progress/browser callbacks,
expected failures and elapsed-time assertions stay with each case. The adapter
does not pre-run a ready check, require Passed, or repair a deliberately failing
cleanup before its assertion. CLI and DNS fixtures retain their separate protocols.
Other adapters calling the real checker must retain `FixturePorts` in their fixture
through runtime cleanup; `release_for_start` releases listeners, not the number lease.

An invalid-health test that first boots a real audio fixture must allow that
independently scheduled process its normal startup budget, then assert that a
health response and the Health phase were actually observed. A tiny bootstrap
deadline can otherwise test an early audio timeout instead of the intended
health rejection under parallel load. Keep explicit timeout cases bounded
separately; the cold-bootstrap regression in controlled checks preserves every
invalid-target/error assertion without changing production deadlines.

Recording management/identity tests must control the score's capture clock instead
of assuming file validation and HTTP input finish inside a short real-time first
pass. The pass-management fixture wraps the unchanged shipped adapter in its own
Node child and reads a private monotonic clock file through that child's
`performance.now`; it advances the first pass to 100ms, then holds musical time
while deletion and overdub assertions run. Delayed HTTP delivery therefore cannot
silently move an identity assertion beyond the record's deliberate fixed duration.
Actual elapsed-time/cutoff tests retain their separate clock behavior and assertions.

Verify these changes with the default parallel `npm run check:all`; probe retries
within a deadline are normal observation, while replaying a whole failed test or
lowering global parallelism is not this fixture's acceptance strategy.

### Unit Tests

```rust
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_preferences_default() {
        let prefs = AppPreferences::default();
        assert_eq!(prefs.theme, "system");
    }
}
```

### Async Tests

```rust
#[tokio::test]
async fn test_async_operation() {
    let result = some_async_fn().await;
    assert!(result.is_ok());
}
```

### File Operation Tests

Use `tempfile` for tests that need file system access:

```rust
use tempfile::TempDir;

#[test]
fn test_file_operations() {
    let temp_dir = TempDir::new().unwrap();
    let file_path = temp_dir.path().join("test.json");

    // Test write
    std::fs::write(&file_path, "{}").unwrap();

    // Test read
    let content = std::fs::read_to_string(&file_path).unwrap();
    assert_eq!(content, "{}");
}
```

## Adding New Command Mocks

When adding new Tauri commands, add a default to the global stub in `src/test/setup.ts`:

```typescript
// src/test/setup.ts — inside the existing vi.mock('@/lib/tauri-bindings')
commands: {
  // ... existing mocks
  myNewCommand: vi.fn().mockResolvedValue({ status: 'ok', data: null }),
}
```

## Best Practices

| Do                                             | Don't                         |
| ---------------------------------------------- | ----------------------------- |
| Add command defaults to `src/test/setup.ts`    | Call real Tauri APIs in tests |
| Use `vi.mocked()` for type-safe mock overrides | Use untyped mock assertions   |
| Test user-visible behavior                     | Test implementation details   |
| Use `tempfile` for Rust file tests             | Write to real file system     |

## v1.6 cross-ticket acceptance

The approved seams remain user-driven creation/performance workflows, typed
commands, real temporary project files and controlled processes.
`CreationModules.test.tsx` exercises the actual workspace entry, cancellation,
version parameters, unsaved handoff protection, partial retry, read-only sources
and late replies. Rust `project::creation::modules_tests` validates the five
embedded file groups, source records, no-clobber and protected paths, external
versions, permission-induced partial failure, retry and a real bundle round trip.
`creation-module-assets.test.mjs` exercises frozen module exports and parses every
shipped JS file under Node; it does not certify physical phones or sound.

Real macOS and Apple Silicon/Intel release evidence belongs in
[#164 acceptance](../acceptance/164-v1.6.0-workflows.md). A sandbox listener EPERM
or compiler startup failure stays a failed check until an ordinary-terminal run
passes; tests are not skipped or weakened to turn it green.

## Native performance selection (#202)

`PerformanceSelection.test.tsx` builds the real menu and invokes its callback
through the Tauri menu boundary mock, then observes the actual AppShell/card and
preflight workflow. It covers active-folder order and both boundaries, monitor
identity/address and running-project preservation, editable focus, reveal
release, independent windows, slow/late preflights, confirmation ownership,
delayed native focus replies, creation scope and focus failures. Load and Close
use their real UI submit paths with controlled typed-command replies to verify
`commandPending` blocks selection before any backend lifecycle snapshot changes.
Menu-state tests verify mode/project-close and starting/stopping disablement.
The native Load item follows the actual button's confirmation and shared session
flow. Tests cover idle/error, editable focus, duplicate submission, replacement
without an early stop, unchanged running-card no-op, pending-change restart,
preflight/LAN/OSC/node gates, stale focus/selection/mode replies, and default
input Enter/projection accelerator preservation. A deferred Down focus reply
followed by Load must never submit the previous card; a pending preflight needs a
fresh Load after it settles, without an automatically queued start. An installed
menu regression holds a boundary-selection focus reply, rebuilds on a valid LAN
change, then settles the unchanged card. Load must work afterward without any
additional state change or manual menu rebuild, while still rejecting submission
during the outstanding selection request.

On macOS, `npm run native:selection:verify` builds an isolated opt-in Tauri
fixture from cached Cargo dependencies (`--offline`). A warm cache can be cloned
into a distinct writable target and supplied with
`npm run native:selection:verify -- --target-dir /private/tmp/pnds-native-target`.
The target must belong exclusively to this fixture run; never point it at an
App checkout's active target. The fixture briefly activates its own windows,
uses disposable WebView data and an ephemeral loopback guest page, then exits.
It starts no App dev server, audio/session process or score server and writes no
user projects. The default fresh target can take longer to compile.

The runner extracts the production WK hook verbatim, asserts its exact bytes,
and saves the full source, hook and generated-module SHA-256 values alongside
`native-results.json`, `native-route.log` and `cargo-build.log` in a temporary
`pnds-native-selection-*` directory. Its frontend imports the actual menu,
selection/preflight modules and the real `SessionActionButton`/session flow,
built with the same React Compiler preset. Only typed IPC result data and
project/runtime facts are fixtures; actual replacement authorization goes
through its rendered dialog. Own AppKit `NSEvent` instances reach `NSApplication.sendEvent`, with
active/key/event-window assertions, plus a direct `NSMenu.performKeyEquivalent`
positive control. This is native Tauri/Wry/Muda routing evidence, without
synthesizing OS input. A fixture-only observer forwards the original WK method
unchanged and counts fallback calls without duplicating production dispatch.

`CreationModeButton.test.tsx` drives the real confirmation control and holds the
ownership command reply. It verifies revocation before creation publication,
restoration after performance publication, the settling lock during the reply,
rejected overlap, cancellation, and failure reporting in both directions.

The original 44-case selection matrix covers both arrows with host body, editable and cross-origin
guest focus, ordinary and Function/NumericPad modifier flags, exactly one native
menu action per matching chord, both boundaries, independent business gates
under stale enabled items, and secondary-window ownership. Creation exclusion
uses real `enter()`/`leave()` transitions, with the verbatim production ownership
command registered in the fixture. Both arrows across all three focus surfaces
must reach original WK exactly once with no menu action in creation. Late stale
epoch grants cannot steal creation keys; late revocations cannot disable a real
return to performance. Missing/disabled items and disabled submenu parents,
Shift/Control/plain-Command variants and Option horizontal arrows must reach the
original WK route. Failed active/key ownership is reported separately;
a delivery mismatch is never retried. Both completion assertions and clean native
process exit are required. This check remains opt-in because it requires a
foreground macOS AppKit session; it is not a Cargo worker or jsdom test.

The additional 30-case Load matrix drives direct menu and window Return with host body,
input and cross-origin guest focus, Down then Load, real replacement confirmation,
unchanged/pending running cards, readiness/submission/overlay gates, real creation
and performance return, secondary windows and other modifiers. Missing/disabled
items keep their document key. Host/guest listeners observe actual document
keydown arrival: creation and secondary windows must receive exactly one
original Return key and have no start/stop/confirmation side effects even under
stale enabled native items. Shift/Control variants exercise all three focus
surfaces: exactly one original keyDown and no load/stop/confirmation. Their
missing/disabled equivalents keep the original native route. The exact chord
immediately following a modifier variant must still load through the same
installed menu item, without a rebuild or manual re-enable. Unlike the arrow route, Return can consult the native
menu after WK; a rejected native callback alone is not evidence of lost keys.
Preserve the actual document input and workflow, not a guessed original-route
call count. `--load-only` narrows this opt-in loop during diagnosis; the normal
command still runs both matrices.

The jsdom workflows described above exercise user workflows and typed commands;
they do not prove macOS accelerator delivery. Physical keystrokes in the complete
App, fullscreen, actual score-monitor identity/layout and runtime preservation
remain user-run native acceptance; use the checklist in
[keyboard-shortcuts.md](./keyboard-shortcuts.md#native-performance-selection-202).

## Native assistant UI acceptance (#232–#235)

Use the exact `.app` path for native UI automation when an installed PNDS and a
local test build share a bundle identifier. A bare `tauri dev` process may have
no bundle identifier and be absent from the controller's app inventory. The
single-instance plugin also prevents a packaged copy from replacing an active
development instance. Obtain explicit approval to quit when unsaved state is
unknown, then use a normal exit and preserve the user's data.

For a standalone local debug test, build frontend assets and the application,
rather than only bundling the development executable. With bundle dependencies
already prepared, the #233 run used `npm exec tauri -- build --debug --bundles app
--ci` and a temporary config that set `build.beforeBuildCommand` to `npm run build`
and disabled updater artifacts. The current debug entry exports TypeScript
bindings relative to `src-tauri`; launch this debug test executable from that
working directory. This is a test setup limitation, not proof that Finder
startup of a debug package works. Do not rebuild or replace an executable while
its instance is under test; see the running-signature diagnosis in
[external-apis.md](./external-apis.md#connection-verification).

For usage persistence, capture the completed reply's numeric fields and the
stopped reply's visible partial text through the UI before exit, then compare
after reopening the same project. Missing usage stays unknown and incomplete;
historical numbers are not the next call's context occupancy. User credential
entry remains a handoff. A real model may decline a synthetic long-output prompt;
use a bounded creative request and stop after visible output instead of treating
a short refusal as a cancellation test. The #233
[native evidence](../acceptance/evidence/233-native-stop-and-usage-2026-10-16.json)
records the exact observations and limitations.

## Static project diagnostics (#193)

Diagnostics are tested through public reports and the actual `pnds check`
executable on temporary project directories. App component tests use only the
typed native boundary for deterministic command timing; filesystem rules and
report parity are exercised in Rust. No developer server, network, installed
project, external compiler or actual sound is needed for these static checks.
Native macOS keyboard, theme and active-performance acceptance remains separate
and must be recorded against the built version.
