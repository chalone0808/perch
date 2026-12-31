#!/usr/bin/env bun
// The laptop watcher: one background process per machine.
// Hooks talk to it over a unix socket; it syncs with the relay server when one is configured.
import { Database } from 'bun:sqlite'
import { mkdirSync, readFileSync, readdirSync, writeFileSync, unlinkSync, chmodSync, existsSync, rmSync, statSync, fstatSync, openSync, readSync, closeSync } from 'node:fs'
import { hostname, homedir, networkInterfaces } from 'node:os'
import { dirname, join } from 'node:path'
import { randomBytes, randomUUID } from 'node:crypto'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import {
  Keys, E2E_VERSION, fingerprint, isPub,
  directRequestProof, directResponseProof, sameProof,
  directSeal, directOpen, sha256Hex, normalizePairCode, generatePairCode,
  type Version,
} from './e2e'
import { relayFetch } from './net'
import {
  acceptable, decodeUtf8, GZIP_THRESHOLD, gzipBytes, gzipSavesEnough, GzipDecodeError,
  identityJson, parseAcceptEncoding, parseContentEncoding, readBoundedBody, syncJsonResponse,
  ungzipSingleMember,
} from './compression'
import { getAdapter } from './adapters'
import { refreshInstalledHooks } from './hook-refresh'
import {
  START_AGENTS, effectiveRoot, normalizeStartConfig, readStartConfig,
  resolveSessionTarget, startAdvertisement, validateSessionName, writeStartConfig,
  type StartAgent, type StartConfig,
} from './session-start'
import { ensureProjectTrust } from './trust'
import { acquireUpdateLock } from './update-lock'
import { Tmux, resolveTmux, windowName, type TmuxConfig } from './tmux'
import {
  CodexNativePredictionProvider,
  type PredictionAvailability,
  type PredictionProvider,
  type PredictionProviderId,
} from './codex-predictions'
import {
  IndependentPredictionProvider,
  normalizePredictionContext,
  type PredictionMessage,
} from './independent-predictions'
import type { ScreenSnapshot } from './screen'
import { validateTransferText } from './cli-composer'
import {
  autoApproveFromDb, autoApproveToDb, autoApprovalAllows, parseAutoApproveLevel,
  parseManualApprovalsMode,
  type AutoApproveLevel, type ManualApprovalsMode,
} from './auto-approve'
import { VERSION, PROTOCOL } from './version'
import { channelForBranch, currentBranch } from './channel'
import { contextFromTranscript, type SessionContext } from './context-usage'

export const HOME = process.env.PERCH_HOME ?? `${process.env.HOME}/.perch`
export const SOCK = `${HOME}/watcher.sock`
// The main executable of each supported desktop app. Hooks run from short-lived runtimes (the
// app's bundled Codex CLI, IDE helpers), so the anchor walk and the end check prefer the app's
// own process over the first ancestor that happens to be alive now.
export const DESKTOP_APP_EXECUTABLES = ['ChatGPT', 'Codex', 'Antigravity']

export type Msg = {
  id: string; type: string; session_id?: string | null; body: any; ts: string; notify?: boolean
  /// The machine a phone message is addressed to; direct endpoints drop messages for other machines.
  machine?: string
  /// Only these phone keys can open the body. Absent means every currently paired phone.
  to?: string[]
  /// Replayed live state for a newly paired phone; it must not raise a notification.
  snapshot?: boolean
  /// Set on an agent_reply written between tool calls. The relay can silence just those pushes
  /// per phone; the body's own `partial` flag is sealed and invisible to it.
  partial?: boolean
  /// Per-recipient opaque tags, keyed by phone public key, used only for push filtering.
  push_tags?: Record<string, string>
}
// The only up messages the relay can turn into a notification; no tags are attached to the rest.
const PUSH_TAG_TYPES = new Set(['agent_reply', 'needs_attention', 'task_note', 'compact', 'delivery_failed'])
// Prediction messages carry decrypted transcript context. The inbox only keeps a receipt for
// at-least-once duplicate suppression; the body itself is used from memory and then dropped.
const PREDICTION_RECEIPT_TYPES = new Set(['prediction_request', 'prediction_cancel'])
type Decision = { behavior: 'allow' | 'deny'; message?: string; updatedInput?: unknown; updatedPermissions?: unknown[] }

// Turn the phone's choice into the hook's decision. The phone sends only choices (answers, a mode);
// the input Claude Code runs is rebuilt from the stored request, so a phone can't swap in another
// command or plan. Questions and plan approval need `allow` + updatedInput to count as answered.
export function toDecision(tool: string, input: any, choice: any): Decision {
  if (choice.behavior !== 'allow') {
    return typeof choice.message === 'string' && choice.message ? { behavior: 'deny', message: choice.message } : { behavior: 'deny' }
  }
  if (tool === 'AskUserQuestion') {
    const answers: Record<string, string> = {}
    for (const q of input?.questions ?? []) {
      const a = choice.answers?.[q.question]
      if (typeof a === 'string' && a.trim()) answers[q.question] = a.trim() // multi-select: labels joined with ", "
    }
    return { behavior: 'allow', updatedInput: { ...input, answers } }
  }
  if (tool === 'ExitPlanMode') {
    // like the terminal's "Yes, and auto-accept edits"; the phone can't pick anything stronger
    const mode = choice.mode === 'acceptEdits' ? [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }] : undefined
    return { behavior: 'allow', updatedInput: input, ...(mode ? { updatedPermissions: mode } : {}) }
  }
  return { behavior: 'allow' }
}

const COMMAND_RE = /^\/[\w:.-]+( [^\n\r]*)?$/ // one line, starts with /
// Phone text is pasted (bracketed paste, so newlines don't submit early). Strip control chars so it
// can't end the paste and press keys; keep newline and tab.
const paste = (text: string) => `\x1b[200~${text.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '')}\x1b[201~`

// Named keys for the phone's terminal sheet. This is the whole vocabulary: no arbitrary phone
// text can press keys; only these navigation bytes are ever typed for a menu.
const TERMINAL_KEYS: Record<string, string> = {
  up: '\x1b[A', down: '\x1b[B', right: '\x1b[C', left: '\x1b[D',
  enter: '\r', escape: '\x1b', tab: '\t',
  pageup: '\x1b[5~', pagedown: '\x1b[6~', home: '\x1b[H', end: '\x1b[F',
}
const terminalKey = (name: string, appCursor: boolean): string | undefined => {
  if (!appCursor) return TERMINAL_KEYS[name]
  return ({ up: '\x1bOA', down: '\x1bOB', right: '\x1bOC', left: '\x1bOD' } as Record<string, string>)[name] ?? TERMINAL_KEYS[name]
}

// Assistant text blocks appended to a transcript since `offset` (main thread only; subagents have
// their own files). Each block is its own JSONL line. Only whole lines are read, so a line still
// being written is picked up next time.
export function readTexts(path: string, offset: number): { texts: string[]; offset: number } {
  let fd: number
  try { fd = openSync(path, 'r') } catch { return { texts: [], offset } }
  try {
    const size = statSync(path).size
    if (size < offset) offset = 0 // rewritten
    const buf = Buffer.alloc(size - offset)
    readSync(fd, buf, 0, buf.length, offset)
    const end = buf.lastIndexOf(0x0a) + 1
    const texts: string[] = []
    for (const line of buf.subarray(0, end).toString('utf8').split('\n')) {
      if (!line.includes('"assistant"') && !line.includes('"PLANNER_RESPONSE"')) continue
      try {
        const d = JSON.parse(line)
        // Antigravity: one step per line; MODEL/PLANNER_RESPONSE carries the reply text.
        if (d.source === 'MODEL' && d.type === 'PLANNER_RESPONSE') {
          const text = typeof d.content === 'string'
            ? d.content
            : typeof d.content?.text === 'string'
              ? d.content.text
              : messageText(d.content)
          if (text?.trim()) texts.push(text)
          continue
        }
        // Codex rollout: response_item/message role=assistant with output_text blocks.
        if (d.type === 'response_item' && !d.isSidechain) {
          const p = d.payload
          if (p?.type === 'message' && p.role === 'assistant') {
            const blocks = typeof p.content === 'string' ? [{ type: 'text', text: p.content }] : p.content ?? []
            for (const b of blocks) {
              if ((b?.type === 'output_text' || b?.type === 'text') && b.text?.trim()) texts.push(b.text)
            }
          }
          continue
        }
        if (d.type !== 'assistant' || d.isSidechain) continue
        for (const b of d.message?.content ?? []) if (b?.type === 'text' && b.text?.trim()) texts.push(b.text)
      } catch {}
    }
    return { texts, offset: offset + end }
  } finally { closeSync(fd) }
}

const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim()

/// A process's start time (`ps` lstart), stable for the process's whole lifetime and different
/// when a pid has been reused. Null when the pid is gone. LC_ALL=C pins the weekday/month spelling:
/// anchors recorded under one locale must still compare under another.
export function processStartTime(pid: number): string | null {
  const out = spawnSync('ps', ['-p', String(pid), '-o', 'lstart='], {
    encoding: 'utf8',
    env: { ...process.env, LC_ALL: 'C' },
  })
  return out.status === 0 && typeof out.stdout === 'string' ? out.stdout.trim() : null
}

/// An agent app's own model request — the ChatGPT app's suggested next user message, for example.
/// It arrives through UserPromptSubmit like a typed prompt but is not one: it must never become a
/// user bubble, a session card, or (via its Stop hook) an agent reply.
export const isAppGeneratedPrompt = (text: string) =>
  /^\s*(?:<USER_REQUEST>\s*)?This is an app-generated request for a suggested next user message\./i.test(text)

// Codex response_item message content is an array of typed blocks; Claude uses a string.
function messageText(content: unknown): string | null {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return null
  const parts = content
    .map((b: any) => (typeof b?.text === 'string' ? b.text : null))
    .filter((t): t is string => t !== null)
  return parts.length ? parts.join('\n') : null
}

// A user prompt or queued message in an agent transcript (after byte [from]) starting with
// [needle], compared with whitespace collapsed.
export function transcriptTook(
  path: string,
  from: number,
  needle: string,
  shellPrefixes: readonly string[] = ['!'],
): boolean {
  let tail = ''
  try {
    const fd = openSync(path, 'r')
    try {
      const size = fstatSync(fd).size
      if (size <= from) return false
      const buf = Buffer.alloc(size - from)
      readSync(fd, buf, 0, buf.length, from)
      tail = buf.toString('utf8')
    } finally { closeSync(fd) }
  } catch { return false }
  for (const line of tail.split('\n')) {
    let d: any
    try { d = JSON.parse(line) } catch { continue }
    const content =
      d.type === 'user' && typeof d.message?.content === 'string' ? d.message.content
      : d.type === 'queue-operation' && d.operation === 'enqueue' && typeof d.content === 'string' ? d.content
      // Codex rollout: event_msg/user_message carries the clean prompt text.
      : d.type === 'event_msg' && d.payload?.type === 'user_message' && typeof d.payload.message === 'string' ? d.payload.message
      : d.type === 'response_item' && d.payload?.type === 'message' && d.payload.role === 'user' ? messageText(d.payload.content)
      : null
    if (content === null) continue
    const normalized = oneLine(content)
    if (normalized.startsWith(needle)) return true
    // Inline shell is recorded as a tagged block rather than a normal prompt:
    // Claude Code uses <bash-input>command</bash-input>; Codex uses
    // <user_shell_command><command>command</command>...</user_shell_command>.
    // Compare the command with the adapter's prefix stripped from the typed text.
    const bash = /<bash-input>([\s\S]*?)<\/bash-input>/.exec(content)
    const userShell = /<user_shell_command>[\s\S]*?<command>([\s\S]*?)<\/command>/.exec(content)
    const command = bash ? oneLine(bash[1]) : userShell ? oneLine(userShell[1]) : null
    if (command !== null) {
      let wanted = oneLine(needle)
      for (const prefix of [...shellPrefixes].sort((a, b) => b.length - a.length)) {
        if (wanted.startsWith(prefix)) {
          wanted = wanted.slice(prefix.length).trimStart()
          break
        }
      }
      if (wanted && command.startsWith(wanted)) return true
    }
  }
  return false
}
// Wait before retrying a failed sync: exponential (2s first, doubling), capped at a minute, with
// equal jitter so a relay outage doesn't have every laptop reconnect on the same tick.
export function retryDelay(failures: number, rand = Math.random): number {
  const base = Math.min(60_000, 2_000 * 2 ** Math.min(Math.max(failures, 1) - 1, 5))
  return Math.round(base / 2 + (rand() * base) / 2)
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)
const shortPath = (p: string) => p.split('/').filter(Boolean).pop() ?? p

// Claude Code injects background-task results (and Stop-hook feedback) as user messages. The
// UserPromptSubmit hook sees them, but they are not something the user typed. Pull out just the
// summary so the phone can show a quiet note instead of a message "from the laptop".
export function taskNote(text: string): { status: string; summary: string } | null {
  const block = /<task-notification>([\s\S]*?)<\/task-notification>/.exec(text)?.[1]
  if (!block) return null
  const field = (name: string) => oneLine(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(block)?.[1] ?? '')
  const status = field('status') || 'unknown' // Stop-hook feedback has no status
  const summary = clip(field('summary') || field('result') || 'Background task', 200)
  return { status, summary }
}

// What the agent is doing, for the phone. Only a few whitelisted fields are sent: file bodies and
// edit contents never leave the laptop. `summary` is one line; `detail` is for the detailed level.
export function toolSummary(tool: string, input: any): { tool: string; summary: string; detail?: string } {
  const str = (k: string) => (typeof input?.[k] === 'string' ? (input[k] as string) : '')
  let summary = ''
  let detail = ''
  switch (tool) {
    case 'Bash':
      summary = str('description') || oneLine(str('command'))
      detail = str('command')
      break
    case 'Read':
    case 'Edit':
    case 'MultiEdit':
    case 'Write':
    case 'NotebookEdit': {
      const path = str('file_path') || str('notebook_path') // NotebookEdit uses notebook_path
      summary = shortPath(path)
      detail = path
      break
    }
    case 'Grep':
      summary = str('pattern')
      detail = [str('pattern'), str('path') || str('glob')].filter(Boolean).join('  ')
      break
    case 'Glob':
      summary = str('pattern')
      detail = str('path')
      break
    case 'WebFetch':
      try { summary = new URL(str('url')).host } catch { summary = str('url') }
      detail = str('url')
      break
    case 'WebSearch':
      summary = str('query')
      break
    case 'Task':
    case 'Agent':
      summary = str('description') || oneLine(str('prompt'))
      detail = str('prompt')
      break
    case 'TodoWrite':
      summary = `${Array.isArray(input?.todos) ? input.todos.length : 0} items`
      break
    case 'AskUserQuestion': {
      const first = input?.questions?.[0]?.question
      summary = typeof first === 'string' ? first : 'Question'
      break
    }
    case 'ExitPlanMode':
      summary = 'Plan ready'
      break
    // Antigravity passes protojson args with capitalized keys.
    case 'run_command':
    case 'write_file':
    case 'write_to_file':
    case 'edit_file':
    case 'replace_file_content':
    case 'multi_replace_file_content':
    case 'read_file':
    case 'view_file':
    case 'list_dir':
    case 'list_directory': {
      const command = str('CommandLine') || str('command') || str('Command')
      const path = str('TargetFile') || str('AbsolutePath') || str('Path') || str('path') || str('file_path')
      summary = command ? oneLine(command) : path ? shortPath(path) : ''
      detail = command || path
      break
    }
    default:
      summary = ['command', 'file_path', 'path', 'query', 'url', 'prompt', 'description']
        .map(str).find(Boolean) ?? ''
      detail = summary
  }
  detail = clip(detail, 1200)
  return { tool, summary: clip(oneLine(summary) || tool, 120), ...(detail ? { detail } : {}) }
}

export type CommandInfo = { name: string; description: string }

const COMMAND_NAME = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,79}$/

// Just the frontmatter fields the phone needs; skill/command bodies stay on the laptop.
function readMeta(path: string): Record<string, string> {
  let text: string
  try { text = readFileSync(path, 'utf8') } catch { return {} }
  const block = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)?.[1]
  if (!block) return {}
  const out: Record<string, string> = {}
  for (const line of block.split(/\r?\n/)) {
    const m = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line)
    if (!m) continue
    let value = m[2].trim()
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1)
    }
    out[m[1]] = value
  }
  return out
}

// Legacy slash commands: .claude/commands/**/*.md, with nested folders becoming `folder:name`.
function commandFiles(dir: string, prefix: string, add: (c: CommandInfo) => void, depth = 0) {
  if (depth > 6) return
  let entries
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
  for (const e of entries) {
    if (e.name.startsWith('.')) continue
    const path = join(dir, e.name)
    if (e.isDirectory()) {
      commandFiles(path, `${prefix}${e.name}:`, add, depth + 1)
    } else if (e.isFile() && e.name.endsWith('.md')) {
      const name = `${prefix}${e.name.slice(0, -3)}`
      add({ name, description: clip(oneLine(readMeta(path).description ?? ''), 160) })
    }
  }
}

// Skills: .claude/skills/<dir>/SKILL.md. A skill wins over a command file with the same name.
function skillDirs(dir: string, add: (c: CommandInfo) => void) {
  let entries
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
  for (const e of entries) {
    if (!e.isDirectory() || e.name.startsWith('.')) continue
    const file = join(dir, e.name, 'SKILL.md')
    if (!existsSync(file)) continue
    const meta = readMeta(file)
    if ((meta['user-invocable'] ?? '').toLowerCase() === 'false') continue
    const declared = meta.name ?? ''
    const name = COMMAND_NAME.test(declared) ? declared : e.name
    if (!COMMAND_NAME.test(name)) continue
    add({ name, description: clip(oneLine(meta.description ?? ''), 160) })
  }
}

/// The slash commands the phone can offer for a session: user-level and project skills/commands.
/// Built-ins live in the app, so this only carries what is specific to this laptop and project.
export function discoverCommands(cwd: string, home = process.env.HOME ?? homedir()): CommandInfo[] {
  const found = new Map<string, CommandInfo>()
  const add = (c: CommandInfo) => { if (COMMAND_NAME.test(c.name)) found.set(c.name, c) }

  commandFiles(join(home, '.claude/commands'), '', add)
  skillDirs(join(home, '.claude/skills'), add)

  // Project config is discovered from the working directory up to the root. Add the outermost
  // first so the nearest directory (and a skill over a command) wins.
  const roots: string[] = []
  let dir = cwd
  while (roots.length < 16) {
    if (dir !== home) roots.push(dir) // user-level files were already added
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  for (const root of roots.reverse()) {
    commandFiles(join(root, '.claude/commands'), '', add)
    skillDirs(join(root, '.claude/skills'), add)
  }
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name))
}

/// The relay cursor belongs to one device row. Pairing replaces that row, so starting again at
/// zero makes the relay resend its retained inbox; the watcher's inbox table drops repeats. The
/// branded token from the old row is meaningless too, so it is cleared with the number.
export function resetCursor() {
  if (!existsSync(`${HOME}/perch.db`)) return
  const db = new Database(`${HOME}/perch.db`)
  try {
    db.run('create table if not exists kv (k text primary key, v text)')
    db.run("insert into kv (k, v) values ('cursor', '0') on conflict(k) do update set v = '0'")
    db.run("delete from kv where k = 'cursor_token'")
  } finally { db.close() }
}

/// Remove only relay-scoped kv keys, keeping local paired phones, cursors, and direct_id intact.
export function clearRelayKv(dbPath = `${HOME}/perch.db`) {
  if (!existsSync(dbPath)) return
  const db = new Database(dbPath)
  try {
    db.run('create table if not exists kv (k text primary key, v text)')
    db.run("delete from kv where k in ('phones', 'cursor', 'cursor_token', 'device_id')")
  } finally { db.close() }
}

/// True if perch.db has at least one non-revoked locally paired phone.
export function hasLocalPhones(dbPath = `${HOME}/perch.db`): boolean {
  if (!existsSync(dbPath)) return false
  const db = new Database(dbPath)
  try {
    const table = db.query("select 1 from sqlite_master where type = 'table' and name = 'paired_phones'").get()
    if (!table) return false
    const row = db.query('select 1 from paired_phones where revoked = 0 limit 1').get()
    return !!row
  } catch {
    return false
  } finally { db.close() }
}

/// A running phone-start launcher: a tmux pane, or a detached `perch <agent>` process.
export interface StartPty {
  pid: number
  keysSock: string
  kill: () => void
  alive: () => boolean
}

/// Phone-start tmux config: ~/.perch/tmux.json ({ socket?, session? }). Malformed files are ignored.
function readTmuxConfig(perchHome: string): TmuxConfig {
  const base: TmuxConfig = {}
  try {
    const raw = JSON.parse(readFileSync(join(perchHome, 'tmux.json'), 'utf8'))
    if (typeof raw?.socket === 'string' && raw.socket.trim()) base.socket = raw.socket.trim()
    if (typeof raw?.session === 'string' && raw.session.trim()) base.session = raw.session.trim()
  } catch {}
  if (process.env.PERCH_TMUX_SOCKET) base.socket = process.env.PERCH_TMUX_SOCKET
  if (process.env.PERCH_TMUX_SESSION) base.session = process.env.PERCH_TMUX_SESSION
  return base
}

/// The tmux target (`session:window.pane`) running a session's launcher, matched by the launcher
/// pid in the keys socket name. Null when the session has no launcher socket or no pane runs it.
export function matchTmuxTarget(
  keySock: string | null,
  panes: { pane: string; pid: number; target: string }[],
): string | null {
  const m = keySock ? /(\d+)\.sock$/.exec(keySock) : null
  if (!m) return null
  const pid = Number(m[1])
  return panes.find((p) => p.pid === pid)?.target ?? null
}

type PendingStart = {
  ref: string
  agent: StartAgent
  cwd: string
  keysSock: string
  pid: number
  deadline: number
  warnings: string[]
  prompt?: string
  /// The launcher passed the prompt to the agent, so SessionStart implies it was already sent.
  launchedWithPrompt?: boolean
  timer: ReturnType<typeof setTimeout>
  watch?: ReturnType<typeof setInterval>
  kill: () => void
}

type PredictionRequester = { phone: string; requestId: string; expiresAt: number }
type PredictionOp = {
  session: string
  sourceTurn: string
  provider: PredictionProviderId
  expiresAt: number
  timer: ReturnType<typeof setTimeout> | null
  controller: AbortController
  requesters: Map<string, PredictionRequester>
}

export class Watcher {
  db: Database
  // sessions where a permission dialog may be open in the terminal with no phone request behind it
  // (the hook timed out); typing there could answer the dialog, so hold messages until the turn ends
  blocked = new Set<string>()
  // Claude Code's own terminal dialogs (plan approval, the question picker) also swallow typed
  // input. A PreToolUse for one marks the session here until the dialog closes.
  modal = new Set<string>()
  // Sessions with a turn in flight. A permission hook can outlive its turn (answering a question
  // in the terminal leaves the hook waiting until it expires), and an expiry after Stop must not
  // block typing for a turn that already ended.
  active = new Set<string>()
  // The relay tells a protocol-6 laptop that `turn` is accepted. Until then the phone uses its
  // fallback, so a new client against an old relay never leaves unacked messages in the outbox.
  relayProtocol = 0
  // A successful sync response without `relay_protocol` is an old relay too. Distinguish that
  // from "no response yet", where progress messages must still be queued for a possible new relay.
  relayHandshake = false
  // Upload gzip is opt-in and learned from a successful sync response, scoped in memory to the
  // current endpoint/account/pairing and re-probed after five minutes.
  relayUploadScope = ''
  relayUploadUntil = 0
  // Native composer predictions. The provider is installed at watcher boot; tests replace it.
  // Availability is probed asynchronously and advertised on session_start so the phone only
  // asks when this Codex build and this Perch client both support the feature.
  predictionProvider: PredictionProvider | null = null
  predictionStatus: PredictionAvailability = {
    available: false,
    reason: 'Native composer predictions have not been checked yet.',
    generatesText: true,
  }
  // The independent provider is non-agentic: it sends bounded visible messages to a configured
  // OpenAI-compatible endpoint. It is available even when the native Codex method is not.
  independentPredictionProvider: PredictionProvider | null = null
  independentPredictionStatus: PredictionAvailability = {
    available: false,
    reason: 'Independent composer predictions have not been checked yet.',
    generatesText: true,
  }
  private predictionRequests = new Map<string, PredictionOp>()
  perms = new Map<string, { session: string; owner?: string; tool: string; input: unknown; resolve: (d: Decision | null) => void }>()
  // The release channel this checkout follows: `stable` for main, otherwise the branch name.
  // Cached: /version is polled often and the branch cannot change without a watcher restart.
  // A source install has no .git of its own; git -C would otherwise find an unrelated parent
  // repository, so the same guard the updater uses also labels a copied install `unknown`.
  private channelCache: string | null = null
  channel(): string {
    if (this.channelCache === null) {
      const branch = existsSync(`${this.updateDir}/.git`) ? currentBranch(this.updateDir) : null
      this.channelCache = channelForBranch(branch)
    }
    return this.channelCache
  }

  // Does the checkout's upstream branch contain a commit this checkout does not? Only then is an
  // update useful: local commits on top are not a "new version", and a source install has no git
  // to update from. The branch is the channel's (main for stable, beta for beta); a detached
  // checkout has no upstream and is never updated.
  // Returns the same snapshot it stores, or null when the checkout or the remote cannot be read.
  async checkForUpdate() {
    try {
      if (!existsSync(`${this.updateDir}/.git`)) return null
      const branch = (await this.git(['rev-parse', '--abbrev-ref', 'HEAD'])).out.trim()
      if (!branch || branch === 'HEAD') return null
      // The install is a shallow, single-branch clone whose refspec may not cover this branch,
      // so fetch it explicitly into its remote-tracking ref. Never `--depth 1` here: fetching a
      // moved branch shallowly grafts the remote tip as another root, and the later
      // `git pull --ff-only` then fails with "Not possible to fast-forward". A plain fetch
      // connects the new commits to the old shallow boundary, keeping updates pullable.
      const fetched = await this.git([
        'fetch', '--quiet', 'origin', `refs/heads/${branch}:refs/remotes/origin/${branch}`,
      ])
      if (fetched.code !== 0) return null // offline: keep the last check
      const head = (await this.git(['rev-parse', 'HEAD'])).out.trim()
      const remote = (await this.git(['rev-parse', `origin/${branch}`])).out.trim()
      if (!head || !remote) return null
      const available = head !== remote && (await this.git(['merge-base', '--is-ancestor', head, remote])).code === 0
      this.clientUpdate = {
        available,
        latest: available ? remote.slice(0, 8) : null,
        checked: Date.now(),
      }
      this.set('client_update', JSON.stringify(this.clientUpdate))
      return this.clientUpdate
    } catch { return null }
  }

  // Async git in the update checkout: a slow fetch must not block the watcher's long-polls.
  // Overridable so tests exercise checks and updates without a real repository.
  git = async (args: string[]) => {
    const p = Bun.spawn(['git', '-C', this.updateDir, ...args], { stdout: 'pipe', stderr: 'pipe' })
    const [code, out, err] = await Promise.all([
      p.exited, new Response(p.stdout).text(), new Response(p.stderr).text(),
    ])
    return { code, out, err }
  }

  // Restarts into the pulled checkout. Overridable so tests never launch a second watcher.
  restart = () => {
    Bun.spawn([process.execPath, `${this.updateDir}/perch.ts`, 'restart'], {
      detached: true, stdio: ['ignore', 'ignore', 'ignore'],
    }).unref()
  }

