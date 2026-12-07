import { create } from 'zustand'
import i18n from '@/i18n/config'
import type {
  InstalledBundleIdentity,
  Manifest,
  ProjectFolder,
} from '@/lib/tauri-bindings'
import { projectCards, type BundleIdentities } from '@/lib/project-cards'
import { masterWithUngroupedOrder, sameMemberSet } from '@/lib/drag-reorder'
import { upsertDisplayName } from '@/lib/display-names'
import { updatePreferences } from '@/lib/preferences'

export interface CurrentProject {
  path: string
  manifest: Manifest
}

export type PreflightStatus = 'idle' | 'checking' | 'ready' | 'error'

/** Identity is per request, even when successive checks use the same path. */
export interface PreflightRequest {
  readonly path: string
}

/**
 * v1.1.2 T7 (spec issue #11): reserved id of the default Utilities folder
 * seeded from the bundled example projects. Its membership can be edited,
 * but it is pinned to the bottom of the folder area (v1.2.0) and never
 * renamed or deleted.
 */
export const UTILITIES_FOLDER_ID = 'utilities'

/**
 * Each project list retains its 30-entry addition cap. Folder count is
 * unlimited (#153); over-limit legacy project lists still load untouched.
 */
export const PROJECT_LIMIT_PER_DIRECTORY = 30

/** True for folders the sidebar must keep as-is (no rename, no delete). */
export function isProtectedFolder(id: string): boolean {
  return id === UTILITIES_FOLDER_ID
}

/** Deleted user folders return to Home; a saved Utilities id is never a destination. */
export function previousUserFolderId(
  folders: ProjectFolder[],
  id: string | null
): string | null {
  return id !== null &&
    !isProtectedFolder(id) &&
    folders.some(folder => folder.id === id)
    ? id
    : null
}

/**
 * A fresh folder id — a crypto UUID with a timestamp fallback. Shared by
 * `createFolder` and the setlist import's rebuilt folder (#63) so every
 * folder identity comes from the same generator.
 */
export function newFolderId(): string {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `folder-${Date.now()}-${Math.random().toString(36).slice(2)}`
}

/**
 * v1.1.2 T6: what ⌘R is currently renaming (spec issue #10) — the selected
 * project card, or the drilled-in folder when nothing is selected.
 */
export type RenameTarget =
  | { kind: 'project'; path: string }
  | { kind: 'folder'; id: string }

