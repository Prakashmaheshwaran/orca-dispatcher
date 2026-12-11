import { createHash } from 'node:crypto'
import type { JsonValue, OrcaWorkerApi } from 'orca/worker'
import type { RoutingConfigInput, RoutingConfigSummary, RoutingKeySource, RoutingSection } from './protocol'

const PROVIDERS: Record<string, { base: string; envKey?: string }> = {
  jev: { base: 'https://api.typesafe.ai', envKey: 'TYPESAFE_API_KEY' },
  openai: { base: 'https://api.openai.com/v1', envKey: 'OPENAI_API_KEY' },
  openrouter: { base: 'https://openrouter.ai/api/v1', envKey: 'OPENROUTER_API_KEY' },
  ollama: { base: 'http://127.0.0.1:11434/v1' }
}
const JEV_MODEL = 'jev-1.14.0'
const INHERIT_PROVIDER = 'inherit'
const SECTIONS = {
  router: { label: 'classifier', env: 'ORCA_ROUTER', defaultProvider: 'jev', providers: ['jev', 'openai', 'openrouter', 'ollama', 'off'] },
  cleanup: { label: 'cleanup', env: 'ORCA_CLEANUP', defaultProvider: 'off', providers: ['openai', 'openrouter', 'ollama', 'off'] }
}
type Settings = Record<string, JsonValue>
type Recipient = { provider: string; endpoint: string | null }
export type ModelConfig = Recipient & {
  providerPreference: string
  model: string
  baseUrl: string
  key: string
  keySource: RoutingKeySource | null
  hasLegacyKey: boolean
}

function text(value: JsonValue | undefined): string {
  return typeof value === 'string' ? value.trim() : ''
}

