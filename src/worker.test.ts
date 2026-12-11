// Runs src/worker.ts's activate(orca) with the orca object Orca passes, over a mock host.
// Catalog reads shell out to the real Orca CLI on this machine; the Jev call is stubbed.
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { readFile } from 'node:fs/promises'
import * as main from './worker'

test('reads live catalogs and routes via a stubbed Jev', async () => {
  const originalFetch = globalThis.fetch
  const originalProvider = process.env.ORCA_ROUTER_PROVIDER
  const originalKey = process.env.TYPESAFE_API_KEY
  ;(globalThis as any).fetch = async (url: string, init?: any) => {
    const body = JSON.parse(String(init?.body || '{}'))
    const criteria = (body.questions?.route?.criteria || {}) as Record<string, string>
    const pocket = Object.keys(criteria).find((k) => k.startsWith('bot:') && criteria[k].includes('Pocket Log'))
    const choice = pocket || Object.keys(criteria)[0]
    return new Response(
      JSON.stringify({
        model: 'jev-1.14.0',
        answers: { route: { type: 'choice', choice, confidence: 0.93, probabilities: { [choice]: 0.93 } } },
        usage: { input_tokens: 800, output_tokens: 0 }
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    )
  }
  process.env.TYPESAFE_API_KEY = 'test-key'
  delete process.env.ORCA_ROUTER_PROVIDER
  try {
    const worker = await mountWorker(main, { host: mockHost({}) })

    const targets: any = await worker.request('targets.get')
    assert.ok(targets.projects.some((p: any) => p.displayName === 'handshook'))
    assert.ok(targets.bots.some((b: any) => b.name === 'Mr. Eggbot' && b.avatarCode))

    const agents: any = await worker.request('agents.get')
    assert.ok(agents.agents.some((a: any) => a.id === 'opencode'))

    const routed: any = await worker.request('route.classify', { text: 'log my lunch please' })
    assert.ok(String(routed.targetValue || '').startsWith('bot:'))
    assert.equal(routed.confidence, 0.93)

    const greeted: any = await worker.request('route.classify', { text: 'say hi to mr eggbot' })
    assert.equal(greeted.cleanedPrompt, 'hi')
    const asked: any = await worker.request('route.classify', { text: 'ask Pocket Log to log my lunch' })
    assert.equal(asked.cleanedPrompt, 'log my lunch')
    const dispatched: any = await worker.request('route.classify', { text: 'dispatch this task in handshook: fix the login bug' })
    assert.equal(dispatched.cleanedPrompt, 'fix the login bug')

    process.env.ORCA_ROUTER_PROVIDER = 'off'
    const off: any = await worker.request('route.classify', { text: 'log my lunch please' })
    assert.equal(off.targetValue, null)
    assert.equal(off.reason, 'off')
    delete process.env.ORCA_ROUTER_PROVIDER

    await assert.rejects(
      () => worker.request('dispatch.send', { mode: 'bot', botId: 'no-such-bot', prompt: 'hi' }),
      /unknown bot/
    )
    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    ;(globalThis as any).fetch = originalFetch
    if (originalProvider === undefined) delete process.env.ORCA_ROUTER_PROVIDER
    else process.env.ORCA_ROUTER_PROVIDER = originalProvider
    if (originalKey === undefined) delete process.env.TYPESAFE_API_KEY
    else process.env.TYPESAFE_API_KEY = originalKey
  }
})

test('router config round-trips through settings and the encrypted secret', async () => {
  const prevProvider = process.env.ORCA_ROUTER_PROVIDER
  const prevKey = process.env.TYPESAFE_API_KEY
  delete process.env.ORCA_ROUTER_PROVIDER
  delete process.env.TYPESAFE_API_KEY
  try {
    const worker = await mountWorker(main, {
      host: mockHost({ settings: { routerProvider: 'jev' }, secrets: { routerApiKey: 'sk-ui-test' } })
    })
    const cfg: any = await worker.request('router.config.get')
    assert.equal(cfg.provider, 'jev')
    assert.equal(cfg.hasKey, true)
    assert.ok(!JSON.stringify(cfg).includes('sk-ui-test'))
    const withCleanup: any = await worker.request('router.config.set', {
      cleanupProvider: 'openai',
      cleanupModel: 'gpt-4o-mini',
      cleanupBaseUrl: '',
      cleanupApiKey: 'sk-clean-test'
    })
    assert.equal(withCleanup.cleanupProvider, 'openai')
    assert.equal(withCleanup.cleanupModel, 'gpt-4o-mini')
    assert.equal(withCleanup.cleanupHasKey, true)
    assert.ok(!JSON.stringify(withCleanup).includes('sk-clean-test'))
    const clearedCleanup: any = await worker.request('router.config.set', { cleanupApiKey: null, cleanupProvider: 'off' })
    assert.equal(clearedCleanup.cleanupHasKey, false)
    assert.equal(clearedCleanup.cleanupProvider, 'off')
    const cleared: any = await worker.request('router.config.set', { apiKey: null })
    assert.equal(cleared.hasKey, false)
    await worker.deactivate()
  } finally {
    if (prevProvider === undefined) delete process.env.ORCA_ROUTER_PROVIDER
    else process.env.ORCA_ROUTER_PROVIDER = prevProvider
    if (prevKey === undefined) delete process.env.TYPESAFE_API_KEY
    else process.env.TYPESAFE_API_KEY = prevKey
  }
})

test('LLM provider returns a generative cleaned prompt', async () => {
  const originalFetch = globalThis.fetch
  const prevProvider = process.env.ORCA_ROUTER_PROVIDER
  const prevOpenAi = process.env.OPENAI_API_KEY
  delete process.env.ORCA_ROUTER_PROVIDER
  delete process.env.OPENAI_API_KEY
  ;(globalThis as any).fetch = async (url: string) => {
    if (!String(url).includes('/chat/completions')) return new Response('{}', { status: 404 })
    return new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content: JSON.stringify({
                target: 'bot:833aef39-4bc9-46d7-90e4-3e9d42451a1b',
                confidence: 0.9,
                cleanedPrompt: 'hello'
              })
            }
          }
        ]
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    )
  }
  try {
    const worker = await mountWorker(main, {
      host: mockHost({ settings: { routerProvider: 'openai', routerModel: 'gpt-4o-mini' }, secrets: { routerApiKey: 'sk-openai-test' } })
    })
    const out: any = await worker.request('route.classify', { text: 'say hello to the egg guy' })
    assert.equal(out.cleanedPrompt, 'hello')
    assert.equal(out.targetValue, 'bot:833aef39-4bc9-46d7-90e4-3e9d42451a1b')
    await worker.deactivate()
  } finally {
    ;(globalThis as any).fetch = originalFetch
    if (prevProvider === undefined) delete process.env.ORCA_ROUTER_PROVIDER
    else process.env.ORCA_ROUTER_PROVIDER = prevProvider
    if (prevOpenAi === undefined) delete process.env.OPENAI_API_KEY
    else process.env.OPENAI_API_KEY = prevOpenAi
  }
})