interface ProjectState {
  /** Project that passed preflight and is ready to start (starting is task-2). */
  currentProject: CurrentProject | null
  /**
   * The project history master list (persisted as Recent Projects). The
   * v1.2.0 trust gate was removed (spec issue #15): opening a path adds it
   * here directly, with no confirmation step.
   */
  recentProjectPaths: string[]
  /**
   * v1.1.2: one-level performance folders (set lists). Membership only —
   * `recentProjectPaths` stays the master list, so deleting a folder merely
   * returns its projects to the ungrouped section (spec issue #4).
   */
  projectFolders: ProjectFolder[]
  /** Path whose preflight is in flight (drives the entry highlight). */
  pendingPreflightPath: string | null
  bundleIdentities: BundleIdentities
  bundleVersionChoices: Record<string, string | undefined>
  rememberBundleIdentities: (bundles: InstalledBundleIdentity[]) => void
  chooseBundleVersion: (cardKey: string, path: string | null) => string | null
  /** Owns selection and settings seeding until the whole flow settles. */
  activePreflight: PreflightRequest | null
  /**
   * v1.2.3 (#39): the last path whose preflight FAILED. The selection
   * (white pill) stays on the failed card — the error shows on the card —
   * because selection is free and must not bounce off a bad project.
   * Cleared by the next preflight of any project.
   */
  failedPreflightPath: string | null
  /**
   * v1.2.3 (#39): last preflight error per project path — the card-level
   * error state. Cleared for a path by its next successful preflight.
   */
  preflightErrors: Record<string, string>
  /**
   * v1.1.2 T3: the folder the sidebar is drilled into, null at the top
   * level. Session-memory view state — never persisted (spec issue #4).
   */
  activeFolderId: string | null
  /** Session-only return destination for the independent Utilities view. */
  lastUserFolderId: string | null
  /**
   * v1.1.2 T6: user-chosen display name per project path (spec issue #10).
   * Absent entry = derived path-basename name. Persisted in preferences.
   */
  projectDisplayNames: Record<string, string>
  /**
   * v1.2.0 (issue #16): manifest-declared name per project path, learned on
   * every successful preflight and restored from preferences. The listings
   * show it (user overrides still win) so a bundle install reads as its
   * manifest name, not its `<id>-<version>` directory.
   */
  manifestProjectNames: Record<string, string>
  /** Card currently in inline rename; drives the sidebar's edit state. */
  renameTarget: RenameTarget | null
  /**
   * v1.3.2 (user report after #75): the app-bundled utility tools this
   * launch resolved (paths from the backend registry — see
   * utilities-folder.ts). They are app content, not user data: position,
   * Utilities membership and history presence are immutable from the UI,
   * enforced by the structural actions below. Not persisted — the roots
   * move between builds, so every launch re-resolves the set before any
   * user gesture can realistically reach the guards.
   */
  utilityPaths: string[]
  /** Records this launch's utility tool paths (see `utilityPaths`). */
  setUtilityPaths: (paths: string[]) => void
  preflightStatus: PreflightStatus
  preflightError: string | null
  /**
   * v1.2.1 (issue #26): adds a history entry, refused (false) when the
   * landing directory is at `PROJECT_LIMIT_PER_DIRECTORY` — the drilled-in
   * folder on an import, the ungrouped top level otherwise. Reopening a
   * known path is never refused. Refusals leave the state and the
   * persisted index untouched; the caller surfaces the reason.
   */
  addRecentProject: (path: string, fileInActiveFolder?: boolean) => boolean
  /** Completed creations are registered first in Home, even if its manual-addition cap is full. */
  registerCreatedProject: (path: string, name: string) => void
  removeRecentProject: (path: string) => void
  /** Empties the history; folder memberships go with it (folders stay). */
  clearRecentProjects: () => void
  /** Drills the sidebar into a folder, or back to the top level (null). */
  setActiveFolderId: (id: string | null) => void
  /** Restores display-name overrides from persisted preferences (launch). */
  setProjectDisplayNames: (names: Record<string, string>) => void
  /** Restores the learned manifest names from persisted preferences (launch). */
  setManifestProjectNames: (names: Record<string, string>) => void
  /**
   * Sets one override and persists it. An empty name removes the entry —
   * the card falls back to the path-basename name (spec issue #10: 空串回退).
   */
  setProjectDisplayName: (path: string, name: string) => void
  setRenameTarget: (target: RenameTarget | null) => void
  /**
   * Bulk restore from persisted preferences at launch — the one index
   * mutation that must NOT write back. Every structural action below
   * persists the index as part of its commit; this is their
   * non-persisting counterpart for boot.
   */
  restoreProjectIndex: (paths: string[], folders: ProjectFolder[]) => void
  /**
   * v1.3.2 (issue #76): wholesale index rebuild that persists — the seam
   * the v1.4.0 setlist import (spec #57) calls once per import.
   * `restoreProjectIndex` is its non-persisting boot counterpart; feeding
   * an import through per-item `addRecentProject` instead would hit the
   * per-directory cap mid-batch and strand a half-persisted index.
   *
   * Batch-vs-cap policy (decided here, v1.3.2): a replace is a load, not
   * an addition — directories (and the folder area) may land over
   * `PROJECT_LIMIT_PER_DIRECTORY` exactly like
   * over-limit legacy data (v1.2.1): loaded as-is, further additions
   * refused. Nothing can reject the batch midway, so an import is
   * all-or-nothing by construction.
   *
   * App content rides through (v1.3.2 immutability guards): this
   * launch's utility paths stay in the history, the Utilities folder
   * survives with its members (bottom-pinned), and tool paths take no
   * display-name override from `names`. `names`, when given, is the
   * complete new override map (whole-value replace); absent keeps the
   * current overrides. An open project that leaves the new index closes
   * with it — the same semantics as `removeRecentProject`.
   *
   * set.json keying (pre-decision for the v1.4.0 format, do not
   * relitigate): the exchange format keys entries by manifest identity
   * (`id` + `version`), never by absolute path — `.pnds` installs land
   * under each machine's own data directory, so path keys cannot survive
   * a machine change. The importing machine resolves identities to its
   * local install paths before calling; `paths` here are always local.
   */
  replaceProjectIndex: (
    paths: string[],
    folders: ProjectFolder[],
    names?: Record<string, string>
  ) => void
  /**
   * Bulk folder replace that persists like any structural commit — the
   * Utilities seeding flow (issue #18) seeds and bottom-pins through it.
   * Launch restore goes through `restoreProjectIndex` instead.
   */
  setProjectFolders: (folders: ProjectFolder[]) => void
  /**
   * Creates an unlimited user grouping and returns its id for inline naming.
   * Existing project counts remain subject to PROJECT_LIMIT_PER_DIRECTORY.
   */
  createFolder: (name: string) => string
  /** true when the rename applied (false: protected or duplicate). */
  renameFolder: (id: string, name: string) => boolean
  /** Deletes the grouping; member projects return to ungrouped. */
  deleteFolder: (id: string) => void
  /**
   * v1.5.0 (#124): sets a folder's self-written intro (文件夹自述) and
   * persists it with the index like every structural commit. Protected
   * folders keep no intro — the guard is a no-op, so their README area
   * stays the empty state with no edit entry. Text that is blank after
   * trimming clears the field back to the empty state.
   */
  setFolderIntro: (id: string, intro: string) => void
  /**
   * Moves a path into a folder (appended last), out of any other folder.
   * v1.2.1 (issue #26): joining a folder already holding
   * `PROJECT_LIMIT_PER_DIRECTORY` members is refused (false) — unless the
   * path is already a member (a no-op re-file). Removals and folder
   * deletions that leave a directory over-limit are tolerated: only
   * additions are capped.
   */
  moveProjectToFolder: (folderId: string, path: string) => boolean
  /** Returns a path to the ungrouped section. */
  removeProjectFromFolder: (folderId: string, path: string) => boolean
  /**
   * v1.1.2 T4: applies a drag-reorder of the visible list (computed by the
   * drag-reorder pure helpers). Inside a folder it replaces that folder's
   * member order; at the top level the master list is remapped so folder
   * members keep their slots. A set that is not the current visible list is
   * ignored.
   */
  applyVisibleReorder: (newVisiblePaths: string[]) => void
  /**
   * v1.1.2 T5: applies a drag-reorder of the folder cards (their ids in the
   * new order). An id set that is not the current folder set is ignored.
   */
  applyFolderReorder: (orderedFolderIds: string[]) => void
  startPreflight: (path: string) => PreflightRequest
  preflightSucceeded: (request: PreflightRequest, manifest: Manifest) => boolean
  preflightFailed: (request: PreflightRequest, message: string) => void
  finishPreflight: (request: PreflightRequest) => void
  clearProject: () => void
}

