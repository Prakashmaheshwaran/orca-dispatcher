import childProcess from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { createContext, runInContext } from 'node:vm'
import { afterEach, assert, beforeEach, mockHost, mountWorker, test } from 'orca/testing'
import type { MockHost, MockHostOptions, TestWorker } from 'orca/testing'
import type { RoutingConfigInput } from './protocol'
import * as main from './worker'

const OPENAI = 'https://api.openai.com/v1'
const OPENROUTER = 'https://openrouter.ai/api/v1'
const JEV = 'https://api.typesafe.ai'
const PROMPT = 'say hello to the egg guy'
const MODEL = 'test-model'
const originalFetch = globalThis.fetch
const originalExecFile = childProcess.execFile
const envNames = [
  'TYPESAFE_API_KEY', 'OPENAI_API_KEY', 'OPENROUTER_API_KEY',
  'ORCA_ROUTER_PROVIDER', 'ORCA_ROUTER_MODEL', 'ORCA_ROUTER_BASE_URL', 'ORCA_ROUTER_API_KEY',
  'ORCA_ROUTER_MIN_CONFIDENCE', 'ORCA_ROUTER_TIMEOUT_SEC',
  'ORCA_CLEANUP_PROVIDER', 'ORCA_CLEANUP_MODEL', 'ORCA_CLEANUP_BASE_URL', 'ORCA_CLEANUP_API_KEY'
]
const envBefore: Record<string, string | undefined> = {}
const requests: { url: string; auth: string | null }[] = []
let response: (url: string) => Response
let worker: TestWorker

beforeEach(() => {
  for (const name of envNames) {
    envBefore[name] = process.env[name]
    delete process.env[name]
  }
  requests.length = 0
  response = (url) => url.endsWith('/v1/systemone')
    ? Response.json({ answers: { route: { choice: 'floating', confidence: 0.95 } } })
    : Response.json({ choices: [{ message: { content: JSON.stringify({ target: 'floating', confidence: 0.95, cleanedPrompt: 'hello' }) } }] })

  globalThis.fetch = async (url, init) => {
    assert.equal(init?.redirect, 'error')
    requests.push({ url: String(url), auth: new Headers(init?.headers).get('Authorization') })
    return response(String(url))
  }
  // Stub the three catalog reads so these tests don't depend on the user's Orca projects or bots.
  type ExecCallback = (error: Error | null, stdout: string, stderr: string) => void
  childProcess.execFile = ((_bin: string, args: string[], _options: unknown, callback: ExecCallback) => {
    const catalogs: Record<string, string> = { repo: 'repos', project: 'projects', bot: 'bots' }
    const list = catalogs[args[0]]
    assert.deepEqual(args.slice(1), ['list', '--json'])
    assert.ok(list, 'unexpected CLI call: ' + args.join(' '))
    callback(null, JSON.stringify({ result: { [list]: [] } }), '')
  }) as unknown as typeof childProcess.execFile
  syncBuiltinESMExports()
})

afterEach(async () => {
  try {
    await worker?.deactivate()
  } finally {
    globalThis.fetch = originalFetch
    childProcess.execFile = originalExecFile
    syncBuiltinESMExports()
    for (const name of envNames) {
      if (envBefore[name] === undefined) delete process.env[name]
      else process.env[name] = envBefore[name]
    }
  }
})

async function mount(options?: MockHostOptions): Promise<MockHost> {
  const host = mockHost(options)
  worker = await mountWorker(main, { host })
  return host
}

function classify() {
  return worker.request('route.classify', { text: PROMPT })
}

function expectRequests(...expected: [url: string, key: string | null][]) {
  assert.deepEqual(requests.splice(0), expected.map(([url, key]) => ({ url, auth: key === null ? null : 'Bearer ' + key })))
}

