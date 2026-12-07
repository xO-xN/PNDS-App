import { create } from 'zustand'
import type {
  ProjectionInvitation,
  ProjectionVenuePhase,
} from '@/lib/projection-state'

/**
 * v1.5.0 (#130): the projection window's EXISTENCE as the main window
 * knows it — driven exclusively by the ProjectionWindowEvent
 * (Rust-observed destruction, opener-announced creation; see
 * lib/events.ts). The projection button switches from opening the window to
 * toggling its content while this is true; ⌘⏎ rides it for enablement. The gate STATE itself
 * is session-scoped and lives in the session store's snapshot mirror —
 * this store owns the window fact and the active venue navigation.
 */
interface ProjectionState {
  /** True while the venue screen's window exists. */
  windowExists: boolean
  known: boolean
  venue: {
    sourceKey: string
    run: string
    connected: boolean
    phase: ProjectionVenuePhase
  } | null
  invitation: (ProjectionInvitation & { sourceKey: string }) | null
  setWindowExists: (exists: boolean) => void
}

export const useProjectionStore = create<ProjectionState>()(set => ({
  windowExists: false,
  known: false,
  venue: null,
  invitation: null,
  setWindowExists: exists =>
    set({
      windowExists: exists,
      known: true,
      ...(exists ? {} : { venue: null, invitation: null }),
    }),
}))