/** Cancel pending work without discarding a previously prepared selection. */
function cancelledPreflightState(state: ProjectState) {
  return {
    activePreflight: null,
    pendingPreflightPath: null,
    ...(state.preflightStatus === 'checking'
      ? {
          preflightStatus: state.currentProject
            ? ('ready' as const)
            : ('idle' as const),
          preflightError: null,
        }
      : {}),
  }
}

/** Drops only the affected members. Empty folders stay. */
function withoutFolderMembers(
  folders: ProjectFolder[],
  paths: readonly string[]
): ProjectFolder[] {
  const removed = new Set(paths)
  return folders.map(folder =>
    folder.projectPaths.some(path => removed.has(path))
      ? {
          ...folder,
          projectPaths: folder.projectPaths.filter(path => !removed.has(path)),
        }
      : folder
  )
}

/**
 * The Utilities folder is pinned to the bottom of the folder area
 * (v1.2.0): a drag may compute any order — including below it — the
 * commit always settles it last, so a bottom drop lands just above it.
 */
function pinProtectedBottom(folders: ProjectFolder[]): ProjectFolder[] {
  const pinned = folders.filter(folder => isProtectedFolder(folder.id))
  if (pinned.length === 0) return folders
  return [...folders.filter(folder => !isProtectedFolder(folder.id)), ...pinned]
}

/**
 * Projects visible at the sidebar's Home level: history entries that are
 * not in any folder, in master-list order (v1.2.2 user feedback on #29:
 * Home lists ungrouped only — the flat all-projects variant was rolled
 * back; the same count is the #26 import-cap measure).
 */
export function ungroupedProjectPaths(
  recentProjectPaths: string[],
  folders: ProjectFolder[]
): string[] {
  const grouped = new Set(folders.flatMap(folder => folder.projectPaths))
  return recentProjectPaths.filter(path => !grouped.has(path))
}

/**
 * v1.1.2 T3: projects visible in the current view (spec issue #4: 可见列
 * 表与序号派生). Home shows the ungrouped projects in master order (a
 * folder's members are its own view); a folder view shows that folder's
 * members in their set order. Both card ordinals and Cmd+1..9 follow
 * the resulting visible card order.
 */
export function visibleProjectPaths(
  recentProjectPaths: string[],
  folders: ProjectFolder[],
  activeFolderId: string | null
): string[] {
  if (activeFolderId !== null) {
    const folder = folders.find(folder => folder.id === activeFolderId)
    return folder ? folder.projectPaths : []
  }
  return ungroupedProjectPaths(recentProjectPaths, folders)
}

export function visibleProjectCards(
  state: Pick<
    ProjectState,
    | 'recentProjectPaths'
    | 'projectFolders'
    | 'bundleIdentities'
    | 'bundleVersionChoices'
  >,
  folderId: string | null
) {
  return projectCards(
    visibleProjectPaths(
      state.recentProjectPaths,
      state.projectFolders,
      folderId
    ),
    state.bundleIdentities,
    state.bundleVersionChoices,
    folderId
  )
}

