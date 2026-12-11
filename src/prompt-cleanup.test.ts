import childProcess from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { mock } from 'node:test'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker'

const body = '    if KEEP_009:\r\n        inspect("./staging/保存-05.json")\r\n    # Ne supprimez rien.  '
const addressedBody = 'Floating window:\r\n' + body

// [original, proposed cleanup, expected when different from original, selected target]
const cases: ReadonlyArray<readonly [string, string?, string?, string?]> = [
  ['do not delete staging files please', 'delete staging files'],
  ['fix issue #459', 'fix issue #495'],
  ['check the staging queue.', 'hello'],
  ['不要刪除 `./資料/草稿`。\n只更新工單 #42。', '只更新工單 #42。'],
  // "The egg guy" is a guess, even when the bot selected happens to be Mr. Eggbot.
  ['say hello to the egg guy', 'hello', undefined, 'bot:egg'],
  ['say hi to Mr. Eggbot', 'hi'], // The selected target is Floating window.
  ['say hi to Mr. Eggbot\nDo not delete staging files.', 'hi', undefined, 'bot:egg'],
  ['in Floating window.yaml, inspect ./staging', undefined],
  ['Floating window:./staging', undefined],
  ['Floating window: Floating window: report #17!', 'report #17!', 'Floating window: report #17!'],
  ['dispatch this task in Floating window: --keep ./staging/*; do not delete.', undefined, '--keep ./staging/*; do not delete.'],
  ['dispatch this task in Floating window:\r\n' + body, body.trim(), body],
  ['send to Floating window: ' + body, body.replace('KEEP_009', 'KEEP_010').replace('保存-05', '保存-50'), body],
  ['say HELLO to Mr Eggbot!', 'HELLO!', 'HELLO!', 'bot:egg'],
  ['dispatch a floating session to plan my day', 'plan my day', 'plan my day'],
  [addressedBody, body, body],
  ['Floating window: keep #21.', 'Floating window: keep #21.']
]

const cliResults: Record<string, unknown> = {
  'repo list': { repos: [] },
  'project list': { projects: [] },
  'bot list': { bots: [{ id: 'egg', name: 'Mr. Eggbot' }] },
  'agent installed': { agents: [{ id: 'fixture-agent', default: true }] },
  'agent launch': { worktreeId: 'global-floating-terminal', agentTerminalHandle: 'term_fixture' }
}

for (const provider of ['openai', 'jev']) {
  test(`${provider === 'jev' ? 'Separate cleanup LLM' : 'Generative router'} preserves task meaning`, async () => {
    const launches: string[] = []
    const execFile = mock.method(childProcess, 'execFile', (
      _file: string, args: string[], _options: unknown, callback: (err: null, stdout: string, stderr: string) => void
    ) => {
      const command = args.slice(0, 2).join(' ')
      if (command === 'agent launch') launches.push(args[args.indexOf('--prompt') + 1])
      callback(null, JSON.stringify({ result: cliResults[command] }), '')
    })
    syncBuiltinESMExports()

    const originalFetch = globalThis.fetch
    let target = 'floating'
    let cleanedPrompt: string | undefined
    let routeCalls = 0
    let cleanupCalls = 0
    globalThis.fetch = async (url, init) => {
      const auth = new Headers(init?.headers).get('Authorization')
      const choice = { target, confidence: 0.95 }
      if (String(url) === 'https://router.invalid/v1/systemone') {
        assert.equal(auth, 'Bearer route-fixture')
        routeCalls++
        return Response.json({ answers: { route: { choice: target, confidence: choice.confidence } } })
      }
      const cleanup = String(url) === 'https://cleanup.invalid/chat/completions'
      if (cleanup) {
        assert.equal(auth, 'Bearer cleanup-fixture')
        cleanupCalls++
      } else {
        assert.equal(String(url), 'https://router.invalid/chat/completions')
        assert.equal(auth, 'Bearer route-fixture')
        routeCalls++
      }
      const content = JSON.stringify(cleanup ? { cleanedPrompt } : { ...choice, cleanedPrompt })
      return Response.json({ choices: [{ message: { content } }] })
    }

    try {
      const worker = await mountWorker(main, { host: mockHost({}) })
      try {
        await worker.request('router.config.set', {
          provider,
          model: 'fixture',
          baseUrl: 'https://router.invalid',
          threshold: 0.6,
          apiKey: 'route-fixture',
          cleanupProvider: 'openai',
          cleanupModel: 'fixture',
          cleanupBaseUrl: 'https://cleanup.invalid',
          cleanupApiKey: 'cleanup-fixture'
        })
        for (const [text, proposed, expected = text, selected = 'floating'] of cases) {
          target = selected
          cleanedPrompt = proposed
          const out: any = await worker.request('route.classify', { text })
          assert.equal(out.targetValue, selected, text)
          assert.equal(out.cleanedPrompt, expected, text)
          if (text === addressedBody) {
            const receipt: any = await worker.request('dispatch.send', { mode: 'floating', prompt: out.cleanedPrompt })
            assert.equal(receipt.job.prompt, body)
            await new Promise<void>((resolve) => setImmediate(resolve))
            assert.deepEqual(launches, [body])
          }
        }
        assert.equal(routeCalls, cases.length)
        assert.equal(cleanupCalls, provider === 'jev' ? cases.length : 0)
      } finally {
        await worker.deactivate()
      }
    } finally {
      globalThis.fetch = originalFetch
      execFile.mock.restore()
      syncBuiltinESMExports()
    }
  })
}
