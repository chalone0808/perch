import { describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { antigravityHooksInstalled, codexHooksInstalled } from '../src/adapters'
import {
  antigravityConfigPath, antigravitySidecarDir, antigravitySidecarState, installAntigravitySidecar,
} from '../src/antigravity-sidecar'
import { refreshInstalledHooks } from '../src/hook-refresh'

const hooksOpts = (home: string) => ({
  homeDir: home,
  perchHome: join(home, '.perch'),
  bunPath: '/opt/bun',
  hookScriptPath: join(home, 'perch', 'hook.ts'),
  permissionTimeout: 60,
  env: {},
})

const writeCodexHooks = (home: string) => {
  const dir = join(home, '.codex')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'hooks.json'), JSON.stringify({
    hooks: {
      SessionStart: [{ hooks: [{ type: 'command', command: '"/bun" "/old/hook.ts" --adapter codex start' }] }],
    },
  }))
}

const writeAntigravityHooks = (home: string, enabled = true) => {
  const dir = join(home, '.gemini', 'config')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'hooks.json'), JSON.stringify({
    perch: { enabled, SessionStart: [{ type: 'command', command: '"/bun" "/old/hook.ts" --adapter antigravity start' }] },
  }))
}

describe('installed-hook refresh', () => {
  test('touches nothing when no user-level hooks were installed', () => {
    const home = mkdtempSync(join(tmpdir(), 'perch-refresh-'))
    try {
      expect(refreshInstalledHooks(hooksOpts(home), { antigravityApp: home })).toEqual([])
      expect(existsSync(join(home, '.codex'))).toBe(false)
      expect(existsSync(join(home, '.gemini', 'config', 'sidecars'))).toBe(false)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  test('refreshes Codex hooks with the current hook path and all events', () => {
    const home = mkdtempSync(join(tmpdir(), 'perch-refresh-'))
    try {
      writeCodexHooks(home)
      expect(codexHooksInstalled(home, {})).toBe(true)
      const opts = hooksOpts(home)
      expect(refreshInstalledHooks(opts)).toContain('codex')
      const cfg = JSON.parse(readFileSync(join(home, '.codex', 'hooks.json'), 'utf8'))
      const start = cfg.hooks.SessionStart[0].hooks[0].command
      expect(start).toContain(opts.hookScriptPath)
      expect(start).toContain('--adapter codex start')
      // Events added since the old install (approval relay cleanup) are now present.
      expect(cfg.hooks.PostToolUse).toBeDefined()
      expect(cfg.hooks.PermissionRequest).toBeDefined()
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  test('refreshes Antigravity hooks and installs the sidecar once', () => {
    const home = mkdtempSync(join(tmpdir(), 'perch-refresh-'))
    try {
      writeAntigravityHooks(home)
      expect(antigravityHooksInstalled(home)).toBe(true)
      const opts = hooksOpts(home)
      expect(refreshInstalledHooks(opts, { antigravityApp: home }))
        .toEqual(['antigravity', 'antigravity-sidecar'])
      expect(existsSync(join(antigravitySidecarDir(home), 'sidecar.json'))).toBe(true)
      const config = JSON.parse(readFileSync(antigravityConfigPath(home), 'utf8'))
      expect(config.sidecars.perch.enabled).toBe(true)

      // A second boot is idempotent.
      expect(refreshInstalledHooks(opts, { antigravityApp: home }))
        .toEqual(['antigravity', 'antigravity-sidecar'])
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  test('respects a disabled Antigravity hook or sidecar', () => {
    const disabledHooks = mkdtempSync(join(tmpdir(), 'perch-refresh-'))
    const disabledSidecar = mkdtempSync(join(tmpdir(), 'perch-refresh-'))
    try {
      writeAntigravityHooks(disabledHooks, false)
      expect(antigravityHooksInstalled(disabledHooks)).toBe(false)
      expect(refreshInstalledHooks(hooksOpts(disabledHooks), { antigravityApp: disabledHooks })).toEqual([])

      writeAntigravityHooks(disabledSidecar)
      installAntigravitySidecar({
        homeDir: disabledSidecar, perchHome: join(disabledSidecar, '.perch'), bunPath: '/opt/bun',
      })
      const configPath = antigravityConfigPath(disabledSidecar)
      const config = JSON.parse(readFileSync(configPath, 'utf8'))
      config.sidecars.perch.enabled = false
      writeFileSync(configPath, JSON.stringify(config))
      const refreshed = refreshInstalledHooks(hooksOpts(disabledSidecar), { antigravityApp: disabledSidecar })
      expect(refreshed).toEqual(['antigravity']) // hooks refreshed, sidecar left disabled
      const after = JSON.parse(readFileSync(configPath, 'utf8'))
      expect(after.sidecars.perch.enabled).toBe(false)
    } finally {
      rmSync(disabledHooks, { recursive: true, force: true })
      rmSync(disabledSidecar, { recursive: true, force: true })
    }
  })

  test('an explicitly disabled sidecar stays disabled even without a manifest', () => {
    const home = mkdtempSync(join(tmpdir(), 'perch-refresh-'))
    try {
      writeAntigravityHooks(home)
      mkdirSync(dirname(antigravityConfigPath(home)), { recursive: true })
      writeFileSync(antigravityConfigPath(home), JSON.stringify({ sidecars: { perch: { enabled: false } } }))
      expect(antigravitySidecarState(home)).toBe('disabled')
      expect(refreshInstalledHooks(hooksOpts(home), { antigravityApp: home })).toEqual(['antigravity'])
      expect(existsSync(antigravitySidecarDir(home))).toBe(false)
      expect(JSON.parse(readFileSync(antigravityConfigPath(home), 'utf8')).sidecars.perch.enabled).toBe(false)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  test('installing an unchanged sidecar does not rewrite it', () => {
    const home = mkdtempSync(join(tmpdir(), 'perch-refresh-'))
    try {
      const opts = { homeDir: home, perchHome: join(home, '.perch'), bunPath: '/opt/bun' }
      expect(installAntigravitySidecar(opts).changed).toBe(true)
      expect(installAntigravitySidecar(opts).changed).toBe(false)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})