/** The same move plan supplies both the drag preview and the persisted order. */
export function planProjectCardMove(
  state: Pick<
    ProjectState,
    | 'recentProjectPaths'
    | 'projectFolders'
    | 'bundleIdentities'
    | 'bundleVersionChoices'
    | 'utilityPaths'
  >,
  path: string,
  targetId: string | null,
  sourceId = state.projectFolders.find(folder =>
    folder.projectPaths.includes(path)
  )?.id ?? null
) {
  if (state.utilityPaths.includes(path) !== (targetId === UTILITIES_FOLDER_ID))
    return null
  const target = state.projectFolders.find(folder => folder.id === targetId)
  if (targetId !== null && !target) return null
  const card = visibleProjectCards(state, sourceId).find(candidate =>
    candidate.members.includes(path)
  )
  if (!card) return null

  const targetCards = visibleProjectCards(state, targetId)
  if (sourceId === targetId) {
    return {
      recentProjectPaths: state.recentProjectPaths,
      projectFolders: state.projectFolders,
      ordinal:
        targetCards.findIndex(candidate => candidate.key === card.key) + 1,
    }
  }
  const merged =
    card.bundleId === null
      ? undefined
      : targetCards.find(candidate => candidate.bundleId === card.bundleId)
  if (!merged && targetCards.length >= PROJECT_LIMIT_PER_DIRECTORY) return null

  const insert = (paths: string[]) => {
    const anchor = merged?.members.at(-1)
    const destination = anchor ? paths.indexOf(anchor) + 1 : paths.length
    return [
      ...paths.slice(0, destination),
      ...card.members,
      ...paths.slice(destination),
    ]
  }
  const projectFolders = withoutFolderMembers(
    state.projectFolders,
    card.members
  ).map(folder =>
    folder.id === targetId
      ? { ...folder, projectPaths: insert(folder.projectPaths) }
      : folder
  )
  let recentProjectPaths = state.recentProjectPaths
  if (targetId === null && merged) {
    // The destination's card keeps its place even when an incoming version
    // originally preceded it in the history master list.
    recentProjectPaths = masterWithUngroupedOrder(
      state.recentProjectPaths,
      projectFolders,
      insert(
        ungroupedProjectPaths(state.recentProjectPaths, state.projectFolders)
      )
    )
  }
  const moved = { ...state, recentProjectPaths, projectFolders }
  const ordinal =
    visibleProjectCards(moved, targetId).findIndex(candidate =>
      candidate.members.includes(path)
    ) + 1
  return { recentProjectPaths, projectFolders, ordinal }
}

/**
 * v1.2.2 (user feedback): display names the switch owns. The Home segment
 * and the protected Utilities folder localize at display time, so both
 * their current- and fallback-locale labels are reserved — a folder named
 * "Home" could not be told apart from the segment.
 */
function reservedFolderNames(): Set<string> {
  const fallback =
    typeof i18n.options.fallbackLng === 'string'
      ? i18n.options.fallbackLng
      : 'en'
  const names = new Set<string>()
  for (const key of ['sidebar.unfiled', 'sidebar.utilitiesFolder']) {
    names.add(i18n.t(key).trim())
    names.add(i18n.t(key, { lng: fallback }).trim())
  }
  return names
}

/** True when `name` (trimmed) belongs to another folder, or to one of the
 * switch's own display names. */
function folderNameClashes(
  name: string,
  folders: ProjectFolder[],
  excludeId?: string
): boolean {
  const trimmed = name.trim()
  if (reservedFolderNames().has(trimmed)) return true
  return folders.some(
    folder => folder.id !== excludeId && folder.name.trim() === trimmed
  )
}

/** v1.2.2 (user feedback): a folder name no other folder holds — the
 * creation default gets " 2", " 3"… suffixes until it is free (trimmed
 * comparison, reserved names included). */
function uniqueFolderName(base: string, folders: ProjectFolder[]): string {
  if (!folderNameClashes(base, folders)) return base
  for (let i = 2; ; i++) {
    const candidate = `${base} ${i}`
    if (!folderNameClashes(candidate, folders)) return candidate
  }
}

/** Content equality for the small persisted slices — guards and repeat
 * commits produce new references with unchanged contents, and those must
 * not write. */
function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

/**
 * v1.2.3 (#39): the one selected-path chain — the in-flight preflight, the
 * current project, then the last FAILED selection (a failed selection
 * keeps its pill; selection is free even onto a bad project). The
 * sidebar's pill, reveal-scroll and resize re-measure all read this.
 */
