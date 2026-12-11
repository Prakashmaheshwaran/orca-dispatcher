import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { assert, mockHost, mountWorker } from 'orca/testing'
import { fixtureServer, mockOrcaCli } from './test/cli-fixture'
import * as main from './worker'

const demo = { id: 'github:fixture/demo', displayName: 'Demo' }

test('reads fixture catalogs and routes via a stubbed Jev', async (t) => {
  const bots = [{ id: 'egg-fixture', name: 'Mr. Eggbot' }, { id: 'lunch-fixture', name: 'Pocket Log' }]
  const home = await mkdtemp(join(tmpdir(), 'dispatcher-catalog-'))
  const originalHome = process.env.HOME
  process.env.HOME = home
  t.after(async () => {
    if (originalHome === undefined) delete process.env.HOME
    else process.env.HOME = originalHome
    await rm(home, { recursive: true, force: true })
  })
  const botDir = join(home, '.orca', 'bots', 'egg')
  await mkdir(botDir, { recursive: true })
  await writeFile(join(botDir, 'bot.json'), JSON.stringify({ id: bots[0].id, avatar: 'mascot:N1' }))
  const agent = { id: 'fixture-agent', name: 'Fixture agent', default: true }
  mockOrcaCli(t, {
    'project list': { projects: [demo] },
    'bot list': { bots },
    'agent installed': { agents: [agent] },
    'repo list': { repos: [] }
  })

  const cases = [
    { text: 'log my lunch please', choice: 'bot:lunch-fixture', cleaned: 'log my lunch please' },
    { text: 'say hi to mr eggbot', choice: 'bot:egg-fixture', cleaned: 'hi' },
    { text: 'ask Pocket Log to log my lunch', choice: 'bot:lunch-fixture', cleaned: 'log my lunch' },
    { text: 'dispatch this task in Demo: update the readme', choice: 'project:' + demo.id, cleaned: 'update the readme' }
  ]
  const baseUrl = 'https://router-fixture.invalid'
  const key = 'fixture-key'
  const fetch = t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    assert.equal(String(url), baseUrl + '/v1/systemone')
    assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer ' + key)
    const { state, questions } = JSON.parse(String(init?.body))
    const criteria = questions.route.criteria
    assert.equal(criteria['project:' + demo.id], 'Demo — Demo')
    assert.equal(criteria['bot:egg-fixture'], 'Mr. Eggbot — Mr. Eggbot')
    assert.equal(criteria['bot:lunch-fixture'], 'Pocket Log — Pocket Log')
    assert.ok(criteria.floating)
    const route = cases.find(({ text }) => state.endsWith('\nTask: ' + text))
    assert.ok(route)
    return Response.json({ answers: { route: { choice: route.choice, confidence: 0.93 } } })
  })

  const worker = await mountWorker(main, { host: mockHost({}) })
  t.after(() => worker.deactivate())
  await worker.request('router.config.set', {
    provider: 'jev', model: 'fixture-jev', baseUrl, apiKey: key, threshold: 0.6, cleanupProvider: 'off'
  })

  const targets = await worker.request('targets.get')
  assert.deepEqual(targets.projects.map(({ id, displayName }) => ({ id, displayName })), [demo])
  assert.deepEqual(targets.bots.map(({ id, name }) => ({ id, name })), bots)
  assert.deepEqual(targets.bots.map(({ avatarCode }) => avatarCode), ['N1', null])
  assert.deepEqual((await worker.request('agents.get')).agents, [agent])

  for (const { text, choice, cleaned } of cases) {
    const routed = await worker.request('route.classify', { text })
    assert.equal(routed.targetValue, choice, text)
    assert.equal(routed.confidence, 0.93)
    assert.equal(routed.cleanedPrompt, cleaned)
  }

  await worker.request('router.config.set', { provider: 'off' })
  const off = await worker.request('route.classify', { text: 'log my lunch please' })
  assert.equal(off.targetValue, null)
  assert.equal(off.reason, 'off')
  assert.equal(fetch.mock.callCount(), cases.length)

  await assert.rejects(
    () => worker.request('dispatch.send', { mode: 'bot', botId: 'no-such-bot', prompt: 'hi' }),
    /unknown bot/
  )
  assert.deepEqual(worker.refusals, [])
})

