import childProcess from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import { test, type TestContext } from 'node:test'
import { assert, mockHost, mountWorker, type MockHostOptions } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import type { DispatchInput, DispatchJob } from './protocol'
import { fixtureServer, scopedBotHomes } from './test/cli-fixture'
import * as main from './worker'

const project = { id: 'github:fixture/replay', displayName: 'Replay fixture' }
const worktreeId = 'repo-fixture::/worktrees/replay'
const model = { id: 'fixture/model', label: 'Fixture model', efforts: [{ value: 'high', label: 'High' }] }
const prefs = { modelId: model.id, effort: 'high' }
const session = '11111111-1111-4111-8111-111111111111'
const address = 'orca_session_id:' + session
const dispatcher = 'term_dispatch-fixture'
const bot = { id: 'fixture-bot', name: 'Fixture bot', agent: 'codex' }
const pairedHost = 'fixture-paired-host'
const botStorage = scopedBotHomes({ [bot.id]: session }, fixtureServer(pairedHost))
const operationId = '1787600000000-0123456789abcdef0123456789abcdef'
const createId = '22222222-2222-4222-8222-222222222222'
const chatId = '33333333-3333-4333-8333-333333333333'
const handoffId = '44444444-4444-4444-8444-444444444444'
const prompt = '--do not parse this as a flag\n  keep this indentation'
const launchResult = {
  operationId, worktreeId, outcome: { kind: 'structured', sessionId: session }, prompt: { outcome: 'journaled' }
}
const chatResult = { status: 'accepted', receipt: { requestId: chatId, orcaSessionId: session } }
const handoffResult = { message: { id: 'msg_fixture', to_handle: address } }

type Invocation = {
  file: string
  args: string[]
  cwd?: string
  host?: string
  caller?: string
}
type Reply = { stdout: string; code?: number } | { timeout: true }

const ok = (result: unknown): Reply => ({ stdout: JSON.stringify({ id: 'rpc-fixture', ok: true, result }) })
const error = (code: string, message: string, data?: object): Reply => ({
  code: 1,
  stdout: JSON.stringify({ id: 'local', ok: false, error: { code, message, data } })
})
const lostLaunch = error('agent_session_operation_unknown', 'Orca could not confirm the launch outcome', {
  operationId, launchOutcome: 'unknown', retrySafe: true
})
const lostChat = error('runtime_timeout', 'Orca could not confirm the chat send', { orchestrationRequestId: chatId })
const lostHandoff = error('runtime_timeout', 'The reply from the sender session was lost', {
  orchestrationRequestId: handoffId, recovery: { disposition: 'outcome_unknown' }
})
const missingHome = error('agent_unknown', 'The original Home session is unavailable. Nothing was sent.')