export const selectSelectedPath = (state: ProjectState): string | null =>
  state.pendingPreflightPath ??
  state.currentProject?.path ??
  state.failedPreflightPath ??
  null

/**
 * v1.5.0 (#124): the folder the sidebar is drilled into, as a named
 * selector — the find returns the same folder reference across unrelated
 * store changes, so the subscription stays quiet. The main area's README
 * routing reads this; the sidebar/folder-switch derive the same shape in
 * render from values they already subscribe to.
 */
export function useActiveFolder(): ProjectFolder | null {
  return useProjectStore(state =>
    state.activeFolderId === null
      ? null
      : (state.projectFolders.find(
          folder => folder.id === state.activeFolderId
        ) ?? null)
  )
}

/**
 * Structural actions persist the app-side project index as part of their
 * commit — history, folder membership and display-name overrides always
 * save together (v1.1.2; the names slice joined in v1.3.2, issue #76, so
 * a wholesale replace commits one snapshot), so no caller can forget the
 * save. No-op guards (protected folders, ignored drag sets) settle as
 * "unchanged" and write nothing.
 */
function persistIndexIfChanged(
  before: Pick<
    ProjectState,
    'recentProjectPaths' | 'projectFolders' | 'projectDisplayNames'
  >,
  after: Pick<
    ProjectState,
    'recentProjectPaths' | 'projectFolders' | 'projectDisplayNames'
  >
): void {
  if (sameJson(before, after)) return
  void updatePreferences({
    recentProjects: after.recentProjectPaths,
    projectFolders: after.projectFolders,
    projectDisplayNames: after.projectDisplayNames,
  })
}

/**
 * The same content-guarded commit for a single name map — the learned
 * manifest names and the display-name overrides (v1.3.2, issue #76: the
 * three hand-rolled sameJson tails folded into one helper). Guards and
 * repeat commits produce unchanged maps and must not write.
 */
function persistNameMapIfChanged(
  before: Pick<ProjectState, 'manifestProjectNames' | 'projectDisplayNames'>,
  after: Pick<ProjectState, 'manifestProjectNames' | 'projectDisplayNames'>,
  key: 'manifestProjectNames' | 'projectDisplayNames'
): void {
  if (sameJson(before[key], after[key])) return
  void updatePreferences(
    key === 'manifestProjectNames'
      ? { projectManifestNames: after.manifestProjectNames }
      : { projectDisplayNames: after.projectDisplayNames }
  )
}

