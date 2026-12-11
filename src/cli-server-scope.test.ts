import childProcess from 'node:child_process'
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { test, type TestContext } from 'node:test'
import { assert, mockHost, mountWorker, type MockHostOptions } from 'orca/testing'
import type { DispatchJob } from './protocol'
import { serverKey, type OrcaServer } from './orca-cli'
import { fixtureServer } from './test/cli-fixture'
import { mountPanel } from './test/panel-fixture'
import * as main from './worker'

const alpha = { id: 'h17-alpha', name: 'Alpha paired fixture', pairingRevision: 1 }
const beta = { id: 'h17-beta', name: 'Beta paired fixture', pairingRevision: 1 }
const workspace = 'global-floating-terminal'
const agent = { id: 'h17-agent', default: true }
const sessionId = 'h17-session-collision'
const address = 'orca_session_id:' + sessionId
const terminal = 'term_h17_collision'
const installed = 'agent installed'
const operationId = 'h17-launch-attempt'
const requestId = 'h17-chat-attempt'
const pairingCode = 'orca://pair?fixture-only=h17-secret'
const callerToken = 'h17-synthetic-caller-token'
const profilePath = '/h17-fixture-only/orca-profile'
const prompt = 'Dispatch this synthetic task'
const followup = 'Follow up in the exact original conversation'

type SavedJob = DispatchJob & { cliServer?: OrcaServer | null }
type Call = { file: string; args: string[]; host: string; env: NodeJS.ProcessEnv }
type Reply = { ok: true; result: unknown } | { ok: false; error: { code: string; message: string; data?: object } }

const ok = (result: unknown): Reply => ({ ok: true, result })
const fail = (code: string, message: string, data?: object): Reply => ({ ok: false, error: { code, message, data } })
const turn = () => new Promise<void>((resolve) => setImmediate(resolve))
const command = ({ args }: Call) => args.slice(0, 2).join(' ')
const structuredLaunch = {
  operationId, worktreeId: workspace, outcome: { kind: 'structured', sessionId }, prompt: { outcome: 'journaled' }
}

