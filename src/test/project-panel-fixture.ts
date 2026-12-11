import { readFile } from 'node:fs/promises'
import { webcrypto } from 'node:crypto'
import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import type { TestContext } from 'node:test'
import { createContext, runInContext } from 'node:vm'
import { assert, mockHost, mountWorker } from 'orca/testing'
import type { JsonValue } from 'orca/worker'
import type { AgentT, DispatchJob, ModelT, WorktreeT } from '../protocol'
import * as main from '../worker'
import { mockOrcaCli } from './cli-fixture'

export const demo = { id: 'github:fixture/demo', displayName: 'Demo' }
export const notes = { id: 'github:fixture/notes', displayName: 'Notes' }
export const projects = [demo, notes]
type WorkspaceRow = Pick<WorktreeT, 'id' | 'name' | 'projectId'>
export const worktrees: WorkspaceRow[] = [
  { id: 'demo-main', name: 'main', projectId: demo.id },
  { id: 'notes-main', name: 'main', projectId: notes.id },
  { id: 'notes-draft', name: 'draft', projectId: notes.id }
]

type Listener = (event: {
  key?: string
  target: Element
  preventDefault(): void
  stopPropagation(): void
}) => void

// Minimal DOM for the shipped panel script, including native select's first enabled option.
class Element {
  textContent = ''
  className = ''
  style = { display: '' }
  hidden = false
  disabled = false
  children: Element[] = []
  private inputValue = ''
  private selectedValue: string | null = null
  private listeners = new Map<string, Listener[]>()

  constructor(private tag = '') {}

  get value() {
    return this.tag === 'select' ? this.selectedValue ?? '' : this.inputValue
  }
  set value(value: string) {
    if (this.tag === 'select') {
      this.selectedValue = this.children.some((option) => option.value === value) ? value : null
    } else {
      this.inputValue = value
    }
  }

  classList = {
    contains: (name: string) => this.className.split(' ').includes(name),
    remove: (name: string) => this.classList.toggle(name, false),
    toggle: (name: string, on = !this.classList.contains(name)) => {
      const classes = this.className.split(' ').filter((c) => c && c !== name)
      if (on) classes.push(name)
      this.className = classes.join(' ')
    }
  }

  focus() {}
  append(...nodes: Element[]) {
    this.children.push(...nodes)
    if (this.tag === 'select' && this.selectedValue === null) {
      this.selectedValue = this.children.find((option) => !option.disabled)?.value ?? null
    }
  }
  appendChild(node: Element) { this.append(node) }
  replaceChildren() {
    this.children = []
    this.textContent = ''
    this.selectedValue = null
  }
  addEventListener(name: string, listener: Listener) {
    this.listeners.set(name, [...(this.listeners.get(name) || []), listener])
  }
  emit(name: string, key?: string) {
    if (name === 'click' && this.disabled) return
    const event = { key, target: this, preventDefault() {}, stopPropagation() {} }
    for (const listener of this.listeners.get(name) || []) listener(event)
  }
}

type Setup = {
  selection?: Record<string, unknown>
  rows?: WorkspaceRow[]
  jobs?: DispatchJob[]
  agents?: AgentT[]
  models?: Record<string, ModelT[]>
  holdWorktrees?: boolean
  holdModels?: boolean
}

type HeldReply = {
  ready: Promise<unknown>
  deliver(error?: Error): Promise<void>
}