export const useProjectStore = create<ProjectState>()((set, get) => ({
  currentProject: null,
  recentProjectPaths: [],
  projectFolders: [],
  pendingPreflightPath: null,
  activePreflight: null,
  failedPreflightPath: null,
  preflightErrors: {},
  activeFolderId: null,
  lastUserFolderId: null,
  projectDisplayNames: {},
  manifestProjectNames: {},
  bundleIdentities: {},
  bundleVersionChoices: {},
  rememberBundleIdentities: bundles =>
    set(state =>
      bundles.length
        ? {
            bundleIdentities: {
              ...state.bundleIdentities,
              ...Object.fromEntries(
                bundles.map(bundle => [bundle.path, bundle])
              ),
            },
          }
        : {}
    ),
  chooseBundleVersion: (cardKey, path) => {
    const state = get()
    const card = visibleProjectCards(state, state.activeFolderId).find(
      candidate => candidate.key === cardKey
    )
    if (!card || (path !== null && !card.members.includes(path))) return null
    set({
      bundleVersionChoices: {
        ...state.bundleVersionChoices,
        [cardKey]: path ?? undefined,
      },
    })
    return path ?? card.defaultPath
  },
  renameTarget: null,
  utilityPaths: [],
  setUtilityPaths: paths => set({ utilityPaths: paths }),
  preflightStatus: 'idle',
  preflightError: null,

  addRecentProject: (path, fileInActiveFolder = false) => {
    const before = get()
    if (before.recentProjectPaths.includes(path)) return true
    const landing = before.projectFolders.find(
      folder => folder.id === before.activeFolderId
    )
    const cards = visibleProjectCards(before, landing?.id ?? null)
    const identity = before.bundleIdentities[path]
    if (
      cards.length >= PROJECT_LIMIT_PER_DIRECTORY &&
      !cards.some(card => card.bundleId === identity?.id)
    ) {
      return false
    }
    set({
      recentProjectPaths: [...before.recentProjectPaths, path],
      ...(fileInActiveFolder && landing
        ? {
            projectFolders: before.projectFolders.map(folder =>
              folder === landing
                ? { ...folder, projectPaths: [...folder.projectPaths, path] }
                : folder
            ),
          }
        : {}),
    })
    persistIndexIfChanged(before, get())
    return true
  },

  registerCreatedProject: (path, name) => {
    const before = get()
    if (before.utilityPaths.includes(path)) return
    const index = {
      recentProjectPaths: [
        path,
        ...before.recentProjectPaths.filter(other => other !== path),
      ],
      projectFolders: withoutFolderMembers(before.projectFolders, [path]),
      manifestProjectNames: { ...before.manifestProjectNames, [path]: name },
    }
    set({
      ...index,
      activeFolderId: null,
      lastUserFolderId: null,
      ...cancelledPreflightState(before),
    })
    if (
      sameJson(
        {
          recentProjectPaths: before.recentProjectPaths,
          projectFolders: before.projectFolders,
          manifestProjectNames: before.manifestProjectNames,
        },
        index
      )
    )
      return
    void updatePreferences({
      recentProjects: index.recentProjectPaths,
      projectFolders: index.projectFolders,
      projectManifestNames: index.manifestProjectNames,
    })
  },

  removeRecentProject: path => {
    const before = get()
    // v1.3.2 (user report after #75): the bundled utility tools are app
    // content — their history entries never leave through the ✕ (stale
    // root copies are exempt: they are not this launch's tool paths).
    if (before.utilityPaths.includes(path)) return
    set(state => ({
      ...(state.activePreflight?.path === path
        ? cancelledPreflightState(state)
        : {}),
      recentProjectPaths: state.recentProjectPaths.filter(p => p !== path),
      bundleIdentities: Object.fromEntries(
        Object.entries(state.bundleIdentities).filter(
          ([installedPath]) => installedPath !== path
        )
      ),
      bundleVersionChoices: Object.fromEntries(
        Object.entries(state.bundleVersionChoices).filter(
          ([, selectedPath]) => selectedPath !== path
        )
      ),
      // Removing the app-side index also drops folder membership — the
      // on-disk project is untouched (spec issue #4: 删除语义).
      projectFolders: withoutFolderMembers(state.projectFolders, [path]),
      currentProject:
        state.currentProject?.path === path ? null : state.currentProject,
      ...(state.currentProject?.path === path
        ? { preflightStatus: 'idle' as const, preflightError: null }
        : {}),
      // v1.4.0 (user report after #63): the ✕ now also covers failed and
      // mid-check cards, so a removal takes the card's transient
      // selection state with it — a stale failed-selection pill, error
      // entry (and the Welcome error page with it) must not outlive the
      // card they belonged to.
      ...(state.pendingPreflightPath === path
        ? { pendingPreflightPath: null }
        : {}),
      ...(state.failedPreflightPath === path
        ? {
            failedPreflightPath: null,
            preflightStatus: 'idle' as const,
            preflightError: null,
          }
        : {}),
      preflightErrors: (() => {
        const { [path]: _removed, ...remaining } = state.preflightErrors
        return remaining
      })(),
    }))
    persistIndexIfChanged(before, get())
  },

  clearRecentProjects: () => {
    const before = get()
    set(state => ({
      ...(state.activePreflight &&
      !state.utilityPaths.includes(state.activePreflight.path)
        ? cancelledPreflightState(state)
        : {}),
      // User data clears; the bundled utility tools are app content and
      // stay listed (and members of Utilities) through a clear-all.
      recentProjectPaths: state.recentProjectPaths.filter(path =>
        state.utilityPaths.includes(path)
      ),
      bundleVersionChoices: {},
      projectFolders: state.projectFolders.map(folder => ({
        ...folder,
        projectPaths: folder.projectPaths.filter(path =>
          state.utilityPaths.includes(path)
        ),
      })),
      currentProject:
        state.currentProject !== null &&
        !state.utilityPaths.includes(state.currentProject.path)
          ? null
          : state.currentProject,
      ...(state.currentProject !== null &&
      !state.utilityPaths.includes(state.currentProject.path)
        ? { preflightStatus: 'idle' as const, preflightError: null }
        : {}),
    }))
    persistIndexIfChanged(before, get())
  },

  setActiveFolderId: id =>
    set(state =>
      state.activeFolderId === id
        ? {}
        : {
            activeFolderId: id,
            lastUserFolderId:
              id === UTILITIES_FOLDER_ID ? state.activeFolderId : id,
            ...cancelledPreflightState(state),
          }
    ),

  setProjectDisplayNames: names => set({ projectDisplayNames: names }),

  setManifestProjectNames: names => set({ manifestProjectNames: names }),

  setProjectDisplayName: (path, name) => {
    const before = get()
    // v1.3.2 (user report after #75): bundled tools keep the names the app
    // ships (learned from their manifests) — no user override.
    if (before.utilityPaths.includes(path)) return
    set(state => ({
      projectDisplayNames: upsertDisplayName(
        state.projectDisplayNames,
        path,
        name
      ),
    }))
    persistNameMapIfChanged(before, get(), 'projectDisplayNames')
  },

  setRenameTarget: target => set({ renameTarget: target }),

  restoreProjectIndex: (paths, folders) =>
    set({
      recentProjectPaths: paths,
      // v1.5.0 (#124): pre-v1.5.0 persisted folders carry no intro, and
      // the wire form of "never written" is null (Rust Option) — both
      // normalize to undefined, the empty state the UI keys on. The bulk
      // restore stays non-persisting, so this migration never writes.
      projectFolders: folders.map(folder => ({
        ...folder,
        intro: folder.intro ?? undefined,
      })),
    }),

  replaceProjectIndex: (paths, folders, names) => {
    const before = get()
    // App content rides through a wholesale replace: this launch's tools
    // re-append to the history (a foreign setlist cannot contain them)
    // and the Utilities folder survives with its members, bottom-pinned —
    // the same immutability every other structural action enforces. An
    // incoming folder claiming the reserved id is dropped: the identity
    // belongs to the app's own Utilities folder alone.
    const utilities = before.projectFolders.find(folder =>
      isProtectedFolder(folder.id)
    )
    const incoming = folders.filter(folder => !isProtectedFolder(folder.id))
    const keptTools = before.utilityPaths.filter(tool => !paths.includes(tool))
    const nextPaths = [...paths, ...keptTools]
    // Tools keep the names the app ships (learned from their manifests) —
    // an import never overrides them.
    const namesWithoutTools =
      names === undefined
        ? undefined
        : Object.fromEntries(
            Object.entries(names).filter(
              ([path]) => !before.utilityPaths.includes(path)
            )
          )
    set({
      ...(before.activePreflight &&
      !nextPaths.includes(before.activePreflight.path)
        ? cancelledPreflightState(before)
        : {}),
      recentProjectPaths: nextPaths,
      projectFolders: utilities ? [...incoming, utilities] : incoming,
      // The open project closes with its index entry — the same semantics
      // as removeRecentProject/clearRecentProjects, so a replace cannot
      // leave a project open but de-indexed.
      currentProject:
        before.currentProject && nextPaths.includes(before.currentProject.path)
          ? before.currentProject
          : null,
      ...(before.currentProject &&
      !nextPaths.includes(before.currentProject.path)
        ? { preflightStatus: 'idle' as const, preflightError: null }
        : {}),
      ...(namesWithoutTools !== undefined
        ? { projectDisplayNames: namesWithoutTools }
        : {}),
    })
    persistIndexIfChanged(before, get())
  },

  setProjectFolders: folders => {
    const before = get()
    set({ projectFolders: folders })
    persistIndexIfChanged(before, get())
  },

  createFolder: name => {
    const before = get()
    const id = newFolderId()
    // v1.2.2 (user feedback): the fresh folder never shares a name —
    // repeat creations pick up " 2", " 3"… instead of colliding.
    const uniqueName = uniqueFolderName(name, before.projectFolders)
    set(state => ({
      // New folders open at the TOP of the folder area (v1.2.0: they used
      // to append below the bottom-pinned Utilities folder).
      projectFolders: [
        { id, name: uniqueName, projectPaths: [] },
        ...state.projectFolders,
      ],
    }))
    persistIndexIfChanged(before, get())
    return id
  },

  renameFolder: (id, name) => {
    const before = get()
    // Protected folders keep their name (v1.1.2 T7), and v1.2.2 (user
    // feedback) so must uniqueness: a rename onto another folder's name
    // is refused — the switch segments could not be told apart. Both
    // guards make every entry point (inline commit, ⌘R, Edit menu) a
    // no-op; the boolean lets the inline path explain the refusal.
    if (
      isProtectedFolder(id) ||
      folderNameClashes(name, before.projectFolders, id)
    ) {
      return false
    }
    set(state => ({
      projectFolders: state.projectFolders.map(folder =>
        folder.id === id ? { ...folder, name } : folder
      ),
    }))
    persistIndexIfChanged(before, get())
    return true
  },

  deleteFolder: id => {
    const before = get()
    set(state => ({
      // Protected folders are never deleted; membership edits are the
      // only structural lever on them (v1.1.2 T7).
      projectFolders: isProtectedFolder(id)
        ? state.projectFolders
        : state.projectFolders.filter(folder => folder.id !== id),
      // Deleting the folder the sidebar is drilled into exits to the top.
      activeFolderId: state.activeFolderId === id ? null : state.activeFolderId,
    }))
    persistIndexIfChanged(before, get())
  },

  setFolderIntro: (id, intro) => {
    const before = get()
    if (isProtectedFolder(id)) return
    set(state => ({
      projectFolders: state.projectFolders.map(folder =>
        folder.id === id
          ? // The raw text is stored as typed (WYSIWYG); only the blank
            // check trims — an all-whitespace save clears the field.
            { ...folder, intro: intro.trim() === '' ? undefined : intro }
          : folder
      ),
    }))
    persistIndexIfChanged(before, get())
  },

  moveProjectToFolder: (folderId, path) => {
    const before = get()
    const move = planProjectCardMove(before, path, folderId)
    if (!move) return false
    set({
      recentProjectPaths: move.recentProjectPaths,
      projectFolders: move.projectFolders,
    })
    persistIndexIfChanged(before, get())
    return true
  },

  removeProjectFromFolder: (folderId, path) => {
    const before = get()
    const move = planProjectCardMove(before, path, null, folderId)
    if (!move) return false
    set({
      recentProjectPaths: move.recentProjectPaths,
      projectFolders: move.projectFolders,
    })
    persistIndexIfChanged(before, get())
    return true
  },

  applyVisibleReorder: newVisiblePaths => {
    const before = get()
    const { activeFolderId, projectFolders, recentProjectPaths } = before
    if (activeFolderId === UTILITIES_FOLDER_ID) return
    const cards = visibleProjectCards(before, activeFolderId)
    if (
      !sameMemberSet(
        cards.map(card => card.path),
        newVisiblePaths
      )
    )
      return
    const byPath = new Map(cards.map(card => [card.path, card.members]))
    const reordered = newVisiblePaths.flatMap(path => byPath.get(path) ?? [])
    if (activeFolderId === null) {
      set({
        recentProjectPaths: masterWithUngroupedOrder(
          recentProjectPaths,
          projectFolders,
          reordered
        ),
      })
    } else {
      set({
        projectFolders: projectFolders.map(folder =>
          folder.id === activeFolderId
            ? { ...folder, projectPaths: reordered }
            : folder
        ),
      })
    }
    persistIndexIfChanged(before, get())
  },

  applyFolderReorder: orderedFolderIds => {
    const before = get()
    set(state => {
      if (
        !sameMemberSet(
          state.projectFolders.map(folder => folder.id),
          orderedFolderIds
        )
      ) {
        return {}
      }
      const byId = new Map(
        state.projectFolders.map(folder => [folder.id, folder] as const)
      )
      const reordered = orderedFolderIds
        .map(id => byId.get(id))
        .filter((folder): folder is ProjectFolder => folder !== undefined)
      return { projectFolders: pinProtectedBottom(reordered) }
    })
    persistIndexIfChanged(before, get())
  },

  startPreflight: path => {
    const request = { path }
    set({
      activePreflight: request,
      pendingPreflightPath: path,
      preflightStatus: 'checking',
      preflightError: null,
      failedPreflightPath: null,
    })
    return request
  },

  preflightSucceeded: (request, manifest) => {
    const before = get()
    const { path } = request
    if (
      before.activePreflight !== request ||
      !before.recentProjectPaths.includes(path)
    )
      return false
    // v1.2.3 (#39): a pass clears the card's error state.
    const { [path]: _, ...clearedPreflightErrors } = before.preflightErrors
    set(state => ({
      currentProject: { path, manifest },
      preflightStatus: 'ready',
      preflightError: null,
      failedPreflightPath: null,
      preflightErrors: clearedPreflightErrors,
      // v1.2.0 (issue #16): learn the manifest-declared name so every
      // listing shows it, not just the selected project. Persisted when
      // the learn actually changed something (a reopen of a known name
      // saves nothing).
      manifestProjectNames: upsertDisplayName(
        state.manifestProjectNames,
        path,
        manifest.name
      ),
    }))
    persistNameMapIfChanged(before, get(), 'manifestProjectNames')
    return true
  },

  preflightFailed: (request, message) =>
    set(state => {
      const { path } = request
      if (
        state.activePreflight !== request ||
        !state.recentProjectPaths.includes(path)
      )
        return {}
      return {
        preflightStatus: 'error',
        preflightError: message,
        currentProject: null,
        // v1.2.3 (#39): the selection stays on the failed card and the
        // error shows on it — selection is free even onto a bad project.
        failedPreflightPath: path,
        preflightErrors: { ...state.preflightErrors, [path]: message },
      }
    }),

  finishPreflight: request =>
    set(state =>
      state.activePreflight === request ? cancelledPreflightState(state) : {}
    ),

  clearProject: () =>
    set({
      activePreflight: null,
      pendingPreflightPath: null,
      currentProject: null,
      preflightStatus: 'idle',
      preflightError: null,
      failedPreflightPath: null,
    }),
}))
