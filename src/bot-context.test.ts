import childProcess from 'node:child_process'
import { webcrypto } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { createContext, runInContext } from 'node:vm'
import { assert, mockHost, mountWorker } from 'orca/testing'
import type { JsonValue } from 'orca/worker'
import type { DispatchInput, DispatchJob } from './protocol'
import * as main from './worker'
import { fixtureServer, scopedBotHomes } from './test/cli-fixture'

const alpha = { id: 'fixture-alpha', name: 'Atlas', session: 'orca_session_id:fixture-atlas-home' }
const beta = { id: 'fixture-beta', name: 'Beacon', session: 'orca_session_id:fixture-beacon-home' }
const pine = { id: 'fixture-pine', displayName: 'Pine' }
const birch = { id: 'fixture-birch', displayName: 'Birch' }
const deleted = { id: 'fixture-deleted', displayName: 'Deleted project' }
const routerUrl = 'https://h07-router.invalid'
const panelPage = readFile(new URL('../panel/index.html', import.meta.url), 'utf-8')
const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve))

// Use the shipped panel script, including the real target picker and history actions.
class Element extends EventTarget {
  value = ''
  textContent = ''
  hidden = false
  disabled = false
  checked = false
  style = {}
  classList = { toggle() {}, remove() {} }
  children: Element[] = []
  replaceChildren() { this.children = []; this.textContent = '' }
  append(...children: Element[]) { this.children.push(...children) }
  appendChild(child: Element) { this.append(child) }
  setAttribute() {}
  focus() {}
  click() { if (!this.disabled) this.dispatchEvent(new Event('click')) }
}

function useEnv(t: TestContext, key: string, value: string) {
  const previous = process.env[key]
  process.env[key] = value
  t.after(() => {
    if (previous === undefined) delete process.env[key]
    else process.env[key] = previous
  })
}

