import { readFile } from 'node:fs/promises'
import { test, type TestContext } from 'node:test'
import { assert, mockHost, mountWorker } from 'orca/testing'
import type { JsonValue } from 'orca/worker'
import { mockOrcaCli } from './test/cli-fixture'
import { mountPanel } from './test/panel-fixture'
import * as main from './worker'

const JEV = 'https://api.typesafe.ai'
const PROMPT = 'Plan a fixture exercise'
const TUNING_ENV = {
  ORCA_ROUTER_MODEL: 'fixture-env-model',
  ORCA_ROUTER_MIN_CONFIDENCE: '0.95',
  ORCA_ROUTER_TIMEOUT_SEC: '8'
}
const OLD_ROUTER_DEFAULTS = {
  routerProvider: 'jev',
  routerModel: 'jev-1.14.0',
  routerMinConfidence: 0.6,
  routerTimeoutSec: 2.5
}
type Setting = { key: string; default?: JsonValue; type: string; enum?: JsonValue[]; minimum?: number; maximum?: number }

async function mount(t: TestContext, environment: Record<string, string> = {}, initialSettings: Record<string, JsonValue> = {}, secrets: Record<string, string> = {}) {
  const envKeys = new Set([
    ...Object.keys(process.env).filter((key) => /^ORCA_(ROUTER|CLEANUP)_/.test(key)),
    'TYPESAFE_API_KEY', 'OPENAI_API_KEY', 'OPENROUTER_API_KEY', ...Object.keys(environment)
  ])
  const originalEnv = [...envKeys].map((key) => [key, process.env[key]] as const)
  for (const key of envKeys) delete process.env[key]
  Object.assign(process.env, environment)
  t.after(() => {
    for (const [key, value] of originalEnv) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })

  const cli = mockOrcaCli(t, {
    'repo list': { repos: [] },
    'project list': { projects: [] },
    'bot list': { bots: [] },
    'agent installed': { agents: [{ id: 'fixture-agent', default: true }] },
    'agent models': { models: [] },
    'agent launch': { worktreeId: 'global-floating-terminal', outcome: { kind: 'terminal', handle: 'term_fixture' } },
    'terminal list': { terminals: [] }
  })
  const observedTimers = t.mock.method(globalThis, 'setTimeout')
  const requests: { url: string; auth: string | null; model: string; timeoutMs: number }[] = []
  t.mock.method(globalThis, 'fetch', async (url: RequestInfo | URL, init?: RequestInit) => {
    assert.equal(init?.redirect, 'error')
    requests.push({
      url: String(url),
      auth: new Headers(init?.headers).get('Authorization'),
      model: JSON.parse(String(init?.body)).model,
      timeoutMs: observedTimers.mock.calls.at(-1)!.arguments[1] as number
    })
    return Response.json({ answers: { route: { choice: 'floating', confidence: 0.8 } } })
  })

  const manifest = JSON.parse(await readFile(new URL('../orca-plugin.json', import.meta.url), 'utf8'))
  const declarations: Setting[] = manifest.contributes.settings
  const defaults = Object.fromEntries(declarations.filter((field) => 'default' in field).map((field) => [field.key, field.default]))
  const saved = { ...initialSettings }
  function writeSetting(key: string, value: JsonValue) {
    const field = declarations.find((declaration) => declaration.key === key)
    assert.ok(field, 'undeclared setting: ' + key)
    assert.equal(typeof value, field.type)
    if (field.enum) assert.ok(field.enum.includes(value), 'invalid selection: ' + value)
    if (typeof value === 'number') {
      assert.ok(Number.isFinite(value))
      assert.ok(value >= (field.minimum ?? -Infinity) && value <= (field.maximum ?? Infinity))
    }
    saved[key] = value
  }
  const host = mockHost({
    secrets,
    results: {
      // The real SDK host merges defaults at read time and stores only actual writes.
      'settings.get': () => ({ settings: { ...defaults, ...saved } }),
      'settings.set': ({ key, value }: { key: string; value: JsonValue }) => {
        writeSetting(key, value)
        return { ok: true }
      }
    }
  })
  const worker = await mountWorker(main, { host })
  t.after(() => worker.deactivate())
  return {
    host, cli, requests, saved, worker,
    config: () => worker.request('router.config.get'),
    classify: (text = PROMPT) => worker.request('route.classify', { text }),
    setInNativeSettings(key: string, value: JsonValue) {
      // Native fields are committed directly to host settings; clearing deletes the override.
      if (value === null) delete saved[key]
      else writeSetting(key, value)
    }
  }
}

