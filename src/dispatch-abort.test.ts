import { test, type TestContext } from 'node:test'
import { assert, hostError, mockHost, mountWorker, type MockHost, type TestWorker } from 'orca/testing'
import type { OrcaWorkerApi, PanelRequestContext } from 'orca/worker'
import type { DispatchInput, DispatchJob } from './protocol'
import { mockOrcaCli } from './test/cli-fixture'
import { mountPanel } from './test/panel-fixture'
import * as main from './worker'

const agent = 'fixture-agent'
const floating = 'global-floating-terminal'
const projectId = 'github:fixture/dispatch'
const input = { mode: 'floating', prompt: 'Check the staging queue' }
const submission = { ...input, submissionId: 'h15-submission' }
const receiptInput = { submissionId: submission.submissionId }
const caller = { panel: 'timed-panel' }
const gatedTest = { timeout: 5000 }
const turn = () => new Promise<void>((resolve) => setImmediate(resolve))

function gate() {
  let open!: () => void
  const wait = new Promise<void>((resolve) => { open = resolve })
  return { open, wait }
}

function pause() {
  const entered = gate(), release = gate()
  return { entered: entered.wait, resume: release.open, hold() { entered.open(); return release.wait } }
}

function recordCli(t: TestContext, beforeReply?: Parameters<typeof mockOrcaCli>[2]) {
  t.mock.method(globalThis, 'fetch', async () => assert.fail('Unexpected provider request'))
  const calls = mockOrcaCli(t, {
    'project list': { projects: [{ id: projectId, displayName: 'Fixture' }] },
    'bot list': { bots: [] },
    'worktree list': { worktrees: [] },
    'agent installed': { agents: [{ id: agent, default: true }] },
    'agent models': { models: [{ id: 'fixture-model' }] },
    'agent launch': {
      worktreeId: floating, outcome: { kind: 'terminal', handle: 'term_fixture' },
      prompt: { outcome: 'handed-to-terminal' }
    }
  }, beforeReply)
  const launches = () => calls.filter(([group, action]) => group === 'agent' && action === 'launch')
  return { calls, launches }
}

async function mount(t: TestContext, options: {
  host?: MockHost
  write?: (jobs: DispatchJob[], commit: () => Promise<void>) => Promise<void>
} = {}) {
  const controller = new AbortController()
  const host = options.host ?? mockHost({ storage: { jobs: [] } })
  const writes: DispatchJob[][] = []
  const worker = await mountWorker({
    default(orca: OrcaWorkerApi) {
      main.default({
        ...orca,
        panels: {
          ...orca.panels,
          // The SDK test kit supplies a request context but does not expose its controller.
          handle(name: string, handler: (input: any, context: PanelRequestContext) => unknown) {
            return orca.panels.handle(name, (input, context) => handler(input,
              name === 'dispatch.send' && context.panel.contributionId === caller.panel
                ? { ...context, signal: controller.signal }
                : context
            ))
          }
        },
        storage: {
          ...orca.storage,
          async set(key, value) {
            const commit = () => orca.storage.set(key, value)
            if (key !== 'jobs') return commit()
            const jobs = structuredClone(value) as DispatchJob[]
            writes.push(jobs)
            if (options.write) return options.write(jobs, commit)
            return commit()
          }
        }
      })
    }
  }, { host })
  t.after(() => worker.deactivate())
  return { worker, host, writes, controller }
}

async function assertNoAcceptance(fixture: Awaited<ReturnType<typeof mount>>) {
  assert.deepEqual(await fixture.worker.request('dispatch.receipt', receiptInput), { job: null })
  assert.deepEqual((await fixture.worker.request('jobs.get')).jobs, [])
  assert.deepEqual(fixture.host.data().storage.jobs, [])
}

test('a request aborted before preflight leaves history untouched, with or without a submission ID', gatedTest, async (t) => {
  const cli = recordCli(t)
  const fixture = await mount(t)
  fixture.controller.abort()

  for (const request of [submission, input]) {
    await assert.rejects(fixture.worker.request('dispatch.send', request, caller), /aborted/)
  }
  await assertNoAcceptance(fixture)
  assert.deepEqual(fixture.writes, [])
  assert.deepEqual(fixture.worker.posts, [])
  assert.deepEqual(cli.calls, [])
})