async function mountPanel(t: TestContext, options: {
  jobs?: DispatchJob[]
  beforeRequest?: (name: string) => Promise<void> | undefined
} = {}) {
  const fakeCli = './h07-fixture-only'
  useEnv(t, 'ORCA_CLI_COMMAND', fakeCli)
  const home = t.mock.method(os, 'homedir', () => '/dispatcher-h07-fixture-only')
  const cli: string[][] = []
  const bots = [alpha, beta]
  const replies: Record<string, unknown> = {
    'project list': { projects: [pine, birch] },
    'bot list': { bots },
    'repo list': { repos: [] },
    'agent installed': { agents: [{ id: 'fixture-agent', default: true }] },
    'agent models': { models: [] },
    'agent send': { requestId: 'fixture-message' },
    'worktree list': { worktrees: [] }
  }
  const exec = t.mock.method(childProcess, 'execFile', (
    file: string, args: string[], _options: unknown, callback: (error: null, stdout: string, stderr: string) => void
  ) => {
    assert.equal(file, fakeCli)
    cli.push(args)
    const command = args.slice(0, 2).join(' ')
    if (command === 'agent show') {
      const bot = bots.find((candidate) => candidate.session === args[2])
      assert.ok(bot, 'Unexpected bot session: ' + args[2])
      callback(null, JSON.stringify({ result: { places: [{ workspace: bot.name }] } }), '')
    } else {
      assert.ok(Object.hasOwn(replies, command), 'Unexpected fixture CLI call: ' + args.join(' '))
      callback(null, JSON.stringify({ result: replies[command] }), '')
    }
    return new childProcess.ChildProcess()
  })
  syncBuiltinESMExports()
  t.after(() => {
    exec.mock.restore()
    home.mock.restore()
    syncBuiltinESMExports()
  })

  const classifications: string[] = []
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    assert.equal(url, routerUrl + '/v1/systemone')
    assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer fixture-router-key')
    classifications.push(JSON.parse(String(init?.body)).state.split('\nTask: ').at(-1))
    return Response.json({ answers: { route: { choice: 'bot:' + beta.id, confidence: 0.95 } } })
  })
  const worker = await mountWorker(main, { host: mockHost({
    storage: {
      jobs: (options.jobs || []).map((job) => ({ ...job, cliServer: fixtureServer() })),
      ...scopedBotHomes(Object.fromEntries(bots.map((bot) => [bot.id, bot.session.split(':')[1]])))
    }
  }) })
  t.after(async () => {
    await worker.deactivate()
    assert.deepEqual(worker.refusals, [])
  })
  await worker.request('router.config.set', {
    provider: 'jev', model: 'fixture', baseUrl: routerUrl, apiKey: 'fixture-router-key',
    threshold: 0.6, cleanupProvider: 'off'
  })

  const html = await panelPage
  const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1]
  assert.ok(script)
  const elements = new Map(Array.from(html.matchAll(/\bid="([^"]+)"/g), ([, id]) => [id, new Element()]))
  const element = (id: string) => {
    const node = elements.get(id)
    assert.ok(node, 'Missing panel element: ' + id)
    return node
  }
  const submitted: DispatchInput[] = []
  const pending = new Set<Promise<unknown>>()
  const timers = new Map<number, () => void>()
  const storage = new Map<string, unknown>([['od.selection', { mode: 'worktree', projectId: pine.id }]])
  let timerId = 0
  const context = createContext({
    crypto: webcrypto, btoa,
    URL: { createObjectURL: () => 'blob:fixture', revokeObjectURL() {} },
    document: {
      getElementById: element,
      createElement: () => new Element(),
      createTextNode: (textContent: string) => Object.assign(new Element(), { textContent }),
      addEventListener() {},
      querySelector: () => null,
      querySelectorAll: () => []
    },
    setInterval() {},
    setTimeout(callback: () => void) { timers.set(++timerId, callback); return timerId },
    clearTimeout: (id: number) => timers.delete(id),
    orca: {
      storage: {
        get: (key: string) => structuredClone(storage.get(key)),
        set: (key: string, value: unknown) => storage.set(key, structuredClone(value))
      },
      plugin: {
        on() {},
        request(name: string, input?: JsonValue) {
          const body = structuredClone(input)
          if (name === 'dispatch.send') {
            const { submissionId, ...delivery } = body as DispatchInput
            assert.ok(submissionId)
            submitted.push(delivery)
          }
          const reply = Promise.resolve(options.beforeRequest?.(name)).then(() => worker.request(name, body))
          pending.add(reply)
          const remove = () => { pending.delete(reply) }
          void reply.then(remove, remove)
          return reply
        }
      }
    }
  })
  async function settle() {
    await nextTurn()
    while (pending.size) {
      await Promise.allSettled(pending)
      await nextTurn()
    }
  }
  await runInContext(script, context)
  await settle()

  const prompt = element('prompt')
  const checkbox = element('attachCtxChk')
  const select = element('attachCtxSelect')
  return {
    element, prompt, checkbox, select, submitted, classifications, settle,
    deliveries: () => cli.filter(([noun, verb]) => noun === 'agent' && verb === 'send'),
    chooseTarget(label: string) {
      element('targetBtn').click()
      const row = element('browseList').children.find((item) => item.children[1].textContent === label)
      assert.ok(row, 'Missing target: ' + label)
      row.click()
    },
    fill(text: string) {
      prompt.value = text
      prompt.dispatchEvent(new Event('input'))
    },
    enter() {
      prompt.dispatchEvent(Object.assign(new Event('keydown', { cancelable: true }), { key: 'Enter' }))
    },
    toggleContext(checked: boolean) {
      assert.equal(element('botContextRow').hidden, false)
      assert.equal(checkbox.disabled, false)
      checkbox.checked = checked
      checkbox.dispatchEvent(new Event('change'))
    },
    chooseContext(projectId: string) {
      assert.equal(select.hidden, false)
      assert.ok(select.children.some((option) => option.value === projectId && !option.disabled))
      select.value = projectId
      select.dispatchEvent(new Event('change'))
    },
    async classify() {
      const scheduled = [...timers.values()]
      timers.clear()
      scheduled.forEach((callback) => callback())
      await settle()
    },
    historyAction(job: DispatchJob, label: string) {
      const row = element('jobsList').children.find((item) => item.children[0]?.children[1]?.children[0]?.textContent === job.name)
      assert.ok(row, 'Missing history row: ' + job.name)
      const action = row.children[1].children.find((button) => button.textContent === label)
      assert.ok(action, 'Missing ' + label + ' action for ' + job.name)
      action.click()
      return row.children[0].children[1].children[1].textContent
    }
  }
}

