import { test, type TestContext } from 'node:test'
import { assert, mockHost, mountWorker, type TestWorker } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import type { OrcaServer } from './orca-cli'
import type { DispatchJob, LiveStateT } from './protocol'
import { fixtureServer, mockOrcaCli } from './test/cli-fixture'
import { mountPanel } from './test/panel-fixture'
import * as main from './worker'

const floating = 'global-floating-terminal'
const agent = 'fixture-agent'
const input = { mode: 'floating', prompt: 'Check the staging queue', submissionId: 'fixture-submission' }
const turn = () => new Promise<void>((resolve) => setImmediate(resolve))
const gatedTest = { timeout: 5000 }
type Host = ReturnType<typeof mockHost>
type SavedJob = DispatchJob & { cliServer?: OrcaServer; dispatchProgress?: { stage: string } }

function pause() {
  let entered!: () => void
  let resume!: () => void
  const reached = new Promise<void>((resolve) => { entered = resolve })
  const wait = new Promise<void>((resolve) => { resume = resolve })
  return { reached, resume, async hold() { entered(); await wait } }
}

function savedJob(id: string, overrides: Partial<DispatchJob> = {}): SavedJob {
  return {
    id, name: id, mode: 'floating', status: 'dispatched', createdAt: '2026-01-01T00:00:00.000Z',
    prompt: 'Saved fixture task', agent, projectName: null, botName: null, modelLabel: null, effort: null,
    note: null, error: null, worktreeId: floating, surface: 'terminal', handle: 'term_' + id,
    liveState: 'working', liveOutcome: null, cliServer: fixtureServer(), ...overrides
  }
}

function workspaceStatus(job: DispatchJob, state: 'working' | 'permission' | 'done') {
  return {
    id: job.worktreeId, kind: 'worktree', name: job.name, path: '/fixture/workspace', branch: null, hostId: null,
    status: { state, unread: false, terminalCount: 1, lastActivityAt: null }
  }
}

function recordCli(t: TestContext, launch?: ReturnType<typeof pause>) {
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected provider call') })
  const calls = mockOrcaCli(t, {
    'agent installed': { agents: [{ id: agent, default: true }] },
    'agent models': { models: [] },
    'agent launch': {
      worktreeId: floating, outcome: { kind: 'terminal', handle: 'term_fixture' }, prompt: { outcome: 'handed-to-terminal' }
    },
    'project list': { projects: [] },
    'repo list': { repos: [] },
    'bot list': { bots: [] },
    'worktree list': { worktrees: [] }
  }, (command) => command === 'agent launch' ? launch?.hold() : undefined)
  return () => calls.filter(([group, action]) => group === 'agent' && action === 'launch')
}

async function mountHistory(t: TestContext, host: Host, gates: {
  read?: (attempt: number) => Promise<void> | undefined
  write?: (attempt: number, jobs: SavedJob[]) => Promise<void> | undefined
  workspaceList?: () => Promise<void> | undefined
} = {}) {
  let reads = 0
  const writes: SavedJob[][] = []
  const worker = await mountWorker({
    default(orca: OrcaWorkerApi) {
      main.default({
        ...orca,
        host: {
          ...orca.host,
          async call(method, ...args) {
            const reply = await orca.host.call(method, ...args)
            // Gate the worker's reply after the mock host becomes idle.
            if (method === 'workspace.list') await gates.workspaceList?.()
            return reply
          }
        },
        storage: {
          ...orca.storage,
          async get(key) {
            const value = await orca.storage.get(key)
            if (key !== 'jobs') return value
            // Take a snapshot before waiting, just as an already-issued read can return old data.
            const snapshot = structuredClone(value)
            await gates.read?.(++reads)
            return snapshot
          },
          async set(key, value) {
            if (key !== 'jobs') return orca.storage.set(key, value)
            const snapshot = structuredClone(value) as SavedJob[]
            writes.push(snapshot)
            await gates.write?.(writes.length, snapshot)
            await orca.storage.set(key, snapshot)
          }
        }
      })
    }
  }, { host })
  t.after(() => worker.deactivate())
  return { worker, writes, get reads() { return reads } }
}

