// Dispatcher worker: all dispatch logic, running locally inside Orca.
// No external server: shells out to the Orca CLI (the same commands the old
// standalone Python server used) and calls Jev / OpenAI-compatible
// classifiers over HTTPS when configured. State lives in plugin storage.
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { appendFile, mkdir, readFile, readdir, rename, stat, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, join, resolve, sep } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import type { AgentT, BotT, DispatchInput, DispatchJob, LiveStateT, ModelT, ProjectT, WorktreeT } from './protocol'

type AnyRec = Record<string, any>

type RouterConfig = {
  provider: string
  model: string
  baseUrl: string
  threshold: number
  timeoutMs: number
  key: string
  keySource: string | null
}

const PROVIDER_DEFAULTS: Record<string, { base: string; model: string }> = {
  jev: { base: 'https://api.typesafe.ai', model: 'jev-1.14.0' },
  openai: { base: 'https://api.openai.com/v1', model: '' },
  openrouter: { base: 'https://openrouter.ai/api/v1', model: '' },
  ollama: { base: 'http://127.0.0.1:11434/v1', model: '' }
}

function envRouterKey(provider: string): string {
  if (provider === 'jev') return (process.env.TYPESAFE_API_KEY || process.env.ORCA_ROUTER_API_KEY || '').trim()
  if (provider === 'openai') return (process.env.OPENAI_API_KEY || process.env.ORCA_ROUTER_API_KEY || '').trim()
  if (provider === 'openrouter') return (process.env.OPENROUTER_API_KEY || process.env.ORCA_ROUTER_API_KEY || '').trim()
  if (provider === 'ollama') return (process.env.ORCA_ROUTER_API_KEY || 'ollama').trim()
  return (process.env.ORCA_ROUTER_API_KEY || '').trim()
}

type CleanupConfig = {
  provider: string
  model: string
  baseUrl: string
  key: string
  keySource: string | null
}

const CLEANUP_PROVIDERS = ['off', 'openai', 'openrouter', 'ollama']

/** Optional second LLM that only rewrites the prompt (Jev can route but cannot generate). */
async function cleanupConfig(orca: OrcaWorkerApi): Promise<CleanupConfig> {
  let settings: Record<string, any> = {}
  try {
    const s = await orca.settings.get()
    if (s && typeof s === 'object') settings = s as Record<string, any>
  } catch {}
  const fromSettings = typeof settings.cleanupProvider === 'string' ? settings.cleanupProvider.trim().toLowerCase() : ''
  const provider = CLEANUP_PROVIDERS.includes(fromSettings)
    ? fromSettings
    : ((process.env.ORCA_CLEANUP_PROVIDER || 'off').trim().toLowerCase() || 'off')
  const model =
    (typeof settings.cleanupModel === 'string' && settings.cleanupModel.trim()) ||
    (process.env.ORCA_CLEANUP_MODEL || '').trim() ||
    ''
  const baseUrl = (
    (typeof settings.cleanupBaseUrl === 'string' && settings.cleanupBaseUrl.trim()) ||
    (process.env.ORCA_CLEANUP_BASE_URL || '').trim()
  ).replace(/\/+$/, '')
  let secretKey = ''
  try {
    secretKey = (await orca.secrets.get('cleanupApiKey')) || ''
  } catch {}
  const envKey = (process.env.ORCA_CLEANUP_API_KEY || '').trim() || (provider !== 'off' ? envRouterKey(provider) : '')
  return {
    provider: CLEANUP_PROVIDERS.includes(provider) ? provider : 'off',
    model,
    baseUrl,
    key: secretKey || envKey,
    keySource: secretKey ? 'saved in plugin' : envKey ? 'environment' : null
  }
}

/** UI settings (Settings page / panel) win over env vars, which win over defaults. */
async function routerConfig(orca: OrcaWorkerApi): Promise<RouterConfig> {
  let settings: Record<string, any> = {}
  try {
    const s = await orca.settings.get()
    if (s && typeof s === 'object') settings = s as Record<string, any>
  } catch {}
  const allowed = ['jev', 'openai', 'openrouter', 'ollama', 'off']
  const fromSettings = typeof settings.routerProvider === 'string' ? settings.routerProvider.trim().toLowerCase() : ''
  const provider = allowed.includes(fromSettings)
    ? fromSettings
    : ((process.env.ORCA_ROUTER_PROVIDER || 'jev').trim().toLowerCase() || 'jev')
  let model =
    (typeof settings.routerModel === 'string' && settings.routerModel.trim()) ||
    (process.env.ORCA_ROUTER_MODEL || '').trim() ||
    PROVIDER_DEFAULTS[provider]?.model ||
    ''
  // Older panels pre-filled the Jev model/Base URL and saved them as settings;
  // ignore those stale Jev defaults once a non-Jev provider is selected.
  if (provider !== 'jev' && model === PROVIDER_DEFAULTS.jev.model) model = PROVIDER_DEFAULTS[provider]?.model || ''
  let baseUrl = (
    (typeof settings.routerBaseUrl === 'string' && settings.routerBaseUrl.trim()) ||
    (process.env.ORCA_ROUTER_BASE_URL || '').trim()
  )
    .replace(/\/+$/, '')
  if (provider !== 'jev' && baseUrl === PROVIDER_DEFAULTS.jev.base) baseUrl = ''
  const thrRaw = typeof settings.routerMinConfidence === 'number' ? settings.routerMinConfidence : parseFloat(process.env.ORCA_ROUTER_MIN_CONFIDENCE || '0.6')
  const threshold = Number.isFinite(thrRaw) ? Math.min(1, Math.max(0, thrRaw)) : 0.6
  const toRaw = typeof settings.routerTimeoutSec === 'number' ? settings.routerTimeoutSec : parseFloat(process.env.ORCA_ROUTER_TIMEOUT_SEC || '2.5')
  const timeoutMs = (Number.isFinite(toRaw) ? Math.min(10, Math.max(0.5, toRaw)) : 2.5) * 1000
  let secretKey = ''
  try {
    secretKey = (await orca.secrets.get('routerApiKey')) || ''
  } catch {}
  const envKey = envRouterKey(provider)
  return {
    provider,
    model,
    baseUrl,
    threshold,
    timeoutMs,
    key: secretKey || envKey,
    keySource: secretKey ? 'saved in plugin' : envKey ? 'environment' : null
  }
}

function routerSummary(cfg: RouterConfig, cleanup?: CleanupConfig) {
  return {
    provider: cfg.provider,
    model: cfg.model,
    // Override only ('' = provider default), so the panel never shows a stale filled-in URL.
    baseUrl: cfg.baseUrl,
    threshold: cfg.threshold,
    timeoutSec: cfg.timeoutMs / 1000,
    hasKey: !!cfg.key,
    keySource: cfg.keySource,
    cleanupProvider: cleanup?.provider || 'off',
    cleanupModel: cleanup?.model || '',
    cleanupBaseUrl: cleanup?.baseUrl || '',
    cleanupHasKey: !!cleanup?.key,
    cleanupKeySource: cleanup?.keySource || null
  }
}

function orcaBin(): string {
  const env = (process.env.ORCA_CLI_COMMAND || '').trim()
  if (env) return env
  const appBin = '/Applications/Orca.app/Contents/Resources/bin/orca'
  return existsSync(appBin) ? appBin : 'orca'
}

function cleanEnv(extra?: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.startsWith('ORCA_') && typeof v === 'string') env[k] = v
  }
  return { ...env, ...(extra || {}) }
}

async function runOrca(
  args: string[],
  opts?: { timeoutMs?: number; cleanEnv?: boolean; extraEnv?: Record<string, string>; cwd?: string }
): Promise<{ rc: number; parsed: AnyRec | null; stdout: string; stderr: string }> {
  const env = opts?.cleanEnv ? cleanEnv(opts.extraEnv) : opts?.extraEnv ? cleanEnv(opts.extraEnv) : undefined
  return new Promise((resolve) => {
    execFile(
      orcaBin(),
      args,
      { timeout: opts?.timeoutMs ?? 120000, env, cwd: opts?.cwd, maxBuffer: 32 * 1024 * 1024 },
      (err: any, stdout: string, stderr: string) => {
        let parsed: AnyRec | null = null
        try {
          parsed = JSON.parse(String(stdout || ''))
        } catch {
          parsed = null
        }
        const rc = err ? (typeof err.code === 'number' ? err.code : 1) : 0
        resolve({ rc, parsed, stdout: String(stdout || ''), stderr: String(stderr || '') })
      }
    )
  })
}

function dig(obj: any, ...path: (string | number)[]): any {
  let cur = obj
  for (const k of path) {
    if (cur === null || typeof cur !== 'object') return undefined
    cur = cur[k as any]
  }
  return cur
}

function findFirst(obj: any, key: string): any {
  if (obj && typeof obj === 'object') {
    if (key in obj && obj[key]) return obj[key]
    for (const v of Object.values(obj)) {
      const f = findFirst(v, key)
      if (f) return f
    }
  }
  return undefined
}

function findTermHandle(obj: any): string | null {
  if (typeof obj === 'string') return obj.startsWith('term_') ? obj : null
  if (obj && typeof obj === 'object') {
    for (const v of Object.values(obj)) {
      const f = findTermHandle(v)
      if (f) return f
    }
  }
  return null
}

function slugify(text: string, fallback = 'task'): string {
  const s = String(text || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/g, '')
  return s || fallback
}

function orcaError(parsed: any, out: string, err: string, rc: number): string {
  const m = dig(parsed, 'error', 'message') || dig(parsed, 'result', 'error') || err || out || 'orca exited ' + rc
  return String(m).slice(0, 500)
}

function worktreeIdFrom(result: any): string | undefined {
  let wid = dig(result, 'worktree', 'id') || result?.worktreeId || findFirst(result, 'worktreeId')
  if (!wid && typeof result?.id === 'string' && result.id.includes('::')) wid = result.id
  return wid
}