  // Polled permission requests: the DB row is the source of truth; waiters let the current short
  // request return the moment the phone answers.
  permWaiters = new Map<string, Set<(decision: Decision | null, expired?: boolean) => void>>()
  permWaitMs = 60_000
  away: boolean
  home: string // where user-level skills and commands live (tests pass a temp directory)
  perchHome: string // Perch state: start config, logs, and launcher keys (PERCH_HOME)
  // Agent config roots (CODEX_HOME, CLAUDE_CONFIG_DIR). Defaults to process.env; tests inject an
  // isolated environment so a suite never writes the developer's real agent configuration.
  env: Record<string, string | undefined>
  onOutbox = () => {}
  // Direct endpoint state. The listener is absent unless direct is enabled.
  directPort?: number
  directService?: DirectService
  directWaiters = new Set<() => void>()
  addresses = directAddrs // overridable in tests so hints are deterministic
  machine?: string
  // The relay's per-pairing identity; routing and direct filtering use it, the name stays a label.
  machineId?: string
  // Stable local identity for direct mode, persisted in kv('direct_id').
  directId: string
  // Whether a relay config is active. Defaults to true so unit tests without bootLocal keep relay behavior.
  hasRelayConfig: boolean
  // The laptop's own check for a newer client, reported to phones; null until checked.
  clientUpdate: { available: boolean; latest: string | null; checked: number } | null = null
  // A phone entering several chats at once must not run git for each one.
  lastUpdateCheck = 0
  // The checkout root (this file lives in src/): git commands and the restart shim need it.
  updateDir = join(import.meta.dir, '..')
  key?: string // this machine's public key, once syncing
  keyDelay = 100 // ms between key chunks, so Enter isn't swallowed into a paste
  // Phone input for one session runs one action at a time: a slash command and a queued prompt
  // must not interleave their keystrokes in the same composer.
  private inputChains = new Map<string, Promise<unknown>>()
  // Queued prompts held back while the composer still shows text are retried on this clock.
  private flushTimers = new Map<string, ReturnType<typeof setTimeout>>()
  flushRetryMs = 1000
  // The text each session's last phone prompt put in the composer. Esc can return that prompt to
  // the input; the next phone message may replace it, but only on an exact match in the launcher.
  private lastPrompt = new Map<string, { text: string; at: number }>()
  echoTtlMs = 10 * 60_000
  // A phone command waits this long for a busy composer to clear before failing loudly.
  commandBusyWaitMs = 2000
  // Between two queued messages, wait this long for the previous submit to leave the composer.
  composerSettleMs = 1500
  // the command list last sent per session, so routine hooks don't repeat it
  sentCommands = new Map<string, string>()
  // text typed into a terminal on the phone's behalf; the UserPromptSubmit echo of it is dropped.
  // Recorded before typing (Claude's echo can beat the keystrokes back to us) and matched for a
  // while, since a busy agent only submits queued input at its next tool call.
  // ponytail: in memory, so a watcher restart can mirror one typed prompt back
  typed: { text: string; at: number; session?: string }[] = []
  // Desktop prompts may sit in the app's queue for minutes (Codex) or until the conversation is
  // opened. Their echo correlation is persisted so a watcher restart cannot turn one prompt into
  // two bubbles. Keyed by session, FIFO per session, one row consumed per prompt hook.
  desktopEchoTtlMs = 7 * 24 * 3600_000
  // One delivery worker per desktop session. It claims and submits one row at a time, so prompt
  // order is the inbox order even when two flushes race, and a Home toggle is honored between
  // messages rather than after a whole batch.
  desktopWorkers = new Map<string, Promise<void>>()
  // Runtime sidecar health, keyed by agent id. Config-level availability is synchronous; the
  // bridge itself answers /health asynchronously. Unknown is treated as unavailable until proven.
  desktopHealth = new Map<string, { ok: boolean; at: number; checking: boolean }>()
  desktopHealthTtlMs = 5_000
  // Prompts the agent's own prompt hook confirmed (for agents whose transcript lags).
  confirmed: { session: string; text: string; at: number }[] = []
  // The user prompt that started each session's current turn. Agents whose prompt hook fires again
  // after a tool step (agy) re-send the same lastUserInput; only the first may become a bubble.
  // Cleared on stop/session end, so a repeated prompt in a later turn reports normally.
  turnPrompt = new Map<string, { text: string; at: number }>()
  // types into the session's terminal via the `perch claude` launcher that owns it
  keys = async (sock: string, data: string) => (await fetch('http://perch/keys', { unix: sock, method: 'POST', body: data })).ok
  // Sessions whose launcher holds a phone-transferred draft. Every ordinary input path is refused
  // or held while this is set; the launcher's own observation of a settled empty input releases it.
  protectedSessions = new Map<string, { requestId: string; at: number }>()
  private protectionTimers = new Map<string, ReturnType<typeof setInterval>>()
  // Tokens issued by a launcher for a verified empty composer, bound in memory to the requesting
  // phone and session. Never persisted and never logged.
  private draftTokens = new Map<string, { phone: string; session: string; expires: number }>()
  // Bodies that must never reach SQLite (a prepare token), resolved from memory when sealing.
  private transientBodies = new Map<string, unknown>()
  // Phone starts run in a tmux window when tmux is available; injectable so tests can stub it.
  tmux: Tmux | null = null
  // A phone retry loop must not flood watcher.log with the same tmux failure.
  tmuxFallbackLogMs = 60_000
  private tmuxFallbackLogged = new Map<string, number>()
  private tmuxMissingLogged = false
  /// Starts a `perch <agent>` launcher in a tmux window named after the validated session (or
  /// the start ref), falling back to a detached process when tmux is absent or the window cannot
  /// be created. The launcher owns the PTY, keys socket, and screen bridge; it survives a watcher
  /// restart.
  spawnSession = (agent: StartAgent, cwd: string, ref: string, prompt = '', window?: string): StartPty => {
    const perchTs = join(import.meta.dir, 'perch.ts')
    if (this.tmux) {
      // A tmux pane inherits the server's environment, not the watcher's: carry the state root
      // (keys-socket correlation) and PATH (agent lookup) the detached launch would have had.
      const command = [
        'env',
        `PERCH_HOME=${this.perchHome}`,
        ...(process.env.PATH ? [`PATH=${process.env.PATH}`] : []),
        `PERCH_START_REF=${ref}`,
        ...(prompt ? [`PERCH_START_PROMPT=${prompt}`] : []),
        process.execPath, perchTs, agent,
      ]
      const windowLabel = windowName(window ?? ref)
      let reason: string | null = null
      try {
        // A newly created session's first window already runs the launcher; reuse its pane
        // instead of starting a second agent in a second window.
        let pane = this.tmux.ensureSession(cwd, windowLabel, command)
        if (!pane) {
          // null means the session already existed, or creating it failed; lastError is set in
          // the latter case.
          if (this.tmux.lastError) reason = `session setup failed: ${this.tmux.lastError}`
          pane = this.tmux.newWindow(cwd, windowLabel, command)
          if (!pane) reason = `new-window failed: ${this.tmux.lastError ?? 'no pane id returned'}`
        }
        const pid = pane ? this.tmux.panePid(pane) : null
        if (pane && pid) {
          return {
            pid,
            keysSock: join(this.perchHome, 'keys', `${pid}.sock`),
            kill: () => this.tmux?.killPane(pane),
            alive: () => { try { process.kill(pid, 0); return true } catch { return false } },
          }
        }
        if (pane) {
          reason = `pane pid lookup failed: ${this.tmux.lastError ?? 'no pid returned'}`
          this.tmux.killPane(pane)
        }
      } catch (e) {
        reason = `start failed: ${e instanceof Error ? e.message : String(e)}`
      }
      if (reason) this.logTmuxFallback(ref, reason)
    } else if (!this.tmuxMissingLogged) {
      // Once per watcher, not once per start: the log is for the operator noticing why phone
      // sessions are not visible in tmux.
      this.tmuxMissingLogged = true
      console.error(new Date().toISOString(), 'tmux not found; phone sessions will use detached launchers')
    }
    const dir = join(this.perchHome, 'logs')
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const logPath = join(dir, `start-${ref.replace(/[^A-Za-z0-9_-]/g, '_')}.log`)
    const log = openSync(logPath, 'a')
    chmodSync(logPath, 0o600)
    const child = spawn(process.execPath, [perchTs, agent], {
      cwd,
      detached: true,
      stdio: ['ignore', log, log],
      env: {
        ...process.env,
        PERCH_START_REF: ref,
        ...(prompt ? { PERCH_START_PROMPT: prompt } : {}),
      },
    })
    child.unref()
    try { closeSync(log) } catch {}
    const pid = child.pid!
    return {
      pid,
      keysSock: join(this.perchHome, 'keys', `${pid}.sock`),
      kill: () => { try { process.kill(pid, 'SIGTERM') } catch {} },
      alive: () => { try { process.kill(pid, 0); return true } catch { return false } },
    }
  }
  /// Log why a phone start could not use tmux. The reason reaches watcher.log through the
  /// watcher's stderr; a repeated start for the same ref is silenced for `tmuxFallbackLogMs`.
  private logTmuxFallback(ref: string, reason: string) {
    const now = Date.now()
    const last = this.tmuxFallbackLogged.get(ref)
    if (last !== undefined && now - last < this.tmuxFallbackLogMs) return
    this.tmuxFallbackLogged.set(ref, now)
    console.error(new Date().toISOString(), `tmux fallback for ${ref}: ${reason}`)
  }
  // The phone's terminal-menu bridge. `perch claude` serves its visible screen on the same
  // private socket; tests stub this with a canned snapshot.
  screen = async (sock: string): Promise<ScreenSnapshot | null> => {
    try {
      const res = await fetch('http://perch/screen', { unix: sock, signal: AbortSignal.timeout(1500) })
      if (!res.ok) return null
      const body = (await res.json()) as ScreenSnapshot
      return body && Array.isArray(body.lines) ? body : null
    } catch {
      return null
    }
  }
  terminalOpenDelay = 500 // let the command render its menu before the first snapshot
  terminalTtl = 5 * 60_000 // a crashed app must not hold prompts forever
  // A session with a menu sheet open holds queued prompts until close (or the TTL).
  terminalActive = new Set<string>()
  // Which authenticated phone opened the menu. A second phone can read the sheet but only the
  // owner may move it or close it; a stale close must never press keys or release the hold.
  terminalOwners = new Map<string, string>()
  terminalTimers = new Map<string, ReturnType<typeof setTimeout>>()
  // transcript read position per session, and recent texts already sent (the final reply comes
  // from the Stop hook before it's in the transcript; it must not be sent again when it lands)
  // ponytail: in memory; after a watcher restart, reading resumes from the end of the transcript
  read = new Map<string, { path: string; offset: number; sent: string[] }>()
  // agy writes its transcript a few seconds after Stop; poll briefly for the final reply.
  lateReadDelay = 1500
  latePollTimers = new Map<string, ReturnType<typeof setTimeout>>()
  // Desktop agents have no launcher socket to watch. This is only a long cleanup backstop; the
  // phone soft-hides inactive chats, and a killed desktop app is detected by its process anchor.
  desktopCleanupMs = 90 * 24 * 3600_000
  // Sessions whose current turn is an app-generated request, keyed to when it arrived. Their Stop
  // hook is the app's own answer, not a reply, so it must be dropped instead of surfaced.
  generatedTurns = new Map<string, number>()
  // Phone-initiated CLI sessions. One in-flight start at a time avoids hook-file races.
  startTimeoutMs = 20_000
  maxPendingStarts = 1
  maxPhoneSessions = 8
  startTimes: number[] = []
  pendingStarts = new Map<string, PendingStart>()

  constructor(path: string, opts: { home?: string; perchHome?: string; hasRelayConfig?: boolean; machine?: string; env?: Record<string, string | undefined> } = {}) {
    this.db = new Database(path)
    this.home = opts.home ?? process.env.HOME ?? homedir()
    this.perchHome = opts.perchHome ?? opts.home ?? HOME
    this.env = opts.env ?? process.env
    this.hasRelayConfig = opts.hasRelayConfig ?? true
    this.machine = opts.machine
    const tmuxBin = resolveTmux()
    this.tmux = tmuxBin ? new Tmux(tmuxBin, readTmuxConfig(this.perchHome)) : null
    this.db.exec(`
      create table if not exists outbox (seq integer primary key autoincrement, id text unique, json text, relay_acked integer not null default 0, created integer not null default 0);
      create table if not exists inbox (id text primary key, session_id text, type text, body text, state text);
      create table if not exists desktop_echoes (
        seq integer primary key autoincrement, session_id text not null, text text not null,
        phone_msg_id text, created integer not null, consumed integer not null default 0);
      create index if not exists desktop_echoes_session on desktop_echoes(session_id, consumed);
      create table if not exists sessions (id text primary key, cwd text, keys text, composer text, updated text, agent text, agent_desktop integer not null default 0, ended integer not null default 0, anchor_pid integer, anchor_started text, anchor_missing_since text, phone_owned integer not null default 0, announced integer not null default 1, can_receive integer, last_turn_id text, auto_approve integer not null default 0, manual_owner text, context text);
      create table if not exists draft_receipts (
        phone text not null, session text not null, request_id text not null,
        status text not null, created integer not null,
        primary key (phone, session, request_id));
      create table if not exists pending_perms (
        id text primary key, session_id text not null, tool text, input text,
        created integer not null, last_poll integer not null,
        decision text, decided_at integer, expired integer not null default 0,
        terminal integer not null default 0,
        auto_approved integer not null default 0, owner text);
      create table if not exists kv (k text primary key, v text);
      create table if not exists paired_phones (
        pubkey text primary key, name text not null,
        e2e integer not null default 2, phone_echo integer not null default 1,
        token_hash text not null, created integer not null, last_seen integer,
        baseline integer not null default 0, revoked integer not null default 0);
      create table if not exists phone_cursors (
        pubkey text primary key, cursor integer not null default 0);
      create table if not exists pair_codes (
        code_hash text primary key, expires integer not null, created integer not null,
        used integer not null default 0, attempts integer not null default 0);`)
    // Migrate existing outbox tables that predate relay_acked / created.
    const cols = new Set(
      (this.db.query('pragma table_info(outbox)').all() as { name: string }[]).map((c) => c.name),
    )
    if (!cols.has('relay_acked')) this.db.run('alter table outbox add column relay_acked integer not null default 0')
    if (!cols.has('created')) this.db.run('alter table outbox add column created integer not null default 0')
    this.db.run('update outbox set created = ? where created = 0', [Date.now()])

    const sessionCols = new Set(
      (this.db.query('pragma table_info(sessions)').all() as { name: string }[]).map((c) => c.name),
    )
    if (!sessionCols.has('composer')) this.db.run('alter table sessions add column composer text')
    if (!sessionCols.has('agent')) this.db.run('alter table sessions add column agent text')
    if (!sessionCols.has('agent_desktop')) this.db.run('alter table sessions add column agent_desktop integer not null default 0')
    if (!sessionCols.has('ended')) {
      // Before desktop agents, NULL keys meant "ended". Preserve that for existing rows; new
      // desktop sessions set ended=0 explicitly while keeping keys NULL.
      this.db.run('alter table sessions add column ended integer not null default 0')
      this.db.run('update sessions set ended = 1 where keys is null')
    }
    if (!sessionCols.has('anchor_pid')) this.db.run('alter table sessions add column anchor_pid integer')
    if (!sessionCols.has('anchor_started')) this.db.run('alter table sessions add column anchor_started text')
    if (!sessionCols.has('anchor_missing_since')) this.db.run('alter table sessions add column anchor_missing_since text')
    if (!sessionCols.has('phone_owned')) this.db.run('alter table sessions add column phone_owned integer not null default 0')
    // Desktop sessions stay off the phone until real activity: the app's own model requests
    // (prompt suggestions) open hook threads that must not become session cards.
    if (!sessionCols.has('announced')) this.db.run('alter table sessions add column announced integer not null default 1')
    // Last capability advertised for this session, so installing a sidecar or a CLI can refresh
    // the phone without waiting for the desktop app to start a new conversation.
    if (!sessionCols.has('can_receive')) this.db.run('alter table sessions add column can_receive integer')
    // The last COMPLETED Codex turn, from the Stop hook's own turn_id. Never inferred.
    if (!sessionCols.has('last_turn_id')) this.db.run('alter table sessions add column last_turn_id text')
    // Per-chat approval automation: 0 off, 1 read-only allowlist, 2 every approval. Persisted so
    // a watcher restart keeps the level the phone chose.
    if (!sessionCols.has('auto_approve')) this.db.run('alter table sessions add column auto_approve integer not null default 0')
    // Latest model/effort/context usage as JSON, so a newly paired phone can show the current
    // values in its snapshot before the next response refreshes them.
    if (!sessionCols.has('context')) this.db.run('alter table sessions add column context text')

    const permCols = new Set(
      (this.db.query('pragma table_info(pending_perms)').all() as { name: string }[]).map((c) => c.name),
    )
    // CLI approvals the terminal owns: the phone answer is relayed as a key, not hook output.
    if (!permCols.has('terminal')) this.db.run('alter table pending_perms add column terminal integer not null default 0')
    // A terminal approval answered by the session's own automation. Its row stays pending so the
    // prompt is found and deduped, but it is never replayed to a phone as a card.
    if (!permCols.has('auto_approved')) this.db.run('alter table pending_perms add column auto_approved integer not null default 0')

    let directId = this.get('direct_id')
    if (!directId) {
      directId = `dev_local_${randomBytes(8).toString('hex')}`
      this.set('direct_id', directId)
    }
    this.directId = directId
    this.away = this.get('away') === '1'
    this.scrubPredictionState()
    if (!sessionCols.has('manual_owner') || !permCols.has('owner')) {
      this.db.transaction(() => {
        // The old shared switch identifies no particular phone. Return unanswered desktop
        // hooks to the app, remove undelivered cards and close any already shown on phones.
        if (!permCols.has('owner')) {
          this.db.run('alter table pending_perms add column owner text')
          const pending = this.db.query(`update pending_perms set expired = 1, decided_at = ?
            where decision is null and expired = 0 and session_id in
              (select id from sessions where agent_desktop = 1)
            returning id, session_id`).all(Date.now()) as { id: string; session_id: string }[]
          this.db.run(`delete from outbox where json_extract(json, '$.type') = 'needs_attention'
            and json_extract(json, '$.session_id') in (select id from sessions where agent_desktop = 1)`)
          for (const row of pending) this.emit('request_expired', row.session_id, { request_id: row.id })
        }
        if (!sessionCols.has('manual_owner')) {
          this.db.run('alter table sessions add column manual_owner text')
          if (sessionCols.has('manual_approvals')) {
            const reset = this.db.query(`update sessions set manual_approvals = 0 where manual_approvals = 1
              returning id, ended`).all() as { id: string; ended: number }[]
            for (const row of reset) if (!row.ended) this.reannounce(row.id)
          }
        }
      })()
    }
    // Draft receipts only suppress duplicate writes inside the request lifetime.
    this.db.run('delete from draft_receipts where created < ?', [Date.now() - 10 * 60_000])
  }

  routingId(): string {
    return this.machineId ?? this.directId
  }

  get(k: string) {
    return (this.db.query('select v from kv where k = ?').get(k) as { v: string } | null)?.v
  }
  set(k: string, v: string) {
    this.db.run('insert or replace into kv values (?, ?)', [k, v])
  }

  private message(type: string, session_id: string | null, body: any, notify = false, to?: string[], snapshot = false, partial = false): Msg {
    return {
      id: randomUUID(), type, session_id, body, ts: new Date().toISOString(),
      ...(notify ? { notify: true } : {}),
      ...(to?.length ? { to } : {}),
      ...(snapshot ? { snapshot: true } : {}),
      ...(partial ? { partial: true } : {}),
    }
  }

  /// Writes a prepared message to the outbox. `relay_acked` marks rows the relay must not be sent
  /// (an old relay drops the type without acknowledging it, which would retry forever); direct
  /// phones still read them from the same table.
  private storeMessage(m: Msg, relayAcked = false, inMemoryBody?: unknown) {
    if (inMemoryBody !== undefined) this.transientBodies.set(m.id, inMemoryBody)
    const row = inMemoryBody === undefined ? m : { ...m, body: { receipt: m.type } }
    this.db.run('insert into outbox (id, json, relay_acked, created) values (?, ?, ?, ?)',
      [m.id, JSON.stringify(row), relayAcked ? 1 : 0, Date.now()])
    this.onOutbox()
    for (const wake of [...this.directWaiters]) wake()
  }

  /// The body to seal is resolved from memory first, so a token never has to exist at rest.
  outboxMessage(json: string): Msg {
    const m = JSON.parse(json) as Msg
    const live = this.transientBodies.get(m.id)
    if (live !== undefined) m.body = live
    return m
  }

  emit(type: string, session_id: string | null, body: any, notify = false, to?: string[], snapshot = false, partial = false) {
    if (!this.hasRelayConfig && this.localPhones().length === 0) return
    this.storeMessage(this.message(type, session_id, body, notify, to, snapshot, partial))
  }

  /// Whether `update_progress` can go to the relay. Protocol 6 acknowledges it; a relay from
  /// before that drops the row without acknowledging, leaving it to retry forever. Until the
  /// handshake completes the message is still queued (it may be a new relay); after it, an older
  /// relay gets the row marked relay-acked so only directly paired phones receive it.
  private relayTakesProgress(): boolean {
    return !this.hasRelayConfig || !this.relayHandshake || this.relayProtocol >= 6
  }

  /// Whether `session_context` can go to the relay. Protocol 10 acknowledges it; an older relay
  /// drops the row without acknowledging, leaving it to retry forever and eventually filling the
  /// outbox's upload window ahead of real replies. Directly paired phones still read the row.
  private relayTakesContext(): boolean {
    return !this.hasRelayConfig || !this.relayHandshake || this.relayProtocol >= 10
  }

  /// Progress for a client update. The app keys by machine, so a CLI-driven update (which has no
  /// session) shows on the same card as a phone-driven one.
  emitUpdateProgress(phase: string, percent: number, session_id: string | null = null) {
    // With no directly paired phone there is nowhere for an unsupported checkpoint to go.
    if (!this.relayTakesProgress() && this.localPhones().length === 0) return
    const m = this.message('update_progress', session_id, {
      machine: this.machine ?? hostname(),
      phase,
      percent: Math.max(0, Math.min(100, Math.round(percent))),
    })
    this.storeMessage(m, !this.relayTakesProgress())
  }

  // The phone's live turn indicator is fed from here: the same set that gates typing also says
  // whether Claude is actually working. Emit only when the state flips and the relay understands it
  // (or when serving local phones with no relay configured).
  setActive(session_id: string, active: boolean) {
    const was = this.active.has(session_id)
    if (active) this.active.add(session_id)
    else this.active.delete(session_id)
    if (was !== active && (this.relayProtocol >= 4 || (!this.hasRelayConfig && this.localPhones().length > 0))) {
      this.emit('turn', session_id, { working: active })
    }
  }

  // Publish the session's own slash commands. A new session always gets one; later hooks only send
  // it when the set changed (say, the agent created a skill during the turn).
  refreshCommands(session_id: string, cwd: string | null | undefined, force = false, to?: string[], snapshot = false) {
    if (!cwd) return
    const agent = (this.db.query('select agent from sessions where id = ?').get(session_id) as { agent: string | null } | null)?.agent ?? 'claude'
    let commands: CommandInfo[]
    try { commands = agent === 'claude' ? discoverCommands(cwd, this.home) : [] } catch { return }
    const key = JSON.stringify(commands)
    if (!force && this.sentCommands.get(session_id) === key) return
    this.sentCommands.set(session_id, key)
    this.emit('commands', session_id, { commands }, false, to, snapshot)
  }

  /// A phone that pairs after messages were sent cannot open them: each body is sealed for the
  /// phones that existed at send time. Give the new phone the live state it missed, sealed only to
  /// it so existing phones do not get duplicate session cards or approval dialogs. History is not
  /// replayed; it arrives through iCloud sync or an export.
  snapshotTo(phone: string) {
    const to = [phone]
    const live = this.db.query(`select id, cwd, agent, agent_desktop, composer, last_turn_id, auto_approve, manual_owner, context from sessions where ended = 0 and announced = 1 order by updated desc`)
      .all() as { id: string; cwd: string; agent: string | null; agent_desktop: number; composer: string | null; last_turn_id: string | null; auto_approve: number; manual_owner: string | null; context: string | null }[]
    for (const s of live) {
      this.emitSessionStart(s.id, s.manual_owner, {
        cwd: s.cwd,
        machine: this.machine ?? hostname(),
        agent: s.agent ?? 'claude',
        agent_desktop: s.agent_desktop === 1,
        ...this.capabilityBody(s.agent, s.agent_desktop === 1, s.composer),
        ...(s.last_turn_id ? { last_turn_id: s.last_turn_id } : {}),
        ...this.autoApproveField(s.auto_approve),
        ...this.contextField(s.context),
      }, phone)
      this.refreshCommands(s.id, s.cwd, true, to, true)
    }
    for (const [request_id, p] of this.perms) {
      if (p.owner && p.owner !== phone) continue
      this.emit('needs_attention', p.session, { request_id, tool_name: p.tool, tool_input: p.input }, false, to, true)
    }
    // Polled approvals live in pending_perms, not this.perms; replay the live ones too. An
    // automation-answered terminal prompt is pending for dedupe, not for the phone.
    const pending = this.db.query(
      `select id, session_id, tool, input, owner from pending_perms where decision is null and expired = 0 and auto_approved = 0`,
    ).all() as { id: string; session_id: string; tool: string; input: string; owner: string | null }[]
    for (const p of pending) {
      if ((p.owner && p.owner !== phone) || this.perms.has(p.id)) continue
      let input: unknown = null
      try { input = JSON.parse(p.input) } catch {}
      this.emit('needs_attention', p.session_id, { request_id: p.id, tool_name: p.tool, tool_input: input }, false, to, true)
    }
    this.emit('presence', null, { away: this.away }, false, to, true)
  }

  // Forward the agent's text written since the last look: replies between tool calls never reach
  // the Stop hook, which only carries the last one. Sent as partial replies (the turn goes on).
  texts(session_id: string, path?: string | null, final?: string) {
    if (!path) return
    let r = this.read.get(session_id)
    if (!r || r.path !== path) {
      let size = 0
      try { size = statSync(path).size } catch {}
      this.read.set(session_id, (r = { path, offset: size, sent: [] })) // new or resumed: skip history
    }
    const { texts, offset } = readTexts(path, r.offset)
    r.offset = offset
    let seen = false
    for (const text of texts) {
      const i = r.sent.indexOf(text)
      if (i >= 0) { r.sent.splice(i, 1); continue }
      if (text === final && !seen) { seen = true; continue }
      this.emit('agent_reply', session_id, { text, partial: true }, this.away, undefined, false, true)
    }
    if (final && !seen) { r.sent.push(final); if (r.sent.length > 10) r.sent.shift() }
    this.refreshContext(session_id, path)
  }

  /// Advance the transcript read position past output that must not surface (the answer to one of
  /// the app's own requests), without emitting any reply.
  private skipTexts(session_id: string, path?: string | null) {
    if (!path) return
    let size = 0
    try { size = statSync(path).size } catch { return }
    const r = this.read.get(session_id)
    if (r && r.path === path) { r.offset = size; r.sent = [] }
    else this.read.set(session_id, { path, offset: size, sent: [] })
  }

  /// Read new assistant text without a Stop-hook final, marking the last block final. Used for
  /// agents whose transcript is the only reply source (Antigravity), including a late write.
  lateTexts(session_id: string, path?: string | null): boolean {
    if (!path) return false
    let r = this.read.get(session_id)
    if (!r || r.path !== path) {
      let size = 0
      try { size = statSync(path).size } catch {}
      this.read.set(session_id, (r = { path, offset: size, sent: [] }))
    }
    const { texts, offset } = readTexts(path, r.offset)
    r.offset = offset
    this.refreshContext(session_id, path)
    const fresh: string[] = []
    for (const text of texts) {
      const i = r.sent.indexOf(text)
      if (i >= 0) { r.sent.splice(i, 1); continue }
      fresh.push(text)
    }
    if (!fresh.length) return false
    fresh.forEach((text, i) => {
      this.emit('agent_reply', session_id, { text, partial: i < fresh.length - 1 }, this.away)
    })
    return true
  }

  /// Reads the agent's own local file after a response and publishes model/effort/context usage
  /// when it changed. The phone only needs the latest value; stale values are worse than none.
  private refreshContext(session_id: string, path?: string | null) {
    if (!path) return
    const row = this.db.query('select agent, context, announced from sessions where id = ?').get(session_id) as
      { agent: string | null; context: string | null; announced: number } | null
    if (!row) return
    const next = contextFromTranscript(path, row.agent)
    if (!next || !Object.keys(next).length) return
    let prev: SessionContext | null = null
    try { prev = row.context ? JSON.parse(row.context) : null } catch { prev = null }
    // A short tail may include only usage. Carry forward fields only for the same model.
    const merged: SessionContext = next.model && next.model !== prev?.model ? next : { ...prev, ...next }
    if (JSON.stringify(prev) === JSON.stringify(merged)) return
    this.db.run('update sessions set context = ? where id = ?', [JSON.stringify(merged), session_id])
    // A later real prompt will announce this context in its snapshot. An app-generated
    // thread must never leak onto the phone through a usage update.
    if (!row.announced) return
    if (!this.hasRelayConfig && this.localPhones().length === 0) return
    const m = this.message('session_context', session_id, merged, false)
    this.storeMessage(m, !this.relayTakesContext())
  }

  /// The wire field for a session_start snapshot; omitted when no usage has been read yet.
  contextField(value: unknown): { context?: SessionContext } {
    if (typeof value !== 'string' || !value) return {}
    try {
      const parsed = JSON.parse(value)
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? { context: parsed } : {}
    } catch { return {} }
  }

  private clearLatePoll(session_id: string) {
    const timer = this.latePollTimers.get(session_id)
    if (timer) clearTimeout(timer)
    this.latePollTimers.delete(session_id)
  }

  private pollLateTexts(session_id: string, path: string | null | undefined, attempt = 0) {
    if (!path || attempt > 12) return
    this.clearLatePoll(session_id)
    const timer = setTimeout(() => {
      this.latePollTimers.delete(session_id)
      const ended = (this.db.query('select ended from sessions where id = ?').get(session_id) as { ended: number } | null)?.ended
      if (ended === 1) return
      if (!this.lateTexts(session_id, path)) this.pollLateTexts(session_id, path, attempt + 1)
    }, this.lateReadDelay)
    timer.unref?.()
    this.latePollTimers.set(session_id, timer)
  }

  // ---- called by hooks ----

  sessionStart({ session_id, cwd, keys, transcript, source, agent, agent_desktop, anchor }: {
    session_id: string; cwd: string; keys: string | null; transcript?: string | null; source?: string
    agent?: string; agent_desktop?: boolean; anchor?: { pid: number; started: string } | null
  }) {
    this.claim(session_id, keys)
    this.clearLatePoll(session_id)
    this.confirmed = this.confirmed.filter((c) => c.session !== session_id)
    this.turnPrompt.delete(session_id)
    this.setActive(session_id, false) // a fresh (or resumed) session starts idle
    if (source === 'compact') {
      // `/compact` rewrites (or replaces) the transcript with a summary of the old history. Pin the
      // read position to the end now: the summary isn't a new reply, and pinning here (rather than
      // lazily at the next hook) keeps the first text the agent writes afterwards.
      if (transcript) {
        let size = 0
        try { size = statSync(transcript).size } catch {}
        this.read.set(session_id, { path: transcript, offset: size, sent: [] })
      } else {
        this.read.delete(session_id)
      }
      this.emit('compact', session_id, {}, this.away)
    } else {
      this.texts(session_id, transcript)
    }
    const existing = this.db.query('select agent, agent_desktop, anchor_pid, anchor_started, phone_owned, keys, cwd, announced, last_turn_id, auto_approve, manual_owner, context from sessions where id = ?')
      .get(session_id) as { agent: string | null; agent_desktop: number; anchor_pid: number | null; anchor_started: string | null; phone_owned: number; keys: string | null; cwd: string | null; announced: number; last_turn_id: string | null; auto_approve: number | null; manual_owner: string | null; context: string | null } | null
    const agentName = agent ?? existing?.agent ?? 'claude'
    const agentDesktop = agent_desktop ?? existing?.agent_desktop === 1
    // A new launcher process for the same session id is a new terminal: the old draft and the
    // protection that guarded it are gone. Never carry either across a resume/fork/switch.
    if (existing?.keys && keys && existing.keys !== keys) {
      this.clearProtection(session_id)
      for (const [token, record] of this.draftTokens) if (record.session === session_id) this.draftTokens.delete(token)
    }
    const anchorPid = anchor?.pid ?? existing?.anchor_pid ?? null
    const anchorStarted = anchor?.started ?? existing?.anchor_started ?? null
    // Only a re-fired start from the same launcher socket in the same folder (compact/resume) keeps
    // phone ownership. A different keys socket is a new process and needs a fresh phone start.
    const phoneOwned = existing?.phone_owned === 1 && keys !== null &&
      existing.keys === keys && existing.cwd === cwd ? 1 : 0
    // A new desktop session is held back: the app may have opened this thread for its own model
    // request (a suggested next message), which must never become a card. A real prompt or tool
    // announces it through `announce()`.
    const announced = existing ? existing.announced === 1 : !agentDesktop
    // Only an attached launcher creates a composer socket. A detached/phone-started terminal, an
    // old launcher, or a non-CLI adapter has no transfer surface at all.
    const composerSock = this.composerSocketFor(keys)
    const composer = composerSock && existsSync(composerSock) ? composerSock : null
    const capability = this.capabilityBody(agentName, agentDesktop, composer)
    const canReceive = capability.can_receive_prompts ? 1 : 0
    this.db.run(
      `insert or replace into sessions
        (id, cwd, keys, composer, updated, agent, agent_desktop, ended, anchor_pid, anchor_started, anchor_missing_since, phone_owned, announced, can_receive, last_turn_id, auto_approve, manual_owner, context)
        values (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, null, ?, ?, ?, ?, ?, ?, ?)`,
      [session_id, cwd, keys, composer, new Date().toISOString(), agentName, agentDesktop ? 1 : 0, anchorPid, anchorStarted, phoneOwned, announced ? 1 : 0, canReceive, existing?.last_turn_id ?? null, existing?.auto_approve ?? 0, agentDesktop ? existing?.manual_owner ?? null : null, existing?.context ?? null],
    )
    // A CLI launcher has no hook-provided app anchor. The keys socket is named after the launcher
    // pid, so record that process's start time: a reused pid after a reboot must not look alive.
    // A hook anchor (desktop apps) is always kept as-is.
    if (!anchor) {
      const keyPid = keys ? Number(/(\d+)\.sock$/.exec(keys)?.[1]) : NaN
      if (Number.isInteger(keyPid)) {
        const started = processStartTime(keyPid)
        if (started && (anchorPid !== keyPid || anchorStarted !== started)) {
          this.db.run('update sessions set anchor_pid = ?, anchor_started = ? where id = ?',
            [keyPid, started, session_id])
        }
      }
    }
    if (announced) {
      this.emitSessionStart(session_id, agentDesktop ? existing?.manual_owner : null, {
        cwd, machine: this.machine ?? hostname(), agent: agentName, agent_desktop: agentDesktop,
        ...capability,
        ...(existing?.last_turn_id ? { last_turn_id: existing.last_turn_id } : {}),
        ...this.autoApproveField(existing?.auto_approve),
        ...this.contextField(existing?.context),
      })
      this.refreshCommands(session_id, cwd, true)
    }
    this.resolvePendingStart(keys, session_id, cwd)
  }

