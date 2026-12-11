import childProcess from 'node:child_process'
import { webcrypto } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { createContext, runInContext } from 'node:vm'
import type { PluginRequests, PluginRequestInput } from 'orca'
import { assert, mockHost, mountWorker, type TestWorker } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import type { DispatchInput, DispatchJob } from './protocol'
import * as main from './worker'

const projectId = 'github:fixture/dispatch'
const agentId = 'fixture-agent'
const input = { mode: 'floating', prompt: 'Check the staging queue' }
const turn = () => new Promise<void>((resolve) => setImmediate(resolve))

function gate() {
  let open!: () => void
  const wait = new Promise<void>((resolve) => { open = resolve })
  return { open, wait }
}

function useEnv(t: TestContext, key: string, value: string) {
  const original = process.env[key]
  process.env[key] = value
  t.after(() => {
    if (original === undefined) delete process.env[key]
    else process.env[key] = original
  })
}

function fakeCli(t: TestContext, beforeReply?: (command: string) => Promise<void> | undefined, overrides?: Record<string, unknown>) {
  // An unexpected path must never fall back to the installed Orca CLI or a provider.
  useEnv(t, 'ORCA_CLI_COMMAND', './dispatcher-test-cli-is-mocked')
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected provider call') })
  const calls: string[][] = []
  const results: Record<string, unknown> = {
    'agent installed': { agents: [{ id: agentId, default: true }] },
    'agent models': { models: [] },
    'bot list': { bots: [] },
    'project list': { projects: [{ id: projectId, displayName: 'Fixture' }] },
    'repo list': { repos: [] },
    'worktree list': { worktrees: [] },
    'worktree create': { worktree: { id: 'fixture-worktree' }, agentTerminalHandle: 'term_fixture' },
    'agent launch': { worktreeId: 'global-floating-terminal', outcome: { kind: 'terminal', handle: 'term_fixture' } },
    'terminal list': { terminals: [] },
    ...overrides
  }
  const exec = t.mock.method(childProcess, 'execFile', (
    _file: string, args: string[], _options: object, callback: (err: null, stdout: string, stderr: string) => void
  ) => {
    calls.push(args)
    const command = args.slice(0, 2).join(' ')
    assert.ok(command in results, 'Unexpected fixture CLI call: ' + command)
    void Promise.resolve(beforeReply?.(command)).then(() => callback(null, JSON.stringify({ result: results[command] }), ''))
    return new childProcess.ChildProcess()
  })
  syncBuiltinESMExports()
  t.after(() => {
    exec.mock.restore()
    syncBuiltinESMExports()
  })
  const actions = () => calls.filter(([group, command]) =>
    (group === 'agent' && command === 'launch') || (group === 'worktree' && command === 'create'))
  return { calls, actions }
}

test('overlapping dispatch requests share one acceptance for each ID; legacy calls stay independent', async (t) => {
  const loadingAgents = gate()
  const cli = fakeCli(t, (command) => command === 'agent installed' ? loadingAgents.wait : undefined)
  const host = mockHost({})
  const worker = await mountWorker(main, { host })
  const first = { ...input, submissionId: 'first-submit' }
  try {
    const sends = Promise.all([
      worker.request('dispatch.send', first),
      worker.request('dispatch.send', first),
      worker.request('dispatch.send', { ...input, submissionId: 'second-submit' }),
      worker.request('dispatch.send', input),
      worker.request('dispatch.send', input)
    ])
    await turn()
    assert.equal(cli.calls.filter((args) => args[1] === 'installed').length, 4)
    assert.deepEqual(cli.actions(), [])
    loadingAgents.open()
    const [original, duplicate, separate, legacy1, legacy2] = await sends
    assert.deepEqual(original, duplicate)
    const distinct = [original.job, separate.job, legacy1.job, legacy2.job]
    assert.equal(new Set(distinct.map((job) => job.id)).size, 4)
    assert.deepEqual(distinct.map((job) => job.submissionId), ['first-submit', 'second-submit', undefined, undefined])
    assert.equal(cli.actions().length, 4)
    assert.equal((await worker.request('jobs.get')).jobs.length, 4)
    await turn()
  } finally {
    await worker.deactivate()
  }

  const restarted = await mountWorker(main, { host })
  t.after(() => restarted.deactivate())
  const { jobs } = await restarted.request('jobs.get')
  const accepted = jobs.find((job) => job.submissionId === first.submissionId)
  assert.ok(accepted)
  assert.equal(jobs.length, 4)
  const replay = await restarted.request('dispatch.send', { ...first, prompt: 'A replay cannot replace the first prompt' })
  assert.deepEqual(replay.job, accepted)
  assert.equal(replay.job.prompt, input.prompt)
  assert.equal(cli.actions().length, 4)
})