test('fresh Auto route honors environment opt-out with manifest defaults and both providers keyed', async (t) => {
  const fixture = await mount(t, {
    ...TUNING_ENV, ORCA_ROUTER_PROVIDER: 'off', TYPESAFE_API_KEY: 'fixture-jev', OPENAI_API_KEY: 'fixture-cleanup'
  }, { cleanupProvider: 'openai', cleanupModel: 'fixture-cleanup-model' })
  const panel = await mountPanel(fixture.worker)
  await panel.settle()
  panel.element('modeAutoBtn').emit('click')
  panel.type(PROMPT)
  panel.runTimers()
  await panel.settle()
  assert.ok(panel.requests.some(({ name }) => name === 'route.classify'))
  assert.deepEqual(fixture.requests, [])
  const { provider, model, threshold, timeoutSec, hasKey } = await fixture.config()
  assert.deepEqual({ provider, model, threshold, timeoutSec, hasKey },
    { provider: 'off', model: 'fixture-env-model', threshold: 0.95, timeoutSec: 8, hasKey: false })
  assert.equal(panel.element('routerSummary').textContent, 'Environment · Off')
  assert.equal(panel.element('routerTestBtn').disabled, true)
  assert.equal((await fixture.classify()).reason, 'off')
  panel.dispatch.emit('click')
  await panel.settle()
  assert.equal(panel.submissions()[0]?.mode, 'floating')
  assert.equal(fixture.cli.find(([group, command]) => group === 'agent' && command === 'launch')?.includes(PROMPT), true)
  assert.deepEqual(fixture.requests, [])
})

test('native Settings can save even former default values, then restore environment inheritance', async (t) => {
  const fixture = await mount(t, { ...TUNING_ENV, ORCA_ROUTER_PROVIDER: 'off', TYPESAFE_API_KEY: 'fixture-jev' })
  const panel = await mountPanel(fixture.worker)
  await panel.settle()
  for (const [key, value] of Object.entries(OLD_ROUTER_DEFAULTS)) {
    fixture.setInNativeSettings(key, value)
    panel.settingsChanged(key)
  }
  await panel.settle()
  assert.equal(panel.element('routerTestBtn').disabled, false)
  assert.equal(panel.element('routerThresholdInput').value, '0.6')
  assert.equal(panel.element('routerTimeoutInput').value, '2.5')
  assert.equal((await fixture.classify()).targetValue, 'floating')
  assert.deepEqual(fixture.requests.splice(0), [
    { url: JEV + '/v1/systemone', auth: 'Bearer fixture-jev', model: 'jev-1.14.0', timeoutMs: 2500 }
  ])

  fixture.setInNativeSettings('routerProvider', 'inherit')
  for (const key of ['routerModel', 'routerMinConfidence', 'routerTimeoutSec']) fixture.setInNativeSettings(key, null)
  panel.settingsChanged('routerProvider')
  await panel.settle()
  assert.equal(panel.element('routerTestBtn').disabled, true)
  assert.equal(panel.element('routerThresholdInput').value, '0.95')
  assert.equal(panel.element('routerTimeoutInput').value, '8')
  assert.equal((await fixture.classify()).reason, 'off')
  assert.deepEqual(fixture.requests, [])
})

test('unset routing preferences use documented defaults', async (t) => {
  const fresh = await mount(t)
  const { provider, model, threshold, timeoutSec, cleanupProvider } = await fresh.config()
  assert.deepEqual({ provider, model, threshold, timeoutSec, cleanupProvider },
    { provider: 'jev', model: 'jev-1.14.0', threshold: 0.6, timeoutSec: 2.5, cleanupProvider: 'off' })
  assert.deepEqual(fresh.saved, {})
  assert.deepEqual(fresh.requests, [])
})

