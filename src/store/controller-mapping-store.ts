import { create } from 'zustand'
import { isTauri } from '@tauri-apps/api/core'
import { onControllerMapping, onWindowFocus } from '@/lib/events'
import { logger } from '@/lib/logger'
import { updatePreferences } from '@/lib/preferences'
import {
  commands,
  type ControllerMappingRange,
  type ControllerMappingSnapshot,
  type ControllerOscSettings,
  type Result,
} from '@/lib/tauri-bindings'

interface ControllerMappingState {
  snapshot: ControllerMappingSnapshot | null
  saveFailed: boolean
}

export const useControllerMappingStore = create<ControllerMappingState>(() => ({
  snapshot: null,
  saveFailed: false,
}))

let lastQueuedSave = 0
let configurationUpdate = Promise.resolve(false)

function persist(snapshot: ControllerMappingSnapshot) {
  lastQueuedSave = snapshot.saveRevision
  void updatePreferences({ controllerMapping: snapshot.preferences }).then(
    ok => {
      if (lastQueuedSave === snapshot.saveRevision) {
        useControllerMappingStore.setState({ saveFailed: !ok })
      }
    }
  )
}

export function retryControllerMappingSave() {
  const { snapshot, saveFailed } = useControllerMappingStore.getState()
  if (saveFailed && snapshot) persist(snapshot)
}

function receive(snapshot: ControllerMappingSnapshot) {
  const current = useControllerMappingStore.getState().snapshot
  if (current && snapshot.revision < current.revision) return
  useControllerMappingStore.setState({ snapshot })
  if (snapshot.saveRevision > lastQueuedSave) persist(snapshot)
}

export async function updateControllerMapping(
  request: Promise<Result<ControllerMappingSnapshot, string>>
): Promise<boolean> {
  try {
    const result = await request
    if (result.status === 'ok') {
      receive(result.data)
      return true
    }
    logger.warn('Controller mapping command failed', { error: result.error })
  } catch (error) {
    logger.warn('Controller mapping command failed', { error: String(error) })
  }
  return false
}

export function configureControllerOsc(change: Partial<ControllerOscSettings>) {
  // Each native call replaces the full settings, so merge after the preceding call.
  configurationUpdate = configurationUpdate.then(() => {
    const osc = useControllerMappingStore.getState().snapshot?.preferences.osc
    if (!osc) return false
    return updateControllerMapping(
      commands.configureControllerOsc({
        ...osc,
        lanEnabled: osc.lanEnabled ?? false,
        lanSenders: osc.lanSenders ?? [],
        ...change,
      })
    )
  })
  return configurationUpdate
}

export function configureControllerMappingRange(
  scope: string,
  target: string,
  range: ControllerMappingRange
) {
  configurationUpdate = configurationUpdate.then(() =>
    updateControllerMapping(
      commands.configureControllerMappingRange(scope, target, range)
    )
  )
  return configurationUpdate
}

export function attachControllerMapping() {
  if (!isTauri()) return
  let disposed = false
  let unlisten: (() => void) | undefined
  const refresh = () => {
    void commands
      .getControllerMapping()
      .then(result => {
        if (disposed) return
        if (result.status === 'ok') receive(result.data)
        else
          logger.warn('Could not restore controller mapping', {
            error: result.error,
          })
      })
      .catch(error =>
        logger.warn('Could not restore controller mapping', {
          error: String(error),
        })
      )
  }
  void onControllerMapping(snapshot => {
    if (!disposed) receive(snapshot)
  })
    .then(off => {
      if (disposed) off()
      else {
        unlisten = off
        refresh()
      }
    })
    .catch(error =>
      logger.warn('Could not observe controller mapping', {
        error: String(error),
      })
    )
  const offFocus = onWindowFocus(refresh)
  return () => {
    disposed = true
    unlisten?.()
    offFocus()
  }
}