function launchHandleFrom(result: any): string | undefined {
  return (
    dig(result, 'launch', 'outcome', 'handle') ||
    dig(result, 'outcome', 'handle') ||
    result?.agentTerminalHandle ||
    findFirst(result?.launch || {}, 'handle') ||
    findFirst(result, 'handle')
  )
}

/* ---------------- catalog fetchers ---------------- */

const modelsCache = new Map<string, { ts: number; models: ModelT[] }>()
const readmeCache = new Map<string, string>()

async function fetchProjects(): Promise<ProjectT[]> {
  const { rc, parsed, stdout, stderr } = await runOrca(['project', 'list', '--json'], { timeoutMs: 60000 })
  if (rc !== 0 || !parsed) throw new Error('orca project list failed: ' + (stderr || stdout || rc))
  const rows = dig(parsed, 'result', 'projects') || []
  return rows
    .filter((p: any) => p?.id)
    .map((p: any) => {
      const ri = p.repoIcon || {}
      let icon: string | null = null
      if (ri.type === 'image' && typeof ri.src === 'string' && ri.src) {
        if (/^https?:\/\//.test(ri.src)) icon = ri.src
        else if (ri.src.startsWith('data:')) icon = String(p.displayName || '').toLowerCase().includes('voxta') ? 'voxta-icon' : null
      }
      return {
        id: p.id,
        displayName: p.displayName || p.id,
        icon,
        badgeColor: p.badgeColor || null,
        sourceRepoIds: p.sourceRepoIds || []
      } as ProjectT & { sourceRepoIds?: string[] }
    })
}

async function fetchAgents(): Promise<AgentT[]> {
  const { rc, parsed, stdout, stderr } = await runOrca(['agent', 'installed', '--json'], { timeoutMs: 60000 })
  if (rc !== 0 || !parsed) throw new Error('orca agent installed failed: ' + (stderr || stdout || rc))
  return (dig(parsed, 'result', 'agents') || [])
    .filter((a: any) => a?.id)
    .map((a: any) => ({ id: a.id, name: a.name || a.id, default: !!a.default }))
}

async function fetchModels(agentId: string): Promise<ModelT[]> {
  const hit = modelsCache.get(agentId)
  if (hit && Date.now() - hit.ts < 600000) return hit.models
  const { rc, parsed, stdout, stderr } = await runOrca(['agent', 'models', '--agent', agentId, '--json'], { timeoutMs: 180000 })
  if (rc !== 0 || !parsed) throw new Error('orca agent models failed: ' + (stderr || stdout || rc))
  const models = (dig(parsed, 'result', 'models') || [])
    .filter((m: any) => m?.id)
    .map((m: any) => ({
      id: m.id,
      label: m.label || m.id,
      isDefault: !!m.isDefault,
      efforts: (m.efforts || []).filter((e: any) => e?.value).map((e: any) => ({ value: e.value, label: e.label || e.value }))
    }))
  modelsCache.set(agentId, { ts: Date.now(), models })
  return models
}

async function botAvatarCodes(): Promise<Record<string, string>> {
  const codes: Record<string, string> = {}
  const dir = join(homedir(), '.orca', 'bots')
  let entries: string[] = []
  try {
    entries = await readdir(dir)
  } catch {
    return codes
  }
  for (const entry of entries) {
    try {
      const data = JSON.parse(await readFile(join(dir, entry, 'bot.json'), 'utf-8'))
      const av = String(data.avatar || '')
      const code = av.includes(':') ? av.split(':').pop()!.trim().toUpperCase() : ''
      if (data.id && code) codes[data.id] = code
    } catch {}
  }
  return codes
}

async function fetchBots(): Promise<BotT[]> {
  const { rc, parsed, stdout, stderr } = await runOrca(['bot', 'list', '--json'], { timeoutMs: 60000 })
  if (rc !== 0 || !parsed) throw new Error('orca bot list failed: ' + (stderr || stdout || rc))
  const codes = await botAvatarCodes()
  return (dig(parsed, 'result', 'bots') || [])
    .filter((b: any) => b?.id || b?.name)
    .map((b: any) => ({
      id: b.id,
      name: b.name || b.id,
      agent: b.agent || null,
      paused: !!b.paused,
      specialty: b.specialty || '',
      chats: dig(b, 'chats', 'count') ?? null,
      avatarCode: codes[b.id] || null,
      icon: null
    }))
}

/* ---------------- jobs storage ---------------- */

let jobsCache: DispatchJob[] | null = null

async function listJobs(orca: OrcaWorkerApi): Promise<DispatchJob[]> {
  if (!jobsCache) {
    const v = await orca.storage.get('jobs')
    jobsCache = Array.isArray(v) ? (v as DispatchJob[]) : []
  }
  return jobsCache
}

async function saveJobs(orca: OrcaWorkerApi): Promise<void> {
  if (jobsCache) await orca.storage.set('jobs', jobsCache.slice(-100))
}

async function updateJob(orca: OrcaWorkerApi, jobId: string, fields: Partial<DispatchJob>): Promise<void> {
  const jobs = await listJobs(orca)
  const j = jobs.find((x) => x.id === jobId)
  if (j) Object.assign(j, fields)
  await saveJobs(orca)
  publishJobs(orca, jobs)
}

/* ---------------- live status: status bar, notifications, panels ---------------- */

const LIVE_STATES: LiveStateT[] = ['working', 'blocked', 'waiting', 'done']
const STATUS_BAR_ID = 'dispatcher-status'
let statusBarKey = ''
const notifiedStates = new Set<string>()
let lastReconcileAt = 0

/** Tells every open panel the current job list (fire and forget). */
function publishJobs(orca: OrcaWorkerApi, jobs: DispatchJob[]): void {
  try {
    orca.panels.post('jobs.updated', { jobs })
  } catch {}
}

function liveCounts(jobs: DispatchJob[]): Record<LiveStateT, number> {
  const counts: Record<LiveStateT, number> = { working: 0, blocked: 0, waiting: 0, done: 0 }
  for (const j of jobs) {
    if (j.liveState && LIVE_STATES.includes(j.liveState)) counts[j.liveState]++
  }
  return counts
}

/** Status bar: active counts while jobs run, "Dispatcher" when idle. */
async function updateStatusBar(orca: OrcaWorkerApi): Promise<void> {
  if (!orca.host.has('statusBar.update')) return
  const counts = liveCounts(await listJobs(orca))
  const active = counts.working + counts.blocked + counts.waiting
  const parts: string[] = []
  if (counts.working) parts.push(counts.working + ' working')
  if (counts.waiting) parts.push(counts.waiting + ' waiting')
  if (counts.blocked) parts.push(counts.blocked + ' blocked')
  const text = active > 0 ? parts.join(' · ') : 'Dispatcher'
  const tone: 'neutral' | 'accent' | 'warning' = active === 0 ? 'neutral' : counts.blocked || counts.waiting ? 'warning' : 'accent'
  const tooltip = active > 0 ? 'Dispatcher — ' + parts.join(', ') + ' dispatched task(s)' : 'Dispatcher — live dispatched task status'
  const key = [text, tone, tooltip].join('|')
  if (key === statusBarKey) return
  statusBarKey = key
  try {
    await orca.host.call('statusBar.update', { id: STATUS_BAR_ID, text, tone, icon: 'rocket', tooltip })
  } catch {
    statusBarKey = ''
  }
}

async function notificationsEnabled(orca: OrcaWorkerApi): Promise<boolean> {
  try {
    const all = await orca.settings.get()
    if (all && typeof all === 'object' && 'notifyOnStatus' in all) return (all as AnyRec).notifyOnStatus !== false
  } catch {}
  return true
}

/** Desktop notification on a transition into done/blocked/waiting, once per (job, state). */
async function notifyJobState(orca: OrcaWorkerApi, job: DispatchJob, state: LiveStateT): Promise<void> {
  const key = job.id + ':' + state
  if (notifiedStates.has(key)) return
  if (!orca.host.has('notifications.show')) return
  if (!(await notificationsEnabled(orca))) return
  notifiedStates.add(key)
  const what = state === 'done' ? 'finished' : state === 'blocked' ? 'needs input' : 'is waiting for you'
  const title = 'Dispatcher — ' + (job.name || 'task') + ' ' + what
  const first = String(job.prompt || '').replace(/\s+/g, ' ').trim().slice(0, 140)
  const body = first || job.botName || job.projectName || job.mode
  try {
    await orca.host.call('notifications.show', { title, body })
  } catch {}
}

async function setJobLive(orca: OrcaWorkerApi, job: DispatchJob, state: LiveStateT, outcome?: string | null): Promise<boolean> {
  const sameState = job.liveState === state
  const sameOutcome = outcome === undefined || job.liveOutcome === outcome
  if (sameState && sameOutcome) return false
  job.liveState = state
  if (outcome !== undefined) job.liveOutcome = outcome
  await saveJobs(orca)
  publishJobs(orca, await listJobs(orca))
  await updateStatusBar(orca)
  if (state === 'done' || state === 'blocked' || state === 'waiting') await notifyJobState(orca, job, state)
  return true
}

/** The tracked job an agent status event belongs to: terminal/session first, then workspace. */
function jobForStatusEvent(jobs: DispatchJob[], ev: AnyRec): DispatchJob | null {
  let byWorkspace: DispatchJob | null = null
  for (const job of jobs) {
    if (job.status === 'failed') continue
    const wid = job.worktreeId || ''
    const handle = job.handle || ''
    if (handle && ev.terminalId && ev.terminalId === handle) return job
    if (handle && ev.sessionId && (ev.sessionId === handle || 'orca_session_id:' + ev.sessionId === handle)) return job
    if (wid && (ev.workspaceListId === wid || ev.workspaceId === wid)) byWorkspace = job
  }
  return byWorkspace
}

function mapLiveState(state: string | undefined | null): LiveStateT | null {
  if (state === 'working') return 'working'
  if (state === 'permission' || state === 'blocked') return 'blocked'
  if (state === 'waiting') return 'waiting'
  if (state === 'done') return 'done'
  return null
}

function handleMatches(handle: string, row: AnyRec): boolean {
  if (!handle) return false
  if (row?.terminalId && row.terminalId === handle) return true
  if (row?.sessionId && (row.sessionId === handle || 'orca_session_id:' + row.sessionId === handle)) return true
  if (row?.handle && row.handle === handle) return true
  return false
}

/** Mirrors Orca's workspace/agent status onto tracked jobs; throttled, and never fatal. */
async function reconcileLiveStatus(orca: OrcaWorkerApi, force = false): Promise<void> {
  const now = Date.now()
  if (!force && now - lastReconcileAt < 5000) return
  lastReconcileAt = now
  const jobs = await listJobs(orca)
  const tracked = jobs.filter((j) => j.status !== 'failed')
  if (!tracked.length) return
  let changed = false
  if (orca.host.has('workspace.list')) {
    try {
      const res: AnyRec = await orca.host.call('workspace.list', { includeStatus: true })
      const rows: AnyRec[] = Array.isArray(res?.workspaces) ? res.workspaces : []
      for (const job of tracked) {
        if (!job.worktreeId) continue
        const row = rows.find((r) => r?.id === job.worktreeId)
        const state = mapLiveState(row?.status?.state)
        if (!state || state === job.liveState) continue
        job.liveState = state
        changed = true
        if (state === 'done' || state === 'blocked' || state === 'waiting') await notifyJobState(orca, job, state)
      }
    } catch {}
  }
  if (orca.host.has('agents.list')) {
    try {
      const res: AnyRec = await orca.host.call('agents.list')
      const rows: AnyRec[] = Array.isArray(res?.agents) ? res.agents : []
      for (const job of tracked) {
        const handle = job.handle || ''
        if (!handle) continue
        const row = rows.find((r) => handleMatches(handle, r))
        const state = mapLiveState(row?.state)
        if (!state || state === job.liveState) continue
        job.liveState = state
        changed = true
        if (state === 'done' || state === 'blocked' || state === 'waiting') await notifyJobState(orca, job, state)
      }
    } catch {}
  }
  if (changed) {
    await saveJobs(orca)
    publishJobs(orca, jobs)
    await updateStatusBar(orca)
  }
}

/* ---------------- seeded shell cleanup ---------------- */

async function closeSeededShell(worktreeId: string | undefined, slug: string, keepHandle?: string): Promise<void> {
  if (!worktreeId) return
  const { rc, parsed } = await runOrca(
    ['terminal', 'list', '--worktree', 'id:' + worktreeId, '--include-visual-layouts', '--json'],
    { timeoutMs: 60000 }
  )
  if (rc !== 0 || !parsed) return
  const rows = dig(parsed, 'result', 'terminals') || []
  for (const t of rows) {
    const handle = t?.handle
    if (!handle || handle === keepHandle) continue
    if (t.agentIdentity) continue
    if (slug && t.title !== slug) continue
    await runOrca(['terminal', 'close', '--terminal', handle, '--tab', '--json'], { timeoutMs: 30000 })
  }
}

/* ---------------- dispatcher terminal (bot mail identity) ---------------- */

let dispatcherCache: string | null = null

async function ensureDispatcher(orca: OrcaWorkerApi): Promise<string | null> {
  if (dispatcherCache) return dispatcherCache
  const envFrom = (process.env.ORCA_DISPATCH_FROM || '').trim()
  if (envFrom) {
    dispatcherCache = envFrom
    return envFrom
  }
  try {
    const v = await orca.storage.get('dispatcherHandle')
    if (typeof v === 'string' && v) {
      const { rc } = await runOrca(['terminal', 'show', '--terminal', v, '--json'], { timeoutMs: 30000 })
      if (rc === 0) {
        dispatcherCache = v
        return v
      }
    }
  } catch {}
  const { rc, parsed } = await runOrca(['terminal', 'create', '--title', 'Orca Dispatch', '--json'], { timeoutMs: 60000 })
  if (rc === 0 && parsed) {
    const handle = findTermHandle(parsed.result || parsed)
    if (handle) {
      dispatcherCache = handle
      try {
        await orca.storage.set('dispatcherHandle', handle)
      } catch {}
      return handle
    }
  }
  return null
}

/* ---------------- bot Home sessions ---------------- */

async function loadBotHomes(orca: OrcaWorkerApi): Promise<Record<string, string>> {
  try {
    const v = await orca.storage.get('botHomes')
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, string>) : {}
  } catch {
    return {}
  }
}