test('aborting a catalog read prevents acceptance and releases the submission ID', gatedTest, async (t) => {
  const projectList = pause()
  let lookupSignal: AbortSignal | undefined
  const cli = recordCli(t, (command, signal) => {
    if (command !== 'project list') return
    lookupSignal = signal
    return projectList.hold()
  })
  const fixture = await mount(t)
  const sending = assert.rejects(fixture.worker.request('dispatch.send', {
    ...submission, mode: 'worktree', projectId
  }, caller), /aborted/)
  await projectList.entered
  assert.equal(lookupSignal, fixture.controller.signal)
  fixture.controller.abort()
  projectList.resume()
  await sending

  await assertNoAcceptance(fixture)
  assert.deepEqual(fixture.writes, [])
  assert.deepEqual(fixture.worker.posts, [])
  assert.deepEqual(cli.calls, [['project', 'list', '--json']])
  const { job } = await fixture.worker.request('dispatch.send', submission)
  assert.equal(job.submissionId, receiptInput.submissionId)
  await turn()
  assert.equal(cli.launches().length, 1)
})

test('an abort at the head of the history write queue skips persistence', gatedTest, async (t) => {
  const priorWrite = pause(), modelRead = pause()
  const cli = recordCli(t, (command) => command === 'agent models' ? modelRead.hold() : undefined)
  const fixture = await mount(t, {
    host: mockHost({ storage: { jobs: [{ id: 'old-row', status: 'failed' }] } }),
    async write(jobs, commit) {
      if (!jobs.length) await priorWrite.hold()
      await commit()
    }
  })
  const deleting = fixture.worker.request('jobs.delete', { id: 'old-row' })
  await priorWrite.entered
  const sending = assert.rejects(fixture.worker.request('dispatch.send', { ...submission, modelId: 'fixture-model' }, caller),
    /aborted/)
  await modelRead.entered
  modelRead.resume()
  // Let completed preflight queue its write behind the blocked deletion.
  await turn()
  fixture.controller.abort()
  priorWrite.resume()
  await Promise.all([deleting, sending])

  await assertNoAcceptance(fixture)
  assert.deepEqual(fixture.writes, [[]])
  assert.deepEqual(fixture.worker.posts.map((post) => post.payload), [{ jobs: [] }])
  assert.equal(cli.launches().length, 0)
})

test('a committed acceptance survives a lost reply, a concurrent replay and worker reactivation', gatedTest, async (t) => {
  const committed = pause(), launching = pause()
  const cli = recordCli(t, (command, signal) => {
    if (command !== 'agent launch') return
    assert.equal(signal, undefined)
    return launching.hold()
  })
  const fixture = await mount(t, {
    async write(jobs, commit) {
      await commit()
      if (jobs[0]?.status === 'dispatching' && fixture.writes.length === 1) await committed.hold()
    }
  })
  const { worker, host } = fixture
  const sending = worker.request('dispatch.send', submission, caller)
  await committed.entered
  fixture.controller.abort()
  let lookupReturned = false
  const lookup = worker.request('dispatch.receipt', receiptInput).then((out) => {
    lookupReturned = true
    return out
  })
  const replay = worker.request('dispatch.send', { ...submission, prompt: 'Must not send a different prompt' })
  await turn()
  assert.equal(lookupReturned, false)
  assert.equal(cli.launches().length, 0)
  committed.resume()
  const [accepted, checked, retried] = await Promise.all([sending, lookup, replay])
  assert.deepEqual(checked, accepted)
  assert.deepEqual(retried, accepted)
  assert.equal(accepted.job.status, 'dispatching')
  await launching.entered
  const [launch] = cli.launches()
  assert.equal(launch[launch.indexOf('--prompt') + 1], submission.prompt)
  launching.resume()
  await turn()
  const { job } = await worker.request('dispatch.receipt', receiptInput)
  assert.equal(job?.id, accepted.job.id)
  assert.equal(job?.status, 'dispatched')

  await worker.deactivate()
  const restarted = await mountWorker(main, { host })
  t.after(() => restarted.deactivate())
  assert.deepEqual(await restarted.request('dispatch.receipt', receiptInput), { job })
  assert.deepEqual(await restarted.request('dispatch.send', submission), { job })
  assert.equal(cli.launches().length, 1)
})