function expectContext(panel: Awaited<ReturnType<typeof mountPanel>>, bot: typeof alpha, project?: typeof pine) {
  assert.equal(panel.element('botContextRow').hidden, false)
  assert.equal(panel.element('attachCtxLabel').textContent, 'Attach project context to ' + bot.name)
  assert.equal(panel.checkbox.checked, !!project)
  assert.equal(panel.select.hidden, !project)
  if (project) {
    assert.equal(panel.select.value, project.id)
    assert.equal(panel.select.children.find((option) => option.value === project.id)?.textContent, project.displayName)
  }
}

function delivery(bot: typeof alpha, prompt: string, project?: typeof pine): DispatchInput {
  return { mode: 'bot', botId: bot.id, prompt, ...(project ? { projectId: project.id } : {}) }
}

function cliSend(bot: typeof alpha, prompt: string, project?: typeof pine) {
  const body = project ? `Project context: ${project.displayName} (${project.id})\n\n${prompt}` : prompt
  return ['agent', 'send', bot.session, '--text=' + body, '--json']
}

test('a visible manual opt-in is used once and clearing or unchecking a draft removes it', async (t) => {
  const panel = await mountPanel(t)
  panel.chooseTarget('Bot · ' + alpha.name)
  panel.fill('Use the project on this draft')
  panel.toggleContext(true)
  panel.chooseContext(birch.id)
  expectContext(panel, alpha, birch)
  panel.element('dispatchBtn').click()
  await panel.settle()

  panel.fill('Send another draft')
  expectContext(panel, alpha)
  panel.enter()
  await panel.settle()

  panel.fill('Clear this draft')
  panel.toggleContext(true)
  panel.fill('')
  expectContext(panel, alpha)
  panel.fill('Send after revoking consent')
  panel.toggleContext(true)
  panel.toggleContext(false)
  expectContext(panel, alpha)
  panel.enter()
  await panel.settle()

  assert.deepEqual(panel.submitted, [
    delivery(alpha, 'Use the project on this draft', birch),
    delivery(alpha, 'Send another draft'),
    delivery(alpha, 'Send after revoking consent')
  ])
  assert.deepEqual(panel.deliveries(), [
    cliSend(alpha, 'Use the project on this draft', birch),
    cliSend(alpha, 'Send another draft'),
    cliSend(alpha, 'Send after revoking consent')
  ])
})

test('switching from a manual bot to a project cannot pass its opt-in to a mentioned bot', async (t) => {
  const panel = await mountPanel(t)
  panel.chooseTarget('Bot · ' + alpha.name)
  panel.fill('Draft for Atlas')
  panel.toggleContext(true)
  panel.chooseContext(birch.id)
  expectContext(panel, alpha, birch)

  panel.chooseTarget(pine.displayName)
  assert.equal(panel.element('botContextRow').hidden, true)
  assert.equal(panel.checkbox.checked, false)
  panel.fill('@Beacon send without Atlas’s context')
  expectContext(panel, beta)
  panel.enter()
  await panel.settle()

  panel.fill('@Beacon attach the chosen context')
  panel.toggleContext(true)
  expectContext(panel, beta, pine)
  panel.element('dispatchBtn').click()
  await panel.settle()

  assert.deepEqual(panel.classifications, [])
  assert.deepEqual(panel.submitted, [
    delivery(beta, 'send without Atlas’s context'),
    delivery(beta, 'attach the chosen context', pine)
  ])
  assert.deepEqual(panel.deliveries(), [
    cliSend(beta, 'send without Atlas’s context'),
    cliSend(beta, 'attach the chosen context', pine)
  ])
})