async function agentWorkspace(sessionId: string): Promise<string | null> {
  const { rc, parsed } = await runOrca(['agent', 'show', 'orca_session_id:' + sessionId, '--json'], { timeoutMs: 30000 })
  if (rc !== 0 || !parsed) return null
  const places = dig(parsed, 'result', 'places') || []
  return places[0]?.workspace || null
}

const SEED_BOT_HOMES: Record<string, string> = {
  // Verified homes on the author's machine; validated live before use, so
  // they are harmless no-ops anywhere else.
  'fa842645-1329-48b9-81cf-2f885e96fa9a': 'c4cbde9c-1bc9-4f37-ab90-dfe62c68d868',
  '1278b296-e53d-4686-b7d0-e69f043e0ccd': '009f8644-920a-4120-a613-7b62a4946052'
}

async function botHomeSession(orca: OrcaWorkerApi, botId: string, botName: string): Promise<string | null> {
  const homes = { ...SEED_BOT_HOMES, ...(await loadBotHomes(orca)) }
  const sid = homes[botId]
  if (sid && (await agentWorkspace(sid)) === botName) return sid
  let bots: BotT[] = []
  try {
    bots = await fetchBots()
  } catch {
    return null
  }
  const bot = bots.find((b) => b.id === botId)
  if (!bot || bot.chats !== 1) return null
  const { rc, parsed } = await runOrca(['agent', 'list', '--json'], { timeoutMs: 60000 })
  if (rc !== 0 || !parsed) return null
  const rows = (dig(parsed, 'result', 'agents') || []).filter(
    (a: any) => a?.workspace === botName && a?.kind === 'chat' && a?.orcaSessionId
  )
  if (rows.length !== 1) return null
  const learned = rows[0].orcaSessionId
  const all = await loadBotHomes(orca)
  all[botId] = learned
  try {
    await orca.storage.set('botHomes', all)
  } catch {}
  return learned
}

async function learnHome(orca: OrcaWorkerApi, botId: string, botName: string, requestId: string): Promise<void> {
  const dispatcher = await ensureDispatcher(orca)
  if (!dispatcher || !requestId) return
  const deadline = Date.now() + 300000
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 15000))
    const { rc, parsed } = await runOrca(['orchestration', 'check', '--json'], {
      timeoutMs: 60000,
      cleanEnv: true,
      extraEnv: { ORCA_TERMINAL_HANDLE: dispatcher }
    })
    if (rc !== 0 || !parsed) continue
    for (const m of dig(parsed, 'result', 'messages') || []) {
      const payload = m?.payload || {}
      if (payload.requestId !== requestId) continue
      const from = String(m?.from || '')
      if (!from.startsWith('orca_session_id:')) continue
      const sid = from.split(':').slice(1).join(':')
      if ((await agentWorkspace(sid)) === botName) {
        const homes = await loadBotHomes(orca)
        homes[botId] = sid
        try {
          await orca.storage.set('botHomes', homes)
        } catch {}
        return
      }
    }
  }
}

/* ---------------- dispatch runners ---------------- */

function modelAttempts(job: DispatchJob): { mdl?: string; eff?: string; note: string }[] {
  const modelId = job.modelId || undefined
  const effort = job.effort || undefined
  const attempts: { mdl?: string; eff?: string; note: string }[] = []
  if (modelId) {
    if (effort && job.agent !== 'opencode') {
      attempts.push({ mdl: modelId, eff: effort, note: 'model · effort ' + effort + ' applied' })
      attempts.push({ mdl: modelId, note: 'model applied (effort dropped)' })
    } else if (effort) {
      attempts.push({ mdl: modelId, note: 'model applied (effort not supported for OpenCode)' })
    } else {
      attempts.push({ mdl: modelId, note: 'model applied' })
    }
    attempts.push({ note: 'agent default (model could not be applied)' })
  } else {
    attempts.push({ note: 'agent default' })
  }
  return attempts
}