test('classifier vendor changes isolate keys and returning restores the saved key after restart', async () => {
  const host = await mount()
  const first = await worker.request('router.config.set', { provider: 'openai', model: MODEL, apiKey: 'test-openai' })
  assert.equal(first.keySource, 'saved in plugin')
  assert.ok(!JSON.stringify(first).includes('test-openai'))
  assert.equal((await classify()).cleanedPrompt, 'hello')
  expectRequests([OPENAI + '/chat/completions', 'test-openai'])

  const switched = await worker.request('router.config.set', { provider: 'openrouter' })
  assert.equal(switched.hasKey, false)
  assert.equal(switched.keySource, null)
  assert.equal((await classify()).reason, 'unavailable')
  expectRequests()

  await worker.request('router.config.set', { apiKey: 'test-openrouter' })
  assert.equal((await classify()).targetValue, 'floating')
  expectRequests([OPENROUTER + '/chat/completions', 'test-openrouter'])

  await worker.deactivate()
  worker = await mountWorker(main, { host })
  const back = await worker.request('router.config.set', { provider: 'openai' })
  assert.equal(back.hasKey, true)
  assert.equal((await classify()).targetValue, 'floating')
  expectRequests([OPENAI + '/chat/completions', 'test-openai'])

  assert.equal((await worker.request('router.config.set', { apiKey: null })).hasKey, false)
  assert.equal((await classify()).reason, 'unavailable')
  expectRequests()
  assert.deepEqual(worker.refusals, [])
})

test('classifier keys are scoped to the canonical base URL and provider, even on a shared proxy', async () => {
  await mount()
  await worker.request('router.config.set', { provider: 'openai', model: MODEL, apiKey: 'test-default' })
  const teamA = 'https://proxy.invalid/team-a/v1'
  const teamB = 'https://proxy.invalid/team-b/v1'

  const custom = await worker.request('router.config.set', { baseUrl: 'https://PROXY.invalid:443/team-a/v1/' })
  assert.equal(custom.endpoint, teamA)
  assert.equal(custom.hasKey, false)
  assert.equal((await classify()).reason, 'unavailable')
  expectRequests()

  await worker.request('router.config.set', { apiKey: 'test-team-a' })
  assert.equal((await classify()).targetValue, 'floating')
  expectRequests([teamA + '/chat/completions', 'test-team-a'])

  assert.equal((await worker.request('router.config.set', { baseUrl: teamB })).hasKey, false)
  assert.equal((await classify()).reason, 'unavailable')
  expectRequests()
  await worker.request('router.config.set', { apiKey: 'test-team-b' })
  assert.equal((await classify()).targetValue, 'floating')
  expectRequests([teamB + '/chat/completions', 'test-team-b'])

  const switched = await worker.request('router.config.set', { provider: 'openrouter', baseUrl: teamA })
  assert.equal(switched.endpoint, teamA)
  assert.equal(switched.hasKey, false)
  assert.equal((await classify()).reason, 'unavailable')
  expectRequests()
  await assert.rejects(() => worker.request('router.config.clearKey', { section: 'router', provider: 'openai', endpoint: teamA }), /changed/)

  assert.equal((await worker.request('router.config.set', { provider: 'openai', baseUrl: teamA })).hasKey, true)
  assert.equal((await classify()).targetValue, 'floating')
  expectRequests([teamA + '/chat/completions', 'test-team-a'])
  const cleared = await worker.request('router.config.clearKey', { section: 'router', provider: 'openai', endpoint: teamA })
  assert.equal(cleared.hasKey, false)
  assert.equal((await classify()).reason, 'unavailable')
  expectRequests()

  assert.equal((await worker.request('router.config.set', { baseUrl: teamB })).hasKey, true)
  assert.equal((await worker.request('router.config.set', { baseUrl: 'https://API.OPENAI.COM:443/v1/' })).hasKey, true)
  assert.equal((await classify()).targetValue, 'floating')
  expectRequests([OPENAI + '/chat/completions', 'test-default'])
})

