import childProcess from 'node:child_process'
import { webcrypto } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import { test, type TestContext } from 'node:test'
import { createContext, runInContext } from 'node:vm'
import { assert, mockHost, mountWorker } from 'orca/testing'
import type { DispatchInput } from './protocol'
import * as main from './worker'
import { scopedBotHomes } from './test/cli-fixture'

// The real HTML panel handlers run against these elements and the real worker requests.
class Element extends EventTarget {
  value = ''
  hidden = false
  disabled = false
  selectionStart = 0
  children: Element[] = []
  style = {}
  className = ''
  classList = { toggle() {}, remove() {} }
  private text = ''

  set textContent(value: string) {
    this.text = value
    this.children = []
  }
  get textContent(): string {
    return this.text + this.children.map((child) => child.textContent).join('')
  }
  replaceChildren() { this.textContent = '' }
  append(...children: Element[]) { this.children.push(...children) }
  appendChild(child: Element) { this.append(child) }
  focus() {}
  setSelectionRange(start: number) { this.selectionStart = start }
}

const pocketLog = { id: 'fixture-pocket-log', displayName: 'Pocket Log' }
const pocket = { id: 'fixture-pocket', displayName: 'Pocket' }
const manual = { id: 'fixture-manual', displayName: 'Manual target' }
const quickNote = { id: 'fixture-quick-note', displayName: 'Quick Note' }
const bot = { id: 'fixture-bot', name: 'Quick-Note', agent: 'fixture-agent' }
const current = {
  id: 'fixture-worktree', name: 'Focused', kind: 'worktree', projectId: pocket.id,
  path: '/dispatcher-fixture-only', branch: 'main', hostId: 'local'
}
const agent = { id: 'fixture-agent', default: true }
const botSession = 'fixture-bot-home'
const panelPage = readFile(new URL('../panel/index.html', import.meta.url), 'utf-8')