  /// Whether phone prompts can actually reach this session. CLI sessions are typed into their
  /// PTY; a desktop session needs an adapter that can queue a prompt through the app itself.
  canReceivePrompts(agent: string | null, agentDesktop: boolean): boolean {
    if (!agentDesktop) return true
    return this.desktopPromptStatus(agent).available
  }

  /// Config-level availability plus, for managed sidecars, a cached runtime health check. The
  /// check never blocks: a stale or missing result starts a background probe and reports
  /// unavailable until the bridge answers, then `refreshCapabilities` re-advertises the session.
  desktopPromptStatus(agent: string | null): { available: boolean; reason?: string } {
    const adapter = getAdapter(agent)
    const opts = { homeDir: this.home, perchHome: this.perchHome }
    if (!adapter?.sendDesktopPrompt) {
      return { available: false, reason: 'This desktop app does not accept prompts from Perch.' }
    }
    if (adapter.desktopPromptAvailable?.(opts) === false) {
      return {
        available: false,
        reason: adapter.desktopPromptUnavailableReason?.(opts) ?? 'Desktop prompt delivery is not available.',
      }
    }
    if (!adapter.desktopPromptHealth) return { available: true }
    const state = this.desktopHealth.get(adapter.id)
    if (!state || Date.now() - state.at >= this.desktopHealthTtlMs) void this.probeDesktopHealth(adapter.id)
    if (state?.ok) return { available: true }
    return {
      available: false,
      reason: adapter.desktopPromptUnavailableReason?.(opts) ?? 'The desktop app is not ready for prompts.',
    }
  }

  private async probeDesktopHealth(agent: string): Promise<void> {
    const adapter = getAdapter(agent)
    const health = adapter?.desktopPromptHealth
    if (!adapter || !health) return
    const previous = this.desktopHealth.get(agent)
    if (previous?.checking) return
    const opts = { homeDir: this.home, perchHome: this.perchHome }
    if (adapter.desktopPromptAvailable?.(opts) === false) {
      this.desktopHealth.set(agent, { ok: false, at: Date.now(), checking: false })
      return
    }
    this.desktopHealth.set(agent, { ok: previous?.ok ?? false, at: previous?.at ?? 0, checking: true })
    let ok = false
    try { ok = await health(opts) } catch { ok = false }
    this.desktopHealth.set(agent, { ok, at: Date.now(), checking: false })
    if ((previous?.ok ?? false) !== ok) this.refreshCapabilities()
  }

  /// Refreshes sidecar health for every agent with a live desktop session. Called periodically so
  /// a sidecar that starts, crashes or is disabled is reflected on the phone without a new hook.
  async probeDesktopHealthAll(): Promise<void> {
    const rows = this.db.query(
      `select distinct agent from sessions where ended = 0 and agent_desktop = 1`,
    ).all() as { agent: string | null }[]
    for (const r of rows) {
      if (getAdapter(r.agent)?.desktopPromptHealth) await this.probeDesktopHealth(r.agent ?? '')
    }
  }

  /// The composer socket the launcher derives from its keys socket. It exists only for an attached
  /// interactive terminal; callers still check `existsSync` so an old launcher is never probed.
  private composerSocketFor(keys: string | null): string | null {
    if (!keys || !keys.endsWith('.sock')) return null
    return `${keys.slice(0, -'.sock'.length)}.composer.sock`
  }

  private composerSocket(session: string): string | null {
    return (this.db.query('select composer from sessions where id = ?').get(session) as
      { composer: string | null } | null)?.composer ?? null
  }

  private capabilityBody(agent: string | null, desktop: boolean, composer: string | null = null): {
    can_receive_prompts: boolean
    can_receive_reason?: string
    composer_predictions?: Record<string, unknown>
    composer_transfer?: Record<string, unknown>
    auto_approve_supported: boolean
    manual_approvals_supported: boolean
  } {
    if (!desktop) {
      // One-time draft transfer is implemented for the two CLI layouts the composer reader can
      // positively identify. A launcher without a composer socket advertises nothing.
      const name = (agent ?? 'claude').toLowerCase()
      if (composer && (name === 'claude' || name === 'codex')) {
        return {
          can_receive_prompts: true,
          composer_transfer: { supported: true, agents: ['claude', 'codex'] },
          auto_approve_supported: true,
          manual_approvals_supported: false,
        }
      }
      return { can_receive_prompts: true, auto_approve_supported: true, manual_approvals_supported: false }
    }
    const status = this.desktopPromptStatus(agent)
    // Approval hooks answer a CLI directly; the ChatGPT app registers a PermissionRequest hook
    // too, so it is offered the same setting. Antigravity Desktop's PreToolUse is a policy gate,
    // not an approval prompt, so it stays without approval automation.
    const name = (agent ?? '').toLowerCase()
    const autoApproveSupported = name === 'codex'
    // Both desktop apps hook their approvals, so the chat can choose who answers the ones
    // automation leaves alone: the app's own prompt or this phone.
    const manualApprovalsSupported = name === 'codex' || name === 'antigravity'
    const body: {
      can_receive_prompts: boolean
      can_receive_reason?: string
      composer_predictions?: Record<string, unknown>
      composer_transfer?: Record<string, unknown>
      auto_approve_supported: boolean
      manual_approvals_supported: boolean
    } = {
      can_receive_prompts: status.available,
      auto_approve_supported: autoApproveSupported,
      manual_approvals_supported: manualApprovalsSupported,
      ...(!status.available && status.reason ? { can_receive_reason: status.reason } : {}),
    }
    // Composer predictions are only meaningful for a ChatGPT app conversation. `supported`
    // describes this laptop's control support; each provider says whether it can run here. The
    // top-level legacy fields mirror native so an older phone still understands the message.
    if ((agent ?? '').toLowerCase() === 'codex') {
      const native = this.predictionStatus
      const independent = this.independentPredictionStatus
      body.composer_predictions = {
        supported: true,
        available: native.available,
        provider: 'native',
        generates_text: true,
        ...(native.available || !native.reason ? {} : { reason: native.reason }),
        providers: {
          native: {
            available: native.available,
            generates_text: true,
            ...(native.available || !native.reason ? {} : { reason: native.reason }),
          },
          independent: {
            available: independent.available,
            generates_text: true,
            ...(independent.available || !independent.reason ? {} : { reason: independent.reason }),
            ...(independent.available && independent.model ? { model: independent.model } : {}),
            ...(independent.available && independent.endpoint ? { endpoint: independent.endpoint } : {}),
          },
        },
      }
    }
    return body
  }

  async probePrediction(): Promise<void> {
    const provider = this.predictionProvider
    if (!provider) {
      this.setPredictionStatus({
        available: false,
        reason: 'Native composer predictions are not configured on this computer.',
        generatesText: true,
      })
      return
    }
    let next: PredictionAvailability
    try { next = await provider.availability() } catch (e) {
      next = {
        available: false,
        reason: e instanceof Error ? e.message : String(e),
        generatesText: true,
      }
    }
    this.setPredictionStatus(next)
  }

  async probeIndependentPrediction(): Promise<void> {
    const provider = this.independentPredictionProvider
    if (!provider) {
      this.setIndependentPredictionStatus({
        available: false,
        reason: 'Independent composer predictions are not configured on this computer.',
        generatesText: true,
      })
      return
    }
    let next: PredictionAvailability
    try { next = await provider.availability() } catch (e) {
      next = {
        available: false,
        reason: e instanceof Error ? e.message : String(e),
        generatesText: true,
      }
    }
    this.setIndependentPredictionStatus(next)
  }

  private setIndependentPredictionStatus(next: PredictionAvailability) {
    const changed = next.available !== this.independentPredictionStatus.available ||
      (next.reason ?? '') !== (this.independentPredictionStatus.reason ?? '') ||
      (next.model ?? '') !== (this.independentPredictionStatus.model ?? '') ||
      (next.endpoint ?? '') !== (this.independentPredictionStatus.endpoint ?? '')
    this.independentPredictionStatus = next
    if (changed) this.refreshPredictionCapabilities()
  }

  private setPredictionStatus(next: PredictionAvailability) {
    const changed = next.available !== this.predictionStatus.available ||
      (next.reason ?? '') !== (this.predictionStatus.reason ?? '')
    this.predictionStatus = next
    if (changed) this.refreshPredictionCapabilities()
  }

  /// Re-advertises ChatGPT app sessions when prediction availability changes. `can_receive`
  /// did not change, so `refreshCapabilities` would skip these rows.
  private refreshPredictionCapabilities() {
    const rows = this.db.query(
      `select id, cwd, agent, last_turn_id, auto_approve, manual_owner, context from sessions
        where ended = 0 and announced = 1 and agent_desktop = 1 and lower(agent) = 'codex'`,
    ).all() as { id: string; cwd: string | null; agent: string | null; last_turn_id: string | null; auto_approve: number; manual_owner: string | null; context: string | null }[]
    for (const r of rows) {
      this.emitSessionStart(r.id, r.manual_owner, {
        cwd: r.cwd, machine: this.machine ?? hostname(), agent: r.agent ?? 'codex',
        agent_desktop: true,
        ...this.capabilityBody(r.agent, true),
        ...(r.last_turn_id ? { last_turn_id: r.last_turn_id } : {}),
        ...this.autoApproveField(r.auto_approve),
        ...this.contextField(r.context),
      })
    }
  }

  private predictionKey(
    session: string,
    sourceTurn: string,
    provider: PredictionProviderId,
    from: string,
    contextDigest?: string,
  ): string {
    const base = `${session}\0${sourceTurn}\0${provider}`
    // Independent generation sends the calling phone's own transcript. Keep the authenticated
    // pairing and a digest of the normalized context in the key so two phones, or two different
    // transcripts, can never share a model call or receive each other's result.
    return provider === 'independent' ? `${base}\0${from}\0${contextDigest ?? ''}` : base
  }

  private emitPredictionReply(
    session: string,
    phone: string,
    requestId: string,
    sourceTurn: string,
    provider: string,
    expiresAt: number,
    status: string,
    extra: { text?: string | null; reason?: string } = {},
  ) {
    const m = this.message('composer_prediction', session || null, {
      ref: requestId,
      request_id: requestId,
      source_turn_id: sourceTurn,
      provider,
      status,
      expires_at: expiresAt,
      ...(extra.text !== undefined ? { text: extra.text } : {}),
      ...(extra.reason ? { error: extra.reason } : {}),
    }, false, [phone])
    this.storeMessage(m)
    // A suggestion is short-lived. If the phone is not reachable before the deadline, drop the
    // plaintext row instead of retaining it in the outbox indefinitely. The relay row, if any,
    // holds only the phone's encrypted copy and is ignored without a matching waiter.
    const timer = setTimeout(() => this.db.run('delete from outbox where id = ?', [m.id]), 60_000)
    ;(timer as { unref?: () => void }).unref?.()
  }

  /// Resolves one coalesced prediction and sends each requester its own request id. The phone
  /// binds replies to the pairing that asked; a different phone cannot open this body. The
  /// operation is passed in (not just its key): a late result from a replaced request must not
  /// settle the operation now holding that key.
  private finishPrediction(
    key: string,
    req: PredictionOp,
    status: string,
    extra: { text?: string | null; reason?: string } = {},
  ) {
    if (this.predictionRequests.get(key) !== req) return
    this.predictionRequests.delete(key)
    if (req.timer) clearTimeout(req.timer)
    try { req.controller.abort() } catch {}
    let finalStatus = status
    let finalExtra = extra
    if (status === 'completed') {
      // Recheck the deadline after generation: the model may have finished after the phone
      // stopped waiting. Never transmit or deliver a suggestion past the operation deadline.
      if (Date.now() >= req.expiresAt) {
        finalStatus = 'expired'
        finalExtra = { reason: 'The prediction deadline passed.' }
      } else {
        // Recheck freshness after generation: a new prompt or a newer Stop may have superseded
        // this source turn while the model was working. The phone revalidates too, but never send
        // a completed suggestion for a turn the laptop already knows is stale.
        const fresh = this.db.query('select ended, last_turn_id from sessions where id = ?')
          .get(req.session) as { ended: number; last_turn_id: string | null } | null
        if (!fresh || fresh.ended || fresh.last_turn_id !== req.sourceTurn) {
          finalStatus = 'cancelled'
          finalExtra = { reason: 'That turn is no longer current.' }
        }
      }
    }
    for (const [, requester] of req.requesters) {
      // Coalescing uses the earliest requester deadline, so a completed result normally arrives
      // in time for everyone. Recheck each requester anyway: no phone should receive an answer
      // after the expiry it asked for.
      const expired = Date.now() >= requester.expiresAt
      this.emitPredictionReply(req.session, requester.phone, requester.requestId,
        req.sourceTurn, req.provider, requester.expiresAt,
        expired ? 'expired' : finalStatus,
        expired ? { reason: 'The prediction deadline passed.' } : finalExtra)
    }
  }

  private cancelPredictionsForSession(session: string, reason: string) {
    for (const [key, req] of [...this.predictionRequests]) {
      if (req.session === session) this.finishPrediction(key, req, 'cancelled', { reason })
    }
  }

  /// Phone → laptop: ask for a composer suggestion for one completed Codex turn. Everything is
  /// revalidated here; the phone's eligibility checks are not trusted, and the request is bound to
  /// the authenticated pairing that sent it.
  private handlePredictionRequest(m: Msg, from: string | undefined) {
    if (!from || !this.phones()?.some((p) => p.pubkey === from)) return
    const body = m.body ?? {}
    const session = m.session_id ?? ''
    const requestId = typeof body.request_id === 'string' ? body.request_id : m.id
    const sourceTurn = typeof body.source_turn_id === 'string' ? body.source_turn_id : ''
    const requestedProvider = typeof body.provider === 'string' ? body.provider : ''
    const provider: PredictionProviderId | null =
      requestedProvider === 'native' || requestedProvider === 'independent' ? requestedProvider : null
    const now = Date.now()
    const requestedExpiry = Number(body.expires_at)
    // Reject a missing, non-finite or already-elapsed deadline BEFORE clamping. A stale queued
    // request must never become a fresh one (with a new model call) just because it arrived late.
    const validExpiry = Number.isFinite(requestedExpiry) && requestedExpiry > now
    const expiresAt = validExpiry
      ? Math.min(requestedExpiry, now + 15_000)
      : Number.isFinite(requestedExpiry) ? requestedExpiry : now
    const reply = (status: string, extra: { text?: string | null; reason?: string } = {}) =>
      this.emitPredictionReply(session, from, requestId, sourceTurn, provider ?? 'native', expiresAt, status, extra)
    if (!provider) return reply('unavailable', { reason: 'This prediction provider is not supported.' })
    if (body.opt_in !== true) return reply('unavailable', { reason: 'Composer predictions are off.' })
    if (!session) return reply('unavailable', { reason: 'No conversation was specified.' })
    if (!validExpiry) return reply('expired', { reason: 'The prediction request has expired.' })
    const row = this.db.query(
      'select agent, agent_desktop, ended, announced, can_receive, last_turn_id from sessions where id = ?',
    ).get(session) as {
      agent: string | null; agent_desktop: number; ended: number; announced: number
      can_receive: number | null; last_turn_id: string | null
    } | null
    if (!row || (row.agent ?? '').toLowerCase() !== 'codex' || row.agent_desktop !== 1 || row.announced !== 1) {
      return reply('unavailable', { reason: 'Composer predictions are available only for an open ChatGPT app conversation.' })
    }
    if (row.ended) return reply('unavailable', { reason: 'This conversation has ended.' })
    if (row.can_receive !== 1) {
      return reply('unavailable', { reason: 'This conversation cannot receive prompts right now.' })
    }
    if (!sourceTurn || row.last_turn_id !== sourceTurn) {
      return reply('unavailable', { reason: 'That turn is no longer the latest completed turn.' })
    }
    if (this.active.has(session)) return reply('unavailable', { reason: 'A turn is already active.' })
    if (this.db.query(
      `select 1 from inbox where session_id = ? and state in ('queued', 'submitting') limit 1`,
    ).get(session)) {
      return reply('unavailable', { reason: 'A new message is waiting.' })
    }
    const status = provider === 'native' ? this.predictionStatus : this.independentPredictionStatus
    const providerObj = provider === 'native' ? this.predictionProvider : this.independentPredictionProvider
    if (!status.available) {
      return reply('unavailable', { reason: status.reason ?? 'This prediction provider is unavailable.' })
    }
    if (!providerObj) return reply('unavailable', { reason: 'This prediction provider is not configured on this computer.' })
    // Independent generation needs the phone's bounded recent transcript. Native identities the
    // thread directly; the watcher never sends context to it.
    let context: PredictionMessage[] | undefined
    if (provider === 'independent') {
      const normalized = normalizePredictionContext(body.context)
      if (!normalized) {
        return reply('failed', { reason: 'The recent conversation could not be used for an independent prediction.' })
      }
      context = normalized
    }

    const contextDigest = context ? sha256Hex(JSON.stringify(context)) : undefined
    const key = this.predictionKey(session, sourceTurn, provider, from, contextDigest)
    let req = this.predictionRequests.get(key)
    if (!req) {
      // Re-check immediately before the provider is touched. Setup above is synchronous today,
      // but no model call may start once this requester's deadline has passed.
      if (Date.now() >= expiresAt) return reply('expired', { reason: 'The prediction request has expired.' })
      const op: PredictionOp = {
        session, sourceTurn, provider, expiresAt, timer: null,
        controller: new AbortController(), requesters: new Map(),
      }
      req = op
      this.predictionRequests.set(key, op)
      op.timer = setTimeout(() => this.finishPrediction(key, op, 'expired'), Math.max(0, op.expiresAt - Date.now()))
      void providerObj.request({
        sessionId: session,
        sourceTurnId: sourceTurn,
        deadline: op.expiresAt,
        signal: op.controller.signal,
        ...(provider === 'independent' ? { callerId: from } : {}),
        ...(context ? { context } : {}),
      }).then((result) => {
        // A late completion from a cancelled, expired or replaced operation must not settle the
        // operation that now holds this key.
        if (this.predictionRequests.get(key) !== op) return
        if (result.status === 'completed') this.finishPrediction(key, op, 'completed', { text: result.text ?? null })
        else if (result.status === 'failed') this.finishPrediction(key, op, 'failed', { reason: result.reason })
        else if (result.status === 'unavailable') {
          if (provider === 'independent') {
            // A rejected key or a misconfigured endpoint is a setup problem; surface it in the
            // capability until the periodic config probe re-evaluates it.
            this.setIndependentPredictionStatus({
              available: false,
              reason: result.reason ?? 'Independent predictions are unavailable.',
              generatesText: true,
            })
          }
          this.finishPrediction(key, op, 'unavailable', { reason: result.reason })
        } else if (result.status === 'cancelled') this.finishPrediction(key, op, 'cancelled', { reason: result.reason })
        else this.finishPrediction(key, op, 'expired', { reason: result.reason })
      }).catch((e) => {
        if (this.predictionRequests.get(key) !== op) return
        this.finishPrediction(key, op, 'failed', { reason: e instanceof Error ? e.message : String(e) })
      })
    } else if (expiresAt < req.expiresAt) {
      // Coalescing only ever tightens the shared deadline. A later requester must not extend the
      // generation window promised to an earlier one.
      req.expiresAt = expiresAt
      if (req.timer) clearTimeout(req.timer)
      req.timer = setTimeout(() => this.finishPrediction(key, req, 'expired'), Math.max(0, expiresAt - Date.now()))
    }
    req.requesters.set(`${from}\0${requestId}`, { phone: from, requestId, expiresAt })
  }

  private handlePredictionCancel(m: Msg, from: string | undefined) {
    if (!from) return
    const body = m.body ?? {}
    const requestId = typeof body.request_id === 'string'
      ? body.request_id
      : typeof body.ref === 'string' ? body.ref : ''
    if (!requestId) return
    const session = m.session_id ?? ''
    const sourceTurn = typeof body.source_turn_id === 'string' ? body.source_turn_id : ''
    for (const [key, req] of [...this.predictionRequests]) {
      if (session && req.session !== session) continue
      if (sourceTurn && req.sourceTurn !== sourceTurn) continue
      const requesterKey = `${from}\0${requestId}`
      if (!req.requesters.has(requesterKey)) continue
      req.requesters.delete(requesterKey)
      if (!req.requesters.size) this.finishPrediction(key, req, 'cancelled', { reason: 'Prediction cancelled.' })
      return
    }
  }

  /// Brings a held-back desktop session onto the phone once it has real activity. Sessions created
  /// by an app's own model requests stay invisible until then.
  announce(session_id: string) {
    const row = this.db.query('select cwd, agent, agent_desktop, announced, last_turn_id, auto_approve, manual_owner, context from sessions where id = ?')
      .get(session_id) as { cwd: string | null; agent: string | null; agent_desktop: number; announced: number; last_turn_id: string | null; auto_approve: number; manual_owner: string | null; context: string | null } | null
    if (!row || row.announced === 1) return
    const capability = this.capabilityBody(row.agent, row.agent_desktop === 1)
    this.db.run('update sessions set announced = 1, can_receive = ? where id = ?', [capability.can_receive_prompts ? 1 : 0, session_id])
    this.emitSessionStart(session_id, row.manual_owner, {
      cwd: row.cwd, machine: this.machine ?? hostname(), agent: row.agent ?? 'claude', agent_desktop: row.agent_desktop === 1,
      ...capability,
      ...(row.last_turn_id ? { last_turn_id: row.last_turn_id } : {}),
      ...this.autoApproveField(row.auto_approve),
      ...this.contextField(row.context),
    })
    this.refreshCommands(session_id, row.cwd, true)
  }

  /// Re-advertises a desktop session when its delivery capability changed (a sidecar was installed,
  /// a queue-capable Codex CLI appeared). The app otherwise keeps the read-only notice forever,
  /// because `session_start` is the only message that carries capabilities.
  refreshCapabilities() {
    const rows = this.db.query(
      `select id, cwd, agent, can_receive, last_turn_id, auto_approve, manual_owner, context from sessions
        where ended = 0 and announced = 1 and agent_desktop = 1`,
    ).all() as { id: string; cwd: string | null; agent: string | null; can_receive: number | null; last_turn_id: string | null; auto_approve: number; manual_owner: string | null; context: string | null }[]
    for (const r of rows) {
      const capability = this.capabilityBody(r.agent, true)
      const canReceive = capability.can_receive_prompts ? 1 : 0
      if (r.can_receive === canReceive) continue
      this.db.run('update sessions set can_receive = ? where id = ?', [canReceive, r.id])
      this.emitSessionStart(r.id, r.manual_owner, {
        cwd: r.cwd, machine: this.machine ?? hostname(), agent: r.agent ?? 'claude',
        agent_desktop: true, ...capability,
        ...(r.last_turn_id ? { last_turn_id: r.last_turn_id } : {}),
        ...this.autoApproveField(r.auto_approve),
        ...this.contextField(r.context),
      })
      // A sidecar that just became healthy must not leave prompts queued until an unrelated
      // presence or hook event. The worker itself re-checks the gate and health.
      if (canReceive === 1) void this.flushDesktop(r.id, r.agent, false)
    }
  }

  // One `perch claude` terminal runs one conversation at a time. `/resume` (or `/clear`) switches
  // to another session id in the same terminal: the old conversation is gone, so stop delivering
  // to it and tell the phone. Keys is the launcher's private socket, unique per terminal.
  claim(session_id: string, keys: string | null) {
    if (!keys) return
    const prev = this.db.query('select id from sessions where keys = ? and id != ?').all(keys, session_id) as { id: string }[]
    for (const p of prev) this.end(p.id, 'replaced')
  }

  // At startup, clean up conversations that can no longer be current: their launcher is gone,
  // or another conversation started later in the same terminal (`/resume` before this version).
  // Both would otherwise linger as stale (often empty) sessions on the phone.
  reconcile() {
    const alive = (sock: string, row: { anchor_pid: number | null; anchor_started: string | null }) => {
      if (!existsSync(sock)) return false
      const m = /(\d+)\.sock$/.exec(sock) // `perch claude` names its key socket after its pid
      if (!m) return true
      const pid = Number(m[1])
      // The recorded start time tells a reboot or a reused pid apart from the original launcher.
      // Rows without a matching anchor fall back to the pid probe.
      if (row.anchor_pid === pid && row.anchor_started) return processStartTime(pid) === row.anchor_started
      try { process.kill(pid, 0); return true } catch { return false }
    }
    const rows = this.db.query(`select id, keys, anchor_pid, anchor_started from sessions where keys is not null order by updated`)
      .all() as { id: string; keys: string; anchor_pid: number | null; anchor_started: string | null }[]
    const current = new Map<string, string>()
    const live = new Map<string, boolean>() // one process probe per row, not one per pass
    for (const r of rows) {
      const ok = alive(r.keys, r)
      live.set(r.id, ok)
      if (ok) current.set(r.keys, r.id) // last start in a terminal wins
    }
    for (const r of rows) {
      if (!live.get(r.id)) this.end(r.id, 'launcher_gone')
      else if (current.get(r.keys) !== r.id) this.end(r.id, 'replaced')
    }
    const cutoff = new Date(Date.now() - this.desktopCleanupMs).toISOString()
    const desktop = this.db.query(
      `select id, anchor_pid, anchor_started, anchor_missing_since, updated
         from sessions where ended = 0 and keys is null and agent_desktop = 1`,
    ).all() as { id: string; anchor_pid: number | null; anchor_started: string | null; anchor_missing_since: string | null; updated: string | null }[]
    const now = Date.now()
    for (const r of desktop) {
      if (r.anchor_pid && r.anchor_started) {
        if (this.anchorAlive(r.anchor_pid, r.anchor_started)) {
          if (r.anchor_missing_since) {
            this.db.run('update sessions set anchor_missing_since = null where id = ?', [r.id])
          }
          continue // an alive app keeps the chat, however idle it looks
        }
        if (!r.anchor_missing_since) {
          this.db.run('update sessions set anchor_missing_since = ? where id = ?', [new Date(now).toISOString(), r.id])
        } else if (now - Date.parse(r.anchor_missing_since) >= 120_000) {
          this.end(r.id, 'app_gone')
        }
        continue
      }
      if (r.updated && r.updated < cutoff) this.end(r.id, 'stale_cleanup')
    }
  }

  /// PID plus process start time, so a reused PID is not mistaken for the desktop app.
  anchorAlive = (pid: number, started: string): boolean => processStartTime(pid) === started.trim()

  /// The executable behind a live anchor, or null when the process is gone. Tests stub this.
  anchorApp = (pid: number): string | null => {
    const out = spawnSync('ps', ['-p', String(pid), '-o', 'comm='], { encoding: 'utf8' })
    const path = out.status === 0 ? out.stdout.trim() : ''
    return path || null
  }

  /// Whether the anchor is a supported desktop app's own process — not a helper, terminal or
  /// short-lived hook runtime. Only that proves the app can still resume the conversation.
  private desktopAppAnchor(pid: number | null, started: string | null): boolean {
    if (!pid || !started || !this.anchorAlive(pid, started)) return false
    const path = this.anchorApp(pid)
    return !!path && DESKTOP_APP_EXECUTABLES.some((app) => path.endsWith(`/${app}.app/Contents/MacOS/${app}`))
  }

  // SessionEnd hook. Only the terminal that owns the session may end it: a hook from another
  // launcher (or with no launcher) could otherwise stop deliveries to a live session. A desktop
  // app's SessionEnd is advisory: an idle thread eviction ends the runtime while the app is open
  // and the conversation can be resumed. Ignore it while the anchor is a live supported app; the
  // reconcile loop ends the session when that process quits.
  endFromHook({ session_id, reason, keys, anchor }: {
    session_id: string; reason?: string; keys: string | null
    anchor?: { pid: number; started: string } | null
  }) {
    const row = this.db.query('select keys, agent_desktop, anchor_pid, anchor_started from sessions where id = ?')
      .get(session_id) as {
        keys: string | null; agent_desktop: number
        anchor_pid: number | null; anchor_started: string | null
      } | null
    if (row && row.keys !== keys) return false
    if (row && row.agent_desktop === 1) {
      // The end hook's own anchor is the freshest way to find the app, and it heals a row whose
      // anchor was captured from a short-lived runtime.
      if (anchor && this.desktopAppAnchor(anchor.pid, anchor.started)) {
        this.db.run(
          'update sessions set anchor_pid = ?, anchor_started = ?, anchor_missing_since = null where id = ?',
          [anchor.pid, anchor.started, session_id],
        )
        console.error(new Date().toISOString(), `desktop session end ignored (${reason ?? 'other'}); ${session_id} app still running`)
        return false
      }
      if (this.desktopAppAnchor(row.anchor_pid, row.anchor_started)) {
        console.error(new Date().toISOString(), `desktop session end ignored (${reason ?? 'other'}); ${session_id} app still running`)
        return false
      }
    }
    this.end(session_id, reason ?? 'other')
    return true
  }

  /// A launcher's keys/composer socket is stale only when its process is gone, or its pid now
  /// belongs to a process with a different start time. A live launcher's socket is kept even when
  /// this session ends: `/resume` switches session ids in the same terminal and keeps using it.
  private launcherSocketStale(sock: string, row: { anchor_pid: number | null; anchor_started: string | null }): boolean {
    const m = /(\d+)(?:\.composer)?\.sock$/.exec(sock)
    if (!m) return false
    const pid = Number(m[1])
    const started = processStartTime(pid)
    if (started === null) return true
    return row.anchor_pid === pid && !!row.anchor_started && started !== row.anchor_started
  }