function fakeCli(t: TestContext, respond: (call: Call) => Reply, selector: string | undefined = alpha.name) {
  const vars = {
    ORCA_CLI_COMMAND: './h17-fixture-only', ORCA_ENVIRONMENT: selector, ORCA_USER_DATA_PATH: profilePath,
    ORCA_PAIRING_CODE: undefined, ORCA_REMOTE_PAIRING: undefined, ORCA_DISPATCH_FROM: undefined,
    ORCA_TERMINAL_HANDLE: 'term_h17_ambient', ORCA_PANE_KEY: 'h17-ambient-pane', ORCA_AGENT_SESSION_ID: 'h17-ambient-session',
    ORCA_AGENT_LAUNCH_TOKEN: callerToken, ORCA_ROUTER_API_KEY: 'fixture-provider-key'
  }
  const original = Object.entries(vars).map(([key, value]) => {
    const previous = process.env[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
    return [key, previous] as const
  })
  const avatars = t.mock.method(fs, 'readdir', async () => [])
  t.mock.method(globalThis, 'fetch', async () => assert.fail('Unexpected provider request'))
  const registry = new Map([alpha, beta].flatMap((entry) => [[entry.name, entry], [entry.id, entry]] as const))
  const calls: Call[] = []
  const exec = t.mock.method(childProcess, 'execFile', (
    file: string, args: string[], options: { env: NodeJS.ProcessEnv },
    callback: (error: Error | null, stdout: string, stderr: string) => void
  ) => {
    const env = options.env
    const host = env.ORCA_ENVIRONMENT ?? (env.ORCA_PAIRING_CODE || env.ORCA_REMOTE_PAIRING ? 'direct-pairing' : 'local')
    const call = { file, args, host, env }
    calls.push(call)
    assert.match(file, /^\.\/h17-.*fixture-only$/)
    let reply: Reply
    switch (command(call)) {
      case 'environment show': {
        const entry = registry.get(args[2].slice('--environment='.length))
        assert.equal(host, 'local', 'environment show reads the local pairing registry')
        reply = entry ? ok({ environment: { ...entry, deviceToken: pairingCode } }) : fail('invalid_argument', 'Pairing removed')
        break
      }
      case 'project list': reply = ok({ projects: [] }); break
      case 'agent models': reply = ok({ models: [] }); break
      case 'worktree list': reply = ok({ worktrees: [] }); break
      default: reply = respond(call)
    }
    callback(reply.ok ? null : Object.assign(new Error('Fixture CLI refusal'), { code: 1 }), JSON.stringify(reply), '')
    return new childProcess.ChildProcess()
  })
  syncBuiltinESMExports()
  t.after(() => {
    exec.mock.restore()
    avatars.mock.restore()
    syncBuiltinESMExports()
    for (const [key, value] of original) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  return { calls, registry, actions: (...commands: string[]) => calls.filter((call) => commands.includes(command(call))) }
}

async function mount(t: TestContext, storage?: MockHostOptions['storage']) {
  const host = mockHost({
    storage,
    settings: { routerProvider: 'off', cleanupProvider: 'off' },
    results: { 'commands.run': () => ({ ok: true }) }
  })
  const worker = await mountWorker(main, { host })
  t.after(() => worker.deactivate())
  const snapshot = () => structuredClone(host.data().storage) as NonNullable<MockHostOptions['storage']>
  return { host, worker, snapshot, jobs: () => host.data().storage.jobs as SavedJob[] }
}

function hasNoCaller({ env }: Call) {
  assert.equal(env.ORCA_TERMINAL_HANDLE, undefined)
  assert.equal(env.ORCA_PANE_KEY, undefined)
  assert.equal(env.ORCA_AGENT_SESSION_ID, undefined)
  assert.equal(env.ORCA_AGENT_LAUNCH_TOKEN, undefined)
}

test('paired panel dispatch and replay stay with discovery; reopened history uses the original pairing ID', async (t) => {
  let changeDuringDiscovery = false
  const { actions, registry } = fakeCli(t, ({ args }) => {
    switch (args.slice(0, 2).join(' ')) {
      case installed:
        if (changeDuringDiscovery) {
          changeDuringDiscovery = false
          process.env.ORCA_ENVIRONMENT = beta.name
          process.env.ORCA_CLI_COMMAND = './h17-restarted-fixture-only'
          process.env.ORCA_TERMINAL_HANDLE = 'term_h17_beta_caller'
        }
        return ok({ agents: [agent] })
      case 'bot list': return ok({ bots: [] })
      case 'agent launch':
        return args.includes('--retry-launch') ? ok(structuredLaunch) : fail('agent_session_operation_unknown', 'Lost launch reply', { operationId })
      case 'worktree activate': return ok({ worktreeId: workspace })
      case 'agent send':
        return args.includes('--retry-request')
          ? ok({ status: 'accepted', receipt: { requestId, orcaSessionId: sessionId } })
          : fail('runtime_timeout', 'Lost chat reply', { orchestrationRequestId: requestId })
      default: return assert.fail('Unexpected fixture CLI action: ' + args.join(' '))
    }
  })
  const first = await mount(t)
  const panel = await mountPanel(first.worker)
  await panel.settle()
  const before = actions(installed).length
  changeDuringDiscovery = true
  panel.type(prompt)
  panel.enter()
  await panel.settle()
  const [job] = first.jobs()
  assert.equal(job.status, 'dispatched')
  assert.equal(job.handle, address)
  assert.deepEqual(job.cliServer, fixtureServer(alpha.id, alpha.pairingRevision))
  const [discover] = actions(installed).slice(before)
  const [launch, retry] = actions('agent launch')
  assert.deepEqual(launch.args, ['agent', 'launch', '--worktree', 'id:' + workspace, '--agent', agent.id, '--prompt', prompt, '--json'])
  assert.deepEqual(retry.args, [...launch.args, '--retry-launch', operationId])
  for (const call of [discover, launch, retry]) {
    assert.equal(call.host, alpha.id)
    assert.equal(call.file, './h17-fixture-only')
    assert.equal(call.env.ORCA_USER_DATA_PATH, profilePath)
  }
  hasNoCaller(launch)
  hasNoCaller(retry)
  assert.equal(Object.hasOwn((await first.worker.request('jobs.get')).jobs[0], 'cliServer'), false)
  assert.ok(!JSON.stringify(first.snapshot()).includes(pairingCode))
  assert.ok(!JSON.stringify(first.snapshot()).includes(callerToken))

  await first.worker.deactivate()
  // The original name has been reassigned, but its pairing ID still identifies the original server.
  registry.set(alpha.name, beta)
  const resumed = await mount(t, first.snapshot())
  const history = await mountPanel(resumed.worker)
  await history.settle()
  history.element('jobsList').children[0].children[0].emit('click')
  await history.settle()
  history.rowAction('Follow-up').emit('click')
  const [draft, send] = history.element('jobsList').children[0].children[2].children
  draft.value = followup
  send.emit('click')
  await history.settle()
  const routed = actions('worktree activate', 'agent send')
  assert.deepEqual(routed.map(({ host, args }) => [host, args]), [
    [alpha.id, ['worktree', 'activate', '--worktree', 'id:' + workspace, '--json']],
    [alpha.id, ['agent', 'send', address, '--text=' + followup, '--json']],
    [alpha.id, ['agent', 'send', address, '--text=' + followup, '--json', '--retry-request', requestId]]
  ])
  assert.deepEqual(resumed.host.callsOf('commands.run'), [])
  assert.equal(history.element('errorBox').textContent, '')
  assert.equal(history.element('jobsList').children[0].children.length, 2, 'follow-up was accepted by the original session')
  routed.forEach(hasNoCaller)

  const repeated = await resumed.worker.request('dispatch.send', panel.submissions()[0])
  assert.equal(repeated.job.id, job.id, 'same submission ID reconnects without another launch')
  assert.equal(actions('agent launch').length, 2)
  history.rowAction('Clone').emit('click')
  await history.settle()
  assert.equal(history.submissions()[0].sourceJobId, job.id)
  assert.equal(resumed.jobs()[1].cliServer?.environment, alpha.id)
  assert.deepEqual(actions('agent launch').map((call) => call.host), [alpha.id, alpha.id, alpha.id, alpha.id])
})

test('a local terminal job stays local when its history opens under a paired selector', async (t) => {
  const { actions } = fakeCli(t, ({ args }) => {
    switch (args.slice(0, 2).join(' ')) {
      case installed: return ok({ agents: [agent] })
      case 'agent launch':
        return ok({ worktreeId: workspace, outcome: { kind: 'terminal', handle: terminal }, prompt: { outcome: 'handed-to-terminal' } })
      case 'terminal switch': return ok({ focus: { handle: terminal, navigated: true } })
      case 'orchestration send': return ok({ message: { id: 'msg_h17_local_terminal', to_handle: terminal } })
      default: return assert.fail('Unexpected fixture CLI action: ' + args.join(' '))
    }
  }, 'local')
  process.env.ORCA_PAIRING_CODE = pairingCode // The explicit local choice takes priority.
  const first = await mount(t)
  const { job } = await first.worker.request('dispatch.send', { mode: 'floating', prompt })
  await turn()
  assert.equal(first.jobs()[0].handle, terminal)
  assert.deepEqual(first.jobs()[0].cliServer, fixtureServer())
  const [discover, launch] = actions(installed, 'agent launch')
  assert.equal(discover.env.ORCA_TERMINAL_HANDLE, 'term_h17_ambient')
  hasNoCaller(launch)
  await first.worker.deactivate()

  delete process.env.ORCA_PAIRING_CODE
  process.env.ORCA_ENVIRONMENT = beta.name
  const restored = await mount(t, first.snapshot())
  assert.deepEqual(await restored.worker.request('job.open', { id: job.id }), { ok: true })
  assert.deepEqual(await restored.worker.request('job.followup', { id: job.id, text: followup }), { ok: true, via: 'terminal handoff' })
  assert.deepEqual(actions('terminal switch', 'orchestration send').map(({ host, args }) => [host, args]), [
    ['local', ['terminal', 'switch', '--terminal', terminal, '--json']],
    ['local', ['orchestration', 'send', '--to', terminal, '--type', 'handoff', '--subject=' + job.name, '--body=' + followup, '--full', '--json']]
  ])
  for (const call of actions(installed, 'agent launch', 'terminal switch', 'orchestration send')) {
    assert.equal(call.host, 'local')
    assert.equal(call.env.ORCA_PAIRING_CODE, undefined)
    assert.equal(call.env.ORCA_USER_DATA_PATH, profilePath)
  }
})

test('legacy and removed pairings cannot use a matching chat or worktree on a different server', async (t) => {
  const { calls, registry } = fakeCli(t, ({ args, host }) => {
    assert.deepEqual(args, ['agent', 'show', address, '--json'])
    assert.equal(host, alpha.id)
    return ok({ kind: 'chat', orcaSessionId: sessionId, places: [] })
  }, beta.name)
  const original = {
    id: 'recorded', name: 'Original project job', mode: 'worktree', status: 'dispatched',
    surface: 'structured', handle: address, worktreeId: 'fixture-worktree-collision',
    cliServer: fixtureServer(alpha.id, alpha.pairingRevision)
  }
  const legacy = { ...original, id: 'legacy' }
  delete (legacy as Partial<typeof original>).cliServer
  const { worker } = await mount(t, { jobs: [legacy, original] })
  await turn()
  assert.deepEqual(calls.map(command), ['environment show', 'agent show'])
  const startup = calls.length

  await assert.rejects(() => worker.request('job.open', { id: legacy.id }), /no verified original Orca server/)
  await assert.rejects(() => worker.request('job.followup', { id: legacy.id, text: followup }), /no verified original Orca server/)
  await assert.rejects(() => worker.request('workspace.open', { worktreeId: legacy.worktreeId }), /without one verified Orca server/)
  await assert.rejects(() => worker.request('dispatch.send', { mode: 'worktree', prompt, sourceJobId: legacy.id }), /no verified original Orca server/)
  assert.deepEqual(calls.slice(startup), [])

  registry.set(alpha.id, beta) // Resolving the old ID as a new alias is not an exact identity match.
  await assert.rejects(() => worker.request('job.open', { id: original.id }), /original Orca pairing has changed/)
  await assert.rejects(() => worker.request('job.followup', { id: original.id, text: followup }), /original Orca pairing has changed/)
  assert.deepEqual(calls.slice(startup).map(({ args }) => args), Array.from({ length: 2 }, () =>
    ['environment', 'show', '--environment=' + alpha.id, '--json']))
})

test('identical handles on separate servers report only their own status after restart', async (t) => {
  const { actions } = fakeCli(t, ({ args, host }) => {
    assert.deepEqual(args, ['agent', 'show', address, '--json'])
    const state = host === alpha.id ? 'working' : 'done'
    return ok({ kind: 'chat', orcaSessionId: sessionId, places: [{ kind: 'chat', orcaSessionId: sessionId, state }] })
  })
  const jobs = [alpha, beta].map((server) => ({
    id: server.id, mode: 'floating', status: 'dispatched', surface: 'structured', handle: address,
    cliServer: fixtureServer(server.id, server.pairingRevision)
  }))
  const local = { id: 'here', mode: 'worktree', status: 'dispatched', surface: 'terminal', handle: terminal, cliServer: fixtureServer() }
  const paired = { ...local, id: 'elsewhere', cliServer: jobs[0].cliServer }
  const { worker } = await mount(t, { jobs: [...jobs, local, paired] })
  await turn()
  await worker.emit('agent.status.changed', {
    workspaceId: null, terminalId: terminal, paneKey: 'tab:leaf', state: 'waiting', receivedAt: 1
  })
  const rows = (await worker.request('jobs.get')).jobs
  assert.deepEqual(rows.map((row) => [row.id, row.liveState]), [
    [alpha.id, 'working'], [beta.id, 'done'], ['here', 'waiting'], ['elsewhere', undefined]
  ])
  assert.deepEqual(actions('agent show').map(({ host }) => host).sort(), [alpha.id, beta.id])
})

test('a replaced pairing cannot replay an in-flight launch on its replacement', async (t) => {
  const { actions, registry } = fakeCli(t, ({ args }) => {
    if (args[1] === 'installed') return ok({ agents: [agent] })
    assert.deepEqual(args.slice(0, 2), ['agent', 'launch'])
    assert.ok(!args.includes('--retry-launch'))
    registry.set(alpha.id, { ...alpha, pairingRevision: alpha.pairingRevision + 1 })
    return fail('agent_session_operation_unknown', 'Lost launch reply', { operationId })
  })
  const { worker, jobs } = await mount(t)
  await worker.request('dispatch.send', { mode: 'floating', prompt })
  await turn()
  assert.equal(jobs()[0].status, 'unknown')
  assert.match(jobs()[0].error || '', /original Orca pairing has changed/)
  assert.deepEqual(actions('agent launch').map(({ host }) => host), [alpha.id])
})

test('a successful CLI response naming a different recipient does not confirm a follow-up', async (t) => {
  const { actions } = fakeCli(t, ({ args }) => {
    if (args[0] === 'agent') {
      return ok({ status: 'accepted', receipt: { requestId, orcaSessionId: 'h17-other-session' } })
    }
    return ok({ message: { id: 'msg_h17_wrong_terminal', to_handle: 'term_h17_wrong_terminal' } })
  }, 'local')
  const jobs = [
    { id: 'chat', mode: 'floating', status: 'dispatched', surface: 'structured', handle: address, cliServer: fixtureServer() },
    { id: 'terminal', mode: 'floating', status: 'dispatched', surface: 'terminal', handle: terminal, cliServer: fixtureServer() }
  ]
  const { worker } = await mount(t, { jobs })
  await assert.rejects(() => worker.request('job.followup', { id: 'chat', text: followup }), /Delivery unknown/)
  await assert.rejects(() => worker.request('job.followup', { id: 'terminal', text: followup }), /Delivery unknown/)
  assert.deepEqual(actions('agent send').map(({ host, args }) => [host, args[2]]), [['local', address], ['local', address]])
  assert.deepEqual(actions('orchestration send').map(({ host, args }) => [host, args[3]]), [['local', terminal]])
})

test('terminal follow-ups validate only their own server’s saved dispatcher', async (t) => {
  const senderA = 'term_h17_alpha_dispatcher'
  const senderB = 'term_h17_beta_dispatcher'
  const replacementB = 'term_h17_new_beta_dispatcher'
  const { actions } = fakeCli(t, ({ args }) => {
    switch (args.slice(0, 2).join(' ')) {
      // Beta answers successfully but shows the wrong terminal.
      case 'terminal show': return ok({ terminal: { handle: senderA } })
      case 'terminal create': return ok({ terminal: { handle: replacementB } })
      case 'orchestration send': return ok({ message: { id: 'msg_h17_terminal', to_handle: terminal } })
      default: return assert.fail('Unexpected fixture CLI action: ' + args.join(' '))
    }
  }, beta.name)
  const jobs = [alpha, beta].map((server) => ({
    id: server.id, mode: 'floating', status: 'dispatched', surface: 'terminal', handle: terminal,
    cliServer: fixtureServer(server.id, server.pairingRevision)
  }))
  const { worker } = await mount(t, { jobs, dispatcherHandlesByServer: {
    [serverKey(jobs[0].cliServer)]: senderA, [serverKey(jobs[1].cliServer)]: senderB
  } })
  for (const job of jobs) {
    assert.deepEqual(await worker.request('job.followup', { id: job.id, text: followup }), { ok: true, via: 'terminal handoff' })
  }
  assert.deepEqual(actions('terminal show').map(({ host, args }) => [host, args[3]]), [[alpha.id, senderA], [beta.id, senderB]])
  assert.deepEqual(actions('terminal create').map(({ host }) => host), [beta.id])
  const sends = actions('orchestration send')
  assert.deepEqual(sends.map(({ host, args }) => [host, args[3], args[args.indexOf('--from') + 1]]),
    [[alpha.id, terminal, senderA], [beta.id, terminal, replacementB]])
  sends.forEach(hasNoCaller)
})

test('paired dispatcher terminals and learned Homes remain server-scoped across an ambient switch and restart', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.UTC(2026, 0, 1) })
  const bot = { id: 'h17-bot-collision', name: 'Fixture Home', chats: { count: 2 } }
  const dispatcher = (host: string) => 'term_dispatcher-' + host
  const mailId = (host: string) => 'msg_' + host
  const home = (host: string) => 'home-' + host
  const destination = (host: string) => 'orca_session_id:' + home(host)
  const maybeStale = 'term_legacy_dispatcher_collision'
  const { actions } = fakeCli(t, ({ host, args }) => {
    switch (args.slice(0, 2).join(' ')) {
      case 'bot list': return ok({ bots: [{ ...bot, paused: true, server: { on: 'h17-peer' } }, bot] })
      case 'terminal create': return ok({ terminal: { handle: dispatcher(host) } })
      case 'terminal show': return ok({ terminal: { handle: dispatcher(host) } })
      case 'orchestration send': return ok({ message: { id: mailId(host), from_handle: dispatcher(host), to_handle: destination(host) } })
      case 'orchestration check': return ok({ messages: [{ from: destination(host), payload: { requestId: mailId(host) } }] })
      case 'agent show': return ok({ orcaSessionId: home(host), places: [{ workspace: bot.name }] })
      case 'agent send': return ok({ status: 'accepted', receipt: { requestId, orcaSessionId: home(host) } })
      case 'bot chats': return ok({ chatId: destination(host) })
      default: return assert.fail('Unexpected fixture CLI action: ' + args.join(' '))
    }
  })
  const legacyHome = { [bot.id]: 'h17-legacy-home' }
  const first = await mount(t, { botHomes: legacyHome, dispatcherHandle: maybeStale })
  const input = { mode: 'bot', botId: bot.id, prompt }
  const { job: original } = await first.worker.request('dispatch.send', input)
  await turn()
  process.env.ORCA_ENVIRONMENT = beta.name
  await first.worker.request('dispatch.send', input)
  await turn()
  assert.deepEqual(first.jobs().map((job) => job.handle), [destination(alpha.id), destination(beta.id)])
  assert.deepEqual(actions('terminal show', 'agent show'), [], 'legacy identities must never be probed on a new pairing')
  assert.deepEqual(actions('terminal create').map(({ host, args }) => [host, args]), [alpha, beta].map(({ id }) => [
    id, ['terminal', 'create', '--title', 'Orca Dispatch', '--worktree', 'id:' + workspace, '--json']
  ]))
  assert.deepEqual(actions('orchestration send').map(({ host, args }) => [host, args[3], args[args.indexOf('--from') + 1]]),
    [alpha, beta].map(({ id }) => [id, 'bot:' + bot.id, dispatcher(id)]))

  t.mock.timers.tick(15000)
  await turn()
  assert.deepEqual(actions('orchestration check').map(({ host, args }) => [host, args]), [alpha, beta].map(({ id }) => [
    id, ['orchestration', 'check', '--terminal', dispatcher(id), '--peek', '--json']
  ]))
  assert.deepEqual(actions('agent show').map(({ host, args }) => [host, args[2]]), [alpha, beta].map(({ id }) => [id, destination(id)]))
  const key = (entry: typeof alpha) => serverKey(fixtureServer(entry.id, entry.pairingRevision))
  const storage = first.snapshot()
  assert.deepEqual(storage.botHomes, legacyHome)
  assert.equal(storage.dispatcherHandle, maybeStale)
  assert.deepEqual(storage.botHomesByServer, {
    [key(alpha)]: { [bot.id]: home(alpha.id) }, [key(beta)]: { [bot.id]: home(beta.id) }
  })
  assert.deepEqual(storage.dispatcherHandlesByServer, { [key(alpha)]: dispatcher(alpha.id), [key(beta)]: dispatcher(beta.id) })
  await first.worker.deactivate()

  const resumed = await mount(t, storage)
  await resumed.worker.request('dispatch.send', input)
  await turn()
  assert.equal(resumed.jobs().at(-1)?.botChatId, destination(beta.id))
  await resumed.worker.request('job.open', { id: original.id })
  await resumed.worker.request('job.followup', { id: original.id, text: followup })
  assert.deepEqual(actions('agent send', 'bot chats').map(({ host, args }) => [host, args]), [
    [beta.id, ['agent', 'send', destination(beta.id), '--text=' + prompt, '--json']],
    [alpha.id, ['bot', 'chats', 'open', destination(alpha.id), '--bot', bot.id, '--focus', '--json']],
    [alpha.id, ['agent', 'send', destination(alpha.id), '--text=' + followup, '--json']]
  ])
  actions('orchestration send', 'orchestration check', 'terminal create').forEach(hasNoCaller)
})