async function doWorktree(orca: OrcaWorkerApi, job: DispatchJob, agentPrompt: string): Promise<void> {
  if (job.existingWorktree && job.worktreeId) {
    await doExistingWorktree(orca, job, agentPrompt)
    return
  }
  if (!job.modelId) {
    const args = [
      'worktree', 'create',
      '--project', job.projectId!,
      '--name', job.name,
      '--no-parent',
      '--agent', job.agent!,
      '--prompt', agentPrompt,
      '--json'
    ]
    const { rc, parsed, stdout, stderr } = await runOrca(args, { timeoutMs: 300000 })
    if (rc === 0 && parsed && parsed.ok !== false) {
      const result = parsed.result || parsed
      const wid = worktreeIdFrom(result)
      const handle = launchHandleFrom(result)
      await closeSeededShell(wid, job.name, handle)
      await updateJob(orca, job.id, {
        status: 'dispatched',
        worktreeId: wid || null,
        handle: handle || null,
        surface: dig(result, 'launch', 'outcome', 'kind') || null,
        error: null
      })
    } else {
      await updateJob(orca, job.id, { status: 'failed', error: orcaError(parsed, stdout, stderr, rc) })
    }
    return
  }
  // Orca refuses --model for OpenCode on a NEW worktree: create bare first,
  // then launch the agent into it with the model.
  const created = await runOrca(
    ['worktree', 'create', '--project', job.projectId!, '--name', job.name, '--no-parent', '--json'],
    { timeoutMs: 300000 }
  )
  if (created.rc !== 0 || !created.parsed || created.parsed.ok === false) {
    await updateJob(orca, job.id, { status: 'failed', error: orcaError(created.parsed, created.stdout, created.stderr, created.rc) })
    return
  }
  const wid = worktreeIdFrom(created.parsed.result || created.parsed)
  if (!wid) {
    await updateJob(orca, job.id, { status: 'failed', error: 'worktree created but its id was not returned' })
    return
  }
  let lastError = ''
  for (const att of modelAttempts(job)) {
    const args = ['agent', 'launch', '--agent', job.agent!, '--worktree', 'id:' + wid]
    if (att.mdl) {
      args.push('--model', att.mdl)
      if (att.eff) args.push('--effort', att.eff)
    }
    args.push('--prompt', agentPrompt, '--json')
    const r = await runOrca(args, { timeoutMs: 300000 })
    if (r.rc === 0 && r.parsed && r.parsed.ok !== false) {
      const res2 = r.parsed.result || r.parsed
      const handle = launchHandleFrom(res2)
      await closeSeededShell(wid, job.name, handle)
      await updateJob(orca, job.id, {
        status: 'dispatched',
        worktreeId: wid,
        handle: handle || null,
        surface: dig(res2, 'launch', 'outcome', 'kind') || dig(res2, 'outcome', 'kind') || null,
        note: att.note,
        error: null
      })
      return
    }
    lastError = orcaError(r.parsed, r.stdout, r.stderr, r.rc)
    if (r.rc === 124) break
  }
  await updateJob(orca, job.id, {
    status: 'failed',
    worktreeId: wid,
    error: 'worktree created, but agent launch failed: ' + lastError
  })
}

async function doExistingWorktree(orca: OrcaWorkerApi, job: DispatchJob, agentPrompt: string): Promise<void> {
  const wid = String(job.worktreeId || '')
  let lastError = ''
  for (const att of modelAttempts(job)) {
    const args = ['agent', 'launch', '--agent', job.agent!, '--worktree', 'id:' + wid]
    if (att.mdl) {
      args.push('--model', att.mdl)
      if (att.eff) args.push('--effort', att.eff)
    }
    args.push('--prompt', agentPrompt, '--json')
    const r = await runOrca(args, { timeoutMs: 300000 })
    if (r.rc === 0 && r.parsed && r.parsed.ok !== false) {
      const result = r.parsed.result || r.parsed
      // Never close the worktree's existing terminals: the person is working there.
      await updateJob(orca, job.id, {
        status: 'dispatched',
        worktreeId: wid,
        handle: launchHandleFrom(result) || null,
        surface: dig(result, 'launch', 'outcome', 'kind') || dig(result, 'outcome', 'kind') || null,
        note: 'existing worktree · ' + att.note,
        error: null
      })
      return
    }
    lastError = orcaError(r.parsed, r.stdout, r.stderr, r.rc)
    if (r.rc === 124) break
  }
  await updateJob(orca, job.id, {
    status: 'failed',
    worktreeId: wid,
    error: 'existing worktree, but agent launch failed: ' + lastError
  })
}

async function doFloating(orca: OrcaWorkerApi, job: DispatchJob, agentPrompt: string): Promise<void> {
  let lastError = ''
  for (const att of modelAttempts(job)) {
    const args = ['agent', 'launch', '--worktree', 'id:global-floating-terminal', '--agent', job.agent!]
    if (att.mdl) {
      args.push('--model', att.mdl)
      if (att.eff) args.push('--effort', att.eff)
    }
    args.push('--prompt', agentPrompt, '--json')
    const r = await runOrca(args, { timeoutMs: 180000, cleanEnv: true })
    if (r.rc === 0 && r.parsed && r.parsed.ok !== false) {
      const result = r.parsed.result || r.parsed
      await updateJob(orca, job.id, {
        status: 'dispatched',
        worktreeId: result.worktreeId || 'global-floating-terminal',
        handle: launchHandleFrom(result) || null,
        surface: dig(result, 'outcome', 'kind') || dig(result, 'launch', 'outcome', 'kind') || null,
        note: att.note === 'agent default' ? 'floating window chat' : att.note,
        error: null
      })
      return
    }
    lastError = orcaError(r.parsed, r.stdout, r.stderr, r.rc)
    if (r.rc === 124) break
  }
  await updateJob(orca, job.id, { status: 'failed', error: lastError })
}

/** The body a bot receives: the prompt, optionally prefixed with explicit project context. */
export function botDispatchBody(prompt: string, projectName: string | null, projectId?: string | null): string {
  if (!projectId) return prompt
  const label = projectName || projectId
  return 'Project context: ' + label + ' (' + projectId + ')\n\n' + prompt
}

async function doBot(orca: OrcaWorkerApi, job: DispatchJob, bodyText: string): Promise<void> {
  const homeSid = job.botId ? await botHomeSession(orca, job.botId, job.botName || '') : null
  if (homeSid) {
    const { rc, parsed, stdout, stderr } = await runOrca(
      ['agent', 'send', 'orca_session_id:' + homeSid, bodyText, '--json'],
      { timeoutMs: 120000 }
    )
    if (rc === 0 && parsed && parsed.ok !== false) {
      const result = parsed.result || parsed
      await updateJob(orca, job.id, {
        status: 'dispatched',
        handle: result.requestId || findFirst(result, 'requestId') || result.id || null,
        surface: 'home-chat',
        botChatId: 'orca_session_id:' + homeSid,
        note: 'normal message to Home chat',
        error: null
      })
      return
    }
    if (rc === 124) {
      await updateJob(orca, job.id, { status: 'failed', error: 'agent send to Home chat timed out (message may have landed)' })
      return
    }
    // Pre-acceptance failure: fall through to the handoff path below.
  }
  const base = [
    'orchestration', 'send',
    '--to', 'bot:' + (job.botId || job.botName || ''),
    '--type', 'handoff',
    '--subject', job.name,
    '--body', bodyText
  ]
  const attempts: { from?: string; note: string }[] = []
  const dispatcher = await ensureDispatcher(orca)
  if (dispatcher) attempts.push({ from: dispatcher, note: 'direct via dispatcher' })
  attempts.push({ note: 'via launching session (fallback)' })
  let lastError = ''
  for (const att of attempts) {
    const args = [...base]
    if (att.from) args.push('--from', att.from)
    args.push('--json')
    const r = await runOrca(args, { timeoutMs: 180000, cleanEnv: !!att.from })
    if (r.rc === 0 && r.parsed && r.parsed.ok !== false) {
      const result = r.parsed.result || r.parsed
      const messageId = result.id || findFirst(result, 'messageId') || dig(result, 'message', 'id')
      await updateJob(orca, job.id, {
        status: 'dispatched',
        handle: messageId || null,
        surface: 'bot-chat',
        note: att.note,
        error: null
      })
      if (!homeSid && job.botId) {
        void learnHome(orca, job.botId, job.botName || '', String(messageId || '')).catch(() => {})
      }
      return
    }
    lastError = orcaError(r.parsed, r.stdout, r.stderr, r.rc)
    const lowered = lastError.toLowerCase()
    if (att.from && r.rc !== 124 && ['from', 'caller', 'identity', 'session', 'handle', 'stale', 'not found', 'no such'].some((k) => lowered.includes(k))) {
      continue
    }
    break
  }
  await updateJob(orca, job.id, { status: 'failed', error: lastError })
}

function attachmentsDir(): string {
  return join(tmpdir(), 'orca-dispatch-attachments')
}

const ATT_MIME_EXT: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' }

/** Chunked uploads: the panel frame caps each message at ~65 KB, so images arrive in pieces. */
const attachmentSessions = new Map<string, { ext: string; partPath: string; nextIndex: number; size: number; createdAt: number }>()

async function attachmentBegin(name: string, type: string): Promise<{ id: string }> {
  const now = Date.now()
  for (const [id, s] of attachmentSessions) if (now - s.createdAt > 10 * 60 * 1000) attachmentSessions.delete(id)
  const ext = ATT_MIME_EXT[String(type || '').trim().toLowerCase()] || (/\.(png|jpe?g|webp|gif)$/i.exec(String(name || ''))?.[1] || '').toLowerCase().replace('jpeg', 'jpg')
  if (!ext) throw new Error('attachment type is not a supported image')
  const dir = attachmentsDir()
  await mkdir(dir, { recursive: true })
  const id = Math.random().toString(16).slice(2, 14) + Math.random().toString(16).slice(2, 8)
  const partPath = join(dir, id + '.part')
  await writeFile(partPath, Buffer.alloc(0))
  attachmentSessions.set(id, { ext, partPath, nextIndex: 0, size: 0, createdAt: now })
  return { id }
}

async function attachmentChunk(id: string, index: number, data: string): Promise<{ ok: boolean; received: number }> {
  const s = attachmentSessions.get(String(id || ''))
  if (!s) throw new Error('unknown attachment upload')
  if (Number(index) !== s.nextIndex) throw new Error('attachment chunks out of order')
  if (typeof data !== 'string' || data.length > 60000) throw new Error('attachment chunk too large')
  const buf = Buffer.from(data, 'base64')
  s.size += buf.length
  if (s.size > 8 * 1024 * 1024) throw new Error('attachment is too large (max 8 MB)')
  await appendFile(s.partPath, buf)
  s.nextIndex++
  return { ok: true, received: s.nextIndex }
}

async function attachmentFinish(id: string): Promise<{ id: string; name: string; path: string; size: number }> {
  const s = attachmentSessions.get(String(id || ''))
  if (!s) throw new Error('unknown attachment upload')
  attachmentSessions.delete(String(id))
  const name = String(id) + '.' + s.ext
  const full = join(attachmentsDir(), name)
  await rename(s.partPath, full)
  return { id: String(id), name, path: full, size: s.size }
}

