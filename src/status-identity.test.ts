import { test, type TestContext } from 'node:test'
import type { HostResult, PluginEvents } from 'orca/host'
import { assert, mockHost, mountWorker, type MockHostOptions } from 'orca/testing'
import type { DispatchJob } from './protocol'
import { fixtureServer, mockOrcaCli } from './test/cli-fixture'
import { mountPanel } from './test/panel-fixture'
import * as main from './worker'

const shared = 'fixture-repo::/fixture/shared'
const floating = 'global-floating-terminal'
const agent = 'fixture-agent'
const turn = () => new Promise<void>((resolve) => setImmediate(resolve))
type StatusEvent = PluginEvents['agent.status.changed']
type AgentRow = HostResult<'agents.list'>['agents'][number]

function savedJob(id: string, worktreeId: string, overrides: Partial<DispatchJob> = {}): DispatchJob {
  return {
    id, name: id, mode: worktreeId === floating ? 'floating' : 'worktree', status: 'dispatched',
    prompt: 'Fixture task ' + id, createdAt: '2026-01-01T00:00:00Z', agent,
    projectName: null, botName: null, modelLabel: null, effort: null, note: null, error: null,
    worktreeId, surface: 'terminal', handle: 'term_' + id, liveState: null, liveOutcome: null,
    ...overrides
  }
}

function onLocalServer<T extends object>(job: T) {
  return { ...job, cliServer: fixtureServer() }
}

function completed(overrides: Partial<StatusEvent> = {}): StatusEvent {
  const now = Date.now()
  return {
    workspaceId: shared, workspaceListId: shared, paneKey: 'tab-fixture:leaf-fixture', receivedAt: now,
    state: 'done', mainAgent: { state: 'done', stateStartedAt: now, outcome: 'success' },
    ...overrides
  }
}

function agentStatus(terminalId: string | null, state: AgentRow['state'], sessionId?: string): AgentRow {
  return { terminalId, state, sessionId, title: null, agent, stateStartedAt: Date.now(), task: null }
}

function workspaceStatus(id: string) {
  return {
    id, kind: 'worktree', name: 'Fixture workspace', path: '/fixture', branch: null, hostId: 'local',
    status: { state: 'done', unread: false, terminalCount: 2, lastActivityAt: null }
  }
}

function panelCli(t: TestContext, replies: Record<string, unknown> = {}) {
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected provider call') })
  const home = process.env.HOME
  process.env.HOME = process.cwd() + '/.orca/status-identity-test-home'
  t.after(() => {
    if (home === undefined) delete process.env.HOME
    else process.env.HOME = home
    assert.equal(fetch.mock.callCount(), 0)
  })
  return mockOrcaCli(t, {
    'agent installed': { agents: [{ id: agent, default: true }] },
    'agent models': { models: [] },
    'project list': { projects: [] },
    'bot list': { bots: [] },
    'worktree list': { worktrees: [] },
    ...replies
  })
}

function badges(panel: Awaited<ReturnType<typeof mountPanel>>) {
  return Object.fromEntries(panel.element('jobsList').children.map((row) => {
    const title = row.children[0].children[1].children[0]
    return [title.textContent, title.children[0].textContent]
  }))
}

test('terminal events only update the exact job in a shared worktree', async (t) => {
  panelCli(t)
  const a = savedJob('worktree-a', shared, { surface: null })
  const b = savedJob('worktree-b', shared)
  const host = mockHost({
    settings: { routerProvider: 'off' },
    storage: { jobs: [a, b].map(onLocalServer) },
    results: { 'agents.list': { agents: [] }, 'notifications.show': { delivered: true } }
  })
  let receive: ((payload: StatusEvent) => void | Promise<void>) | undefined
  const worker = await mountWorker({
    default(orca) {
      main.default({
        ...orca,
        events: {
          on(event, handler) {
            if (event === 'agent.status.changed') receive = handler as typeof receive
            return orca.events.on(event, handler)
          }
        }
      })
    }
  }, { host })
  t.after(() => worker.deactivate())
  const panel = await mountPanel(worker)
  await panel.settle()

  const unrelated = completed({ terminalId: 'term_unrelated', sessionId: b.handle! })
  const workspaceOnly = completed({ title: b.name })
  for (const payload of [unrelated, workspaceOnly, completed({ sessionId: b.handle! })]) {
    await worker.emit('agent.status.changed', payload)
  }
  // The SDK test host rejects malformed events before calling the real handler.
  assert.ok(receive)
  for (const payload of [{ terminalId: a.handle, workspaceId: shared }, {}, null]) {
    await receive(payload as StatusEvent)
  }
  assert.deepEqual((await worker.request('jobs.get')).jobs, [a, b])
  assert.deepEqual(worker.logs, [])
  assert.deepEqual(worker.posts, [])
  assert.deepEqual(host.callsOf('notifications.show'), [])
  assert.deepEqual(badges(panel), { [a.name]: 'dispatched', [b.name]: 'dispatched' })

  const exact = completed({ terminalId: a.handle!, workspaceId: null, workspaceListId: undefined })
  await worker.emit('agent.status.changed', exact)
  await worker.emit('agent.status.changed', { ...exact, mainAgent: undefined })
  panel.deliverPosts()
  const updated = { ...a, liveState: 'done', liveOutcome: 'success', liveRecipient: a.handle }
  assert.deepEqual((await worker.request('jobs.get')).jobs, [updated, b])
  assert.deepEqual(host.data().storage.jobs, [updated, b].map(onLocalServer))
  assert.deepEqual(badges(panel), { [a.name]: 'done', [b.name]: 'dispatched' })
  assert.deepEqual(host.callsOf('notifications.show'), [{ title: `Dispatcher — ${a.name} finished`, body: a.prompt }])
})