test('LLM routing cleans in the same call and skips a separate cleanup LLM', async () => {
  const originalFetch = globalThis.fetch
  const prevProvider = process.env.ORCA_ROUTER_PROVIDER
  const prevCleanup = process.env.ORCA_CLEANUP_PROVIDER
  delete process.env.ORCA_ROUTER_PROVIDER
  delete process.env.ORCA_CLEANUP_PROVIDER
  let chatCalls = 0
  ;(globalThis as any).fetch = async (url: string) => {
    if (!String(url).includes('/chat/completions')) return new Response('{}', { status: 404 })
    chatCalls++
    return new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content: JSON.stringify({ target: 'floating', confidence: 0.9 })
            }
          }
        ]
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    )
  }
  try {
    const worker = await mountWorker(main, {
      host: mockHost({
        settings: {
          routerProvider: 'openai',
          routerModel: 'gpt-4o-mini',
          cleanupProvider: 'openrouter',
          cleanupModel: 'meta/muse-ember-1.1:free',
          cleanupBaseUrl: ''
        },
        secrets: { routerApiKey: 'sk-openai-test', cleanupApiKey: 'sk-clean-test' }
      })
    })
    const out: any = await worker.request('route.classify', { text: 'fix the login bug' })
    assert.equal(out.targetValue, 'floating')
    assert.equal(chatCalls, 1)
    await worker.deactivate()
  } finally {
    ;(globalThis as any).fetch = originalFetch
    if (prevProvider === undefined) delete process.env.ORCA_ROUTER_PROVIDER
    else process.env.ORCA_ROUTER_PROVIDER = prevProvider
    if (prevCleanup === undefined) delete process.env.ORCA_CLEANUP_PROVIDER
    else process.env.ORCA_CLEANUP_PROVIDER = prevCleanup
  }
})