test('chunked attachment upload reassembles the file and dispatch accepts its path', async (t) => {
  mockOrcaCli(t, { 'bot list': { bots: [] } })
  const worker = await mountWorker(main, { host: mockHost({}) })
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')
  const part1 = png.subarray(0, 5).toString('base64')
  const part2 = png.subarray(5).toString('base64')
  const { id }: any = await worker.request('attachment.begin', { name: 'screenshot.png', type: 'image/png' })
  assert.ok(id)
  await worker.request('attachment.chunk', { id, index: 0, data: part1 })
  await assert.rejects(() => worker.request('attachment.chunk', { id, index: 9, data: part2 }), /out of order/)
  await worker.request('attachment.chunk', { id, index: 1, data: part2 })
  const done: any = await worker.request('attachment.finish', { id })
  assert.equal(done.size, png.length)
  const onDisk = await readFile(done.path)
  assert.deepEqual([...onDisk], [...png])
  // A path reference inside the attachments folder passes attachment validation
  // (dispatch then fails only on the intentionally unknown bot).
  await assert.rejects(
    () => worker.request('dispatch.send', { mode: 'bot', botId: 'no-such-bot', prompt: 'hi', attachments: [{ name: done.name, path: done.path }] }),
    /unknown bot/
  )
  // Paths outside the attachments folder are refused.
  await assert.rejects(
    () => worker.request('dispatch.send', { mode: 'bot', botId: 'no-such-bot', prompt: 'hi', attachments: [{ name: 'x.png', path: '/etc/hosts' }] }),
    /outside the attachments folder/
  )
  await worker.deactivate()
})

function storedJob(over: Record<string, unknown> = {}): any {
  return {
    id: 'job-1',
    name: 'fix-login-1209',
    mode: 'worktree',
    status: 'dispatched',
    projectId: null,
    projectName: null,
    botId: null,
    botName: null,
    agent: 'opencode',
    modelId: null,
    modelLabel: null,
    effort: null,
    note: null,
    error: null,
    prompt: 'fix the login bug',
    createdAt: new Date(0).toISOString(),
    worktreeId: 'wt-1',
    handle: 'term_1',
    surface: null,
    attachments: [],
    liveState: null,
    liveOutcome: null,
    botChatId: null,
    existingWorktree: false,
    cliServer: fixtureServer(),
    ...over
  }
}

