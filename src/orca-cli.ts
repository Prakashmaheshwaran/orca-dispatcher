import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

/** A saved pairing's ID is stable across renames. Its revision fences replacement pairings. */
export type OrcaServer = {
  environment: string
  profile: string
  pairingRevision: number | null
}

export function serverKey(server: OrcaServer): string {
  return JSON.stringify([server.profile, server.environment, server.pairingRevision])
}

export type OrcaOptions = { timeoutMs?: number; withoutCaller?: boolean; signal?: AbortSignal }
export type OrcaReply = {
  rc: number
  parsed: Record<string, any> | null
  stdout: string
  stderr: string
  signal: string | null
  killed: boolean
}

export function jsonRecord(value: unknown): Record<string, any> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : null
}

export function resultFrom(reply: OrcaReply): Record<string, any> | null {
  const parsed = reply.parsed
  if (!parsed || (parsed.ok !== undefined && parsed.ok !== true) || parsed.error) return null
  if (Object.hasOwn(parsed, 'result')) return jsonRecord(parsed.result)
  return parsed.ok === undefined ? parsed : null
}

const callerKeys = new Set([
  'ORCA_TERMINAL_HANDLE', 'ORCA_PANE_KEY', 'ORCA_AGENT_LAUNCH_TOKEN', 'ORCA_STRUCTURED_SESSION',
  'ORCA_AGENT_SESSION_ID', 'ORCA_AGENT_SESSION_SPAWN_TOKEN', 'ORCA_AGENT_SESSION_TOOL_TOKEN',
  'ORCA_SHARED_TOOL_PROCESS_PROVIDER', 'ORCA_ACP_DIRECT_MCP_AGENT', 'ORCA_BOT_TOOLS_TOKEN', 'ORCA_MCP_TOKEN',
  'ORCA_WORKTREE_ID', 'ORCA_DISPATCH_FROM'
])

function isCallerKey(key: string): boolean {
  return callerKeys.has(key) || key.startsWith('ORCA_ORCHESTRATION_COMPATIBILITY_')
}

function localProfile(env: NodeJS.ProcessEnv, cwd: string): string {
  // The CLI locates both its local runtime and the saved pairing store by profile.
  let path = env.ORCA_USER_DATA_PATH
  if (!path) {
    if (process.platform === 'darwin') path = join(env.HOME || homedir(), 'Library', 'Application Support', 'orca')
    else if (process.platform === 'win32') path = join(env.APPDATA || '', 'orca')
    else path = join(env.XDG_CONFIG_HOME || join(env.HOME || homedir(), '.config'), 'orca')
  }
  return createHash('sha256').update(resolve(cwd, path)).digest('hex')
}