test('Auto dispatch uses only consent for the classifier result visible on this draft', async (t) => {
  const panel = await mountPanel(t)
  panel.chooseTarget('Bot · ' + alpha.name)
  panel.fill('Classify at dispatch time')
  panel.toggleContext(true)
  panel.chooseContext(birch.id)
  panel.element('modeAutoBtn').click()
  assert.equal(panel.element('botContextRow').hidden, true)
  panel.enter()
  await panel.settle()

  panel.fill('Review an Auto result')
  await panel.classify()
  expectContext(panel, beta)
  panel.toggleContext(true)
  expectContext(panel, beta, pine)

  panel.fill('Classify a different draft')
  assert.equal(panel.element('botContextRow').hidden, true, 'previous classifier result no longer matches the draft')
  await panel.classify()
  expectContext(panel, beta)
  panel.enter()
  await panel.settle()

  panel.fill('Send after reviewing the Auto result')
  await panel.classify()
  panel.toggleContext(true)
  panel.chooseContext(birch.id)
  expectContext(panel, beta, birch)
  panel.enter()
  await panel.settle()

  assert.deepEqual(panel.classifications, [
    'Classify at dispatch time', 'Review an Auto result', 'Classify a different draft', 'Send after reviewing the Auto result'
  ])
  assert.deepEqual(panel.submitted, [
    delivery(beta, 'Classify at dispatch time'),
    delivery(beta, 'Classify a different draft'),
    delivery(beta, 'Send after reviewing the Auto result', birch)
  ])
  assert.deepEqual(panel.deliveries(), [
    cliSend(beta, 'Classify at dispatch time'),
    cliSend(beta, 'Classify a different draft'),
    cliSend(beta, 'Send after reviewing the Auto result', birch)
  ])
})

function savedJob(id: string, bot: typeof alpha, project?: typeof pine): DispatchJob {
  return {
    id, name: id, mode: 'bot', status: 'dispatched', prompt: 'Review ' + id,
    botId: bot.id, botName: bot.name, projectId: project?.id || null, projectName: project?.displayName || null,
    agent: null, modelLabel: null, effort: null, note: null, error: null, worktreeId: null,
    createdAt: '2026-01-01T00:00:00.000Z'
  }
}