test('legacy keys for both sections are ignored until safely replaced or cleared', async () => {
  await mount({
    settings: {
      routerProvider: 'openai',
      routerModel: 'jev-1.14.0',
      routerBaseUrl: JEV,
      cleanupProvider: 'openai',
      cleanupModel: MODEL
    },
    secrets: { routerApiKey: 'test-legacy-router', cleanupApiKey: 'test-legacy-cleanup' }
  })
  const cfg = await worker.request('router.config.get')
  assert.equal(cfg.endpoint, OPENAI, 'old Jev defaults are ignored')
  assert.equal(cfg.model, '')
  assert.equal(cfg.hasLegacyKey, true)
  assert.equal(cfg.cleanupHasLegacyKey, true)
  assert.equal(cfg.hasKey, false)
  assert.equal(cfg.cleanupHasKey, false)
  assert.ok(!JSON.stringify(cfg).includes('test-legacy'))
  assert.equal((await classify()).reason, 'unavailable')
  expectRequests()

  const replaced = await worker.request('router.config.set', { provider: 'jev', baseUrl: '', apiKey: 'test-jev' })
  assert.equal(replaced.hasKey, true)
  assert.equal(replaced.hasLegacyKey, false)
  assert.equal(replaced.cleanupHasLegacyKey, true)
  assert.equal((await classify()).cleanedPrompt, PROMPT)
  expectRequests([JEV + '/v1/systemone', 'test-jev'])

  const cleared = await worker.request('router.config.clearKey', { section: 'cleanup', provider: 'openai', endpoint: OPENAI })
  assert.equal(cleared.hasKey, true)
  assert.equal(cleared.cleanupHasLegacyKey, false)
})

test('cleanup uses only its selected provider and URL; turning it off or clearing leaves routing intact', async () => {
  const host = await mount()
  const proxy = 'https://cleanup.invalid/v1'
  const jevCall: [string, string] = [JEV + '/v1/systemone', 'test-jev']
  const clean = await worker.request('router.config.set', {
    provider: 'jev', apiKey: 'test-jev', cleanupProvider: 'openai', cleanupModel: MODEL, cleanupApiKey: 'test-clean-default'
  })
  assert.equal(clean.cleanupKeySource, 'saved in plugin')
  assert.ok(!JSON.stringify(clean).includes('test-clean-default'))
  assert.equal((await classify()).cleanedPrompt, 'hello')
  expectRequests(jevCall, [OPENAI + '/chat/completions', 'test-clean-default'])

  // Settings edits made outside the panel do not invoke router.config.set or clear the cache.
  host.respond('settings.get', () => ({ settings: { ...host.data().settings, cleanupBaseUrl: proxy } }))
  assert.equal((await classify()).cleanedPrompt, PROMPT)
  expectRequests(jevCall)
  host.respond('settings.get', () => ({ settings: host.data().settings }))

  assert.equal((await worker.request('router.config.set', { cleanupBaseUrl: proxy })).cleanupHasKey, false)
  assert.equal((await classify()).cleanedPrompt, PROMPT)
  expectRequests(jevCall)
  await worker.request('router.config.set', { cleanupApiKey: 'test-clean-proxy' })
  assert.equal((await classify()).cleanedPrompt, 'hello')
  expectRequests(jevCall, [proxy + '/chat/completions', 'test-clean-proxy'])

  assert.equal((await worker.request('router.config.set', { cleanupProvider: 'openrouter' })).cleanupHasKey, false)
  assert.equal((await classify()).cleanedPrompt, PROMPT)
  expectRequests(jevCall)
  assert.equal((await worker.request('router.config.set', { cleanupProvider: 'off' })).cleanupHasKey, false)
  assert.equal((await worker.request('router.config.set', { cleanupProvider: 'openai' })).cleanupHasKey, true)

  const cleared = await worker.request('router.config.set', { cleanupProvider: 'off', cleanupApiKey: null })
  assert.equal(cleared.hasKey, true)
  const back = await worker.request('router.config.set', { cleanupProvider: 'openai' })
  assert.equal(back.cleanupHasKey, false)
  assert.equal((await classify()).cleanedPrompt, PROMPT)
  expectRequests(jevCall)
  assert.equal((await worker.request('router.config.set', { cleanupBaseUrl: '' })).cleanupHasKey, true)
})

