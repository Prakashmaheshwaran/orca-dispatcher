// Runs src/worker.ts's activate(orca) with the orca object Orca passes, over a mock host.
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker'

test('proxies panel requests to the local dispatch server', async () => {
  const calls: { url: string; method: string }[] = []
  const original = globalThis.fetch
  ;(globalThis as any).fetch = async (url: string, init?: any) => {
    calls.push({ url: String(url), method: init?.method || 'GET' })
    const body =
      String(url).endsWith('/api/jobs')
        ? { jobs: [] }
        : String(url).endsWith('/api/dispatch')
          ? { job: { id: 'j1' } }
          : {}
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  try {
    const worker = await mountWorker(main, { host: mockHost({}) })
    assert.deepEqual(await worker.request('jobs.get'), { jobs: [] })
    assert.deepEqual(await worker.request('dispatch.send', { mode: 'bot', botId: 'b1', prompt: 'hi' }), {
      job: { id: 'j1' }
    })
    assert.deepEqual(await worker.request('route.classify', { text: 'hi' }), {})
    assert.deepEqual(calls, [
      { url: 'http://127.0.0.1:4789/api/jobs', method: 'GET' },
      { url: 'http://127.0.0.1:4789/api/dispatch', method: 'POST' },
      { url: 'http://127.0.0.1:4789/api/route', method: 'POST' }
    ])
    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    ;(globalThis as any).fetch = original
  }
})