test('partially configured older installs inherit opt-out and retain saved choices without rebinding old keys', async (t) => {
  const saved = { routerModel: 'jev-1.14.0', routerMinConfidence: 0.6 }
  const secrets = { routerApiKey: 'fixture-legacy-key' }
  const fixture = await mount(t, { ...TUNING_ENV, ORCA_ROUTER_PROVIDER: 'off' }, saved, secrets)
  const { provider, threshold, timeoutSec } = await fixture.config()
  assert.deepEqual({ provider, threshold, timeoutSec }, { provider: 'off', threshold: 0.6, timeoutSec: 8 })
  assert.equal((await fixture.classify()).reason, 'off')

  process.env.ORCA_ROUTER_PROVIDER = 'jev'
  fixture.setInNativeSettings('routerProvider', 'off')
  assert.equal((await fixture.classify()).reason, 'off')
  fixture.setInNativeSettings('routerProvider', 'jev')
  assert.equal((await fixture.config()).model, saved.routerModel)
  assert.equal((await fixture.classify()).reason, 'unavailable')
  assert.deepEqual(fixture.requests, [])
  assert.deepEqual(fixture.saved, { ...saved, routerProvider: 'jev' })
  assert.deepEqual(fixture.host.data().secrets, secrets)
})

test('panel Save and Test keep untouched environment values live and scope keys to the displayed endpoint', async (t) => {
  const base = 'https://h16-router.invalid'
  const fixture = await mount(t, {
    ...TUNING_ENV, ORCA_ROUTER_PROVIDER: 'jev', ORCA_ROUTER_BASE_URL: base, ORCA_ROUTER_API_KEY: 'fixture-env-key'
  })
  const panel = await mountPanel(fixture.worker)
  await panel.settle()
  const click = async (id: string) => { panel.element(id).emit('click'); await panel.settle() }
  const edit = (id: string, value: string) => {
    panel.element(id).value = value
    panel.element(id).emit('input')
  }
  const routerWrites = () => Object.fromEntries(Object.entries(fixture.saved).filter(([key]) => key.startsWith('router')))

  await click('routerTestBtn')
  assert.match(panel.element('routerStatus').textContent, /below the confidence threshold/)
  assert.deepEqual(routerWrites(), {})
  assert.deepEqual(fixture.requests.splice(0), [
    { url: base + '/v1/systemone', auth: 'Bearer fixture-env-key', model: 'fixture-env-model', timeoutMs: 8000 }
  ])

  edit('routerThresholdInput', '0.6')
  edit('routerTimeoutInput', '2.5')
  edit('routerKeyInput', 'fixture-saved-key')
  await click('routerTestBtn')
  assert.match(panel.element('routerStatus').textContent, /^Works/)
  assert.deepEqual(routerWrites(), { routerMinConfidence: 0.6, routerTimeoutSec: 2.5 })
  assert.deepEqual(fixture.requests.splice(0), [
    { url: base + '/v1/systemone', auth: 'Bearer fixture-saved-key', model: 'fixture-env-model', timeoutMs: 2500 }
  ])

  edit('routerKeyInput', 'fixture-stale-key')
  fixture.setInNativeSettings('routerBaseUrl', 'https://different.invalid')
  panel.settingsChanged('routerBaseUrl')
  await panel.settle()
  await click('routerSaveBtn')
  assert.match(panel.element('routerStatus').textContent, /provider or base URL changed/)
  assert.deepEqual(Object.values(fixture.host.data().secrets), ['fixture-saved-key'])
  assert.equal((await fixture.classify()).reason, 'unavailable')

  panel.chooseProvider('router', 'off')
  await click('routerSaveBtn')
  assert.equal(fixture.saved.routerProvider, 'off')
  assert.equal((await fixture.classify()).reason, 'off')
  assert.deepEqual(fixture.requests, [])

  fixture.setInNativeSettings('routerBaseUrl', null)
  panel.settingsChanged('routerBaseUrl')
  await panel.settle()
  panel.chooseProvider('router', 'inherit')
  await click('routerSaveBtn')
  assert.equal(fixture.saved.routerProvider, 'inherit')
  assert.equal((await fixture.classify()).targetValue, 'floating')
  assert.deepEqual(fixture.requests, [
    { url: base + '/v1/systemone', auth: 'Bearer fixture-saved-key', model: 'fixture-env-model', timeoutMs: 2500 }
  ])
})