test('the worker only accepts after storage commits and releases an unsuccessful claim', async (t) => {
  const cli = fakeCli(t)
  const accepting = gate()
  const write = gate()
  let failFirstWrite = true
  const worker = await mountWorker({
    default(orca: OrcaWorkerApi) {
      main.default({
        ...orca,
        storage: {
          ...orca.storage,
          async set(key, value) {
            if (key === 'jobs' && failFirstWrite) {
              failFirstWrite = false
              accepting.open()
              await write.wait
              throw new Error('fixture storage write failed')
            }
            await orca.storage.set(key, value)
          }
        }
      })
    }
  })
  t.after(() => worker.deactivate())
  const request = { ...input, submissionId: 'retry-after-storage-failure' }
  const sends = Promise.allSettled([
    worker.request('dispatch.send', request),
    worker.request('dispatch.send', request)
  ])
  await accepting.wait
  assert.deepEqual((await worker.request('jobs.get')).jobs, [])
  assert.deepEqual(worker.posts, [])
  assert.deepEqual(cli.actions(), [])
  write.open()
  for (const result of await sends) {
    assert.equal(result.status, 'rejected')
    assert.match(String(result.reason), /fixture storage write failed/)
  }
  const { job } = await worker.request('dispatch.send', request)
  assert.equal(job.submissionId, request.submissionId)
  assert.equal(cli.actions().length, 1)
  assert.equal((await worker.request('jobs.get')).jobs.length, 1)
  await turn()
})

type PanelEvent = { stopPropagation: () => void; preventDefault: () => void; detail: number } & Record<string, unknown>

class Element {
  value = ''
  textContent = ''
  disabled = false
  children: Element[] = []
  readonly classList = { add() {}, remove() {}, toggle() {} }
  readonly style = {}
  private readonly listeners = new Map<string, ((event: PanelEvent) => void)[]>()

  setAttribute() {}
  focus() {}
  appendChild(child: Element) { this.children.push(child) }
  append(...children: Element[]) { this.children.push(...children) }
  replaceChildren(...children: Element[]) { this.children = children }
  addEventListener(name: string, listener: (event: PanelEvent) => void) {
    const list = this.listeners.get(name) || []
    list.push(listener)
    this.listeners.set(name, list)
  }
  emit(name: string, fields: Record<string, unknown> = {}) {
    const event = { target: this, stopPropagation() {}, preventDefault() {}, detail: 1, ...fields }
    // Deliver repeat events even to a disabled button, so the handler guard is exercised.
    for (const listener of this.listeners.get(name) || []) listener(event)
  }
}

