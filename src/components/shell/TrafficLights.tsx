import { useWindowStore } from '@/store/window-store'

/** Space for the real AppKit buttons; no imitation controls enter the DOM. */
export function TrafficLights() {
  return <div aria-hidden="true" className="desktop-native-controls-slot" />
}

export function SidebarTrafficLights() {
  const showControls = useWindowStore(state => state.showCustomTrafficLights)
  if (!showControls) return null

  return (
    <div
      aria-hidden="true"
      data-tauri-drag-region
      className="desktop-sidebar-chrome"
    />
  )
}
