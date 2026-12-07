# State Management

Two-layer "onion" architecture for state management.

Mode handoff captures a backend runtime generation and prepares a separate file
identity. Its final commit checks that generation under the lifecycle lock.
`latestSnapshot` and `snapshotRevision` preserve incoming runtime facts: a late
command response must defer to newer events. Presentation/config resets leave
these facts and the command owner's `commandPending` latch intact. Handoff keeps
the monitor at one child/key and seeds applied configuration from runtime facts.
The shared bottom bar also keeps the mode button mounted; fullscreen no longer
keys the monitor. `appliedSampleRate` captures actual Internal spawn configuration,
while next-start device/rate remain preferences. Master gain derives its mode
from the ready runtime snapshot, independent of the selected card’s pending mode.

## Cold-start document opens

macOS may deliver `RunEvent::Opened` before Tauri setup. The managed bundle
queue exists at build time; typed event notifications must stay disabled until
`mount_events` registers their registry. Ignoring an emit Result cannot catch
the missing-registry panic. Enable notifications only after mounting, retaining
early paths for the frontend's initial drain.

`AppShell` restores the saved project index, names and Utilities before awaiting
`onOpenBundle` registration and draining the queue. An independent App-level
drain can import a project that a late preferences restore then erases; a
synchronous unsubscribe wrapper does not prove registration has finished.
Late restore/registration results check effect disposal and clean up listeners.
Utility initialization failures are logged without blocking document listeners.
`bundle-project.ts` serializes drain requests so separate native events cannot
install concurrently; one failed bundle reports its error and leaves the rest
of its batch processable. Opening selects and preflights without starting a
session, following [App behavior](./app-behavior.md).
Reopening an installed bundle reveals its existing folder when its card is
outside the current list; membership and the single Library entry are preserved.

Regression coverage lives in `commands/bundle.rs`, `App.bundle-opens.test.tsx`
and `bundle-project.test.ts`: initialization-before-event-mount, delayed Library
restore/listener registration, cleanup, ordered opens, failures and no auto Load.

## The Two Layers

Creation reading follows this same split: the workspace and recent paths live
in `creation-store`, while file selection, search, find and preview state live
in keyed components. Mode epochs and request ownership reject stale native
picker/command results. See [creation-workspace.md](./creation-workspace.md).

```
┌─────────────────────────────────────┐
│           useState                  │  ← Component UI State
│  ┌─────────────────────────────────┐│
│  │          Zustand                ││  ← Global UI State
│  └─────────────────────────────────┘│
└─────────────────────────────────────┘
```

There is no query/cache layer: every fetch is an on-mount effect (or a flow function) calling a typed command directly. If a future feature genuinely needs query caching and automatic refetching, introduce a query layer then, sized to that feature.

### Layer 1: Zustand (Global UI State)

Use for transient global state:

- Panel and dialog visibility (settings panel, close/quit confirms)
- Project selection, folders, and rename state
- Mirrors of Rust-owned state (session status, window fullscreen)
- UI modes and navigation