async function saveAttachments(jobName: string, atts: { name?: string; dataUrl?: string; path?: string }[]): Promise<{ names: string[]; suffix: string }> {
  const dir = attachmentsDir()
  await mkdir(dir, { recursive: true })
  const names: string[] = []
  let suffix = ''
  for (let i = 0; i < atts.length; i++) {
    const att: any = atts[i] || {}
    if (typeof att.path === 'string' && att.path) {
      const full = resolve(att.path)
      if (!full.startsWith(resolve(dir) + sep)) throw new Error('attachment ' + (i + 1) + ' path is outside the attachments folder')
      const st = await stat(full).catch(() => null)
      if (!st || !st.isFile()) throw new Error('attachment ' + (i + 1) + ' file not found')
      if (st.size > 8 * 1024 * 1024) throw new Error('attachment ' + (i + 1) + ' is too large (max 8 MB)')
      names.push(basename(full))
      suffix += '\n\n[Attached image: ' + full + ' — please view it]'
      continue
    }
    const m = /^data:image\/(png|jpeg|webp|gif);base64,(.+)$/s.exec(att.dataUrl || '')
    if (!m) throw new Error('attachment ' + (i + 1) + ' is not a supported image')
    const blob = Buffer.from(m[2], 'base64')
    if (blob.length > 8 * 1024 * 1024) throw new Error('attachment ' + (i + 1) + ' is too large (max 8 MB)')
    const ext = m[1] === 'jpeg' ? 'jpg' : m[1]
    const fname = jobName + '-' + i + '.' + ext
    const full = join(dir, fname)
    await writeFile(full, blob)
    names.push(fname)
    suffix += '\n\n[Attached image: ' + full + ' — please view it]'
  }
  return { names, suffix }
}

async function dispatchSend(orca: OrcaWorkerApi, input: DispatchInput): Promise<{ job: DispatchJob }> {
  const prompt = String(input.prompt || '').trim()
  const mode = String(input.mode || 'worktree').trim().toLowerCase()
  if (!['worktree', 'bot', 'floating'].includes(mode)) throw new Error('unknown mode: ' + mode)
  if (!prompt) throw new Error('prompt is empty')
  if (prompt.length > 8000) throw new Error('prompt too long (max 8000 chars)')
  const rawAtts = (input as any).attachments
  if (rawAtts !== undefined && (!Array.isArray(rawAtts) || rawAtts.length > 4)) {
    throw new Error('attachments must be a list of at most 4 images')
  }

  const projects = mode === 'worktree' || input.projectId ? await fetchProjects() : []
  const projById = new Map(projects.map((p) => [p.id, p]))
  if (mode === 'worktree' && !projById.has(String(input.projectId || ''))) {
    throw new Error('unknown project: ' + input.projectId)
  }
  if (input.projectId && !projById.has(String(input.projectId))) {
    throw new Error('unknown project: ' + input.projectId)
  }
  const existingWid = mode === 'worktree' && typeof input.worktreeId === 'string' ? input.worktreeId.trim() : ''
  if (existingWid) {
    let known: WorktreeT[] | null = null
    try {
      known = await listWorktreeRows(orca)
    } catch {}
    if (known && known.length) {
      const row = known.find((w) => w.id === existingWid)
      if (!row) throw new Error('unknown worktree: ' + existingWid)
      if (row.projectId && input.projectId && row.projectId !== input.projectId) {
        throw new Error('worktree ' + existingWid + ' is not in project ' + input.projectId)
      }
    }
  }

  const baseSlug = slugify(String((input as any).name || '').trim() || prompt.split('\n')[0])
  const now = new Date()
  const stamp = String(now.getMonth() + 1).padStart(2, '0') + String(now.getDate()).padStart(2, '0') + '-' +
    String(now.getHours()).padStart(2, '0') + String(now.getMinutes()).padStart(2, '0') + String(now.getSeconds()).padStart(2, '0')
  const job: DispatchJob = {
    id: Math.random().toString(16).slice(2, 14),
    name: baseSlug + '-' + stamp,
    mode,
    projectId: input.projectId || null,
    projectName: input.projectId ? projById.get(String(input.projectId))?.displayName || null : null,
    botId: null,
    botName: null,
    agent: null,
    modelId: null,
    modelLabel: null,
    effort: null,
    prompt,
    status: 'dispatching',
    createdAt: now.toISOString(),
    worktreeId: existingWid || null,
    handle: null,
    surface: null,
    note: null,
    error: null,
    attachments: [],
    liveState: null,
    liveOutcome: null,
    botChatId: null,
    existingWorktree: !!existingWid
  } as DispatchJob

  let agentPrompt = prompt
  if (Array.isArray(rawAtts) && rawAtts.length) {
    const saved = await saveAttachments(job.name, rawAtts)
    job.attachments = saved.names
    agentPrompt = prompt + saved.suffix
  }

  let botBody = ''
  if (mode === 'bot') {
    const bots = await fetchBots()
    const ref = String(input.botId || input.botName || '')
    const bot = bots.find((b) => ref && (b.id === ref || b.name === ref))
    if (!bot) throw new Error('unknown bot: ' + ref)
    if (bot.paused) throw new Error('bot is paused: ' + bot.name)
    job.botId = bot.id
    job.botName = bot.name
    job.agent = bot.agent
    // Project context is opt-in: only an explicit projectId from the panel is attached.
    botBody = botDispatchBody(agentPrompt, job.projectName, input.projectId)
  } else {
    const agents = await fetchAgents()
    const agentIds = agents.map((a) => a.id)
    let agent = String(input.agent || '').trim()
    if (!agent) agent = (agents.find((a) => a.default) || agents[0] || {}).id || ''
    if (!agentIds.includes(agent)) throw new Error('unknown agent: ' + agent)
    job.agent = agent
    const modelId = String(input.modelId || '').trim()
    const effort = String(input.effort || 'default').trim().toLowerCase()
    if (modelId) {
      const catalog = await fetchModels(agent)
      const model = catalog.find((m) => m.id === modelId)
      if (!model) throw new Error('unknown model for ' + agent + ': ' + modelId)
      if (effort !== 'default' && !model.efforts.some((e) => e.value === effort)) {
        throw new Error('effort ' + effort + ' not available for model ' + modelId)
      }
      job.modelId = modelId
      job.modelLabel = model.label
      job.effort = effort !== 'default' ? effort : null
    } else if (effort !== 'default') {
      throw new Error('pick a model to set reasoning effort')
    }
  }

  const jobs = await listJobs(orca)
  jobs.push(job)
  await saveJobs(orca)
  publishJobs(orca, jobs)

  void (async () => {
    try {
      if (mode === 'worktree') await doWorktree(orca, job, agentPrompt)
      else if (mode === 'floating') await doFloating(orca, job, agentPrompt)
      else await doBot(orca, job, botBody)
    } catch (e) {
      await updateJob(orca, job.id, { status: 'failed', error: String((e as any)?.message || e).slice(0, 500) })
    }
  })()
  return { job: { ...job } }
}

/* ---------------- worktrees, open, follow-up, delete ---------------- */

