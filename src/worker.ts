// Dispatcher worker: all dispatch logic, running locally inside Orca.
// No external server: shells out to the Orca CLI (the same commands the old
// standalone Python server used) and calls Jev / OpenAI-compatible
// classifiers over HTTPS when configured. State lives in plugin storage.
import { appendFile, lstat, mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import type { HostResult } from 'orca/host'
import type { OrcaWorkerApi } from 'orca/worker'
import { captureOrcaCli, jsonRecord, resultFrom, serverKey, type OrcaCli, type OrcaInvocation, type OrcaOptions, type OrcaReply, type OrcaServer } from './orca-cli'
import type { AddressEdit, AgentT, BotT, DispatchInput, DispatchJob, LiveStateT, ModelT, ProjectT, RoutingConfigSummary, WorktreeT } from './protocol'
import { clearRoutingKey, loadRoutingConfig, routingSummary, saveRoutingConfig, type ModelConfig } from './routing-config'

type AnyRec = Record<string, any>

const MAX_PROMPT_LENGTH = 8000
const ROUTE_PREVIEW_LENGTH = 4000
const FLOATING_WORKSPACE_ID = 'global-floating-terminal'

function dig(obj: any, ...path: (string | number)[]): any {
  let cur = obj
  for (const k of path) {
    if (cur === null || typeof cur !== 'object') return undefined
    cur = cur[k as any]
  }
  return cur
}

function slugify(text: string, fallback = 'task'): string {
  const s = String(text || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/g, '')
  return s || fallback
}

function orcaError(parsed: any, out: string, err: string, rc: number): string {
  const m = dig(parsed, 'error', 'message') || dig(parsed, 'result', 'error') || err || out || 'orca exited ' + rc
  return String(m).slice(0, 500)
}

function worktreeIdFrom(result?: AnyRec): string | undefined {
  const ids = [result?.worktree?.id, result?.worktreeId, result?.launch?.worktreeId]
  if (typeof result?.id === 'string' && result.id.includes('::')) ids.push(result.id)
  return ids.find((id) => typeof id === 'string' && id.trim())
}

const SESSION_ADDRESS_PREFIX = 'orca_session_id:'

function sessionAddress(id: unknown): string | null {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{8,128}$/.test(id) ? SESSION_ADDRESS_PREFIX + id : null
}

function recordedSessionAddress(value: unknown): string | null {
  if (typeof value !== 'string' || !value.startsWith(SESSION_ADDRESS_PREFIX)) return null
  return sessionAddress(value.slice(SESSION_ADDRESS_PREFIX.length))
}

function terminalHandle(value: unknown): string | null {
  return typeof value === 'string' && /^term_[A-Za-z0-9_-]+$/.test(value) ? value : null
}

function structuredLaunchAddress(handle: unknown): string | null {
  if (typeof handle !== 'string') return null
  // Older jobs stored the launch handle, which can be a tab ID embedding the session ID.
  const tabSession = /^(?:structured-agent-session-|agent-session:)([A-Za-z0-9_-]{8,128})$/.exec(handle)
  if (tabSession) return sessionAddress(tabSession[1])
  if (/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(handle)) return sessionAddress(handle)
  return recordedSessionAddress(handle)
}

function launchRecipientFrom(result: AnyRec): Pick<DispatchJob, 'handle' | 'surface'> {
  const outcome = result.launch?.outcome ?? result.outcome
  if (outcome?.kind === 'structured') {
    return { surface: 'structured', handle: sessionAddress(outcome.sessionId) || structuredLaunchAddress(outcome.handle) }
  }
  if (outcome?.kind === 'terminal') {
    return { surface: 'terminal', handle: terminalHandle(outcome.handle) }
  }
  // Pre-outcome worktree creation returned this dedicated field for a terminal agent.
  const handle = outcome == null ? terminalHandle(result.agentTerminalHandle) : null
  return { surface: handle ? 'terminal' : null, handle }
}

/* ---------------- CLI mutation receipts and recovery ---------------- */

type Mutation = 'create' | 'launch' | 'chat' | 'handoff'
type MutationReply = { status: 'confirmed'; result: AnyRec }
  | { status: 'failed' | 'unknown'; error: string; partial?: AnyRec }

function receivedReceipt(reply: OrcaReply): boolean {
  return reply.rc === 0 && !reply.killed && !reply.signal
}

function chatRequestId(result: AnyRec): string | undefined {
  const id = result.receipt?.requestId ?? result.requestId
  return typeof id === 'string' && id.trim() ? id : undefined
}

function handoffMessageId(result: AnyRec): string | undefined {
  const legacyId = typeof result.id === 'string' && result.id.startsWith('msg_') ? result.id : undefined
  const id = result.message?.id ?? result.messageId ?? legacyId
  return typeof id === 'string' && id.trim() ? id : undefined
}

function confirmsLaunchPrompt(result: AnyRec): boolean {
  const outcome = (result.launch ?? result).prompt?.outcome
  return outcome === 'journaled' || outcome === 'handed-to-terminal'
}

function confirmsMutation(kind: Mutation, result: AnyRec, target?: string): boolean {
  switch (kind) {
    case 'create': return !!worktreeIdFrom(result)
    case 'launch': {
      const prompt = (result.launch ?? result).prompt
      return !!launchRecipientFrom(result).handle && (prompt === undefined || confirmsLaunchPrompt(result))
    }
    case 'chat': {
      const sessionId = result.receipt?.orcaSessionId
      return (result.status === undefined || result.status === 'accepted') && !!chatRequestId(result) &&
        (sessionId === undefined || sessionAddress(sessionId) === target)
    }
    case 'handoff': {
      const address = result.message?.to_handle
      return !!handoffMessageId(result) && (!target || address === undefined || address === target)
    }
  }
}

const UNKNOWN_DELIVERY_CODES = new Set([
  'agent_session_operation_unknown', 'agent_session_operation_expired', 'retry_not_replayable',
  'operation_unknown', 'delivery_in_progress'
])
const TRANSPORT_ERRORS = new Set(['runtime_timeout', 'runtime_unavailable', 'remote_runtime_unavailable', 'invalid_runtime_response'])
const CHAT_REFUSALS = new Set([
  'agent_unknown', 'agent_provider_id', 'agent_terminal_handle', 'agent_invalid_id',
  'agent_unavailable', 'agent_terminal_unsupported', 'agent_send_unkeyed'
])
const HANDOFF_CALLER_REFUSALS = new Set(['no_active_sender_terminal', 'session_caller_not_live'])
const LAUNCH_PREFERENCE_REFUSAL = /^Agent .+ (?:does not support launch-time model selection\.|only supports --model and --effort in Chat mode\.|model .+ does not support effort .+\.|cannot apply the requested launch preferences\.)/

function refusedBeforeAcceptance(kind: Mutation, reply: OrcaReply): boolean {
  const error = reply.parsed?.ok === false ? jsonRecord(reply.parsed.error) : null
  if (!error || reply.signal || reply.killed || UNKNOWN_DELIVERY_CODES.has(error.code)) return false
  const data = error.data
  if (data?.launchOutcome === 'unknown' || data?.worktreeCreateOutcome === 'unknown' ||
      data?.recovery?.disposition === 'outcome_unknown' || data?.recovery?.disposition === 'in_progress') return false
  if (data?.requestSent === false) return true
  if (TRANSPORT_ERRORS.has(error.code)) return false
  if (data?.effectsApplied === false) return true
  const message = typeof error.message === 'string' ? error.message : ''
  if (kind === 'chat') {
    return CHAT_REFUSALS.has(error.code) ||
      (error.code === 'incompatible_runtime' && message.endsWith(' Nothing was sent.'))
  }
  if (kind === 'handoff') return HANDOFF_CALLER_REFUSALS.has(error.code)
  if (error.code === 'LINEAGE_PARENT_AMBIGUOUS') return true
  if (kind === 'create') return false
  // These are the CLI's launch validation refusals, before creating a workspace or starting an agent.
  return error.code === 'capability_unsupported' ||
    (error.code === 'invalid_argument' && LAUNCH_PREFERENCE_REFUSAL.test(message)) ||
    (error.code === 'incompatible_runtime' && /^This Orca host cannot start .+ on a chosen model\./.test(message))
}

function replayId(kind: Mutation, reply: OrcaReply, result: AnyRec | null): string | undefined {
  const data = reply.parsed?.error?.data
  // Use only known receipt fields, never a top-level RPC ID or command text from a diagnostic.
  let id: unknown
  if (kind === 'launch') id = data?.operationId ?? (result?.launch ?? result)?.operationId
  else if (kind === 'create') id = data?.requestId
  else id = data?.orchestrationRequestId ?? (kind === 'chat' && result ? chatRequestId(result) : undefined)
  return validReplayId(id) ? id : undefined
}

function validReplayId(id: unknown): id is string {
  // IDs are passed as data; a damaged value must never be interpreted as a flag.
  return typeof id === 'string' && /^[a-z0-9][a-z0-9_-]{0,127}$/i.test(id)
}

function mutationError(reply: OrcaReply, result: AnyRec | null): string {
  const message = reply.parsed?.error?.message
  if (typeof message === 'string' && message.trim()) return message.split('\n')[0].slice(0, 350)
  const promptOutcome = (result?.launch ?? result)?.prompt?.outcome
  if (promptOutcome === 'not-delivered') return 'Orca started the agent but did not deliver its prompt.'
  if (promptOutcome === 'unconfirmed') return 'Orca started the agent but could not confirm its prompt.'
  if (reply.signal) return 'Orca CLI was terminated (' + reply.signal + ') before confirming the result.'
  return 'Orca did not return a valid receipt.'
}

async function readMailReceipt(run: OrcaInvocation['run'], kind: 'chat' | 'handoff', id: string): Promise<AnyRec | null> {
  const checked = await run(['orchestration', 'request-show', '--request', id, '--json'])
  const lookup = resultFrom(checked)
  const method = kind === 'chat' ? 'agent.send' : 'orchestration.send'
  return receivedReceipt(checked) && lookup?.requestId === id && lookup.method === method && lookup.state === 'completed'
    ? jsonRecord(lookup.receipt) : null
}

async function runMutation(
  kind: Mutation, args: string[], { run, verifyServer }: OrcaInvocation, recordRequest?: (id: string) => Promise<boolean>
): Promise<MutationReply> {
  // The same saved ID can be re-paired while a catalog or CLI response is outstanding.
  if (verifyServer) {
    try { await verifyServer() } catch (error) {
      return { status: 'failed', error: String((error as Error).message) }
    }
  }
  const target = kind === 'chat' ? args[2] : kind === 'handoff' ? terminalHandle(args[3]) || undefined : undefined
  const reply = await run(args)
  const result = resultFrom(reply)
  if (receivedReceipt(reply) && result && confirmsMutation(kind, result, target)) return { status: 'confirmed', result }
  const error = mutationError(reply, result)
  if (refusedBeforeAcceptance(kind, reply)) return { status: 'failed', error }

  const id = replayId(kind, reply, result)
  if (id && reply.parsed?.error?.data?.retrySafe !== false && (!recordRequest || await recordRequest(id))) {
    if (verifyServer) {
      try { await verifyServer() } catch (error) {
        return { status: 'unknown', error: 'Delivery unknown: ' + String((error as Error).message) }
      }
    }
    if (kind === 'handoff') {
      // The CLI's handoff retry can send if the receipt is gone. Read the receipt without mutating.
      const receipt = await readMailReceipt(run, kind, id)
      if (receipt && confirmsMutation(kind, receipt, target)) {
        return { status: 'confirmed', result: receipt }
      }
    } else {
      const flag = kind === 'launch' ? '--retry-launch' : '--retry-request'
      const replay = await run([...args, flag, id])
      const recovered = resultFrom(replay)
      const recoveredId = replayId(kind, replay, recovered)
      const matches = !recoveredId || recoveredId === id
      if (receivedReceipt(replay) && recovered && matches && confirmsMutation(kind, recovered, target)) {
        return { status: 'confirmed', result: recovered }
      }
      // A refusal of the replay says nothing about whether the original request took effect.
      return {
        status: 'unknown',
        error: 'Delivery unknown: ' + (matches ? mutationError(replay, recovered) : 'Orca returned a different replay ID.'),
        partial: (matches ? recovered : null) ?? result ?? undefined
      }
    }
  }
  return { status: 'unknown', error: 'Delivery unknown: ' + error, partial: result ?? undefined }
}

/* ---------------- catalog fetchers ---------------- */

const modelsCache = new Map<string, { ts: number; models: ModelT[] }>()
const readmeCache = new Map<string, string>()

async function fetchProjects(cli: OrcaCli, signal?: AbortSignal): Promise<ProjectT[]> {
  const { rc, parsed, stdout, stderr } = await cli.run(['project', 'list', '--json'], { timeoutMs: 60000, signal })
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

async function fetchAgents(cli: OrcaCli, signal?: AbortSignal): Promise<AgentT[]> {
  const { rc, parsed, stdout, stderr } = await cli.run(['agent', 'installed', '--json'], { timeoutMs: 60000, signal })
  if (rc !== 0 || !parsed) throw new Error('orca agent installed failed: ' + (stderr || stdout || rc))
  return (dig(parsed, 'result', 'agents') || [])
    .filter((a: any) => a?.id)
    .map((a: any) => ({ id: a.id, name: a.name || a.id, default: !!a.default }))
}

async function fetchModels(cli: OrcaCli, agentId: string, signal?: AbortSignal): Promise<ModelT[]> {
  const key = cli.server ? JSON.stringify([serverKey(cli.server), agentId]) : null
  const hit = key ? modelsCache.get(key) : undefined
  if (hit && Date.now() - hit.ts < 600000) return hit.models
  const { rc, parsed, stdout, stderr } = await cli.run(['agent', 'models', '--agent', agentId, '--json'], { timeoutMs: 180000, signal })
  if (rc !== 0 || !parsed) throw new Error('orca agent models failed: ' + (stderr || stdout || rc))
  const models = (dig(parsed, 'result', 'models') || [])
    .filter((m: any) => m?.id)
    .map((m: any) => ({
      id: m.id,
      label: m.label || m.id,
      isDefault: !!m.isDefault,
      efforts: (m.efforts || []).filter((e: any) => e?.value).map((e: any) => ({ value: e.value, label: e.label || e.value }))
    }))
  if (key) modelsCache.set(key, { ts: Date.now(), models })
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

async function fetchBots(cli: OrcaCli, signal?: AbortSignal): Promise<BotT[]> {
  const { rc, parsed, stdout, stderr } = await cli.run(['bot', 'list', '--json'], { timeoutMs: 60000, signal })
  if (rc !== 0 || !parsed) throw new Error('orca bot list failed: ' + (stderr || stdout || rc))
  const codes = cli.remote ? {} : await botAvatarCodes()
  return (dig(parsed, 'result', 'bots') || [])
    // The roster can include peers that require a separate --on route.
    .filter((b: any) => (b?.id || b?.name) && !b.server)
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

type DispatchResult = {
  status: 'dispatched' | 'failed' | 'unknown'
  error: string | null
} & Partial<Pick<DispatchJob, 'worktreeId' | 'handle' | 'surface' | 'botChatId' | 'note'>>

type DispatchOperation = { kind: 'create' }
  | { kind: 'launch'; worktreeId?: string }
  | { kind: 'chat'; address: string }
  | { kind: 'handoff'; from?: string }

type DispatchProgress = { stage: 'ready' }
  | ({ stage: 'request'; scope?: string; requestId?: string } & DispatchOperation)
  | { stage: 'result'; outcome: DispatchResult }

type StoredJob = Readonly<DispatchJob & { cliServer?: OrcaServer | null; dispatchProgress?: DispatchProgress }>
type JobSnapshot = readonly StoredJob[]
type JobHistory = {
  orca: OrcaWorkerApi
  jobsCache: Promise<JobSnapshot> | null
  jobsWrite: Promise<void>
  interruptedJobs: Set<StoredJob> | null
  recovery: Promise<void> | null
  localServer: string
  pairingCodeJobs: Map<string, OrcaCli>
  dispatchers: Map<string, Promise<string | null>>
  dispatcherWrite: Promise<void>
  botHomesWrite: Promise<void>
  statusBarKey: string
  notifiedStates: Set<string>
  lastReconcileAt: number
}

function restoreLiveStatus(job: StoredJob): StoredJob {
  // Older workers also saved workspace-wide activity. It cannot prove this job finished.
  if ((!job.liveState && !job.liveOutcome) || (job.handle && job.liveRecipient === job.handle)) return job
  return { ...job, liveState: null, liveOutcome: null, liveRecipient: null }
}

function listJobs(history: JobHistory): Promise<JobSnapshot> {
  history.jobsCache ??= Promise.resolve()
    .then(() => history.orca.storage.get('jobs'))
    .then((v) => {
      const jobs: JobSnapshot = Array.isArray(v) ? (v as StoredJob[]).map(restoreLiveStatus) : []
      // Capture only the first durable snapshot, before this activation can accept new jobs.
      history.interruptedJobs ??= new Set(jobs.filter((job) => job.status === 'dispatching'))
      return jobs
    })
    .catch((error) => {
      history.jobsCache = null
      throw error
    })
  return history.jobsCache
}

function publicJob({ dispatchProgress, cliServer, ...job }: StoredJob): DispatchJob {
  return job
}

async function jobCli(history: JobHistory, job: StoredJob, signal?: AbortSignal): Promise<OrcaCli> {
  if (job.cliServer) return captureOrcaCli().restore(job.cliServer, signal)
  const current = history.pairingCodeJobs.get(job.id)
  if (current) return current
  throw new Error('This job has no verified original Orca server.')
}

function onPanelServer(history: JobHistory, server?: OrcaServer | null): boolean {
  return !!server && server.environment === 'local' && serverKey(server) === history.localServer
}

function saveJobs(history: JobHistory, change: (jobs: JobSnapshot) => JobSnapshot, notify = true): Promise<void> {
  // Compute from the last committed snapshot. Readers keep seeing it until storage succeeds.
  const write = history.jobsWrite.then(async () => {
    const current = await listJobs(history)
    const changed = change(current)
    if (changed === current) return
    // Keep the existing durable history window and expose exactly what was retained.
    const next = changed.slice(-100)
    await history.orca.storage.set('jobs', next)
    history.jobsCache = Promise.resolve(next)
    if (history.pairingCodeJobs.size) {
      const kept = new Set(next.map((job) => job.id))
      for (const id of history.pairingCodeJobs.keys()) {
        if (!kept.has(id)) history.pairingCodeJobs.delete(id)
      }
    }
    if (notify) publishJobs(history.orca, next.map(publicJob))
  })
  history.jobsWrite = write.then(() => {}, () => {})
  return write
}

async function updateJob(
  history: JobHistory, jobId: string, change: (job: StoredJob) => StoredJob, notify = true
): Promise<boolean> {
  let updated = false
  await saveJobs(history, (jobs) => {
    const index = jobs.findIndex((job) => job.id === jobId)
    if (index === -1) return jobs
    const job = change(jobs[index])
    if (job === jobs[index]) return jobs
    const next = jobs.slice()
    next[index] = job
    updated = true
    return next
  }, notify)
  return updated
}

function settledJob({ dispatchProgress, ...job }: StoredJob, outcome: DispatchResult): StoredJob {
  return { ...job, ...outcome, liveState: null, liveOutcome: null }
}

async function recordDispatchResult(
  history: JobHistory, jobId: string, outcome: DispatchResult, promptConfirmed = true
): Promise<void> {
  // Keep a known result recoverable even if the final history update is interrupted.
  if (outcome.status !== 'unknown') {
    // A legacy launch response may identify the agent without proving prompt delivery.
    const recovered: DispatchResult = promptConfirmed ? outcome : {
      ...outcome, status: 'unknown', error: 'Delivery unknown: The launch receipt did not confirm its prompt.'
    }
    if (!await updateJob(history, jobId, (job) => ({
      ...job, dispatchProgress: { stage: 'result', outcome: recovered }
    }), false)) return
  }
  await updateJob(history, jobId, (job) => settledJob(job, outcome))
}

/* ---------------- interrupted dispatch recovery ---------------- */

function homeChatDelivery(address: string, receipt: AnyRec): DispatchResult {
  return {
    status: 'dispatched', handle: chatRequestId(receipt) || null, surface: 'home-chat',
    botChatId: address, note: 'normal message to Home chat', error: null
  }
}

function handoffDelivery(from: string | undefined, receipt: AnyRec): DispatchResult {
  return {
    status: 'dispatched', handle: recordedSessionAddress(receipt.message?.to_handle), surface: 'bot-chat',
    note: from ? 'direct via dispatcher' : 'via launching session (fallback)', error: null
  }
}

async function interruptedDispatchResult(job: StoredJob): Promise<DispatchResult> {
  const progress = job.dispatchProgress
  if (progress?.stage === 'result') return progress.outcome
  if (progress?.stage === 'ready') {
    const created = job.mode === 'worktree' && job.worktreeId && !job.existingWorktree
    return {
      status: 'failed',
      error: created
        ? 'Dispatcher restarted after creating the worktree, before launching the agent.'
        : 'Dispatcher restarted before sending the prompt.'
    }
  }
  const unknown: DispatchResult = {
    status: 'unknown', error: 'Delivery unknown: No dispatch receipt was saved before Dispatcher restarted.'
  }
  if (progress?.stage !== 'request') return unknown
  if (progress.kind === 'create') {
    return { ...unknown, error: 'Worktree creation was interrupted. Check Orca for the checkout before dispatching again.' }
  }
  // The CLI has no read-only launch receipt lookup. A workspace or live agent
  // does not prove prompt delivery. Mail can be checked by request ID.
  if (progress.kind === 'launch') return { ...unknown, worktreeId: progress.worktreeId ?? job.worktreeId ?? null }
  if (progress.kind === 'chat') unknown.botChatId = progress.address
  if (!job.cliServer || !validReplayId(progress.requestId) || !progress.scope) return unknown
  const cli = await captureOrcaCli().restore(job.cliServer).catch(() => null)
  if (!cli) return unknown
  const invocation = cli.invocation({ timeoutMs: 10000, withoutCaller: progress.kind === 'handoff' && !!progress.from })
  if (invocation.scope(job.cliServer) !== progress.scope) return unknown
  const id = progress.requestId
  const receipt = await readMailReceipt(invocation.run, progress.kind, id).catch(() => null)
  if (!receipt) return unknown
  if (progress.kind === 'handoff') {
    return confirmsMutation('handoff', receipt) ? handoffDelivery(progress.from, receipt) : unknown
  }
  if (receipt.status === 'refused' && typeof receipt.code === 'string' && typeof receipt.message === 'string') {
    return { status: 'failed', error: 'Orca refused the Home chat message.', botChatId: progress.address }
  }
  return receipt.status === 'accepted' && chatRequestId(receipt) === id &&
    sessionAddress(receipt.receipt?.orcaSessionId) === progress.address
    ? homeChatDelivery(progress.address, receipt) : unknown
}

function reconcileInterruptedDispatches(history: JobHistory): Promise<void> {
  if (history.interruptedJobs?.size === 0) return Promise.resolve()
  history.recovery ??= listJobs(history).then(async () => {
    const interrupted = history.interruptedJobs
    if (!interrupted) return
    for (const job of interrupted) {
      try {
        if ((await listJobs(history)).includes(job)) {
          const result = await interruptedDispatchResult(job)
          await updateJob(history, job.id, (current) => current === job ? settledJob(job, result) : current)
        }
        interrupted.delete(job)
      } catch (error) {
        history.orca.log('Recovering interrupted dispatch: ' + String(error))
      }
    }
  }).catch((error) => history.orca.log('Reading interrupted dispatches: ' + String(error))).finally(() => {
    history.recovery = null
  })
  return history.recovery
}

/* ---------------- live status: status bar, notifications, panels ---------------- */

const LIVE_STATES: LiveStateT[] = ['working', 'blocked', 'waiting', 'done']
const STATUS_BAR_ID = 'dispatcher-status'

/** Tells every open panel the current job list (fire and forget). */
function publishJobs(orca: OrcaWorkerApi, jobs: DispatchJob[]): void {
  try {
    orca.panels.post('jobs.updated', { jobs })
  } catch {}
}

function liveCounts(history: JobHistory, jobs: JobSnapshot): Record<LiveStateT, number> {
  const counts: Record<LiveStateT, number> = { working: 0, blocked: 0, waiting: 0, done: 0 }
  for (const j of jobs) {
    if (!tracksLiveStatus(j) || !onPanelServer(history, j.cliServer)) continue
    if (j.liveState && LIVE_STATES.includes(j.liveState)) counts[j.liveState]++
  }
  return counts
}

/** Status bar: active counts while jobs run, "Dispatcher" when idle. */
async function updateStatusBar(history: JobHistory): Promise<void> {
  const { orca } = history
  if (!orca.host.has('statusBar.update')) return
  const counts = liveCounts(history, await listJobs(history))
  const active = counts.working + counts.blocked + counts.waiting
  const parts: string[] = []
  if (counts.working) parts.push(counts.working + ' working')
  if (counts.waiting) parts.push(counts.waiting + ' waiting')
  if (counts.blocked) parts.push(counts.blocked + ' blocked')
  const text = active > 0 ? parts.join(' · ') : 'Dispatcher'
  const tone: 'neutral' | 'accent' | 'warning' = active === 0 ? 'neutral' : counts.blocked || counts.waiting ? 'warning' : 'accent'
  const tooltip = active > 0 ? 'Dispatcher — ' + parts.join(', ') + ' dispatched task(s)' : 'Dispatcher — live dispatched task status'
  const key = [text, tone, tooltip].join('|')
  if (key === history.statusBarKey) return
  history.statusBarKey = key
  try {
    await orca.host.call('statusBar.update', { id: STATUS_BAR_ID, text, tone, icon: 'rocket', tooltip })
  } catch {
    if (key === history.statusBarKey) history.statusBarKey = ''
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
async function notifyJobState(history: JobHistory, job: StoredJob, state: LiveStateT): Promise<void> {
  const { orca, notifiedStates } = history
  const key = job.id + ':' + state
  if (notifiedStates.has(key)) return
  if (!orca.host.has('notifications.show')) return
  if (!(await notificationsEnabled(orca))) return
  if (!(await listJobs(history)).includes(job) || notifiedStates.has(key)) return
  notifiedStates.add(key)
  const what = state === 'done' ? 'finished' : state === 'blocked' ? 'needs input' : 'is waiting for you'
  const title = 'Dispatcher — ' + (job.name || 'task') + ' ' + what
  const first = String(job.prompt || '').replace(/\s+/g, ' ').trim().slice(0, 140)
  const body = first || job.botName || job.projectName || job.mode
  try {
    await orca.host.call('notifications.show', { title, body })
  } catch {}
}

async function reportLiveChanges(history: JobHistory, changed: JobSnapshot): Promise<void> {
  if (!changed.length) return
  await updateStatusBar(history)
  for (const job of changed) {
    const state = job.liveState
    if (state === 'done' || state === 'blocked' || state === 'waiting') await notifyJobState(history, job, state)
  }
}

async function setTerminalLive(history: JobHistory, terminal: string, state: LiveStateT, outcome?: string): Promise<void> {
  const key = JSON.stringify([history.localServer, terminal])
  const target = jobsByRecipient(await listJobs(history)).get(key)?.job
  if (!target) return
  const changed: StoredJob[] = []
  await saveJobs(history, (jobs) => {
    // Keep the event bound to its original job across queued history writes.
    const job = jobsByRecipient(jobs).get(key)?.job
    if (!job || job.id !== target.id) return jobs
    const nextOutcome = outcome ?? (job.liveState === state ? job.liveOutcome : null)
    if (job.liveState === state && job.liveOutcome === nextOutcome) return jobs
    const next = { ...job, liveState: state, liveOutcome: nextOutcome, liveRecipient: terminal }
    changed.push(next)
    return jobs.map((row) => row === job ? next : row)
  })
  await reportLiveChanges(history, changed)
}

function tracksLiveStatus(job: StoredJob): boolean {
  return job.status !== 'dispatching' && job.status !== 'failed' && job.status !== 'unknown'
}

/** A recipient shared by multiple jobs on the same server cannot identify one of them. */
function jobsByRecipient(jobs: JobSnapshot) {
  const recipients = new Map<string, { job: StoredJob; address: string } | null>()
  for (const job of jobs) {
    // Bot sends have per-message receipts. Activity in their shared chats cannot identify a job.
    if (!job.cliServer || !tracksLiveStatus(job) || job.mode === 'bot') continue
    const terminal = job.surface == null || job.surface === 'terminal' ? terminalHandle(job.handle) : null
    const chat = job.surface === 'structured' ? structuredLaunchAddress(job.handle) : null
    const address = terminal || chat
    if (!address) continue
    const key = JSON.stringify([serverKey(job.cliServer), address])
    recipients.set(key, recipients.has(key) ? null : { job, address })
  }
  return recipients
}

function mapLiveState(state: unknown): LiveStateT | null {
  if (state === 'working') return 'working'
  if (state === 'permission' || state === 'blocked') return 'blocked'
  if (state === 'waiting') return 'waiting'
  if (state === 'done') return 'done'
  return null
}

type AgentCatalog = HostResult<'agents.list'>['agents']

async function listTerminalAgents(orca: OrcaWorkerApi, workspaceId: string | null): Promise<AgentCatalog> {
  try {
    const reply = await orca.host.call('agents.list', workspaceId ? { workspaceId } : undefined)
    return Array.isArray(reply?.agents) ? reply.agents : []
  } catch {
    return []
  }
}

async function readChatState(history: JobHistory, job: StoredJob, address: string): Promise<LiveStateT | null> {
  // Read the Orca session directly. The SDK catalog reports provider resume IDs, and
  // the CLI's workspace-based listing need not include floating chats.
  const cli = await jobCli(history, job)
  const reply = await cli.run(['agent', 'show', address, '--json'], { timeoutMs: 4000, withoutCaller: job.mode === 'floating' })
  const session = resultFrom(reply)
  if (!receivedReceipt(reply) || session?.kind !== 'chat' || sessionAddress(session.orcaSessionId) !== address) return null
  const place = Array.isArray(session.places) && session.places.length === 1 ? session.places[0] : null
  if (place?.kind !== 'chat' || sessionAddress(place.orcaSessionId) !== address) return null
  return mapLiveState(place.state)
}

/** Refreshes tracked recipients from Orca without interpreting aggregate workspace status. */
async function reconcileLiveStatus(history: JobHistory, force = false): Promise<void> {
  const { orca } = history
  const now = Date.now()
  if (!force && now - history.lastReconcileAt < 5000) return
  history.lastReconcileAt = now
  const recipients = [...jobsByRecipient(await listJobs(history)).values()]
  const terminalCatalogs = new Map<string | null, Promise<AgentCatalog>>()
  // Before host API 1.10, the catalog can only describe the focused workspace.
  const scopedCatalog = orca.api.major > 1 || orca.api.minor >= 10
  const hasAgentCatalog = orca.host.has('agents.list')
  const states = new Map<StoredJob, LiveStateT>()
  // A history can contain 100 jobs. Bound concurrent CLI/host reads and share workspace queries.
  const batchSize = 8
  for (let i = 0; i < recipients.length; i += batchSize) {
    await Promise.all(recipients.slice(i, i + batchSize).map(async (recipient) => {
      if (!recipient) return
      const { address, job } = recipient
      let state: LiveStateT | null = null
      if (address.startsWith(SESSION_ADDRESS_PREFIX)) {
        state = await readChatState(history, job, address).catch(() => null)
      } else if (hasAgentCatalog && onPanelServer(history, job.cliServer)) {
        const workspaceId = scopedCatalog ? job.worktreeId || null : null
        let catalog = terminalCatalogs.get(workspaceId)
        if (!catalog) {
          catalog = listTerminalAgents(orca, workspaceId)
          terminalCatalogs.set(workspaceId, catalog)
        }
        const matches = (await catalog).filter((row) => row?.terminalId === address)
        if (matches.length === 1) state = mapLiveState(matches[0].state)
      }
      if (state) states.set(job, state)
    }))
    if (history.lastReconcileAt !== now) return
  }
  if (!states.size) return

  const changed: StoredJob[] = []
  await saveJobs(history, (current) => {
    if (history.lastReconcileAt !== now) return current
    const tracked = new Set(Array.from(jobsByRecipient(current).values(), (recipient) => recipient?.job))
    const next = current.map((job) => {
      // A host read can outlast a deletion, launch receipt, or newer live event.
      if (!tracked.has(job)) return job
      const state = states.get(job)
      if (!state || state === job.liveState) return job
      const updated = { ...job, liveState: state, liveOutcome: null, liveRecipient: job.handle }
      changed.push(updated)
      return updated
    })
    return changed.length ? next : current
  })
  await reportLiveChanges(history, changed)
}

/* ---------------- dispatcher terminal (bot mail identity) ---------------- */

async function createDispatcher(cli: OrcaCli): Promise<string | null> {
  const args = ['terminal', 'create', '--title', 'Orca Dispatch']
  // A paired CLI's cwd belongs to the client; a server-side workspace must be explicit.
  if (cli.remote) args.push('--worktree', 'id:' + FLOATING_WORKSPACE_ID)
  await cli.verifyServer?.()
  const reply = await cli.run([...args, '--json'], { timeoutMs: 60000, withoutCaller: true })
  const result = resultFrom(reply)
  return reply.rc === 0 ? terminalHandle(result?.terminal?.handle ?? result?.handle) : null
}

function ensureDispatcher(history: JobHistory, cli: OrcaCli): Promise<string | null> {
  const declared = terminalHandle(cli.dispatchFrom) || recordedSessionAddress(cli.dispatchFrom)
  if (declared) return Promise.resolve(declared)
  if (!cli.server) return createDispatcher(cli)
  const key = serverKey(cli.server)
  const pending = history.dispatchers.get(key)
  if (pending) return pending
  const { storage } = history.orca
  // Legacy handles lacked a server; even a live terminal with that handle could be somebody else.
  const found = (async () => {
    const dispatchers = jsonRecord(await storage.get('dispatcherHandlesByServer').catch(() => null))
    const saved = terminalHandle(dispatchers?.[key])
    if (saved) {
      await cli.verifyServer?.()
      const reply = await cli.run(
        ['terminal', 'show', '--terminal', saved, '--json'], { timeoutMs: 30000, withoutCaller: true }
      )
      if (reply.rc === 0 && resultFrom(reply)?.terminal?.handle === saved) return saved
    }
    const handle = await createDispatcher(cli)
    if (handle) {
      history.dispatcherWrite = history.dispatcherWrite.then(async () => {
        const dispatchers = jsonRecord(await storage.get('dispatcherHandlesByServer')) ?? {}
        await storage.set('dispatcherHandlesByServer', { ...dispatchers, [key]: handle })
      }).catch(() => {})
      await history.dispatcherWrite
    }
    return handle
  })().catch(() => null).then((handle) => {
    if (!handle) history.dispatchers.delete(key)
    return handle
  })
  history.dispatchers.set(key, found)
  return found
}

/* ---------------- bot Home sessions ---------------- */

function saveBotHome(history: JobHistory, cli: OrcaCli, botId: string, sessionId: string): Promise<void> {
  if (!cli.server) return Promise.resolve()
  const key = serverKey(cli.server)
  const { storage } = history.orca
  // Serialize the read and write so concurrent lookups keep each other's mappings.
  history.botHomesWrite = history.botHomesWrite.then(async () => {
    const homes = jsonRecord(await storage.get('botHomesByServer')) ?? {}
    await storage.set('botHomesByServer', { ...homes, [key]: { ...jsonRecord(homes[key]), [botId]: sessionId } })
  }).catch(() => {})
  return history.botHomesWrite
}

async function agentWorkspace(cli: OrcaCli, address: string): Promise<string | null> {
  const reply = await cli.run(['agent', 'show', address, '--json'], { timeoutMs: 30000 })
  const result = resultFrom(reply)
  if (reply.rc !== 0 || !result || (result.orcaSessionId && sessionAddress(result.orcaSessionId) !== address)) return null
  const places = result.places || []
  return places[0]?.workspace || null
}

async function botHomeSession(history: JobHistory, cli: OrcaCli, botId: string, botName: string): Promise<string | null> {
  if (cli.server) {
    const homes = jsonRecord(await history.orca.storage.get('botHomesByServer').catch(() => null))
    const id = jsonRecord(homes?.[serverKey(cli.server)])?.[botId]
    const address = sessionAddress(id)
    if (address && (await agentWorkspace(cli, address)) === botName) return address
  }
  let bots: BotT[] = []
  try {
    bots = await fetchBots(cli)
  } catch {
    return null
  }
  const bot = bots.find((b) => b.id === botId)
  if (!bot || bot.chats !== 1) return null
  const { rc, parsed } = await cli.run(['agent', 'list', '--json'], { timeoutMs: 60000 })
  if (rc !== 0 || !parsed) return null
  const rows = (dig(parsed, 'result', 'agents') || []).filter(
    (a: any) => a?.workspace === botName && a?.kind === 'chat' && a?.orcaSessionId
  )
  if (rows.length !== 1) return null
  const id = rows[0].orcaSessionId
  const address = sessionAddress(id)
  if (address) await saveBotHome(history, cli, botId, id)
  return address
}

async function learnHome(
  history: JobHistory, cli: OrcaCli, from: string, botId: string, botName: string, requestId: string
): Promise<void> {
  const deadline = Date.now() + 300000
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 15000))
    await cli.verifyServer?.()
    // A regular check handles the whole batch, including other learners' replies.
    const { rc, parsed } = await cli.run(['orchestration', 'check', '--terminal', from, '--peek', '--json'], {
      timeoutMs: 60000, withoutCaller: true
    })
    const messages = dig(parsed, 'result', 'messages')
    if (rc !== 0 || !Array.isArray(messages)) continue
    for (const message of messages) {
      if (message?.payload?.requestId !== requestId) continue
      const address = recordedSessionAddress(message.from)
      if (!address) continue
      if ((await agentWorkspace(cli, address)) !== botName) continue
      await saveBotHome(history, cli, botId, address.slice(SESSION_ADDRESS_PREFIX.length))
      return
    }
  }
}

/* ---------------- dispatch runners ---------------- */

async function runDispatchMutation(
  history: JobHistory, job: DispatchJob, operation: DispatchOperation, args: string[],
  cli: OrcaCli, opts: OrcaOptions
): Promise<MutationReply | null> {
  const invocation = cli.invocation(opts)
  const mail = operation.kind === 'chat' || operation.kind === 'handoff'
  const progress = {
    stage: 'request' as const, ...operation, ...(mail && cli.server ? { scope: invocation.scope(cli.server) } : {})
  }
  // Pair the job and its exact target with the attempt before Orca can act. Where the CLI
  // assigns the remote ID itself, journal it as soon as it is available for a receipt lookup.
  if (!await updateJob(history, job.id, (current) => ({ ...current, dispatchProgress: progress }), false)) return null
  const recordRequest = mail ? (requestId: string) => updateJob(history, job.id, (current) => {
    if (current.dispatchProgress !== progress) return current
    return { ...current, dispatchProgress: { ...progress, requestId } }
  }, false) : undefined
  return runMutation(operation.kind, args, invocation, recordRequest)
}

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

async function doWorktree(history: JobHistory, cli: OrcaCli, job: DispatchJob, agentPrompt: string): Promise<void> {
  // Preserve Orca's worktree terminals. Launch receipts and visual layouts don't
  // establish that a shell belongs to Dispatcher and is still unused.
  if (job.existingWorktree && job.worktreeId) {
    return launchInWorkspace(history, cli, job, agentPrompt, job.worktreeId)
  }
  // Orca refuses --model for OpenCode on a NEW worktree: create bare first,
  // then launch the agent into it with the model.
  const bare = !!job.modelId
  const args = ['worktree', 'create', '--project', job.projectId!, '--name', job.name, '--no-parent']
  if (!bare) args.push('--agent', job.agent!, ...promptArgs(agentPrompt))
  args.push('--json')
  // Orca's create RPC can take 10 minutes. Give the CLI time to return its replay ID.
  const operation: DispatchOperation = bare ? { kind: 'create' } : { kind: 'launch' }
  const created = await runDispatchMutation(history, job, operation, args, cli, { timeoutMs: 12 * 60_000 })
  if (!created) return
  if (created.status !== 'confirmed') {
    return recordDispatchResult(history, job.id, {
      status: created.status,
      worktreeId: worktreeIdFrom(created.partial) || null,
      error: created.error
    })
  }
  const wid = worktreeIdFrom(created.result)
  if (bare && wid) {
    // A checkout receipt records a destination but says nothing about prompt delivery.
    if (await updateJob(history, job.id, (current) => ({
      ...current, worktreeId: wid, dispatchProgress: { stage: 'ready' }
    }))) return launchInWorkspace(history, cli, job, agentPrompt, wid)
    return
  }
  const recipient = launchRecipientFrom(created.result)
  await recordDispatchResult(history, job.id, {
    status: 'dispatched',
    worktreeId: wid || null,
    ...recipient,
    error: null
  }, confirmsLaunchPrompt(created.result))
}

function promptArgs(prompt: string): string[] {
  return prompt.startsWith('--') ? ['--prompt=' + prompt] : ['--prompt', prompt]
}

async function launchInWorkspace(history: JobHistory, cli: OrcaCli, job: DispatchJob, agentPrompt: string, wid: string): Promise<void> {
  const floating = job.mode === 'floating'
  const attempts = modelAttempts(job)
  for (const [index, att] of attempts.entries()) {
    const args = floating
      ? ['agent', 'launch', '--worktree', 'id:' + wid, '--agent', job.agent!]
      : ['agent', 'launch', '--agent', job.agent!, '--worktree', 'id:' + wid]
    if (att.mdl) {
      args.push('--model', att.mdl)
      if (att.eff) args.push('--effort', att.eff)
    }
    args.push(...promptArgs(agentPrompt), '--json')
    const launch = await runDispatchMutation(history, job, { kind: 'launch', worktreeId: wid }, args, cli, {
      timeoutMs: floating ? 180000 : 300000, withoutCaller: floating
    })
    if (!launch) return
    if (launch.status !== 'confirmed') {
      if (launch.status === 'failed' && index + 1 < attempts.length) continue
      return recordDispatchResult(history, job.id, {
        status: launch.status,
        worktreeId: wid,
        error: launch.error
      })
    }
    const recipient = launchRecipientFrom(launch.result)
    let note = att.note
    if (job.existingWorktree) note = 'existing worktree · ' + note
    else if (floating && note === 'agent default') note = 'floating window chat'
    await recordDispatchResult(history, job.id, {
      status: 'dispatched',
      worktreeId: floating ? worktreeIdFrom(launch.result) || wid : wid,
      ...recipient,
      note,
      error: null
    }, confirmsLaunchPrompt(launch.result))
    return
  }
}

/** The body a bot receives: the prompt, optionally prefixed with explicit project context. */
export function botDispatchBody(prompt: string, projectName: string | null, projectId?: string | null): string {
  if (!projectId) return prompt
  const label = projectName || projectId
  return 'Project context: ' + label + ' (' + projectId + ')\n\n' + prompt
}

async function doBot(history: JobHistory, cli: OrcaCli, job: DispatchJob, bodyText: string): Promise<void> {
  const address = job.botId ? await botHomeSession(history, cli, job.botId, job.botName || '') : null
  if (address) {
    const sent = await runDispatchMutation(
      history, job, { kind: 'chat', address }, ['agent', 'send', address, '--text=' + bodyText, '--json'],
      cli, { timeoutMs: 120000 }
    )
    if (!sent) return
    if (sent.status === 'confirmed') {
      return recordDispatchResult(history, job.id, homeChatDelivery(address, sent.result))
    }
    if (sent.status === 'unknown') {
      return recordDispatchResult(history, job.id, { status: sent.status, botChatId: address, error: sent.error })
    }
  }
  const base = [
    'orchestration', 'send',
    '--to', 'bot:' + (job.botId || job.botName || ''),
    '--type', 'handoff',
    '--subject', job.name,
    '--body=' + bodyText
  ]
  const dispatcher = await ensureDispatcher(history, cli)
  const senders = dispatcher ? [dispatcher, undefined] : [undefined]
  for (const from of senders) {
    const args = [...base]
    if (from) args.push('--from', from)
    // The concise receipt omits the chat address that received the handoff.
    args.push('--full', '--json')
    const operation: DispatchOperation = from ? { kind: 'handoff', from } : { kind: 'handoff' }
    const sent = await runDispatchMutation(history, job, operation, args, cli, { timeoutMs: 180000, withoutCaller: !!from })
    if (!sent) return
    if (sent.status !== 'confirmed') {
      if (from && sent.status === 'failed') continue
      return recordDispatchResult(history, job.id, { status: sent.status, error: sent.error })
    }
    await recordDispatchResult(history, job.id, handoffDelivery(from, sent.result))
    const receiptSender = sent.result.message?.from_handle
    const sender = terminalHandle(receiptSender) || recordedSessionAddress(receiptSender) || from
    if (!address && job.botId && cli.server && sender) {
      void learnHome(history, cli, sender, job.botId, job.botName || '', handoffMessageId(sent.result)!).catch(() => {})
    }
    return
  }
}

function attachmentsDir(): string {
  return resolve(tmpdir(), 'orca-dispatch-attachments')
}

const MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024
const ATT_MIME_EXT: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' }

function isSavedImageName(name: unknown): name is string {
  return typeof name === 'string' && /^[a-z0-9_-]+\.(png|jpe?g|webp|gif)$/i.test(name)
}

async function createAttachmentsDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 })
  if (!(await lstat(dir)).isDirectory()) throw new Error('attachments folder is unavailable')
}