test('Jev routes while a separate cleanup LLM rewrites the prompt', async () => {
  const originalFetch = globalThis.fetch
  const prevProvider = process.env.ORCA_ROUTER_PROVIDER
  const prevCleanup = process.env.ORCA_CLEANUP_PROVIDER
  const prevKey = process.env.TYPESAFE_API_KEY
  const prevOpenAi = process.env.OPENAI_API_KEY
  delete process.env.ORCA_ROUTER_PROVIDER
  delete process.env.ORCA_CLEANUP_PROVIDER
  delete process.env.TYPESAFE_API_KEY
  delete process.env.OPENAI_API_KEY
  let cleanupCalls = 0
  ;(globalThis as any).fetch = async (url: string, init?: any) => {
    if (String(url).includes('/chat/completions')) {
      cleanupCalls++
      const auth = String(init?.headers?.Authorization || '')
      assert.ok(auth.includes('sk-clean-test'))
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ cleanedPrompt: 'hello' }) } }]
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    }
    const body = JSON.parse(String(init?.body || '{}'))
    const criteria = (body.questions?.route?.criteria || {}) as Record<string, string>
    const egg = Object.keys(criteria).find((k) => k.startsWith('bot:') && criteria[k].includes('Mr. Eggbot')) || Object.keys(criteria)[0]
    return new Response(
      JSON.stringify({
        model: 'jev-1.14.0',
        answers: { route: { type: 'choice', choice: egg, confidence: 0.95, probabilities: { [egg]: 0.95 } } },
        usage: { input_tokens: 800, output_tokens: 0 }
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    )
  }
  try {
    const worker = await mountWorker(main, {
      host: mockHost({
        settings: {
          routerProvider: 'jev',
          routerModel: 'jev-1.14.0',
          // Stale Jev values saved by older panels must not break an LLM switch (panel-side),
          // and must not block the separate cleanup LLM here.
          cleanupProvider: 'openai',
          cleanupModel: 'gpt-4o-mini',
          cleanupBaseUrl: ''
        },
        secrets: { routerApiKey: 'sk-jev-test', cleanupApiKey: 'sk-clean-test' }
      })
    })
    const out: any = await worker.request('route.classify', { text: 'say hello to the egg guy' })
    assert.equal(out.cleanedPrompt, 'hello')
    assert.ok(String(out.targetValue || '').startsWith('bot:'))
    assert.equal(cleanupCalls, 1)
    await worker.deactivate()
  } finally {
    ;(globalThis as any).fetch = originalFetch
    if (prevProvider === undefined) delete process.env.ORCA_ROUTER_PROVIDER
    else process.env.ORCA_ROUTER_PROVIDER = prevProvider
    if (prevCleanup === undefined) delete process.env.ORCA_CLEANUP_PROVIDER
    else process.env.ORCA_CLEANUP_PROVIDER = prevCleanup
    if (prevKey === undefined) delete process.env.TYPESAFE_API_KEY
    else process.env.TYPESAFE_API_KEY = prevKey
    if (prevOpenAi === undefined) delete process.env.OPENAI_API_KEY
    else process.env.OPENAI_API_KEY = prevOpenAi
  }
})

test('stale saved Jev model/Base URL are ignored for LLM providers', async () => {
  const worker = await mountWorker(main, {
    host: mockHost({
      settings: {
        routerProvider: 'openai',
        routerModel: 'jev-1.14.0',
        routerBaseUrl: 'https://api.typesafe.ai'
      },
      secrets: { routerApiKey: 'sk-openai-test' }
    })
  })
  const cfg: any = await worker.request('router.config.get')
  assert.equal(cfg.provider, 'openai')
  assert.notEqual(cfg.model, 'jev-1.14.0')
  assert.notEqual(cfg.baseUrl, 'https://api.typesafe.ai')
  await worker.deactivate()
})

test('chunked attachment upload reassembles the file and dispatch accepts its path', async () => {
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

test('dispatch rejects an unknown or cross-project existing worktree', async () => {
  const host = mockHost({
    results: {
      'workspace.list': () => ({
        workspaces: [
          { id: 'wt-other', kind: 'worktree', name: 'other', projectId: 'github:prakashmaheshwaran/voxta', path: '/tmp/other', branch: 'refs/heads/main', hostId: 'local' }
        ],
        truncated: false
      })
    }
  })
  const worker = await mountWorker(main, { host })
  await assert.rejects(
    () => worker.request('dispatch.send', { mode: 'worktree', projectId: 'github:prakashmaheshwaran/handshook', worktreeId: 'wt-missing', prompt: 'do a thing' }),
    /unknown worktree/
  )
  await assert.rejects(
    () => worker.request('dispatch.send', { mode: 'worktree', projectId: 'github:prakashmaheshwaran/handshook', worktreeId: 'wt-other', prompt: 'do a thing' }),
    /not in project/
  )
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})