test('polls each terminal workspace once and ignores aggregate, partial and foreign status', async (t) => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const a = savedJob('worktree-a', shared)
  const b = savedJob('worktree-b', shared)
  const c = savedJob('floating-c', floating)
  const d = savedJob('floating-d', floating)
  const noRecipient = savedJob('unbound', shared, { handle: null, surface: null })
  const jobs = [a, b, c, d, noRecipient]
  const catalogs = new Map([
    [shared, [agentStatus('term_unrelated', 'done'), agentStatus(null, 'done', a.handle!)]],
    [floating, [agentStatus('term_unrelated_floating', 'done', d.handle!), agentStatus(null, 'done')]]
  ])
  const host = mockHost({
    storage: { jobs: jobs.map(onLocalServer) },
    results: {
      'workspace.list': { workspaces: [workspaceStatus(shared), workspaceStatus(floating)], truncated: false },
      'agents.list': (params?: { workspaceId?: string }) => ({ agents: catalogs.get(params?.workspaceId ?? '') ?? [] }),
      'notifications.show': { delivered: true }
    }
  })
  const worker = await mountWorker(main, { host })
  t.after(() => worker.deactivate())
  await turn()
  const scopes = [{ workspaceId: shared }, { workspaceId: floating }]
  assert.deepEqual(host.callsOf('agents.list'), scopes)
  assert.deepEqual((await worker.request('jobs.get')).jobs, jobs)
  assert.deepEqual(worker.posts, [])
  assert.deepEqual(host.callsOf('notifications.show'), [])

  catalogs.get(shared)!.push(agentStatus(b.handle!, 'done'))
  catalogs.get(floating)!.push(agentStatus(c.handle!, 'waiting'))
  now += 5001
  const expected = [
    a, { ...b, liveState: 'done', liveRecipient: b.handle },
    { ...c, liveState: 'waiting', liveRecipient: c.handle }, d, noRecipient
  ]
  assert.deepEqual((await worker.request('jobs.get')).jobs, expected)
  assert.deepEqual(host.data().storage.jobs, expected.map(onLocalServer))
  assert.deepEqual(host.callsOf('agents.list'), [...scopes, ...scopes])
  assert.deepEqual(host.callsOf('workspace.list'), [])
  assert.deepEqual(host.callsOf('notifications.show'), [
    { title: `Dispatcher — ${b.name} finished`, body: b.prompt },
    { title: `Dispatcher — ${c.name} is waiting for you`, body: c.prompt }
  ])
  assert.deepEqual(worker.refusals, [])
})

test('older hosts can reconcile exact terminal IDs from their focused workspace', async (t) => {
  const focused = savedJob('focused', shared)
  const outside = savedJob('outside', floating)
  const earlier = savedJob('earlier-job', shared, { handle: 'term_shared' })
  const later = savedJob('later-job', shared, { handle: 'term_shared' })
  const host = mockHost({
    storage: { jobs: [focused, outside, earlier, later].map(onLocalServer) },
    results: {
      'agents.list': { agents: [agentStatus(focused.handle!, 'working'), agentStatus('term_shared', 'done')] },
      'notifications.show': { delivered: true }
    }
  })
  const worker = await mountWorker({
    default(orca) { main.default({ ...orca, api: { major: 1, minor: 9 } }) }
  }, { host })
  t.after(() => worker.deactivate())
  await turn()
  assert.deepEqual(host.callsOf('agents.list'), [undefined])
  await worker.emit('agent.status.changed', completed({ terminalId: 'term_shared' }))
  assert.deepEqual((await worker.request('jobs.get')).jobs, [
    { ...focused, liveState: 'working', liveRecipient: focused.handle }, outside, earlier, later
  ])
  assert.deepEqual(host.callsOf('notifications.show'), [])
})

function chatStatus(orcaSessionId: string, state: AgentRow['state']) {
  const kind = 'chat'
  return {
    orcaSessionId, kind,
    places: [{
      orcaSessionId, kind, state, agent, worktreeId: floating, workspace: 'Floating workspace',
      hostId: 'local', paneKey: 'structured-agent-session-' + orcaSessionId, title: null,
      lastAssistantMessage: null, updatedAt: Date.now()
    }]
  }
}