test('LLM routing cleans in one call and cannot borrow a cleanup key for the same recipient', async () => {
  await mount()
  const cfg = await worker.request('router.config.set', {
    provider: 'openai', model: MODEL, cleanupProvider: 'openai', cleanupModel: MODEL, cleanupApiKey: 'test-cleanup'
  })
  assert.equal(cfg.cleanupHasKey, true)
  assert.equal(cfg.hasKey, false)
  assert.equal((await classify()).reason, 'unavailable')
  expectRequests()

  await worker.request('router.config.set', { apiKey: 'test-router' })
  assert.equal((await classify()).cleanedPrompt, 'hello')
  expectRequests([OPENAI + '/chat/completions', 'test-router'])
})

test('vendor environment keys are only used at the matching built-in endpoint', async () => {
  process.env.TYPESAFE_API_KEY = 'test-jev-env'
  process.env.OPENAI_API_KEY = 'test-openai-env'
  process.env.OPENROUTER_API_KEY = 'test-openrouter-env'
  await mount({ settings: { cleanupProvider: 'openai', cleanupModel: MODEL } })
  const cfg = await worker.request('router.config.get')
  assert.equal(cfg.keySource, 'environment')
  assert.equal(cfg.cleanupKeySource, 'environment')
  assert.equal((await classify()).cleanedPrompt, 'hello')
  expectRequests([JEV + '/v1/systemone', 'test-jev-env'], [OPENAI + '/chat/completions', 'test-openai-env'])

  await worker.request('router.config.set', { cleanupBaseUrl: 'https://custom.invalid/v1' })
  assert.equal((await classify()).cleanedPrompt, PROMPT)
  expectRequests([JEV + '/v1/systemone', 'test-jev-env'])
  const custom = await worker.request('router.config.set', { provider: 'openai', model: MODEL, baseUrl: 'http://api.openai.com/v1' })
  assert.equal(custom.hasKey, false)
  assert.equal((await classify()).reason, 'unavailable')
  expectRequests()

  const next = await worker.request('router.config.set', { provider: 'openrouter', baseUrl: '' })
  assert.equal(next.keySource, 'environment')
  assert.equal((await classify()).targetValue, 'floating')
  expectRequests([OPENROUTER + '/chat/completions', 'test-openrouter-env'])
})

test('generic environment keys require their own explicit provider and matching base URL', async () => {
  const routerBase = 'https://router-env.invalid/v1'
  const cleanupBase = 'https://cleanup-env.invalid/v1'
  process.env.ORCA_ROUTER_API_KEY = 'test-router-env'
  process.env.ORCA_CLEANUP_API_KEY = 'test-cleanup-env'
  await mount({ settings: { cleanupProvider: 'openai', cleanupModel: MODEL } })
  const unscoped = await worker.request('router.config.get')
  assert.equal(unscoped.hasKey, false)
  assert.equal(unscoped.cleanupHasKey, false)

  process.env.ORCA_ROUTER_PROVIDER = 'jev'
  process.env.ORCA_ROUTER_BASE_URL = routerBase
  process.env.ORCA_CLEANUP_PROVIDER = 'openai'
  process.env.ORCA_CLEANUP_BASE_URL = cleanupBase
  assert.equal((await classify()).cleanedPrompt, 'hello')
  expectRequests([routerBase + '/v1/systemone', 'test-router-env'], [cleanupBase + '/chat/completions', 'test-cleanup-env'])

  const newProvider = await worker.request('router.config.set', { provider: 'openai', model: MODEL })
  assert.equal(newProvider.endpoint, OPENAI)
  assert.equal(newProvider.hasKey, false)
  assert.equal((await classify()).reason, 'unavailable')
  expectRequests()

  const clearedOverride = await worker.request('router.config.set', { provider: 'jev', baseUrl: '', cleanupBaseUrl: routerBase })
  assert.equal(clearedOverride.endpoint, JEV)
  assert.equal(clearedOverride.hasKey, false)
  assert.equal(clearedOverride.cleanupHasKey, false)
  assert.equal((await classify()).reason, 'unavailable')
  expectRequests()

  process.env.ORCA_ROUTER_PROVIDER = 'openai'
  delete process.env.ORCA_CLEANUP_API_KEY
  const distinct = await worker.request('router.config.set', { apiKey: 'test-jev-saved' })
  assert.equal(distinct.cleanupHasKey, false, 'cleanup cannot borrow a generic router key even for the same recipient')
  assert.equal((await classify()).cleanedPrompt, PROMPT)
  expectRequests([JEV + '/v1/systemone', 'test-jev-saved'])
})