export function captureOrcaCli() {
  // Keep discovery, dispatch and all retries on one CLI, cwd and route, even across awaits.
  const env = process.platform === 'win32'
    ? Object.fromEntries(Object.entries(process.env).map(([key, value]) => [key.toUpperCase(), value]))
    : { ...process.env }
  const cwd = process.cwd()
  const appBin = '/Applications/Orca.app/Contents/Resources/bin/orca'
  const bin = env.ORCA_CLI_COMMAND?.trim() || (existsSync(appBin) ? appBin : 'orca')
  const selector = env.ORCA_ENVIRONMENT?.trim()
  const explicitLocal = selector?.normalize('NFKC').toLowerCase() === 'local'
  const pairingCode = env.ORCA_PAIRING_CODE ?? env.ORCA_REMOTE_PAIRING
  const privateInputs = Object.entries(env)
    .filter(([key]) => key.startsWith('ORCA_') && /_(?:TOKEN|PAIRING(?:_CODE)?|API_KEY|PASSWORD|SECRET)$/.test(key))
    .flatMap(([, value]) => value ? [value] : [])
  const ambientLocal = explicitLocal || (!selector && !pairingCode)
  const localServer: OrcaServer = { environment: 'local', profile: localProfile(env, cwd), pairingRevision: null }

  function invocation(childEnv: NodeJS.ProcessEnv, opts?: OrcaOptions) {
    const run = (args: string[]) => new Promise<OrcaReply>((resolve, reject) => {
      opts?.signal?.throwIfAborted()
      execFile(
        bin,
        args,
        { timeout: opts?.timeoutMs ?? 120000, env: childEnv, cwd, maxBuffer: 32 * 1024 * 1024, signal: opts?.signal },
        (err, stdout, stderr) => {
          if (opts?.signal?.aborted) return reject(opts.signal.reason)
          let parsed: Record<string, any> | null = null
          try { parsed = jsonRecord(JSON.parse(stdout)) } catch {}
          if (typeof parsed?.error?.message === 'string') {
            // CLI failure messages can end up in durable job history.
            for (const value of privateInputs) parsed.error.message = parsed.error.message.replaceAll(value, '[redacted]')
          }
          const rc = err ? (typeof err.code === 'number' ? err.code : 1) : 0
          resolve({ rc, parsed, stdout, stderr, signal: err?.signal ?? null, killed: !!err?.killed })
        }
      )
    })
    // Compare the CLI and original caller before asking for a persisted receipt, without storing credentials.
    function scope(server: OrcaServer): string {
      const keys = Object.keys(childEnv).filter((key) => isCallerKey(key) || key.startsWith('ORCA_RUNTIME_SOURCE_')).sort()
      return createHash('sha256').update(JSON.stringify([
        serverKey(server), bin, cwd, childEnv.PATH, keys.map((key) => [key, childEnv[key]])
      ])).digest('hex')
    }
    return { run, scope }
  }

  function bind(server: OrcaServer | null, currentSelection: boolean) {
    const remote = server?.environment !== 'local'
    const keepCaller = !remote && ambientLocal
    const targetEnv = { ...env }
    delete targetEnv.ORCA_ENVIRONMENT
    if (server) {
      delete targetEnv.ORCA_PAIRING_CODE
      delete targetEnv.ORCA_REMOTE_PAIRING
      if (remote) targetEnv.ORCA_ENVIRONMENT = server.environment
    }
    // A shared agent tool's caller token can override the CLI route from its session file.
    delete targetEnv.ORCA_AGENT_SESSION_TOOL_TOKEN
    delete targetEnv.ORCA_SHARED_TOOL_PROCESS_PROVIDER
    const withoutCaller = Object.fromEntries(Object.entries(targetEnv).filter(([key]) => !isCallerKey(key)))
    const prepare = (opts?: OrcaOptions) => invocation(keepCaller && !opts?.withoutCaller ? targetEnv : withoutCaller, opts)
    const verifyServer = server && remote ? () => verifyPairing(server) : undefined
    return {
      server, remote,
      dispatchFrom: currentSelection ? env.ORCA_DISPATCH_FROM?.trim() : undefined,
      invocation: (opts?: OrcaOptions) => ({ ...prepare(opts), verifyServer }),
      verifyServer,
      run: (args: string[], opts?: OrcaOptions) => prepare(opts).run(args)
    }
  }

  async function pairedServer(name: string, signal?: AbortSignal): Promise<OrcaServer> {
    // This reads only the local pairing store. Persist the returned ID, never the entry or its credentials.
    const reply = await bind(localServer, false).run(
      ['environment', 'show', '--environment=' + name, '--json'], { timeoutMs: 10000, withoutCaller: true, signal }
    )
    const entry = resultFrom(reply)?.environment
    if (reply.rc !== 0 || typeof entry?.id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(entry.id) || entry.id.toLowerCase() === 'local') {
      throw new Error('Could not verify the saved Orca environment.')
    }
    const revision = entry.pairingRevision ?? entry.createdAt
    return { environment: entry.id, profile: localServer.profile, pairingRevision: Number.isFinite(revision) ? revision : null }
  }

  async function verifyPairing(server: OrcaServer, signal?: AbortSignal): Promise<OrcaServer> {
    const verified = await pairedServer(server.environment, signal)
    if (serverKey(verified) !== serverKey(server)) throw new Error('This job’s original Orca pairing has changed.')
    return verified
  }

  return {
    localServer,
    async current(signal?: AbortSignal) {
      if (ambientLocal) return bind(localServer, true)
      if (!selector) return bind(null, true) // A raw pairing code can only be reused in this activation.
      if (pairingCode) throw new Error('Select a saved Orca environment or a pairing code, not both.')
      return bind(await pairedServer(selector, signal), true)
    },
    async restore(server: OrcaServer, signal?: AbortSignal) {
      if (server.profile !== localServer.profile) throw new Error('This job belongs to another Orca CLI profile.')
      if (server.environment === 'local') return bind(localServer, ambientLocal)
      const verified = await verifyPairing(server, signal)
      return bind(verified, selector === verified.environment && !pairingCode)
    }
  }
}

export type OrcaCli = Awaited<ReturnType<ReturnType<typeof captureOrcaCli>['current']>>
export type OrcaInvocation = ReturnType<OrcaCli['invocation']>