  // The conversation ended or was replaced. Deliveries for it fail visibly.
  end(session_id: string, reason: string) {
    const row = this.db.query('select ended, announced, keys, composer, anchor_pid, anchor_started from sessions where id = ?')
      .get(session_id) as {
        ended: number; announced: number; keys: string | null; composer: string | null
        anchor_pid: number | null; anchor_started: string | null
      } | null
    if (row && row.ended === 1) return // already ended
    this.generatedTurns.delete(session_id)
    this.clearLatePoll(session_id)
    this.confirmed = this.confirmed.filter((c) => c.session !== session_id)
    this.turnPrompt.delete(session_id)
    this.setActive(session_id, false)
    this.blocked.delete(session_id)
    this.modal.delete(session_id)
    this.releaseTerminal(session_id)
    // Protection and tokens belong to the live launcher. They cannot outlive the session.
    this.clearProtection(session_id)
    this.lastPrompt.delete(session_id)
    for (const [token, record] of this.draftTokens) if (record.session === session_id) this.draftTokens.delete(token)
    this.db.run('update sessions set keys = null, composer = null, ended = 1 where id = ?', [session_id])
    // Clean up a dead launcher's sockets; a live one owns them (and removes them itself on exit).
    // Only files directly in the watcher's own keys directory are ever touched: a path prefix
    // would also match a sibling like <perchHome>/keys-other.
    const keysDir = join(this.perchHome, 'keys')
    for (const p of [row?.keys, row?.composer]) {
      if (row && p && dirname(p) === keysDir && this.launcherSocketStale(p, row)) {
        try { rmSync(p, { force: true }) } catch {}
      }
    }
    this.expireApprovals(session_id)
    const queued = this.db.query(`select id from inbox where session_id = ? and state = 'queued'`).all(session_id) as { id: string }[]
    if (queued.length) {
      this.db.run(`update inbox set state = 'failed' where session_id = ? and state = 'queued'`, [session_id])
      this.emit('delivery_failed', session_id, { ids: queued.map((r) => r.id), error: 'session ended' }, this.away)
    }
    // A session the phone was never told about (an app-generated thread) must not produce a card
    // on its way out either.
    if (row && row.announced === 1) this.emit('session_end', session_id, { reason })
  }

  // A pending approval cannot outlive the turn that asked it. When a turn stops, a question was
  // answered at the terminal or abandoned; release its hook and close the phone's card so a later
  // prompt is not mistaken for an answer to a question nobody can see anymore.
  private expireApprovals(session_id: string) {
    for (const [request_id, p] of [...this.perms]) {
      if (p.session !== session_id) continue
      this.perms.delete(request_id)
      p.resolve(null)
      this.emit('request_expired', session_id, { request_id })
    }
    const now = Date.now()
    const pending = this.db.query(
      'select id from pending_perms where session_id = ? and decision is null and expired = 0',
    ).all(session_id) as { id: string }[]
    for (const r of pending) {
      this.db.run('update pending_perms set expired = 1, decided_at = ? where id = ?', [now, r.id])
      this.wakePermission(r.id, null, true)
      this.emit('request_expired', session_id, { request_id: r.id })
    }
  }

  // PostToolUse for an interactive dialog. Claude Code applies whichever answer comes first and
  // does not kill the losing PermissionRequest hook: when the user answers in the terminal, that
  // hook (and its pending row) lives on, keeping the phone card open, refusing late taps as if
  // they mattered, and holding queued prompts. The tool completing proves the terminal answered,
  // so close the row here, tell the phone it was answered at the laptop, and resume typing.
  answeredAtLaptop({ session_id, tool_name, keys }: {
    session_id?: string; tool_name?: string; keys?: string | null
  }) {
    if (!session_id) return
    this.claim(session_id, keys ?? null)
    // Terminal-owned cards close too: the tool running proves the keyboard answered, even when a
    // phone tap already stored a decision that was waiting for the prompt to appear.
    const rows = this.db.query(
      `select id from pending_perms
        where session_id = ? and expired = 0
          and (decision is null or (terminal = 1 and auto_approved = 0))`,
    ).all(session_id) as { id: string }[]
    const now = Date.now()
    for (const r of rows) {
      this.db.run('update pending_perms set expired = 1, decided_at = ? where id = ?', [now, r.id])
      this.wakePermission(r.id, null, true)
      this.emit('request_expired', session_id, {
        request_id: r.id,
        answered: true,
        ...(tool_name ? { tool_name } : {}),
      })
    }
    if (!rows.length) return
    this.modal.delete(session_id)
    void this.flush(session_id)
  }

  /// A hook proves the session is alive. Conversations resumed inside an agent's own UI never fire
  /// SessionStart (agy's -c / picker), so revive an ended row on its first prompt or tool hook.
  /// A desktop app may also have relaunched since the anchor was captured; a trusted app anchor
  /// from this hook replaces the stale one so reconcile does not end a live conversation.
  ensureLive({ session_id, cwd, keys, transcript, agent, agent_desktop, anchor }: {
    session_id: string; cwd?: string; keys?: string | null; transcript?: string | null
    agent?: string; agent_desktop?: boolean; anchor?: { pid: number; started: string } | null
  }) {
    const row = this.db.query('select ended, agent_desktop from sessions where id = ?').get(session_id) as
      { ended: number; agent_desktop: number } | null
    if (row) {
      if (row.agent_desktop === 1 && anchor && this.desktopAppAnchor(anchor.pid, anchor.started)) {
        this.db.run(
          'update sessions set anchor_pid = ?, anchor_started = ?, anchor_missing_since = null where id = ?',
          [anchor.pid, anchor.started, session_id],
        )
      }
      if (row.ended === 0) return
    }
    this.sessionStart({
      session_id, cwd: cwd ?? '', keys: keys ?? null, transcript: transcript ?? null, agent, agent_desktop, anchor,
    })
  }

  private pruneDesktopEchoes(now = Date.now()) {
    this.db.run('delete from desktop_echoes where created < ?', [now - this.desktopEchoTtlMs])
  }

  private forgetDesktopEcho(phoneMsgId: string) {
    this.db.run('delete from desktop_echoes where phone_msg_id = ? and consumed = 0', [phoneMsgId])
  }

  /// The oldest unconsumed echoed prompt for this conversation, or undefined when the hook was
  /// not an echo. Matching mirrors the CLI `typed` list: exact text or the same text after the
  /// agent's USER_REQUEST markers and whitespace are removed.
  private findDesktopEcho(session: string, text: string): { seq: number; phoneMsgId: string | null } | undefined {
    this.pruneDesktopEchoes()
    const clean = (s: string) => oneLine(s.replace(/<\/?USER_REQUEST>/gi, ''))
    const rows = this.db.query(
      `select seq, text, phone_msg_id from desktop_echoes
        where session_id = ? and consumed = 0 order by seq`,
    ).all(session) as { seq: number; text: string; phone_msg_id: string | null }[]
    const wanted = clean(text)
    const hit = rows.find((r) => r.text === text || clean(r.text) === wanted)
    return hit ? { seq: hit.seq, phoneMsgId: hit.phone_msg_id } : undefined
  }

  /// Marks the echo consumed and records the `submitted` acknowledgment atomically. If the phone
  /// message id predates the correlation column, only the consumption is recorded.
  private consumeDesktopEcho(session: string, hit: { seq: number; phoneMsgId: string | null }) {
    const ack = hit.phoneMsgId && (this.hasRelayConfig || this.localPhones().length > 0)
      ? this.message('delivered', session, { ids: [hit.phoneMsgId], stage: 'submitted' })
      : null
    this.db.transaction(() => {
      this.db.run('update desktop_echoes set consumed = 1 where seq = ?', [hit.seq])
      if (ack) {
        this.db.run('insert into outbox (id, json, relay_acked, created) values (?, ?, 0, ?)',
          [ack.id, JSON.stringify(ack), Date.now()])
      }
    })()
    if (ack) {
      this.onOutbox()
      for (const wake of [...this.directWaiters]) wake()
    }
  }

  // A prompt submitted in the terminal (UserPromptSubmit hook).
  userPrompt({ session_id, cwd, text, keys, transcript, agent, agent_desktop, anchor }: {
    session_id: string; cwd: string; text: string; keys?: string | null; transcript?: string | null
    agent?: string; agent_desktop?: boolean; turn_id?: string
    anchor?: { pid: number; started: string } | null
  }) {
    if (isAppGeneratedPrompt(text)) {
      // The app's own model request — never a session, a bubble, or a turn. Remember it so its
      // Stop hook (which carries the suggestion JSON) is dropped instead of shown as a reply.
      const now = Date.now()
      for (const [id, at] of this.generatedTurns) if (now - at > 60 * 60_000) this.generatedTurns.delete(id)
      this.generatedTurns.set(session_id, now)
      return
    }
    // A new user turn supersedes the last completed turn. Composer predictions for the old turn
    // must not be shown or answered after this point.
    this.db.run('update sessions set last_turn_id = null where id = ?', [session_id])
    this.cancelPredictionsForSession(session_id, 'A new turn started.')
    this.ensureLive({ session_id, cwd, keys, transcript, agent, agent_desktop, anchor })
    this.announce(session_id)
    this.claim(session_id, keys ?? null)
    this.setActive(session_id, true) // a submitted prompt starts a turn
    this.texts(session_id, transcript) // leftovers from an interrupted turn (no Stop hook after Esc)
    this.refreshCommands(session_id, cwd)
    const cleanPrompt = (s: string) => oneLine(s.replace(/<\/?USER_REQUEST>/gi, ''))
    const now = Date.now()
    const i = this.typed.findIndex((t) => now - t.at < 30 * 60_000 &&
      (t.session === undefined || t.session === session_id) &&
      (t.text === text || cleanPrompt(t.text) === cleanPrompt(text)))
    if (i >= 0) {
      this.typed.splice(i, 1) // this one came from the phone
      this.turnPrompt.set(session_id, { text, at: now })
      this.confirmed.push({ session: session_id, text, at: now })
      this.confirmed = this.confirmed.filter((c) => now - c.at < 60_000).slice(-50)
      return
    }
    // Desktop prompts are acknowledged by the app's queue long before the agent consumes one.
    // The persisted echo keeps that later hook from appearing as a second "typed at the computer"
    // bubble, even after a watcher restart. Its phone message id also lets the app move that
    // message from "waiting on the computer" to "reached the agent".
    const desktopEcho = this.findDesktopEcho(session_id, text)
    if (desktopEcho) {
      this.turnPrompt.set(session_id, { text, at: now })
      this.confirmed.push({ session: session_id, text, at: now })
      this.confirmed = this.confirmed.filter((c) => now - c.at < 60_000).slice(-50)
      this.consumeDesktopEcho(session_id, desktopEcho)
      return
    }
    // One user prompt per turn: later prompt hooks in the same turn are the agent invoking the
    // model again after a tool result, not a second message.
    const turn = this.turnPrompt.get(session_id)
    if (turn && (turn.text === text || cleanPrompt(turn.text) === cleanPrompt(text))) return
    this.turnPrompt.set(session_id, { text, at: now })
    // A prompt submitted at the terminal means any dialog handed back to it was resolved; queued
    // phone messages can be typed (Claude Code queues mid-turn input natively) without waiting
    // for the turn to end.
    const wasBlocked = this.blocked.delete(session_id)
    if (this.modal.delete(session_id) || wasBlocked) void this.flush(session_id)
    // Submitting with Enter can leave the trailing newline in the agent's prompt payload; it would
    // render as an empty line at the end of the phone bubble. Internal newlines are preserved.
    const display = text.replace(/[\r\n]+$/, '')
    const note = taskNote(display)
    if (note) return void this.emit('task_note', session_id, { cwd, ...note }, this.away)
    this.emit('user_prompt', session_id, { cwd, text: display })
  }

  // PreToolUse: progress between replies. Read-only; the hook makes no decision.
  activity({ session_id, cwd, tool_name, tool_input, keys, transcript, agent, agent_desktop }: {
    session_id: string; cwd: string; tool_name: string; tool_input: unknown; keys?: string | null; transcript?: string | null
    agent?: string; agent_desktop?: boolean
  }) {
    if (this.generatedTurns.has(session_id)) return
    this.ensureLive({ session_id, cwd, keys, transcript, agent, agent_desktop })
    this.announce(session_id)
    this.claim(session_id, keys ?? null)
    this.setActive(session_id, true) // tools run only inside a turn
    this.texts(session_id, transcript) // what the agent said before this tool call
    this.db.run('update sessions set cwd = ?, updated = ? where id = ?', [cwd, new Date().toISOString(), session_id])
    // These tools open a terminal dialog that does not accept a pasted prompt; hold phone
    // messages until it closes (the next ordinary tool, Stop, or a prompt submitted at the keyboard).
    if (tool_name === 'ExitPlanMode' || tool_name === 'AskUserQuestion') {
      this.modal.add(session_id)
    } else if (this.modal.delete(session_id)) {
      void this.flush(session_id)
    }
    // Only the newest activity matters. Drop older rows still in the outbox so an offline relay
    // or direct phone never receives a stale one-line backlog.
    this.db.run(
      `delete from outbox where json_extract(json, '$.type') = 'activity' and json_extract(json, '$.session_id') = ?`,
      [session_id],
    )
    this.emit('activity', session_id, { cwd, ...toolSummary(tool_name, tool_input) })
  }

  stop({ session_id, cwd, text, keys, transcript, turn_id }: {
    session_id: string; cwd: string; text: string; keys?: string | null; transcript?: string | null; turn_id?: string
  }) {
    this.claim(session_id, keys ?? null)
    const generated = this.generatedTurns.delete(session_id)
    if (generated) {
      // The model answered one of the app's own requests (a suggested next message). Its output is
      // not a reply; skip to the end of the transcript so a later turn does not surface it.
      this.skipTexts(session_id, transcript)
    } else {
      // A real turn that never announced its session (a desktop chat whose prompt hook was missed)
      // still belongs on the phone; a generated turn never reaches here.
      this.announce(session_id)
      const agent = (this.db.query('select agent from sessions where id = ?').get(session_id) as { agent: string | null } | null)?.agent
      if (agent === 'agy' || agent === 'antigravity') {
        // Antigravity's Stop payload has no assistant text. The IDE flushes its transcript before
        // Stop; agy writes it a few seconds after, so poll until the final PLANNER_RESPONSE appears.
        const got = this.lateTexts(session_id, transcript)
        if (!got && transcript) this.pollLateTexts(session_id, transcript)
        if (!got && text) {
          const r = this.read.get(session_id)
          if (r) { r.sent.push(text); if (r.sent.length > 10) r.sent.shift() }
          this.emit('agent_reply', session_id, { cwd, text, ...(turn_id ? { turn_id } : {}) }, this.away)
        }
      } else {
        this.texts(session_id, transcript, text)
        this.emit('agent_reply', session_id, { cwd, text, ...(turn_id ? { turn_id } : {}) }, this.away)
      }
      this.refreshCommands(session_id, cwd)
    }
    // Only a real turn's Stop may become the source turn. Without its own turn id the session has
    // no trustworthy completed turn, and an app-generated request's fork must never become one.
    this.cancelPredictionsForSession(session_id, 'The turn completed.')
    if (generated) {
      this.db.run('update sessions set cwd = ?, updated = ? where id = ?',
        [cwd, new Date().toISOString(), session_id])
    } else {
      this.db.run('update sessions set cwd = ?, updated = ?, last_turn_id = ? where id = ?',
        [cwd, new Date().toISOString(), turn_id || null, session_id])
    }
    this.turnPrompt.delete(session_id)
    this.setActive(session_id, false)
    this.blocked.delete(session_id) // turn over: no dialog can be open
    this.modal.delete(session_id)
    this.expireApprovals(session_id)
    this.releaseTerminal(session_id)
    return this.flush(session_id)
  }

  /// The session's persisted automation level. A missing row means off.
  autoApproveLevel(session_id: string): AutoApproveLevel {
    const row = this.db.query('select auto_approve from sessions where id = ?').get(session_id) as
      { auto_approve: number } | null
    return autoApproveFromDb(row?.auto_approve)
  }

  /// The wire field. Every `session_start` reflects the current state, so off is omitted.
  autoApproveField(value: unknown): { auto_approve?: 'safe' | 'all' } {
    const level = autoApproveFromDb(value)
    return level === 'off' ? {} : { auto_approve: level }
  }

  /// Only the owner should see “This phone”. Split snapshots by recipient so each phone
  /// sees its own role without having to persist another device's identity in its history.
  private emitSessionStart(session: string, owner: string | null | undefined, body: object, snapshotPhone?: string) {
    if (!owner || !this.pairedPhone(owner)) {
      this.emit('session_start', session, body, false, snapshotPhone ? [snapshotPhone] : undefined, !!snapshotPhone)
      return
    }
    const recipients = snapshotPhone ? [snapshotPhone] : (this.phones() ?? []).map(p => p.pubkey)
    const others = recipients.filter(pk => pk !== owner)
    if (others.length) this.emit('session_start', session, { ...body, manual_approvals: 'other' }, false, others, !!snapshotPhone)
    if (recipients.includes(owner)) this.emit('session_start', session, { ...body, manual_approvals: 'phone' }, false, [owner], !!snapshotPhone)
  }

  /// A missing or revoked phone must never block the app's own prompt.
  private manualOwner(session: string): string | undefined {
    const row = this.db.query('select manual_owner from sessions where id = ? and agent_desktop = 1')
      .get(session) as { manual_owner: string | null } | null
    const owner = row?.manual_owner
    return owner && this.pairedPhone(owner) ? owner : undefined
  }

  manualApprovalsMode(session_id: string, viewer?: string): ManualApprovalsMode | 'other' {
    const owner = this.manualOwner(session_id)
    if (!owner) return 'app'
    return viewer && viewer !== owner ? 'other' : 'phone'
  }

  /// True for a session owned by a desktop app. Those apps draw their own permission UI, so a
  /// phone card hides it — the opposite of a CLI, whose terminal prompt a card complements.
  private desktopSession(session_id: string): boolean {
    const row = this.db.query('select agent_desktop from sessions where id = ?').get(session_id) as
      { agent_desktop: number } | null
    return row?.agent_desktop === 1
  }

  /// Automation answers only while the person is away from the keyboard; at Home the terminal
  /// keeps its own prompt even in `all` mode.
  private autoApproves(session_id: string, tool_name: unknown): boolean {
    return this.away && autoApprovalAllows(this.autoApproveLevel(session_id), tool_name)
  }

  /// A phone this machine is currently paired with. Direct pairings live in `paired_phones`;
  /// relay pairings arrive in the relay's live phone list, so both count.
  private pairedPhone(pubkey: string | undefined): boolean {
    return !!pubkey && (this.phones() ?? []).some((p) => p.pubkey === pubkey)
  }

  /// Per-chat automation from a paired phone. The result goes only to the sender; the new level
  /// is re-announced to every phone because `session_start` carries the persisted state. Any
  /// other sender (an unpaired key, a direct injection without an identity) is ignored.
  setAutoApprove(m: Msg, from?: string) {
    const session_id = m.session_id
    if (!session_id || !from || !this.pairedPhone(from)) return
    const level = parseAutoApproveLevel(m.body?.level)
    // The same control carries who answers manual desktop approvals, so a phone that only
    // changes that does not have to resend the level (and an older phone can keep sending
    // just the level without touching this choice).
    const manual = m.body?.manual === undefined ? null : parseManualApprovalsMode(m.body?.manual)
    // The phone's control waiter is keyed by the request ref in the body, not the row id.
    const ref = typeof m.body?.ref === 'string' && m.body.ref.length <= 64 ? m.body.ref : m.id
    const row = this.db.query('select ended from sessions where id = ?').get(session_id) as
      { ended: number } | null
    const reply = (ok: boolean, error?: string) => this.emit('auto_approve_result', session_id, {
      ref, ok, level: this.autoApproveLevel(session_id),
      manual: this.manualApprovalsMode(session_id, from), ...(error ? { error } : {}),
    }, false, [from])
    if (m.body?.manual !== undefined && !manual) return reply(false, 'invalid manual approvals')
    if (!level && !manual) return reply(false, 'invalid level')
    const expires = typeof m.body?.expires_at === 'number' ? m.body.expires_at : null
    if (expires !== null && (!Number.isFinite(expires) || expires <= Date.now())) {
      return reply(false, 'expired')
    }
    if (!row) return reply(false, 'unknown session')
    if (row.ended) return reply(false, 'session ended')
    if (manual && !this.desktopSession(session_id)) return reply(false, 'not a desktop session')
    if (level) this.db.run('update sessions set auto_approve = ? where id = ?', [autoApproveToDb(level), session_id])
    if (manual) this.db.run('update sessions set manual_owner = ? where id = ?', [manual === 'phone' ? from : null, session_id])
    reply(true)
    this.reannounce(session_id)
  }

  /// Re-sends the full `session_start` body after a state change with no hook of its own, so
  /// every paired phone reconciles the level it shows.
  private reannounce(session_id: string) {
    const row = this.db.query('select cwd, agent, agent_desktop, composer, announced, last_turn_id, auto_approve, manual_owner, context from sessions where id = ?')
      .get(session_id) as {
        cwd: string | null; agent: string | null; agent_desktop: number; composer: string | null
        announced: number; last_turn_id: string | null; auto_approve: number; manual_owner: string | null
        context: string | null
      } | null
    if (!row || row.announced !== 1) return
    this.emitSessionStart(session_id, row.manual_owner, {
      cwd: row.cwd, machine: this.machine ?? hostname(), agent: row.agent ?? 'claude',
      agent_desktop: row.agent_desktop === 1,
      ...this.capabilityBody(row.agent, row.agent_desktop === 1, row.composer),
      ...(row.last_turn_id ? { last_turn_id: row.last_turn_id } : {}),
      ...this.autoApproveField(row.auto_approve),
      ...this.contextField(row.context),
    })
  }

  permission(req: { session_id: string; tool_name: string; tool_input: unknown; keys?: string | null }, signal?: AbortSignal): Promise<Decision | null> {
    this.claim(req.session_id, req.keys ?? null)
    this.setActive(req.session_id, true) // a request exists only inside a turn
    if (!this.away) return Promise.resolve(null) // home: normal terminal prompt
    // Automation answers inline, so no card is emitted and no phone is notified.
    if (this.autoApproves(req.session_id, req.tool_name)) return Promise.resolve({ behavior: 'allow' })
    // A desktop app draws its own Allow/Deny UI, and its hook blocks that UI until Perch
    // answers. Unless the chat opted into phone-owned manual approvals, leave the request to
    // the app so its own prompt and permission policy answer.
    const owner = this.manualOwner(req.session_id)
    if (this.desktopSession(req.session_id) && !owner) return Promise.resolve(null)
    const request_id = randomUUID()
    const started = Date.now()
    this.emit('needs_attention', req.session_id, { request_id, tool_name: req.tool_name, tool_input: req.tool_input },
      false, owner ? [owner] : undefined)
    return new Promise((resolve) => {
      this.perms.set(request_id, { session: req.session_id, owner, tool: req.tool_name, input: req.tool_input, resolve })
      signal?.addEventListener('abort', () => {
        // hook timed out: the terminal dialog takes over, so stop typing into this session,
        // and close the card on the phone instead of leaving it pending forever
        if (this.perms.delete(request_id)) {
          if (this.active.has(req.session_id)) this.blocked.add(req.session_id)
          console.error(new Date().toISOString(), `permission ${request_id} ended after ${Math.round((Date.now() - started) / 1000)}s without a decision`)
          this.emit('request_expired', req.session_id, { request_id })
        }
      })
    })
  }

