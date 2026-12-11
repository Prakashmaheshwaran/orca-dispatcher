import childProcess from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { test, type TestContext } from 'node:test'
import { assert, mockHost, mountWorker, type MockHostOptions } from 'orca/testing'
import type { DispatchJob } from './protocol'
import { serverKey, type OrcaServer } from './orca-cli'
import { fixtureServer, scopedBotHomes } from './test/cli-fixture'
import * as main from './worker'

const sessionA = '11111111-1111-4111-8111-111111111111'
const sessionB = '22222222-2222-4222-8222-222222222222'
const addressA = 'orca_session_id:' + sessionA
const addressB = 'orca_session_id:' + sessionB
const terminal = 'term_33333333-3333-4333-8333-333333333333'
const text = 'Please continue'

function storedJob(fields: Partial<DispatchJob> = {}): DispatchJob & { cliServer: OrcaServer } {
  return {
    id: 'job-1',
    name: 'test-job',
    mode: 'worktree',
    status: 'dispatched',
    projectName: 'Fixture project',
    botName: null,
    agent: 'opencode',
    modelLabel: null,
    effort: null,
    note: null,
    error: null,
    prompt: 'Initial task',
    createdAt: '2026-01-01T00:00:00.000Z',
    worktreeId: 'repo-fixture::/shared',
    existingWorktree: true,
    handle: null,
    surface: 'structured',
    cliServer: fixtureServer(),
    ...fields
  }
}

type Reply = { ok: true; result: unknown } | { ok: false; error: { code: string; message: string } }

function ok(result: unknown = {}): Reply {
  return { ok: true, result }
}

function refused(message: string): Reply {
  return { ok: false, error: { code: 'agent_unknown', message } }
}

function chatCli(sessions: string[]) {
  return (args: string[]): Reply => {
    if (args[0] === 'agent' && args[1] === 'list') {
      return ok({ agents: sessions.map((orcaSessionId) => ({ kind: 'chat', orcaSessionId })) })
    }
    if (args[0] === 'agent' && (args[1] === 'show' || args[1] === 'send')) {
      const orcaSessionId = args[2]?.replace(/^orca_session_id:/, '')
      if (!sessions.includes(orcaSessionId)) return refused('The original chat is unavailable')
      return args[1] === 'show'
        ? ok({ kind: 'chat', orcaSessionId, places: [] })
        : ok({ status: 'accepted', receipt: { orcaSessionId, requestId: 'fixture-request' } })
    }
    if (args[0] === 'orchestration' && args[1] === 'send') return ok({ messageId: 'msg_fixture' })
    return refused('Unexpected fixture command')
  }
}

async function cliFixture(t: TestContext, storage: MockHostOptions['storage'], reply: (args: string[]) => Reply) {
  // Even if the execFile mock is bypassed, the worker cannot invoke a real Orca CLI.
  const previousCli = process.env.ORCA_CLI_COMMAND
  process.env.ORCA_CLI_COMMAND = './dispatcher-fixture-only'
  const calls: string[][] = []
  const exec = t.mock.method(childProcess, 'execFile', (
    _file: string,
    args: string[],
    _options: object,
    callback: (error: Error | null, stdout: string, stderr: string) => void
  ) => {
    calls.push(args)
    const result = reply(args)
    const error = result.ok ? null : Object.assign(new Error(result.error.message), { code: 1 })
    callback(error, JSON.stringify(result), '')
    return new childProcess.ChildProcess()
  })
  syncBuiltinESMExports()
  t.after(() => {
    exec.mock.restore()
    syncBuiltinESMExports()
    if (previousCli === undefined) delete process.env.ORCA_CLI_COMMAND
    else process.env.ORCA_CLI_COMMAND = previousCli
  })

  const worker = await mountWorker(main, { host: mockHost({ storage }) })
  t.after(() => worker.deactivate())
  return { worker, calls }
}

test('a missing project chat never sends to another chat in the same worktree', async (t) => {
  const jobs = [storedJob({ handle: addressA })]
  const { worker, calls } = await cliFixture(t, { jobs }, chatCli([sessionB]))

  await assert.rejects(() => worker.request('job.followup', { id: 'job-1', text }), /original chat is unavailable/)
  assert.deepEqual(calls, [
    ['agent', 'show', addressA, '--json'],
    ['agent', 'send', addressA, '--text=' + text, '--json']
  ])
})

test('a shared workspace cannot supply a missing or unproven recipient', async (t) => {
  const jobs = [
    storedJob(),
    storedJob({ id: 'untyped', surface: null, handle: addressA }),
    storedJob({ id: 'wrong-kind', surface: 'terminal', handle: addressA }),
    storedJob({ id: 'legacy', handle: 'dispatch:legacy' })
  ]
  const { worker, calls } = await cliFixture(t, { jobs }, chatCli([sessionB, sessionA]))

  for (const job of jobs) {
    await assert.rejects(() => worker.request('job.followup', { id: job.id, text }), /no verified original/)
  }
  assert.deepEqual(calls, [])
})

test('a saved launch tab ID still sends to the exact project chat', async (t) => {
  const jobs = [storedJob({ handle: 'structured-agent-session-' + sessionA })]
  const { worker, calls } = await cliFixture(t, { jobs }, chatCli([sessionB, sessionA]))

  assert.deepEqual(await worker.request('job.followup', { id: 'job-1', text }), { ok: true, via: 'chat session' })
  assert.deepEqual(calls, [
    ['agent', 'show', addressA, '--json'],
    ['agent', 'send', addressA, '--text=' + text, '--json']
  ])
})