async function fixture(t: TestContext, respond: (call: Invocation) => Reply, storage: MockHostOptions['storage'] = {}) {
  const env = {
    ORCA_CLI_COMMAND: './replay-fixture-only',
    ORCA_ENVIRONMENT: pairedHost,
    ORCA_TERMINAL_HANDLE: 'term_fixture-caller',
    ORCA_DISPATCH_FROM: dispatcher
  }
  const previous = Object.entries(env).map(([key]) => [key, process.env[key]] as const)
  Object.assign(process.env, env)
  const home = t.mock.method(os, 'homedir', () => '/dispatcher-fixture-only')
  t.mock.method(globalThis, 'fetch', async () => assert.fail('Unexpected provider request'))
  const actions: Invocation[] = []
  const catalog: Record<string, unknown> = {
    'project list': { projects: [project] },
    'agent installed': { agents: [{ id: 'codex', default: true }] },
    'agent models': { models: [model] },
    'worktree list': { worktrees: [{ id: worktreeId, projectId: project.id }] },
    'terminal list': { terminals: [] },
    'agent show': { places: [{ workspace: bot.name }] },
    'bot list': { bots: [bot] }
  }
  const originalExec = childProcess.execFile
  const exec = t.mock.method(childProcess, 'execFile', (
    file: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv },
    callback: (err: Error | null, stdout: string, stderr: string) => void
  ) => {
    const command = args.slice(0, 2).join(' ')
    let reply: Reply
    if (command === 'environment show') reply = ok({ environment: { id: args[2].slice('--environment='.length) } })
    else if (Object.hasOwn(catalog, command)) reply = ok(catalog[command])
    else {
      const call = { file, args, cwd: opts.cwd, host: opts.env?.ORCA_ENVIRONMENT, caller: opts.env?.ORCA_TERMINAL_HANDLE }
      actions.push(call)
      reply = respond(call)
    }
    if ('timeout' in reply) {
      // Only a synthetic child. Node's execFile kills it with SIGTERM and no numeric exit code.
      return originalExec(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { timeout: 30 }, callback)
    }
    callback(reply.code ? Object.assign(new Error('Fixture CLI failed'), { code: reply.code }) : null, reply.stdout, '')
    return new childProcess.ChildProcess()
  })
  syncBuiltinESMExports()
  t.after(() => {
    home.mock.restore()
    exec.mock.restore()
    syncBuiltinESMExports()
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })

  let onJobs: (jobs: DispatchJob[]) => void = () => {}
  const worker = await mountWorker({
    default(orca: OrcaWorkerApi) {
      main.default({
        ...orca,
        storage: {
          ...orca.storage,
          async set(key, value) {
            await orca.storage.set(key, value)
            if (key === 'jobs' && Array.isArray(value)) onJobs(value as DispatchJob[])
          }
        }
      })
    }
  }, { host: mockHost({ storage }) })
  t.after(() => worker.deactivate())
  let n = 0
  return {
    actions, worker,
    async dispatch(input: DispatchInput) {
      const submissionId = `fixture-submission-${++n}`
      const finished = new Promise<DispatchJob>((resolve) => {
        onJobs = (jobs) => {
          const job = jobs.find((row) => row.submissionId === submissionId)
          if (job && job.status !== 'dispatching') resolve(job)
        }
      })
      await worker.request('dispatch.send', { ...input, submissionId })
      return finished
    }
  }
}

function assertReplay(first: Invocation, replay: Invocation, flag: string, id: string) {
  assert.deepEqual(replay, { ...first, args: [...first.args, flag, id] })
}

function assertHandoffLookup(sent: Invocation, lookup: Invocation) {
  assert.deepEqual(lookup, {
    ...sent, args: ['orchestration', 'request-show', '--request', handoffId, '--json']
  })
}

test('combined worktree creation and launch recover with the original operation ID and payload', async (t) => {
  const { actions, dispatch } = await fixture(t, ({ args }) =>
    args.includes('--retry-launch') ? ok({ worktree: { id: worktreeId }, launch: launchResult }) : lostLaunch)

  const job = await dispatch({ mode: 'worktree', projectId: project.id, prompt })
  assert.equal(job.status, 'dispatched')
  assert.equal(job.handle, address)
  assert.equal(job.worktreeId, worktreeId)
  assert.equal(actions.length, 2)
  const [create, replay] = actions
  assert.deepEqual(create.args, [
    'worktree', 'create', '--project', project.id, '--name', job.name, '--no-parent',
    '--agent', 'codex', '--prompt=' + prompt, '--json'
  ])
  assert.equal(create.host, 'fixture-paired-host')
  assertReplay(create, replay, '--retry-launch', operationId)
})