test('raw pairing credentials stay in memory and are redacted from persisted CLI errors', async (t) => {
  const { actions } = fakeCli(t, ({ args }) => {
    switch (args.slice(0, 2).join(' ')) {
      case installed: return ok({ agents: [agent] })
      case 'agent launch':
        return args.includes('Fixture fault')
          ? fail('runtime_timeout', `Could not reach ${pairingCode}; token ${callerToken}; fixture-provider-key`)
          : ok(structuredLaunch)
      case 'agent send': return ok({ status: 'accepted', receipt: { requestId, orcaSessionId: sessionId } })
      default: return assert.fail('Unexpected fixture CLI action: ' + args.join(' '))
    }
  })
  delete process.env.ORCA_ENVIRONMENT
  process.env.ORCA_REMOTE_PAIRING = pairingCode
  const first = await mount(t)
  const { job } = await first.worker.request('dispatch.send', { mode: 'floating', prompt })
  await first.worker.request('dispatch.send', { mode: 'floating', prompt: 'Fixture fault' })
  await turn()
  assert.equal(first.jobs()[0].cliServer, null)
  assert.match(first.jobs()[1].error || '', /Could not reach \[redacted\]; token \[redacted\]; \[redacted\]/)
  assert.ok(!JSON.stringify(first.snapshot()).includes(pairingCode))
  assert.ok(!JSON.stringify(first.snapshot()).includes(callerToken))
  assert.ok(!JSON.stringify(first.snapshot()).includes('fixture-provider-key'))
  delete process.env.ORCA_REMOTE_PAIRING
  process.env.ORCA_ENVIRONMENT = beta.name
  assert.deepEqual(await first.worker.request('job.followup', { id: job.id, text: followup }), { ok: true, via: 'chat session' })
  for (const call of actions(installed, 'agent launch', 'agent send')) {
    assert.equal(call.host, 'direct-pairing')
    assert.equal(call.env.ORCA_REMOTE_PAIRING, pairingCode)
    hasNoCaller(call)
  }
  await first.worker.deactivate()
  const resumed = await mount(t, first.snapshot())
  await assert.rejects(() => resumed.worker.request('job.followup', { id: job.id, text: followup }), /no verified original Orca server/)
  assert.equal(actions('agent send').length, 1)
})