test('a recorded terminal gets the handoff even when the message starts with a flag', async (t) => {
  const jobs = [storedJob({ surface: 'terminal', handle: terminal })]
  const { worker, calls } = await cliFixture(t, { jobs }, (args) =>
    args[0] === 'orchestration' ? ok({ message: { id: 'msg_fixture', to_handle: terminal } }) : chatCli([sessionB])(args))
  const flagText = '--to=' + addressB

  assert.deepEqual(await worker.request('job.followup', { id: 'job-1', text: flagText }), { ok: true, via: 'terminal handoff' })
  assert.deepEqual(calls, [
    ['orchestration', 'send', '--to', terminal, '--type', 'handoff', '--subject=test-job', '--body=' + flagText, '--full', '--json']
  ])
})

test('a missing bot chat never falls back to the bot’s current Home', async (t) => {
  const jobs = [storedJob({
    mode: 'bot', surface: 'home-chat', botId: 'fixture-bot', botName: 'Fixture bot', botChatId: addressA
  })]
  const { worker, calls } = await cliFixture(t, { jobs, ...scopedBotHomes({ 'fixture-bot': sessionB }) }, (args) => {
    if (args[0] === 'agent' && args[1] === 'show') return ok({ places: [{ workspace: 'Fixture bot' }] })
    return chatCli([sessionB])(args)
  })

  await assert.rejects(() => worker.request('job.followup', { id: 'job-1', text }), /original chat is unavailable/)
  assert.deepEqual(calls, [['agent', 'send', addressA, '--text=' + text, '--json']])
})

test('opening an unbound legacy handoff does not record a follow-up recipient', async (t) => {
  const jobs = [
    storedJob({ mode: 'bot', surface: 'bot-chat', botName: 'Fixture bot', handle: 'msg_legacy' }),
    storedJob({ id: 'old-hint', mode: 'bot', surface: 'bot-chat', botChatId: addressB, handle: 'msg_other' })
  ]
  const { worker, calls } = await cliFixture(t, { jobs }, (args) => {
    if (args[0] === 'bot' && args[1] === 'chats') return ok({ chats: [{ id: sessionB, home: true }] })
    return chatCli([sessionB])(args)
  })

  assert.deepEqual(await worker.request('job.open', { id: 'job-1' }), { ok: true })
  assert.equal((worker.host.data().storage.jobs as DispatchJob[])[0].botChatId, undefined)
  for (const job of jobs) {
    await assert.rejects(() => worker.request('job.followup', { id: job.id, text }), /no verified original bot chat/)
  }
  assert.deepEqual(calls.map((args) => args.slice(0, 2)), [['bot', 'chats'], ['bot', 'chats']])
})

test('a new bot handoff records the receipt’s exact chat for follow-ups', async (t) => {
  const botId = 'fixture-bot'
  const botName = 'Fixture bot'
  const { worker, calls } = await cliFixture(t, {
    ...scopedBotHomes({ [botId]: sessionB }), dispatcherHandlesByServer: { [serverKey(fixtureServer())]: terminal }
  }, (args) => {
    if (args[0] === 'bot' && args[1] === 'list') return ok({ bots: [{ id: botId, name: botName, agent: 'opencode' }] })
    if (args[0] === 'agent' && args[1] === 'show') return ok({ places: [{ workspace: botName }] })
    if (args[0] === 'terminal' && args[1] === 'show') return ok({ terminal: { handle: terminal } })
    if (args[0] === 'orchestration' && args[1] === 'send' && args.includes('--full')) {
      return ok({ message: { id: 'msg_fixture', to_handle: addressA } })
    }
    return chatCli([sessionA])(args)
  })

  const { job } = await worker.request('dispatch.send', { mode: 'bot', botId, prompt: 'Initial task' })
  // The launch is asynchronous; fixture IPC replies settle by the next event-loop turn.
  await new Promise<void>((resolve) => setImmediate(resolve))
  const [saved] = worker.host.data().storage.jobs as DispatchJob[]
  assert.equal(saved.surface, 'bot-chat')
  assert.equal(saved.handle, addressA)
  assert.deepEqual(await worker.request('job.followup', { id: job.id, text }), { ok: true, via: 'bot chat' })
  assert.deepEqual(calls.at(-1), ['agent', 'send', addressA, '--text=' + text, '--json'])
})

test('a floating launch records its session ID and does not reuse unrelated handles', async (t) => {
  const { worker, calls } = await cliFixture(t, {}, (args) => {
    if (args[0] === 'agent' && args[1] === 'installed') return ok({ agents: [{ id: 'opencode', default: true }] })
    if (args[0] === 'agent' && args[1] === 'launch') {
      if (args.includes('Incomplete receipt')) return ok({ outcome: { kind: 'terminal' }, other: { handle: terminal } })
      return ok({ outcome: { kind: 'structured', sessionId: sessionA, handle: 'structured-agent-session-' + sessionA } })
    }
    return chatCli([sessionB, sessionA])(args)
  })

  const known = await worker.request('dispatch.send', { mode: 'floating', prompt: 'Initial task' })
  const unknown = await worker.request('dispatch.send', { mode: 'floating', prompt: 'Incomplete receipt' })
  await new Promise<void>((resolve) => setImmediate(resolve))
  const saved = worker.host.data().storage.jobs as DispatchJob[]
  assert.equal(saved[0].handle, addressA)
  assert.equal(saved[1].handle, null)
  assert.deepEqual(await worker.request('job.followup', { id: known.job.id, text }), { ok: true, via: 'chat session' })
  await assert.rejects(() => worker.request('job.followup', { id: unknown.job.id, text }), /no verified original/)
  assert.deepEqual(calls.filter((args) => args[1] === 'send'), [['agent', 'send', addressA, '--text=' + text, '--json']])
})
