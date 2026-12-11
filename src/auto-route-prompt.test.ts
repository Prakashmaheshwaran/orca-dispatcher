import childProcess from 'node:child_process'
import { webcrypto } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { test, type TestContext } from 'node:test'
import { createContext, runInContext } from 'node:vm'
import { assert, mockHost, mountWorker, type TestWorker } from 'orca/testing'
import type { DispatchInput, DispatchJob } from './protocol'
import * as main from './worker'

const project = { id: 'h01-project', displayName: 'Fixture project' }
const routerUrl = 'https://h01-router.invalid'
const cleanupUrl = 'https://h01-cleanup.invalid'
const address = project.displayName + ':\n'

async function mountFixture(t: TestContext, proposeCleanup?: (preview: string) => string) {
  const fakeCli = './h01-fixture-only'
  const previousCli = process.env.ORCA_CLI_COMMAND
  process.env.ORCA_CLI_COMMAND = fakeCli
  const cliPrompts: string[] = []
  const replies: Record<string, unknown> = {
    'repo list': { repos: [] },
    'project list': { projects: [project] },
    'bot list': { bots: [] },
    'agent installed': { agents: [{ id: 'fixture-agent', default: true }] },
    'agent models': { models: [] },
    'worktree list': { worktrees: [] },
    'worktree create': { worktreeId: 'fixture-worktree', agentTerminalHandle: 'term_fixture' },
    'terminal list': { terminals: [] }
  }
  const exec = t.mock.method(childProcess, 'execFile', (
    file: string, args: string[], _options: unknown, callback: (err: null, stdout: string, stderr: string) => void
  ) => {
    assert.equal(file, fakeCli)
    const command = args.slice(0, 2).join(' ')
    assert.ok(replies[command], 'unexpected CLI command: ' + command)
    if (command === 'worktree create') {
      assert.equal(args[args.indexOf('--project') + 1], project.id)
      assert.ok(args.includes('--prompt'))
      cliPrompts.push(args[args.indexOf('--prompt') + 1])
    }
    callback(null, JSON.stringify({ result: replies[command] }), '')
    return new childProcess.ChildProcess()
  })
  syncBuiltinESMExports()
  t.after(() => {
    exec.mock.restore()
    syncBuiltinESMExports()
    if (previousCli === undefined) delete process.env.ORCA_CLI_COMMAND
    else process.env.ORCA_CLI_COMMAND = previousCli
  })

  const routingPreviews: string[] = []
  const cleanupPreviews: string[] = []
  t.mock.method(globalThis, 'fetch', async (url: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body))
    const auth = new Headers(init?.headers).get('Authorization')
    if (String(url) === routerUrl + '/v1/systemone') {
      assert.equal(auth, 'Bearer fixture-router-key')
      routingPreviews.push(body.state.split('\nTask: ')[1])
      return Response.json({ answers: { route: { choice: 'project:' + project.id, confidence: 0.98 } } })
    }
    assert.equal(String(url), cleanupUrl + '/chat/completions')
    assert.equal(auth, 'Bearer fixture-cleanup-key')
    assert.ok(proposeCleanup)
    const preview = body.messages[1].content.split('\nInstruction: ')[1]
    cleanupPreviews.push(preview)
    const content = JSON.stringify({ cleanedPrompt: proposeCleanup(preview) })
    return Response.json({ choices: [{ message: { content } }] })
  })

  const host = mockHost({})
  const worker = await mountWorker(main, { host })
  t.after(() => worker.deactivate())
  await worker.request('router.config.set', {
    provider: 'jev', model: 'fixture', baseUrl: routerUrl, apiKey: 'fixture-router-key', threshold: 0.6,
    ...(proposeCleanup
      ? { cleanupProvider: 'openai', cleanupModel: 'fixture', cleanupBaseUrl: cleanupUrl, cleanupApiKey: 'fixture-cleanup-key' }
      : { cleanupProvider: 'off' })
  })
  return { worker, cliPrompts, routingPreviews, cleanupPreviews, jobs: () => host.data().storage.jobs as DispatchJob[] }
}

