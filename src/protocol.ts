// The panel <-> worker contract, declared once: panel/index.html and src/worker.ts both read it.
// The worker runs the local Orca CLI itself (projects, bots, worktrees, agents) and keeps every
// job in plugin storage; there is no external server.
export {}

export type ProjectT = {
  id: string
  displayName: string
  icon: string | null
  badgeColor: string | null
}
export type BotT = {
  id: string
  name: string
  agent: string | null
  paused: boolean
  specialty?: string
  chats?: number | null
  icon: string | null
  avatarCode: string | null
}
export type AgentT = { id: string; name: string; default: boolean }
export type ModelT = {
  id: string
  label: string
  isDefault: boolean
  efforts: { value: string; label: string }[]
}
/** One Orca workspace the panel can target instead of creating a new worktree. */
export type WorktreeT = {
  id: string
  name: string
  projectId: string | null
  branch: string | null
  path: string | null
  isMain?: boolean
}
/** Live state Orca reports for the agent behind a dispatched job. */
export type LiveStateT = 'working' | 'blocked' | 'waiting' | 'done'

export type DispatchJob = {
  id: string
  /** Correlates the accepted job with its submission. Absent on older jobs. */
  submissionId?: string
  name: string
  mode: string
  /** 'unknown' means Orca may already have acted and no receipt settled delivery. */
  status: string
  projectId?: string | null
  botId?: string | null
  projectName: string | null
  botName: string | null
  agent: string | null
  modelId?: string | null
  modelLabel: string | null
  effort: string | null
  note: string | null
  error: string | null
  prompt: string
  createdAt: string
  worktreeId: string | null
  /** Agent launch handle/session address or confirmed bot handoff address. Older bot rows may hold a message ID. */
  handle?: string | null
  /** Launch kind: structured or terminal for agents, home-chat or bot-chat for bots. */
  surface?: string | null
  /** Saved attachment file names handed to the agent. */
  attachments?: string[]
  /** Live status reported for the job's own terminal or Orca chat session. */
  liveState?: LiveStateT | null
  /** Launch handle verified when the status was observed. Older workspace-wide badges lack this. */
  liveRecipient?: string | null
  /** The agent's own outcome when it finished (success, failure, …). */
  liveOutcome?: string | null
  /** Session captured by a Home chat dispatch; older bot handoffs may have an open-only hint here. */
  botChatId?: string | null
  /** True when the job was launched into an existing worktree instead of a new one. */
  existingWorktree?: boolean
}
export type DispatchInput = {
  /** One ID per intentional submission. Replays return the accepted job while it is in history. */
  submissionId?: string
  /** Retry or clone using the recorded job's Orca server. */
  sourceJobId?: string
  mode: string
  projectId?: string
  botId?: string
  botName?: string
  agent?: string
  modelId?: string
  effort?: string
  prompt: string
  name?: string
  /** Launch into this existing worktree (mode: 'worktree') instead of creating one. */
  worktreeId?: string
  attachments?: {
    name: string
    dataUrl?: string
    /** Path returned by the worker for a completed image upload. */
    path?: string
    /** Reuse this filename from the given job's saved attachments. */
    sourceJobId?: string
  }[]
  handle?: string | null
  surface?: string | null
  liveState?: LiveStateT | null
  liveOutcome?: string | null
  botChatId?: string | null
  existingWorktree?: boolean
}

export type RoutingSection = 'router' | 'cleanup'
export type RoutingKeySource = 'saved in plugin' | 'environment'
export type AddressEdit = { prefix: string; replacement: string }
export type RoutingConfigSummary = {
  /** The saved choice (or inherit); provider is the effective classifier. */
  providerPreference: string
  provider: string
  model: string
  baseUrl: string
  endpoint: string | null
  threshold: number
  timeoutSec: number
  hasKey: boolean
  keySource: RoutingKeySource | null
  hasLegacyKey: boolean
  cleanupProvider: string
  cleanupModel: string
  cleanupBaseUrl: string
  cleanupEndpoint: string | null
  cleanupHasKey: boolean
  cleanupKeySource: RoutingKeySource | null
  cleanupHasLegacyKey: boolean
}
export type RoutingConfigInput = {
  provider?: string
  model?: string
  baseUrl?: string
  threshold?: number
  timeoutSec?: number
  apiKey?: string | null
  /** The recipient shown by the panel before saving a classifier key. */
  apiKeyRecipient?: { provider: string; baseUrl: string }
  cleanupProvider?: string
  cleanupModel?: string
  cleanupBaseUrl?: string
  cleanupApiKey?: string | null
}

declare module 'orca' {
  interface PluginRequests {
    'targets.get': { output: { projects: ProjectT[]; bots: BotT[] } }
    'agents.get': { output: { agents: AgentT[] } }
    'models.get': { input: { agent: string }; output: { models: ModelT[] } }
    'jobs.get': { output: { jobs: DispatchJob[] } }
    'dispatch.send': { input: DispatchInput; output: { job: DispatchJob } }
    /** Wait for an in-flight acceptance and read the retained receipt without submitting work. */
    'dispatch.receipt': { input: { submissionId: string }; output: { job: DispatchJob | null } }
    /** Open any dispatched job: worktree, floating chat or bot chat. */
    'job.open': { input: { id?: string; worktreeId?: string }; output: { ok: boolean } }
    /** Report which of the job's saved images are still available. */
    'job.attachments.get': { input: { id: string }; output: { attachments: { name: string; available: boolean }[] } }
    /** Send a follow-up message into a dispatched job's chat or terminal. */
    'job.followup': { input: { id: string; text: string }; output: { ok: boolean; via?: string } }
    'jobs.delete': { input: { id?: string; mode?: 'failed' | 'all' }; output: { jobs: DispatchJob[]; removed: number } }
    'worktrees.get': { output: { worktrees: WorktreeT[]; currentWorkspaceId: string | null } }
    /** Kept for older panels; open a worktree job by id instead. */
    'workspace.open': { input: { worktreeId: string }; output: { ok: boolean } }
    'attachment.begin': { input: { name: string; type: string }; output: { id: string } }
    'attachment.chunk': { input: { id: string; index: number; data: string }; output: { ok: boolean; received: number } }
    'attachment.finish': { input: { id: string }; output: { id: string; name: string; path: string; size: number } }
    'router.config.get': { output: RoutingConfigSummary }
    'router.config.set': { input: RoutingConfigInput; output: RoutingConfigSummary }
    'router.config.clearKey': {
      input: { section: RoutingSection; provider: string; endpoint: string | null }
      output: RoutingConfigSummary
    }
    'route.classify': {
      input: { text: string; hasAttachments?: boolean }
      output: {
        targetValue: string | null
        suggestedValue?: string | null
        label?: string | null
        icon?: string | null
        confidence: number
        cleanedPrompt?: string
        /** Prefix replacement verified against the complete task, not just the preview. */
        addressEdit?: AddressEdit
        reason?: string
        detail?: string
      }
    }
    'route.correct': {
      input: { text: string; targetValue: string; classifiedValue?: string | null }
      output: { ok: boolean }
    }
  }
  interface PluginPanelEvents {
    /** Posted by the cycle-target commands (Ctrl/⌘+E); the panel rotates its target. */
    'target.cycle': { dir: number }
    /** Posted whenever a job's stored or live state changes; open panels re-render at once. */
    'jobs.updated': { jobs: DispatchJob[] }
  }
}