test('agent status events update the status bar, notify once per state and post jobs.updated', async () => {
  const host = mockHost({
    storage: { jobs: [storedJob()] },
    results: {
      'statusBar.update': () => ({ ok: true }),
      'notifications.show': () => ({ ok: true }),
      'workspace.list': () => ({ workspaces: [], truncated: false }),
      'agents.list': () => ({ agents: [] })
    }
  })
  const worker = await mountWorker(main, { host })

  await worker.emit('agent.status.changed', {
    workspaceId: 'wt-1',
    workspaceListId: 'wt-1',
    paneKey: 'pane-1',
    terminalId: 'term_1',
    state: 'working',
    receivedAt: Date.now()
  })
  const bars = host.callsOf('statusBar.update') as any[]
  assert.ok(bars.some((p) => String(p.text).includes('working')))

  const doneEvent = {
    workspaceId: 'wt-1',
    workspaceListId: 'wt-1',
    paneKey: 'pane-1',
    terminalId: 'term_1',
    state: 'done' as const,
    receivedAt: Date.now(),
    mainAgent: { state: 'done' as const, outcome: 'success' as const, stateStartedAt: Date.now() }
  }
  await worker.emit('agent.status.changed', doneEvent)
  await worker.emit('agent.status.changed', doneEvent)
  const notes = host.callsOf('notifications.show') as any[]
  assert.equal(notes.length, 1, 'a finished job notifies exactly once')
  assert.match(String(notes[0].title), /finished/)

  await worker.emit('agent.status.changed', { ...doneEvent, state: 'blocked', mainAgent: { state: 'blocked', stateStartedAt: Date.now() } })
  const afterBlocked = host.callsOf('notifications.show') as any[]
  assert.equal(afterBlocked.length, 2)
  assert.match(String(afterBlocked[1].title), /needs input/)

  assert.ok(worker.posts.some((p) => p.event === 'jobs.updated'))
  const stored = host.data().storage.jobs as any[]
  assert.equal(stored[0].liveState, 'blocked')
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('jobs.delete removes one job, or only the failed ones', async () => {
  const host = mockHost({
    storage: {
      jobs: [
        storedJob({ id: 'ok-1', status: 'dispatched' }),
        storedJob({ id: 'bad-1', status: 'failed', error: 'boom' })
      ]
    }
  })
  const worker = await mountWorker(main, { host })

  const one: any = await worker.request('jobs.delete', { id: 'ok-1' })
  assert.equal(one.removed, 1)
  assert.equal(one.jobs.length, 1)
  assert.equal(one.jobs[0].id, 'bad-1')

  const failed: any = await worker.request('jobs.delete', { mode: 'failed' })
  assert.equal(failed.removed, 1)
  assert.deepEqual(failed.jobs, [])
  const left: any = await worker.request('jobs.get')
  assert.deepEqual(left.jobs, [])
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('worktrees.get lists worktrees and names the focused workspace', async () => {
  const host = mockHost({
    results: {
      'workspace.list': () => ({
        workspaces: [
          { id: 'wt-1', kind: 'worktree', name: 'fix-login', projectId: 'github:a/b', path: '/tmp/fix-login', branch: 'refs/heads/fix-login', hostId: 'local' },
          { id: 'wt-2', kind: 'worktree', name: 'main', projectId: 'github:a/b', path: '/tmp/main', branch: 'refs/heads/main', hostId: 'local' },
          { id: 'folder-1', kind: 'folder', name: 'Notes', projectId: null, path: '/tmp/notes', branch: null, hostId: 'local' }
        ],
        truncated: false
      }),
      'workspace.readContext': () => ({ workspaceId: 'wt-1', branch: 'fix-login', displayName: 'fix-login', terminals: [] })
    }
  })
  const worker = await mountWorker(main, { host })
  const out: any = await worker.request('worktrees.get')
  assert.equal(out.worktrees.length, 2, 'folder workspaces are not worktrees')
  assert.equal(out.worktrees[0].branch, 'fix-login')
  assert.equal(out.currentWorkspaceId, 'wt-1')
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('bot dispatch attaches project context only when the panel opts in', () => {
  const plain = (main as any).botDispatchBody('log my lunch', 'Pocket Log', undefined)
  assert.equal(plain, 'log my lunch')
  const opted = (main as any).botDispatchBody('log my lunch', 'Pocket Log', 'github:a/b')
  assert.match(opted, /^Project context: Pocket Log \(github:a\/b\)/)
  assert.match(opted, /log my lunch$/)
})

test('dispatch rejects an unknown or cross-project existing worktree', async (t) => {
  const other = { id: 'github:fixture/other', displayName: 'Other' }
  mockOrcaCli(t, { 'project list': { projects: [demo, other] } })
  const host = mockHost({
    results: {
      'workspace.list': () => ({
        workspaces: [
          { id: 'wt-other', kind: 'worktree', name: 'other', projectId: other.id, path: '/tmp/other', branch: 'refs/heads/main', hostId: 'local' }
        ],
        truncated: false
      })
    }
  })
  const worker = await mountWorker(main, { host })
  await assert.rejects(
    () => worker.request('dispatch.send', { mode: 'worktree', projectId: demo.id, worktreeId: 'wt-missing', prompt: 'do a thing' }),
    /unknown worktree/
  )
  await assert.rejects(
    () => worker.request('dispatch.send', { mode: 'worktree', projectId: demo.id, worktreeId: 'wt-other', prompt: 'do a thing' }),
    /not in project/
  )
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})