export async function mountPanel(t: TestContext, catalog: typeof projects, setup: Setup = {}) {
  const home = t.mock.method(os, 'homedir', () => '/dispatcher-fixture-only')
  const launch = { agentTerminalHandle: 'term_fixture' }
  const cli = mockOrcaCli(t, {
    'project list': { projects: catalog },
    'bot list': { bots: [] },
    'agent installed': { agents: setup.agents ?? [{ id: 'fixture-agent', default: true }] },
    'agent models': (args: string[]) => ({ models: setup.models?.[args[args.indexOf('--agent') + 1]] ?? [] }),
    'worktree list': { worktrees: [] },
    'worktree create': { worktreeId: 'fixture-created', ...launch },
    'terminal list': { terminals: [] },
    'agent launch': launch
  })
  const fetch = t.mock.method(globalThis, 'fetch', async () => assert.fail('Unexpected provider request'))
  const rows = setup.rows ?? (catalog.length ? worktrees : [{ id: 'unassigned', name: 'unassigned', projectId: null }])
  const worker = await mountWorker(main, {
    host: mockHost({
      settings: { routerProvider: 'off', cleanupProvider: 'off' },
      storage: { jobs: setup.jobs ?? [] },
      results: {
        'workspace.list': () => ({
          workspaces: rows.map((w) => ({ ...w, kind: 'worktree', path: '/fixture/' + w.id, branch: w.name, hostId: 'local' })),
          truncated: false
        }),
        'workspace.readContext': () => {
          const focused = rows[0]
          return focused
            ? { workspaceId: focused.id, branch: focused.name, displayName: focused.name, terminals: [] }
            : null
        }
      }
    })
  })
  t.after(async () => {
    try {
      await worker.deactivate()
    } finally {
      home.mock.restore()
      syncBuiltinESMExports()
    }
    assert.deepEqual(worker.refusals, [])
    assert.equal(fetch.mock.callCount(), 0)
  })

  const html = await readFile(new URL('../../panel/index.html', import.meta.url), 'utf-8')
  const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1]
  assert.ok(script)
  const elements = new Map(Array.from(html.matchAll(/<(\w+)[^<>]*\bid="([^"]+)"/g), ([, tag, id]) => [id, new Element(tag)]))
  const element = (id: string) => {
    const node = elements.get(id)
    assert.ok(node, 'Missing panel element: ' + id)
    return node
  }
  const storage = new Map<string, unknown>()
  if (setup.selection) storage.set('od.selection', setup.selection)
  const dispatches: (JsonValue | undefined)[] = []
  const replies: Promise<unknown>[] = []
  const catalogReads: HeldReply[] = []
  const modelReads: (HeldReply & { agent: string })[] = []
  let modelRequested!: () => void
  const firstModelRequest = new Promise<void>((resolve) => { modelRequested = resolve })
  const context = createContext({
    crypto: webcrypto,
    document: {
      getElementById: element,
      createElement: (tag: string) => new Element(tag),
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
           const holdWorktrees = name === 'worktrees.get' && setup.holdWorktrees
           const holdModels = name === 'models.get' && setup.holdModels
           if (!holdWorktrees && !holdModels) return reply

           // Hold delivery after asking the real worker so tests can reorder catalog snapshots.
           let release!: (error?: Error) => void
           const gate = new Promise<Error | undefined>((resolve) => { release = resolve })
           const held = Promise.all([reply, gate]).then(([value, error]) => {
             if (error) throw error
             return value
           })
           const delivery: HeldReply = {
             ready: reply,
             async deliver(error) {
               release(error)
               if (error) await assert.rejects(held, error)
               else await held
               await nextTurn()
             }
           }
           if (holdWorktrees) catalogReads.push(delivery)
           else {
             modelReads.push({ ...delivery, agent: (input as { agent: string }).agent })
             modelRequested()
           }
           return held
        }
      }
    }
  })
  const startup = runInContext(script, context)
  await (setup.holdModels ? firstModelRequest : startup)
  await nextTurn()
  const launches = () => cli.filter(([group, verb]) =>
    (group === 'worktree' && verb === 'create') || (group === 'agent' && verb === 'launch'))
  return { catalogReads, cli, context, dispatches, element, launches, modelReads, replies, storage, worker }
}

// Immediate fixture replies settle in one turn. Worktree delivery can also be controlled explicitly.
export function nextTurn() {
  return new Promise<void>((resolve) => setImmediate(resolve))
}
