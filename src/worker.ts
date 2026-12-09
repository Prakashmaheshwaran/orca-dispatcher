// The plugin's own worker: a thin proxy to the local Orca Dispatch server.
// All dispatch logic (model two-step launch, bot dispatcher identity, Home
// Chat routing) lives in ~/orca-dispatch/server.py; this worker only relays.
import type { OrcaWorkerApi } from 'orca/worker'

const BASE = 'http://127.0.0.1:4789'
const hint =
  'Dispatch server unreachable at 127.0.0.1:4789 — start it with: ' +
  'launchctl kickstart -k gui/$(id -u)/local.orca-dispatch.server'

async function api(path: string, init?: { method?: string; body?: unknown }): Promise<Record<string, any>> {
  let res: Response
  try {
    res = await fetch(
      BASE + path,
      init?.method
        ? { method: init.method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(init.body ?? {}) }
        : undefined
    )
  } catch {
    throw new Error(hint)
  }
  const data = (await res.json().catch(() => ({}))) as Record<string, any>
  if (!res.ok) throw new Error(String(data.error || 'HTTP ' + res.status))
  return data
}

export default function activate(orca: OrcaWorkerApi): void {
  // Ctrl+E / Ctrl+Shift+E rotate the panel's target without opening it.
  orca.commands.register('dispatch.cycleNext', async () => {
    orca.panels.post('target.cycle', { dir: 1 })
    return 'Next dispatch target'
  })
  orca.commands.register('dispatch.cyclePrev', async () => {
    orca.panels.post('target.cycle', { dir: -1 })
    return 'Previous dispatch target'
  })

  orca.panels.handle('targets.get', async () => {
    const [p, b] = await Promise.all([api('/api/projects'), api('/api/bots')])
    return { projects: p.projects, bots: b.bots }
  })

  orca.panels.handle('agents.get', async () => {
    const a = await api('/api/agents')
    return { agents: a.agents }
  })

  orca.panels.handle('models.get', async ({ agent }) => {
    const m = await api('/api/models?agent=' + encodeURIComponent(agent))
    return { models: m.models }
  })

  orca.panels.handle('jobs.get', async () => {
    const j = await api('/api/jobs')
    return { jobs: j.jobs }
  })

  orca.panels.handle('dispatch.send', async (input) => {
    const d = await api('/api/dispatch', { method: 'POST', body: input })
    return { job: d.job }
  })

  orca.panels.handle('route.classify', async ({ text, hasAttachments }) => {
    const r = await api('/api/route', { method: 'POST', body: { text, hasAttachments: !!hasAttachments } })
    return r as any
  })

  orca.panels.handle('route.correct', async (input) => {
    await api('/api/route/correct', { method: 'POST', body: input })
    return { ok: true }
  })

  orca.panels.handle('workspace.open', async ({ worktreeId }) => {
    await api('/api/open', { method: 'POST', body: { worktreeId } })
    return { ok: true }
  })
}