test('two-step dispatch recovers the create receipt before launching and preserves model and effort on replay', async (t) => {
  const { actions, dispatch } = await fixture(t, ({ args }) => {
    if (args[0] === 'worktree') {
      return args.includes('--retry-request')
        ? ok({ worktree: { id: worktreeId } })
        : error('runtime_timeout', 'The checkout may already exist', { requestId: createId, worktreeCreateOutcome: 'unknown' })
    }
    return args.includes('--retry-launch') ? ok(launchResult) : lostLaunch
  })

  const job = await dispatch({ mode: 'worktree', projectId: project.id, prompt, ...prefs })
  assert.equal(job.status, 'dispatched')
  assert.match(job.note || '', /effort high applied/)
  assert.equal(actions.length, 4)
  const [create, retriedCreate, launch, retriedLaunch] = actions
  assert.deepEqual(create.args, ['worktree', 'create', '--project', project.id, '--name', job.name, '--no-parent', '--json'])
  assertReplay(create, retriedCreate, '--retry-request', createId)
  assert.deepEqual(launch.args, [
    'agent', 'launch', '--agent', 'codex', '--worktree', 'id:' + worktreeId,
    '--model', model.id, '--effort', 'high', '--prompt=' + prompt, '--json'
  ])
  assertReplay(launch, retriedLaunch, '--retry-launch', operationId)
})

for (const mode of ['worktree', 'floating']) {
  test(`replay in a ${mode === 'worktree' ? 'selected worktree' : 'floating workspace'} pins CLI and host selection`, async (t) => {
    const { actions, dispatch } = await fixture(t, ({ args }) => {
      if (args.includes('--retry-launch')) return ok(launchResult)
      process.env.ORCA_CLI_COMMAND = './changed-fixture-only'
      process.env.ORCA_ENVIRONMENT = 'other-fixture-host'
      process.env.ORCA_TERMINAL_HANDLE = 'term_other-fixture-caller'
      return lostLaunch
    })
    const target = mode === 'worktree' ? { projectId: project.id, worktreeId } : {}

    assert.equal((await dispatch({ mode, ...target, prompt, ...prefs })).status, 'dispatched')
    assert.equal(actions.length, 2)
    const [launch, replay] = actions
    assert.equal(launch.args[launch.args.indexOf('--worktree') + 1],
      'id:' + (mode === 'worktree' ? worktreeId : 'global-floating-terminal'))
    assert.equal(launch.host, pairedHost)
    assert.equal(launch.caller, undefined)
    assertReplay(launch, replay, '--retry-launch', operationId)
  })
}

test('without a usable receipt, a timeout or malformed launch never downgrades the requested model', async (t) => {
  const replies: Reply[] = [
    { timeout: true },
    { stdout: '{"ok":true,"result":' },
    { stdout: '{"ok":true,"id":"rpc-not-a-replay-id"}' },
    ok({ worktreeId }),
    error('agent_session_operation_unknown', 'The launch may already have happened'),
    error('agent_session_operation_unknown', 'The launch may already have happened', { operationId: '--malformed-id' })
  ]
  const count = replies.length
  const { actions, dispatch } = await fixture(t, () => replies.shift() ?? assert.fail('Unexpected fresh launch'))
  for (let i = 0; i < count; i++) {
    const job = await dispatch({ mode: 'floating', prompt, ...prefs })
    assert.equal(job.status, 'unknown')
    assert.match(job.error || '', i === 0 ? /Delivery unknown: .*SIGTERM/ : /Delivery unknown/)
    assert.equal(actions.length, i + 1)
    assert.ok(actions[i].args.includes('--effort'))
  }
})

test('an expired launch replay cannot authorize a fresh launch, even when it reports no effects', async (t) => {
  const { actions, dispatch } = await fixture(t, ({ args }) => args.includes('--retry-launch')
    ? error('agent_session_operation_expired', 'The launch receipt expired', { effectsApplied: false })
    : lostLaunch)
  const job = await dispatch({ mode: 'worktree', projectId: project.id, worktreeId, prompt, ...prefs })
  assert.equal(job.status, 'unknown')
  assert.equal(job.worktreeId, worktreeId)
  assert.match(job.error || '', /Delivery unknown: The launch receipt expired/)
  assert.equal(actions.length, 2)
  assertReplay(actions[0], actions[1], '--retry-launch', operationId)
})

