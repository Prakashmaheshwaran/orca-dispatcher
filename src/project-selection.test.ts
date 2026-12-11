import { readFile } from 'node:fs/promises'
import { webcrypto } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { createContext, runInContext } from 'node:vm'
import { assert, mockHost, mountWorker } from 'orca/testing'
import type { JsonValue } from 'orca/worker'
import { mockOrcaCli } from './test/cli-fixture'
import * as main from './worker'

const demo = { id: 'github:fixture/demo', displayName: 'Demo' }
const notes = { id: 'github:fixture/notes', displayName: 'Notes' }
const projects = [demo, notes]
const worktrees = [
  { id: 'demo-main', name: 'main', projectId: demo.id },
  { id: 'notes-main', name: 'main', projectId: notes.id },
  { id: 'notes-draft', name: 'draft', projectId: notes.id }
]
const prompt = 'Update the project readme'

type Listener = (event: { key?: string; preventDefault(): void }) => void

// Minimal DOM for running the shipped panel script, including its startup and input handlers.
class Element {
  value = ''
  textContent = ''
  className = ''
  style = { display: '' }
  hidden = false
  disabled = false
  children: Element[] = []
  private listeners = new Map<string, Listener[]>()

  classList = {
    contains: (name: string) => this.className.split(' ').includes(name),
    toggle: (name: string, on: boolean) => {
      const classes = this.className.split(' ').filter((c) => c && c !== name)
      if (on) classes.push(name)
      this.className = classes.join(' ')
    }
  }

  append(...nodes: Element[]) { this.children.push(...nodes) }
  appendChild(node: Element) { this.append(node) }
  replaceChildren() { this.children = []; this.textContent = '' }
  addEventListener(name: string, listener: Listener) {
    this.listeners.set(name, [...(this.listeners.get(name) || []), listener])
  }
  emit(name: string, key?: string) {
    if (name === 'click' && this.disabled) return
    for (const listener of this.listeners.get(name) || []) listener({ key, preventDefault() {} })
  }
}

async function mountPanel(t: TestContext, catalog: typeof projects, selection?: Record<string, string>) {
  const launch = { agentTerminalHandle: 'term_fixture' }
  const cli = mockOrcaCli(t, {
    'project list': { projects: catalog },
    'bot list': { bots: [] },
    'agent installed': { agents: [{ id: 'fixture-agent', default: true }] },
    'agent models': { models: [] },
    'worktree create': { worktreeId: 'fixture-created', ...launch },
    'terminal list': { terminals: [] },
    'agent launch': launch
  })
  const fetch = t.mock.method(globalThis, 'fetch', async () => assert.fail('Unexpected provider request'))
  const rows = catalog.length ? worktrees : [{ id: 'unassigned', name: 'unassigned', projectId: null }]
  const focused = rows[0]
  const worker = await mountWorker(main, {
    host: mockHost({
      settings: { routerProvider: 'off', cleanupProvider: 'off' },
      results: {
        'workspace.list': () => ({
          workspaces: rows.map((w) => ({ ...w, kind: 'worktree', path: '/fixture/' + w.id, branch: w.name, hostId: 'local' })),
          truncated: false
        }),
        'workspace.readContext': () => ({ workspaceId: focused.id, branch: focused.name, displayName: focused.name, terminals: [] })
      }
    })
  })
  t.after(async () => {
    await worker.deactivate()
    assert.deepEqual(worker.refusals, [])
    assert.equal(fetch.mock.callCount(), 0)
  })

  const html = await readFile(new URL('../panel/index.html', import.meta.url), 'utf-8')
  const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1]
  assert.ok(script)
  const elements = new Map(Array.from(html.matchAll(/\bid="([^"]+)"/g), ([, id]) => [id, new Element()]))
  const element = (id: string) => {
    const node = elements.get(id)
    assert.ok(node, 'Missing panel element: ' + id)
    return node
  }
  const storage = new Map<string, unknown>()
  if (selection) storage.set('od.selection', selection)
  const dispatches: (JsonValue | undefined)[] = []
  const replies: Promise<unknown>[] = []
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
    setInterval() {},
    // Manual input schedules a classifier timer which the panel would skip in manual mode.
    setTimeout() {},
    clearTimeout() {},
    orca: {
      storage: {
        get: async (key: string) => structuredClone(storage.get(key)),
        set: async (key: string, value: unknown) => { storage.set(key, structuredClone(value)) }
      },
      plugin: {
        on() {},
        request(name: string, input?: JsonValue) {
          if (name === 'dispatch.send') dispatches.push(structuredClone(input))
          const reply = worker.request(name, input)
          replies.push(reply)
          return reply
        }
      }
    }
  })
  await runInContext(script, context)
  await nextTurn()
  return { cli, context, dispatches, element, replies, worker }
}

// The panel and worker start background requests; immediate fixture replies settle in one turn.
function nextTurn() {
  return new Promise<void>((resolve) => setImmediate(resolve))
}

