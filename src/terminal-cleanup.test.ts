import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import { test, type TestContext } from 'node:test'
import { assert, mockHost, mountWorker } from 'orca/testing'
import { mockOrcaCli } from './test/cli-fixture'
import { mountPanel } from './test/panel-fixture'
import * as main from './worker'

const project = { id: 'github:fixture/terminal-cleanup', displayName: 'Terminal fixture' }
const worktreePath = '/fixture/terminal-cleanup'
const worktreeId = 'repo-fixture::' + worktreePath
const agent = 'fixture-agent'
const agentHandle = 'term_fixture_agent'
const setupHandle = 'term_fixture_setup'
const sessionId = '11111111-1111-4111-8111-111111111111'
const model = { id: 'fixture/model', label: 'Fixture model', efforts: [] }
const prompt = 'Update the staging instructions'

function terminal(handle: string, title: string, tabId: string, leafId: string) {
  return { handle, title, worktreeId, tabId, leafId, connected: true, writable: true, preview: '' }
}

function visualPane(row: ReturnType<typeof terminal>, active: boolean) {
  const { handle, title, tabId, leafId, connected } = row
  return { type: 'terminal', handle, title, tabId, leafId, connected, active }
}

function visualLayout(active: ReturnType<typeof terminal>, panes: object) {
  const { tabId, leafId: activeLeafId, title } = active
  return {
    worktreeId, worktreePath,
    root: { type: 'group', groupId: null, activeTabId: tabId, tabs: [{ tabId, title, activeLeafId, panes }] }
  }
}

type Target = 'new' | 'new with model' | 'existing'

async function dispatch(t: TestContext, target: Target, list: (title: string) => object) {
  const home = t.mock.method(os, 'homedir', () => '/dispatcher-fixture-only')
  t.after(() => {
    home.mock.restore()
    syncBuiltinESMExports()
  })
  t.mock.method(globalThis, 'fetch', async () => assert.fail('Unexpected provider request'))
  const modeled = target === 'new with model'
  const launch = modeled
    ? { worktreeId, outcome: { kind: 'structured', sessionId }, prompt: { outcome: 'journaled' } }
    : { worktreeId, outcome: { kind: 'terminal', handle: agentHandle }, prompt: { outcome: 'handed-to-terminal' } }
  const calls = mockOrcaCli(t, {
    'project list': { projects: [project] },
    'bot list': { bots: [] },
    'agent installed': { agents: [{ id: agent, default: true }] },
    'agent models': { models: [model] },
    'worktree list': { worktrees: [{ id: worktreeId, projectId: project.id, displayName: 'Existing checkout' }] },
    'worktree create': { worktree: { id: worktreeId }, launch: target === 'new' ? launch : undefined },
    'agent launch': launch,
    get 'terminal list'() {
      // This is the exact dynamic title the old cleanup selected from list output.
      const create = calls.find(([group, verb]) => group === 'worktree' && verb === 'create')
      return list(create?.[create.indexOf('--name') + 1] ?? 'Existing checkout')
    },
    'terminal close': { close: { closed: true } }
  })
  const worker = await mountWorker(main, {
    host: mockHost({ settings: { routerProvider: 'off', cleanupProvider: 'off' } })
  })
  t.after(() => worker.deactivate())
  const panel = await mountPanel(worker)
  await panel.settle()
  panel.element('nextBtn').emit('click')
  await panel.settle()

  if (target === 'existing') {
    panel.element('wtExistingBtn').emit('click')
    await panel.settle()
    const select = panel.element('wtSelect')
    select.value = worktreeId
    select.emit('change')
  }
  if (modeled) {
    const modelRow = panel.element('modelList').children.find((row) => row.children[0]?.textContent === model.label)
    assert.ok(modelRow)
    modelRow.emit('click')
  }
  panel.type(prompt)
  panel.enter()
  await panel.settle()

  const { jobs } = await worker.request('jobs.get')
  assert.equal(jobs.length, 1)
  const [job] = jobs
  assert.equal(job.status, 'dispatched')
  assert.equal(job.worktreeId, worktreeId)
  assert.equal(job.handle, modeled ? 'orca_session_id:' + sessionId : agentHandle)
  assert.equal(job.existingWorktree, target === 'existing')
  assert.equal(job.modelId, modeled ? model.id : null)
  const launches = calls.filter(([group, verb]) =>
    (group === 'worktree' && verb === 'create') || (group === 'agent' && verb === 'launch'))
  assert.deepEqual(launches.map((args) => args.slice(0, 2).join(' ')), {
    new: ['worktree create'],
    'new with model': ['worktree create', 'agent launch'],
    existing: ['agent launch']
  }[target])
  assert.deepEqual(calls.filter(([group]) => group === 'terminal'), [])
}

test('a setup shell sharing the new agent’s tab is preserved', (t) => dispatch(t, 'new', (title) => {
  const shell = terminal(setupHandle, title, 'shared-tab', 'setup-leaf')
  const launched = { ...terminal(agentHandle, title, shell.tabId, 'agent-leaf'), agentIdentity: agent }
  const visualLayouts = [visualLayout(launched, {
    type: 'pane-split', direction: 'vertical', first: visualPane(shell, false), second: visualPane(launched, true)
  })]
  return { terminals: [shell, launched], visualLayouts, totalCount: 2, truncated: false }
}))

test('a model-selected launch preserves an isolated user pane with the worktree title', (t) => dispatch(t, 'new with model', (title) => {
  const user = terminal('term_fixture_user', title, 'user-tab', 'user-leaf')
  return { terminals: [user], visualLayouts: [visualLayout(user, visualPane(user, true))], totalCount: 1, truncated: false }
}))

test('a matching shell is preserved when terminal list omits visual layouts', (t) => dispatch(t, 'new', (title) => ({
  terminals: [terminal(setupHandle, title, 'setup-tab', 'setup-leaf')], totalCount: 1, truncated: false
})))

test('a matching shell is preserved when the visual layout omits another listed pane', (t) => dispatch(t, 'new', (title) => {
  const shell = terminal(setupHandle, title, 'shared-tab', 'setup-leaf')
  const user = terminal('term_fixture_user', 'Build output', shell.tabId, 'user-leaf')
  return {
    terminals: [shell, user], visualLayouts: [visualLayout(shell, visualPane(shell, true))], totalCount: 2, truncated: false
  }
}))

test('launching into an existing checkout leaves its terminal panes alone', (t) => dispatch(t, 'existing', (title) => ({
  terminals: [terminal('term_fixture_user', title, 'user-tab', 'user-leaf')], totalCount: 1, truncated: false
})))