test('Ollama can route without credentials and does not borrow an unscoped key', async () => {
  process.env.ORCA_ROUTER_API_KEY = 'test-ignored'
  await mount({ secrets: { routerApiKey: 'test-legacy' } })
  const cfg = await worker.request('router.config.set', { provider: 'ollama', model: MODEL })
  assert.equal(cfg.hasKey, false)
  assert.equal(cfg.keySource, null)
  assert.equal((await classify()).targetValue, 'floating')
  expectRequests(['http://127.0.0.1:11434/v1/chat/completions', null])
})

test('invalid endpoint edits cannot save a key, and provider errors do not echo key contents', async () => {
  const host = await mount()
  for (const baseUrl of ['https://test-user:test-password@proxy.invalid/v1', 'https://proxy.invalid/v1?auth=test-query']) {
    await assert.rejects(
      () => worker.request('router.config.set', { provider: 'openai', model: MODEL, baseUrl, apiKey: 'test-invalid' }),
      /valid HTTP\(S\) base URL/
    )
  }
  assert.deepEqual(host.data().secrets, {})
  await worker.request('router.config.set', { provider: 'openai', model: MODEL, apiKey: 'test-private-key' })
  response = () => Response.json({ error: 'rejected test-private-key' }, { status: 401 })
  const out = await classify()
  assert.equal(out.reason, 'unavailable')
  assert.equal(out.detail, 'HTTP 401')
  expectRequests([OPENAI + '/chat/completions', 'test-private-key'], [OPENAI + '/chat/completions', 'test-private-key'])

  response = () => Response.json({
    choices: [{ message: { content: JSON.stringify({ target: 'floating', confidence: 0.95, cleanedPrompt: 'say hello to test-private-key' }) } }]
  })
  assert.equal((await classify()).cleanedPrompt, PROMPT)
  expectRequests([OPENAI + '/chat/completions', 'test-private-key'])
})

