import { webcrypto } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createContext, runInContext } from 'node:vm'
import type { PluginRequests, PluginRequestInput } from 'orca'
import { assert, type TestWorker } from 'orca/testing'
import type { DispatchInput } from '../protocol'

type PanelEvent = { stopPropagation: () => void; preventDefault: () => void; detail: number } & Record<string, unknown>

class Element {
  value = ''
  textContent = ''
  disabled = false
  hidden = false
  children: Element[] = []
  readonly classList = { add() {}, remove() {}, toggle() {} }
  readonly style = {}
  private readonly listeners = new Map<string, ((event: PanelEvent) => void)[]>()

  setAttribute() {}
  focus() {}
  appendChild(child: Element) { this.children.push(child) }
  append(...children: Element[]) { this.children.push(...children) }
  replaceChildren(...children: Element[]) { this.children = children }
  addEventListener(name: string, listener: (event: PanelEvent) => void) {
    const list = this.listeners.get(name) || []
    list.push(listener)
    this.listeners.set(name, list)
  }
  emit(name: string, fields: Record<string, unknown> = {}) {
    const event = { target: this, stopPropagation() {}, preventDefault() {}, detail: 1, ...fields }
    // Deliver repeat events even to a disabled button, so the handler guard is exercised.
    for (const listener of this.listeners.get(name) || []) listener(event)
  }
}

export async function mountPanel(worker: TestWorker, hooks?: {
  beforeRequest?: (name: string) => Promise<void>
  afterRequest?: (name: string) => Promise<void>
}) {
  const elements = new Map<string, Element>()
  function element(id: string) {
    if (!elements.has(id)) elements.set(id, new Element())
    return elements.get(id)!
  }
  const requests: { name: string; input: unknown }[] = []
  const pending: Promise<unknown>[] = []
  const listeners = new Map<string, (payload: unknown) => void>()
  const storage = new Map<string, unknown>([['od.selection', { mode: 'floating' }]])
  const timers = new Map<number, () => void>()
  let timerId = 0
  let nextPost = 0
  function deliverPosts() {
    for (const post of worker.posts.slice(nextPost)) listeners.get(post.event)?.(structuredClone(post.payload))
    nextPost = worker.posts.length
  }
  const context = createContext({
    document: {
      getElementById: element,
      createElement: () => new Element(),
      createTextNode: (textContent: string) => Object.assign(new Element(), { textContent }),
      addEventListener() {},
      querySelector: () => null,
      querySelectorAll: () => []
    },
    crypto: webcrypto,
    btoa,
    URL: { createObjectURL: () => 'blob:fixture', revokeObjectURL() {} },
    setInterval() {},
    setTimeout(fn: () => void) { timers.set(++timerId, fn); return timerId },
    clearTimeout(id: number) { timers.delete(id) },
    orca: {
      plugin: {
        on: (name: string, listener: (payload: unknown) => void) => listeners.set(name, listener),
        request<K extends keyof PluginRequests>(name: K, input?: PluginRequestInput<K>) {
          const copy = structuredClone(input)
          requests.push({ name, input: copy })
          const response = (async () => {
            await hooks?.beforeRequest?.(name)
            const output = await worker.request(name, copy)
            // Deliver any jobs.updated posts before returning the direct response.
            deliverPosts()
            await hooks?.afterRequest?.(name)
            return output
          })()
          pending.push(response)
          return response
        }
      },
      settings: { onDidChange() {} },
      storage: {
        get: async (key: string) => storage.get(key),
        set: async (key: string, value: unknown) => storage.set(key, value)
      }
    }
  })
  const html = await readFile(new URL('../../panel/index.html', import.meta.url), 'utf-8')
  const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1]
  assert.ok(script)
  await runInContext(script, context)

  const prompt = element('prompt')
  const dispatch = element('dispatchBtn')
  return {
    element, prompt, dispatch, requests, deliverPosts,
    type(text: string) { prompt.value = text; prompt.emit('input') },
    enter() { prompt.emit('keydown', { key: 'Enter' }) },
    runTimers() {
      const scheduled = [...timers.values()]
      timers.clear()
      for (const fn of scheduled) fn()
    },
    async settle() {
      const turn = () => new Promise<void>((resolve) => setImmediate(resolve))
      await turn()
      for (const response of pending) {
        await response.catch(() => {})
        // A panel continuation can enqueue the next request after an upload reply.
        await turn()
      }
      pending.length = 0
    },
    submissions: () => requests.filter((entry) => entry.name === 'dispatch.send').map((entry) => entry.input as DispatchInput),
    rowAction(label: string) {
      const buttons = element('jobsList').children.flatMap((row) => row.children[1]?.children || [])
      const action = buttons.find((button) => button.textContent === label)
      assert.ok(action, 'Missing row action: ' + label)
      return action
    }
  }
}