/** Worktrees the panel can target, from Orca's workspace list (falling back to the CLI). */
async function listWorktreeRows(orca: OrcaWorkerApi): Promise<WorktreeT[]> {
  if (orca.host.has('workspace.list')) {
    try {
      const res: AnyRec = await orca.host.call('workspace.list', { includeStatus: true })
      const rows: AnyRec[] = (Array.isArray(res?.workspaces) ? res.workspaces : []).filter(
        (w) => w?.id && (w.kind === 'worktree' || typeof w.kind !== 'string')
      )
      if (rows.length) {
        return rows.map((w) => ({
          id: String(w.id),
          name: String(w.name || w.branch || w.path || w.id),
          projectId: w.projectId ? String(w.projectId) : null,
          branch: w.branch ? String(w.branch).replace(/^refs\/heads\//, '') : null,
          path: w.path ? String(w.path) : null
        }))
      }
    } catch {}
  }
  const { rc, parsed, stdout, stderr } = await runOrca(['worktree', 'list', '--json'], { timeoutMs: 60000 })
  if (rc !== 0 || !parsed) throw new Error('orca worktree list failed: ' + (stderr || stdout || rc))
  const rows: AnyRec[] = dig(parsed, 'result', 'worktrees') || []
  return rows
    .filter((w) => w?.id && !w.isArchived)
    .map((w) => ({
      id: String(w.id),
      name: String(w.displayName || (w.branch ? String(w.branch).replace(/^refs\/heads\//, '') : '') || w.path || w.id),
      projectId: w.projectId ? String(w.projectId) : null,
      branch: w.branch ? String(w.branch).replace(/^refs\/heads\//, '') : null,
      path: w.path ? String(w.path) : null,
      isMain: !!w.isMainWorktree
    }))
}

async function activeBotChat(botName: string): Promise<string | null> {
  const { rc, parsed } = await runOrca(['bot', 'chats', '--bot', botName, '--json'], { timeoutMs: 60000 })
  if (rc !== 0 || !parsed) return null
  const chats: AnyRec[] = (dig(parsed, 'result', 'chats') || []).filter((c: AnyRec) => c?.id && !c.closed)
  const home = chats.find((c) => c.home) || chats[0]
  return home ? String(home.id) : null
}

/** Open any dispatched job: its worktree, floating chat, or bot chat. */
async function openJob(orca: OrcaWorkerApi, input: { id?: string; worktreeId?: string }): Promise<{ ok: boolean }> {
  const jobs = await listJobs(orca)
  const job = input?.id ? jobs.find((j) => j.id === String(input.id)) : undefined
  if (input?.id && !job) throw new Error('unknown job: ' + input.id)
  const mode = job ? job.mode : input?.worktreeId ? 'worktree' : ''
  if (mode === 'worktree') {
    const wid = job?.worktreeId || input?.worktreeId
    if (!wid) throw new Error('this job has no worktree to open')
    const { rc, parsed, stdout, stderr } = await runOrca(['worktree', 'activate', '--worktree', 'id:' + wid, '--json'], {
      timeoutMs: 120000
    })
    if (rc !== 0 || !parsed || parsed.ok === false) throw new Error(orcaError(parsed, stdout, stderr, rc))
    return { ok: true }
  }
  if (mode === 'floating') {
    const handle = job?.handle || ''
    if (handle.startsWith('term_')) {
      const { rc, parsed } = await runOrca(['terminal', 'switch', '--terminal', handle, '--json'], { timeoutMs: 60000 })
      if (rc === 0 && parsed && parsed.ok !== false) return { ok: true }
    }
    if (orca.host.has('commands.run')) {
      try {
        await orca.host.call('commands.run', { action: 'floatingWorkspace.maximize' })
        return { ok: true }
      } catch {}
    }
    const { rc, parsed, stdout, stderr } = await runOrca(
      ['worktree', 'activate', '--worktree', 'id:global-floating-terminal', '--json'],
      { timeoutMs: 120000 }
    )
    if (rc !== 0 || !parsed || parsed.ok === false) throw new Error(orcaError(parsed, stdout, stderr, rc))
    return { ok: true }
  }
  if (mode === 'bot') {
    let botName = job?.botName || ''
    if (!botName && job?.botId) {
      try {
        botName = (await fetchBots()).find((b) => b.id === job.botId)?.name || ''
      } catch {}
    }
    let chatId = job?.botChatId || null
    if (!chatId && job?.botId) {
      const homeSid = await botHomeSession(orca, job.botId, botName).catch(() => null)
      if (homeSid) chatId = 'orca_session_id:' + homeSid
    }
    if (!chatId && botName) chatId = await activeBotChat(botName)
    if (!chatId) throw new Error('no open chat found for ' + (botName || 'this bot'))
    if (job && job.botChatId !== chatId) await updateJob(orca, job.id, { botChatId: chatId })
    const args = ['bot', 'chats', 'open', chatId]
    if (botName) args.push('--bot', botName)
    args.push('--focus', '--json')
    const { rc, parsed, stdout, stderr } = await runOrca(args, { timeoutMs: 60000 })
    if (rc !== 0 || !parsed || parsed.ok === false) throw new Error(orcaError(parsed, stdout, stderr, rc))
    return { ok: true }
  }
  throw new Error('this job has nothing to open')
}

async function botFollowup(orca: OrcaWorkerApi, job: DispatchJob, text: string): Promise<string> {
  const botName = job.botName || ''
  const homeSid = job.botId ? await botHomeSession(orca, job.botId, botName).catch(() => null) : null
  const chatId = job.botChatId || (homeSid ? 'orca_session_id:' + homeSid : '')
  if (chatId) {
    const sid = chatId.replace(/^chat:/, '').replace(/^orca_session_id:/, '')
    const r = await runOrca(['agent', 'send', 'orca_session_id:' + sid, text, '--json'], { timeoutMs: 120000 })
    if (r.rc === 0 && r.parsed && r.parsed.ok !== false) {
      if (homeSid && job.botChatId !== chatId) await updateJob(orca, job.id, { botChatId: chatId })
      return 'bot chat'
    }
    if (r.rc === 124) throw new Error('follow-up to the bot chat timed out (the message may have landed)')
  }
  const attempts: { from?: string; note: string }[] = []
  const dispatcher = await ensureDispatcher(orca)
  if (dispatcher) attempts.push({ from: dispatcher, note: 'bot via dispatcher' })
  attempts.push({ note: 'bot via launching session' })
  let lastError = ''
  for (const att of attempts) {
    const args = [
      'orchestration', 'send',
      '--to', 'bot:' + (job.botId || botName),
      '--type', 'handoff',
      '--subject', job.name || 'Follow-up',
      '--body', text
    ]
    if (att.from) args.push('--from', att.from)
    args.push('--json')
    const r = await runOrca(args, { timeoutMs: 180000, cleanEnv: !!att.from })
    if (r.rc === 0 && r.parsed && r.parsed.ok !== false) return att.note
    lastError = orcaError(r.parsed, r.stdout, r.stderr, r.rc)
    if (att.from && r.rc !== 124) continue
    break
  }
  throw new Error(lastError || 'the bot did not accept the follow-up')
}

/** Sends a follow-up into the dispatched job's chat session, terminal or bot chat. */
async function followupJob(orca: OrcaWorkerApi, input: { id: string; text: string }): Promise<{ ok: boolean; via: string }> {
  const text = String(input?.text || '').trim()
  if (!text) throw new Error('follow-up message is empty')
  if (text.length > 4000) throw new Error('follow-up message is too long (max 4000 chars)')
  const job = (await listJobs(orca)).find((j) => j.id === String(input?.id || ''))
  if (!job) throw new Error('unknown job: ' + input?.id)
  if (job.mode === 'bot') return { ok: true, via: await botFollowup(orca, job, text) }
  const handle = job.handle || ''
  const wid = job.worktreeId || ''
  if (wid && !handle.startsWith('term_')) {
    const { rc, parsed } = await runOrca(['agent', 'list', '--worktree', 'id:' + wid, '--json'], { timeoutMs: 60000 })
    if (rc === 0 && parsed) {
      const rows: AnyRec[] = (dig(parsed, 'result', 'agents') || []).filter((a: AnyRec) => a?.orcaSessionId)
      const bare = handle.replace(/^orca_session_id:/, '')
      const row =
        rows.find((a) => a.orcaSessionId === bare || 'orca_session_id:' + a.orcaSessionId === handle) ||
        rows.find((a) => a.kind === 'chat') ||
        rows[0]
      if (row) {
        const r = await runOrca(['agent', 'send', 'orca_session_id:' + row.orcaSessionId, text, '--json'], { timeoutMs: 120000 })
        if (r.rc === 0 && r.parsed && r.parsed.ok !== false) return { ok: true, via: 'chat session' }
        if (r.rc === 124) throw new Error('follow-up timed out (the message may have landed)')
      }
    }
  }
  if (handle) {
    const r = await runOrca(
      ['orchestration', 'send', '--to', handle, '--type', 'handoff', '--subject', job.name || 'Follow-up', '--body', text, '--json'],
      { timeoutMs: 120000 }
    )
    if (r.rc === 0 && r.parsed && r.parsed.ok !== false) return { ok: true, via: 'terminal handoff' }
    throw new Error(orcaError(r.parsed, r.stdout, r.stderr, r.rc))
  }
  throw new Error('no chat or terminal found for this job')
}

async function deleteJobs(orca: OrcaWorkerApi, input: { id?: string; mode?: 'failed' | 'all' }): Promise<{ jobs: DispatchJob[]; removed: number }> {
  const jobs = await listJobs(orca)
  let next: DispatchJob[]
  if (input?.id) {
    const id = String(input.id)
    next = jobs.filter((j) => j.id !== id)
    if (next.length === jobs.length) throw new Error('unknown job: ' + id)
  } else if (input?.mode === 'failed') {
    next = jobs.filter((j) => j.status !== 'failed')
  } else if (input?.mode === 'all') {
    next = []
  } else {
    throw new Error('jobs.delete needs an id or a mode (failed or all)')
  }
  const removed = jobs.length - next.length
  jobsCache = next
  await saveJobs(orca)
  publishJobs(orca, next)
  await updateStatusBar(orca)
  return { jobs: next, removed }
}

/* ---------------- classifier routing ---------------- */

let routeCatalogCache: { ts: number; opts: { value: string; label: string; desc: string; icon: string | null }[] } = { ts: 0, opts: [] }
const routeCache = new Map<string, { ts: number; out: any }>()

async function loadRouteExamples(orca: OrcaWorkerApi): Promise<{ text: string; targetValue: string }[]> {
  try {
    const v = await orca.storage.get('routeExamples')
    return Array.isArray(v) ? (v as any) : []
  } catch {
    return []
  }
}

async function readmeDesc(path: string | undefined): Promise<string> {
  if (!path) return ''
  if (readmeCache.has(path)) return readmeCache.get(path)!
  let text = ''
  for (const name of ['README.md', 'readme.md', 'README']) {
    try {
      text = await readFile(join(path, name), 'utf-8')
      break
    } catch {}
  }
  const lines: string[] = []
  for (const line of text.split('\n')) {
    const s = line.replace(/!\[.*?\]\(.*?\)/g, '').replace(/\[([^\]]+)\]\(.*?\)/g, '$1').trim().replace(/^[#>*`_~-]+/, '').trim()
    if (s && !s.startsWith('<')) lines.push(s)
    if (lines.join(' ').length > 300) break
  }
  const desc = lines.join(' ').slice(0, 300)
  readmeCache.set(path, desc)
  return desc
}

async function routeCatalog(): Promise<{ value: string; label: string; desc: string; icon: string | null }[]> {
  const now = Date.now()
  if (routeCatalogCache.opts.length && now - routeCatalogCache.ts < 60000) return routeCatalogCache.opts
  const repos: Record<string, string> = {}
  try {
    const { parsed } = await runOrca(['repo', 'list', '--json'], { timeoutMs: 60000 })
    for (const r of dig(parsed, 'result', 'repos') || []) {
      if (r?.id && r?.path) repos[r.id] = r.path
    }
  } catch {}
  const opts: { value: string; label: string; desc: string; icon: string | null }[] = []
  for (const p of await fetchProjects()) {
    let path: string | undefined
    for (const rid of (p as any).sourceRepoIds || []) {
      if (repos[rid]) { path = repos[rid]; break }
    }
    opts.push({
      value: 'project:' + p.id,
      label: p.displayName,
      desc: (await readmeDesc(path)) || p.displayName,
      icon: p.icon || null
    })
  }
  for (const b of await fetchBots()) {
    if (b.paused) continue
    opts.push({ value: 'bot:' + b.id, label: b.name, desc: (b.specialty || b.name).slice(0, 300), icon: b.icon || null })
  }
  opts.push({ value: 'floating', label: 'Floating window', desc: "General chat in Orca's floating workspace, no project or bot", icon: null })
  routeCatalogCache = { ts: now, opts }
  return opts
}

async function routeState(orca: OrcaWorkerApi, text: string, hasAttachments: boolean, opts: { value: string; label: string; desc: string }[]): Promise<string> {
  const lines = ['Dispatch this task in Orca Dispatch. Pick the single best target.', 'Targets (value = label — what it is for):']
  for (const o of opts) lines.push('- ' + o.value + ' = ' + o.label + ' — ' + o.desc)
  const examples = await loadRouteExamples(orca)
  if (examples.length) {
    lines.push('Past routing examples (user-corrected):')
    for (const e of examples.slice(-12)) lines.push('- ' + JSON.stringify(String(e.text || '').slice(0, 120)) + ' -> ' + e.targetValue)
  }
  lines.push('Task: ' + text)
  if (hasAttachments) lines.push('(The task includes attached image(s).)')
  return lines.join('\n')
}

function labelPattern(lab: string): string {
  return lab.split(/[\s-]+/).filter(Boolean).map((w) => w.replace(/\.+$/, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\.?').join('[\\s-]+')
}

function cleanPrompt(text: string, opts: { label: string }[]): string {
  let t = text.trim()
  const labels = [...new Set(opts.map((o) => o.label))].sort((a, b) => b.length - a.length)
  for (const lab of labels) {
    const L = labelPattern(lab)
    const tries: [RegExp, string][] = [
      // "say hi to Mr Eggbot" -> "hi"
      [new RegExp('^(?:say|tell|ask)\\s+(hi|hello|hey)\\s+to\\s+(?:the\\s+)?' + L + '\\b[\\s,.:\\-—]*', 'i'), '$1'],
      // "ask Pocket Log to log my lunch" -> "log my lunch"
      [new RegExp('^(?:ask|tell|say|send|give|route|dispatch|forward|post|file)\\s+(?:to\\s+)?(?:the\\s+)?' + L + '\\s+to\\s+', 'i'), ''],
      // "dispatch this in handshook: fix login" -> "fix login"
      [new RegExp('^(?:dispatch|route|send|run|do)\\s+(?:this\\s+)?(?:task\\s+|thing\\s+)?(?:in|into|to)\\s+(?:the\\s+)?' + L + '\\b[\\s,.:\\-—]*', 'i'), ''],
      // "in handshook, fix login" -> "fix login"
      [new RegExp('^in\\s+(?:the\\s+)?' + L + '\\b[\\s,.:\\-—]*', 'i'), ''],
      // "send to Pocket Log: ..." / "Pocket Log: ..." / "Eggbot, do X"
      [new RegExp('^(?:send|route|dispatch|give|file|log|post|ask|tell)\\s+(?:to\\s+)?' + L + '\\s*[:\\-—]\\s*', 'i'), ''],
      [new RegExp('^' + L + '\\s*[:\\-—]\\s*', 'i'), ''],
      [new RegExp('^' + L + '\\s*,\\s*', 'i'), '']
    ]
    for (const [pat, rep] of tries) {
      const cleaned = t.replace(pat, rep)
      if (cleaned !== t && cleaned.trim()) return cleaned.trim()
    }
  }
  return t
}

async function fetchJson(url: string, payload: unknown, headers: Record<string, string>, timeoutMs = 2500): Promise<any> {
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), timeoutMs)
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(payload),
      signal: ctl.signal
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error('HTTP ' + res.status + ': ' + String((data as any)?.error?.message || (data as any)?.error || '').slice(0, 200))
    return data
  } finally {
    clearTimeout(timer)
  }
}

async function classifyJev(text: string, hasAtt: boolean, opts: { value: string; label: string; desc: string }[], orca: OrcaWorkerApi, cfg: RouterConfig): Promise<{ choice: string; confidence: number; model?: string; cleanedPrompt?: string } | null> {
  const key = cfg.key
  if (!key) throw new Error('missing API key for provider jev')
  const base = cfg.baseUrl || PROVIDER_DEFAULTS.jev.base
  const criteria: Record<string, string> = {}
  for (const o of opts) criteria[o.value] = (o.label + ' — ' + o.desc).slice(0, 300)
  const data = await fetchJson(base + '/v1/systemone', {
    model: cfg.model || 'jev-1.14.0',
    state: await routeState(orca, text, hasAtt, opts),
    questions: {
      route: {
        type: 'choice',
        instructions: 'Which single target should receive this task? Projects are for code changes in a repo worktree; bots are named assistants for their specialty (status, logging, social, job search); Floating window is a general chat with no project or bot.',
        criteria
      }
    }
  }, { Authorization: 'Bearer ' + key }, cfg.timeoutMs)
  const ans = (data?.answers || {}).route || {}
  if (!criteria[ans.choice]) throw new Error('invalid choice from provider')
  const conf = ans.confidence ?? (ans.probabilities || {})[ans.choice] ?? 0
  return { choice: ans.choice, confidence: Number(conf), model: data.model || cfg.model }
}

async function classifyOpenAI(text: string, hasAtt: boolean, opts: { value: string; label: string; desc: string }[], orca: OrcaWorkerApi, cfg: RouterConfig): Promise<{ choice: string; confidence: number; model?: string; cleanedPrompt?: string } | null> {
  const provider = cfg.provider
  const base = cfg.baseUrl || PROVIDER_DEFAULTS[provider]?.base || ''
  const key = cfg.key
  const model = cfg.model
  if (!base || !model) throw new Error('missing model or base URL for provider ' + provider)
  if (!key) throw new Error('missing API key for provider ' + provider)
  const values = opts.map((o) => o.value)
  const payload: AnyRec = {
    model,
    messages: [
      { role: 'system', content: 'You route tasks to exactly one target and clean the instruction. Reply with JSON only: {"target":"<one of the listed values>","confidence":0..1,"cleanedPrompt":"<task text with only the routing/addressing preamble removed; keep all other wording verbatim; a greeting addressed to the target becomes just the greeting, e.g. say hi to Mr Eggbot -> hi; ask Pocket Log to log my lunch -> log my lunch; dispatch a floating session to plan my day -> plan my day>"}. Never add content that was not implied by the original.' },
      { role: 'user', content: await routeState(orca, text, hasAtt, opts) }
    ],
    temperature: 0
  }
  const headers = { Authorization: 'Bearer ' + key }
  let data: any
  try {
    data = await fetchJson(base + '/chat/completions', { ...payload, response_format: { type: 'json_object' } }, headers, cfg.timeoutMs)
  } catch {
    data = await fetchJson(base + '/chat/completions', payload, headers, cfg.timeoutMs)
  }
  const content = dig(data, 'choices', 0, 'message', 'content')
  if (typeof content !== 'string') throw new Error('no completion content')
  const cleaned = content.trim().replace(/^```(?:json)?|```$/gm, '').trim()
  const parsed = JSON.parse(cleaned)
  if (!values.includes(parsed.target)) throw new Error('invalid choice from provider')
  const conf = parseFloat(parsed.confidence)
  const cp = typeof parsed.cleanedPrompt === 'string' ? parsed.cleanedPrompt.trim() : ''
  return { choice: parsed.target, confidence: Number.isFinite(conf) ? Math.min(1, Math.max(0, conf)) : 0, model, cleanedPrompt: cp || undefined }
}

async function cleanupPromptLLM(text: string, targetLabel: string, ccfg: CleanupConfig, timeoutMs: number): Promise<string | null> {
  try {
    const base = ccfg.baseUrl || PROVIDER_DEFAULTS[ccfg.provider]?.base || ''
    if (!base || !ccfg.model || !ccfg.key) return null
    const payload: AnyRec = {
      model: ccfg.model,
      messages: [
        { role: 'system', content: 'You clean a task instruction that was routed to a target. Reply with JSON only: {"cleanedPrompt":"<the task text with only the routing/addressing preamble removed; keep all other wording verbatim; a greeting addressed to the target becomes just the greeting, e.g. say hi to Mr Eggbot -> hi; ask Pocket Log to log my lunch -> log my lunch; dispatch a floating session to plan my day -> plan my day>"}. The target name is context only, not part of the task unless the task is about it. Never add content that was not implied by the original.' },
        { role: 'user', content: 'Routed to: ' + targetLabel + '\nInstruction: ' + text }
      ],
      temperature: 0
    }
    const headers = { Authorization: 'Bearer ' + ccfg.key }
    let data: any
    try {
      data = await fetchJson(base + '/chat/completions', { ...payload, response_format: { type: 'json_object' } }, headers, timeoutMs)
    } catch {
      data = await fetchJson(base + '/chat/completions', payload, headers, timeoutMs)
    }
    const content = dig(data, 'choices', 0, 'message', 'content')
    if (typeof content !== 'string' || !content.trim()) return null
    const raw = content.trim().replace(/^```(?:json)?|```$/gm, '').trim()
    try {
      const parsed = JSON.parse(raw)
      const cp = typeof parsed?.cleanedPrompt === 'string' ? parsed.cleanedPrompt.trim() : ''
      return cp || null
    } catch {
      return raw.replace(/^"|"$/g, '').trim() || null
    }
  } catch {
    return null
  }
}

function rewriteOk(original: string, cleaned: unknown): boolean {
  if (typeof cleaned !== 'string') return false
  const c = cleaned.trim()
  if (!c || c.length > original.trim().length + 30) return false
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9\s]/g, ' ')
  const greetings = ['hi', 'hello', 'hey', 'say hi', 'say hello', 'say hey']
  if (greetings.includes(norm(c).trim().replace(/\s+/g, ' '))) return true
  const origTokens = new Set(norm(original).split(/\s+/).filter(Boolean))
  const toks = norm(c).split(/\s+/).filter(Boolean)
  if (!toks.length) return false
  const hits = toks.filter((t) => origTokens.has(t)).length
  return hits / toks.length >= 0.5
}

async function classifyRoute(orca: OrcaWorkerApi, text: string, hasAtt: boolean): Promise<any> {
  const cfg = await routerConfig(orca)
  const cleanupCfg = await cleanupConfig(orca)
  const provider = cfg.provider
  const baseOut: any = { targetValue: null, suggestedValue: null, label: null, icon: null, confidence: 0, cleanedPrompt: text, provider }
  if (provider === 'off' || !text.trim()) {
    baseOut.reason = 'off'
    return baseOut
  }
  const examples = await loadRouteExamples(orca)
  const cacheKey = [provider, cfg.model, cleanupCfg.provider, cleanupCfg.model, cfg.threshold, text, String(hasAtt), examples.length].join('|')
  const hit = routeCache.get(cacheKey)
  if (hit && Date.now() - hit.ts < 300000) return hit.out
  const opts = await routeCatalog()
  let result: { choice: string; confidence: number; model?: string; cleanedPrompt?: string } | null = null
  let err = ''
  try {
    if (provider === 'jev') result = await classifyJev(text, hasAtt, opts, orca, cfg)
    else if (['openai', 'openrouter', 'ollama'].includes(provider)) result = await classifyOpenAI(text, hasAtt, opts, orca, cfg)
    else err = 'unknown provider ' + provider
  } catch (e: any) {
    err = String(e?.message || e)
  }
  if (!result) {
    baseOut.reason = 'unavailable'
    baseOut.detail = err.slice(0, 160)
    return baseOut
  }
  const opt = opts.find((o) => o.value === result.choice)
  const conf = Math.round(result.confidence * 1000) / 1000
  let cleanedPrompt = cleanPrompt(text, opts)
  if (rewriteOk(text, result.cleanedPrompt)) {
    cleanedPrompt = String(result.cleanedPrompt).trim()
  } else if (
    // Jev only routes; an LLM router already cleans in the same call, so a
    // separately configured cleanup LLM is only used with Jev.
    provider === 'jev' &&
    ['openai', 'openrouter', 'ollama'].includes(cleanupCfg.provider)
  ) {
    const llmCleaned = await cleanupPromptLLM(text, opt ? opt.label : result.choice, cleanupCfg, cfg.timeoutMs)
    if (rewriteOk(text, llmCleaned)) cleanedPrompt = String(llmCleaned).trim()
  }
  const out: any = {
    targetValue: conf >= cfg.threshold ? result.choice : null,
    suggestedValue: result.choice,
    label: opt ? opt.label : result.choice,
    icon: opt ? opt.icon : null,
    confidence: conf,
    cleanedPrompt,
    provider,
    model: result.model || cfg.model
  }
  if (conf < cfg.threshold) out.reason = 'low_confidence'
  routeCache.set(cacheKey, { ts: Date.now(), out })
  return out
}

export default function activate(orca: OrcaWorkerApi): void {
  // Fresh process state: re-read jobs from storage and reset live-status bookkeeping.
  jobsCache = null
  statusBarKey = ''
  notifiedStates.clear()
  lastReconcileAt = 0

  // Ctrl+E / Ctrl+Shift+E rotate the panel's target without opening it.
  orca.commands.register('dispatch.cycleNext', async () => {
    orca.panels.post('target.cycle', { dir: 1 })
    return 'Next dispatch target'
  })
  orca.commands.register('dispatch.cyclePrev', async () => {
    orca.panels.post('target.cycle', { dir: -1 })
    return 'Previous dispatch target'
  })

  // Live status for dispatched jobs, straight from Orca's agent events.
  orca.events.on('agent.status.changed', async (payload) => {
    try {
      const job = jobForStatusEvent(await listJobs(orca), payload as AnyRec)
      if (!job) return
      const state = mapLiveState(payload?.mainAgent?.state || payload?.state)
      if (!state) return
      const outcome = payload?.mainAgent?.outcome ?? null
      await setJobLive(orca, job, state, outcome)
    } catch (e: any) {
      orca.log('agent.status.changed: ' + String(e?.message || e))
    }
  })

  orca.panels.handle('targets.get', async () => {
    const [projects, bots] = await Promise.all([fetchProjects(), fetchBots()])
    return { projects, bots }
  })

  orca.panels.handle('agents.get', async () => ({ agents: await fetchAgents() }))

  orca.panels.handle('models.get', async ({ agent }: { agent: string }) => ({ models: await fetchModels(agent) }))

  orca.panels.handle('jobs.get', async () => {
    try {
      await reconcileLiveStatus(orca)
    } catch {}
    return { jobs: await listJobs(orca) }
  })

  orca.panels.handle('worktrees.get', async () => {
    let worktrees: WorktreeT[] = []
    try {
      worktrees = await listWorktreeRows(orca)
    } catch {}
    let currentWorkspaceId: string | null = null
    if (orca.host.has('workspace.readContext')) {
      try {
        const ctx: AnyRec | null = await orca.host.call('workspace.readContext')
        currentWorkspaceId = ctx?.workspaceId ? String(ctx.workspaceId) : null
      } catch {}
    }
    return { worktrees, currentWorkspaceId }
  })

  orca.panels.handle('dispatch.send', async (input: DispatchInput) => dispatchSend(orca, input))

  orca.panels.handle('job.open', async (input: { id?: string; worktreeId?: string }) => openJob(orca, input))

  orca.panels.handle('job.followup', async (input: { id: string; text: string }) => followupJob(orca, input))

  orca.panels.handle('jobs.delete', async (input: { id?: string; mode?: 'failed' | 'all' }) => deleteJobs(orca, input))

  orca.panels.handle('dispatch.send', async (input: DispatchInput) => dispatchSend(orca, input))

  orca.panels.handle('attachment.begin', async ({ name, type }: { name: string; type: string }) => attachmentBegin(name, type))
  orca.panels.handle('attachment.chunk', async ({ id, index, data }: { id: string; index: number; data: string }) => attachmentChunk(id, index, data))
  orca.panels.handle('attachment.finish', async ({ id }: { id: string }) => attachmentFinish(id))

  orca.panels.handle('route.classify', async ({ text, hasAttachments }: { text: string; hasAttachments?: boolean }) => {
    const t = String(text || '').trim().slice(0, 4000)
    if (t.length < 3) return { targetValue: null, suggestedValue: null, confidence: 0, reason: 'too_short' }
    return classifyRoute(orca, t, !!hasAttachments)
  })

  orca.panels.handle('route.correct', async (input: { text: string; targetValue: string; classifiedValue?: string | null }) => {
    const text = String(input.text || '').trim().slice(0, 400)
    const target = String(input.targetValue || '')
    if (!text || !target) throw new Error('text and targetValue are required')
    const opts = await routeCatalog()
    if (!opts.some((o) => o.value === target)) throw new Error('unknown target: ' + target)
    const examples = (await loadRouteExamples(orca)).filter((e: any) => !(e.text === text && e.targetValue === target))
    examples.push({ text, targetValue: target })
    try {
      await orca.storage.set('routeExamples', examples.slice(-50))
    } catch {}
    return { ok: true }
  })

  orca.panels.handle('router.config.get', async () => routerSummary(await routerConfig(orca), await cleanupConfig(orca)))

  orca.panels.handle('router.config.set', async (input: any) => {
    const allowed = ['jev', 'openai', 'openrouter', 'ollama', 'off']
    if (input?.provider !== undefined) {
      if (!allowed.includes(String(input.provider))) throw new Error('unknown provider: ' + input.provider)
      await orca.settings.set('routerProvider', String(input.provider))
    }
    if (input?.model !== undefined) await orca.settings.set('routerModel', String(input.model).slice(0, 120))
    if (input?.baseUrl !== undefined) await orca.settings.set('routerBaseUrl', String(input.baseUrl).slice(0, 300))
    if (input?.cleanupProvider !== undefined) {
      if (!CLEANUP_PROVIDERS.includes(String(input.cleanupProvider))) throw new Error('unknown cleanup provider: ' + input.cleanupProvider)
      await orca.settings.set('cleanupProvider', String(input.cleanupProvider))
    }
    if (input?.cleanupModel !== undefined) await orca.settings.set('cleanupModel', String(input.cleanupModel).slice(0, 120))
    if (input?.cleanupBaseUrl !== undefined) await orca.settings.set('cleanupBaseUrl', String(input.cleanupBaseUrl).slice(0, 300))
    if (input?.threshold !== undefined) {
      const n = parseFloat(input.threshold)
      if (!Number.isFinite(n)) throw new Error('threshold must be a number')
      await orca.settings.set('routerMinConfidence', Math.min(1, Math.max(0, n)))
    }
    if (input?.timeoutSec !== undefined) {
      const n = parseFloat(input.timeoutSec)
      if (!Number.isFinite(n)) throw new Error('timeoutSec must be a number')
      await orca.settings.set('routerTimeoutSec', Math.min(10, Math.max(0.5, n)))
    }
    if (input?.apiKey === null) await orca.secrets.delete('routerApiKey')
    else if (typeof input?.apiKey === 'string' && input.apiKey) await orca.secrets.set('routerApiKey', input.apiKey)
    if (input?.cleanupApiKey === null) await orca.secrets.delete('cleanupApiKey')
    else if (typeof input?.cleanupApiKey === 'string' && input.cleanupApiKey) await orca.secrets.set('cleanupApiKey', input.cleanupApiKey)
    routeCache.clear()
    return routerSummary(await routerConfig(orca), await cleanupConfig(orca))
  })

  orca.panels.handle('workspace.open', async ({ worktreeId }: { worktreeId: string }) => openJob(orca, { worktreeId }))

  // Live status on startup: status bar first, then mirror workspaces/agents Orca already knows.
  void updateStatusBar(orca).catch(() => {})
  void reconcileLiveStatus(orca, true).catch(() => {})
}