function loseFirstReply(fixture: Awaited<ReturnType<typeof mount>>) {
  const timeout = gate()
  let firstSend = true
  const worker = fixture.worker
  const request = (name: string, input: any) => {
    if (name !== 'dispatch.send' || !firstSend) return worker.request(name, input)
    firstSend = false
    return Promise.race([
      worker.request('dispatch.send', input as DispatchInput, caller),
      timeout.wait.then(() => { throw hostError('timeout', 'Fixture panel timed out') })
    ])
  }
  // Model a panel that also missed the jobs.updated notification.
  return {
    worker: { ...worker, request: request as TestWorker['request'], posts: [] },
    expire() { timeout.open(); fixture.controller.abort() }
  }
}

test('the panel keeps a pre-acceptance timeout draft and permits a fresh submission', gatedTest, async (t) => {
  const agentList = pause()
  const cli = recordCli(t, (command, signal) => command === 'agent installed' && signal ? agentList.hold() : undefined)
  const fixture = await mount(t)
  const bridge = loseFirstReply(fixture)
  const panel = await mountPanel(bridge.worker)
  panel.type(input.prompt)
  panel.enter()
  await agentList.entered
  bridge.expire()
  agentList.resume()
  await panel.settle()

  assert.match(panel.element('errorBox').textContent, /was not accepted/)
  assert.equal(panel.prompt.value, input.prompt)
  assert.equal(panel.dispatch.textContent, 'Dispatch')
  assert.equal(panel.dispatch.disabled, false)
  assert.equal(panel.element('jobCount').textContent, '0')
  assert.equal(cli.launches().length, 0)
  assert.deepEqual(fixture.writes, [])
  const [first] = panel.submissions()
  assert.deepEqual(panel.requests.find(({ name }) => name === 'dispatch.receipt')?.input,
    { submissionId: first.submissionId })

  panel.dispatch.emit('click')
  await panel.settle()
  assert.notEqual(panel.submissions()[1].submissionId, first.submissionId)
  assert.equal(panel.element('jobCount').textContent, '1')
  assert.equal(panel.prompt.value, '')
  assert.equal(cli.launches().length, 1)
})

test('checking a lost acceptance in the panel never resubmits and preserves a newer draft', gatedTest, async (t) => {
  const committed = pause()
  const cli = recordCli(t)
  const fixture = await mount(t, {
    async write(jobs, commit) {
      await commit()
      if (jobs.length === 1 && fixture.writes.length === 1) await committed.hold()
    }
  })
  const bridge = loseFirstReply(fixture)
  let firstLookup = true
  const panel = await mountPanel(bridge.worker, {
    async beforeRequest(name) {
      if (name !== 'dispatch.receipt' || !firstLookup) return
      firstLookup = false
      throw hostError('unavailable', 'Fixture lookup unavailable')
    }
  })
  panel.type(input.prompt)
  panel.dispatch.emit('click')
  await committed.entered
  bridge.expire()
  await panel.settle()
  assert.match(panel.element('errorBox').textContent, /Could not confirm dispatch acceptance/)
  assert.equal(panel.prompt.value, input.prompt)
  assert.equal(panel.dispatch.textContent, 'Check dispatch')
  assert.equal(panel.dispatch.disabled, false)

  panel.type('A newer draft')
  panel.enter()
  await turn()
  assert.equal(panel.dispatch.textContent, 'Checking acceptance…')
  assert.equal(cli.launches().length, 0)
  committed.resume()
  await panel.settle()

  const [sent] = panel.submissions()
  assert.equal(panel.submissions().length, 1)
  assert.deepEqual(panel.requests.filter(({ name }) => name === 'dispatch.receipt').map(({ input }) => input),
    [{ submissionId: sent.submissionId }, { submissionId: sent.submissionId }])
  assert.equal(panel.element('errorBox').textContent, '')
  assert.equal(panel.prompt.value, 'A newer draft')
  assert.equal(panel.element('jobCount').textContent, '1')
  assert.equal(panel.dispatch.textContent, 'Dispatch')
  assert.equal(cli.launches().length, 1)
})
