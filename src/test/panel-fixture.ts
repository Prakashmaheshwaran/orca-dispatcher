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
  checked = false
  children: Element[] = []
  private readonly classes = new Set<string>()
  readonly classList = {
    add: (name: string) => this.classes.add(name),
    remove: (name: string) => this.classes.delete(name),
    contains: (name: string) => this.classes.has(name),
    toggle: (name: string, on = !this.classes.has(name)) => on ? this.classes.add(name) : this.classes.delete(name)
  }
  readonly style = {}
  private readonly listeners = new Map<string, ((event: PanelEvent) => void)[]>()

  constructor(readonly dataset: { value?: string } = {}) {}

  setAttribute() {}
  focus() {}
  closest(selector: string) { return selector === '.segOpt' && this.dataset.value ? this : null }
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
  const html = await readFile(new URL('../../panel/index.html', import.meta.url), 'utf-8')
  const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1]
  assert.ok(script)
  const elements = new Map<string, Element>()
  function element(id: string) {
    if (!elements.has(id)) elements.set(id, new Element())
    return elements.get(id)!
  }
  const providerSegments = new Map(['routerProviderSeg', 'cleanupProviderSeg'].map((id) => {
    const markup = html.match(new RegExp(`id="${id}"[^>]*>([\\s\\S]*?)</div>`))?.[1]
    assert.ok(markup)
    const buttons = Array.from(markup.matchAll(/data-value="([^"]+)"/g), ([, value]) => new Element({ value }))
    return [id, buttons]
  }))
  const routingInputs = Array.from(html.matchAll(/<input id="((?:router|cleanup)\w+Input)"/g), ([, id]) => element(id))
  const requests: { name: string; input: unknown }[] = []
  const pending: Promise<unknown>[] = []
  const listeners = new Map<string, (payload: unknown) => void>()
  let settingsChanged: ((change: { key: string }) => void) | undefined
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
      querySelector(selector: string) {
        const match = /^#(\w+) \.segOpt\.active$/.exec(selector)
        return match ? providerSegments.get(match[1])?.find((button) => button.classList.contains('active')) : null
      },
      querySelectorAll(selector: string) {
        const match = /^#(\w+) \.segOpt$/.exec(selector)
        if (match) return providerSegments.get(match[1]) || []
        if (selector.startsWith('#classifierDetails input')) return routingInputs
        return []
      }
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
      settings: {
        onDidChange(listener: (change: { key: string }) => void) { settingsChanged = listener }
      },
      storage: {
        get: async (key: string) => storage.get(key),
        set: async (key: string, value: unknown) => storage.set(key, value)
      }
    }
  })
  await runInContext(script, context)

  const prompt = element('prompt')
  const dispatch = element('dispatchBtn')
  return {
    element, prompt, dispatch, requests, deliverPosts,
    chooseProvider(section: 'router' | 'cleanup', provider: string) {
      const id = section + 'ProviderSeg'
      const button = providerSegments.get(id)?.find((button) => button.dataset.value === provider)
      assert.ok(button, 'Missing provider: ' + provider)
      element(id).emit('click', { target: button })
    },
    settingsChanged(key: string) { settingsChanged?.({ key }) },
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