async function readHistory(worker: TestWorker, host: Host) {
  const { jobs } = await worker.request('jobs.get')
  const saved = host.data().storage.jobs as SavedJob[]
  assert.deepEqual(jobs, saved.map(publicJob))
  return jobs
}

function publicJob({ dispatchProgress, cliServer, ...job }: SavedJob) {
  return job
}

function reportState(worker: TestWorker, job: DispatchJob, state: LiveStateT) {
  const receivedAt = Date.now()
  return worker.emit('agent.status.changed', {
    workspaceId: job.worktreeId!, workspaceListId: job.worktreeId!, terminalId: job.handle!,
    paneKey: 'pane_fixture', receivedAt, state,
    mainAgent: { state, stateStartedAt: receivedAt, ...(state === 'done' ? { outcome: 'success' as const } : {}) }
  })
}

test('startup and first dispatch share a storage read; delayed reconciliation skips changed and deleted rows', gatedTest, async (t) => {
  const launches = recordCli(t)
  const initialRead = pause()
  const duplicateRead = pause()
  const statusRead = pause()
  const older = savedJob('older', { worktreeId: 'fixture-worktree' })
  const removed = savedJob('removed')
  const host = mockHost({
    storage: { jobs: [older, removed] },
    results: {
      'statusBar.update': () => ({ ok: true }),
      'workspace.list': () => ({ workspaces: [workspaceStatus(older, 'done'), workspaceStatus(removed, 'done')], truncated: false })
    }
  })
  const history = await mountHistory(t, host, {
    // If startup starts two reads, a third read would finish before either one.
    read: (attempt) => attempt === 1 ? initialRead.hold() : attempt === 2 ? duplicateRead.hold() : undefined,
    workspaceList: statusRead.hold
  })
  const { worker, writes } = history
  await initialRead.reached
  const loading = worker.request('jobs.get')
  const sending = worker.request('dispatch.send', input)
  await turn()
  assert.equal(history.reads, 1)
  assert.deepEqual(writes, [])
  assert.deepEqual(launches(), [])

  initialRead.resume()
  await statusRead.reached
  await loading
  const { job } = await sending
  await reportState(worker, older, 'waiting')
  await worker.request('jobs.delete', { id: removed.id })
  const before = await readHistory(worker, host)
  assert.deepEqual(before.map((row) => [row.id, row.liveState]), [[older.id, 'waiting'], [job.id, null]])
  assert.equal(before[1].status, 'dispatched')

  const attempts = writes.length
  duplicateRead.resume()
  statusRead.resume()
  await turn()
  assert.equal(history.reads, 1)
  assert.equal(writes.length, attempts)
  assert.deepEqual(await readHistory(worker, host), before)
  assert.deepEqual((await worker.request('dispatch.send', input)).job, before[1])
  assert.equal(launches().length, 1)
})

test('a slower startup reconciliation cannot supersede a fresher poll', gatedTest, async (t) => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const oldPoll = pause()
  const job = savedJob('fixture')
  let polls = 0
  const host = mockHost({
    storage: { jobs: [job] },
    results: {
      'workspace.list': () => ({ workspaces: [workspaceStatus(job, ++polls === 1 ? 'done' : 'working')], truncated: false })
    }
  })
  const { worker, writes } = await mountHistory(t, host, { workspaceList: () => polls === 1 ? oldPoll.hold() : undefined })
  await oldPoll.reached
  now += 5001
  assert.deepEqual(await readHistory(worker, host), [publicJob(job)])
  assert.equal(polls, 2)
  oldPoll.resume()
  await turn()
  assert.deepEqual(writes, [])
  assert.deepEqual(await readHistory(worker, host), [publicJob(job)])
})