test('a replay receipt for another operation does not settle the original launch', async (t) => {
  const { actions, dispatch } = await fixture(t, ({ args }) => args.includes('--retry-launch')
    ? ok({ ...launchResult, operationId: '1787600000000-fedcba9876543210fedcba9876543210' })
    : lostLaunch)
  const job = await dispatch({ mode: 'floating', prompt, ...prefs })
  assert.equal(job.status, 'unknown')
  assert.equal(job.handle, null)
  assert.match(job.error || '', /different replay ID/)
  assert.equal(actions.length, 2)
  assertReplay(actions[0], actions[1], '--retry-launch', operationId)
})

test('an absent bare create replay never creates a fresh worktree or launches there', async (t) => {
  const { actions, dispatch } = await fixture(t, ({ args }) => args.includes('--retry-request')
    ? error('retry_not_replayable', 'The create receipt is unavailable', { requestSent: false })
    : error('runtime_timeout', 'The checkout may already exist', { requestId: createId }))
  const job = await dispatch({ mode: 'worktree', projectId: project.id, prompt, ...prefs })
  assert.equal(job.status, 'unknown')
  assert.match(job.error || '', /Delivery unknown: The create receipt is unavailable/)
  assert.equal(actions.length, 2)
  assertReplay(actions[0], actions[1], '--retry-request', createId)
})

test('a definite effort or model refusal can still advance to the next launch option', async (t) => {
  const { actions, dispatch } = await fixture(t, ({ args }) => {
    if (args.includes('--effort')) {
      return error('invalid_argument', `Agent codex model ${model.id} does not support effort high.`)
    }
    if (args.includes('--model')) return error('capability_unsupported', 'This host does not support the selected model')
    return ok(launchResult)
  })
  assert.equal((await dispatch({ mode: 'floating', prompt, ...prefs })).status, 'dispatched')
  assert.deepEqual(actions.map(({ args }) => [args.includes('--model'), args.includes('--effort')]),
    [[true, true], [true, false], [false, false]])
  assert.ok(actions.every(({ args }) => args.includes('--prompt=' + prompt) && !args.includes('--retry-launch')))
})

test('a lost bot Home reply replays the original chat send rather than handing off', async (t) => {
  const { actions, dispatch } = await fixture(t, ({ args }) =>
    args.includes('--retry-request') ? ok(chatResult) : lostChat, botStorage)

  const job = await dispatch({ mode: 'bot', botId: bot.id, projectId: project.id, prompt })
  assert.equal(job.status, 'dispatched')
  assert.equal(job.surface, 'home-chat')
  assert.equal(job.botChatId, address)
  assert.equal(actions.length, 2)
  assert.deepEqual(actions[0].args, [
    'agent', 'send', address, `--text=Project context: ${project.displayName} (${project.id})\n\n${prompt}`, '--json'
  ])
  assertReplay(actions[0], actions[1], '--retry-request', chatId)
})

test('a Home send stays unknown after replay refusal or termination and never hands off', async (t) => {
  let attempted = false
  const { actions, dispatch } = await fixture(t, ({ args }) => {
    if (args.includes('--retry-request')) return error('retry_not_replayable', 'The send receipt expired', { effectsApplied: false })
    if (attempted) return { timeout: true }
    attempted = true
    return lostChat
  }, botStorage)
  for (const explanation of [/The send receipt expired/, /SIGTERM/]) {
    const job = await dispatch({ mode: 'bot', botId: bot.id, prompt })
    assert.equal(job.status, 'unknown')
    assert.match(job.error || '', /Delivery unknown/)
    assert.match(job.error || '', explanation)
  }
  assert.deepEqual(actions.map(({ args }) => args.slice(0, 2)), [['agent', 'send'], ['agent', 'send'], ['agent', 'send']])
  assertReplay(actions[0], actions[1], '--retry-request', chatId)
})