// Execute the actual panel script and DOM event handlers without browser dependencies in the test runner.
class Element extends EventTarget {
  value = ''
  hidden = false
  disabled = false
  textContent = ''
  style = {}
  classList = { toggle() {} }
  children: Element[] = []
  replaceChildren() { this.children = [] }
  append(...nodes: Element[]) { this.children.push(...nodes) }
  appendChild(node: Element) { this.append(node) }
  focus() {}
}

async function mountPanel(worker: TestWorker) {
  const html = await readFile(new URL('../panel/index.html', import.meta.url), 'utf-8')
  const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1]
  assert.ok(script)
  const elements = new Map<string, Element>(Array.from(html.matchAll(/ id="([^"]+)"/g), ([, id]) => [id, new Element()]))
  const element = (id: string) => elements.get(id)!
  const classified: string[] = []
  const submitted: DispatchInput[] = []
  const pending: Promise<unknown>[] = []
  const listeners = new Map<string, (payload: unknown) => void>()
  let nextPost = 0
  let timer: (() => void) | undefined
  const bridge = { legacy: false }
  const context = createContext({
    crypto: webcrypto,
    document: {
      getElementById: element,
      createElement: () => new Element(),
      createTextNode: (textContent: string) => Object.assign(new Element(), { textContent }),
      addEventListener() {},
      querySelector: () => null,
      querySelectorAll: () => []
    },
    setTimeout: (fn: () => void) => { timer = fn },
    clearTimeout: () => { timer = undefined },
    setInterval() {},
    orca: {
      plugin: {
        on(name: string, listener: (payload: unknown) => void) { listeners.set(name, listener) },
        request(name: string, input?: unknown) {
          const body = input === undefined ? undefined : JSON.parse(JSON.stringify(input))
          if (name === 'route.classify') classified.push(body.text)
          if (name === 'dispatch.send') submitted.push(body)
          const result = name === 'route.classify'
            ? worker.request(name, body).then((out) => bridge.legacy
              ? { ...out, cleanedPrompt: body.text.slice(0, 4000), addressEdit: undefined }
              : out)
            : worker.request(name, body)
          pending.push(result)
          return result
        }
      }
    }
  })
  async function settle() {
    for (const result of pending) {
      await result
      // Panel continuations can trigger a dispatch after the route reply.
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
    pending.length = 0
    for (const post of worker.posts.slice(nextPost)) listeners.get(post.event)?.(structuredClone(post.payload))
    nextPost = worker.posts.length
  }
  await runInContext(script, context)
  await settle()
  element('modeAutoBtn').dispatchEvent(new Event('click'))
  return {
    bridge, classified, submitted, element, settle,
    input(text: string) {
      const composer = element('prompt')
      composer.value = text
      composer.dispatchEvent(new Event('input'))
    },
    async classify() {
      timer?.()
      timer = undefined
      await settle()
    },
    async dispatch() {
      element('dispatchBtn').dispatchEvent(new Event('click'))
      await settle()
    }
  }
}

function makePrompt(length: number, appendix = 'KEEP-THE-APPENDIX') {
  const head = '    if 保留:\n\tcontinue 🪼\n'
  const tail = '\n' + appendix + '  \n '
  return head + 'x'.repeat(length - head.length - tail.length) + tail
}

test('Auto route preserves literal prompts at 4,000, 4,001, 4,968 and 8,000 characters', async (t) => {
  const fixture = await mountFixture(t)
  const panel = await mountPanel(fixture.worker)
  const prompts = [4000, 4001, 4968, 8000].map((length) => makePrompt(length))
  for (const prompt of prompts) {
    panel.input(prompt)
    await panel.dispatch()
    assert.equal((await fixture.worker.request('route.classify', { text: prompt })).cleanedPrompt, prompt)
  }
  assert.deepEqual(panel.classified, prompts)
  assert.deepEqual(fixture.routingPreviews, prompts.map((prompt) => prompt.slice(0, 4000)))
  assert.deepEqual(panel.submitted.map(({ mode, projectId, prompt }) => ({ mode, projectId, prompt })),
    prompts.map((prompt) => ({ mode: 'worktree', projectId: project.id, prompt })))
  assert.deepEqual(fixture.jobs().map((job) => job.prompt), prompts)
  assert.deepEqual(fixture.cliPrompts, prompts)

  panel.input(' \n\t ')
  assert.equal(panel.element('dispatchBtn').disabled, true)
  await panel.classify()
  await panel.dispatch()

  const oversized = makePrompt(8001)
  panel.input(oversized)
  await panel.classify()
  await panel.dispatch()
  assert.match(panel.element('errorBox').textContent, /prompt too long \(max 8000 chars\)/)
  assert.equal(panel.element('prompt').value, oversized)
  await assert.rejects(() => fixture.worker.request('dispatch.send', {
    mode: 'worktree', projectId: project.id, prompt: oversized
  }), /prompt too long \(max 8000 chars\)/)
  await assert.rejects(() => fixture.worker.request('route.classify', { text: oversized }), /prompt too long \(max 8000 chars\)/)
  assert.equal(panel.classified.length, 4)
  assert.equal(panel.submitted.length, 4)
  assert.equal(fixture.jobs().length, 4)
  assert.equal(fixture.cliPrompts.length, 4)
})

test('Auto route distinguishes equal previews, replays full cached tasks and ignores legacy shortened replies', async (t) => {
  const fixture = await mountFixture(t)
  const panel = await mountPanel(fixture.worker)
  const first = makePrompt(4968, 'KEEP-THE-APPENDIX A')
  const second = first.replace('APPENDIX A', 'APPENDIX B')

  panel.input(first)
  await panel.classify()
  panel.input(second)
  await panel.dispatch()
  panel.input(first)
  await panel.dispatch()
  assert.deepEqual(panel.classified, [first, second, first])
  assert.deepEqual(fixture.routingPreviews, [first.slice(0, 4000), first.slice(0, 4000)])
  assert.deepEqual(panel.submitted.map((input) => input.prompt), [second, first])

  // Select the job by a marker outside the preview and replay it via the rendered action.
  const filter = panel.element('jobFilter')
  filter.value = 'KEEP-THE-APPENDIX B'
  filter.dispatchEvent(new Event('input'))
  const [row] = panel.element('jobsList').children
  const clone = row.children[1].children.find((button) => button.textContent === 'Clone')
  assert.ok(clone)
  clone.dispatchEvent(new Event('click'))
  await panel.settle()

  panel.bridge.legacy = true
  const legacy = makePrompt(6800)
  panel.input(legacy)
  await panel.dispatch()
  const expected = [second, first, second, legacy]
  assert.deepEqual(panel.submitted.map((input) => input.prompt), expected)
  assert.deepEqual(fixture.jobs().map((job) => job.prompt), expected)
  assert.deepEqual(fixture.cliPrompts, expected)
})

test('Address cleanup verifies the complete task while both providers see only the bounded preview', async (t) => {
  const fixture = await mountFixture(t, (preview) => preview.startsWith(address) ? preview.slice(address.length) : 'hi')
  const panel = await mountPanel(fixture.worker)
  const body = makePrompt(4968 - address.length)
  const addressed = address + body
  const notAGreeting = 'say hi to ' + project.displayName
  const beforeEmoji = notAGreeting.padEnd(3999, ' ')
  const withAppendix = beforeEmoji + '🪼\nKEEP-THE-APPENDIX  '
  for (const prompt of [addressed, withAppendix]) {
    panel.input(prompt)
    await panel.dispatch()
  }
  const previews = [addressed.slice(0, 4000), beforeEmoji]
  assert.deepEqual(fixture.routingPreviews, previews)
  assert.deepEqual(fixture.cleanupPreviews, previews)
  assert.deepEqual(panel.submitted.map((input) => input.prompt), [body, withAppendix])
  assert.deepEqual(fixture.jobs().map((job) => job.prompt), [body, withAppendix])
  assert.deepEqual(fixture.cliPrompts, [body, withAppendix])
})