async function mountPanel(worker: TestWorker, hooks?: {
  beforeRequest?: (name: string) => Promise<void>
  afterRequest?: (name: string) => Promise<void>
}) {
  const elements = new Map<string, Element>()
  function element(id: string) {
    if (!elements.has(id)) elements.set(id, new Element())
    return elements.get(id)!
  }
  const requests: { name: string; input: unknown }[] = []
  const listeners = new Map<string, (payload: unknown) => void>()
  const storage = new Map<string, unknown>([['od.selection', { mode: 'floating' }]])
  const timers = new Map<number, () => void>()
  let timerId = 0
  let nextPost = 0
  function deliverPosts() {
    for (const post of worker.posts.slice(nextPost)) listeners.get(post.event)?.(structuredClone(post.payload))
    nextPost = worker.posts.length
  }
  const context = createContext({
    document: {
      getElementById: element,
      createElement: () => new Element(),
      createTextNode: (textContent: string) => Object.assign(new Element(), { textContent }),
      addEventListener() {},
      querySelector: () => null,
      querySelectorAll: () => []
    },
    crypto: webcrypto,
    btoa,
    URL: { createObjectURL: () => 'blob:fixture' },
    setInterval() {},
    setTimeout(fn: () => void) { timers.set(++timerId, fn); return timerId },
    clearTimeout(id: number) { timers.delete(id) },
    orca: {
      plugin: {
        on: (name: string, listener: (payload: unknown) => void) => listeners.set(name, listener),
        request: async <K extends keyof PluginRequests>(name: K, input?: PluginRequestInput<K>) => {
          const copy = structuredClone(input)
          requests.push({ name, input: copy })
          await hooks?.beforeRequest?.(name)
          const output = await worker.request(name, copy)
          // Deliver any jobs.updated posts before returning the direct response.
          deliverPosts()
          await hooks?.afterRequest?.(name)
          return output
        }
      },
      settings: { onDidChange() {} },
      storage: {
        get: async (key: string) => storage.get(key),
        set: async (key: string, value: unknown) => storage.set(key, value)
      }
    }
  })
  const html = await readFile(new URL('../panel/index.html', import.meta.url), 'utf-8')
  const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1]
  assert.ok(script)
  await runInContext(script, context)

  const prompt = element('prompt')
  const dispatch = element('dispatchBtn')
  return {
    element, prompt, dispatch, requests, deliverPosts,
    type(text: string) { prompt.value = text; prompt.emit('input') },
    enter() { prompt.emit('keydown', { key: 'Enter' }) },
    runTimers() {
      const scheduled = [...timers.values()]
      timers.clear()
      for (const fn of scheduled) fn()
    },
    submissions: () => requests.filter((entry) => entry.name === 'dispatch.send').map((entry) => entry.input as DispatchInput),
    rowAction(label: string) {
      const buttons = element('jobsList').children.flatMap((row) => row.children[1]?.children || [])
      const action = buttons.find((button) => button.textContent === label)
      assert.ok(action, 'Missing row action: ' + label)
      return action
    }
  }
}

test('an uncertain launch is shown distinctly and offers no re-dispatch action', async (t) => {
  const cli = fakeCli(t, undefined, { 'agent launch': {} })
  const worker = await mountWorker(main, { host: mockHost({}) })
  t.after(() => worker.deactivate())
  const panel = await mountPanel(worker)

  panel.type(input.prompt)
  panel.enter()
  await turn()
  panel.deliverPosts()
  const [row] = panel.element('jobsList').children
  assert.equal(row.children[0].children[1].children[0].children[0].textContent, 'delivery unknown')
  assert.deepEqual(row.children[1].children.map((button) => button.textContent), ['Edit', 'Delete'])
  assert.equal(panel.submissions().length, 1)
  assert.equal(cli.actions().length, 1)
})

test('follow-up click and Enter share one send and show unknown delivery after a malformed reply', async (t) => {
  const reply = gate()
  const cli = fakeCli(t, (name) => name === 'agent send' ? reply.wait : undefined, { 'agent send': {} })
  const job: DispatchJob = {
    id: 'fixture-job', name: 'fixture-job', ...input, status: 'dispatched', createdAt: '2026-01-01T00:00:00.000Z',
    projectName: null, botName: null, agent: agentId, modelLabel: null, effort: null, note: null, error: null,
    worktreeId: 'global-floating-terminal', surface: 'structured',
    handle: 'orca_session_id:11111111-1111-4111-8111-111111111111'
  }
  const worker = await mountWorker(main, { host: mockHost({ storage: { jobs: [job] } }) })
  t.after(() => worker.deactivate())
  const panel = await mountPanel(worker)
  panel.rowAction('Follow-up').emit('click')
  const [draft, send] = panel.element('jobsList').children[0].children[2].children
  draft.value = 'Keep investigating'
  draft.emit('input')
  send.emit('click')
  draft.emit('keydown', { key: 'Enter' })
  await turn()
  assert.equal(cli.calls.filter(([group, command]) => group === 'agent' && command === 'send').length, 1)

  reply.open()
  await turn()
  assert.match(panel.element('errorBox').textContent, /Delivery unknown/)
  assert.equal(panel.element('jobsList').children[0].children[2].children[0].value, draft.value)
  assert.equal(panel.requests.filter(({ name }) => name === 'job.followup').length, 1)
})