  // New hooks re-ask every permWaitMs with the same request id instead of holding one request
  // open. The row survives a watcher restart, so the next request picks the same card up rather
  // than creating a second one; a hook that stops asking is expired by expireStalePermissions.
  async startPermission(req: {
    session_id: string; tool_name?: unknown; tool_input?: unknown; keys?: string | null
    request_id?: unknown; signal?: AbortSignal
  }) {
    this.claim(req.session_id, req.keys ?? null)
    const id = typeof req.request_id === 'string' && req.request_id.length <= 64 ? req.request_id : randomUUID()
    const now = Date.now()
    // A retry belongs to the original card. Neither a new owner nor a new automation
    // level may replace a saved answer or take over a pending request.
    const existing = this.db.query(
      'select session_id, terminal, decision, expired, owner from pending_perms where id = ?',
    ).get(id) as { session_id: string; terminal: number; decision: string | null; expired: number; owner: string | null } | null
    if (existing) {
      if (existing.session_id !== req.session_id || existing.expired) return { request_id: id, status: 'expired' }
      if (existing.terminal) return { request_id: id, defer: true }
      if (existing.decision) return { request_id: id, decision: JSON.parse(existing.decision) }
      if (!this.away || (existing.owner && !this.pairedPhone(existing.owner))) {
        this.db.run('update pending_perms set expired = 1, decided_at = ? where id = ?', [now, id])
        this.wakePermission(id, null, true)
        this.emit('request_expired', req.session_id, { request_id: id })
        return { request_id: id, status: 'expired' }
      }
      this.db.run('update pending_perms set last_poll = ? where id = ?', [now, id])
    } else {
      if (!this.away) return { request_id: null }
      const auto = this.autoApproves(req.session_id, req.tool_name)
      const terminal = this.approvalRelay(req.session_id)
      const owner = this.manualOwner(req.session_id)
      if (!auto && !owner && this.desktopSession(req.session_id)) return { request_id: id, defer: true }
      const decision: Decision | null = auto && !terminal ? { behavior: 'allow' } : null
      this.db.run(
        `insert into pending_perms
          (id, session_id, tool, input, created, last_poll, terminal, auto_approved, decision, decided_at, owner)
          values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, req.session_id, String(req.tool_name ?? ''), JSON.stringify(req.tool_input ?? null),
          now, now, terminal ? 1 : 0, terminal && auto ? 1 : 0,
          decision ? JSON.stringify(decision) : null, decision ? now : null, owner ?? null],
      )
      if (decision) return { request_id: id, decision }
      if (auto) {
        void this.autoAnswerTerminal(id, req.session_id, { behavior: 'allow' })
      } else {
        this.emit('needs_attention', req.session_id, {
          request_id: id, tool_name: req.tool_name, tool_input: req.tool_input,
        }, false, owner ? [owner] : undefined)
      }
      // CLI hooks return immediately so the terminal can draw its own approval prompt.
      if (terminal) {
        if (!auto) this.setActive(req.session_id, true)
        return { request_id: id, defer: true }
      }
    }
    // Only a live request means the turn is still waiting on this hook. A late poll after the
    // tool completed must not resurrect the session's working state.
    this.setActive(req.session_id, true)
    return await new Promise<{ request_id: string; decision?: Decision; status?: string }>((resolve) => {
      const done = (decision: Decision | null, expired = false) => {
        clearTimeout(timer)
        const set = this.permWaiters.get(id)
        set?.delete(done)
        if (set && !set.size) this.permWaiters.delete(id)
        resolve(expired
          ? { request_id: id, status: 'expired' }
          : decision
            ? { request_id: id, decision }
            : { request_id: id, status: 'pending' })
      }
      const timer = setTimeout(() => done(null), this.permWaitMs)
      const set = this.permWaiters.get(id) ?? new Set()
      set.add(done)
      this.permWaiters.set(id, set)
      req.signal?.addEventListener('abort', () => done(null))
    })
  }

  private wakePermission(id: string, decision: Decision | null, expired = false) {
    for (const done of [...(this.permWaiters.get(id) ?? [])]) done(decision, expired)
  }

  /// Whether the session's CLI owns its own approval prompt (a Perch PTY, not a desktop app) and
  /// its adapter can relay a phone answer as keystrokes.
  approvalRelay(session_id: string): boolean {
    const row = this.db.query('select keys, agent, agent_desktop from sessions where id = ?')
      .get(session_id) as { keys: string | null; agent: string | null; agent_desktop: number } | null
    if (!row || row.agent_desktop === 1 || !row.keys) return false
    const adapter = getAdapter(row.agent)
    return adapter?.approvalKeys != null || adapter?.approvalKeyFromScreen != null
  }

  /// Relays a phone decision into the CLI's own approval prompt. Only presses while that prompt
  /// is still on screen: a terminal answer may have landed first, and a stray key would end up in
  /// the composer instead.
  private terminalAnswers = new Set<string>()
  // How long a phone answer waits for the agent to draw its approval prompt.
  terminalPromptWaitMs = 10_000

  private async answerTerminal(m: Msg, requestId: string, session_id: string, decision: Decision) {
    // A second answer while the first is still waiting for the prompt must not press twice. This
    // also covers the synthetic automation answer below.
    if (this.terminalAnswers.has(requestId)) return
    this.terminalAnswers.add(requestId)
    try {
      await this.answerTerminalOnce(m, requestId, session_id, decision)
    } finally {
      this.terminalAnswers.delete(requestId)
    }
  }

  /// Answers a terminal prompt the session's automation allowed. No phone asked, so there is no
  /// `decision_result`; the row is expired on failure exactly like a late phone answer.
  private async autoAnswerTerminal(requestId: string, session_id: string, decision: Decision) {
    if (this.terminalAnswers.has(requestId)) return
    this.terminalAnswers.add(requestId)
    try {
      await this.answerTerminalOnce(null, requestId, session_id, decision)
    } finally {
      this.terminalAnswers.delete(requestId)
    }
  }

  /// Turns an automation row into an ordinary phone card when the automated key press could not
  /// be delivered (slow prompt, switched-off level). The hook keeps polling, so a phone answer
  /// still lands; returning false means the row was already gone.
  private autoCardFallback(requestId: string, session_id: string): boolean {
    const row = this.db.query(
      'select tool, input, expired from pending_perms where id = ? and decision is null',
    ).get(requestId) as { tool: string | null; input: string | null; expired: number } | null
    if (!row || row.expired) return false
    let input: unknown = null
    try { input = row.input ? JSON.parse(row.input) : null } catch {}
    this.db.run('update pending_perms set auto_approved = 0 where id = ?', [requestId])
    this.setActive(session_id, true)
    this.emit('needs_attention', session_id, {
      request_id: requestId, tool_name: row.tool ?? undefined, tool_input: input,
    })
    return true
  }

  /// `m` is null for an automation answer: the key relay is identical, but no phone reply is sent.
  private async answerTerminalOnce(m: Msg | null, requestId: string, session_id: string, decision: Decision) {
    const expire = (error: string) => {
      this.db.run('update pending_perms set expired = 1, decided_at = ? where id = ? and expired = 0', [Date.now(), requestId])
      this.emit('request_expired', session_id, { request_id: requestId })
      if (m) this.emit('decision_result', session_id, { ref: m.id, ok: false, error })
    }
    if (this.protectedSessions.has(session_id)) return expire('The laptop has an unsent draft.')
    const row = this.db.query('select keys, agent from sessions where id = ?').get(session_id) as
      { keys: string | null; agent: string | null } | null
    const adapter = getAdapter(row?.agent)
    if (!row?.keys || !adapter) return expire('request expired')
    // The launcher reports lines as screen cells; the adapters match plain text.
    const lines = (snap: ScreenSnapshot) => snap.lines.map((l) =>
      typeof l === 'string' ? l : (l as { text?: string }).text ?? '')
    const showing = (snap: ScreenSnapshot | null) =>
      snap != null && (this.hasMenu(snap) || adapter.approvalVisible?.({ lines: lines(snap) }) === true)
    // The hook has returned, but the agent may take several seconds to draw its prompt. Wait for
    // it, and stop early if the terminal answered the question in the meantime (the card's row is
    // expired by `answeredAtLaptop`).
    const stillPending = () => (this.db.query('select expired from pending_perms where id = ?').get(requestId) as
      { expired: number } | null)?.expired === 0
    const deadline = Date.now() + this.terminalPromptWaitMs
    let snap = await this.screen(row.keys)
    while (!showing(snap) && stillPending() && Date.now() < deadline) {
      await Bun.sleep(250)
      snap = await this.screen(row.keys)
    }
    if (!snap || !showing(snap)) {
      // Automation saw no prompt in time. Hand the request back as a normal card instead of
      // expiring it silently: the hook keeps re-polling, and an Away user can still answer.
      if (!m && this.autoCardFallback(requestId, session_id)) return
      return expire('request expired')
    }
    // Re-check immediately before typing. A row can expire while the prompt is drawn (the user
    // came back, the hook stopped polling, or another answer landed), and automation must also
    // stop if Away, the session's level or the approval's ownership changed.
    if (!stillPending()) {
      if (m) this.emit('decision_result', session_id, { ref: m.id, ok: false, error: 'request expired' })
      return
    }
    if (!m) {
      const pendingRow = this.db.query(
        'select tool, auto_approved from pending_perms where id = ?',
      ).get(requestId) as { tool: string | null; auto_approved: number } | null
      if (pendingRow?.auto_approved !== 1) return
      if (!autoApprovalAllows(this.autoApproveLevel(session_id), pendingRow?.tool)) {
        if (this.autoCardFallback(requestId, session_id)) return
        return expire('request expired')
      }
      if (!this.away) {
        // The person is back at the keyboard; leave the terminal's own prompt alone.
        return expire('request expired')
      }
    }
    const action = decision.behavior === 'deny' ? 'deny' : 'approve'
    const key = adapter.approvalKeyFromScreen?.({ lines: lines(snap) }, action) ??
      (action === 'deny' ? adapter.approvalKeys?.deny : adapter.approvalKeys?.approve)
    if (!key) return expire('request expired')
    if (!(await this.type(session_id, [key]))) return expire('session ended')
    if (m) return this.emit('decision_result', session_id, { ref: m.id, ok: true })
    // Record the synthetic answer so the prompt's row is settled: the stale sweep must not treat
    // a long-running approved tool as a vanished hook, and a restart must not press the key again.
    this.db.run(
      'update pending_perms set decision = ?, decided_at = ? where id = ? and expired = 0',
      [JSON.stringify(decision), Date.now(), requestId],
    )
  }

  // A hook re-asks every permWaitMs plus 1-10s of jitter. Missing two whole minutes means it is
  // gone (cancelled, the machine slept, the process died): close the phone card and keep the id
  // as a tombstone so a late retry cannot create a second one. Decided/expired rows are kept
  // briefly for that retry.
  expireStalePermissions(now = Date.now()) {
    const stale = this.db.query(
      'select id, session_id from pending_perms where decision is null and expired = 0 and last_poll < ?',
    ).all(now - 120_000) as { id: string; session_id: string }[]
    for (const r of stale) {
      this.db.run('update pending_perms set expired = 1, decided_at = ? where id = ?', [now, r.id])
      this.blocked.add(r.session_id)
      this.wakePermission(r.id, null, true)
      this.emit('request_expired', r.session_id, { request_id: r.id })
    }
    this.db.run('delete from pending_perms where decided_at is not null and decided_at < ?', [now - 10 * 60_000])
  }

  // Called once when the watcher starts: a hook may still be polling from before the restart, so
  // pending rows get a fresh grace period before the first stale sweep.
  recoverPermissions() {
    const now = Date.now()
    this.db.run('update pending_perms set last_poll = ? where decision is null and expired = 0', [now])
    this.expireStalePermissions(now)
    // Automation answers are process-local. After a restart the prompt on screen may belong to a
    // different request (or the user may be back), so expire unfinished automated rows and leave
    // the terminal's own prompt for the person instead of pressing a key blind.
    this.db.run(
      `update pending_perms set expired = 1, decided_at = ?
        where auto_approved = 1 and decision is null and expired = 0`,
      [now],
    )
  }

  // Hand pending approvals back to the terminal: the hook returns no decision, so Claude Code
  // shows its normal prompt. Typing stays blocked (like a timed-out hook) until the turn ends.
  releasePermissions(owner?: string) {
    for (const [request_id, p] of [...this.perms]) {
      if (owner && p.owner !== owner) continue
      this.perms.delete(request_id)
      if (this.active.has(p.session)) this.blocked.add(p.session)
      p.resolve(null)
      this.emit('request_expired', p.session, { request_id })
    }
    const now = Date.now()
    const pending = this.db.query(
      'select id, session_id from pending_perms where decision is null and expired = 0 and (? is null or owner = ?)',
    ).all(owner ?? null, owner ?? null) as { id: string; session_id: string }[]
    for (const r of pending) {
      this.db.run('update pending_perms set expired = 1, decided_at = ? where id = ?', [now, r.id])
      if (this.active.has(r.session_id)) this.blocked.add(r.session_id)
      this.wakePermission(r.id, null, true)
      this.emit('request_expired', r.session_id, { request_id: r.id })
    }
  }

  startCapability() {
    try { return startAdvertisement(readStartConfig(this.perchHome)) } catch { return null }
  }

  private emitStartResult(ref: string, ok: boolean, session_id: string | null, body: Record<string, unknown> = {}) {
    this.emit('start_session_result', session_id, { ref, ok, ...body })
  }

  private emitConfigResult(ref: string, ok: boolean, body: Record<string, unknown> = {}) {
    this.emit('start_config_result', null, { ref, ok, ...body })
  }

  private resolvePendingStart(keys: string | null, session_id: string, cwd: string) {
    if (!keys) return
    const pending = [...this.pendingStarts.values()].find((p) => p.keysSock === keys)
    if (!pending) return
    clearTimeout(pending.timer)
    if (pending.watch) clearInterval(pending.watch)
    this.pendingStarts.delete(pending.ref)
    this.db.run('update sessions set phone_owned = 1 where id = ?', [session_id])
    this.emitStartResult(pending.ref, true, session_id, {
      session_id, cwd, agent: pending.agent, warnings: pending.warnings,
    })
    if (pending.prompt && !pending.launchedWithPrompt) {
      const id = `${pending.ref}:prompt`
      this.db.run(
        'insert or ignore into inbox values (?, ?, ?, ?, ?)',
        [id, session_id, 'prompt', JSON.stringify({ text: pending.prompt }), 'queued'],
      )
      void this.flush(session_id)
    }
  }

  private failPendingStart(ref: string, error: string) {
    const pending = this.pendingStarts.get(ref)
    if (!pending) return
    clearTimeout(pending.timer)
    if (pending.watch) clearInterval(pending.watch)
    this.pendingStarts.delete(ref)
    try { pending.kill() } catch {}
    this.emitStartResult(ref, false, null, { error })
  }

  /// Phone → laptop: create and launch a CLI agent under the configured root.
  async startSession(m: Msg) {
    const body = m.body ?? {}
    const ref = typeof body.ref === 'string' && body.ref.length <= 64 ? body.ref : m.id
    const fail = (error: string) => this.emitStartResult(ref, false, null, { error })
    const agent = typeof body.agent === 'string' ? body.agent : ''
    if (!(START_AGENTS as readonly string[]).includes(agent)) return fail('This agent cannot be started from the phone.')
    const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : ''
    // Codex and agy only fire SessionStart once a thread has a first prompt; without one the
    // start could never be correlated to a session.
    if (agent !== 'claude' && !prompt) {
      return fail(`Add a first message to start ${agent} from the phone.`)
    }
    if (this.pendingStarts.size >= this.maxPendingStarts) return fail('Another session is already starting on this computer.')
    const now = Date.now()
    this.startTimes = this.startTimes.filter((t) => now - t < 60_000)
    if (this.startTimes.length >= 5) return fail('Too many session starts; wait a minute and try again.')
    const owned = (this.db.query(
      'select count(*) n from sessions where phone_owned = 1 and ended = 0',
    ).get() as { n: number }).n
    if (owned >= this.maxPhoneSessions) return fail('This computer already has the maximum number of phone-started sessions.')

    let config: StartConfig
    try { config = readStartConfig(this.perchHome) } catch (e) {
      return fail(`Session start config is invalid: ${e instanceof Error ? e.message : String(e)}`)
    }
    if (!config.enabled) return fail('Remote session start is not enabled on this computer.')
    const root = effectiveRoot(config, agent)
    if (!root) return fail(`No session root is configured for ${agent} on this computer.`)

    let name = ''
    try { name = validateSessionName(body.name) } catch (e) {
      return fail(e instanceof Error ? e.message : 'Invalid session name.')
    }
    let cwd = ''
    try { cwd = resolveSessionTarget(root, name) } catch (e) {
      return fail(e instanceof Error ? e.message : 'Could not create the session folder.')
    }
    let warnings: string[] = []
    try {
      warnings = ensureProjectTrust(agent as StartAgent, cwd, this.home, this.env).warnings
    } catch (e) {
      return fail(`Could not prepare ${agent} trust for this folder: ${e instanceof Error ? e.message : String(e)}`)
    }

    let pty: StartPty
    try {
      pty = this.spawnSession(agent as StartAgent, cwd, ref, prompt, name)
    } catch (e) {
      return fail(`Could not start ${agent}: ${e instanceof Error ? e.message : String(e)}`)
    }
    const pid = pty.pid
    if (!pid) return fail(`Could not start ${agent}.`)
    const timer = setTimeout(() => this.failPendingStart(ref, 'Timed out waiting for the agent to start.'), this.startTimeoutMs)
    timer.unref?.()
    const watch = setInterval(() => {
      if (this.pendingStarts.has(ref) && !pty.alive()) {
        this.failPendingStart(ref, 'The agent exited before starting.')
      }
    }, 1000)
    watch.unref?.()
    this.pendingStarts.set(ref, {
      ref, agent: agent as StartAgent, cwd, keysSock: pty.keysSock, pid, deadline: now + this.startTimeoutMs,
      warnings, timer, watch, kill: pty.kill,
      ...(prompt ? { prompt, launchedWithPrompt: agent !== 'claude' } : {}),
    })
    this.startTimes.push(now)
  }

  private sendStartConfig(m: Msg) {
    const ref = typeof m.body?.ref === 'string' ? m.body.ref : m.id
    try {
      const config = readStartConfig(this.perchHome)
      this.emit('start_config', null, {
        ref, ok: true, enabled: config.enabled, root: config.root, agents: config.agents,
      })
    } catch (e) {
      this.emit('start_config', null, { ref, ok: false, error: e instanceof Error ? e.message : String(e) })
    }
  }

  private setStartConfig(m: Msg) {
    const ref = typeof m.body?.ref === 'string' ? m.body.ref : m.id
    try {
      const next = normalizeStartConfig(m.body?.config ?? m.body)
      writeStartConfig(this.perchHome, next)
      this.emitConfigResult(ref, true)
    } catch (e) {
      this.emitConfigResult(ref, false, { error: e instanceof Error ? e.message : String(e) })
    }
  }

  private async endLauncher(sock: string): Promise<boolean> {
    try {
      const res = await fetch('http://perch/end', { unix: sock, method: 'POST' })
      return res.ok
    } catch { return false }
  }

  async endFromPhone(session_id: string, m: Msg) {
    const ref = typeof m.body?.ref === 'string' ? m.body.ref : m.id
    const row = this.db.query(
      'select keys, agent_desktop, phone_owned, ended from sessions where id = ?',
    ).get(session_id) as { keys: string | null; agent_desktop: number; phone_owned: number; ended: number } | null
    const fail = (error: string) => this.emit('end_session_result', session_id, { ref, ok: false, error })
    if (!row) return fail('This session no longer exists.')
    if (row.ended) return this.emit('end_session_result', session_id, { ref, ok: true })
    if (row.agent_desktop === 1) return fail('Desktop sessions cannot be ended from the phone; quit the app on the computer.')
    if (!this.away && row.phone_owned !== 1) return fail('Switch to Away to end a session started on the computer.')
    let warning: string | undefined
    if (row.keys) {
      const stopped = await this.endLauncher(row.keys)
      if (!stopped) warning = 'The terminal did not confirm; the session will end on the next reconcile.'
    }
    this.end(session_id, 'ended_from_phone')
    this.emit('end_session_result', session_id, { ref, ok: true, ...(warning ? { warning } : {}) })
  }

  /// A phone-triggered update. The pull is asynchronous and the progress checkpoint is emitted
  /// before it starts, so a slow git process neither blocks the watcher's long-polls nor hides
  /// the first phase from the phone. An update that is already current finishes with `ready`
  /// instead of restarting for nothing.
  private async updateFromPhone(s: string, m: Msg) {
    let replied = false
    const finish = (ok: boolean, extra: Record<string, unknown> = {}) => {
      if (replied) return
      replied = true
      this.emit('update_result', s, { ref: m.id, ok, ...extra })
    }
    if (Date.now() - Number(this.get('last_update') ?? 0) < 5 * 60_000) {
      return finish(false, { error: 'already updated recently' })
    }
    if (!existsSync(`${this.updateDir}/.git`)) {
      this.emitUpdateProgress('failed', 100, s)
      return finish(false, { error: 'this perch is not a git checkout; update it manually' })
    }
    const lock = acquireUpdateLock(this.perchHome)
    if (!lock) return finish(false, { error: 'an update is already running' })
    try {
      this.emitUpdateProgress('pulling', 15, s)
      const before = (await this.git(['rev-parse', 'HEAD'])).out.trim()
      const pull = await this.git(['pull', '--ff-only'])
      if (pull.code !== 0) {
        const detail = (pull.err.trim().split('\n').pop() ?? '').slice(0, 200)
        this.emitUpdateProgress('failed', 100, s)
        return finish(false, { error: detail || 'git pull failed' })
      }
      const after = (await this.git(['rev-parse', 'HEAD'])).out.trim()
      this.set('last_update', String(Date.now()))
      if (before && after && before === after) {
        this.emitUpdateProgress('ready', 100, s)
        return finish(true, { up_to_date: true })
      }
      // The new watcher announces the remaining phases when it boots.
      this.set('update_pending', String(Date.now()))
      this.emitUpdateProgress('pulled', 60, s)
      this.emitUpdateProgress('restarting', 75, s)
      // This watcher still runs the old modules; restart into the pulled checkout. The result
      // above is already in the outbox, so the next watcher delivers it.
      finish(true)
      lock.release() // do not make the new watcher wait behind the process it replaces
      try {
        this.restart()
      } catch (e) {
        this.set('update_pending', '0')
        this.emitUpdateProgress('failed', 100, s)
        console.error(new Date().toISOString(), 'update restart failed:', (e as Error).message)
      }
    } catch (e) {
      this.emitUpdateProgress('failed', 100, s)
      finish(false, { error: e instanceof Error ? e.message : String(e) })
    } finally {
      lock.release()
    }
  }

  // ---- called for every message from the phone (via server sync, or `perch send`) ----

  /// The minimum inbox row for a prediction message: the columns plus the identifiers a retry
  /// would repeat. Context, prompts and other decrypted content are deliberately not retained.
  private predictionReceipt(type: string, body: Record<string, unknown>): Record<string, unknown> {
    const receipt: Record<string, unknown> = { receipt: type }
    for (const key of ['request_id', 'source_turn_id', 'provider', 'expires_at']) {
      const value = body[key]
      if (typeof value === 'string' || typeof value === 'number') receipt[key] = value
    }
    return receipt
  }

  /// Removes prediction context persisted by older clients and drops replies that a previous
  /// process could no longer match to an in-flight request. Ordinary inbox rows are untouched.
  private scrubPredictionState() {
    const rows = this.db.query(
      `select id, type, body from inbox where type in ('prediction_request', 'prediction_cancel')`,
    ).all() as { id: string; type: string; body: string | null }[]
    for (const row of rows) {
      let body: Record<string, unknown> = {}
      try { body = row.body ? JSON.parse(row.body) as Record<string, unknown> : {} } catch {}
      const receipt = JSON.stringify(this.predictionReceipt(row.type, body ?? {}))
      if (receipt !== row.body) this.db.run('update inbox set body = ? where id = ?', [receipt, row.id])
    }
    this.db.run(`delete from outbox where json_extract(json, '$.type') = 'composer_prediction'`)
    // A draft_result row whose real body only lived in memory has lost its token; it can never
    // authorise a transfer again. Drop it instead of delivering a receipt-shaped answer.
    this.db.run(`delete from outbox where json_extract(json, '$.type') = 'draft_result' and json_extract(json, '$.body.receipt') is not null`)
  }

  /// Phone → laptop one-time draft transfer. Handled before the inbox dedupe: a retried request
  /// may arrive under a new message id on another route and must return the known outcome without
  /// writing twice. Only a receipt is persisted; the text and token stay in memory.
  private async handleDraftWrite(m: Msg, from: string | undefined) {
    const session = m.session_id
    const body = (m.body ?? {}) as Record<string, unknown>
    const action = body.action
    const requestId = typeof body.request_id === 'string'
      ? body.request_id
      : typeof body.ref === 'string' ? body.ref : ''
    if (!from || !session || !requestId || (action !== 'prepare' && action !== 'transfer')) return
    // The sender is the authenticated decryption key; never trust a body field for it.
    if (!this.pairedPhone(from)) return
    // A duplicate of an already-answered request returns that outcome even after its deadline.
    // Checking expiry first let a delayed replay overwrite an `applied` receipt with `expired`.
    if (this.draftReceipt(from, session, requestId)) return this.duplicateDraftResult(session, from, requestId)
    const expires = this.draftDeadline(body.expires_at)
    if (!expires) {
      this.setDraftReceipt(from, session, requestId, 'expired')
      this.emitDraftResult(session, from, requestId, 'expired', { reason: 'The transfer expired before it reached the laptop.' })
      return
    }
    if (action === 'prepare') return this.draftPrepare(session, from, requestId, expires)
    return this.draftTransfer(session, from, requestId, expires, body)
  }

  private duplicateDraftResult(session: string, phone: string, requestId: string) {
    const status = this.draftReceipt(phone, session, requestId)
    if (!status) return
    if (status === 'preparing' || status === 'pending') {
      // The request was claimed but never confirmed. The write may or may not have happened, so
      // preserve both drafts and tell the user to check the laptop. Never replay it.
      this.protect(session, requestId)
      this.emitDraftResult(session, phone, requestId, 'uncertain', {
        reason: 'The laptop did not confirm this transfer. Check the laptop before trying again.',
      })
      return
    }
    if (status === 'ready') {
      // A prepare token is single-use and was kept in memory; a repeat cannot reissue it.
      this.emitDraftResult(session, phone, requestId, 'conflict', {
        reason: 'This transfer was already prepared. Tap Continue on laptop again.',
      })
      return
    }
    this.emitDraftResult(session, phone, requestId, status, {
      ...(status === 'conflict' || status === 'unavailable' || status === 'expired'
        ? { reason: 'This transfer was already answered.' } : {}),
    })
  }

  private async draftPrepare(session: string, phone: string, requestId: string, expires: number) {
    if (!this.claimDraft(phone, session, requestId, 'preparing')) return this.duplicateDraftResult(session, phone, requestId)
    const eligible = this.draftEligibility(session)
    if (!eligible.ok) {
      this.setDraftReceipt(phone, session, requestId, eligible.status)
      return this.emitDraftResult(session, phone, requestId, eligible.status, {
        reason: eligible.reason, reason_code: eligible.status,
      })
    }
    const sock = this.composerSocket(session)
    if (!sock) {
      this.setDraftReceipt(phone, session, requestId, 'unavailable')
      return this.emitDraftResult(session, phone, requestId, 'unavailable', {
        reason: 'Restart this session through Perch to enable Continue on laptop.',
      })
    }
    const reply = await this.composerPost(sock, '/draft/prepare', { expires_at: expires })
    if (!reply || reply.ok !== true || typeof reply.token !== 'string') {
      const status = reply?.status === 'conflict' ? 'conflict'
        : reply?.status === 'expired' ? 'expired' : 'unavailable'
      this.setDraftReceipt(phone, session, requestId, status)
      return this.emitDraftResult(session, phone, requestId, status, {
        reason: typeof reply?.reason === 'string' ? reply.reason : 'The laptop terminal did not answer.',
        reason_code: status,
      })
    }
    const now = Date.now()
    for (const [token, record] of this.draftTokens) if (record.expires <= now) this.draftTokens.delete(token)
    if (this.draftTokens.size >= 32) {
      const oldest = this.draftTokens.keys().next().value
      if (oldest) this.draftTokens.delete(oldest)
    }
    this.draftTokens.set(reply.token, { phone, session, expires })
    this.setDraftReceipt(phone, session, requestId, 'ready')
    this.emitDraftResult(session, phone, requestId, 'ready', {
      token: reply.token, expires_at: expires, layout: reply.layout,
    })
  }

  private async draftTransfer(
    session: string,
    phone: string,
    requestId: string,
    expires: number,
    body: Record<string, unknown>,
  ) {
    if (!this.claimDraft(phone, session, requestId, 'pending')) return this.duplicateDraftResult(session, phone, requestId)
    const token = typeof body.token === 'string' ? body.token : ''
    // The prepare token is single-use and bound to the authenticated phone and session.
    const record = this.draftTokens.get(token)
    this.draftTokens.delete(token)
    if (!record || record.phone !== phone || record.session !== session || record.expires < Date.now()) {
      this.setDraftReceipt(phone, session, requestId, 'conflict')
      return this.emitDraftResult(session, phone, requestId, 'conflict', {
        reason: 'The laptop input changed before the draft arrived.', reason_code: 'conflict',
      })
    }
    const validated = validateTransferText(body.text)
    if (!validated.ok) {
      this.setDraftReceipt(phone, session, requestId, 'unavailable')
      return this.emitDraftResult(session, phone, requestId, 'unavailable', {
        reason: validated.reason, reason_code: 'invalid_text',
      })
    }
    const eligible = this.draftEligibility(session)
    if (!eligible.ok) {
      this.setDraftReceipt(phone, session, requestId, eligible.status)
      return this.emitDraftResult(session, phone, requestId, eligible.status, {
        reason: eligible.reason, reason_code: eligible.status,
      })
    }
    const sock = this.composerSocket(session)
    if (!sock) {
      this.setDraftReceipt(phone, session, requestId, 'unavailable')
      return this.emitDraftResult(session, phone, requestId, 'unavailable', {
        reason: 'Restart this session through Perch to enable Continue on laptop.',
      })
    }
    // Protect before the side effect. A concurrent phone prompt is now held or refused, and a
    // crash between here and the result leaves the session uncertain rather than open.
    this.protect(session, requestId)
    const reply = await this.composerPost(sock, '/draft/transfer', {
      token, text: validated.text, request_id: requestId, expires_at: expires,
    })
    if (!reply) {
      // The request may or may not have reached the launcher. Never retry or infer failure.
      this.setDraftReceipt(phone, session, requestId, 'uncertain')
      return this.emitDraftResult(session, phone, requestId, 'uncertain', {
        reason: 'The laptop did not confirm the draft. Check the laptop before trying again.',
        reason_code: 'no_answer',
      })
    }
    const status = typeof reply.status === 'string' ? reply.status : 'uncertain'
    if (status === 'applied') {
      this.setDraftReceipt(phone, session, requestId, 'applied')
      return this.emitDraftResult(session, phone, requestId, 'applied', {
        revision: typeof reply.revision === 'number' ? reply.revision : undefined,
      })
    }
    if (status === 'uncertain') {
      this.setDraftReceipt(phone, session, requestId, 'uncertain')
      return this.emitDraftResult(session, phone, requestId, 'uncertain', {
        reason: typeof reply.reason === 'string' ? reply.reason : 'Check the laptop before trying again.',
        reason_code: 'uncertain',
      })
    }
    // A confirmed refusal happened before any write; the ordinary input paths may resume.
    const confirmed = status === 'conflict' || status === 'expired' || status === 'unavailable'
    if (confirmed) this.clearProtection(session)
    const receipt = confirmed ? status : 'uncertain'
    this.setDraftReceipt(phone, session, requestId, receipt)
    this.emitDraftResult(session, phone, requestId, receipt, {
      reason: typeof reply.reason === 'string' ? reply.reason : undefined,
      reason_code: receipt,
    })
  }

  receive(m: Msg, from?: string) {
    if (m.type === 'draft_write') { void this.handleDraftWrite(m, from); return }
    if (m.type === 'draft_result') return
    const body = PREDICTION_RECEIPT_TYPES.has(m.type)
      ? this.predictionReceipt(m.type, (m.body ?? {}) as Record<string, unknown>)
      : m.body
    const fresh = this.db.run('insert or ignore into inbox values (?, ?, ?, ?, ?)', [
      m.id, m.session_id ?? null, m.type, JSON.stringify(body), 'done',
    ]).changes
    if (!fresh) return // at-least-once delivery: drop repeats
    if (m.type === 'start_session') return void this.startSession(m)
    if (m.type === 'get_start_config') return this.sendStartConfig(m)
    if (m.type === 'set_start_config') return void this.setStartConfig(m)
    const s = m.session_id!
    switch (m.type) {
      case 'end_session':
        return void this.endFromPhone(s, m)
      case 'prompt':
        // A question or approval cannot be answered by a chat message. Hold the message until
        // Claude finishes the turn; by then any dialog was answered at the terminal or on the
        // phone, and `stop`/`interrupt` clears the approvals before typing the queue.
        this.db.run(`update inbox set state = 'queued' where id = ?`, [m.id])
        return void this.flush(s)
      case 'set_auto_approve':
        return this.setAutoApprove(m, from)
      case 'decision': {
        if (typeof m.body.request_id !== 'string') return
        const requestId = m.body.request_id
        const polled = this.db.query('select tool, input, expired, session_id, terminal, owner, decision from pending_perms where id = ?').get(requestId) as
          { tool: string | null; input: string | null; expired: number; session_id: string; terminal: number; owner: string | null; decision: string | null } | null
        if (polled) {
          if (polled.session_id !== s || (polled.owner && (from !== polled.owner || !this.pairedPhone(from)))) return
          if (polled.decision) return // a second tap cannot overwrite an answer awaiting its next poll
          // Already expired at the terminal or by a timeout: tell the phone its answer is too late.
          if (polled.expired) return this.emit('decision_result', s, { ref: m.id, ok: false, error: 'request expired' })
          const decision = toDecision(polled.tool ?? '', polled.input ? JSON.parse(polled.input) : null, m.body)
          this.db.run('update pending_perms set decision = ?, decided_at = ? where id = ? and expired = 0', [JSON.stringify(decision), Date.now(), requestId])
          // The CLI owns this prompt; no hook is waiting. Press the agent's own shortcut key.
          if (polled.terminal) return void this.answerTerminal(m, requestId, polled.session_id, decision)
          this.wakePermission(requestId, decision)
          return
        }
        const p = this.perms.get(requestId)
        if (!p) return this.emit('decision_result', s, { ref: m.id, ok: false, error: 'request expired' })
        if (p.session !== s || (p.owner && (from !== p.owner || !this.pairedPhone(from)))) return
        this.perms.delete(requestId)
        return p.resolve(toDecision(p.tool, p.input, m.body))
      }
      case 'update': {
        const reply = (ok: boolean, extra: Record<string, unknown> = {}) =>
          this.emit('update_result', s, { ref: m.id, ok, ...extra })
        // Check-only (client protocol 7): report what the checkout's branch has upstream without
        // pulling. Entering several chats queues several checks, so a second one inside five
        // seconds is ignored.
        if (m.body?.check === true) {
          const now = Date.now()
          if (now - this.lastUpdateCheck < 5_000) return
          this.lastUpdateCheck = now
          if (!existsSync(`${this.updateDir}/.git`)) {
            return reply(false, { check: true, error: 'this perch is not a git checkout; update it manually' })
          }
          return void this.checkForUpdate().then((update) => {
            if (!update) return reply(false, { check: true, error: 'update check failed' })
            reply(true, { check: true, ...update })
          })
        }
        return void this.updateFromPhone(s, m)
      }
      case 'interrupt':
        if (this.protectedSessions.has(s)) {
          return this.emit('interrupted', s, {
            ref: m.id, ok: false, error: 'The laptop has an unsent draft.',
          })
        }
        return void this.type(s, ['\x1b']).then((ok) => {
          if (ok) {
            this.setActive(s, false)
            this.modal.delete(s)
            this.blocked.delete(s)
            this.expireApprovals(s)
            void this.flush(s)
          }
          this.emit('interrupted', s, { ref: m.id, ok })
        }) // Esc
      case 'command': {
        const text = String(m.body.text)
        if (!COMMAND_RE.test(text)) return this.emit('command_result', s, { ref: m.id, ok: false, error: 'invalid command' })
        if (this.protectedSessions.has(s)) {
          return this.emit('command_result', s, {
            ref: m.id, ok: false, error: 'The laptop has an unsent draft.',
          })
        }
        if (!this.canType(s)) return this.emit('command_result', s, { ref: m.id, ok: false, error: 'an approval is open on the laptop' })
        const echo = { text, at: Date.now() }
        this.typed.push(echo)
        return void this.serialized(s, async () => {
          // A running command keeps its text in the composer; typing another one now would append
          // to it. Replace it only when it is our own restored prompt, wait out a short redraw,
          // then fail loudly instead of corrupting the input.
          let busy = await this.composerBusy(s)
          if (busy) busy = !(await this.clearEcho(s))
          const until = Date.now() + this.commandBusyWaitMs
          while (busy && Date.now() < until && this.canType(s)) {
            await Bun.sleep(100)
            busy = await this.composerBusy(s)
          }
          if (busy) {
            this.typed.splice(this.typed.indexOf(echo), 1)
            return this.emit('command_result', s, { ref: m.id, ok: false, error: 'The laptop input is not empty.' })
          }
          const ok = await this.type(s, [text, '\r'])
          if (!ok) this.typed.splice(this.typed.indexOf(echo), 1)
          else this.lastPrompt.set(s, { text, at: Date.now() })
          this.emit('command_result', s, { ref: m.id, ok })
        })
      }
      case 'prediction_request':
        return this.handlePredictionRequest(m, from)
      case 'prediction_cancel':
        return this.handlePredictionCancel(m, from)
      case 'presence':
        this.away = !!m.body.away
        this.set('away', this.away ? '1' : '0')
        this.emit('presence', null, { away: this.away }) // phone mirrors the laptop's actual state
        // Back at the keyboard: let the terminal own any request the phone hasn't answered, instead
        // of leaving the CLI blocked on a hook until the (long) phone timeout. The phone's terminal
        // sheet also gives the session back; the person at the keyboard can finish or dismiss it.
        if (!this.away) {
          this.releasePermissions()
          for (const session of [...this.terminalActive]) this.releaseTerminal(session)
        }
        for (const r of this.db.query(`select distinct session_id s from inbox where state = 'queued'`).all() as { s: string }[]) {
          void this.flush(r.s)
        }
        return
      case 'terminal': {
        if (!m.session_id) return
        return void this.terminal(m.session_id, m, from)
      }
      case 'keys': {
        if (!m.session_id) return
        return void this.terminalKeys(m.session_id, m, from)
      }
    }
  }

  async type(session: string, chunks: string[]) {
    // A phone-transferred draft owns the input. Let the launcher release it only after it observes
    // a settled empty composer; never type over the draft.
    if (this.protectedSessions.has(session)) {
      await this.releaseProtectionIfEmpty(session, false)
      if (this.protectedSessions.has(session)) return false
    }
    const sock = (this.db.query('select keys from sessions where id = ?').get(session) as { keys: string | null } | null)?.keys
    if (!sock) return false
    try {
      for (const c of chunks) {
        if (!(await this.keys(sock, c))) return false
        await Bun.sleep(this.keyDelay)
      }
      return true
    } catch {
      return false // launcher gone: session ended
    }
  }

  // Typing is only safe when nobody is at the keyboard (away), no terminal dialog can be open,
  // and the phone is not holding the session open on a terminal menu.
  canDrive(session: string) {
    const approval = this.db.query(
      'select 1 from pending_perms where session_id = ? and decision is null and expired = 0 limit 1',
    ).get(session)
    const owned = (this.db.query('select phone_owned from sessions where id = ?').get(session) as
      { phone_owned: number } | null)?.phone_owned === 1
    return (this.away || owned) && !approval && !this.modal.has(session) && !this.blocked.has(session) &&
      ![...this.perms.values()].some((p) => p.session === session)
  }

  canType(session: string) {
    return this.canDrive(session) && !this.terminalActive.has(session) && !this.protectedSessions.has(session)
  }

  private sessionSocket(session: string) {
    return (this.db.query('select keys from sessions where id = ?').get(session) as { keys: string | null } | null)?.keys ?? null
  }

  private protect(session: string, requestId: string) {
    this.protectedSessions.set(session, { requestId, at: Date.now() })
    if (this.protectionTimers.has(session)) return
    // The launcher releases protection only when it observes a settled empty input. Keep checking
    // while a draft is held so queued ordinary messages can resume without a phone action.
    const timer = setInterval(() => { void this.releaseProtectionIfEmpty(session) }, 2000)
    timer.unref?.()
    this.protectionTimers.set(session, timer)
  }

  /// A watcher restart loses the in-memory protection map while the launcher keeps its own guard.
  /// Ask each live launcher once so queued prompts wait for the draft to clear instead of failing.
  async adoptLauncherProtection(): Promise<void> {
    const rows = this.db.query(
      `select id from sessions where ended = 0 and composer is not null`,
    ).all() as { id: string }[]
    for (const row of rows) {
      const state = await this.composerState(row.id)
      if (!state) continue
      if (state.protected) this.protect(row.id, 'launcher')
      else this.clearProtection(row.id)
    }
  }

  private clearProtection(session: string) {
    this.protectedSessions.delete(session)
    const timer = this.protectionTimers.get(session)
    if (timer) clearInterval(timer)
    this.protectionTimers.delete(session)
  }

  /// Clears protection only on the launcher's own settled-empty observation. A missing or
  /// unreadable launcher keeps the guard: a restart proves nothing about the buffer.
  private async releaseProtectionIfEmpty(session: string, flush = true) {
    if (!this.protectedSessions.has(session)) return
    const state = await this.composerState(session)
    if (!state || state.state !== 'empty' || state.protected) return
    this.clearProtection(session)
    if (flush) void this.flush(session)
  }

  /// The launcher's read-only composer state. Nil means the launcher is gone or predates the
  /// composer protocol; callers must treat that as "not proven".
  private async composerState(session: string): Promise<{ state: string; revision: number; protected: boolean } | null> {
    const sock = this.composerSocket(session)
    if (!sock) return null
    try {
      const res = await fetch('http://perch/composer', { unix: sock, signal: AbortSignal.timeout(1500) })
      if (!res.ok) return null
      const body = (await res.json()) as Record<string, unknown>
      if (body?.perch_composer !== 1 || typeof body.state !== 'string') return null
      return {
        state: body.state,
        revision: Number(body.revision) || 0,
        protected: body.protected === true,
      }
    } catch {
      return null
    }
  }

  private async composerPost(sock: string, path: string, body: Record<string, unknown>): Promise<Record<string, any> | null> {
    try {
      const res = await fetch(`http://perch${path}`, {
        unix: sock,
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(4000),
      })
      const out = (await res.json()) as Record<string, any>
      return out && typeof out === 'object' ? out : null
    } catch {
      return null
    }
  }

  /// A result for one phone only. The relay route is gated on protocol 8; direct phones still read
  /// the row from the outbox. Bodies carry no draft text.
  private emitDraftResult(session: string, phone: string, requestId: string, status: string, extra: Record<string, unknown> = {}) {
    if (!this.hasRelayConfig && this.localPhones().length === 0) return
    const body = { ref: requestId, request_id: requestId, status, ...extra }
    const m = this.message('draft_result', session, body, false, [phone])
    // A prepare token is kept in memory only; the durable row carries a receipt instead.
    this.storeMessage(m, !this.relayTakesDraft(), typeof extra.token === 'string' ? body : undefined)
  }

  private relayTakesDraft(): boolean {
    return !this.hasRelayConfig || !this.relayHandshake || this.relayProtocol >= 8
  }


  /// A deadline is validated before any local clamp. Missing, malformed or already-elapsed values
  /// never authorize work; a far-future value is bounded to 15 seconds.
  private draftDeadline(raw: unknown): number | null {
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return null
    const now = Date.now()
    if (raw <= now) return null
    return Math.min(raw, now + 15_000)
  }

  private draftReceipt(phone: string, session: string, requestId: string): string | null {
    const row = this.db.query(
      'select status from draft_receipts where phone = ? and session = ? and request_id = ?',
    ).get(phone, session, requestId) as { status: string } | null
    return row?.status ?? null
  }

  /// Claims a request before its side effect. False means another route already handled it.
  private claimDraft(phone: string, session: string, requestId: string, status: string): boolean {
    const result = this.db.run(
      `insert or ignore into draft_receipts (phone, session, request_id, status, created) values (?, ?, ?, ?, ?)`,
      [phone, session, requestId, status, Date.now()],
    )
    return result.changes === 1
  }

  private static readonly TERMINAL_DRAFT_STATUSES = new Set([
    'applied', 'uncertain', 'expired', 'conflict', 'unavailable',
  ])

  private setDraftReceipt(phone: string, session: string, requestId: string, status: string) {
    // A completed outcome is final for its request id. Late expiry or cleanup work must not
    // rewrite it, or the phone could be told `expired` about a draft that is already on screen.
    const current = this.draftReceipt(phone, session, requestId)
    if (current && Watcher.TERMINAL_DRAFT_STATUSES.has(current)) return
    this.db.run(
      `update draft_receipts set status = ? where phone = ? and session = ? and request_id = ?`,
      [status, phone, session, requestId],
    )
    this.db.run('delete from draft_receipts where created < ?', [Date.now() - 10 * 60_000])
  }

  /// Eligibility common to prepare and transfer. The launcher rechecks the same facts locally;
  /// this keeps a phone from queueing work that can never run.
  private draftEligibility(session: string): { ok: true } | { ok: false; status: 'unavailable' | 'conflict'; reason: string } {
    const row = this.db.query(
      'select agent, agent_desktop, ended, phone_owned, composer from sessions where id = ?',
    ).get(session) as { agent: string | null; agent_desktop: number; ended: number; phone_owned: number; composer: string | null } | null
    if (!row) return { ok: false, status: 'unavailable', reason: 'This session no longer exists.' }
    if (row.ended) return { ok: false, status: 'unavailable', reason: 'This session has ended.' }
    if (row.agent_desktop === 1) return { ok: false, status: 'unavailable', reason: 'Continue on laptop is for CLI sessions.' }
    if (row.phone_owned === 1) {
      return { ok: false, status: 'unavailable', reason: 'This session was started from the phone; there is no local keyboard.' }
    }
    if (!row.composer || !existsSync(row.composer)) {
      return { ok: false, status: 'unavailable', reason: 'Restart this session through Perch to enable Continue on laptop.' }
    }
    const agent = (row.agent ?? 'claude').toLowerCase()
    if (agent !== 'claude' && agent !== 'codex') {
      return { ok: false, status: 'unavailable', reason: 'Continue on laptop is available for Claude Code and Codex CLI.' }
    }
    if (!this.away) return { ok: false, status: 'unavailable', reason: 'Switch to Away to transfer a draft.' }
    if (this.terminalActive.has(session)) return { ok: false, status: 'unavailable', reason: 'Close the terminal menu first.' }
    if (!this.canDrive(session)) return { ok: false, status: 'unavailable', reason: 'An approval or dialog is open on the laptop.' }
    if (this.active.has(session)) return { ok: false, status: 'unavailable', reason: 'The agent is working; wait for it to finish.' }
    const queued = this.db.query(
      `select 1 from inbox where session_id = ? and state in ('queued', 'typing') limit 1`,
    ).get(session)
    if (queued) return { ok: false, status: 'unavailable', reason: 'A phone message is waiting for the laptop.' }
    if (this.protectedSessions.has(session)) {
      return { ok: false, status: 'conflict', reason: 'The laptop already holds a draft from Perch.' }
    }
    return { ok: true }
  }

  private holdTerminal(session: string, owner: string) {
    this.terminalActive.add(session)
    this.terminalOwners.set(session, owner)
    const old = this.terminalTimers.get(session)
    if (old) clearTimeout(old)
    this.terminalTimers.set(session, setTimeout(() => this.releaseTerminal(session), this.terminalTtl))
  }

  private releaseTerminal(session: string) {
    this.terminalActive.delete(session)
    this.terminalOwners.delete(session)
    const timer = this.terminalTimers.get(session)
    if (timer) clearTimeout(timer)
    this.terminalTimers.delete(session)
  }

  private staleTerminal(m: Msg) {
    const at = Date.parse(m.ts)
    return Number.isFinite(at) && Date.now() - at > 10_000
  }

  private hasMenu(snap: ScreenSnapshot | null) {
    if (!snap) return false
    // Only the SGR-only flag is trustworthy. A launcher older than 0.5.1 reports just the
    // display highlight, which the ordinary `❯` input prompt also sets: treating that as a menu
    // would press Esc into an empty prompt and reopen /rewind. Such screens are refused below.
    return typeof snap.menu === 'boolean' ? snap.menu : false
  }

  // A screen without the boolean menu flag came from a launcher older than the client update.
  private legacyScreen(snap: ScreenSnapshot | null) {
    return snap != null && typeof snap.menu !== 'boolean'
  }

  private terminalError(session: string, m: Msg, action: string, error: string) {
    this.emit('terminal_screen', session, { ref: m.id, action, error })
  }

  // Phone → laptop: open/refresh/close the terminal-menu bridge. The screen comes from the
  // `perch claude` launcher; `open` holds queued prompts until `close` (or the TTL).
  private async terminal(session: string, m: Msg, from?: string) {
    const action = String(m.body?.action ?? '')
    if (!['open', 'refresh', 'close'].includes(action)) return
    if (action !== 'close' && this.staleTerminal(m)) return
    const owner = from ?? ''
    if (this.terminalActive.has(session) && this.terminalOwners.get(session) !== owner) {
      // Another phone owns this menu. A close from here must not press keys or release its hold.
      if (action === 'close') return
      return this.terminalError(session, m, action, 'Another phone is using the terminal menu.')
    }
    // A protected draft owns the input. A close may still release the menu hold, but it must not
    // press Esc or flush into the draft; open/refresh are refused outright.
    if (this.protectedSessions.has(session)) {
      if (action === 'close') {
        this.releaseTerminal(session)
        this.emit('terminal_screen', session, { ref: m.id, action: 'close', menu: false })
        return
      }
      return this.terminalError(session, m, action, 'The laptop has an unsent draft.')
    }
    const sock = this.sessionSocket(session)
    if (action === 'close') {
      // A close with no matching hold is stale: never read, press Escape or flush on its behalf.
      if (!this.terminalActive.has(session)) {
        this.emit('terminal_screen', session, { ref: m.id, action: 'close', menu: false })
        return
      }
      if (!sock) {
        this.releaseTerminal(session)
        this.emit('terminal_screen', session, { ref: m.id, action: 'close', menu: false })
        return
      }
      // Closing always succeeds: read the screen once, press a single Esc if a menu is up, then
      // release the hold and answer no matter what the screen shows. Repeating Esc would be
      // harmful — a second Esc at the prompt reopens /rewind — and a detection guess must never
      // trap the phone. The final `menu` flag is informational; the app closes either way.
      let snap = await this.screen(sock)
      const hadMenu = this.hasMenu(snap) || (snap == null && m.body?.menu === true)
      if (hadMenu) {
        await this.type(session, ['\x1b'])
        await Bun.sleep(400)
        snap = (await this.screen(sock)) ?? snap
      }
      this.releaseTerminal(session)
      void this.flush(session)
      this.emit('terminal_screen', session, {
        ref: m.id, action: 'close', menu: hadMenu ? this.hasMenu(snap) : false,
        ...(snap ? { cols: snap.cols, rows: snap.rows, cursor: snap.cursor, version: snap.version, lines: snap.lines } : {}),
      })
      return
    }
    if (!sock) return this.terminalError(session, m, action, 'This session has no Perch terminal.')
    if (!this.canDrive(session)) return this.terminalError(session, m, action, 'Switch to Away (or close the dialog on the laptop) to use the terminal menu.')
    if (action === 'open') {
      this.holdTerminal(session, owner)
      await Bun.sleep(this.terminalOpenDelay) // let the command render its menu
    }
    const snap = await this.screen(sock)
    if (!snap) return this.terminalError(session, m, action, 'Could not read the laptop terminal screen.')
    if (this.legacyScreen(snap)) {
      // The launcher predates the verified-close protocol. Its PTY already has the command's
      // menu, so the watcher must not press keys or hold the session on a guess: tell the user
      // to restart the session instead.
      this.releaseTerminal(session)
      return this.terminalError(session, m, action, 'Restart the agent through Perch to update terminal menus.')
    }
    this.emit('terminal_screen', session, { ref: m.id, action, ...snap })
  }

  // Phone → laptop: named keys only. The screen is re-read after the keys so the sheet can show
  // the new selection; a stale request is ignored so a late relay retry cannot move a menu.
  private async terminalKeys(session: string, m: Msg, from?: string) {
    if (this.staleTerminal(m)) return
    const sock = this.sessionSocket(session)
    if (!sock) return this.terminalError(session, m, 'keys', 'This session has no Perch terminal.')
    if (this.protectedSessions.has(session)) {
      return this.terminalError(session, m, 'keys', 'The laptop has an unsent draft.')
    }
    if (!this.terminalActive.has(session)) return this.terminalError(session, m, 'keys', 'Open the terminal menu first.')
    const owner = from ?? ''
    if (this.terminalOwners.get(session) !== owner) {
      return this.terminalError(session, m, 'keys', 'Another phone is using the terminal menu.')
    }
    if (!this.canDrive(session)) return this.terminalError(session, m, 'keys', 'Switch to Away (or close the dialog on the laptop) to use the terminal menu.')
    const names = Array.isArray(m.body?.keys)
      ? m.body.keys.filter((k: unknown): k is string => typeof k === 'string').slice(0, 20)
      : []
    if (!names.length) return this.terminalError(session, m, 'keys', 'No keys were sent.')
    // Enter/Escape can dismiss the menu. Never send a key after the one that closes it, or the
    // rest of the batch would land in the composer.
    const stop = names.findIndex((k: string) => k === 'enter' || k === 'escape')
    const batch = stop >= 0 ? names.slice(0, stop + 1) : names
    const before = await this.screen(sock)
    const appCursor = before?.appCursor === true
    for (const name of batch) {
      // Ownership is rechecked for every key, including Enter.
      if (this.terminalOwners.get(session) !== owner) break
      const bytes = terminalKey(name, appCursor)
      if (!bytes) continue
      if (!(await this.type(session, [bytes]))) return this.terminalError(session, m, 'keys', 'The laptop terminal is gone.')
    }
    let snap = before
    if (before) {
      let after = await this.screen(sock)
      for (let i = 0; i < 8 && after && after.version === before.version; i++) {
        await Bun.sleep(80)
        after = await this.screen(sock)
      }
      snap = after ?? before
    } else {
      snap = await this.screen(sock)
    }
    if (!snap) return this.terminalError(session, m, 'keys', 'Could not read the laptop terminal screen.')
    this.emit('terminal_screen', session, { ref: m.id, action: 'keys', ...snap })
  }

  // Deliver queued phone messages by typing them into the session, like the user would.
  // Claude Code queues typed input natively: mid-turn it lands after the current tool call.
  async flush(session: string) {
    const sessionInfo = this.db.query('select agent, agent_desktop, ended from sessions where id = ?')
      .get(session) as { agent: string | null; agent_desktop: number; ended: number } | null
    // Desktop apps have no PTY. A supported adapter queues the prompt through the app's own
    // interface instead; unsupported ones still fail visibly.
    if (sessionInfo?.agent_desktop === 1) return this.flushDesktop(session, sessionInfo.agent, sessionInfo.ended === 1)
    return this.serialized(session, () => this.flushTyped(session))
  }

  private async flushTyped(session: string) {
    if (!this.canType(session)) return // Home mode or an open dialog: keep waiting
    const rows = this.db.query(`select id, body from inbox where session_id = ? and state = 'queued' order by rowid`).all(session) as { id: string; body: string }[]
    if (!rows.length) return
    const ids = rows.map((r) => r.id)
    const markRows = (state: string, rowIds: string[]) => {
      if (!rowIds.length) return
      this.db.run(`update inbox set state = ? where id in (${rowIds.map(() => '?').join()})`, [state, ...rowIds])
    }
    markRows('typing', ids) // claim synchronously so a concurrent flush can't type them twice
    const queued = rows.map((r) => ({ id: r.id, text: JSON.parse(r.body).text as string }))
    const pending = new Set(ids)
    const sessionRow = this.db.query('select cwd, agent from sessions where id = ?')
      .get(session) as { cwd: string | null; agent: string | null } | null
    // Rows created before the agent column existed have no agent; they are Claude sessions.
    const adapter = getAdapter(sessionRow?.agent) ?? getAdapter('claude')
    const shellPrefixes = adapter?.inlineShellPrefixes ?? []
    const typedPrompt = adapter?.promptAcceptance === 'typed'
    const hookPrompt = adapter?.promptAcceptance === 'hook'
    // Only phones that advertise the echo dedupe get a typed prompt back: an older app would render
    // it as a second "typed at the computer" bubble, and nobody could open the seal.
    const capable = (this.phones() ?? []).filter((p) => p.phone_echo === 1 || p.phone_echo === true)
    const to = capable.map((p) => p.pubkey)
    const cwd = sessionRow?.cwd ?? null
    const fail = (error: string, echo?: { text: string; at: number }) => {
      if (echo) {
        const i = this.typed.indexOf(echo)
        if (i >= 0) this.typed.splice(i, 1)
      }
      const failed = [...pending]
      pending.clear()
      markRows('failed', failed)
      this.emit('delivery_failed', session, { ids: failed, error }, this.away)
    }
    // Each phone message is its own prompt: paste, Enter, confirm the agent took it, then the
    // next. The agent's own queue keeps them in order while a turn runs.
    const justTyped = new Set<string>()
    for (const row of queued) {
      // Re-check before every message. Text this flush just typed is never cleared: the CLI may
      // not have taken the Enter yet, and waiting is the only safe move. Text from an earlier
      // message (Esc returned it to the composer) may be replaced once the launcher confirms it.
      if (await this.composerBusy(session)) {
        let empty = await this.clearEcho(session, justTyped)
        const until = Date.now() + this.composerSettleMs
        while (!empty && Date.now() < until) {
          await Bun.sleep(50)
          empty = !(await this.composerBusy(session))
        }
        if (!empty) {
          markRows('queued', [...pending])
          pending.clear()
          return this.scheduleFlush(session)
        }
      }
      const text = typeof row.text === 'string' ? row.text : String(row.text ?? '')
      const echo = { text, at: Date.now() } // before typing: the prompt hook can fire before type() returns
      this.typed.push(echo)
      if (this.typed.length > 20) this.typed.shift()
      const typedShell = shellPrefixes.some((prefix) => text.trimStart().startsWith(prefix)) &&
        adapter?.inlineShellAcceptance === 'typed'
      const path = this.read.get(session)?.path
      let from = 0
      try { if (path) from = statSync(path).size } catch {}
      if (!(await this.type(session, [paste(text), '\r']))) {
        // A launcher holding a transferred draft refuses writes. After a watcher restart the map
        // is empty, so re-adopt the launcher's guard and keep the message queued rather than
        // reporting a false "session ended" and marking it failed.
        const state = await this.composerState(session)
        if (state?.protected) {
          this.typed.splice(this.typed.indexOf(echo), 1)
          markRows('queued', [...pending])
          pending.clear()
          this.protect(session, 'launcher')
          return
        }
        const sessionKeys = this.db.query('select keys, agent_desktop, ended from sessions where id = ?').get(session) as
          { keys: string | null; agent_desktop: number; ended: number } | null
        return fail(sessionKeys && sessionKeys.ended === 0 && sessionKeys.keys === null && sessionKeys.agent_desktop === 1
          ? 'desktop session does not accept typed prompts'
          : 'session ended', echo)
      }
      // Esc can return this paste to the composer before the agent works; remember it so the next
      // phone message can replace it (the launcher compares the exact text). Text from this flush
      // is excluded from that replacement until the next flush: its Enter may still be in flight.
      const pasted = text.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '')
      this.lastPrompt.set(session, { text: pasted, at: Date.now() })
      justTyped.add(pasted)
      const acceptSession = hookPrompt ? session : undefined
      // Keystrokes reaching the terminal don't mean the agent took them (its input may not have
      // had focus, or the Enter was swallowed). Wait for the agent's transcript or prompt hook;
      // press Enter once more in case the text sits unsubmitted, then give up loudly. Inline-shell
      // prompts with no acknowledgment, and adapters explicitly marked `typed`, trust the typing.
      if (!typedPrompt && !typedShell && (path || acceptSession)
        && !(await this.accepted(path, from, text, shellPrefixes, acceptSession))) {
        await this.type(session, ['\r'])
        if (!(await this.accepted(path, from, text, shellPrefixes, acceptSession))) return fail('not taken', echo)
      }
      // Claude Code's UserPromptSubmit echo of this text is dropped by `typed`, so report the
      // prompt up from here. The source inbox id lets the sending phone drop its own echo.
      if (capable.length && text) {
        this.emit('user_prompt', session, { cwd, text, phone_msg_id: row.id }, false, to)
      }
      markRows('delivered', [row.id])
      pending.delete(row.id)
      this.emit('delivered', session, { ids: [row.id] })
      if (typedShell || typedPrompt) {
        const ti = this.typed.indexOf(echo)
        if (ti >= 0) this.typed.splice(ti, 1) // no prompt hook will arrive to consume it
      }
    }
  }

  /// Runs phone input for one session one action at a time. The composer check and the write it
  /// guards have to be a single step: a slash command and a queued prompt that both saw an empty
  /// composer must not then type into each other.
  private serialized<T>(session: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.inputChains.get(session) ?? Promise.resolve()
    const run = prev.then(fn, fn)
    const tail = run.then(() => undefined, () => undefined)
    this.inputChains.set(session, tail)
    void tail.then(() => { if (this.inputChains.get(session) === tail) this.inputChains.delete(session) })
    return run
  }

  /// Whether the launcher shows, or cannot rule out, text in the composer. A session without a
  /// live composer socket keeps the older blind typing behavior (there is nothing to observe).
  private async composerBusy(session: string): Promise<boolean> {
    if (!this.composerSocket(session)) return false
    const state = await this.composerState(session)
    if (!state) return false // launcher gone or predates the composer protocol
    return state.state !== 'empty'
  }

  /// Replaces a prompt that Esc returned to the composer. The launcher clears only an exact match
  /// of the text this session's last phone prompt typed, so an edited or foreign draft is safe.
  /// `exclude` holds text this flush typed itself: its Enter may not have been processed yet.
  private async clearEcho(session: string, exclude?: Set<string>): Promise<boolean> {
    const last = this.lastPrompt.get(session)
    if (!last) return false
    if (exclude?.has(last.text)) return false
    if (Date.now() - last.at > this.echoTtlMs) {
      this.lastPrompt.delete(session)
      return false
    }
    const sock = this.composerSocket(session)
    if (!sock) return false
    const out = await this.composerPost(sock, '/composer/clear', { expect: last.text })
    if (out?.ok === true && out?.cleared === true) {
      this.lastPrompt.delete(session)
      return true
    }
    return false
  }

  /// Looks again soon; the queued rows stay queued until the composer is proven empty.
  private scheduleFlush(session: string) {
    if (this.flushTimers.has(session)) return
    const timer = setTimeout(() => {
      this.flushTimers.delete(session)
      void this.flush(session)
    }, this.flushRetryMs)
    timer.unref?.()
    this.flushTimers.set(session, timer)
  }

  /// Commits an inbox transition and its outbox acknowledgments in one SQLite transaction, so a
  /// crash cannot leave a message marked delivered without telling the phone (or the reverse).
  /// `relay_acked` stays 0: these are ordinary up messages every relay version forwards.
  private commitDelivery(
    session: string,
    ids: string[],
    state: string,
    acks: { type: string; body: any; to?: string[]; notify?: boolean }[],
  ) {
    if (!ids.length) return
    const messages = (this.hasRelayConfig || this.localPhones().length > 0)
      ? acks.map((a) => this.message(a.type, session, a.body, a.notify === true, a.to))
      : []
    this.db.transaction(() => {
      this.db.run(
        `update inbox set state = ? where id in (${ids.map(() => '?').join()})`,
        [state, ...ids],
      )
      for (const m of messages) {
        this.db.run('insert into outbox (id, json, relay_acked, created) values (?, ?, 0, ?)',
          [m.id, JSON.stringify(m), Date.now()])
      }
    })()
    if (messages.length) {
      this.onOutbox()
      for (const wake of [...this.directWaiters]) wake()
    }
  }

  /// Fails every still-queued message for a session. Used for terminal conditions (the session
  /// ended or the app cannot accept prompts at all), never for a temporary Home/approval gate.
  private failQueuedDesktop(session: string, error: string) {
    const rows = this.db.query(
      `select id from inbox where session_id = ? and state = 'queued' order by rowid`,
    ).all(session) as { id: string }[]
    const ids = rows.map((r) => r.id)
    if (!ids.length) return
    this.commitDelivery(session, ids, 'failed', [
      { type: 'delivery_failed', body: { ids, error }, notify: this.away },
    ])
  }

  /// Starts (or joins) the single delivery worker for a desktop session. The promise resolves
  /// after the worker has drained every message it can currently deliver; a second `flush` joins
  /// the running worker instead of racing it.
  private flushDesktop(session: string, _agent: string | null, _ended: boolean): Promise<void> {
    const running = this.desktopWorkers.get(session)
    if (running) return running
    let startHead = 0
    try {
      startHead = (this.db.query(
        `select coalesce(max(rowid), 0) h from inbox where session_id = ?`,
      ).get(session) as { h: number }).h
    } catch {}
    const tracked = this.runDesktopWorker(session)
      .catch((e) => {
        // A closed database is a simulated/real shutdown: the claimed row stays durable and the
        // next watcher reports it as uncertain.
        if (!/closed|not open/i.test(String(e))) {
          console.error(new Date().toISOString(), `desktop delivery worker ${session} stopped:`, e)
        }
      })
      .finally(() => {
        this.desktopWorkers.delete(session)
        this.kickQueuedDesktop(session, startHead)
      })
    this.desktopWorkers.set(session, tracked)
    return tracked
  }

  /// A message can arrive between the worker's last empty query and its map entry being removed.
  /// Re-check only for rows that arrived during this worker and only when the gate is open: a
  /// Home/approval/health gate must not spin a fresh worker every microtask. Other triggers
  /// (presence, approvals, capability recovery) restart delivery when the gate opens.
  private kickQueuedDesktop(session: string, sinceRowid: number) {
    try {
      const row = this.db.query(
        `select 1 from inbox where session_id = ? and state = 'queued' and rowid > ? limit 1`,
      ).get(session, sinceRowid)
      if (row && this.canDrive(session)) void this.flushDesktop(session, null, false)
    } catch { /* database closed */ }
  }

  private async runDesktopWorker(session: string): Promise<void> {
    for (;;) {
      const row = this.db.query(
        `select id, body from inbox where session_id = ? and state = 'queued' order by rowid limit 1`,
      ).get(session) as { id: string; body: string } | null
      if (!row) return
      const info = this.db.query(
        'select agent, agent_desktop, ended, cwd from sessions where id = ?',
      ).get(session) as { agent: string | null; agent_desktop: number; ended: number; cwd: string | null } | null
      if (!info || info.agent_desktop !== 1) {
        this.failQueuedDesktop(session, 'session ended')
        return
      }
      if (info.ended === 1) {
        this.failQueuedDesktop(session, 'session ended')
        return
      }
      // Re-checked before every single submission: Home, an approval, a dialog or a terminal sheet
      // must stop the queue between messages, not after a whole batch.
      if (!this.canDrive(session)) return
      const adapter = getAdapter(info.agent)
      const send = adapter?.sendDesktopPrompt
      const opts = { homeDir: this.home, perchHome: this.perchHome }
      if (!adapter || !send) {
        this.failQueuedDesktop(session, 'this desktop app does not accept prompts from Perch')
        return
      }
      // Explicit disablement (or a missing sidecar/CLI) is terminal; a sidecar that is merely not
      // running is temporary and keeps the message queued until it starts.
      if (adapter.desktopPromptAvailable?.(opts) === false) {
        this.failQueuedDesktop(session,
          adapter.desktopPromptUnavailableReason?.(opts) ?? 'this desktop app does not accept prompts from Perch')
        return
      }
      if (adapter.desktopPromptHealth && !(await this.desktopHealthNow(info.agent))) return

      let text = ''
      try { text = String(JSON.parse(row.body).text ?? '') } catch {}
      if (!text) {
        this.commitDelivery(session, [row.id], 'failed', [
          { type: 'delivery_failed', body: { ids: [row.id], error: 'The message is empty.' }, notify: this.away },
        ])
        continue
      }
      // Exactly one row is claimed, and its echo correlation is written in the same transaction.
      // A crash after this point leaves one ambiguous row (never a whole batch) whose late hook
      // can still be suppressed; the rows behind it stay queued and survive the restart.
      const now = Date.now()
      const claimed = this.db.transaction(() => {
        const changes = this.db.run(
          `update inbox set state = 'submitting' where id = ? and state = 'queued'`,
          [row.id],
        ).changes
        if (changes) {
          this.pruneDesktopEchoes(now)
          this.db.run(
            'insert into desktop_echoes (session_id, text, phone_msg_id, created, consumed) values (?, ?, ?, ?, 0)',
            [session, text, row.id, now],
          )
        }
        return changes
      })()
      if (!claimed) continue
      let res: { ok: boolean; error?: string }
      try {
        res = await send({
          sessionId: session, text, ...(info.cwd ? { cwd: info.cwd } : {}),
          homeDir: this.home, perchHome: this.perchHome,
        })
      } catch (e) {
        res = { ok: false, error: e instanceof Error ? e.message : String(e) }
      }
      if (!res.ok) {
        this.forgetDesktopEcho(row.id) // no hook will arrive for this one
        this.commitDelivery(session, [row.id], 'failed', [
          { type: 'delivery_failed', body: { ids: [row.id], error: res.error || 'the desktop app did not accept the message' }, notify: this.away },
        ])
        continue
      }
      // Accepted by the app is not consumed by the agent. The first acknowledgment says the
      // prompt is safe on the computer; the prompt hook later moves it to `submitted`.
      const capable = (this.phones() ?? []).filter((p) => p.phone_echo === 1 || p.phone_echo === true)
      const acks: { type: string; body: any; to?: string[]; notify?: boolean }[] = [
        { type: 'delivered', body: { ids: [row.id], stage: 'queued' } },
      ]
      // Same echo suppression as typed prompts: phones that dedupe their own bubble still get the
      // canonical laptop-side prompt, and other phones see who sent it.
      if (capable.length) {
        acks.push({
          type: 'user_prompt', to: capable.map((p) => p.pubkey),
          body: { cwd: info.cwd, text, phone_msg_id: row.id },
        })
      }
      this.commitDelivery(session, [row.id], 'delivered', acks)
    }
  }

  /// A cached health result, or a fresh probe with a short timeout. Used immediately before a
  /// submission so a sidecar disabled after the capability was advertised cannot receive a prompt.
  private async desktopHealthNow(agent: string | null): Promise<boolean> {
    const adapter = getAdapter(agent)
    const health = adapter?.desktopPromptHealth
    if (!adapter || !health) return true
    const cached = this.desktopHealth.get(adapter.id)
    if (cached && !cached.checking && Date.now() - cached.at < this.desktopHealthTtlMs) return cached.ok
    const opts = { homeDir: this.home, perchHome: this.perchHome }
    let ok = false
    try { ok = await health(opts) } catch { ok = false }
    const changed = (cached?.ok ?? false) !== ok
    this.desktopHealth.set(adapter.id, { ok, at: Date.now(), checking: false })
    if (changed) this.refreshCapabilities()
    return ok
  }

  /// A watcher restart during a desktop send leaves one row `submitting`. The app may or may not
  /// have received it, so it is reported as uncertain and never resent automatically. Rows still
  /// `queued` were never attempted and are safe to deliver; `typing` is the old batch claim.
  recoverDesktopDeliveries() {
    this.pruneDesktopEchoes()
    const rows = this.db.query(
      `select i.id, i.session_id from inbox i join sessions s on s.id = i.session_id
        where i.state in ('typing', 'submitting') and s.agent_desktop = 1`,
    ).all() as { id: string; session_id: string }[]
    const bySession = new Map<string, string[]>()
    for (const r of rows) {
      const list = bySession.get(r.session_id) ?? []
      list.push(r.id)
      bySession.set(r.session_id, list)
    }
    for (const [session, ids] of bySession) {
      this.commitDelivery(session, ids, 'uncertain', [{
        type: 'delivery_failed',
        body: { ids, error: 'The laptop restarted while sending; this message may not have been delivered.', uncertain: true },
        notify: this.away,
      }])
    }
    // Messages still queued from before the restart have no ambiguity: deliver them, unless the
    // session is at Home with no other trigger coming.
    const queued = this.db.query(
      `select distinct i.session_id session_id from inbox i join sessions s on s.id = i.session_id
        where i.state = 'queued' and s.agent_desktop = 1 and s.ended = 0`,
    ).all() as { session_id: string }[]
    for (const r of queued) void this.flush(r.session_id)
  }

  acceptWait = 3000 // ms to wait for Claude Code to record a typed message

  /// Whether the agent took [text]: its prompt hook confirmed it, or the transcript past [from]
  /// records it as a prompt (idle) or a queue entry (mid-turn, sent at the next step).
  async accepted(path: string | null, from: number, text: string, shellPrefixes: readonly string[] = ['!'], hookSession?: string) {
    if (!path && !hookSession) return true
    const needle = oneLine(text).slice(0, 80)
    const end = Date.now() + this.acceptWait
    for (;;) {
      if (hookSession && this.hookTook(hookSession, needle)) return true
      if (path && transcriptTook(path, from, needle, shellPrefixes)) return true
      if (Date.now() >= end) return false
      await Bun.sleep(150)
    }
  }

  private hookTook(session: string, needle: string): boolean {
    const now = Date.now()
    const clean = (s: string) => oneLine(s.replace(/<\/?USER_REQUEST>/gi, ''))
    return this.confirmed.some((c) => c.session === session && now - c.at < 60_000 &&
      (clean(c.text).startsWith(needle) || needle.startsWith(clean(c.text))))
  }

  status({ tmux = false }: { tmux?: boolean } = {}) {
    // The tmux targets are opt-in: listing panes is a synchronous tmux spawn, and the hook
    // liveness path calls /status far too often to pay for it.
    const panes = tmux ? (this.tmux?.listPanes() ?? []) : []
    const sessions = (this.db.query(`
        select s.id, s.cwd, s.agent, s.updated, s.keys,
          (select count(*) from inbox i where i.session_id = s.id and i.state = 'queued') queued
        from sessions s order by s.updated desc`).all() as {
      id: string; cwd: string | null; agent: string | null; updated: string
      keys: string | null; queued: number
    }[]).map(({ keys, ...row }) => {
      const target = matchTmuxTarget(keys, panes)
      return target ? { ...row, tmux: target } : row
    })
    return {
      version: VERSION,
      protocol: PROTOCOL,
      ...(this.machine ? { machine: this.machine } : {}),
      ...(this.machineId ? { machine_id: this.machineId } : {}),
      // From the resolved binary alone: the hook liveness path calls /status far too often to
      // spawn tmux just to answer this.
      tmux_available: this.tmux !== null,
      away: this.away,
      outbox: (this.db.query('select count(*) n from outbox').get() as { n: number }).n,
      sessions,
      blocked: [...this.blocked],
      pending_approvals: this.perms.size + (this.db.query(
        'select count(*) n from pending_perms where decision is null and expired = 0',
      ).get() as { n: number }).n,
      ...(this.key ? { key: fingerprint(this.key) } : {}),
      direct: this.directService?.status() ?? { enabled: false, port: null, addrs: [] },
      phones: (this.phones() ?? []).map((p) => ({ name: p.name, key: fingerprint(p.pubkey) })),
    }
  }

  // Server contract (one endpoint, long-poll):
  //   POST {server}/v1/sync  Authorization: Bearer <token>
  //   body: { machine, after: <inbox cursor>, outbox: Msg[], wait: <seconds to hold if nothing new> }
  //   resp: { acked: string[] (outbox ids stored), inbox: Msg[] (phone→laptop, after cursor), cursor: number }
  // Every call doubles as the heartbeat. Server dedupes outbox by id; we dedupe inbox by id.
  // Bodies are end-to-end encrypted (see e2e.ts): sealed for every paired phone on the way out, and
  // only bodies sealed by a paired phone are accepted on the way in. The relay lists the phones'
  // public keys; until the first answer arrives nothing is sent (there'd be no one to seal for).
  /// What a phone's notification may show for [m], if the relay will push it: the session folder and
  /// one line of text. Sealed for the phones like the body; the relay forwards it unread.
  /// Approvals also carry the request id and kind, so the phone can offer Approve / Deny buttons on
  /// the notification itself.
  pushPreview(m: Msg): { cwd: string | null; text: string; request_id?: string; kind?: 'permission' | 'question' | 'plan' } | null {
    if (m.snapshot || (m.type !== 'needs_attention' && !m.notify)) return null
    const b = m.body ?? {}
    let text = ''
    let approval: { request_id: string; kind: 'permission' | 'question' | 'plan' } | null = null
    if (m.type === 'agent_reply') text = String(b.text ?? '')
    else if (m.type === 'task_note') text = String(b.summary ?? '')
    else if (m.type === 'needs_attention') {
      const questions = Array.isArray(b.tool_input?.questions) ? b.tool_input.questions : []
      const plan = typeof b.tool_input?.plan === 'string' ? b.tool_input.plan : ''
      const kind = questions[0]?.question ? 'question' : plan ? 'plan' : 'permission'
      if (kind === 'question') text = String(questions[0].question)
      else if (kind === 'plan') text = `Plan: ${plan.split('\n').map((l: string) => l.replace(/^#+\s*/, '').trim()).find(Boolean) ?? ''}`
      else {
        const t = toolSummary(String(b.tool_name ?? ''), b.tool_input)
        text = t.summary ? `${t.tool}: ${t.summary}` : t.tool
      }
      if (typeof b.request_id === 'string') approval = { request_id: b.request_id, kind }
    } // Other kinds carry no text, only the session (inside the seal) for grouping and tapping.
    const row = this.db.query('select cwd from sessions where id = ?').get(m.session_id ?? '') as { cwd: string | null } | null
    return { cwd: typeof b.cwd === 'string' ? b.cwd : (row?.cwd ?? null), text: clip(oneLine(text), 200), ...approval }
  }

  /** The format every one of [recipients] reads: 2 only if all of them report it. */
  formatFor(recipients: string[]): Version {
    const phones = this.phones() ?? []
    return recipients.length && recipients.every((k) => phones.find((p) => p.pubkey === k)?.e2e === 2) ? 2 : 1
  }

  relayPhones(): { name: string; pubkey: string; e2e?: number; phone_echo?: number | boolean }[] | null {
    const v = this.get('phones')
    return v ? JSON.parse(v) : null
  }

  localPhones(): { pubkey: string; name: string; e2e: number; phone_echo: number; created: number; last_seen: number | null; baseline: number }[] {
    return this.db.query(
      'select pubkey, name, e2e, phone_echo, created, last_seen, baseline from paired_phones where revoked = 0 order by created asc',
    ).all() as { pubkey: string; name: string; e2e: number; phone_echo: number; created: number; last_seen: number | null; baseline: number }[]
  }

  phones(): { name: string; pubkey: string; e2e?: number; phone_echo?: number | boolean }[] | null {
    const relay = this.relayPhones()
    const local = this.localPhones()
    if (relay === null && local.length === 0) return null
    const merged = new Map<string, { name: string; pubkey: string; e2e?: number; phone_echo?: number | boolean }>()
    for (const p of relay ?? []) merged.set(p.pubkey, p)
    for (const p of local) merged.set(p.pubkey, { name: p.name, pubkey: p.pubkey, e2e: p.e2e, phone_echo: p.phone_echo })
    return [...merged.values()]
  }

  isLocalOnlyPhone(pubkey: string): boolean {
    const local = this.localPhones()
    if (!local.some((p) => p.pubkey === pubkey)) return false
    const relay = this.relayPhones() ?? []
    return !relay.some((p) => p.pubkey === pubkey)
  }

  hasActivePairCode(nowMs = Date.now()): boolean {
    return !!this.db.query(
      'select 1 from pair_codes where used = 0 and expires > ? and attempts < 5 limit 1',
    ).get(nowMs)
  }

  createPairCode(pubkey: string, ttlMs = 10 * 60_000, nowMs = Date.now()): { code: string; expires: number } {
    const code = generatePairCode(pubkey)
    const hash = sha256Hex(code)
    const expires = nowMs + ttlMs
    this.db.run(
      'insert into pair_codes (code_hash, expires, created, used, attempts) values (?, ?, ?, 0, 0)',
      [hash, expires, nowMs],
    )
    return { code, expires }
  }

  /// A phone may still be paired over the other transport. Only release its approvals
  /// when it has actually left the paired set.
  private releaseUnpairedOwner(pubkey: string) {
    if (this.pairedPhone(pubkey)) return
    this.releasePermissions(pubkey)
    const owned = this.db.query('select id from sessions where manual_owner = ? and ended = 0').all(pubkey) as { id: string }[]
    this.db.run('update sessions set manual_owner = null where manual_owner = ?', [pubkey])
    for (const { id } of owned) this.reannounce(id)
  }

  revokeLocalPhone(target: string): { pubkey: string; name: string; fingerprint: string }[] {
    const normFp = target.replace(/\s+/g, '').toLowerCase()
    const matches = this.localPhones().filter((p) => {
      const fp = fingerprint(p.pubkey)
      return p.name === target ||
        fp === target ||
        fp.replace(/\s+/g, '') === normFp ||
        p.pubkey === target ||
        (target.length >= 6 && p.pubkey.startsWith(target))
    })
    for (const p of matches) {
      this.db.run('update paired_phones set revoked = 1 where pubkey = ?', [p.pubkey])
      this.db.run('delete from phone_cursors where pubkey = ?', [p.pubkey])
      this.releaseUnpairedOwner(p.pubkey)
    }
    if (matches.length) {
      for (const wake of [...this.directWaiters]) wake()
      this.pruneOutbox()
    }
    return matches.map((p) => ({ pubkey: p.pubkey, name: p.name, fingerprint: fingerprint(p.pubkey) }))
  }

  revokeByToken(token: string): boolean {
    const hash = sha256Hex(token)
    const row = this.db.query('select pubkey from paired_phones where token_hash = ? and revoked = 0').get(hash) as { pubkey: string } | null
    if (!row) return false
    this.revoke(row.pubkey)
    return true
  }

  /// Revokes a locally paired phone by its identity. The HMAC-authenticated direct unpair route
  /// uses this so no bearer token ever travels over the plain-HTTP LAN link.
  revokeByPubkey(pubkey: string): boolean {
    const row = this.db.query('select pubkey from paired_phones where pubkey = ? and revoked = 0').get(pubkey) as { pubkey: string } | null
    if (!row) return false
    this.revoke(row.pubkey)
    return true
  }

  private revoke(pubkey: string) {
    this.db.run('update paired_phones set revoked = 1 where pubkey = ?', [pubkey])
    this.db.run('delete from phone_cursors where pubkey = ?', [pubkey])
    this.releaseUnpairedOwner(pubkey)
    for (const wake of [...this.directWaiters]) wake()
    this.pruneOutbox()
  }

  pruneOutbox(nowMs = Date.now()) {
    const local = this.localPhones()
    const localSet = new Set(local.map((p) => p.pubkey))
    const relaySet = new Set((this.relayPhones() ?? []).map((p) => p.pubkey))
    const cursors = new Map<string, number>()
    for (const r of this.db.query('select pubkey, cursor from phone_cursors').all() as { pubkey: string; cursor: number }[]) {
      cursors.set(r.pubkey, r.cursor)
    }
    const rows = this.db.query('select seq, json, relay_acked, created from outbox').all() as {
      seq: number; json: string; relay_acked: number; created: number
    }[]
    const ttlMs = 7 * 86_400_000
    for (const row of rows) {
      let seqId = ''
      try { seqId = String(JSON.parse(row.json)?.id ?? '') } catch {}
      if (row.created > 0 && nowMs - row.created >= ttlMs) {
        this.db.run('delete from outbox where seq = ?', [row.seq])
        if (seqId) this.transientBodies.delete(seqId)
        continue
      }
      let to: string[] = []
      try {
        const m = JSON.parse(row.json)
        if (Array.isArray(m.to)) to = m.to
      } catch {}
      const localOnlyTo = to.length > 0 && to.every((pk) => localSet.has(pk) && !relaySet.has(pk))
      const relaySatisfied = !this.hasRelayConfig || row.relay_acked === 1 || localOnlyTo
      const relevantLocal = to.length > 0 ? local.filter((p) => to.includes(p.pubkey)) : local
      const localSatisfied = relevantLocal.every((p) => (cursors.get(p.pubkey) ?? p.baseline) >= row.seq)
      if (relaySatisfied && localSatisfied) {
        this.db.run('delete from outbox where seq = ?', [row.seq])
        if (seqId) this.transientBodies.delete(seqId)
      }
    }
  }

  async sync(cfg: { server: string; token: string; machine?: string; device_id?: string }, keys: Keys) {
    this.hasRelayConfig = true
    // A new sync target starts without a handshake; progress queued for a possible protocol-6
    // relay must not be judged by the previous relay's protocol.
    this.relayHandshake = false
    this.relayProtocol = 0
    // The id can come from the pair response, the sync response, or (after an upgrade) the kv
    // store. It is only used for the new protocol fields; old relays never send it.
    this.machineId = cfg.device_id ?? this.machineId ?? this.get('device_id') ?? undefined
    let ctrl = new AbortController()
    let polling = false
    let failures = 0
    this.onOutbox = () => polling && ctrl.abort() // new outbound message: cut the long-poll short
    for (;;) {
      ctrl = new AbortController()
      const phones = this.phones()
      const relayPhones = this.relayPhones()
      const rawRows = phones === null
        ? []
        : (this.db.query('select seq, id, json from outbox where relay_acked = 0 order by seq limit 100').all() as { seq: number; id: string; json: string }[])
      const outbox: any[] = []
      for (const r of rawRows) {
        const m: Msg = this.outboxMessage(r.json)
        // An old relay drops this type without acknowledging it; retrying would spin the sync
        // loop forever. Direct phones still read the row from the outbox.
        if (m.type === 'update_progress' && !this.relayTakesProgress()) {
          this.db.run('update outbox set relay_acked = 1 where seq = ?', [r.seq])
          continue
        }
        // Older relays never acknowledge this type. Retire it here as well as at insert time, or
        // rows queued before the handshake keep occupying the upload window and block replies.
        if (m.type === 'session_context' && !this.relayTakesContext()) {
          this.db.run('update outbox set relay_acked = 1 where seq = ?', [r.seq])
          continue
        }
        if (m.to?.length && m.to.every((pk) => this.isLocalOnlyPhone(pk))) {
          this.db.run('update outbox set relay_acked = 1 where seq = ?', [r.seq])
          continue
        }
        const to = m.to?.length ? m.to : phones!.map((p) => p.pubkey)
        const preview = this.pushPreview(m)
        const v = this.formatFor(to)
        const tags = m.session_id && PUSH_TAG_TYPES.has(m.type)
          ? Object.fromEntries(to.filter(isPub).map((pub) => [pub, keys.pushTag(pub, m.session_id!)]))
          : null
        outbox.push({
          ...keys.sealMessage('up', m, to, v),
          ...(tags ? { push_tags: tags } : {}),
          ...(preview ? { preview: keys.seal('push', { ...m, body: preview }, to, v) } : {}),
        })
      }
      // A full window of retired rows says nothing about the next row. Refill before
      // entering a 25-second long poll, including after a protocol downgrade.
      if (outbox.length === 0 && rawRows.length === 100) continue
      polling = outbox.length === 0 && phones !== null
      const addrs = this.directPort && phones?.length ? this.addresses() : []
      const direct = this.directPort && addrs.length ? { port: this.directPort, addrs } : null
      try {
        const cursorToken = this.get('cursor_token')
        // Upload gzip is scoped to the exact endpoint and credentials in memory; a new relay or
        // pairing starts with identity until its first successful response proves support.
        const uploadScope = `${cfg.server}\n${cfg.token}`
        if (this.relayUploadScope !== uploadScope) {
          this.relayUploadScope = uploadScope
          this.relayUploadUntil = 0
        }
        const baseBody = {
          machine: cfg.machine ?? hostname(), pubkey: keys.pub, e2e: E2E_VERSION, version: VERSION, protocol: PROTOCOL,
          ...(this.clientUpdate ? { update: this.clientUpdate } : {}),
          ...(this.startCapability() ? { session_start: this.startCapability() } : {}),
          after: Number(this.get('cursor') ?? 0),
          ...(cursorToken ? { cursor_token: cursorToken } : {}),
          wait: polling ? 25 : 0, direct,
        }
        const attempt = async (rows: any[], gzip: boolean) => {
          const text = JSON.stringify({ ...baseBody, outbox: rows })
          const headers: Record<string, string> = {
            authorization: `Bearer ${cfg.token}`,
            'content-type': 'application/json',
            // Response compression is independent of upload support.
            'accept-encoding': 'gzip, identity',
          }
          let body: any = text
          let usedGzip = false
          const identityBytes = Buffer.byteLength(text)
          if (gzip && this.relayUploadUntil > Date.now() && identityBytes >= GZIP_THRESHOLD && identityBytes <= 5 * 1024 * 1024) {
            const compressed = await gzipBytes(Buffer.from(text))
            if (compressed.length <= 5 * 1024 * 1024 && gzipSavesEnough(identityBytes, compressed.length)) {
              body = compressed
              usedGzip = true
              headers['content-encoding'] = 'gzip'
            }
          }
          const res = await relayFetch(`${cfg.server}/v1/sync`, {
            method: 'POST',
            headers,
            body,
            signal: AbortSignal.any([ctrl.signal, AbortSignal.timeout(40_000)]),
          })
          return { res, gzipped: usedGzip }
        }
        let rows = outbox
        let allowGzip = true
        let res: Response
        for (;;) {
          let sent = await attempt(rows, allowGzip)
          // An old relay's generic JSON parser sees gzip as invalid JSON and answers 400. The
          // request was not processed, so retry the same logical rows once with identity.
          if (sent.gzipped && !sent.res.ok && [400, 404, 415].includes(sent.res.status)) {
            this.relayUploadUntil = 0
            sent = await attempt(rows, false)
          }
          // Too large: send a smaller ordered prefix now; the remaining rows stay queued.
          if (sent.res.status === 413 && rows.length > 1) {
            rows = rows.slice(0, Math.ceil(rows.length / 2))
            allowGzip = this.relayUploadUntil > Date.now()
            continue
          }
          // One row still too large is permanently unshippable. Retire it so it cannot block
          // every later message, then sync the rest (and the inbox) on this pass.
          if (sent.res.status === 413 && rows.length === 1) {
            const row = rows[0] as { seq?: number }
            if (typeof row.seq === 'number') this.db.run('update outbox set relay_acked = -1 where seq = ?', [row.seq])
            rows = []
            allowGzip = this.relayUploadUntil > Date.now()
            continue
          }
          if (sent.res.status === 413 && rows.length === 0) {
            throw new Error('sync HTTP 413')
          }
          res = sent.res
          break
        }
        const upload = res.headers.get('x-perch-sync-upload')
        const supportsUpload = upload?.split(',').some((t) => t.trim().toLowerCase() === 'gzip-v1') ?? false
        this.relayUploadUntil = supportsUpload ? Date.now() + 5 * 60_000 : 0
        if (!res.ok) throw new Error(`sync HTTP ${res.status}`)
        const {
          acked, inbox, cursor, phones: listed, cursor_token: nextToken,
          device_id: nextDeviceId, relay_protocol: nextRelayProtocol,
        } = (await res.json()) as {
          acked: string[]; inbox: Msg[]; cursor: number
          phones?: { name: string; pubkey: string | null; e2e?: number; phone_echo?: number | boolean }[]
          cursor_token?: string; device_id?: string; relay_protocol?: number
        }
        for (const id of acked) this.db.run('update outbox set relay_acked = 1 where id = ?', [id])
        if (acked.length) this.pruneOutbox()
        const now = (listed ?? []).filter((p): p is { name: string; pubkey: string; e2e?: number; phone_echo?: number | boolean } => !!p.pubkey)
        const added = relayPhones === null ? [] : now.filter((p) => !relayPhones.some((q) => q.pubkey === p.pubkey))
        for (const p of added) {
          console.error(new Date().toISOString(), `phone "${p.name}" key ${fingerprint(p.pubkey)}; sending live snapshot`)
        }
        this.set('phones', JSON.stringify(now))
        for (const previous of relayPhones ?? []) {
          if (!now.some(p => p.pubkey === previous.pubkey)) this.releaseUnpairedOwner(previous.pubkey)
        }
        for (const p of added) this.snapshotTo(p.pubkey)
        for (const m of inbox) {
          const opened = keys.openMessageFrom('down', m, now.map((p) => p.pubkey))
          if (opened) this.receive(opened, opened.from)
          else console.error(new Date().toISOString(), `dropped ${m.type} ${m.id}: not encrypted by a paired phone (update the app?)`)
        }
        this.set('cursor', String(cursor))
        // The relay brands the cursor with its own id and this device row; a new relay or a
        // re-pair changes the token, and a stale one is rebased server-side. Keep the numeric
        // cursor too so an old relay (no token field) still works.
        if (typeof nextToken === 'string' && nextToken) this.set('cursor_token', nextToken)
        if (typeof nextDeviceId === 'string' && nextDeviceId) {
          this.machineId = nextDeviceId
          this.set('device_id', nextDeviceId)
        }
        const advertised = Number.isInteger(nextRelayProtocol) ? Number(nextRelayProtocol) : 0
        this.relayHandshake = true
        // A relay that answers without `relay_protocol` is older than the field itself. Stop
        // retrying any progress checkpoints already in the outbox; they were transient.
        if (advertised < 6) {
          const swept = this.db.run(
            `update outbox set relay_acked = 1
              where relay_acked = 0 and json_extract(json, '$.type') = 'update_progress'`,
          ).changes
          if (swept) this.pruneOutbox()
        }
        if (advertised !== this.relayProtocol) {
          const was = this.relayProtocol
          this.relayProtocol = advertised
          // The handshake arrived after a turn began: report every live session's current state.
          // Idle sessions also clear a stale "working" left by a previous watcher process.
          if (was < 4 && advertised >= 4) {
            const live = this.db.query(`select id from sessions where ended = 0`).all() as { id: string }[]
            for (const session of live) {
              this.emit('turn', session.id, { working: this.active.has(session.id) })
            }
          }
        }
        failures = 0
      } catch (e) {
        if (ctrl.signal.aborted) continue
        failures++
        console.error(new Date().toISOString(), 'sync failed:', (e as Error).message)
        await Bun.sleep(retryDelay(failures))
      }
    }
  }
}

