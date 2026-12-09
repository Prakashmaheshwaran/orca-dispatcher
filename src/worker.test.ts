// Runs src/worker.ts's activate(orca) with the orca object Orca passes, over a mock host.
// Catalog reads shell out to the real Orca CLI on this machine; the Jev call is stubbed.
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker'

test('reads live catalogs and routes via a stubbed Jev', async () => {
  const originalFetch = globalThis.fetch
  const originalProvider = process.env.ORCA_ROUTER_PROVIDER
  const originalKey = process.env.TYPESAFE_API_KEY
  ;(globalThis as any).fetch = async (url: string, init?: any) => {
    const body = JSON.parse(String(init?.body || '{}'))
    const criteria = (body.questions?.route?.criteria || {}) as Record<string, string>
    const pocket = Object.keys(criteria).find((k) => k.startsWith('bot:') && criteria[k].includes('Pocket Log'))
    const choice = pocket || Object.keys(criteria)[0]
    return new Response(
      JSON.stringify({
        model: 'jev-1.14.0',
        answers: { route: { type: 'choice', choice, confidence: 0.93, probabilities: { [choice]: 0.93 } } },
        usage: { input_tokens: 800, output_tokens: 0 }
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    )
  }
  process.env.TYPESAFE_API_KEY = 'test-key'
  delete process.env.ORCA_ROUTER_PROVIDER
  try {
    const worker = await mountWorker(main, { host: mockHost({}) })

    const targets: any = await worker.request('targets.get')
    assert.ok(targets.projects.some((p: any) => p.displayName === 'handshook'))
    assert.ok(targets.bots.some((b: any) => b.name === 'Mr. Eggbot' && b.avatarCode))

    const agents: any = await worker.request('agents.get')
    assert.ok(agents.agents.some((a: any) => a.id === 'opencode'))

    const routed: any = await worker.request('route.classify', { text: 'log my lunch please' })
    assert.ok(String(routed.targetValue || '').startsWith('bot:'))
    assert.equal(routed.confidence, 0.93)

    process.env.ORCA_ROUTER_PROVIDER = 'off'
    const off: any = await worker.request('route.classify', { text: 'log my lunch please' })
    assert.equal(off.targetValue, null)
    assert.equal(off.reason, 'off')
    delete process.env.ORCA_ROUTER_PROVIDER

    await assert.rejects(
      () => worker.request('dispatch.send', { mode: 'bot', botId: 'no-such-bot', prompt: 'hi' }),
      /unknown bot/
    )
    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    ;(globalThis as any).fetch = originalFetch
    if (originalProvider === undefined) delete process.env.ORCA_ROUTER_PROVIDER
    else process.env.ORCA_ROUTER_PROVIDER = originalProvider
    if (originalKey === undefined) delete process.env.TYPESAFE_API_KEY
    else process.env.TYPESAFE_API_KEY = originalKey
  }
})