test('double Enter during classification uses one project submission and preserves a newer draft', async (t) => {
  const cli = fakeCli(t)
  const original = 'Fixture: check the staging queue'
  const newer = 'My next draft'
  const reachedRouter = gate()
  const releaseRouter = gate()
  const receivedJob = gate()
  const classifications: string[] = []
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, 'https://router.invalid/v1/systemone')
    assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer fixture-router-key')
    const text = JSON.parse(String(init.body)).state.split('\nTask: ').at(-1)
    classifications.push(text)
    if (text === original) {
      reachedRouter.open()
      await releaseRouter.wait
    }
    const choice = text === original ? 'project:' + projectId : 'floating'
    return Response.json({ answers: { route: { choice, confidence: 0.95 } } })
  })
  const worker = await mountWorker(main, { host: mockHost({}) })
  t.after(() => worker.deactivate())
  await worker.request('router.config.set', {
    provider: 'jev', baseUrl: 'https://router.invalid', apiKey: 'fixture-router-key', threshold: 0.6, cleanupProvider: 'off'
  })
  const panel = await mountPanel(worker, {
    async afterRequest(name) { if (name === 'dispatch.send') receivedJob.open() }
  })
  panel.element('modeAutoBtn').emit('click')
  panel.type(original)
  panel.runTimers()
  await reachedRouter.wait

  panel.enter()
  assert.equal(panel.dispatch.disabled, true)
  await turn()
  panel.enter()
  panel.dispatch.emit('click')
  panel.type(newer)
  panel.runTimers()
  assert.deepEqual(panel.submissions(), [])

  releaseRouter.open()
  await receivedJob.wait
  await turn()
  assert.deepEqual(classifications, [original, newer])
  const [submission] = panel.submissions()
  assert.equal(panel.submissions().length, 1)
  assert.ok(submission.submissionId)
  assert.equal(submission.mode, 'worktree')
  assert.equal(submission.projectId, projectId)
  const [action] = cli.actions()
  assert.equal(cli.actions().length, 1)
  assert.deepEqual(action.slice(0, 4), ['worktree', 'create', '--project', projectId])
  assert.equal(action[action.indexOf('--prompt') + 1], 'check the staging queue')
  assert.equal(panel.element('jobCount').textContent, '1')
  assert.equal(panel.prompt.value, newer)
  assert.equal(panel.dispatch.disabled, false)
})

test('double click and Enter during upload and the dispatch receipt issue one upload and launch', async (t) => {
  const cli = fakeCli(t)
  const temp = await mkdtemp(join(tmpdir(), 'dispatcher-submission-'))
  useEnv(t, 'TMPDIR', temp)
  t.after(() => rm(temp, { recursive: true, force: true }))
  const uploading = gate()
  const sendChunk = gate()
  const receiving = gate()
  const deliverReceipt = gate()
  const worker = await mountWorker(main, { host: mockHost({}) })
  t.after(() => worker.deactivate())
  const panel = await mountPanel(worker, {
    async beforeRequest(name) {
      if (name !== 'attachment.chunk') return
      uploading.open()
      await sendChunk.wait
    },
    async afterRequest(name) {
      if (name !== 'dispatch.send') return
      receiving.open()
      await deliverReceipt.wait
    }
  })
  const bytes = Uint8Array.of(0x89, 0x50, 0x4e, 0x47)
  panel.type(input.prompt)
  panel.prompt.emit('paste', { clipboardData: { files: [{
    name: 'fixture.png', type: 'image/png', size: bytes.length, arrayBuffer: async () => bytes.buffer
  }] } })
  await turn()

  panel.dispatch.emit('click')
  await uploading.wait
  panel.dispatch.emit('click')
  panel.enter()
  assert.deepEqual(panel.submissions(), [])
  assert.equal(cli.actions().length, 0)
  sendChunk.open()
  await receiving.wait
  panel.dispatch.emit('click')
  panel.enter()
  assert.equal(panel.dispatch.disabled, true)
  deliverReceipt.open()
  await turn()

  const uploads = panel.requests.filter((entry) => entry.name.startsWith('attachment.')).map((entry) => entry.name)
  assert.deepEqual(uploads, ['attachment.begin', 'attachment.chunk', 'attachment.finish'])
  const [submission] = panel.submissions()
  assert.equal(panel.submissions().length, 1)
  assert.ok(submission.submissionId)
  const path = submission.attachments?.[0].path
  assert.ok(path)
  assert.deepEqual(await readFile(path), Buffer.from(bytes))
  const [action] = cli.actions()
  assert.equal(cli.actions().length, 1)
  assert.deepEqual(action.slice(0, 4), ['agent', 'launch', '--worktree', 'id:global-floating-terminal'])
  assert.ok(action[action.indexOf('--prompt') + 1].includes(path))
  assert.equal(panel.element('jobCount').textContent, '1')
  assert.equal(panel.prompt.value, '')
  assert.equal(panel.dispatch.textContent, 'Dispatch')
})