export type DirectAddr = { host: string; network: 'lan' | 'tailscale' }
export type DirectInfo = { port: number; addrs: DirectAddr[] }

const DIRECT_TYPES = new Set([
  'prompt', 'command', 'decision', 'interrupt', 'presence', 'update', 'terminal', 'keys',
  'start_session', 'end_session', 'get_start_config', 'set_start_config',
  'prediction_request', 'prediction_cancel', 'draft_write', 'set_auto_approve',
])

/// Private IPv4 addresses a phone can reach directly. Loopback, link-local and public addresses
/// are never advertised.
export function directAddrs(interfaces = networkInterfaces()): DirectAddr[] {
  const found = new Map<string, DirectAddr>()
  for (const list of Object.values(interfaces)) {
    for (const i of list ?? []) {
      if (i.internal || i.family !== 'IPv4') continue
      const host = i.address
      if (host.startsWith('10.') || host.startsWith('192.168.') ||
          /^172\.(1[6-9]|2\d|3[01])\./.test(host)) found.set(host, { host, network: 'lan' })
      else if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host)) found.set(host, { host, network: 'tailscale' })
    }
  }
  return [...found.values()]
    .sort((a, b) => (a.network === b.network ? a.host.localeCompare(b.host) : a.network === 'lan' ? -1 : 1))
    .slice(0, 8)
}

