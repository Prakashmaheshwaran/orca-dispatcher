// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.
// The worker is a thin proxy to the local Orca Dispatch server (127.0.0.1:4789),
// which owns all dispatch logic (models, two-step launch, bot dispatcher identity).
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
export type DispatchJob = {
  id: string
  name: string
  mode: string
  status: string
  projectId?: string | null
  botId?: string | null
  projectName: string | null
  botName: string | null
  agent: string | null
  modelLabel: string | null
  effort: string | null
  note: string | null
  error: string | null
  prompt: string
  createdAt: string
  worktreeId: string | null
}
export type DispatchInput = {
  mode: string
  projectId?: string
  botId?: string
  agent?: string
  modelId?: string
  effort?: string
  prompt: string
  attachments?: { name: string; dataUrl?: string; path?: string }[]
}

declare module 'orca' {
  interface PluginRequests {
    'targets.get': { output: { projects: ProjectT[]; bots: BotT[] } }
    'agents.get': { output: { agents: AgentT[] } }
    'models.get': { input: { agent: string }; output: { models: ModelT[] } }
    'jobs.get': { output: { jobs: DispatchJob[] } }
    'dispatch.send': { input: DispatchInput; output: { job: DispatchJob } }
    'workspace.open': { input: { worktreeId: string }; output: { ok: boolean } }
    'attachment.begin': { input: { name: string; type: string }; output: { id: string } }
    'attachment.chunk': { input: { id: string; index: number; data: string }; output: { ok: boolean; received: number } }
    'attachment.finish': { input: { id: string }; output: { id: string; name: string; path: string; size: number } }
    'router.config.get': {
      output: { provider: string; model: string; baseUrl: string; threshold: number; timeoutSec: number; hasKey: boolean; keySource: string | null; cleanupProvider: string; cleanupModel: string; cleanupBaseUrl: string; cleanupHasKey: boolean; cleanupKeySource: string | null }
    }
    'router.config.set': {
      input: { provider?: string; model?: string; baseUrl?: string; threshold?: number; timeoutSec?: number; apiKey?: string | null; cleanupProvider?: string; cleanupModel?: string; cleanupBaseUrl?: string; cleanupApiKey?: string | null }
      output: { provider: string; model: string; baseUrl: string; threshold: number; timeoutSec: number; hasKey: boolean; keySource: string | null; cleanupProvider: string; cleanupModel: string; cleanupBaseUrl: string; cleanupHasKey: boolean; cleanupKeySource: string | null }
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
        reason?: string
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
  }
}