test('the panel drops credential drafts and readiness when either recipient changes', async () => {
  await mount()
  await worker.request('router.config.set', {
    provider: 'jev', apiKey: 'test-panel-router',
    cleanupProvider: 'openai', cleanupModel: MODEL, cleanupApiKey: 'test-panel-cleanup'
  })

  // Run the HTML panel's controls with a minimal DOM and the real request handlers.
  class Element {
    value = ''
    textContent = ''
    hidden = false
    private active = false
    private listeners = new Map<string, ((event: { target: Element }) => void)[]>()
    readonly classList = {
      toggle: (name: string, on: boolean) => { if (name === 'active') this.active = on },
      contains: (name: string) => name === 'active' && this.active
    }

    constructor(readonly dataset: { value?: string } = {}) {}
    setAttribute() {}
    closest() { return this }
    addEventListener(name: string, listener: (event: { target: Element }) => void) {
      const listeners = this.listeners.get(name) || []
      listeners.push(listener)
      this.listeners.set(name, listeners)
    }
    emit(name: string, target: Element = this) {
      for (const listener of this.listeners.get(name) || []) listener({ target })
    }
  }
  const elements = new Map<string, Element>()
  const element = (id: string) => {
    if (!elements.has(id)) elements.set(id, new Element())
    return elements.get(id)!
  }
  const segments = {
    router: ['jev', 'openai', 'openrouter', 'ollama', 'off'].map((value) => new Element({ value })),
    cleanup: ['openai', 'openrouter', 'ollama'].map((value) => new Element({ value }))
  }
  const fields = ['routerModel', 'routerBase', 'routerKey', 'routerThreshold', 'routerTimeout', 'cleanupModel', 'cleanupBase', 'cleanupKey']
  const context = createContext({
    document: {
      getElementById: element,
      addEventListener() {},
      querySelector: (selector: string) => selector.includes('routerProviderSeg')
        ? segments.router.find((button) => button.classList.contains('active'))
        : segments.cleanup.find((button) => button.classList.contains('active')),
      querySelectorAll: (selector: string) => {
        if (selector === '#routerProviderSeg .segOpt') return segments.router
        if (selector === '#cleanupProviderSeg .segOpt') return segments.cleanup
        if (selector.startsWith('#classifierDetails input')) return fields.map((field) => element(field + 'Input'))
        return []
      }
    },
    setInterval() {},
    orca: {
      plugin: {
        request: async (name: string, input: RoutingConfigInput) => {
          if (name === 'router.config.get') return worker.request(name)
          assert.equal(name, 'router.config.set')
          return worker.request('router.config.set', input)
        }
      }
    }
  })
  const html = await readFile(new URL('../panel/index.html', import.meta.url), 'utf-8')
  const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1]
  assert.ok(script)
  const startup = script.lastIndexOf(';(async () => {')
  assert.ok(startup > 0)
  await runInContext(script.slice(0, startup) + '\nbind(); loadRouterConfig()', context)

  const select = (section: 'router' | 'cleanup', provider: string) =>
    element(section + 'ProviderSeg').emit('click', segments[section].find((button) => button.dataset.value === provider))
  assert.equal(element('routerStatePill').textContent, 'Ready')
  assert.match(element('cleanupHint').textContent, /Ready$/)
  element('routerKeyInput').value = 'test-unsubmitted-router'
  element('cleanupKeyInput').value = 'test-unsubmitted-cleanup'
  select('router', 'openai')
  assert.equal(element('routerStatePill').textContent, 'Save to check')
  assert.equal(element('routerClearKeyBtn').hidden, true)
  assert.equal(element('routerKeyInput').value, '')
  assert.equal(element('cleanupKeyInput').value, '')
  await runInContext('saveRouterConfig()', context)
  assert.equal(element('routerStatePill').textContent, 'No key')

  select('router', 'jev')
  element('cleanupKeyInput').value = 'test-unsubmitted-cleanup'
  select('cleanup', 'openrouter')
  assert.equal(element('cleanupKeyInput').value, '')
  assert.match(element('cleanupHint').textContent, /Save to check$/)
  select('cleanup', 'openai')
  assert.match(element('cleanupHint').textContent, /Ready$/)
  element('cleanupKeyInput').value = 'test-unsubmitted-cleanup'
  element('cleanupBaseInput').value = 'https://panel-test.invalid/v1'
  element('cleanupBaseInput').emit('input')
  assert.equal(element('cleanupKeyInput').value, '')
  assert.equal(element('cleanupClearKeyBtn').hidden, true)
  assert.match(element('cleanupHint').textContent, /Save to check$/)
  await runInContext('saveRouterConfig()', context)
  assert.equal(element('routerStatePill').textContent, 'Ready')
  assert.match(element('cleanupHint').textContent, /No key$/)
})