/** The same canonical base URL is used for the credential lookup and the HTTP request. */
function endpointFor(provider: string, baseUrl: string): string | null {
  const base = baseUrl || PROVIDERS[provider]?.base
  if (provider === 'off' || !base || !/^https?:\/\//i.test(base) || /[\s\\?#]/.test(base)) return null
  try {
    const url = new URL(base)
    if (url.username || url.password) return null
    return url.origin + url.pathname.replace(/\/+$/, '')
  } catch {
    return null
  }
}

function targetConfig(settings: Settings, section: RoutingSection) {
  const { env, defaultProvider, providers } = SECTIONS[section]
  const envProvider = text(process.env[env + '_PROVIDER']).toLowerCase()
  const fallbackProvider = envProvider || defaultProvider
  const selected = text(settings[section + 'Provider']).toLowerCase()
  const providerPreference = providers.includes(selected) ? selected : INHERIT_PROVIDER
  const inheritedProvider = providers.includes(fallbackProvider) ? fallbackProvider : 'off'
  const provider = providerPreference === INHERIT_PROVIDER ? inheritedProvider : providerPreference
  const envBaseUrl = text(process.env[env + '_BASE_URL'])
  const savedBaseUrl = settings[section + 'BaseUrl']
  let baseUrl = typeof savedBaseUrl === 'string' ? savedBaseUrl.trim() : provider === fallbackProvider ? envBaseUrl : ''
  let model = text(settings[section + 'Model']) || text(process.env[env + '_MODEL']) || (provider === 'jev' ? JEV_MODEL : '')

  // Older panels saved Jev's prefilled model and URL even after switching providers.
  if (section === 'router' && provider !== 'jev' && model === JEV_MODEL) {
    model = ''
    if (baseUrl === PROVIDERS.jev.base) baseUrl = ''
  }
  return { providerPreference, provider, model, baseUrl, endpoint: endpointFor(provider, baseUrl) }
}

function envKeyFor(target: Recipient, section: RoutingSection): string {
  const { provider, endpoint } = target
  if (!endpoint) return ''
  const namedKey = PROVIDERS[provider]?.envKey
  const vendorKey = namedKey && endpoint === PROVIDERS[provider].base ? text(process.env[namedKey]) : ''

  // A generic variable is scoped by its own environment profile, never by the UI selection.
  const { env } = SECTIONS[section]
  const envProvider = text(process.env[env + '_PROVIDER']).toLowerCase()
  const genericKey = provider === envProvider && endpoint === endpointFor(envProvider, text(process.env[env + '_BASE_URL']))
    ? text(process.env[env + '_API_KEY'])
    : ''
  return section === 'router' ? vendorKey || genericKey : genericKey || vendorKey
}

function scopedSecretName(section: RoutingSection, { provider, endpoint }: Recipient): string | null {
  if (!endpoint) return null
  const scope = createHash('sha256').update(JSON.stringify([provider, endpoint])).digest('hex')
  return `${section}ApiKey.v1.${scope}`
}

async function readSecret(orca: OrcaWorkerApi, name: string | null): Promise<string> {
  if (!name) return ''
  try {
    return text(await orca.secrets.get(name))
  } catch {
    return ''
  }
}

async function modelConfig(orca: OrcaWorkerApi, settings: Settings, section: RoutingSection): Promise<ModelConfig> {
  const target = targetConfig(settings, section)
  const saved = await readSecret(orca, scopedSecretName(section, target))
  const envKey = saved ? '' : envKeyFor(target, section)
  // The old slot has no recipient metadata. Only its presence is useful.
  const hasLegacyKey = !!(await readSecret(orca, section + 'ApiKey'))
  return { ...target, key: saved || envKey, keySource: saved ? 'saved in plugin' : envKey ? 'environment' : null, hasLegacyKey }
}

function numberWithin(value: number, minimum: number, maximum: number, fallback: number): number {
  return Number.isFinite(value) ? Math.min(maximum, Math.max(minimum, value)) : fallback
}

export async function loadRoutingConfig(orca: OrcaWorkerApi) {
  const settings = await orca.settings.get()
  const [router, cleanup] = await Promise.all([
    modelConfig(orca, settings, 'router'),
    modelConfig(orca, settings, 'cleanup')
  ])
  // These manifest entries have no defaults: any numbers returned by the host were saved.
  const threshold = typeof settings.routerMinConfidence === 'number' ? settings.routerMinConfidence : Number.parseFloat(process.env.ORCA_ROUTER_MIN_CONFIDENCE || '')
  const timeout = typeof settings.routerTimeoutSec === 'number' ? settings.routerTimeoutSec : Number.parseFloat(process.env.ORCA_ROUTER_TIMEOUT_SEC || '')
  return { router, cleanup, threshold: numberWithin(threshold, 0, 1, 0.6), timeoutMs: numberWithin(timeout, 0.5, 10, 2.5) * 1000 }
}

export async function routingSummary(orca: OrcaWorkerApi): Promise<RoutingConfigSummary> {
  const { router, cleanup, threshold, timeoutMs } = await loadRoutingConfig(orca)
  return {
    providerPreference: router.providerPreference,
    provider: router.provider,
    model: router.model,
    baseUrl: router.baseUrl,
    endpoint: router.endpoint,
    threshold,
    timeoutSec: timeoutMs / 1000,
    hasKey: !!router.key,
    keySource: router.keySource,
    hasLegacyKey: router.hasLegacyKey,
    cleanupProvider: cleanup.provider,
    cleanupModel: cleanup.model,
    cleanupBaseUrl: cleanup.baseUrl,
    cleanupEndpoint: cleanup.endpoint,
    cleanupHasKey: !!cleanup.key,
    cleanupKeySource: cleanup.keySource,
    cleanupHasLegacyKey: cleanup.hasLegacyKey
  }
}

async function changeKey(orca: OrcaWorkerApi, section: RoutingSection, target: Recipient, key: string | null) {
  const name = scopedSecretName(section, target)
  const legacyName = section + 'ApiKey'
  try {
    if (key === null) {
      if (name) await orca.secrets.delete(name)
      await orca.secrets.delete(legacyName)
    } else if (name) {
      await orca.secrets.set(name, key)
      if (await readSecret(orca, legacyName)) await orca.secrets.delete(legacyName)
    }
  } catch {
    throw new Error(`Could not ${key === null ? 'clear' : 'save'} the ${SECTIONS[section].label} key in encrypted storage.`)
  }
}

export async function saveRoutingConfig(orca: OrcaWorkerApi, input: RoutingConfigInput = {}) {
  const settings = await orca.settings.get()
  const patch: Settings = {}
  const keys: { section: RoutingSection; target: Recipient; key: string | null }[] = []
  const edits = [
    { section: 'router', provider: input.provider, model: input.model, baseUrl: input.baseUrl, apiKey: input.apiKey },
    { section: 'cleanup', provider: input.cleanupProvider, model: input.cleanupModel, baseUrl: input.cleanupBaseUrl, apiKey: input.cleanupApiKey }
  ] as const
  for (const { section, provider, model, baseUrl, apiKey } of edits) {
    const { providers, label } = SECTIONS[section]
    if (provider !== undefined) {
      const inheritRouter = section === 'router' && provider === INHERIT_PROVIDER
      if (!inheritRouter && !providers.includes(provider)) throw new Error(`Unknown ${label} provider.`)
      patch[section + 'Provider'] = provider
    }
    if (model !== undefined) patch[section + 'Model'] = String(model).slice(0, 120)
    if (baseUrl !== undefined) patch[section + 'BaseUrl'] = String(baseUrl).trim()

    // Bind to the submitted settings snapshot before any asynchronous writes.
    const target = targetConfig({ ...settings, ...patch }, section)
    const key = apiKey === null ? null : text(apiKey)
    if (key && target.provider === 'off') throw new Error(`Select a ${label} provider before saving an API key.`)
    if ((key || baseUrl !== undefined) && target.provider !== 'off') {
      const specifiedEndpoint = endpointFor(target.provider, baseUrl === undefined ? target.baseUrl : String(baseUrl).trim())
      if (!specifiedEndpoint) throw new Error(`Enter a valid HTTP(S) base URL for ${label}, without credentials, query, or fragment.`)
      if (specifiedEndpoint !== target.endpoint) throw new Error(`Choose a model for the selected ${label} provider before saving this base URL.`)
    }
    const expected = section === 'router' ? input.apiKeyRecipient : undefined
    if (key && expected && (target.provider !== expected.provider ||
      target.endpoint !== endpointFor(expected.provider, text(expected.baseUrl)))) {
      throw new Error('The classifier provider or base URL changed. Reload settings before saving the key.')
    }
    if (key || key === null) {
      keys.push({ section, target: target.provider === 'off' ? targetConfig(settings, section) : target, key })
    }
  }
  if (input.threshold !== undefined) {
    const threshold = Number.parseFloat(String(input.threshold))
    if (!Number.isFinite(threshold)) throw new Error('threshold must be a number')
    patch.routerMinConfidence = numberWithin(threshold, 0, 1, 0.6)
  }
  if (input.timeoutSec !== undefined) {
    const timeout = Number.parseFloat(String(input.timeoutSec))
    if (!Number.isFinite(timeout)) throw new Error('timeoutSec must be a number')
    patch.routerTimeoutSec = numberWithin(timeout, 0.5, 10, 2.5)
  }
  for (const [name, value] of Object.entries(patch)) await orca.settings.set(name, value)
  for (const { section, target, key } of keys) await changeKey(orca, section, target, key)
  return routingSummary(orca)
}

export async function clearRoutingKey(orca: OrcaWorkerApi, section: RoutingSection, selected: Recipient) {
  if (section !== 'router' && section !== 'cleanup') throw new Error('Unknown key section.')
  const target = targetConfig(await orca.settings.get(), section)
  if (target.provider !== selected.provider || target.endpoint !== selected.endpoint) {
    throw new Error('The provider or base URL changed. Reload settings before clearing the key.')
  }
  await changeKey(orca, section, target, null)
  return routingSummary(orca)
}