test('explicit Home and sender refusals allow the next bot delivery path', async (t) => {
  const { actions, dispatch } = await fixture(t, ({ args }) => {
    if (args[0] === 'agent') return missingHome
    if (args.includes('--from')) return error('no_active_sender_terminal', 'The declared sender terminal is unavailable')
    return ok(handoffResult)
  }, botStorage)

  const job = await dispatch({ mode: 'bot', botId: bot.id, prompt })
  assert.equal(job.status, 'dispatched')
  const base = ['orchestration', 'send', '--to', 'bot:' + bot.id, '--type', 'handoff', '--subject', job.name, '--body=' + prompt]
  assert.deepEqual(actions.map(({ args }) => args), [
    ['agent', 'send', address, '--text=' + prompt, '--json'],
    [...base, '--from', dispatcher, '--full', '--json'],
    [...base, '--full', '--json']
  ])
})

test('a lost bot handoff only reads the same request receipt; an absent or pending receipt never resends', async (t) => {
  const states = ['completed', 'absent', 'pending']
  const { actions, dispatch } = await fixture(t, ({ args }) => {
    if (args[0] === 'agent') return missingHome
    if (args[1] === 'send') return lostHandoff
    assert.equal(args[1], 'request-show')
    const state = states.shift()
    return ok({ requestId: handoffId, method: 'orchestration.send', state, receipt: state === 'completed' ? handoffResult : undefined })
  }, botStorage)

  for (const status of ['dispatched', 'unknown', 'unknown']) {
    const job = await dispatch({ mode: 'bot', botId: bot.id, prompt })
    assert.equal(job.status, status)
    if (status === 'dispatched') assert.equal(job.handle, address)
    else assert.match(job.error || '', /Delivery unknown/)
  }
  assert.equal(actions.length, 9)
  for (let i = 0; i < actions.length; i += 3) {
    assert.equal(actions[i + 1].args[actions[i + 1].args.indexOf('--from') + 1], dispatcher)
    assertHandoffLookup(actions[i + 1], actions[i + 2])
  }
})

test('follow-up receipt recovery preserves chat and terminal recipients and reports unconfirmed delivery', async (t) => {
  const common = {
    name: 'fixture-job', status: 'dispatched', prompt: 'Initial task', createdAt: '2026-01-01T00:00:00.000Z',
    cliServer: fixtureServer(pairedHost)
  }
  const jobs = [
    { ...common, id: 'chat-job', mode: 'floating', surface: 'structured', handle: address },
    { ...common, id: 'terminal-job', mode: 'worktree', surface: 'terminal', handle: 'term_fixture-target' }
  ]
  const { actions, worker } = await fixture(t, ({ args }) => {
    if (args[0] === 'agent') return args.includes('--retry-request') ? ok(chatResult) : lostChat
    if (args[1] === 'send') return lostHandoff
    // The lookup was incomplete; even though it says completed we have no delivery receipt.
    return ok({ requestId: handoffId, method: 'orchestration.send', state: 'completed', receipt: {} })
  }, { jobs })
  assert.deepEqual(await worker.request('job.followup', { id: 'chat-job', text: prompt }), { ok: true, via: 'chat session' })
  await assert.rejects(() => worker.request('job.followup', { id: 'terminal-job', text: prompt }), /Delivery unknown/)
  assert.equal(actions.length, 4)
  assert.deepEqual(actions[0].args, ['agent', 'send', address, '--text=' + prompt, '--json'])
  assertReplay(actions[0], actions[1], '--retry-request', chatId)
  assert.deepEqual(actions[2].args, [
    'orchestration', 'send', '--to', 'term_fixture-target', '--type', 'handoff', '--subject=fixture-job', '--body=' + prompt,
    '--from', dispatcher, '--full', '--json'
  ])
  assertHandoffLookup(actions[2], actions[3])
})