async function attachmentFileError(dir: string, name: string): Promise<string | null> {
  if (!isSavedImageName(name)) return 'is not a supported saved image'
  const folder = await lstat(dir).catch(() => null)
  const file = folder?.isDirectory() ? await lstat(join(dir, name)).catch(() => null) : null
  if (!file?.isFile()) return 'file not found'
  if (file.size > MAX_ATTACHMENT_BYTES) return 'is too large (max 8 MB)'
  return null
}

async function jobAttachments(history: JobHistory, id: string) {
  const job = (await listJobs(history)).find((j) => j.id === id)
  if (!job) throw new Error('this job is no longer in history')
  const dir = attachmentsDir()
  const names = Array.isArray(job.attachments) ? job.attachments : []
  const attachments = await Promise.all(names.map(async (name, i) => {
    if (!isSavedImageName(name)) return { name: 'Saved image ' + (i + 1), available: false }
    return { name, available: !(await attachmentFileError(dir, name)) }
  }))
  return { attachments }
}

/** Chunked uploads: the panel frame caps each message at ~65 KB, so images arrive in pieces. */
const attachmentSessions = new Map<string, { ext: string; partPath: string; nextIndex: number; size: number; createdAt: number }>()

async function attachmentBegin(name: string, type: string): Promise<{ id: string }> {
  const now = Date.now()
  for (const [id, s] of attachmentSessions) if (now - s.createdAt > 10 * 60 * 1000) attachmentSessions.delete(id)
  const ext = ATT_MIME_EXT[String(type || '').trim().toLowerCase()] || (/\.(png|jpe?g|webp|gif)$/i.exec(String(name || ''))?.[1] || '').toLowerCase().replace('jpeg', 'jpg')
  if (!ext) throw new Error('attachment type is not a supported image')
  const dir = attachmentsDir()
  await createAttachmentsDir(dir)
  const id = Math.random().toString(16).slice(2, 14) + Math.random().toString(16).slice(2, 8)
  const partPath = join(dir, id + '.part')
  await writeFile(partPath, Buffer.alloc(0), { flag: 'wx', mode: 0o600 })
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
  if (s.size > MAX_ATTACHMENT_BYTES) throw new Error('attachment is too large (max 8 MB)')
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

async function saveAttachments(
  history: JobHistory, jobId: string, atts: NonNullable<DispatchInput['attachments']>, signal?: AbortSignal
): Promise<{ names: string[]; suffix: string }> {
  const dir = attachmentsDir()
  const names: string[] = []
  let suffix = ''
  for (let i = 0; i < atts.length; i++) {
    signal?.throwIfAborted()
    const att = atts[i]
    const label = 'attachment ' + (i + 1)
    let full: string
    if (att?.sourceJobId !== undefined) {
      const source = (await listJobs(history)).find((job) => job.id === att.sourceJobId)
      const name = att.name
      const recorded = Array.isArray(source?.attachments) && source.attachments.includes(name)
      if (!recorded || await attachmentFileError(dir, name)) {
        const image = isSavedImageName(name) ? '"' + name + '"' : String(i + 1)
        throw new Error('Saved image ' + image + ' is unavailable. Remove it or reattach it before dispatching.')
      }
      full = join(dir, name)
    } else if (typeof att?.path === 'string' && att.path) {
      full = resolve(att.path)
      if (dirname(full) !== dir) throw new Error(label + ' path is outside the attachments folder')
      const error = await attachmentFileError(dir, basename(full))
      if (error) throw new Error(label + ' ' + error)
    } else {
      const m = /^data:image\/(png|jpeg|webp|gif);base64,(.+)$/s.exec(att?.dataUrl || '')
      if (!m) throw new Error(label + ' is not a supported image')
      const blob = Buffer.from(m[2], 'base64')
      if (blob.length > MAX_ATTACHMENT_BYTES) throw new Error(label + ' is too large (max 8 MB)')
      const ext = m[1] === 'jpeg' ? 'jpg' : m[1]
      // Use the job ID so a later legacy upload cannot overwrite a recorded image.
      full = join(dir, jobId + '-' + i + '.' + ext)
      await createAttachmentsDir(dir)
      signal?.throwIfAborted()
      await writeFile(full, blob, { flag: 'wx', mode: 0o600 })
    }
    names.push(basename(full))
    suffix += '\n\n[Attached image: ' + full + ' — please view it]'
  }
  return { names, suffix }
}

function checkSubmissionId(submissionId: unknown): asserts submissionId is string {
  if (typeof submissionId !== 'string' || !submissionId.trim() || submissionId.length > 128) {
    throw new Error('invalid submission ID')
  }
}

async function dispatchSend(history: JobHistory, input: DispatchInput, signal?: AbortSignal): Promise<{ job: DispatchJob }> {
  signal?.throwIfAborted()
  const capturedCli = captureOrcaCli()
  const prompt = String(input.prompt || '')
  const mode = String(input.mode || 'worktree').trim().toLowerCase()
  if (!['worktree', 'bot', 'floating'].includes(mode)) throw new Error('unknown mode: ' + mode)
  if (!prompt.trim()) throw new Error('prompt is empty')
  if (prompt.length > MAX_PROMPT_LENGTH) throw new Error('prompt too long (max ' + MAX_PROMPT_LENGTH + ' chars)')
  const rawAtts = input.attachments
  if (rawAtts !== undefined && (!Array.isArray(rawAtts) || rawAtts.length > 4)) {
    throw new Error('attachments must be a list of at most 4 images')
  }

  const source = input.sourceJobId === undefined ? undefined : (await listJobs(history)).find((j) => j.id === input.sourceJobId)
  if (input.sourceJobId !== undefined && !source) throw new Error('this job is no longer in history')
  const cli = source ? await jobCli(history, source, signal) : await capturedCli.current(signal)
  const projects = mode === 'worktree' || input.projectId ? await fetchProjects(cli, signal) : []
  const projById = new Map(projects.map((p) => [p.id, p]))
  if (mode === 'worktree' && !projById.has(String(input.projectId || ''))) {
    throw new Error('unknown project: ' + input.projectId)
  }
  if (input.projectId && !projById.has(String(input.projectId))) {
    throw new Error('unknown project: ' + input.projectId)
  }
  const existingWid = mode === 'worktree' && typeof input.worktreeId === 'string' ? input.worktreeId.trim() : ''
  if (existingWid) {
    const known = await listWorktreeRows(history, cli, signal)
    signal?.throwIfAborted()
    const row = known.find((w) => w.id === existingWid)
    if (!row) throw new Error('unknown worktree: ' + existingWid)
    if (row.projectId !== input.projectId) {
      throw new Error('worktree ' + existingWid + ' is not in project ' + input.projectId)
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
  if (input.submissionId !== undefined) job.submissionId = input.submissionId

  let agentPrompt = prompt
  if (Array.isArray(rawAtts) && rawAtts.length) {
    const saved = await saveAttachments(history, job.id, rawAtts, signal)
    job.attachments = saved.names
    agentPrompt = prompt + saved.suffix
  }

  let botBody = ''
  if (mode === 'bot') {
    const bots = await fetchBots(cli, signal)
    const ref = String(input.botId || input.botName || '')
    const bot = input.botId
      ? bots.find((b) => b.id === ref)
      : bots.find((b) => ref && (b.id === ref || b.name === ref))
    if (!bot) throw new Error('unknown bot: ' + ref)
    if (bot.paused) throw new Error('bot is paused: ' + bot.name)
    job.botId = bot.id
    job.botName = bot.name
    job.agent = bot.agent
    // Project context is opt-in: only an explicit projectId from the panel is attached.
    botBody = botDispatchBody(agentPrompt, job.projectName, input.projectId)
  } else {
    const agents = await fetchAgents(cli, signal)
    const agentIds = agents.map((a) => a.id)
    let agent = String(input.agent || '').trim()
    if (!agent) agent = (agents.find((a) => a.default) || agents[0] || {}).id || ''
    if (!agentIds.includes(agent)) throw new Error('unknown agent: ' + agent)
    job.agent = agent
    const modelId = String(input.modelId || '').trim()
    const effort = String(input.effort || 'default').trim().toLowerCase()
    if (modelId) {
      const catalog = await fetchModels(cli, agent, signal)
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

  signal?.throwIfAborted()
  await saveJobs(history, (jobs) => {
    // Check at the front of the write queue. Once issued, storage.set cannot be cancelled;
    // if it commits, this job owns the dispatch even if the panel has stopped waiting.
    signal?.throwIfAborted()
    return [...jobs, { ...job, cliServer: cli.server, dispatchProgress: { stage: 'ready' } }]
  })
  if (!cli.server) history.pairingCodeJobs.set(job.id, cli)

  void (async () => {
    try {
      if (mode === 'worktree') await doWorktree(history, cli, job, agentPrompt)
      else if (mode === 'floating') await launchInWorkspace(history, cli, job, agentPrompt, FLOATING_WORKSPACE_ID)
      else await doBot(history, cli, job, botBody)
    } catch (e) {
      const message = String((e as any)?.message || e).slice(0, 350)
      const saved = await updateJob(history, job.id, (current) => {
        const stage = current.dispatchProgress?.stage
        if (stage === 'result') return current
        return settledJob(current, stage === 'ready'
          ? { status: 'failed', error: 'Dispatch did not start: ' + message }
          : { status: 'unknown', error: 'Delivery unknown: ' + message })
      })
      if (!saved) throw e
    }
  })().catch((e) => history.orca.log('Saving dispatch result: ' + String(e?.message || e)))
  return { job: { ...job } }
}

/* ---------------- worktrees, open, follow-up, delete ---------------- */

/** Worktrees the panel can target, from Orca's workspace list (falling back to the CLI). */
async function listWorktreeRows(history: JobHistory, cli: OrcaCli, signal?: AbortSignal): Promise<WorktreeT[]> {
  const { orca } = history
  if (onPanelServer(history, cli.server) && orca.host.has('workspace.list')) {
    try {
      const res: AnyRec = await orca.host.call('workspace.list', { includeStatus: true }, { signal })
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
  const { rc, parsed, stdout, stderr } = await cli.run(['worktree', 'list', '--json'], { timeoutMs: 60000, signal })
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

async function activeBotChat(cli: OrcaCli, bot: string): Promise<string | null> {
  const { rc, parsed } = await cli.run(['bot', 'chats', '--bot', bot, '--json'], { timeoutMs: 60000 })
  if (rc !== 0 || !parsed) return null
  const chats: AnyRec[] = (dig(parsed, 'result', 'chats') || []).filter((c: AnyRec) => c?.id && !c.closed)
  const home = chats.find((c) => c.home) || chats[0]
  return home ? String(home.id) : null
}

function recordedBotSession(job: DispatchJob): string | null {
  if (job.surface === 'home-chat' && typeof job.botChatId === 'string') {
    return recordedSessionAddress(job.botChatId.replace(/^chat:/, ''))
  }
  // For handoffs only the send receipt identifies the destination. Older botChatId values
  // may have been filled by opening a job in whichever chat was current.
  if (job.surface === 'bot-chat') return recordedSessionAddress(job.handle)
  return null
}

/** Open any dispatched job: its worktree, floating chat, or bot chat. */
async function openJob(history: JobHistory, input: { id?: string; worktreeId?: string }): Promise<{ ok: boolean }> {
  const { orca } = history
  const jobs = await listJobs(history)
  let job = input?.id ? jobs.find((j) => j.id === String(input.id)) : undefined
  if (input?.id && !job) throw new Error('unknown job: ' + input.id)
  if (!job && input?.worktreeId) {
    // Older panels pass a worktree ID alone. A history match still needs a proven server.
    const matches = jobs.filter((j) => j.mode === 'worktree' && j.worktreeId === input.worktreeId)
    job = matches[0]
    if (job && matches.length > 1) {
      const key = job.cliServer && serverKey(job.cliServer)
      if (!key || matches.some((j) => !j.cliServer || serverKey(j.cliServer) !== key)) {
        throw new Error('This worktree ID belongs to jobs without one verified Orca server. Open the job by ID.')
      }
    }
  }
  const cli = job ? await jobCli(history, job) : await captureOrcaCli().current()

  async function activateWorkspace(wid: string): Promise<{ ok: boolean }> {
    await cli.verifyServer?.()
    const reply = await cli.run(['worktree', 'activate', '--worktree', 'id:' + wid, '--json'], { timeoutMs: 120000 })
    const result = resultFrom(reply)
    if (reply.rc !== 0 || !result) throw new Error(orcaError(reply.parsed, reply.stdout, reply.stderr, reply.rc))
    if (result.worktreeId && result.worktreeId !== wid) throw new Error('Orca opened a different workspace.')
    return { ok: true }
  }
  if (job?.mode === 'worktree' || (!job && input?.worktreeId)) {
    const wid = job ? job.worktreeId : input.worktreeId
    if (!wid) throw new Error('this job has no worktree to open')
    return activateWorkspace(wid)
  }
  if (job?.mode === 'floating') {
    const handle = terminalHandle(job.handle)
    if (handle) {
      const reply = await cli.run(['terminal', 'switch', '--terminal', handle, '--json'], { timeoutMs: 60000 })
      const focus = resultFrom(reply)?.focus
      if (reply.rc === 0 && focus?.handle) {
        if (focus.handle !== handle) throw new Error('Orca opened a different terminal.')
        if (focus.navigated !== false) return { ok: true }
      }
    }
    if (onPanelServer(history, cli.server) && orca.host.has('commands.run')) {
      try {
        await orca.host.call('commands.run', { action: 'floatingWorkspace.maximize' })
        return { ok: true }
      } catch {}
    }
    return activateWorkspace(job.worktreeId || FLOATING_WORKSPACE_ID)
  }
  if (job?.mode === 'bot') {
    let chatId = recordedBotSession(job) || job.botChatId || null
    if (!chatId && job.botId && job.botName) {
      chatId = await botHomeSession(history, cli, job.botId, job.botName).catch(() => null)
    }
    const bot = job.botId || job.botName
    if (!chatId && bot) chatId = await activeBotChat(cli, bot)
    if (!chatId) throw new Error('no open chat found for ' + (job.botName || bot || 'this bot'))
    const args = ['bot', 'chats', 'open', chatId]
    if (bot) args.push('--bot', bot)
    args.push('--focus', '--json')
    await cli.verifyServer?.()
    const reply = await cli.run(args, { timeoutMs: 60000 })
    const result = resultFrom(reply)
    if (reply.rc !== 0 || !result) throw new Error(orcaError(reply.parsed, reply.stdout, reply.stderr, reply.rc))
    if (typeof result.chatId === 'string' && result.chatId.replace(/^chat:/, '') !== chatId.replace(/^chat:/, '')) {
      throw new Error('Orca opened a different bot chat.')
    }
    return { ok: true }
  }
  throw new Error('this job has nothing to open')
}

async function sendChatFollowup(cli: OrcaCli, address: string, text: string): Promise<void> {
  const sent = await runMutation('chat', ['agent', 'send', address, '--text=' + text, '--json'], cli.invocation({
    timeoutMs: 120000
  }))
  requireFollowupReceipt(sent)
}

function requireFollowupReceipt(sent: MutationReply): void {
  if (sent.status === 'failed') throw new Error('Follow-up was not sent: ' + sent.error)
  if (sent.status === 'unknown') throw new Error(sent.error + ' Check the original conversation before sending again.')
}

/** Sends a follow-up into the dispatched job's chat session, terminal or bot chat. */
async function followupJob(history: JobHistory, input: { id: string; text: string }): Promise<{ ok: boolean; via: string }> {
  const text = String(input?.text || '').trim()
  if (!text) throw new Error('follow-up message is empty')
  if (text.length > 4000) throw new Error('follow-up message is too long (max 4000 chars)')
  const job = (await listJobs(history)).find((j) => j.id === String(input?.id || ''))
  if (!job) throw new Error('unknown job: ' + input?.id)
  if (!tracksLiveStatus(job)) throw new Error('this job has no verified original delivery')
  if (job.mode === 'bot') {
    const address = recordedBotSession(job)
    if (!address) throw new Error('this job has no verified original bot chat')
    await sendChatFollowup(await jobCli(history, job), address, text)
    return { ok: true, via: 'bot chat' }
  }

  const chat = job.surface === 'structured' ? structuredLaunchAddress(job.handle) : null
  if (chat) {
    await sendChatFollowup(await jobCli(history, job), chat, text)
    return { ok: true, via: 'chat session' }
  }

  const terminal = job.surface === 'terminal' ? terminalHandle(job.handle) : null
  if (terminal) {
    const cli = await jobCli(history, job)
    const args = ['orchestration', 'send', '--to', terminal, '--type', 'handoff', '--subject=' + (job.name || 'Follow-up'), '--body=' + text]
    const from = cli.remote ? await ensureDispatcher(history, cli) : null
    if (from) args.push('--from', from)
    const sent = await runMutation('handoff', [...args, '--full', '--json'], cli.invocation({ timeoutMs: 120000, withoutCaller: !!from }))
    requireFollowupReceipt(sent)
    return { ok: true, via: 'terminal handoff' }
  }
  throw new Error('this job has no verified original chat or terminal recipient')
}

async function deleteJobs(history: JobHistory, input: { id?: string; mode?: 'failed' | 'all' }): Promise<{ jobs: DispatchJob[]; removed: number }> {
  let removed = 0
  await saveJobs(history, (current) => {
    let next: StoredJob[]
    if (input?.id) {
      const id = String(input.id)
      next = current.filter((j) => j.id !== id)
      if (next.length === current.length) throw new Error('unknown job: ' + id)
    } else if (input?.mode === 'failed') {
      next = current.filter((j) => j.status !== 'failed')
    } else if (input?.mode === 'all') {
      next = []
    } else {
      throw new Error('jobs.delete needs an id or a mode (failed or all)')
    }
    removed = current.length - next.length
    return next
  })
  await updateStatusBar(history)
  const jobs = await listJobs(history)
  return { jobs: jobs.map(publicJob), removed }
}

/* ---------------- classifier routing ---------------- */

let routeCatalogCache: { key: string; ts: number; opts: { value: string; label: string; desc: string; icon: string | null }[] } | undefined
const routeCache = new Map<string, { ts: number; out: any }>()
let routeConfigVersion = 0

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

async function routeCatalog(cli: OrcaCli): Promise<{ value: string; label: string; desc: string; icon: string | null }[]> {
  const key = cli.server ? serverKey(cli.server) : null
  const now = Date.now()
  if (key && routeCatalogCache?.key === key && now - routeCatalogCache.ts < 60000) return routeCatalogCache.opts
  const repos: Record<string, string> = {}
  try {
    const { parsed } = await cli.run(['repo', 'list', '--json'], { timeoutMs: 60000 })
    for (const r of dig(parsed, 'result', 'repos') || []) {
      if (r?.id && r?.path) repos[r.id] = r.path
    }
  } catch {}
  const opts: { value: string; label: string; desc: string; icon: string | null }[] = []
  for (const p of await fetchProjects(cli)) {
    let path: string | undefined
    for (const rid of (p as any).sourceRepoIds || []) {
      if (repos[rid]) { path = repos[rid]; break }
    }
    opts.push({
      value: 'project:' + p.id,
      label: p.displayName,
      desc: (!cli.remote && await readmeDesc(path)) || p.displayName,
      icon: p.icon || null
    })
  }
  for (const b of await fetchBots(cli)) {
    if (b.paused) continue
    opts.push({ value: 'bot:' + b.id, label: b.name, desc: (b.specialty || b.name).slice(0, 300), icon: b.icon || null })
  }
  opts.push({ value: 'floating', label: 'Floating window', desc: "General chat in Orca's floating workspace, no project or bot", icon: null })
  if (key) routeCatalogCache = { key, ts: now, opts }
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

function labelPattern(label: string): string {
  return label.split(/[ \t]+/).map((word) => {
    // Allow "Mr Eggbot" for "Mr. Eggbot", without treating arbitrary punctuation as optional.
    if (/^(?:mr|mrs|ms|dr)\.?$/i.test(word)) return word.replace(/\.$/, '') + '\\.?'
    return word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  }).join('[ \\t]+')
}

function findAddressEdit(text: string, target: { value: string; label: string }): AddressEdit | undefined {
  const label = target.label.trim()
  if (!label || /[\r\n\u2028\u2029]/.test(label)) return undefined
  const space = '[ \\t]+'
  const address = `(?:the${space})?${labelPattern(label)}`
  // A standalone "say hi to <target>" keeps the original greeting and its punctuation.
  const greeting = new RegExp(`^say${space}(hi|hello|hey)${space}to${space}${address}([.!?]*\\s*)$`, 'iu').exec(text)
  if (greeting) {
    return { prefix: text.slice(0, text.length - greeting[2].length), replacement: greeting[1] }
  }

  const delimiter = '(?:[ \\t]*[:,—]|[ \\t]+-)'
  const routingVerb = `(?:dispatch|route|send|run|do)${space}`
  const routingObject = `(?:this${space})?(?:(?:task|thing)${space})?`
  const prefixes = [
    // "ask Pocket Log to log my lunch"
    `(?:ask|tell)${space}${address}${space}to`,
    // "dispatch this task in handshook: fix login" or "in handshook, fix login"
    `(?:${routingVerb}${routingObject}(?:in|into|to)${space}|in${space})${address}${delimiter}`,
    // "Pocket Log: log my lunch" or "send Pocket Log: log my lunch"
    `(?:(?:send|route|dispatch|ask|tell)${space})?${address}${delimiter}`
  ]
  if (target.value === 'floating') {
    prefixes.push(`dispatch${space}a${space}floating${space}session${space}to`)
  }
  // Consume one separator, then copy the entire body, including its indentation.
  const prefix = new RegExp(`^(?:${prefixes.join('|')})(?:\\r\\n|[ \\t\\r\\n])`, 'iu').exec(text)
  if (!prefix || !text.slice(prefix[0].length).trim()) return undefined
  return { prefix: prefix[0], replacement: '' }
}

const CLEANUP_INSTRUCTIONS = 'Copy the task body verbatim, including punctuation and line breaks. Keep the original task if no explicit address is present. Examples: say hi to Mr Eggbot -> hi; ask Pocket Log to log my lunch -> log my lunch; dispatch a floating session to plan my day -> plan my day.'

async function fetchJson(url: string, payload: unknown, key: string, timeoutMs = 2500): Promise<any> {
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), timeoutMs)
  try {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (key) headers.Authorization = 'Bearer ' + key
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: ctl.signal,
      redirect: 'error'
    }).catch(() => {
      throw new Error(ctl.signal.aborted ? 'Provider request timed out' : 'Provider request failed')
    })
    // Provider error bodies can echo credentials from the request.
    if (!res.ok) throw new Error('HTTP ' + res.status)
    return await res.json().catch(() => ({}))
  } finally {
    clearTimeout(timer)
  }
}

async function classifyJev(text: string, hasAtt: boolean, opts: { value: string; label: string; desc: string }[], orca: OrcaWorkerApi, cfg: ModelConfig, timeoutMs: number): Promise<{ choice: string; confidence: number; model?: string; cleanedPrompt?: string } | null> {
  const criteria: Record<string, string> = {}
  for (const o of opts) criteria[o.value] = (o.label + ' — ' + o.desc).slice(0, 300)
  const data = await fetchJson(cfg.endpoint + '/v1/systemone', {
    model: cfg.model,
    state: await routeState(orca, text, hasAtt, opts),
    questions: {
      route: {
        type: 'choice',
        instructions: 'Which single target should receive this task? Projects are for code changes in a repo worktree; bots are named assistants for their specialty (status, logging, social, job search); Floating window is a general chat with no project or bot.',
        criteria
      }
    }
  }, cfg.key, timeoutMs)
  const ans = (data?.answers || {}).route || {}
  if (!criteria[ans.choice]) throw new Error('invalid choice from provider')
  const conf = ans.confidence ?? (ans.probabilities || {})[ans.choice] ?? 0
  const model = typeof data.model === 'string' && !data.model.includes(cfg.key) ? data.model : cfg.model
  return { choice: ans.choice, confidence: Number(conf), model }
}

async function classifyOpenAI(text: string, hasAtt: boolean, opts: { value: string; label: string; desc: string }[], orca: OrcaWorkerApi, cfg: ModelConfig, timeoutMs: number): Promise<{ choice: string; confidence: number; model?: string; cleanedPrompt?: string } | null> {
  const { endpoint, key, model } = cfg
  const values = opts.map((o) => o.value)
  const payload: AnyRec = {
    model,
    messages: [
      { role: 'system', content: 'You route tasks to exactly one listed target. Reply with JSON only: {"target":"<one of the listed values>","confidence":0..1,"cleanedPrompt":"<original task or task with only explicit addressing of the chosen target removed>"}. ' + CLEANUP_INSTRUCTIONS },
      { role: 'user', content: await routeState(orca, text, hasAtt, opts) }
    ],
    temperature: 0
  }
  let data: any
  try {
    data = await fetchJson(endpoint + '/chat/completions', { ...payload, response_format: { type: 'json_object' } }, key, timeoutMs)
  } catch {
    data = await fetchJson(endpoint + '/chat/completions', payload, key, timeoutMs)
  }
  const content = dig(data, 'choices', 0, 'message', 'content')
  if (typeof content !== 'string') throw new Error('no completion content')
  const cleaned = content.trim().replace(/^```(?:json)?|```$/gm, '').trim()
  let parsed: AnyRec
  try {
    parsed = JSON.parse(cleaned)
  } catch {
    throw new Error('Invalid completion JSON')
  }
  if (!values.includes(parsed.target)) throw new Error('invalid choice from provider')
  const conf = parseFloat(parsed.confidence)
  const cp = typeof parsed.cleanedPrompt === 'string' ? parsed.cleanedPrompt : undefined
  return { choice: parsed.target, confidence: Number.isFinite(conf) ? Math.min(1, Math.max(0, conf)) : 0, model, cleanedPrompt: cp }
}

async function cleanupPromptLLM(text: string, targetLabel: string, ccfg: ModelConfig, timeoutMs: number): Promise<string | null> {
  const { endpoint, key, model } = ccfg
  if (!endpoint || !model || (!key && ccfg.provider !== 'ollama')) return null
  try {
    const payload: AnyRec = {
      model,
      messages: [
        { role: 'system', content: 'Reply with JSON only: {"cleanedPrompt":"<original task or task with only explicit addressing of the chosen target removed>"}. ' + CLEANUP_INSTRUCTIONS },
        { role: 'user', content: 'Routed to: ' + targetLabel + '\nInstruction: ' + text }
      ],
      temperature: 0
    }
    let data: any
    try {
      data = await fetchJson(endpoint + '/chat/completions', { ...payload, response_format: { type: 'json_object' } }, key, timeoutMs)
    } catch {
      data = await fetchJson(endpoint + '/chat/completions', payload, key, timeoutMs)
    }
    const content = dig(data, 'choices', 0, 'message', 'content')
    if (typeof content !== 'string' || !content.trim()) return null
    const raw = content.trim().replace(/^```(?:json)?|```$/gm, '').trim()
    try {
      const parsed = JSON.parse(raw)
      return typeof parsed?.cleanedPrompt === 'string' ? parsed.cleanedPrompt : null
    } catch {
      return raw.replace(/^"|"$/g, '').trim() || null
    }
  } catch {
    return null
  }
}

async function classifyRoute(orca: OrcaWorkerApi, text: string, hasAtt: boolean): Promise<any> {
  const version = routeConfigVersion
  const { router: cfg, cleanup: cleanupCfg, threshold, timeoutMs } = await loadRoutingConfig(orca)
  const provider = cfg.provider
  const baseOut: any = { targetValue: null, suggestedValue: null, label: null, icon: null, confidence: 0, cleanedPrompt: text, provider }
  if (provider === 'off' || !text.trim()) {
    baseOut.reason = 'off'
    return baseOut
  }
  if (!cfg.endpoint) return { ...baseOut, reason: 'unavailable', detail: 'Invalid classifier base URL' }
  if (!cfg.key && provider !== 'ollama') {
    return { ...baseOut, reason: 'unavailable', detail: 'Enter an API key for the selected classifier provider and base URL' }
  }
  if (!cfg.model) return { ...baseOut, reason: 'unavailable', detail: 'Missing classifier model' }

  const examples = await loadRouteExamples(orca)
  const cli = await captureOrcaCli().current()
  const cacheKey = cli.server ? JSON.stringify([
    serverKey(cli.server),
    provider, cfg.endpoint, cfg.keySource, cfg.model,
    cleanupCfg.provider, cleanupCfg.endpoint, cleanupCfg.keySource, cleanupCfg.model,
    threshold, text, hasAtt, examples.length
  ]) : null
  const hit = cacheKey ? routeCache.get(cacheKey) : undefined
  if (hit && Date.now() - hit.ts < 300000) return hit.out
  const opts = await routeCatalog(cli)
  // Bound provider input without breaking a surrogate pair at the preview boundary.
  const splitsPair = (text.codePointAt(ROUTE_PREVIEW_LENGTH - 1) ?? 0) > 0xffff
  const preview = text.slice(0, splitsPair ? ROUTE_PREVIEW_LENGTH - 1 : ROUTE_PREVIEW_LENGTH)
  let result: { choice: string; confidence: number; model?: string; cleanedPrompt?: string } | null = null
  let err = ''
  try {
    if (provider === 'jev') result = await classifyJev(preview, hasAtt, opts, orca, cfg, timeoutMs)
    else result = await classifyOpenAI(preview, hasAtt, opts, orca, cfg, timeoutMs)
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
  // Jev only routes; an LLM router proposes cleanup in the same call.
  const proposed = provider === 'jev' && cleanupCfg.provider !== 'off'
    ? await cleanupPromptLLM(preview, opt?.label ?? result.choice, cleanupCfg, timeoutMs)
    : result.cleanedPrompt
  // An unchanged preview opts out of cleanup. Any edit is verified against the full task.
  const addressEdit = opt && proposed !== preview ? findAddressEdit(text, opt) : undefined
  const cleanedPrompt = addressEdit ? addressEdit.replacement + text.slice(addressEdit.prefix.length) : text
  const out: any = {
    targetValue: conf >= threshold ? result.choice : null,
    suggestedValue: result.choice,
    label: opt ? opt.label : result.choice,
    icon: opt ? opt.icon : null,
    confidence: conf,
    cleanedPrompt,
    addressEdit,
    provider,
    model: result.model || cfg.model
  }
  if (conf < threshold) out.reason = 'low_confidence'
  if (cacheKey && version === routeConfigVersion) routeCache.set(cacheKey, { ts: Date.now(), out })
  return out
}

export default function activate(orca: OrcaWorkerApi): void {
  const history: JobHistory = {
    orca,
    jobsCache: null,
    jobsWrite: Promise.resolve(),
    interruptedJobs: null,
    recovery: null,
    localServer: serverKey(captureOrcaCli().localServer),
    pairingCodeJobs: new Map(),
    dispatchers: new Map(),
    dispatcherWrite: Promise.resolve(),
    botHomesWrite: Promise.resolve(),
    statusBarKey: '',
    notifiedStates: new Set(),
    lastReconcileAt: 0
  }
  routeCache.clear()

  // Each panel save computes its credential scope from one settings snapshot.
  let configWrite = Promise.resolve()
  function updateConfig(write: () => Promise<RoutingConfigSummary>) {
    const update = configWrite.then(write).finally(() => {
      ++routeConfigVersion
      routeCache.clear()
    })
    configWrite = update.then(() => {}, () => {})
    return update
  }

  // Ctrl+E / Ctrl+Shift+E rotate the panel's target without opening it.
  orca.commands.register('dispatch.cycleNext', async () => {
    orca.panels.post('target.cycle', { dir: 1 })
    return 'Next dispatch target'
  })
  orca.commands.register('dispatch.cyclePrev', async () => {
    orca.panels.post('target.cycle', { dir: -1 })
    return 'Previous dispatch target'
  })

  // The SDK event identifies a terminal pane. Its sessionId is for agent.resume.
  orca.events.on('agent.status.changed', async (payload) => {
    try {
      const terminal = terminalHandle(payload?.terminalId)
      const state = mapLiveState(payload?.mainAgent?.state || payload?.state)
      if (!terminal || !state) return
      await setTerminalLive(history, terminal, state, payload.mainAgent?.outcome)
    } catch (e: any) {
      orca.log('agent.status.changed: ' + String(e?.message || e))
    }
  })

  orca.panels.handle('targets.get', async () => {
    const cli = await captureOrcaCli().current()
    const [projects, bots] = await Promise.all([fetchProjects(cli), fetchBots(cli)])
    return { projects, bots }
  })

  orca.panels.handle('agents.get', async () => ({ agents: await fetchAgents(await captureOrcaCli().current()) }))

  orca.panels.handle('models.get', async ({ agent }: { agent: string }) => ({ models: await fetchModels(await captureOrcaCli().current(), agent) }))

  orca.panels.handle('jobs.get', async () => {
    void reconcileInterruptedDispatches(history)
    try {
      await reconcileLiveStatus(history)
    } catch {}
    const jobs = await listJobs(history)
    return { jobs: jobs.map(publicJob) }
  })

  orca.panels.handle('worktrees.get', async () => {
    const cli = await captureOrcaCli().current().catch(() => null)
    if (!cli) return { worktrees: [], currentWorkspaceId: null }
    let worktrees: WorktreeT[] = []
    try {
      worktrees = await listWorktreeRows(history, cli)
    } catch {}
    let currentWorkspaceId: string | null = null
    if (onPanelServer(history, cli.server) && orca.host.has('workspace.readContext')) {
      try {
        const ctx: AnyRec | null = await orca.host.call('workspace.readContext')
        currentWorkspaceId = ctx?.workspaceId ? String(ctx.workspaceId) : null
      } catch {}
    }
    return { worktrees, currentWorkspaceId }
  })

  const pendingSubmissions = new Map<string, Promise<{ job: DispatchJob }>>()
  async function acceptedJob(submissionId: string): Promise<DispatchJob | null> {
    const job = (await listJobs(history)).find((j) => j.submissionId === submissionId)
    return job ? publicJob(job) : null
  }

  orca.panels.handle('dispatch.send', async (input: DispatchInput, context) => {
    const signal = context?.signal
    signal?.throwIfAborted()
    const { submissionId } = input
    if (submissionId === undefined) return dispatchSend(history, input, signal)
    checkSubmissionId(submissionId)
    const pending = pendingSubmissions.get(submissionId)
    if (pending) return pending

    // Claim the ID before preparation. Completed receipts live in job history.
    const send = Promise.resolve().then(async () => {
      const job = await acceptedJob(submissionId)
      return job ? { job } : dispatchSend(history, input, signal)
    }).finally(() => pendingSubmissions.delete(submissionId))
    pendingSubmissions.set(submissionId, send)
    return send
  })

  orca.panels.handle('dispatch.receipt', async ({ submissionId }) => {
    checkSubmissionId(submissionId)
    // A missing row is conclusive only after the submission stops trying to commit.
    await pendingSubmissions.get(submissionId)?.catch(() => {})
    return { job: await acceptedJob(submissionId) }
  })

  orca.panels.handle('job.open', async (input: { id?: string; worktreeId?: string }) => openJob(history, input))

  orca.panels.handle('job.attachments.get', ({ id }: { id: string }) => jobAttachments(history, id))

  orca.panels.handle('job.followup', async (input: { id: string; text: string }) => followupJob(history, input))

  orca.panels.handle('jobs.delete', async (input: { id?: string; mode?: 'failed' | 'all' }) => deleteJobs(history, input))

  orca.panels.handle('attachment.begin', async ({ name, type }: { name: string; type: string }) => attachmentBegin(name, type))
  orca.panels.handle('attachment.chunk', async ({ id, index, data }: { id: string; index: number; data: string }) => attachmentChunk(id, index, data))
  orca.panels.handle('attachment.finish', async ({ id }: { id: string }) => attachmentFinish(id))

  orca.panels.handle('route.classify', async ({ text, hasAttachments }: { text: string; hasAttachments?: boolean }) => {
    const t = String(text || '')
    if (t.length > MAX_PROMPT_LENGTH) throw new Error('prompt too long (max ' + MAX_PROMPT_LENGTH + ' chars)')
    if (t.trim().length < 3) return { targetValue: null, suggestedValue: null, confidence: 0, reason: 'too_short' }
    await configWrite
    return classifyRoute(orca, t, !!hasAttachments)
  })

  orca.panels.handle('route.correct', async (input: { text: string; targetValue: string; classifiedValue?: string | null }) => {
    const text = String(input.text || '').trim().slice(0, 400)
    const target = String(input.targetValue || '')
    if (!text || !target) throw new Error('text and targetValue are required')
    const opts = await routeCatalog(await captureOrcaCli().current())
    if (!opts.some((o) => o.value === target)) throw new Error('unknown target: ' + target)
    const examples = (await loadRouteExamples(orca)).filter((e: any) => !(e.text === text && e.targetValue === target))
    examples.push({ text, targetValue: target })
    try {
      await orca.storage.set('routeExamples', examples.slice(-50))
    } catch {}
    return { ok: true }
  })

  orca.panels.handle('router.config.get', async () => {
    await configWrite
    return routingSummary(orca)
  })
  orca.panels.handle('router.config.set', (input) => updateConfig(() => saveRoutingConfig(orca, input)))
  orca.panels.handle('router.config.clearKey', (input) => updateConfig(() => clearRoutingKey(orca, input.section, input)))

  orca.panels.handle('workspace.open', async ({ worktreeId }: { worktreeId: string }) => openJob(history, { worktreeId }))

  // Pending delivery and live agent status are independent; only receipts settle delivery.
  void reconcileInterruptedDispatches(history)
  void updateStatusBar(history).catch(() => {})
  void reconcileLiveStatus(history, true).catch(() => {})
}