test('floating chat status after restart uses the stored Orca address, never a provider resume ID', async (t) => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const aId = '11111111-1111-4111-8111-111111111111'
  const bId = '22222222-2222-4222-8222-222222222222'
  const alienId = '33333333-3333-4333-8333-333333333333'
  const sessions = [aId, bId]
  const addresses = sessions.map((id) => 'orca_session_id:' + id)
  const prompts = ['First floating task', 'Second floating task']
  const replies = new Map([
    [addresses[0], chatStatus(alienId, 'done')],
    [addresses[1], { ...chatStatus(bId, 'done'), places: [] }]
  ])
  const calls = panelCli(t, {
    'agent launch': (args: string[]) => {
      const sessionId = sessions[prompts.indexOf(args[args.indexOf('--prompt') + 1])]
      assert.ok(sessionId)
      return {
        worktreeId: floating, outcome: { kind: 'structured', sessionId, handle: 'structured-agent-session-' + sessionId },
        prompt: { outcome: 'journaled' }
      }
    },
    'agent show': (args: string[]) => replies.get(args[2])
  })
  const terminal = savedJob('floating-terminal', floating)
  const results = {
    'workspace.list': { workspaces: [workspaceStatus(floating)], truncated: false },
    'agents.list': { agents: [agentStatus(null, 'done', aId), agentStatus('term_unrelated', 'done', bId)] },
    'notifications.show': { delivered: true }
  }
  const settings = { routerProvider: 'off' }
  const firstHost = mockHost({ storage: { jobs: [onLocalServer(terminal)] }, results, settings })
  const first = await mountWorker(main, { host: firstHost })
  const firstPanel = await mountPanel(first)
  await firstPanel.settle()
  for (const prompt of prompts) {
    firstPanel.type(prompt)
    firstPanel.enter()
    await firstPanel.settle()
  }
  const { jobs } = await first.request('jobs.get')
  assert.deepEqual(jobs.slice(1).map(({ handle, surface, status }) => [handle, surface, status]),
    addresses.map((address) => [address, 'structured', 'dispatched']))
  await first.deactivate()

  const storage = structuredClone(firstHost.data().storage) as NonNullable<MockHostOptions['storage']>
  const host = mockHost({ storage, results, settings })
  const worker = await mountWorker(main, { host })
  t.after(() => worker.deactivate())
  const panel = await mountPanel(worker)
  await panel.settle()
  await worker.emit('agent.status.changed', completed({
    workspaceId: floating, workspaceListId: floating, sessionId: bId, terminalId: 'term_unrelated'
  }))
  assert.deepEqual((await worker.request('jobs.get')).jobs, jobs)
  assert.deepEqual(worker.posts, [])
  assert.deepEqual(host.callsOf('notifications.show'), [])

  const [, a, b] = jobs
  now += 5001
  replies.set(addresses[0], chatStatus(aId, 'done'))
  replies.set(addresses[1], { ...chatStatus(bId, 'done'), places: chatStatus(alienId, 'done').places })
  panel.element('refreshBtn').emit('click')
  await panel.settle()
  assert.deepEqual((await worker.request('jobs.get')).jobs, [terminal, { ...a, liveState: 'done', liveRecipient: a.handle }, b])
  assert.deepEqual(badges(panel), { [terminal.name]: 'dispatched', [a.name]: 'done', [b.name]: 'dispatched' })
  assert.deepEqual(host.callsOf('notifications.show'), [{ title: `Dispatcher — ${a.name} finished`, body: a.prompt }])
  assert.deepEqual(calls.filter(([group, action]) => group === 'agent' && action === 'show'),
    [...addresses, ...addresses].map((address) => ['agent', 'show', address, '--json']))
  const launches = calls.filter(([group, action]) => group === 'agent' && action === 'launch')
  assert.deepEqual(launches, prompts.map((prompt) => [
    'agent', 'launch', '--worktree', 'id:' + floating, '--agent', agent, '--prompt', prompt, '--json'
  ]))
  assert.deepEqual(worker.refusals, [])
})

test('restart retains verified badges and discards legacy workspace-only status', async (t) => {
  const a = savedJob('verified', shared)
  const b = savedJob('legacy', shared, { liveState: 'done', liveOutcome: 'success' })
  const host = mockHost({
    storage: { jobs: [onLocalServer(a), b] },
    results: { 'agents.list': { agents: [] }, 'notifications.show': { delivered: true } }
  })
  const first = await mountWorker(main, { host })
  const unverified = { ...b, liveState: null, liveOutcome: null, liveRecipient: null }
  assert.deepEqual((await first.request('jobs.get')).jobs, [a, unverified])
  await first.emit('agent.status.changed', completed({ terminalId: a.handle! }))
  await first.deactivate()

  const reopened = await mountWorker(main, { host })
  t.after(() => reopened.deactivate())
  const matched = { ...a, liveState: 'done', liveOutcome: 'success', liveRecipient: a.handle }
  assert.deepEqual((await reopened.request('jobs.get')).jobs, [matched, unverified])
  assert.deepEqual(host.data().storage.jobs, [onLocalServer(matched), unverified])
  assert.deepEqual(host.callsOf('notifications.show'), [{ title: `Dispatcher — ${a.name} finished`, body: a.prompt }])
})