const cases = [
  { label: 'empty storage', selection: undefined, target: demo, worktreeId: undefined },
  {
    label: 'a deleted saved project',
    selection: { mode: 'worktree', projectId: 'github:fixture/deleted', worktreeMode: 'existing', existingWorktreeId: 'deleted-main' },
    target: demo,
    worktreeId: 'demo-main'
  },
  {
    label: 'a valid saved project and worktree',
    selection: { mode: 'worktree', projectId: notes.id, worktreeMode: 'existing', existingWorktreeId: 'notes-draft' },
    target: notes,
    worktreeId: 'notes-draft'
  }
]

for (const { label, selection, target, worktreeId } of cases) {
  test(`manual dispatch matches the visible project with ${label}`, async (t) => {
    const { cli, context, dispatches, element, worker } = await mountPanel(t, projects, selection)
    assert.equal(element('targetName').textContent, target.displayName)
    const current = element('browseList').children.find((row) => row.classList.contains('current'))
    assert.equal(current?.children[1].textContent, target.displayName)
    assert.equal(runInContext('sel.projectId', context), target.id)
    assert.equal(element('worktreeRow').style.display, '')
    assert.equal(element(worktreeId ? 'wtExistingBtn' : 'wtNewBtn').classList.contains('active'), true)
    assert.equal(element('wtPickerRow').style.display, worktreeId ? '' : 'none')
    if (worktreeId) {
      assert.equal(element('wtSelect').value, worktreeId)
      const expected = worktrees.filter((w) => w.projectId === target.id).map((w) => w.id)
      assert.deepEqual(element('wtSelect').children.map((option) => option.value), expected)
    }

    const composer = element('prompt')
    composer.value = prompt
    composer.emit('input')
    assert.equal(element('dispatchBtn').disabled, false)
    if (worktreeId) composer.emit('keydown', 'Enter')
    else element('dispatchBtn').emit('click')
    await nextTurn()

    assert.equal(element('errorBox').textContent, '')
    const { jobs } = await worker.request('jobs.get')
    assert.equal(jobs.length, 1)
    assert.ok(jobs[0].submissionId)
    assert.deepEqual(dispatches, [{
      mode: 'worktree',
      submissionId: jobs[0].submissionId,
      projectId: target.id,
      agent: 'fixture-agent',
      prompt,
      ...(worktreeId ? { worktreeId } : {})
    }])
    assert.equal(jobs[0].status, 'dispatched')
    assert.equal(jobs[0].projectId, target.id)
    assert.equal(jobs[0].projectName, target.displayName)
    const launches = cli.filter(([noun, verb]) => (noun === 'worktree' && verb === 'create') || (noun === 'agent' && verb === 'launch'))
    assert.equal(launches.length, 1)
    const flag = worktreeId ? '--worktree' : '--project'
    assert.equal(launches[0][launches[0].indexOf(flag) + 1], worktreeId ? 'id:' + worktreeId : target.id)
  })
}

test('an empty catalog never submits a worktree without a project', async (t) => {
  const { cli, context, dispatches, element, worker } = await mountPanel(t, [], { projectId: demo.id })
  assert.equal(element('targetName').textContent, 'Choose a target')
  assert.ok(element('browseList').children.every((row) => !row.classList.contains('current')))
  assert.equal(runInContext('sel.projectId', context), '')
  assert.equal(element('worktreeRow').style.display, 'none')

  const composer = element('prompt')
  composer.value = prompt
  composer.emit('input')
  assert.equal(element('dispatchBtn').disabled, true)
  element('dispatchBtn').emit('click')
  composer.emit('keydown', 'Enter')
  await nextTurn()
  assert.equal(dispatches.length, 0)

  composer.value = '@current ' + prompt
  composer.emit('input')
  composer.emit('keydown', 'Enter')
  await nextTurn()
  assert.match(element('errorBox').textContent, /Choose a project/)
  assert.deepEqual(dispatches, [])
  assert.deepEqual((await worker.request('jobs.get')).jobs, [])
  assert.ok(cli.every(([, verb]) => verb !== 'create' && verb !== 'launch'))
})

test('refreshing after the last project is removed disables an enabled dispatch', async (t) => {
  const catalog = [demo]
  const { dispatches, element, replies } = await mountPanel(t, catalog)
  element('prompt').value = prompt
  element('prompt').emit('input')
  assert.equal(element('dispatchBtn').disabled, false)

  catalog.pop()
  const firstRefreshReply = replies.length
  element('refreshBtn').emit('click')
  await Promise.all(replies.slice(firstRefreshReply))
  await nextTurn()

  assert.equal(element('targetName').textContent, 'Choose a target')
  assert.equal(element('worktreeRow').style.display, 'none')
  assert.equal(element('dispatchBtn').disabled, true)
  element('prompt').emit('keydown', 'Enter')
  assert.deepEqual(dispatches, [])
})
