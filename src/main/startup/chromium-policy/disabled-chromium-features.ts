// Avoid Electron imports so real-runtime probes can reuse the shipped feature list.
const DISABLED_CHROMIUM_FEATURES = [
  // Clamping hidden-page timers to once a minute delays agent notifications.
  'IntensiveWakeUpThrottling',
  'FedCm',
  // Electron has no DirectSocketsDelegate; exposed constructors kill guest renderers via ReportBadMessage instead of connecting.
  'DirectSockets',
  'DirectSocketsInSharedWorkers',
  'DirectSocketsInServiceWorkers'
] as const

// Chromium holds port messages after a key press until the next frame, and backend terminal output arrives on a port.
const BACKEND_CORE_DISABLED_CHROMIUM_FEATURES = ['DeferRendererTasksAfterInput'] as const
// EcoQoS parks unfocused Windows renderers on throttled E-cores while agents stream (#84904).
const WINDOWS_DISABLED_CHROMIUM_FEATURES = ['UseEcoQoSForBackgroundProcess'] as const

export function disabledChromiumFeatures(
  coreInBackend: boolean,
  platform: NodeJS.Platform = process.platform
): readonly string[] {
  if (!coreInBackend && platform !== 'win32') {
    return DISABLED_CHROMIUM_FEATURES
  }
  return [
    ...DISABLED_CHROMIUM_FEATURES,
    ...(coreInBackend ? BACKEND_CORE_DISABLED_CHROMIUM_FEATURES : []),
    ...(platform === 'win32' ? WINDOWS_DISABLED_CHROMIUM_FEATURES : [])
  ]
}
