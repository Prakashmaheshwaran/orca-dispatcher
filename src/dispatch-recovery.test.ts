import childProcess from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import { test, type TestContext } from 'node:test'
import { assert, mockHost, mountWorker, type MockHostOptions, type TestWorker } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import type { DispatchJob } from './protocol'
import { fixtureServer, scopedBotHomes } from './test/cli-fixture'
import { mountPanel } from './test/panel-fixture'
import * as main from './worker'

const projectId = 'github:fixture/recovery'
const worktreeId = 'repo-fixture::/fixture/worktree'
const agent = 'fixture-agent'
const model = 'fixture/model'
const session = 'ee4c4a1f-0492-409d-9aaf-ecd3916489f5'
const address = 'orca_session_id:' + session
const requestId = 'd4a46383-48a7-4c7e-9ada-f447a6b6a89f'
const operationId = '1787600000000-deadbeef000000000000000000000000'
const bot = { id: 'fixture-bot', name: 'Fixture bot', chats: { count: 2 } }
const dispatcher = 'term_recovery_dispatcher'
const pairedHost = 'fixture-host'
const input = { mode: 'worktree', projectId, prompt: 'Check the staging queue', submissionId: 'fixture-submission' }
const gatedTest = { timeout: 5000 }
const turn = () => new Promise<void>((resolve) => setImmediate(resolve))

type SavedJob = DispatchJob & {
  dispatchProgress?: { stage: string; kind?: string; worktreeId?: string; requestId?: string; outcome?: Pick<DispatchJob, 'handle'> }
}

function pause(t: TestContext) {
  let reached!: () => void
  let release!: () => void
  const entered = new Promise<void>((resolve) => { reached = resolve })
  const waiting = new Promise<void>((resolve) => { release = resolve })
  t.after(() => release())
  return { entered, release, async hold() { reached(); await waiting } }
}

const ok = (result: unknown) => ({ ok: true, result })
const lostMail = { ok: false, error: {
  code: 'runtime_timeout', message: 'Lost fixture reply', data: { orchestrationRequestId: requestId }
} }
const launch = { worktreeId, operationId, outcome: { kind: 'structured', sessionId: session }, prompt: { outcome: 'journaled' } }
const handoff = { message: { id: 'msg_fixture', to_handle: address } }
const lookup = (method: string, receipt: unknown) => ({ requestId, method, state: 'completed', receipt })