test('a pending or rejected launch receipt cannot dirty history or undo a queued deletion', gatedTest, async (t) => {
  const launches = recordCli(t)
  const receiptWrite = pause()
  const host = mockHost({ storage: { jobs: [] } })
  const { worker, writes } = await mountHistory(t, host, {
    async write(_, [row]) {
      if (row?.status !== 'dispatched') return
      await receiptWrite.hold()
      throw new Error('Fixture launch receipt write failed')
    }
  })
  const { job } = await worker.request('dispatch.send', input)
  await receiptWrite.reached
  const beforeDelete = writes.length
  assert.equal(writes.at(-1)?.[0].status, 'dispatched')
  assert.equal(job.status, 'dispatching')
  assert.deepEqual(await readHistory(worker, host), [job])
  assert.deepEqual((await worker.request('dispatch.send', input)).job, job)
  assert.equal(launches().length, 1)
  const deleting = worker.request('jobs.delete', { id: job.id })
  await turn()
  assert.equal(writes.length, beforeDelete)
  assert.deepEqual(worker.posts.map((post) => post.payload), [{ jobs: [job] }])

  receiptWrite.resume()
  assert.deepEqual(await deleting, { jobs: [], removed: 1 })
  await turn()
  assert.deepEqual(await readHistory(worker, host), [])
  assert.deepEqual(writes.slice(beforeDelete), [[]])
  assert.deepEqual(worker.posts.map((post) => post.payload), [{ jobs: [job] }, { jobs: [] }])
})

test('repeated result write failures leave acceptance replayable without launching again', gatedTest, async (t) => {
  const launches = recordCli(t)
  const fallbackWrite = pause()
  const host = mockHost({ storage: { jobs: [] } })
  const { worker, writes } = await mountHistory(t, host, {
    async write(_, [row]) {
      if (row?.dispatchProgress?.stage === 'result') throw new Error('Fixture launch receipt write failed')
      if (row?.status === 'unknown') {
        await fallbackWrite.hold()
        throw new Error('Fixture fallback write failed')
      }
    }
  })
  const { job } = await worker.request('dispatch.send', input)
  await fallbackWrite.reached
  assert.equal(writes.at(-1)?.[0].status, 'unknown')
  assert.equal(writes.at(-1)?.[0].handle, job.handle)
  assert.deepEqual(await readHistory(worker, host), [job])
  fallbackWrite.resume()
  await turn()

  assert.ok(worker.logs.some((log) => log.includes('Fixture fallback write failed')))
  assert.deepEqual((await worker.request('dispatch.send', input)).job, job)
  assert.deepEqual(await readHistory(worker, host), [job])
  assert.deepEqual(worker.posts.map((post) => post.payload), [{ jobs: [job] }])
  assert.equal(launches().length, 1)
})

test('a panel deletion commits ahead of a delayed launch reply and stays deleted', gatedTest, async (t) => {
  const launchReply = pause()
  const launches = recordCli(t, launchReply)
  const host = mockHost({ storage: { jobs: [] } })
  const { worker, writes } = await mountHistory(t, host)
  const panel = await mountPanel(worker)
  panel.type(input.prompt)
  panel.enter()
  await launchReply.reached
  await panel.settle()
  assert.equal(panel.element('jobCount').textContent, '1')
  panel.rowAction('Delete').emit('click')
  await panel.settle()
  assert.equal(panel.element('jobCount').textContent, '0')
  assert.deepEqual(writes.at(-1), [])
  const afterDelete = writes.length

  launchReply.resume()
  await turn()
  panel.deliverPosts()
  assert.equal(launches().length, 1)
  assert.equal(writes.length, afterDelete)
  assert.deepEqual(await readHistory(worker, host), [])
  assert.equal(panel.element('jobCount').textContent, '0')
})

test('an event queued during deletion stays bound to its original terminal job', gatedTest, async (t) => {
  const deleteWrite = pause()
  const removed = savedJob('removed')
  const other = savedJob('other')
  const host = mockHost({ storage: { jobs: [removed, other] } })
  const { worker, writes } = await mountHistory(t, host, {
    write: (attempt) => attempt === 1 ? deleteWrite.hold() : undefined
  })
  const deleting = worker.request('jobs.delete', { id: removed.id })
  await deleteWrite.reached
  const done = reportState(worker, removed, 'done')
  await turn()
  assert.deepEqual(await readHistory(worker, host), [publicJob(removed), publicJob(other)])
  deleteWrite.resume()

  await Promise.all([deleting, done])
  assert.deepEqual(writes, [[other]])
  assert.deepEqual(await readHistory(worker, host), [publicJob(other)])
})

