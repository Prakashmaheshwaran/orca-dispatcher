import childProcess from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import type { TestContext } from 'node:test'
import { assert } from 'orca/testing'
import { captureOrcaCli, serverKey } from '../orca-cli'

export function fixtureServer(environment = 'local', pairingRevision: number | null = null) {
  return { ...captureOrcaCli().localServer, environment, pairingRevision }
}

export function scopedBotHomes(homes: Record<string, string>, server = fixtureServer()) {
  return { botHomesByServer: { [serverKey(server)]: homes } }
}

export function mockOrcaCli(
  t: TestContext, results: Record<string, unknown>,
  beforeReply?: (command: string, signal?: AbortSignal) => Promise<void> | undefined
) {
  const previousCli = process.env.ORCA_CLI_COMMAND
  process.env.ORCA_CLI_COMMAND = './dispatcher-fixture-only'
  const calls: string[][] = []
  const exec = t.mock.method(childProcess, 'execFile', (
    _file: string, args: string[], options: { signal?: AbortSignal },
    callback: (error: null, stdout: string, stderr: string) => void
  ) => {
    calls.push(args)
    const command = args.slice(0, 2).join(' ')
    assert.ok(Object.hasOwn(results, command), 'Unexpected CLI call: ' + args.join(' '))
    const reply = () => {
      const fixture = results[command]
      const result = typeof fixture === 'function' ? fixture(args) : fixture
      callback(null, JSON.stringify({ result }), '')
    }
    const wait = beforeReply?.(command, options.signal)
    if (wait) void wait.then(reply)
    else reply()
    return new childProcess.ChildProcess()
  })
  syncBuiltinESMExports()
  t.after(() => {
    exec.mock.restore()
    syncBuiltinESMExports()
    if (previousCli === undefined) delete process.env.ORCA_CLI_COMMAND
    else process.env.ORCA_CLI_COMMAND = previousCli
  })
  return calls
}