export function isPrivatePeer(peer: string): boolean {
  let p = peer.trim()
  if (p.toLowerCase().startsWith('::ffff:')) p = p.slice(7)
  const zoneIdx = p.indexOf('%')
  if (zoneIdx >= 0) p = p.slice(0, zoneIdx)
  return p.startsWith('127.') || p === '::1' || p.startsWith('10.') || p.startsWith('192.168.') ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(p) ||
    /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(p) ||
    /^f[cd][0-9a-f]{2}:/i.test(p) ||
    /^fe[89ab][0-9a-f]:/i.test(p)
}

let tailscaleCache: { value: string | null; at: number } | null = null

function cachedTailscaleDNS(): string | null {
  const now = Date.now()
  if (tailscaleCache && now - tailscaleCache.at < 60_000) return tailscaleCache.value
  let dns: string | null = null
  try {
    const res = Bun.spawnSync(['tailscale', 'status', '--json'], { stdout: 'pipe', stderr: 'pipe' })
    if (res.exitCode === 0) {
      const data = JSON.parse(res.stdout.toString('utf8'))
      const raw = data?.Self?.DNSName
      if (typeof raw === 'string' && raw.trim()) {
        dns = raw.trim().replace(/\.$/, '')
      }
    }
  } catch {}
  tailscaleCache = { value: dns, at: now }
  return dns
}

function localMdnsHost(): string | null {
  let name = ''
  if (process.platform === 'darwin') {
    try {
      const res = Bun.spawnSync(['scutil', '--get', 'LocalHostName'], { stdout: 'pipe', stderr: 'pipe' })
      if (res.exitCode === 0) name = res.stdout.toString('utf8').trim()
    } catch {}
  }
  if (!name) name = hostname().replace(/\.local$/i, '').trim()
  return name ? `${name}.local` : null
}

/** Host hints for QR codes and direct endpoint descriptors: .local, LAN IPv4s, Tailscale MagicDNS, Tailscale IPv4s. */
export function directHints(addrs = directAddrs()): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  const add = (h: string | null | undefined) => {
    if (!h) return
    const clean = h.trim()
    if (!clean || seen.has(clean)) return
    seen.add(clean)
    out.push(clean)
  }
  add(localMdnsHost())
  for (const a of addrs) if (a.network === 'lan') add(a.host)
  add(cachedTailscaleDNS())
  for (const a of addrs) if (a.network === 'tailscale') add(a.host)
  return out
}

export function readLocalConfig(home = HOME): { enabled?: boolean } | null {
  try { return JSON.parse(readFileSync(`${home}/local.json`, 'utf8')) } catch { return null }
}

