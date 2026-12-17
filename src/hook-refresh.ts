// Refresh user-level hook installs after a client update. `perch update` runs the *previous*
// updater, so the new client cannot rewrite agent configs during the update itself; the first boot
// of the new watcher does it instead. Only agents the user already installed are touched, and a
// deliberately disabled Antigravity hook or sidecar stays disabled.
import { existsSync } from 'node:fs'
import {
  antigravityAdapter,
  antigravityHooksInstalled,
  antigravitySidecarState,
  codexAdapter,
  codexHooksInstalled,
  type InstallHooksOptions,
} from './adapters'

export interface HookRefreshOptions {
  /// Where the Antigravity app lives; the sidecar is only useful when the app is installed.
  antigravityApp?: string
}

/// Re-writes hook configs for agents that already had Perch hooks. Returns what was refreshed so
/// the caller can log it; failures are logged and never stop the watcher from booting.
export function refreshInstalledHooks(
  opts: InstallHooksOptions,
  options: HookRefreshOptions = {},
): string[] {
  const refreshed: string[] = []

  if (codexHooksInstalled(opts.homeDir, opts.env)) {
    try {
      if (codexAdapter.installHooks?.(opts)) refreshed.push('codex')
    } catch (e) {
      console.error(new Date().toISOString(), 'could not refresh Codex hooks:', (e as Error).message)
    }
  }

  if (antigravityHooksInstalled(opts.homeDir)) {
    try {
      if (antigravityAdapter.installHooks?.(opts)) refreshed.push('antigravity')
    } catch (e) {
      console.error(new Date().toISOString(), 'could not refresh Antigravity hooks:', (e as Error).message)
    }
    const app = options.antigravityApp ?? '/Applications/Antigravity.app'
    if (existsSync(app) && antigravitySidecarState(opts.homeDir) !== 'disabled') {
      try {
        antigravityAdapter.installSidecar?.(opts)
        refreshed.push('antigravity-sidecar')
      } catch (e) {
        console.error(new Date().toISOString(), 'could not refresh the Antigravity sidecar:', (e as Error).message)
      }
    }
  }

  return refreshed
}