function recordCli(t: TestContext, respond: (args: string[]) => object | Promise<object> = (args) =>
  assert.fail('Unexpected fixture CLI action: ' + args.join(' ')), pairing = { revision: 1 }) {
  const env = {
    ORCA_CLI_COMMAND: './recovery-fixture-only', ORCA_DISPATCH_FROM: dispatcher,
    ORCA_ENVIRONMENT: pairedHost, ORCA_TERMINAL_HANDLE: 'term_fixture_caller'
  }
  const old = Object.entries(env).map(([key]) => [key, process.env[key]] as const)
  Object.assign(process.env, env)
  const home = t.mock.method(os, 'homedir', () => '/dispatcher-recovery-fixture-only')
  t.mock.method(globalThis, 'fetch', async () => assert.fail('Unexpected provider request'))

  const calls: { args: string[]; host?: string; caller?: string }[] = []
  const catalogs: Record<string, unknown> = {
    'project list': { projects: [{ id: projectId, displayName: 'Fixture project' }] },
    'agent installed': { agents: [{ id: agent, default: true }] },
    'agent models': { models: [{ id: model, label: 'Fixture model' }] },
    'worktree list': { worktrees: [{ id: worktreeId, projectId }] },
    'bot list': { bots: [bot] },
    'agent show': { places: [{ workspace: bot.name }] }
  }
  const exec = t.mock.method(childProcess, 'execFile', (
    file: string, args: string[], options: { env: NodeJS.ProcessEnv },
    callback: (error: Error | null, stdout: string, stderr: string) => void
  ) => {
    assert.equal(file, env.ORCA_CLI_COMMAND)
    const command = args.slice(0, 2).join(' ')
    if (command === 'environment show') {
      callback(null, JSON.stringify(ok({ environment: {
        id: args[2].slice('--environment='.length), pairingRevision: pairing.revision
      } })), '')
    } else if (Object.hasOwn(catalogs, command)) callback(null, JSON.stringify(ok(catalogs[command])), '')
    else {
      calls.push({ args, host: options.env.ORCA_ENVIRONMENT, caller: options.env.ORCA_TERMINAL_HANDLE })
      void Promise.resolve(respond(args)).then((reply) => {
        const error = 'ok' in reply && reply.ok === false ? Object.assign(new Error('Fixture refusal'), { code: 1 }) : null
        callback(error, JSON.stringify(reply), '')
      })
    }
    return new childProcess.ChildProcess()
  })
  syncBuiltinESMExports()
  t.after(() => {
    exec.mock.restore()
    home.mock.restore()
    syncBuiltinESMExports()
    for (const [key, value] of old) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  return calls
}

async function mount(t: TestContext, options: MockHostOptions = {}, beforeWrite?: (jobs: SavedJob[]) => Promise<void>) {
  const host = mockHost({ settings: { routerProvider: 'off', cleanupProvider: 'off' }, ...options })
  let stopped = false
  const worker = await mountWorker({
    default(orca: OrcaWorkerApi) {
      main.default({
        ...orca,
        storage: {
          ...orca.storage,
          async set(key, value) {
            if (key === 'jobs') await beforeWrite?.(value as SavedJob[])
            // mountWorker deactivates handlers; model a killed process dropping its pending writes.
            if (stopped) throw new Error('Fixture worker stopped')
            await orca.storage.set(key, value)
          }
        }
      })
    }
  }, { host })
  async function stop() {
    if (stopped) return
    stopped = true
    await worker.deactivate()
  }
  t.after(stop)
  return {
    worker, host, stop,
    snapshot: () => structuredClone(host.data().storage) as NonNullable<MockHostOptions['storage']>,
    get saved() { return (host.data().storage.jobs ?? []) as SavedJob[] }
  }
}

async function settledJobs(worker: TestWorker) {
  await turn()
  return (await worker.request('jobs.get')).jobs
}

const activeWorkspace = {
  id: worktreeId, kind: 'worktree', projectId, name: 'Fixture worktree', path: '/fixture/worktree',
  branch: null, hostId: null, status: { state: 'working', terminalCount: 1, unread: false, lastActivityAt: null }
}

test('reactivation settles an accepted submission interrupted before its first CLI mutation', gatedTest, async (t) => {
  const calls = recordCli(t)
  const beforeLaunch = pause(t)
  const first = await mount(t, {}, async ([job]) => {
    if (job?.dispatchProgress?.stage === 'request') await beforeLaunch.hold()
  })
  const { job } = await first.worker.request('dispatch.send', input)
  await beforeLaunch.entered
  assert.equal(first.saved[0].dispatchProgress?.stage, 'ready')
  assert.deepEqual((await first.worker.request('jobs.get')).jobs, [job])
  assert.deepEqual(calls, [])
  const storage = first.snapshot()
  await first.stop()
  beforeLaunch.release()

  const resumed = await mount(t, { storage })
  const [failed] = await settledJobs(resumed.worker)
  assert.equal(failed.status, 'failed')
  assert.match(failed.error || '', /before sending the prompt/)
  const replay = await resumed.worker.request('dispatch.send', { ...input, prompt: 'Do not replace the accepted task' })
  assert.deepEqual(replay.job, failed)
  assert.equal(failed.id, job.id)
  assert.equal(failed.prompt, input.prompt)
  const panel = await mountPanel(resumed.worker)
  await panel.settle()
  assert.ok(panel.rowAction('Retry'))
  assert.deepEqual(panel.submissions(), [])
  assert.deepEqual(calls, [])
})

test('a bare checkout is durable before model launch and survives restart without claiming delivery', gatedTest, async (t) => {
  const calls = recordCli(t, (args) => {
    if (args[0] === 'worktree' && args[1] === 'create' && !args.includes('--agent')) return ok({ worktree: { id: worktreeId } })
    if (args[0] === 'worktree' && args[1] === 'activate') return ok({})
    return assert.fail('Unexpected action: ' + args.join(' '))
  })
  const beforeLaunch = pause(t)
  const first = await mount(t, {}, async ([job]) => {
    if (job?.dispatchProgress?.kind === 'launch') await beforeLaunch.hold()
  })
  const { job } = await first.worker.request('dispatch.send', { ...input, modelId: model })
  await beforeLaunch.entered
  assert.equal(first.saved[0].worktreeId, worktreeId)
  assert.equal(first.saved[0].dispatchProgress?.stage, 'ready')
  assert.equal(calls.length, 1)
  const storage = first.snapshot()
  await first.stop()
  beforeLaunch.release()

  const resumed = await mount(t, { storage, results: {
    'workspace.list': () => ({ workspaces: [activeWorkspace], truncated: false })
  } })
  const [failed] = await settledJobs(resumed.worker)
  assert.equal(failed.id, job.id)
  assert.equal(failed.status, 'failed')
  assert.equal(failed.worktreeId, worktreeId)
  assert.equal(failed.liveState, null)
  assert.match(failed.error || '', /after creating the worktree, before launching/)
  await resumed.worker.request('job.open', { id: job.id })
  assert.deepEqual(calls.map(({ args }) => args), [
    ['worktree', 'create', '--project', projectId, '--name', job.name, '--no-parent', '--json'],
    ['worktree', 'activate', '--worktree', 'id:' + worktreeId, '--json']
  ])
})

for (const promptAccepted of [true, false]) {
  const label = promptAccepted ? 'a prompt acceptance' : 'an agent-only launch'
  test(`${label} receipt is interpreted on reactivation`, gatedTest, async (t) => {
    const calls = recordCli(t, (args) => {
      assert.ok(args.includes('--agent') && args.includes('--prompt'))
      const { prompt, ...agentOnly } = launch
      return ok({ worktree: { id: worktreeId }, launch: promptAccepted ? launch : agentOnly })
    })
    const writingResult = pause(t)
    const first = await mount(t, {}, async ([job]) => {
      if (job?.status === 'dispatched') await writingResult.hold()
    })
    const { job } = await first.worker.request('dispatch.send', input)
    await writingResult.entered
    assert.equal(first.saved[0].status, 'dispatching')
    assert.equal(first.saved[0].dispatchProgress?.outcome?.handle, address)
    const storage = first.snapshot()
    await first.stop()
    writingResult.release()

    const resumed = await mount(t, { storage })
    const [recovered] = await settledJobs(resumed.worker)
    assert.equal(recovered.id, job.id)
    assert.equal(recovered.status, promptAccepted ? 'dispatched' : 'unknown')
    assert.equal(recovered.handle, address)
    assert.equal(recovered.surface, 'structured')
    assert.equal(recovered.worktreeId, worktreeId)
    assert.equal(resumed.saved[0].dispatchProgress, undefined)
    assert.deepEqual((await resumed.worker.request('dispatch.send', input)).job, recovered)
    assert.equal(calls.length, 1)
  })
}

test('a lost launch stays unknown after restart even when the target has live activity', gatedTest, async (t) => {
  const replay = pause(t)
  const calls = recordCli(t, async (args) => {
    assert.deepEqual(args.slice(0, 2), ['agent', 'launch'])
    if (args.includes('--retry-launch')) {
      await replay.hold()
      return ok(launch)
    }
    return { ok: false, error: { code: 'agent_session_operation_unknown', message: 'Lost launch', data: { operationId } } }
  })
  const first = await mount(t)
  const { job } = await first.worker.request('dispatch.send', { ...input, worktreeId })
  await replay.entered
  assert.equal(first.saved[0].dispatchProgress?.kind, 'launch')
  assert.equal(first.saved[0].dispatchProgress?.worktreeId, worktreeId)
  const storage = first.snapshot()
  await first.stop()
  replay.release()

  const resumed = await mount(t, { storage, results: {
    'workspace.list': () => ({ workspaces: [activeWorkspace], truncated: false })
  } })
  const [unknown] = await settledJobs(resumed.worker)
  assert.equal(unknown.id, job.id)
  assert.equal(unknown.status, 'unknown')
  assert.equal(unknown.worktreeId, worktreeId)
  assert.equal(unknown.handle, null)
  assert.equal(unknown.liveState, null)
  assert.equal(calls.length, 2, 'only the original activation may have retried its known launch request')
})

test('restart only reads a lost handoff receipt and ignores incomplete or unrelated results', gatedTest, async (t) => {
  const originalLookup = pause(t)
  const deletionLookup = pause(t)
  let respondToLookup = async (): Promise<object> => {
    await originalLookup.hold()
    return ok({ requestId, state: 'absent' })
  }
  const calls = recordCli(t, (args) => {
    if (args[0] === 'orchestration' && args[1] === 'send' && !args.includes('--retry-request')) return lostMail
    assert.deepEqual(args, ['orchestration', 'request-show', '--request', requestId, '--json'])
    return respondToLookup()
  })
  const first = await mount(t)
  const { job } = await first.worker.request('dispatch.send', { mode: 'bot', botId: bot.id, prompt: input.prompt })
  await originalLookup.entered
  assert.equal(first.saved[0].dispatchProgress?.requestId, requestId)
  const storage = first.snapshot()
  await first.stop()
  originalLookup.release()

  const completed = lookup('orchestration.send', handoff)
  for (const result of [
    { ...completed, requestId: 'other-request' },
    { ...completed, method: 'orchestration.reply' },
    { ...completed, state: 'pending' },
    { ...completed, state: 'absent' },
    { ...completed, receipt: {} },
    completed
  ]) {
    respondToLookup = async () => ok(result)
    const resumed = await mount(t, { storage: structuredClone(storage) })
    const [row] = await settledJobs(resumed.worker)
    assert.equal(row.id, job.id)
    assert.equal(row.status, result === completed ? 'dispatched' : 'unknown')
    assert.equal(row.handle, result === completed ? address : null)
    assert.equal(resumed.saved[0].dispatchProgress, undefined)
    await resumed.stop()
  }

  respondToLookup = async () => {
    await deletionLookup.hold()
    return ok(completed)
  }
  const resumed = await mount(t, { storage })
  await deletionLookup.entered
  await resumed.worker.request('jobs.delete', { id: job.id })
  deletionLookup.release()
  assert.deepEqual(await settledJobs(resumed.worker), [])
  assert.deepEqual(resumed.worker.posts.map(({ payload }) => payload), [{ jobs: [] }])
  assert.equal(calls.filter(({ args }) => args[1] === 'send').length, 1)
  assert.ok(calls.every(({ host, caller }) => host === pairedHost && caller === undefined))
})

test('startup uses only a matching Home send receipt through the original pairing', gatedTest, async (t) => {
  const replay = pause(t)
  const accepted = { status: 'accepted', receipt: { requestId, orcaSessionId: session } }
  let receipt: object = accepted
  const pairing = { revision: 1 }
  const calls = recordCli(t, async (args) => {
    if (args[0] === 'agent' && args[1] === 'send') {
      if (args.includes('--retry-request')) await replay.hold()
      return lostMail
    }
    assert.deepEqual(args, ['orchestration', 'request-show', '--request', requestId, '--json'])
    return ok(lookup('agent.send', receipt))
  }, pairing)
  const first = await mount(t, { storage: scopedBotHomes({ [bot.id]: session }, fixtureServer(pairedHost, pairing.revision)) })
  await first.worker.request('dispatch.send', { mode: 'bot', botId: bot.id, prompt: input.prompt })
  await replay.entered
  assert.equal(first.saved[0].dispatchProgress?.requestId, requestId)
  const storage = first.snapshot()
  await first.stop()
  replay.release()

  process.env.ORCA_ENVIRONMENT = 'other-fixture-host'
  pairing.revision = 2
  const moved = await mount(t, { storage: structuredClone(storage) })
  assert.equal((await settledJobs(moved.worker))[0].status, 'unknown')
  await moved.stop()
  assert.equal(calls.length, 2, 'a replaced pairing must prevent the read')
  pairing.revision = 1

  for (const [result, expected] of [
    [{ ...accepted, receipt: { requestId, orcaSessionId: 'other-session' } }, 'unknown'],
    [{ status: 'refused', code: 'agent_unavailable', message: 'Fixture refused the message' }, 'failed'],
    [accepted, 'dispatched']
  ] as const) {
    receipt = result
    const resumed = await mount(t, { storage: structuredClone(storage) })
    const [row] = await settledJobs(resumed.worker)
    assert.equal(row.status, expected)
    assert.equal(row.botChatId, address)
    assert.equal(row.handle, expected === 'dispatched' ? requestId : null)
    await resumed.stop()
  }
  assert.deepEqual(calls.slice(0, 2).map(({ args }) => args.slice(0, 2)), [['agent', 'send'], ['agent', 'send']])
  assert.equal(calls.slice(2).length, 3)
  assert.ok(calls.slice(2).every(({ args }) => args[1] === 'request-show'))
  assert.ok(calls.every(({ host, caller }) => host === pairedHost && caller === undefined))
})

test('legacy dispatching rows become unknown and the panel can inspect, edit or delete them', async (t) => {
  const calls = recordCli(t)
  const known = {
    ...input, id: 'known', name: 'Known destination', status: 'dispatching', worktreeId,
    surface: 'structured', handle: address, liveState: 'working', createdAt: '2026-01-02T00:00:00Z'
  }
  const handleless = { ...known, id: 'missing', name: 'No destination', worktreeId: null, handle: null, createdAt: '2026-01-01T00:00:00Z' }
  const failed = { ...handleless, id: 'failed', name: 'Previously failed', status: 'failed' }
  const resumed = await mount(t, {
    storage: { jobs: [known, handleless, failed] },
    results: {
      'workspace.list': () => ({ workspaces: [activeWorkspace], truncated: false }),
      'agents.list': () => ({ agents: [{ sessionId: session, state: 'working' }] })
    }
  })
  const jobs = await settledJobs(resumed.worker)
  assert.deepEqual(jobs.map(({ status }) => status), ['unknown', 'unknown', 'failed'])
  assert.deepEqual(jobs.slice(0, 2).map(({ handle, liveState }) => [handle, liveState]), [[address, null], [null, null]])
  assert.deepEqual(calls, [])
  await assert.rejects(() => resumed.worker.request('job.followup', { id: known.id, text: 'No verified delivery' }), /no verified original/)

  const panel = await mountPanel(resumed.worker)
  await panel.settle()
  panel.element('clearFailedBtn').emit('click')
  await panel.settle()
  const [withTarget, withoutTarget] = panel.element('jobsList').children
  assert.equal(withTarget.children[0].children[1].children[0].children[0].textContent, 'delivery unknown')
  assert.match(withTarget.children[0].children[1].children[2].textContent, /Inspect the destination/)
  assert.deepEqual(withTarget.children[1].children.map(({ textContent }) => textContent), ['Inspect', 'Edit', 'Delete'])
  assert.deepEqual(withoutTarget.children[1].children.map(({ textContent }) => textContent), ['Edit', 'Delete'])
  panel.rowAction('Inspect').emit('click')
  await panel.settle()
  assert.match(panel.element('errorBox').textContent, /no verified original Orca server/)
  panel.rowAction('Edit').emit('click')
  await panel.settle()
  assert.equal(panel.prompt.value, known.prompt)
  assert.deepEqual(panel.submissions(), [])
  assert.deepEqual(calls, [])
  panel.rowAction('Delete').emit('click')
  await panel.settle()
  assert.deepEqual((await settledJobs(resumed.worker)).map(({ id }) => id), [handleless.id])
})

test('a failed recovery write leaves the last committed state visible until the next poll commits', gatedTest, async (t) => {
  const calls = recordCli(t)
  const writing = pause(t)
  const job = { ...input, id: 'interrupted', name: 'Interrupted', status: 'dispatching' }
  let rejected = false
  const resumed = await mount(t, { storage: { jobs: [job] } }, async ([row]) => {
    if (row?.status === 'unknown' && !rejected) {
      await writing.hold()
      rejected = true
      throw new Error('Fixture recovery write failed')
    }
  })
  await writing.entered
  assert.deepEqual((await resumed.worker.request('jobs.get')).jobs, [job])
  assert.deepEqual(resumed.worker.posts, [])
  writing.release()
  await turn()
  assert.deepEqual(resumed.saved, [job])
  await resumed.worker.request('jobs.get')
  const [recovered] = await settledJobs(resumed.worker)
  assert.equal(recovered.status, 'unknown')
  assert.deepEqual(resumed.worker.posts.map(({ payload }) => payload), [{ jobs: [recovered] }])
  assert.deepEqual(calls, [])
})