Persisted state (preferences, project index) does not need a query layer:
`src/lib/preferences.ts` owns the preference file (load + serialized
update queue), and `project-store`'s structural actions persist as part of
their commit (see [Persisting Store State](#persisting-store-state)).

The real stores (`src/store/`) use plain `create`, no middleware:

```typescript
import { create } from 'zustand'

interface KeyboardState {
  commandKeyPressed: boolean
  setCommandKeyPressed: (pressed: boolean) => void
}

export const useKeyboardStore = create<KeyboardState>()(set => ({
  commandKeyPressed: false,
  setCommandKeyPressed: pressed => set({ commandKeyPressed: pressed }),
}))
```

### Layer 2: useState (Component State)

Use for state that:

- Only affects UI presentation
- Is derived from props or global state
- Is tightly coupled to component lifecycle

```typescript
const [isDropdownOpen, setIsDropdownOpen] = useState(false)
const [windowWidth, setWindowWidth] = useState(window.innerWidth)
```

## Performance Patterns (Critical)

### The `getState()` Pattern

**Problem**: Subscribing to store data in callbacks causes render cascades.

**Solution**: Use `getState()` for callbacks and module-level flow functions that need current state. Real example from `src/store/window-store.ts` — the one close flow shared by the ⌘W menu item and the red traffic light reads the session status without subscribing to it:

```typescript
export async function requestClose(): Promise<void> {
  const { sessionStatus } = useSessionStore.getState()
  if (shouldConfirmClose(sessionStatus)) {
    useWindowStore.getState().setConfirmCloseOpen(true)
    return
  }
  await closeWindowWithFade()
}
```

The same pattern drives menu actions in `src/lib/menu.ts` (e.g. `useSettingsStore.getState().toggleSettings()`), event listeners in `AppShell.tsx`, and dialog handlers.

**When to use `getState()`:**

- In `useCallback` dependencies when you need current state but don't want re-renders
- In event handlers for accessing latest state without subscriptions
- In `useEffect` with empty deps when you need current state on mount only
- In async operations when state might change during execution

**Never in a render-path derivation.** The React Compiler memoizes any
computation whose dependencies it cannot see — a `getState()` call inside
render looks dependency-free to it, so it is computed ONCE and replayed
from the memo cache forever after. This froze the Load button at its
boot verdict (user report 2026-09-08: `const loadable = canStartNow()`
in `SessionActionButton`, where `canStartNow` read live stores via
`getState()`). The fix pattern lives in `src/lib/session-flow.ts`: the
gate inputs are subscribed in ONE hook (`useStartGateInputs()`), the
verdict derives from those subscribed values (`canStartNowFrom(inputs)`)
so the dependency is compiler-visible, and the zero-arg `getState()`
form remains only for event handlers and effects. Note the test-suite
gap: vitest compiles through `@vitejs/plugin-react`, the dev/build
pipelines through rolldown's babel — the two React Compiler outputs
differ, so a render-path `getState()` can pass every test and still
freeze in the real app.

### Navigation-Time Snapshots: The Accessor Pattern

**Problem**: Sometimes a value derived during render must be _frozen_ per
some navigation event (the monitor iframe URL's `?theme=` first-frame
parameter, #49) — a later change to the source value must not rewrite it
(retargeting the live iframe's `src` would reload the monitor page). That
means a `useMemo` whose dep list deliberately omits the reactive binding
and reads the store inside instead. But referencing
`useSettingsStore.getState()` during render trips the react-compiler
rule: any `use*`-named binding used as a value looks like a hook passed
around as a regular value.

**Solution**: export a plain accessor from the module owning the state
(the theme lives in `src/store/settings-store.ts`, the resolved language
in `src/i18n/config.ts`, #54):

```typescript
export function currentColorThemeSetting(): ColorTheme {
  return useSettingsStore.getState().colorThemeSetting
}
```

Then the memo's callback contains no reactive bindings, so exhaustive-deps
stays honest while the dep list expresses exactly when the snapshot
refreshes (`src/components/shell/MonitorView.tsx`):

```tsx
const iframeSrc = useMemo(() => {
  void reloadNonce // cache key only: each bump remounts the iframe
  return buildMonitorUrl(lanIp, monitorPort, {
    theme: currentColorThemeSetting(),
    lang: currentResolvedLanguage(),
  })
}, [lanIp, monitorPort, reloadNonce])
```

This is also the one sanctioned exception to "no manual `useMemo`" above:
the compiler memoizes for performance, but a _semantic_ freeze — a value
pinned until an explicit event re-snapshots it — needs the explicit dep
list. Don't reach for this shape for plain derived values; subscribe with
a selector instead.

### Store Subscription Optimization

```typescript
// ❌ BAD: Object destructuring subscribes to entire store
const { sessionStatus } = useSessionStore()

// ✅ GOOD: Selector only re-renders when this specific value changes
const sessionStatus = useSessionStore(state => state.sessionStatus)

// ✅ GOOD: Derived selector for minimal re-renders
const running = useSessionStore(state => state.sessionStatus === 'ready')
```

### CSS Visibility vs Conditional Rendering

For stateful UI that toggles visibility, keep the component mounted and hide it with CSS. Real example — `HoverSidebar` (`src/components/shell/HoverSidebar.tsx`) keeps the sidebar mounted so the slide/fade animates both ways:

```tsx
<div
  className={cn(
    'absolute bottom-3 left-3 top-3 z-50 transition-all duration-200 ease-out',
    sidebarVisible
      ? 'translate-x-0 opacity-100'
      : 'pointer-events-none -translate-x-5 opacity-0'
  )}
>
  <Sidebar variant="overlay" />
</div>
```

The component-side pattern (keep mounted, animate with CSS) is documented in [ui-patterns.md](./ui-patterns.md#visibility-with-css).

### React Compiler (Automatic Memoization)

This app uses React Compiler which automatically handles memoization. You do **not** need to manually add:

- `useMemo` for computed values
- `useCallback` for function references
- `React.memo` for components

**Note:** The `getState()` pattern is still critical - it avoids store subscriptions, not memoization.

## Store Boundaries

The real stores in `src/store/` and what belongs in each:

- **`project-store`** — project history, folders, selection, preflight state, rename target; structural actions persist the project index themselves
- **`creation-files-store`** — project file reads, versioned drafts, conflicts, renames and disk change prompts; one ownership reset and directory commit path, documented in [creation-workspace.md](./creation-workspace.md#project-file-ownership)
- **`session-store`** — mirror of the Rust SessionManager (status, volume, zoom) plus derived helpers (`shouldConfirmClose`, `isSessionBusy`)
- **`settings-store`** — in-app settings panel (open/section) and the General (language + theme, since the v1.4.0 Appearance fold)/Audio/Node selections
- **`window-store`** — mirror of Rust window state (fullscreen, traffic-light visibility) and the close/quit confirm dialogs
- **`keyboard-store`** — raw keyboard modifier state (⌘ held) and native selection reveal; the latter is transient, released through Meta-up/blur/pointer self-heal, and never persisted
- **`updater-store`** — the update failure dialog's open state + failure payload, plus the failure-dialog `UpdaterRenderer` pair (v1.4.0 #60; the lifecycle stays in `src/lib/updater.ts`)

Shared domain state goes in the matching store; anything component-local stays in `useState`.

### Performance Folder Browsing

`activeFolderId` and `lastUserFolderId` are transient view state. Entering
Utilities records the preceding user view; returning validates the remembered
id against the current user folders and falls back to Home after deletion.
Every entry, including Cmd folder cycling, passes through `setActiveFolderId`.
The detour never persists, changes the session or applies pending audio settings.
Opening a user project from Utilities returns before the existing addition-cap
check and membership commit; selecting a registered tool stays in Utilities.

Folder count is unlimited. Preserve the original arrays, ids, names, member
order and intro fields on restore; only legacy missing/null intros normalize to
undefined. Structural actions still use the shared preferences queue. The
in-memory disk test in `src/store/performance-folders.test.ts` overlaps structural
commits with unrelated settings and verifies a complete reload, including the
protected registry members and order.

## Project Preflight Ownership

`open-project.runPreflight` owns the complete selection flow for card clicks,
keyboard selection, directory opens and installed bundles. `project-store` issues
a fresh `PreflightRequest` object in `startPreflight(path)`; object identity, not
path equality, decides which request may commit. An A → B → A sequence therefore
has three owners. `pendingPreflightPath` is only the UI highlight; callers must
not set or clear it themselves.

Every asynchronous preflight, preference, LAN and running-session snapshot read
checks ownership before proceeding. The current request stays `checking` until
all applicable configuration reads settle, then commits the manifest selection,
audio mode and OSC input without further awaits. The Load gate cannot observe a
ready new project with the previous project's target. Only an accepted success
learns/persists its manifest name; stale success and failure cannot change the
selection, card errors, configuration or another request's pending highlight.

The store guards `preflightSucceeded` / `preflightFailed` too, and
`finishPreflight(request)` only settles its own request. Clearing selection,
changing folder view, or removing the pending path (including clear-history and
index replacement) invalidates it immediately. Re-adding a removed path cannot
revive the old request. Removing a pending card may keep a previously prepared
selection; its mode is retained during the idle session reset until the new
configuration commits. Folder navigation keeps its existing idle/live selection
policy. Outstanding IPC is allowed to finish; it has no permission to write.

Current preflight Result errors and rejected invokes both become readable card
errors and release the pending state. Preference-load failures keep the existing
default OSC fallback; LAN/snapshot read failures remain best-effort. A live
performance is never stopped or reset by selection. Reselecting its card reads
preferences first, then the running snapshot, and only the current request may
restore them. Tests in `src/lib/preflight-ownership.test.ts` defer each read to
exercise the actual shared flow, including same-path reuse and cancellation.

### LAN Choice and Running Session Facts

`session-store.lanIp` is the machine's next-start network choice, not a
running-session fact. It and `lanAddresses` survive `resetSession`;
opening another project must not overwrite the operator's choice with the
first enumerated address. `setLanAddresses` reconciles every refresh:
keep an available choice, otherwise auto-pick the list's first entry
(#147 user report: the pre-fix "require an explicit choice" rule left
every multi-network Mac on a dead-gray Load gate; the operator's
PERSISTED hand choice — preferences `lanIp`, seeded at boot — always
wins), and replace a no-longer-listed choice with the first current
address so a session never starts bound to a dead interface. Only a cold
restore with no known address list may seed the choice from a backend
snapshot. The running address remains in
`sessionLanIp` / `sessionHostAddress`, so health snapshots cannot undo a
pending LAN change or retarget the running monitor.

Rust filters recognized VPN tunnel interfaces when enumerating LAN
addresses. Do not infer interface purpose from a private IP range or the
default route: both physical LANs and VPNs can use private addresses, and
a VPN can own the default route while the venue LAN remains available.
The choice is in-memory; it does not configure macOS addresses or DHCP.

### Pending Session Changes

`session-store.pendingChanges` means the selected running project's next-start
settings need a Change/restart. In `session-flow`, restart and replacement capture
their submitted settings before any await, then resolve HTTPS consent under the
shared submit latch. Waiting/cancellation leaves both the draft and marker intact.
Once consent passes, the shared stop→start path clears the marker immediately
before dispatching Stop. Request logs describe intent, not a completed restart.

A ready→ready snapshot for the same non-null `sessionProjectPath` is a runtime
update, not a settings commit. While changes are pending it preserves both the
marker and draft `audioMode`; LAN selection and `oscTargetInput` already have
separate next-start ownership. Volume, entry/DNS state, health and projection
facts continue to follow Rust. Lifecycle changes and snapshots for a different
project clear the old marker and follow the existing config ownership rules.
Do not clear pending changes on every snapshot: focus/visibility catch-up can
arrive during a confirmation dialog and discard the operator's settings.

### Session Snapshot Acceptance

`src/lib/session-snapshot-acceptance.ts` owns the common choice between a command
reply and facts already accepted by this window. Its interface is `capture`,
`select` and `accept`: capture an opaque checkpoint immediately before dispatch;
select facts without publishing when a flow must validate them first; accept
rechecks synchronously at the final publication point. A superseded reply returns
`source: 'current'` without republishing that snapshot, advancing its revision or
restarting UI gates. A checkpoint belongs to its original acceptance instance.
Command Result errors and rejected promises retain each flow's existing handling.

The main window's `mainSessionFacts` uses `session-store.latestSnapshot` and
`snapshotRevision` as its only record. Events, mirror restores, startup and mode
replies, creation readiness confirmation and log reads share this clock.
`applySnapshot` remains the publication adapter and owns state projection,
pending settings and loading/monitor gates. UI resets retain the fact record.
Projection mirrors create an independent local record for their read-only view.
This is frontend arrival ordering, not a backend snapshot revision protocol.

Keep operation ownership in its flow: preflight request identity, mode epoch and
plan, workspace identity, log request, frontend `runId`, Rust `generation` and
canonical root are distinct checks. In particular, mode handoff selects and
validates facts again after its final await, before synchronously publishing and
committing the view. A reply's canonical root and generation remain paired with
its own snapshot; they must not be attached to another current project's facts.
If that final validation rejects a switch after the old workspace identity was
released, retire only the still-matching workspace reference; retain the mode,
new runtime facts and original error. The Zustand mode epoch guards the local
plan and menu callbacks. Mode commit reserves a separate Rust epoch and uses it
to restore performance keyboard ownership if entry is rejected after revocation.
A new main document invalidates that epoch. See
[native performance selection](./keyboard-shortcuts.md#native-performance-selection-202).
Readiness confirmation still requires the submitted generation and project, and
retains cold recovery when starting events were missed. Logs use the selected
facts rather than the body of a rejected old reply.

Reselecting the running card commits the preflight selection before accepting
the snapshot. Its separate `restoreSelectedRuntimeConfig(path)` store action
restores that card's audio/device configuration from the current trusted fact,
even when the reply was superseded. It checks both the selected path and fact
path, reuses pending-change rules and does not publish a fact, increment `runId`,
alter reveal gates, or overwrite next-start LAN/OSC choices.

Tests cross the acceptance interface and the actual flows: new runtime facts
while reselecting, accepted command replies interrupting older restores, mode
handoff facts changing during native awaits, unchanged pending configuration,
generation/workspace/log request ownership, and missed-starting-event recovery.

### Session Snapshot Mirrors

`src/lib/session-snapshot-mirror.ts` owns the session snapshot transport for both
window roots. Each mount calls `attachSessionSnapshotMirror` with either shared
`facts` (main window) or an `onSnapshot` adapter (projection, with its own local
acceptance record), and disposes its own instance on cleanup. The module subscribes through
`events.ts`, restores on mount, and catches up on visible `visibilitychange` and
the Rust native-focus signal (WKWebView does not reliably emit DOM focus when
returning from another desktop).

Only the latest requested restore may apply a response or report settlement.
If a newer fact was accepted while that request was pending, keep that snapshot,
discard the response, and perform a fresh read to confirm Rust's current state
after queued events. These are frontend request/event ordering guards, not a
backend snapshot revision protocol. Returned command errors and rejected promises
both log a warning and report failure; neither clears the existing mirror or
automatically retries. The next focus/visibility/poll request can recover.
Disposal is idempotent and suppresses pending responses and queued event/focus
callbacks, including before asynchronous unlisten completes.

The shared interface takes mutually exclusive `facts` / `onSnapshot`, optional
`onRestoreSettled(failed)`, and returns `restore` / `dispose`. Keep window policy
outside the module:

- Main accepts snapshots through `mainSessionFacts`, including the store's
  pending settings and animation gates, and calls `restore` every second only
  while starting. Failures retain the current store state.
- Projection keeps local read-only state, has no loading poll, and reveals once
  its first current restore settles. Both error forms reveal themed standby when
  no snapshot is available; a live snapshot received during the restore stays
  visible. Theme, locale, zoom and content transitions remain projection-owned.

Tests at this interface cover overlapping restores, event interruption and
follow-up reads, both error forms, disposal and independent instances. Root
integration tests additionally protect monitor identity through late responses,
projection failure/reveal behavior and the main loading poll.

## Persisting Store State

`src/lib/preferences.ts` is the only preferences writer: every field save
goes through `updatePreferences(patch)` (or `updateOscTarget` for the
per-project map), each a load-modify-write cycle inside one serialized
queue so overlapping updates never clobber each other.

Both writes resolve `true` only after Rust confirms the save, or `false` on
load/save failure. The queue logs failures and continues; returned errors and
IPC rejections never escape from fire-and-forget structural commits. Live state
is retained, and the failed patch is not automatically retried or merged into
the next save. Awaited callers must check the boolean before claiming persistence
(theme/language success logs do). See [Save Outcomes](./data-persistence.md#save-outcomes).

In `project-store.ts`, persistence is part of the commit — **structural
actions save the project index themselves** (`addRecentProject`,
`removeRecentProject`, folder lifecycle, membership moves, drag reorder
commits, `setProjectFolders`, `setProjectDisplayName`,
`preflightSucceeded`/`upsertManifestProjectNames` for the name maps,
`replaceProjectIndex` for wholesale rebuilds). Callers never pair a
mutation with a save; a missed save is no longer possible. No-op guards
(protected folders, ignored drag sets) and repeat commits write nothing.

Launch restore must never write back: it goes through the non-persisting
bulk setters (`restoreProjectIndex`, `setProjectDisplayNames`,
`setManifestProjectNames`) instead of the structural actions.

Wholesale rebuilds (the v1.4.0 setlist import seam, v1.3.2 issue #76) go
through `replaceProjectIndex`: one call rebuilds history, folders and
display-name overrides and persists a single snapshot. The batch
deliberately bypasses the per-directory caps — a replace is a load
(over-limit directories land as-is, exactly like legacy data), so an
import is all-or-nothing; further additions are capped again afterwards.
App content (this launch's utility tools, the Utilities folder) rides
through the replace. The set.json keying decision — manifest
`id` + `version`, never absolute paths — is recorded in the action's doc
comment and binds the v1.4.0 exchange format, pinned in
`src/lib/setlist.ts` (schema + serialize/parse) and
[setlist.md](./setlist.md); the export flow itself lives
in `src/lib/setlist-export.ts`.

## Adding a New Store

1. Create store file in `src/store/`, following the plain `create` pattern
   of the existing stores (`project-store.ts`, `session-store.ts`,
   `settings-store.ts`, `window-store.ts`, `keyboard-store.ts`)
2. Add a pattern entry for the new store to
   `.ast-grep/rules/zustand/no-destructure.yml` — see
   [writing-ast-grep-rules.md](./writing-ast-grep-rules.md) for the rule's
   current patterns and structure

### Performer QR state

Network popovers own their temporary QR request/image state. Performance and
Client read the held public listener; Creation reads the matching workspace's
ready performer URL and runtime generation. Native read-only encoding commands
validate the exact entry before and after encoding; the Creation command also
validates generation, including when a restart reuses the same URL. Closing or
invalidating the popover retires its request without changing a runtime, page or
public performance. Creation copy rechecks workspace/run ownership and never
falls back to the public waiting-room address. See
[network invitations](./network-invitations.md). The retained session QR commands
and snapshot fields no longer drive Monitor or projection overlays.

## 工程包版本选择

工程索引继续保存安装路径与文件夹顺序。打开 App 时从原生端读取受管安装目录里的清单身份，按当前列表和工程 ID 衍生卡片。可编辑文件夹及内置工具沿用路径身份。版本手选只保存在本次启动的 Zustand 状态，键为列表和工程 ID。加载、README、快捷键和歌单导出使用同一张卡片的待加载路径。运行中版本使用会话快照的实际路径。移动和排序将卡片展开为全部成员后一次更新索引。