test('a declined composer submission preserves the draft and releases the claim', async (t) => {
  const cli = fakeCli(t)
  const worker = await mountWorker(main, { host: mockHost({}) })
  t.after(() => worker.deactivate())
  let refuse = true
  const panel = await mountPanel(worker, {
    async beforeRequest(name) {
      if (name === 'dispatch.send' && refuse) throw Error('Fixture rejected the submission')
    }
  })
  panel.type(input.prompt)
  panel.enter()
  await turn()
  assert.match(panel.element('errorBox').textContent, /Fixture rejected/)
  assert.equal(panel.prompt.value, input.prompt)
  assert.equal(panel.dispatch.disabled, false)
  assert.equal(cli.actions().length, 0)

  refuse = false
  panel.enter()
  await turn()
  assert.equal(cli.actions().length, 1)
  const [rejected, accepted] = panel.submissions()
  assert.ok(rejected.submissionId && accepted.submissionId)
  assert.notEqual(rejected.submissionId, accepted.submissionId)
  assert.equal(panel.element('errorBox').textContent, '')
  assert.equal(panel.prompt.value, '')
})

for (const status of ['dispatched', 'failed']) {
  const label = status === 'failed' ? 'Retry' : 'Clone'
  test(`double ${label} shares the composer submission guard and a later ${label} is independent`, async (t) => {
    const cli = fakeCli(t)
    const receiving = gate()
    const deliverReceipt = gate()
    const saved: DispatchJob = {
      id: 'legacy-job', name: 'legacy-job', ...input, status, createdAt: '2026-01-01T00:00:00.000Z',
      projectName: null, botName: null, agent: agentId, modelLabel: null, effort: null, note: null,
      error: status === 'failed' ? 'fixture launch failure' : null, worktreeId: 'global-floating-terminal'
    }
    const worker = await mountWorker(main, { host: mockHost({ storage: { jobs: [saved] } }) })
    t.after(() => worker.deactivate())
    const panel = await mountPanel(worker, {
      async beforeRequest(name) {
        if (name !== 'dispatch.send') return
        receiving.open()
        await deliverReceipt.wait
      }
    })
    panel.type('Unsubmitted draft')
    const action = panel.rowAction(label)
    action.emit('click')
    await receiving.wait
    action.emit('click')
    panel.enter()
    assert.equal(panel.submissions().length, 1)
    deliverReceipt.open()
    await turn()
    assert.equal(panel.element('jobCount').textContent, '2')
    assert.equal(panel.prompt.value, 'Unsubmitted draft')

    panel.rowAction(label).emit('click', { detail: 2 })
    assert.equal(panel.submissions().length, 1)
    panel.rowAction(label).emit('click')
    await turn()
    const [first, second] = panel.submissions()
    assert.equal(panel.submissions().length, 2)
    assert.ok(first.submissionId && second.submissionId)
    assert.notEqual(first.submissionId, second.submissionId)
    assert.deepEqual([first.prompt, second.prompt], [input.prompt, input.prompt])
    assert.equal(cli.actions().length, 2)
    assert.equal(panel.element('jobCount').textContent, '3')
  })
}