async function mountPanel(t: TestContext, currentWorkspaceId: string | null = current.id) {
  const cli: string[][] = []
  const sends: DispatchInput[] = []
  const routing: string[] = []
  const providerCalls: string[] = []
  const bots = [{ id: 'fixture-other-bot', name: bot.id }, bot]
  // If a mock ever misses a call, the configured executable cannot start real Orca.
  const previousCli = process.env.ORCA_CLI_COMMAND
  process.env.ORCA_CLI_COMMAND = './dispatcher-fixture-only'
  const home = t.mock.method(os, 'homedir', () => '/dispatcher-fixture-only')
  const fetch = t.mock.method(globalThis, 'fetch', async (url: string) => {
    providerCalls.push(String(url))
    throw new Error('Explicit routing must stay offline')
  })
  const exec = t.mock.method(childProcess, 'execFile', (
    file: string, args: string[], _options: unknown, callback: (error: null, stdout: string, stderr: string) => void
  ) => {
    assert.equal(file, './dispatcher-fixture-only')
    cli.push(args)
    const replies: Record<string, unknown> = {
      'project list': { projects: [manual, pocket, pocketLog, quickNote] },
      'bot list': { bots },
      'repo list': { repos: [] },
      'agent installed': { agents: [agent] },
      'agent models': { models: [] },
      'agent show': { places: [{ workspace: bot.name }] },
      'agent send': { requestId: 'fixture-message' },
      'agent launch': { outcome: { kind: 'terminal', handle: 'term_fixture' } },
      'worktree create': { worktreeId: 'fixture-new-worktree', agentTerminalHandle: 'term_fixture' },
      'terminal list': { terminals: [] }
    }
    const command = args.slice(0, 2).join(' ')
    assert.ok(Object.hasOwn(replies, command), 'Unexpected fixture CLI command: ' + args.join(' '))
    callback(null, JSON.stringify({ result: replies[command] }), '')
    return new childProcess.ChildProcess()
  })
  syncBuiltinESMExports()

  const selection = new Map<string, unknown>([['od.selection', { projectId: manual.id }]])
  const host = mockHost({
    storage: scopedBotHomes({ [bot.id]: botSession }),
    results: {
      'workspace.list': () => ({ workspaces: [current], truncated: false }),
      'workspace.readContext': () => currentWorkspaceId
        ? { workspaceId: currentWorkspaceId, branch: current.branch, displayName: current.name, terminals: [] }
        : null
    }
  })
  const worker = await mountWorker(main, { host })
  t.after(async () => {
    try {
      await worker.deactivate()
    } finally {
      fetch.mock.restore()
      home.mock.restore()
      exec.mock.restore()
      syncBuiltinESMExports()
      if (previousCli === undefined) delete process.env.ORCA_CLI_COMMAND
      else process.env.ORCA_CLI_COMMAND = previousCli
    }
    assert.deepEqual(routing, [], 'no classifier request')
    assert.deepEqual(providerCalls, [], 'no provider call')
    assert.deepEqual(worker.refusals, [])
  })
  await worker.request('router.config.set', {
    provider: 'openai', baseUrl: 'https://dispatcher-fixture.invalid/v1', apiKey: 'fixture-key', model: 'fixture-model'
  })

  const html = await panelPage
  const elements = new Map(Array.from(html.matchAll(/ id="([^"]+)"/g), ([, id]) => [id, new Element()]))
  const element = (id: string) => {
    const found = elements.get(id)
    assert.ok(found, 'Missing panel element: ' + id)
    return found
  }
  const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1]
  assert.ok(script)

  let timer: (() => void) | undefined
  const pending = new Set<Promise<unknown>>()
  const request = (name: Parameters<typeof worker.request>[0], input: DispatchInput) => {
    if (name.startsWith('route.')) routing.push(name)
    if (name === 'dispatch.send') {
      const { submissionId, ...delivery } = structuredClone(input)
      assert.ok(submissionId, 'a resolved mention must have a submission ID')
      sends.push(delivery)
    }
    const result = worker.request(name, input)
    pending.add(result)
    const remove = () => { pending.delete(result) }
    void result.then(remove, remove)
    return result
  }
  const context = createContext({
    crypto: webcrypto,
    document: {
      getElementById: element,
      createElement: () => new Element(),
      createTextNode: (text: string) => Object.assign(new Element(), { textContent: text }),
      addEventListener() {},
      querySelector() { return null },
      querySelectorAll() { return [] }
    },
    setInterval() {},
    setTimeout: (callback: () => void) => { timer = callback },
    clearTimeout: () => { timer = undefined },
    orca: {
      storage: { get: (key: string) => selection.get(key), set: (key: string, value: unknown) => selection.set(key, value) },
      plugin: { request, on() {} },
      settings: { onDidChange() {} }
    }
  })
  async function settle() {
    const scheduled = timer
    timer = undefined
    scheduled?.()
    while (pending.size) await Promise.allSettled(pending)
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
  await runInContext(script, context)
  await settle()

  const prompt = element('prompt')
  const button = element('dispatchBtn')
  const chip = element('mentionChipText')
  const popup = element('mentionPop')
  const choices = () => element('mentionList').children
  return {
    prompt, button, chip, popup, choices, settle, sends, cli, bots,
    fill(value: string) {
      prompt.value = value
      prompt.dispatchEvent(new Event('input'))
    },
    key(key: string, options = {}) {
      const event = Object.assign(new Event('keydown', { cancelable: true }), { key }, options)
      prompt.dispatchEvent(event)
      return event
    },
    click(id: string) { element(id).dispatchEvent(new Event('click')) },
    focusWorkspace(id: string) { currentWorkspaceId = id },
    error: element('errorBox')
  }
}

test('a keyboard-selected Pocket Log keeps its ID when the task is edited', async (t) => {
  const panel = await mountPanel(t)
  panel.fill('@Pock')
  assert.deepEqual(panel.choices().map((row) => row.children[0].textContent), ['@Pocket', '@Pocket Log'])
  panel.key('Enter')
  assert.equal(panel.prompt.value, '@Pock', 'an unhighlighted prefix cannot pick the first target')
  panel.key('ArrowUp')
  panel.key('Enter')
  assert.equal(panel.prompt.value, '@Pocket Log ')
  assert.equal(panel.popup.hidden, true)
  assert.equal(panel.button.disabled, true, 'an address without a task cannot dispatch')
  panel.key('Enter')
  panel.key('Enter', { repeat: true })
  assert.equal(panel.prompt.value, '@Pocket Log ')
  assert.deepEqual(panel.sends, [])

  const body = '    keep ./fixtures/#21\n\nfollow up with @someone.  '
  panel.fill('@Pocket Log\n' + body)
  panel.key('Enter')
  await panel.settle()
  assert.deepEqual(panel.sends, [{ mode: 'worktree', projectId: pocketLog.id, agent: agent.id, prompt: body }])
  const launch = panel.cli.find((args) => args[0] === 'worktree' && args[1] === 'create')!
  assert.equal(launch[launch.indexOf('--project') + 1], pocketLog.id)
  assert.equal(launch[launch.indexOf('--prompt') + 1], body)
})

test('typed prefix collisions require a choice and remove only the chosen name', async (t) => {
  const panel = await mountPanel(t)
  panel.fill('@Pocket Log the migration')
  assert.match(panel.chip.textContent, /Ambiguous/)
  assert.equal(panel.button.disabled, true)
  panel.click('dispatchBtn')
  panel.key('Enter')
  await panel.settle()
  assert.deepEqual(panel.sends, [])

  panel.key('ArrowDown')
  assert.equal(panel.key('Tab').defaultPrevented, true)
  assert.equal(panel.prompt.value, '@Pocket Log the migration')
  panel.click('dispatchBtn')
  await panel.settle()
  assert.deepEqual(panel.sends, [{ mode: 'worktree', projectId: pocket.id, agent: agent.id, prompt: 'Log the migration' }])

  panel.fill('@Pocket Lo\n  summarize. ')
  assert.match(panel.chip.textContent, /Ambiguous/)
  panel.key('ArrowUp')
  panel.key('Enter')
  assert.equal(panel.prompt.value, '@Pocket Log\n  summarize. ')
  assert.equal(panel.prompt.selectionStart, '@Pocket Log\n'.length)
  panel.key('Enter', { repeat: true })
  await panel.settle()
  assert.equal(panel.sends.length, 1, 'holding Enter cannot accept and dispatch the same draft')
  panel.key('Enter')
  await panel.settle()
  assert.deepEqual(panel.sends[1], { mode: 'worktree', projectId: pocketLog.id, agent: agent.id, prompt: '  summarize. ' })
})

test('a normalized collision in Auto stays offline and a clicked bot uses its exact ID', async (t) => {
  const panel = await mountPanel(t)
  panel.click('modeAutoBtn')
  panel.fill('@quick-note say  hello')
  assert.match(panel.chip.textContent, /Ambiguous/)
  panel.key('Enter')
  panel.key('Escape')
  panel.key('Enter')
  await panel.settle()
  assert.deepEqual(panel.sends, [])

  panel.fill('@quick-note say  hello')
  const [projectChoice, botChoice] = panel.choices()
  assert.deepEqual(projectChoice.children.map((child) => child.textContent), ['@Quick Note', 'project'])
  assert.deepEqual(botChoice.children.map((child) => child.textContent), ['@Quick-Note', 'bot'])
  botChoice.dispatchEvent(new Event('mousedown', { cancelable: true }))
  assert.equal(panel.prompt.value, '@Quick-Note say  hello')
  panel.click('dispatchBtn')
  await panel.settle()
  assert.deepEqual(panel.sends, [{ mode: 'bot', botId: bot.id, prompt: 'say  hello' }])
  // Another bot has this ID as its display name; the actual worker must still send to the fixture Home.
  assert.deepEqual(panel.cli.filter((args) => args[0] === 'agent' && args[1] === 'send'), [
    ['agent', 'send', 'orca_session_id:' + botSession, '--text=say  hello', '--json']
  ])
})

test('unknown, bare, and removed mentions cannot use a fallback destination', async (t) => {
  const panel = await mountPanel(t, null)
  for (const mode of ['modeManualBtn', 'modeAutoBtn']) {
    panel.click(mode)
    // Replace a pending natural-language draft before the classifier timer fires.
    panel.fill('plan my day')
    panel.fill(' \n@does-not-exist keep this private')
    assert.match(panel.chip.textContent, /Unknown/)
    assert.equal(panel.button.disabled, true)
    panel.click('dispatchBtn')
    panel.key('Enter')
    await panel.settle()
  }
  panel.fill('@')
  panel.key('Enter')
  assert.equal(panel.prompt.value, '@')
  panel.fill('@current keep this draft')
  panel.key('Enter')
  await panel.settle()
  assert.match(panel.error.textContent, /No focused workspace/)

  panel.fill('@quick-note keep this draft')
  panel.key('ArrowUp')
  panel.key('Enter')
  panel.fill('@Quick-Noted keep this draft')
  assert.match(panel.chip.textContent, /Unknown/, 'editing the address invalidates the previous selection')
  panel.key('Enter')

  panel.fill('@quick-note keep this draft')
  panel.key('ArrowUp')
  panel.key('Enter')
  panel.bots.pop()
  panel.click('refreshBtn')
  await panel.settle()
  assert.match(panel.chip.textContent, /no longer available/)
  assert.equal(panel.button.disabled, true)
  panel.key('Enter')
  await panel.settle()
  assert.deepEqual(panel.sends, [])
  assert.ok(!panel.cli.some((args) => ['create', 'launch', 'send'].includes(args[1])))
})

test('typed single names, @current and @floating route with the same exact remainder', async (t) => {
  const panel = await mountPanel(t, null)
  panel.click('modeAutoBtn')
  panel.focusWorkspace(current.id)
  const body = 'audit issue #72.\n\nkeep spaces.  '
  const cases: [string, DispatchInput][] = [
    ['Pocket', { mode: 'worktree', projectId: pocket.id, agent: agent.id, prompt: body }],
    ['pocketlog', { mode: 'worktree', projectId: pocketLog.id, agent: agent.id, prompt: body }],
    ['Manual target', { mode: 'worktree', projectId: manual.id, agent: agent.id, prompt: body }],
    ['current', { mode: 'worktree', projectId: pocket.id, worktreeId: current.id, agent: agent.id, prompt: body }],
    ['floating', { mode: 'floating', agent: agent.id, prompt: body }]
  ]
  for (const [name] of cases) {
    panel.fill('@' + name + ' ' + body)
    assert.equal(panel.popup.hidden, true)
    assert.equal(panel.button.disabled, false)
    panel.key('Enter')
    await panel.settle()
  }
  assert.deepEqual(panel.sends, cases.map(([, input]) => input))
  assert.deepEqual(panel.cli.filter((args) => args[0] === 'agent' && args[1] === 'launch'), [
    ['agent', 'launch', '--agent', agent.id, '--worktree', 'id:' + current.id, '--prompt', body, '--json'],
    ['agent', 'launch', '--worktree', 'id:global-floating-terminal', '--agent', agent.id, '--prompt', body, '--json']
  ])
})