test('failed live and delete writes leave the committed row available for the next update', gatedTest, async (t) => {
  recordCli(t)
  const liveWrite = pause()
  const deleteWrite = pause()
  const job = savedJob('fixture')
  const host = mockHost({
    storage: { jobs: [job] },
    results: { 'notifications.show': () => ({ ok: true }) }
  })
  const { worker, writes } = await mountHistory(t, host, {
    async write(attempt) {
      if (attempt === 1) {
        await liveWrite.hold()
        throw new Error('Fixture live write failed')
      }
      if (attempt === 2) {
        await deleteWrite.hold()
        throw new Error('Fixture delete write failed')
      }
    }
  })
  const panel = await mountPanel(worker)
  const done = reportState(worker, job, 'done')
  await liveWrite.reached
  panel.rowAction('Delete').emit('click')
  await turn()
  assert.equal(writes.length, 1)
  assert.deepEqual(await readHistory(worker, host), [publicJob(job)])

  liveWrite.resume()
  await done
  await deleteWrite.reached
  const blocked = reportState(worker, job, 'blocked')
  await turn()
  assert.equal(writes.length, 2)
  assert.deepEqual(await readHistory(worker, host), [publicJob(job)])
  assert.equal(worker.posts.length, 0)
  assert.deepEqual(host.callsOf('notifications.show'), [])
  deleteWrite.resume()

  await blocked
  await panel.settle()
  panel.deliverPosts()
  const updated = { ...publicJob(job), liveState: 'blocked' }
  assert.deepEqual(await readHistory(worker, host), [updated])
  assert.deepEqual(worker.posts.map((post) => post.payload), [{ jobs: [updated] }])
  assert.match(panel.element('errorBox').textContent, /Fixture delete write failed/)
  assert.equal(panel.element('jobCount').textContent, '1')
  assert.equal(host.callsOf('notifications.show').length, 1)
  panel.rowAction('Delete').emit('click')
  await panel.settle()
  assert.deepEqual(await readHistory(worker, host), [])
  assert.equal(panel.element('jobCount').textContent, '0')
})

test('startup reconciliation notifies only after the final live state commits', gatedTest, async (t) => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const reconcileWrite = pause()
  const job = savedJob('fixture')
  const host = mockHost({
    storage: { jobs: [job] },
    results: {
      'workspace.list': () => ({ workspaces: [workspaceStatus(job, 'permission')], truncated: false }),
      'agents.list': () => ({ agents: [{ terminalId: job.handle, state: 'done', title: null, agent, stateStartedAt: now }] }),
      'notifications.show': () => ({ ok: true })
    }
  })
  const { worker, writes } = await mountHistory(t, host, {
    async write(attempt) {
      if (attempt !== 1) return
      await reconcileWrite.hold()
      throw new Error('Fixture reconcile write failed')
    }
  })
  await reconcileWrite.reached
  assert.equal(writes[0][0].liveState, 'done')
  assert.deepEqual(await readHistory(worker, host), [publicJob(job)])
  assert.equal(worker.posts.length, 0)
  assert.deepEqual(host.callsOf('notifications.show'), [])

  reconcileWrite.resume()
  await turn()
  assert.deepEqual(await readHistory(worker, host), [publicJob(job)])
  assert.equal(worker.posts.length, 0)
  assert.deepEqual(host.callsOf('notifications.show'), [])

  now += 5001
  const updated = { ...publicJob(job), liveState: 'done' }
  assert.deepEqual(await readHistory(worker, host), [updated])
  assert.deepEqual(worker.posts.map((post) => post.payload), [{ jobs: [updated] }])
  const notices = host.callsOf('notifications.show') as { title: string }[]
  assert.equal(notices.length, 1)
  assert.match(notices[0].title, /finished/)
})

test('history retains the same last 100 records and does not restore evicted jobs on delete', async (t) => {
  recordCli(t)
  const saved = Array.from({ length: 100 }, (_, index) => savedJob('old_' + index))
  const host = mockHost({ storage: { jobs: saved } })
  const { worker } = await mountHistory(t, host)
  const { job } = await worker.request('dispatch.send', input)
  await turn()
  const retained = await readHistory(worker, host)
  assert.deepEqual(retained.map((row) => row.id), [...saved.slice(1).map((row) => row.id), job.id])
  assert.deepEqual(await worker.request('jobs.delete', { id: job.id }), { jobs: saved.slice(1).map(publicJob), removed: 1 })
  assert.deepEqual(await readHistory(worker, host), saved.slice(1).map(publicJob))
})
