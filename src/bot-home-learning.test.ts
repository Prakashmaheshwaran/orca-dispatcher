import childProcess from 'node:child_process'
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { test } from 'node:test'
import { assert, mockHost, mountWorker } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { serverKey } from './orca-cli'
import { fixtureServer, scopedBotHomes } from './test/cli-fixture'
import { mountPanel } from './test/panel-fixture'
import * as main from './worker'

const atlas = { id: 'h13-atlas', name: 'Atlas', session: 'h13-atlas-home', request: 'msg_h13_atlas' }
const beacon = { id: 'h13-beacon', name: 'Beacon', session: 'h13-beacon-home', request: 'msg_h13_beacon' }
const address = (session: string) => 'orca_session_id:' + session
const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve))

function reply(id: string, requestId: string, from: string) {
  return { id, from, payload: { requestId } }
}

test('overlapping bot Home learners leave the inbox unread and preserve both validated mappings', async (t) => {
  const fakeCli = './h13-fixture-only'
  const dispatcher = 'term_h13_dispatcher'
  const env = { ORCA_CLI_COMMAND: fakeCli, ORCA_DISPATCH_FROM: dispatcher }
  const original = Object.entries(env).map(([key]) => [key, process.env[key]] as const)
  Object.assign(process.env, env)
  // Bot catalog reads should not depend on the user's avatar files or the filesystem scheduler.
  const avatars = t.mock.method(fs, 'readdir', async () => [])
  t.mock.method(globalThis, 'fetch', async () => assert.fail('Unexpected provider call'))
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.UTC(2026, 0, 1) })

  const bots = [atlas, beacon]
  const unrelated = reply('msg_h13_unrelated', 'msg_h13_other_request', address('h13-unrelated-home'))
  const wrongBot = reply('msg_h13_wrong_bot', atlas.request, address(beacon.session))
  const wrongAddress = reply('msg_h13_terminal', beacon.request, 'term_h13_other')
  const initialMail = [unrelated, wrongBot, wrongAddress]
  const unread = [...initialMail]
  const actions: string[][] = []
  const catalog: Record<string, unknown> = {
    'bot list': { bots: bots.map(({ id, name }) => ({ id, name, chats: { count: 2 } })) },
    'project list': { projects: [] },
    'worktree list': { worktrees: [] },
    'agent installed': { agents: [{ id: 'fixture-agent', default: true }] },
    'agent models': { models: [] }
  }
  const exec = t.mock.method(childProcess, 'execFile', (
    file: string, args: string[], options: { env: NodeJS.ProcessEnv },
    callback: (error: null, stdout: string, stderr: string) => void
  ) => {
    assert.equal(file, fakeCli)
    actions.push(args)
    const command = args.slice(0, 2).join(' ')
    let result: unknown
    switch (command) {
      case 'orchestration send': {
        const bot = bots.find((bot) => args.includes('bot:' + bot.id))
        assert.ok(bot)
        assert.equal(args[args.indexOf('--from') + 1], dispatcher)
        result = { message: { id: bot.request, from_handle: dispatcher, to_handle: address(bot.session) } }
        break
      }
      case 'orchestration check':
        assert.equal(options.env.ORCA_TERMINAL_HANDLE, undefined)
        assert.equal(args[args.indexOf('--terminal') + 1], dispatcher)
        // Like Orca, an ordinary check takes the entire batch before the caller filters it.
        result = { messages: args.includes('--peek') ? [...unread] : unread.splice(0) }
        break
      case 'agent show': {
        const bot = bots.find((bot) => address(bot.session) === args[2])
        result = { places: [{ workspace: bot?.name || atlas.name }] }
        break
      }
      case 'agent send':
        result = { status: 'accepted', receipt: { requestId: 'h13-chat-receipt' } }
        break
      default:
        assert.ok(Object.hasOwn(catalog, command), 'Unexpected CLI call: ' + args.join(' '))
        result = catalog[command]
    }
    callback(null, JSON.stringify({ ok: true, result }), '')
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

  const saved = { 'h13-existing': 'h13-existing-home' }
  const host = mockHost({ storage: scopedBotHomes(saved) })
  let writes = 0
  let releaseWrite!: () => void
  const firstWrite = new Promise<void>((resolve) => { releaseWrite = resolve })
  const worker = await mountWorker({
    default(orca: OrcaWorkerApi) {
      main.default({
        ...orca,
        storage: {
          ...orca.storage,
          async get(key) { return structuredClone(await orca.storage.get(key)) },
          async set(key, value) {
            // Hold the first commit so concurrent read-modify-write operations would overlap.
            if (key === 'botHomesByServer' && ++writes === 1) await firstWrite
            await orca.storage.set(key, value)
          }
        }
      })
    }
  }, { host })
  t.after(() => worker.deactivate())
  const panel = await mountPanel(worker)
  await panel.settle()

  async function submit(bot: typeof atlas, prompt: string) {
    panel.element('targetBtn').emit('click')
    const target = panel.element('browseList').children.find((row) => row.children[1].textContent === 'Bot · ' + bot.name)
    assert.ok(target)
    target.emit('click')
    panel.type(prompt)
    panel.dispatch.emit('click')
    await panel.settle()
    assert.equal(panel.submissions().at(-1)?.botId, bot.id)
  }
  const calls = (command: string) => actions.filter((args) => args.slice(0, 2).join(' ') === command)
  const checkedSessions = () => calls('agent show').map((args) => args[2]).sort()

  await submit(atlas, 'First Atlas handoff')
  await submit(beacon, 'First Beacon handoff')
  assert.equal(calls('orchestration send').length, 2)
  assert.deepEqual((await worker.request('jobs.get')).jobs.map((job) => job.surface), ['bot-chat', 'bot-chat'])

  t.mock.timers.tick(15000)
  await nextTurn()
  assert.deepEqual(unread, initialMail, 'polling must leave the entire batch unread')
  assert.deepEqual(checkedSessions(), [address(beacon.session)], 'only a matching session sender needs validation')
  assert.equal(writes, 0, 'the matching reply from another bot must not be saved')

  const laterMail = [
    reply('msg_h13_beacon_reply', beacon.request, address(beacon.session)),
    reply('msg_h13_atlas_reply', atlas.request, address(atlas.session))
  ]
  unread.push(...laterMail)
  t.mock.timers.tick(15000)
  try {
    await nextTurn()
    assert.deepEqual(unread, [...initialMail, ...laterMail])
    assert.deepEqual(checkedSessions(), [
      address(atlas.session), address(beacon.session), address(beacon.session), address(beacon.session)
    ])
  } finally {
    releaseWrite()
    await nextTurn()
  }
  assert.deepEqual(host.data().storage.botHomesByServer, {
    [serverKey(fixtureServer())]: { ...saved, [atlas.id]: atlas.session, [beacon.id]: beacon.session }
  })

  await submit(atlas, 'Message to Atlas Home')
  await submit(beacon, 'Message to Beacon Home')
  assert.deepEqual(calls('agent send'), bots.map((bot) =>
    ['agent', 'send', address(bot.session), '--text=Message to ' + bot.name + ' Home', '--json']))
  assert.equal(calls('orchestration send').length, 2)
  assert.deepEqual(calls('orchestration check'), Array.from({ length: 4 },
    () => ['orchestration', 'check', '--terminal', dispatcher, '--peek', '--json']))
  assert.deepEqual((await worker.request('jobs.get')).jobs.slice(2).map((job) => job.surface), ['home-chat', 'home-chat'])
  assert.deepEqual(worker.refusals, [])
})