export function directHandler(
  w: Watcher,
  opts: { machine: string; keys: Keys; now?: () => number },
) {
  const seen = new Map<string, number>() // "phone\nnonce" → expiry (seconds), shared by pair + sync
  const active = new Map<string, number>() // concurrent waiters per phone
  const pairRates = new Map<string, number[]>() // per-peer pairing attempt timestamps (ms)

  const recordNonce = (id: string, nowSec: number) => {
    seen.set(id, nowSec + 120)
    if (seen.size > 4096) {
      for (const [k, exp] of seen) if (exp <= nowSec) seen.delete(k)
      while (seen.size > 4096) {
        const oldest = seen.keys().next().value
        if (oldest === undefined) break
        seen.delete(oldest)
      }
    }
  }

  const machineInfo = () => ({
    name: opts.machine,
    device_id: w.routingId(),
    direct_id: w.directId,
    pubkey: opts.keys.pub,
    protocol: PROTOCOL,
    version: VERSION,
    e2e: E2E_VERSION,
    ...(w.clientUpdate ? { update: w.clientUpdate } : {}),
    ...(w.startCapability() ? { session_start: w.startCapability() } : {}),
  })

  // Direct sync and the newer gzip upload route share authentication and delivery. The old route
  // stays identity-only so a decompressor is never added behind an existing proof format.
  const DIRECT_SYNC_MAX = 1_048_576

  const handleDirectSync = async (req: Request, path: string, nowMs: number, now: number): Promise<Response> => {
    const gzipRoute = path === '/v1/direct/sync/gzip'
    const phone = req.headers.get('x-perch-phone') ?? ''
    const ts = req.headers.get('x-perch-ts') ?? ''
    const nonce = req.headers.get('x-perch-nonce') ?? ''
    const auth = req.headers.get('x-perch-auth') ?? ''
    const stamp = Number(ts)
    if (!isPub(phone) || !/^\d+$/.test(ts) || !nonce || nonce.length > 64 || Math.abs(now - stamp) > 60)
      return Response.json({ error: 'unauthorized' }, { status: 401 })

    const phones = w.phones()
    if (!phones?.some((p) => p.pubkey === phone)) return Response.json({ error: 'unauthorized' }, { status: 401 })

    const key = opts.keys.directKey(phone)
    const nonceId = `${phone}\n${nonce}`
    let body: any

    if (gzipRoute) {
      // Only the new route decodes a compressed body, and only a single gzip member.
      if (parseContentEncoding(req.headers.get('content-encoding')) !== 'gzip')
        return Response.json({ error: 'unsupported content encoding' }, { status: 415 })
      const wire = await readBoundedBody(req, DIRECT_SYNC_MAX)
      if (!wire.ok) return Response.json({ error: wire.status === 413 ? 'too large' : 'bad body' }, { status: wire.status })
      // The proof covers exactly the bytes that were transmitted, before any inflation.
      if (!sameProof(auth, directRequestProof(key, 'POST', path, ts, nonce, wire.bytes)))
        return Response.json({ error: 'unauthorized' }, { status: 401 })
      if ((seen.get(nonceId) ?? 0) > now) return Response.json({ error: 'unauthorized' }, { status: 401 })

      let decoded: Uint8Array
      try {
        decoded = ungzipSingleMember(wire.bytes, DIRECT_SYNC_MAX)
      } catch (e) {
        if (e instanceof GzipDecodeError)
          return Response.json({ error: e.status === 413 ? 'too large' : 'bad gzip' }, { status: e.status })
        return Response.json({ error: 'bad gzip' }, { status: 400 })
      }
      const text = decodeUtf8(decoded)
      if (text === null) return Response.json({ error: 'bad json' }, { status: 400 })
      try { body = JSON.parse(text) } catch { return Response.json({ error: 'bad json' }, { status: 400 }) }
      if (body == null || typeof body !== 'object') return Response.json({ error: 'bad json' }, { status: 400 })
    } else {
      // The existing route accepts ordinary JSON only. Sending gzip here is a client bug (or a
      // downgraded watcher's fallback), never something to guess at.
      if (parseContentEncoding(req.headers.get('content-encoding')) !== 'identity')
        return Response.json({ error: 'unsupported content encoding' }, { status: 415 })
      const raw = await req.text()
      if (raw.length > DIRECT_SYNC_MAX) return Response.json({ error: 'too large' }, { status: 413 })
      if (!sameProof(auth, directRequestProof(key, 'POST', path, ts, nonce, raw)))
        return Response.json({ error: 'unauthorized' }, { status: 401 })
      if ((seen.get(nonceId) ?? 0) > now) return Response.json({ error: 'unauthorized' }, { status: 401 })
      try { body = JSON.parse(raw) } catch { return Response.json({ error: 'bad json' }, { status: 400 }) }
      if (body == null || typeof body !== 'object') return Response.json({ error: 'bad json' }, { status: 400 })
    }

    const accept = parseAcceptEncoding(req.headers.get('accept-encoding'))
    // Nothing acceptable: refuse before any message, cursor or nonce side effect.
    if (!acceptable(accept)) return identityJson({ error: 'not acceptable' }, 406)
    // A decoded, acceptable request consumes its nonce only now, so malformed or refused
    // requests cannot burn a client's nonce before any effect.
    recordNonce(nonceId, now)

    const phoneKeys = phones.map((p) => p.pubkey)
    const acked: string[] = []
    for (const m of Array.isArray(body.outbox) ? body.outbox.slice(0, 100) : []) {
      if (!m || typeof m.id !== 'string' || m.id.length > 64 || !DIRECT_TYPES.has(m.type)) continue
      // One exact pairing: a machine_id, when present, must match this laptop's relay id or local direct id;
      // the name is only the legacy fallback for old phones.
      if (m.machine_id != null) {
        if (m.machine_id !== w.machineId && m.machine_id !== w.directId) continue
      } else if (m.machine !== opts.machine) continue
      if (m.session_id != null && typeof m.session_id !== 'string') continue
      const opened = opts.keys.openMessageFrom('down', m, phoneKeys)
      // The direct HTTP signer must equal the sealed sender. Without this, one paired phone could
      // replay another phone's relay ciphertext through its own authenticated connection.
      if (!opened || opened.from !== phone) continue
      try { w.receive(opened, opened.from) } catch { continue }
      acked.push(m.id)
    }

    const localRow = w.db.query(
      'select baseline from paired_phones where pubkey = ? and revoked = 0',
    ).get(phone) as { baseline: number } | null
    const rawAfter = Number(body.after) || 0
    const after = localRow ? Math.max(rawAfter, localRow.baseline) : rawAfter
    if (localRow) {
      w.db.run(
        `insert into phone_cursors (pubkey, cursor) values (?, ?)
         on conflict(pubkey) do update set cursor = max(cursor, excluded.cursor)`,
        [phone, after],
      )
      w.db.run('update paired_phones set last_seen = ? where pubkey = ?', [nowMs, phone])
      w.pruneOutbox(nowMs)
    }

    const wait = Math.min(Number(body.wait) || 0, 25)
    const routingId = w.routingId()
    // The relay adds `machine` to every up-message it stores; direct rows carry no such field, so
    // add it here too. The phone groups sessions and routes prompts by it.
    const read = (from = after) => {
      let cursor = from
      const inbox: any[] = []
      const rows = w.db.query('select seq, json from outbox where seq > ? order by seq limit 100').all(from) as { seq: number; json: string }[]
      for (const row of rows) {
        cursor = row.seq
        const m = w.outboxMessage(row.json)
        if (Array.isArray(m.to) && m.to.length && !m.to.includes(phone)) continue
        inbox.push({
          ...opts.keys.sealMessage('up', m, [phone], w.formatFor([phone])),
          machine: opts.machine,
          machine_id: routingId,
        })
      }
      return { inbox, cursor }
    }

    let result = read()
    if (!result.inbox.length && wait > 0) {
      if ((active.get(phone) ?? 0) >= 4) return Response.json({ error: 'too many waiters' }, { status: 429 })
      active.set(phone, (active.get(phone) ?? 0) + 1)
      try {
        await new Promise<void>((resolve) => {
          const done = () => { clearTimeout(timer); w.directWaiters.delete(done); resolve() }
          const timer = setTimeout(done, wait * 1000)
          w.directWaiters.add(done)
          req.signal.addEventListener('abort', done)
        })
        // Re-check authorization after wakeup: a revoked phone must get 401 immediately.
        if (!w.phones()?.some((p) => p.pubkey === phone)) {
          return Response.json({ error: 'unauthorized' }, { status: 401 })
        }
        // Rows addressed to another phone were already skipped by the first read; resume after
        // them instead of scanning that range again.
        result = read(result.cursor)
      } finally {
        const left = (active.get(phone) ?? 1) - 1
        if (left > 0) active.set(phone, left)
        else active.delete(phone)
      }
    }

    const responseObj: any = { acked, inbox: result.inbox, cursor: result.cursor, machine: machineInfo() }
    // The capability is authenticated by the signed identity response, not by a header. Only a
    // client that asked on the identity route sees it, and only once the response proof checks.
    if (!gzipRoute && body.want_upload_gzip_v1 === true) responseObj.upload_gzip_v1 = true
    const payload = JSON.stringify(responseObj)
    return syncJsonResponse(payload, accept, { 'x-perch-auth': directResponseProof(key, nonce, payload) })
  }

  return async (req: Request, peer: string | null): Promise<Response> => {
    if (!peer || !isPrivatePeer(peer)) return Response.json({ error: 'forbidden' }, { status: 403 })
    const path = new URL(req.url).pathname
    const nowMs = (opts.now ?? Date.now)()
    const now = Math.floor(nowMs / 1000)

    if (req.method === 'GET' && path === '/v1/version') {
      return Response.json({
        id: w.routingId(),
        version: VERSION,
        protocol: PROTOCOL,
        ...(w.clientUpdate?.latest ? { latest_client_version: w.clientUpdate.latest } : {}),
      })
    }

    if (req.method === 'GET' && path === '/v1/direct/info') {
      return Response.json({
        name: opts.machine,
        device_id: w.routingId(),
        direct_id: w.directId,
        pubkey: opts.keys.pub,
        protocol: PROTOCOL,
        version: VERSION,
        e2e: E2E_VERSION,
        pairing: w.hasActivePairCode(nowMs),
        fingerprint: fingerprint(opts.keys.pub),
        ...(w.startCapability() ? { session_start: w.startCapability() } : {}),
      })
    }

    if (req.method === 'POST' && path === '/v1/unpair') {
      // Revocation is authenticated with the same proof as sync and pairing: the phone proves
      // possession of its key, and only a locally paired phone may unpair itself. No bearer
      // token is sent over the plain-HTTP LAN link.
      const phone = req.headers.get('x-perch-phone') ?? ''
      const ts = req.headers.get('x-perch-ts') ?? ''
      const nonce = req.headers.get('x-perch-nonce') ?? ''
      const auth = req.headers.get('x-perch-auth') ?? ''
      const stamp = Number(ts)
      if (!isPub(phone) || !/^\d+$/.test(ts) || !nonce || nonce.length > 64 || Math.abs(now - stamp) > 60)
        return Response.json({ error: 'unauthorized' }, { status: 401 })
      if (!w.localPhones().some((p) => p.pubkey === phone))
        return Response.json({ error: 'unauthorized' }, { status: 401 })

      const raw = await req.text()
      if (raw.length > 4096) return Response.json({ error: 'too large' }, { status: 413 })
      const key = opts.keys.directKey(phone)
      if (!sameProof(auth, directRequestProof(key, 'POST', path, ts, nonce, raw)))
        return Response.json({ error: 'unauthorized' }, { status: 401 })

      const id = `${phone}\n${nonce}`
      if ((seen.get(id) ?? 0) > now) return Response.json({ error: 'unauthorized' }, { status: 401 })
      recordNonce(id, now)

      if (!w.revokeByPubkey(phone)) return Response.json({ error: 'unauthorized' }, { status: 401 })
      return Response.json({ ok: true })
    }

    if (req.method === 'POST' && path === '/v1/direct/pair') {
      // Per-peer rate limit: max 10 requests per 60s.
      const peerKey = peer.replace(/^::ffff:/i, '').split('%')[0]!
      const recent = (pairRates.get(peerKey) ?? []).filter((t) => nowMs - t < 60_000)
      if (recent.length >= 10) return Response.json({ error: 'rate limited' }, { status: 429 })
      recent.push(nowMs)
      pairRates.set(peerKey, recent)

      const phone = req.headers.get('x-perch-phone') ?? ''
      const ts = req.headers.get('x-perch-ts') ?? ''
      const nonce = req.headers.get('x-perch-nonce') ?? ''
      const auth = req.headers.get('x-perch-auth') ?? ''
      const stamp = Number(ts)
      if (!isPub(phone) || !/^\d+$/.test(ts) || !nonce || nonce.length > 64 || Math.abs(now - stamp) > 60)
        return Response.json({ error: 'unauthorized' }, { status: 401 })

      const raw = await req.text()
      if (raw.length > 65_536) return Response.json({ error: 'too large' }, { status: 413 })
      const key = opts.keys.directKey(phone)
      if (!sameProof(auth, directRequestProof(key, 'POST', path, ts, nonce, raw)))
        return Response.json({ error: 'unauthorized' }, { status: 401 })

      const nonceId = `${phone}\n${nonce}`
      if ((seen.get(nonceId) ?? 0) > now) return Response.json({ error: 'unauthorized' }, { status: 401 })

      let outer: any
      try { outer = JSON.parse(raw) } catch { return Response.json({ error: 'bad json' }, { status: 400 }) }
      if (typeof outer?.sealed !== 'string') return Response.json({ error: 'bad seal' }, { status: 400 })

      const opened = directOpen(key, outer.sealed, `direct-pair-req-v1\n${nonce}`)
      if (opened === null) return Response.json({ error: 'bad seal' }, { status: 401 })

      let inner: any
      try { inner = JSON.parse(opened) } catch { return Response.json({ error: 'bad json' }, { status: 400 }) }

      const name = typeof inner?.name === 'string' ? inner.name.trim() : ''
      if (!name || name.length > 100) return Response.json({ error: 'invalid name' }, { status: 400 })
      if (inner?.pubkey !== undefined && inner.pubkey !== phone) return Response.json({ error: 'pubkey mismatch' }, { status: 400 })

      const canonical = normalizePairCode(inner?.code)
      if (!canonical) {
        w.db.run('update pair_codes set attempts = attempts + 1 where used = 0 and expires > ? and attempts < 5', [nowMs])
        return Response.json({ error: 'invalid code' }, { status: 401 })
      }

      const codeHash = sha256Hex(canonical)
      const consumed = w.db.run(
        'update pair_codes set used = 1 where code_hash = ? and used = 0 and expires > ? and attempts < 5',
        [codeHash, nowMs],
      ).changes
      if (consumed !== 1) {
        w.db.run('update pair_codes set attempts = attempts + 1 where used = 0 and expires > ? and attempts < 5', [nowMs])
        return Response.json({ error: 'invalid or expired code' }, { status: 401 })
      }

      // Only record the nonce after HMAC and pairing code checks succeed.
      recordNonce(nonceId, now)

      const e2e = inner?.e2e === 1 ? 1 : 2
      const phoneEcho = inner?.phone_echo === 0 || inner?.phone_echo === false ? 0 : 1
      const token = randomBytes(32).toString('base64url')
      const tokenHash = sha256Hex(token)

      let baseline = 0
      w.db.transaction(() => {
        const headRow = w.db.query('select max(seq) as head from outbox').get() as { head: number | null } | null
        baseline = headRow?.head ?? 0
        w.db.run(
          `insert into paired_phones (pubkey, name, e2e, phone_echo, token_hash, created, last_seen, baseline, revoked)
           values (?, ?, ?, ?, ?, ?, ?, ?, 0)
           on conflict(pubkey) do update set
             name = excluded.name,
             e2e = excluded.e2e,
             phone_echo = excluded.phone_echo,
             token_hash = excluded.token_hash,
             last_seen = excluded.last_seen,
             baseline = excluded.baseline,
             revoked = 0`,
          [phone, name, e2e, phoneEcho, tokenHash, nowMs, nowMs, baseline],
        )
        w.db.run(
          `insert into phone_cursors (pubkey, cursor) values (?, ?)
           on conflict(pubkey) do update set cursor = excluded.cursor`,
          [phone, baseline],
        )
        w.snapshotTo(phone)
      })()

      const sealed = directSeal(
        key,
        JSON.stringify({ ok: true, token, head: baseline, machine: machineInfo() }),
        `direct-pair-res-v1\n${nonce}`,
      )
      const payload = JSON.stringify({ sealed })
      return new Response(payload, {
        status: 200,
        headers: { 'content-type': 'application/json; charset=utf-8', 'x-perch-auth': directResponseProof(key, nonce, payload) },
      })
    }

    if (req.method !== 'POST' || (path !== '/v1/direct/sync' && path !== '/v1/direct/sync/gzip'))
      return Response.json({ error: 'not found' }, { status: 404 })
    return handleDirectSync(req, path, nowMs, now)
  }
}

export class DiscoveryService {
  private child?: ChildProcess
  private stopped = true
  private retryTimer?: ReturnType<typeof setTimeout>
  private onExit = () => this.killChild()

  constructor(private opts: { name: string; port: number; directId: string; pubkey: string }) {}

  start() {
    if (!this.stopped) return
    if (process.env.PERCH_NO_DISCOVERY === '1' || process.env.NODE_ENV === 'test') return
    this.stopped = false
    process.on('exit', this.onExit)
    this.spawnChild()
  }

  private spawnChild() {
    if (this.stopped) return
    const { name, port, directId, pubkey } = this.opts
    const txt = [
      `id=${directId}`,
      `fp=${fingerprint(pubkey)}`,
      `proto=${PROTOCOL}`,
      `e2e=${E2E_VERSION}`,
      `name=${name}`,
    ]
    const cmd = process.platform === 'darwin'
      ? ['dns-sd', '-R', name, '_perch._tcp', '.', String(port), ...txt]
      : process.platform === 'linux'
        ? ['avahi-publish-service', name, '_perch._tcp', String(port), ...txt]
        : null
    if (!cmd) return
    try {
      const child = spawn(cmd[0]!, cmd.slice(1), { stdio: 'ignore' })
      this.child = child
      child.on('error', () => {
        // Binary unavailable: skip silently.
        this.child = undefined
      })
      child.on('exit', () => {
        if (this.child === child) this.child = undefined
        if (!this.stopped) {
          this.retryTimer = setTimeout(() => this.spawnChild(), 2_000)
        }
      })
    } catch {
      this.child = undefined
    }
  }

  private killChild() {
    if (this.child) {
      try { this.child.kill() } catch {}
      this.child = undefined
    }
  }

  stop() {
    this.stopped = true
    if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = undefined }
    this.killChild()
    process.off('exit', this.onExit)
  }
}

export function serveDirect(w: Watcher, opts: { machine: string; keys: Keys; port?: number }) {
  const handler = directHandler(w, opts)
  const bind = (hostname: string, port: number) => Bun.serve({
    hostname,
    port,
    idleTimeout: 40,
    maxRequestBodySize: 1_048_576,
    fetch(req, server) {
      return handler(req, server.requestIP(req)?.address ?? null)
    },
  })
  const startOnPort = (port: number) => {
    try {
      return bind('::', port)
    } catch (e) {
      const code = (e as { code?: string }).code
      if (code === 'EADDRINUSE') throw e
      return bind('0.0.0.0', port)
    }
  }

  const candidates: number[] = []
  let ephemeralRequested = opts.port === 0
  if (opts.port !== undefined) {
    candidates.push(opts.port)
    if (opts.port !== 0) candidates.push(0)
  } else {
    const envRaw = process.env.PERCH_DIRECT_PORT
    const envPort = envRaw !== undefined && envRaw !== '' ? Number(envRaw) : NaN
    if (envPort === 0) {
      ephemeralRequested = true
      candidates.push(0)
    } else {
      const savedPort = Number(w.get('direct_port'))
      if (Number.isInteger(envPort) && envPort > 0) candidates.push(envPort)
      if (Number.isInteger(savedPort) && savedPort > 0 && !candidates.includes(savedPort)) candidates.push(savedPort)
      for (let p = 8789; p <= 8799; p++) if (!candidates.includes(p)) candidates.push(p)
      candidates.push(0)
    }
  }

  let server: ReturnType<typeof Bun.serve> | undefined
  let lastErr: unknown
  for (const port of candidates) {
    try {
      server = startOnPort(port)
      break
    } catch (e) {
      lastErr = e
      if ((e as { code?: string }).code !== 'EADDRINUSE') throw e
    }
  }
  if (!server) throw lastErr
  if (!ephemeralRequested && server.port) {
    w.set('direct_port', String(server.port))
  }
  return server
}

export class DirectService {
  private server?: ReturnType<typeof Bun.serve>
  private discovery?: DiscoveryService
  private enableDiscovery: boolean
  constructor(
    private w: Watcher,
    public machine: string,
    private keys: Keys,
    private port?: number,
    opts?: { discovery?: boolean },
  ) {
    this.enableDiscovery = opts?.discovery ?? (port !== 0)
  }

  get listening() { return !!this.server }
  start() {
    if (this.server) return
    this.server = serveDirect(this.w, { machine: this.machine, keys: this.keys, port: this.port })
    this.w.directPort = this.server.port
    if (this.enableDiscovery && this.server.port) {
      this.discovery = new DiscoveryService({
        name: this.machine,
        port: this.server.port,
        directId: this.w.directId,
        pubkey: this.keys.pub,
      })
      this.discovery.start()
    }
    this.w.onOutbox()
  }
  stop() {
    this.discovery?.stop()
    this.discovery = undefined
    this.server?.stop(true)
    this.server = undefined
    this.w.directPort = undefined
    this.w.onOutbox()
  }
  status() {
    return { enabled: this.listening, port: this.server?.port ?? null, addrs: this.listening ? this.w.addresses() : [] }
  }
}

export function serve(w: Watcher, unix = SOCK) {
  const json = (x: unknown, init?: ResponseInit) => Response.json(x, init)
  return Bun.serve({
    unix,
    idleTimeout: 0, // waiters long-poll for hours
    async fetch(req) {
      const url = new URL(req.url)
      const path = url.pathname
      if (req.method === 'GET' && path === '/version')
        return json({
          name: 'perch', version: VERSION, protocol: PROTOCOL, channel: w.channel(),
          machine: w.machine ?? hostname(), pid: process.pid,
        })
      if (req.method === 'GET' && path === '/status') return json(w.status({ tmux: url.searchParams.get('tmux') === '1' }))
      if (req.method === 'GET' && path === '/direct/devices') {
        return json({
          devices: w.localPhones().map((p) => ({
            name: p.name,
            pubkey: p.pubkey,
            fingerprint: fingerprint(p.pubkey),
            created: p.created,
            last_seen: p.last_seen,
          })),
        })
      }
      const b = req.method === 'POST' ? await req.json().catch(() => ({})) : {}
      switch (path) {
        case '/hook/start': return json(w.sessionStart(b) ?? {})
        case '/hook/stop': return json((await w.stop(b)) ?? {})
        case '/hook/prompt': return json(w.userPrompt(b) ?? {})
        case '/hook/tool': return json(w.activity(b) ?? {})
        case '/hook/result': return json(w.answeredAtLaptop(b) ?? {})
        case '/hook/end': return json({ ok: w.endFromHook(b) })
        case '/hook/permission':
          return b?.poll === true
            ? json(await w.startPermission({ ...b, signal: req.signal }))
            : json({ decision: await w.permission(b, req.signal) })
        case '/inject': return json(w.receive({ id: randomUUID(), ts: new Date().toISOString(), ...b }) ?? {})
        case '/update/progress': {
          if (req.method !== 'POST') return json({ error: 'POST only' }, { status: 405 })
          if (typeof b.phase !== 'string' || typeof b.percent !== 'number') {
            return json({ error: 'phase and percent required' }, { status: 400 })
          }
          w.emitUpdateProgress(b.phase, b.percent)
          // The new watcher finishes the progress bar on boot; a CLI update that needs no restart
          // (or failed) clears the marker itself.
          if (b.phase === 'pulled' || b.phase === 'restarting') w.set('update_pending', String(Date.now()))
          if (b.phase === 'ready' || b.phase === 'failed') w.set('update_pending', '0')
          return json({ ok: true })
        }
        case '/direct': {
          if (req.method !== 'POST') return json({ error: 'POST only' }, { status: 405 })
          if (typeof b.enabled !== 'boolean') return json({ error: 'enabled must be a boolean' }, { status: 400 })
          try {
            if (b.enabled) w.directService?.start()
            else w.directService?.stop()
          } catch (e) {
            return json({ error: (e as Error).message }, { status: 500 })
          }
          return json(w.directService?.status() ?? { enabled: false, port: null, addrs: [] })
        }
        case '/direct/pair-code': {
          if (req.method !== 'POST') return json({ error: 'POST only' }, { status: 405 })
          if (!w.directService || !w.key) return json({ error: 'direct service not initialized' }, { status: 500 })
          try {
            if (!w.directService.listening) w.directService.start()
          } catch (e) {
            return json({ error: (e as Error).message }, { status: 500 })
          }
          const port = w.directPort
          if (!port) return json({ error: 'direct listener has no port' }, { status: 500 })
          const name = w.machine ?? hostname()
          const { code, expires } = w.createPairCode(w.key)
          const hosts = directHints(w.addresses())
          const params = new URLSearchParams({
            n: name,
            i: w.routingId(),
            k: w.key,
            h: hosts.join(','),
            p: String(port),
            c: code,
          })
          const qr_url = `perch://pair/v1?${params.toString()}`
          return json({
            code,
            qr_url,
            fingerprint: fingerprint(w.key),
            port,
            hosts,
            name,
            direct_id: w.directId,
            device_id: w.routingId(),
            expires,
          })
        }
        case '/direct/revoke': {
          if (req.method !== 'POST') return json({ error: 'POST only' }, { status: 405 })
          const target = typeof b.target === 'string' ? b.target.trim() : ''
          if (!target) return json({ error: 'target required' }, { status: 400 })
          return json({ revoked: w.revokeLocalPhone(target) })
        }
      }
      return new Response('not found', { status: 404 })
    },
  })
}

// A launch through the root watcher.ts shim imports this module, where import.meta.main is false.
// Treat either watcher path as the entrypoint, but not a test import.
const launchedAsWatcher = import.meta.main || /(^|\/)watcher\.ts$/.test(process.argv[1] ?? '')
if (launchedAsWatcher) {
  mkdirSync(HOME, { recursive: true, mode: 0o700 })
  // single instance: pid file. ponytail: tiny race if two start over a stale pid at once; use flock if it ever bites
  // mkdir is atomic: two hooks racing to start a watcher can't both win, and a crashed
  // instance's lock is reclaimed once its pid is gone.
  const pidFile = `${HOME}/watcher.pid`
  const lock = `${HOME}/watcher.lock`
  const alive = () => { try { process.kill(Number(readFileSync(pidFile, 'utf8')), 0); return true } catch { return false } }
  try { mkdirSync(lock) } catch {
    if (alive()) process.exit(0)
    rmSync(lock, { recursive: true, force: true })
    mkdirSync(lock)
  }
  process.on('exit', () => { try { rmSync(lock, { recursive: true, force: true }) } catch {} })
  writeFileSync(pidFile, String(process.pid))
  try { unlinkSync(SOCK) } catch {}
  const cfgPath = `${HOME}/config.json`
  // Database migrations may need to notify existing relay-only phones before local boot.
  let initialConfig: { server?: string; token?: string; machine?: string } | null = null
  try { if (existsSync(cfgPath)) initialConfig = JSON.parse(readFileSync(cfgPath, 'utf8')) } catch {}
  const w = new Watcher(`${HOME}/perch.db`, {
    hasRelayConfig: Boolean(initialConfig?.server && initialConfig?.token),
    machine: initialConfig?.machine ?? hostname(),
  })
  w.reconcile()
  // The launcher owns draft protection across a watcher restart; re-adopt it before prompts flow.
  void w.adoptLauncherProtection()
  try { const saved = w.get('client_update'); if (saved) w.clientUpdate = JSON.parse(saved) } catch {}
  void w.checkForUpdate()
  setInterval(() => void w.checkForUpdate(), 6 * 3600_000)
  w.recoverPermissions()
  setInterval(() => w.expireStalePermissions(), 5_000)
  // Composer predictions are opt-in on the phone. Availability is probed once at boot and then
  // refreshed so a Codex update that adds the runtime method is picked up without a restart.
  w.predictionProvider = new CodexNativePredictionProvider({ homeDir: w.home, env: w.env })
  w.independentPredictionProvider = new IndependentPredictionProvider({ env: w.env })
  void w.probePrediction()
  void w.probeIndependentPrediction()
  setInterval(() => void w.probePrediction(), 60_000)
  // Configuration is read from the environment; re-check so an updated watcher/restart setup is
  // reflected without waiting for a new hook.
  setInterval(() => void w.probeIndependentPrediction(), 60_000)
  // A launcher can exit without a SessionEnd hook; notice dead sockets and idle desktop sessions.
  // The same pass picks up a newly installed sidecar or Codex CLI for already-announced chats.
  setInterval(() => { w.reconcile(); w.refreshCapabilities() }, 60_000)
  // Sidecars start/stop with the desktop app. A short probe makes the composer appear or go
  // read-only without waiting for a new hook, and never blocks a session.
  setInterval(() => void w.probeDesktopHealthAll(), 5_000)

  const shutdown = () => {
    try { w.directService?.stop() } catch {}
    try { w.predictionProvider?.close?.() } catch {}
    try { w.independentPredictionProvider?.close?.() } catch {}
    process.exit(0)
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)

  // One-shot local boot: load identity and start direct serving if enabled or locally paired.
  const keys = Keys.load(`${HOME}/key.json`)
  const bootLocal = () => {
    w.key = keys.pub
    w.directService = new DirectService(w, w.machine, keys)
    const localCfg = readLocalConfig(HOME)
    const shouldStart = localCfg?.enabled === true || w.localPhones().length > 0 || w.hasActivePairCode()
    if (shouldStart) {
      try { w.directService.start() } catch (e) {
        console.error(new Date().toISOString(), 'direct listener failed:', (e as Error).message)
      }
    }
  }
  bootLocal()
  // A CLI or phone update set this before restarting; finish its progress bar once the new code is
  // live. The timestamp keeps an old value from showing progress on an unrelated restart.
  const pendingUpdateAt = Number(w.get('update_pending') ?? 0)
  const continueUpdateProgress = pendingUpdateAt > 0 && Date.now() - pendingUpdateAt < 10 * 60_000
  if (continueUpdateProgress) w.emitUpdateProgress('starting', 85)
  // Refresh hooks for agents installed before this client version, and add the Antigravity
  // sidecar once for users who already had its hooks. The hook path stays at the root shim so a
  // ChatGPT app trust approval written for an earlier release keeps working.
  try {
    const n = Number(process.env.PERCH_PERMISSION_TIMEOUT)
    const permissionTimeout = Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), 2_147_483) : 7 * 24 * 3600
    const refreshed = refreshInstalledHooks({
      homeDir: w.home,
      perchHome: w.perchHome,
      env: w.env,
      bunPath: process.execPath,
      hookScriptPath: join(import.meta.dir, '..', 'hook.ts'),
      permissionTimeout,
    })
    if (refreshed.length) {
      console.error(new Date().toISOString(), `refreshed installed hooks: ${refreshed.join(', ')}`)
    }
  } catch (e) {
    console.error(new Date().toISOString(), 'hook refresh failed:', (e as Error).message)
  }
  // Relay/local reachability is known now, so recovered delivery failures can reach the phone.
  w.recoverDesktopDeliveries()
  w.refreshCapabilities()
  if (pendingUpdateAt > 0) {
    if (continueUpdateProgress) w.emitUpdateProgress('ready', 100)
    w.set('update_pending', '0')
  }

  serve(w)
  chmodSync(SOCK, 0o600) // only this user can inject prompts
  console.error(new Date().toISOString(), `watcher ${process.pid} listening on ${SOCK}`)

  // Poll for relay config.json so `perch pair` can start relay sync without killing live sessions.
  const tryStartRelay = () => {
    if (!existsSync(cfgPath)) return
    let cfg: any
    try { cfg = JSON.parse(readFileSync(cfgPath, 'utf8')) } catch { return }
    if (!cfg?.server || !cfg?.token) return
    clearInterval(timer)
    w.hasRelayConfig = true
    w.machine = cfg.machine ?? hostname()
    w.machineId = cfg.device_id ?? w.get('device_id') ?? undefined
    if (w.directService) w.directService.machine = w.machine
    if (cfg.direct !== false && !w.directService?.listening) {
      try { w.directService?.start() } catch (e) {
        console.error(new Date().toISOString(), 'direct listener failed:', (e as Error).message)
      }
    }
    console.error(new Date().toISOString(), `syncing with ${cfg.server}, key ${fingerprint(keys.pub)}`)
    w.sync(cfg, keys)
  }
  const timer = setInterval(tryStartRelay, 5_000)
  tryStartRelay()
}