test('history restores the recorded bot and opt-in, including visible unavailable context', async (t) => {
  const attached = { ...savedJob('attached-job', beta, birch), prompt: '@Atlas is literal text from the previous send' }
  const plain = savedJob('plain-job', beta)
  const missing = savedJob('missing-job', alpha, deleted)
  const panel = await mountPanel(t, { jobs: [attached, plain, missing] })
  panel.chooseTarget('Bot · ' + alpha.name)
  panel.toggleContext(true)
  expectContext(panel, alpha, pine)

  assert.match(panel.historyAction(attached, 'Edit'), /Project context: Birch/)
  assert.equal(panel.prompt.value, attached.prompt)
  expectContext(panel, beta, birch)
  const editedPrompt = attached.prompt + ', kept while editing'
  panel.fill(editedPrompt)
  expectContext(panel, beta, birch)
  panel.enter()
  await panel.settle()

  panel.toggleContext(true)
  panel.historyAction(plain, 'Edit')
  expectContext(panel, beta)
  panel.enter()
  await panel.settle()

  panel.toggleContext(true)
  panel.historyAction(missing, 'Edit')
  assert.equal(panel.prompt.value, missing.prompt)
  assert.equal(panel.element('botContextRow').hidden, false)
  assert.equal(panel.element('attachCtxLabel').textContent, 'Attach project context to ' + alpha.name)
  assert.equal(panel.checkbox.checked, true)
  assert.equal(panel.select.hidden, false)
  assert.equal(panel.select.value, deleted.id)
  const unavailable = panel.select.children.find((option) => option.value === deleted.id)
  assert.equal(unavailable?.textContent, 'Deleted project (unavailable)')
  assert.equal(unavailable?.disabled, true)
  assert.equal(panel.element('botContextNote').hidden, false)
  assert.match(panel.element('botContextNote').textContent, /Choose another project or uncheck/)
  assert.equal(panel.element('dispatchBtn').disabled, true)
  panel.enter()
  assert.match(panel.historyAction(missing, 'Clone'), /Deleted project \(unavailable\)/)
  await panel.settle()
  assert.equal(panel.submitted.length, 2, 'missing context is neither sent nor replaced automatically')

  panel.toggleContext(false)
  expectContext(panel, alpha)
  panel.enter()
  await panel.settle()

  panel.historyAction(missing, 'Edit')
  panel.chooseContext(birch.id)
  expectContext(panel, alpha, birch)
  assert.equal(panel.element('botContextNote').hidden, true)
  panel.enter()
  await panel.settle()

  panel.historyAction(attached, 'Clone')
  await panel.settle()

  assert.deepEqual(panel.submitted, [
    delivery(beta, editedPrompt, birch),
    delivery(beta, plain.prompt),
    delivery(alpha, missing.prompt),
    delivery(alpha, missing.prompt, birch),
    { ...delivery(beta, attached.prompt, birch), sourceJobId: attached.id }
  ])
  assert.deepEqual(panel.deliveries(), [
    cliSend(beta, editedPrompt, birch),
    cliSend(beta, plain.prompt),
    cliSend(alpha, missing.prompt),
    cliSend(alpha, missing.prompt, birch),
    cliSend(beta, attached.prompt, birch)
  ])
})

test('revoking consent during an attachment upload prevents the proposed context from being sent', async (t) => {
  const temp = await mkdtemp(join(os.tmpdir(), 'dispatcher-h07-'))
  useEnv(t, 'TMPDIR', temp)
  t.after(() => rm(temp, { recursive: true, force: true }))
  let reached!: () => void
  let release!: () => void
  const reachedUpload = new Promise<void>((resolve) => { reached = resolve })
  const releaseUpload = new Promise<void>((resolve) => { release = resolve })
  const panel = await mountPanel(t, {
    beforeRequest(name) {
      if (name !== 'attachment.finish') return
      reached()
      return releaseUpload
    }
  })
  panel.chooseTarget('Bot · ' + alpha.name)
  const prompt = 'Review the fixture image'
  panel.fill(prompt)
  panel.toggleContext(true)
  const bytes = Uint8Array.of(0x89, 0x50, 0x4e, 0x47)
  panel.prompt.dispatchEvent(Object.assign(new Event('paste', { cancelable: true }), {
    clipboardData: { files: [{ name: 'fixture.png', type: 'image/png', size: bytes.length, arrayBuffer: async () => bytes.buffer }] }
  }))
  await nextTurn()
  panel.enter()
  await reachedUpload
  try {
    panel.toggleContext(false)
  } finally {
    release()
  }
  await panel.settle()

  assert.deepEqual(panel.submitted, [])
  assert.deepEqual(panel.deliveries(), [])
  assert.equal(panel.prompt.value, prompt)
  assert.match(panel.element('errorBox').textContent, /Project context changed/)
  expectContext(panel, alpha)
  panel.element('attChips').children[0].children[1].click()
  panel.enter()
  await panel.settle()
  assert.deepEqual(panel.submitted, [delivery(alpha, prompt)])
  assert.deepEqual(panel.deliveries(), [cliSend(alpha, prompt)])
})
