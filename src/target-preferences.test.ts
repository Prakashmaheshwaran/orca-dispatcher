import { test, type TestContext } from 'node:test'
import { assert } from 'orca/testing'
import type { DispatchJob } from './protocol'
import { demo, mountPanel, nextTurn, notes } from './test/project-panel-fixture'

type Panel = Awaited<ReturnType<typeof mountPanel>>
type Preferences = { agentId: string; modelId: string; effort: string }
const charts = { id: 'github:fixture/charts', displayName: 'Charts' }
const targets = [demo, notes, charts]
const key = (project: typeof demo) => 'project:' + project.id
const prompt = 'Review the project readme'
const alpha = { id: 'fixture-alpha', name: 'Alpha harness', default: true }
const bravo = { id: 'fixture-bravo', name: 'Bravo harness', default: false }
const charlie = { id: 'fixture-charlie', name: 'Charlie harness', default: false }
const shared = 'fixture/sol'
const model = (id: string, label: string, ...efforts: string[]) => ({
  id, label, isDefault: false, efforts: efforts.map((value) => ({ value, label: value }))
})
const models = {
  [alpha.id]: [model(shared, 'Alpha Sol', 'medium')],
  [bravo.id]: [model(shared, 'Bravo Sol', 'high'), model('fixture/legacy', 'Bravo Legacy', 'low')],
  [charlie.id]: [model(shared, 'Charlie Sol', 'low'), model('fixture/other', 'Charlie Other')]
}
const a = { agentId: alpha.id, modelId: shared, effort: 'medium' }
const b = { agentId: bravo.id, modelId: shared, effort: 'high' }
const c = { agentId: charlie.id, modelId: shared, effort: 'low' }
const perTargetConfig = { [key(demo)]: a, [key(notes)]: b, [key(charts)]: c }

function fixture(t: TestContext, selection: Record<string, unknown>, jobs: DispatchJob[] = []) {
  return mountPanel(t, targets, {
    agents: [alpha, bravo, charlie], models, holdModels: true,
    selection: { mode: 'worktree', projectId: demo.id, ...selection }, jobs
  })
}

function chooseTarget(panel: Panel, target: typeof demo) {
  panel.element('targetBtn').emit('click')
  const row = panel.element('browseList').children.find((row) => row.children[1].textContent === target.displayName)
  assert.ok(row)
  row.emit('click')
}

function typePrompt(panel: Panel) {
  panel.element('prompt').value = prompt
  panel.element('prompt').emit('input')
}

function assertLoading(panel: Panel, target: typeof demo, agentId: string) {
  assert.equal(panel.element('targetName').textContent, target.displayName)
  assert.equal(panel.element('agentSelect').value, agentId)
  assert.match(panel.element('modelSummary').textContent, /Loading models/)
  assert.ok(panel.element('modelList').children.every((row) => row.disabled))
  assert.equal(panel.element('reasonRow').style.display, 'none')
  assert.deepEqual(panel.element('reasonSelect').children, [])
}

async function assertDispatchBlocked(panel: Panel) {
  assert.equal(panel.element('dispatchBtn').disabled, true)
  panel.element('dispatchBtn').emit('click')
  panel.element('prompt').emit('keydown', 'Enter')
  await nextTurn()
  assert.equal(panel.element('prompt').value, prompt)
  assert.deepEqual(panel.dispatches, [])
  assert.deepEqual(panel.launches(), [])
}

function assertPreferences(panel: Panel, target: typeof demo, config: Preferences) {
  const catalog = models[config.agentId]
  const chosen = catalog.find((m) => m.id === config.modelId)
  assert.equal(panel.element('targetName').textContent, target.displayName)
  assert.equal(panel.element('agentSelect').value, config.agentId)
  const modelRows = panel.element('modelList').children
  assert.deepEqual(modelRows.map((row) => row.children[0].textContent), ['Agent default', ...catalog.map((m) => m.label)])
  assert.equal(modelRows.find((row) => row.classList.contains('current'))?.children[0].textContent,
    chosen?.label ?? 'Agent default')
  assert.equal(panel.element('modelSummary').textContent,
    chosen ? chosen.label + (config.effort === 'default' ? '' : ' · ' + config.effort) : 'Agent default')
  const reason = panel.element('reasonSelect')
  assert.deepEqual(reason.children.map((option) => option.value), chosen ? ['default', ...chosen.efforts.map((e) => e.value)] : [])
  assert.equal(reason.value, chosen ? config.effort : '')
}

function storedSelection(panel: Panel) {
  return panel.storage.get('od.selection') as Preferences & {
    projectId: string
    perTargetConfig: Record<string, Preferences>
  }
}

async function assertDispatched(panel: Panel, target: typeof demo, config: Preferences) {
  await nextTurn()
  const { jobs } = await panel.worker.request('jobs.get')
  const job = jobs.find((row) => row.submissionId)
  assert.ok(job?.submissionId)
  assert.equal(job.status, 'dispatched')
  const { agentId: agent, modelId, effort } = config
  assert.deepEqual(panel.dispatches, [{
    mode: 'worktree', submissionId: job.submissionId, projectId: target.id, agent, modelId, effort, prompt
  }])
  const [create, launch] = panel.launches()
  assert.equal(panel.launches().length, 2)
  assert.equal(create[create.indexOf('--project') + 1], target.id)
  assert.deepEqual(launch, [
    'agent', 'launch', '--agent', agent, '--worktree', 'id:fixture-created',
    '--model', modelId, '--effort', effort, '--prompt', prompt, '--json'
  ])
}

test('A → B → C applies only C when B’s catalog arrives last', async (t) => {
  const panel = await fixture(t, {
    ...a, perTargetConfig: { ...perTargetConfig, [key(demo)]: { ...a, effort: 'default' } }
  })
  await panel.modelReads[0].deliver()
  assertPreferences(panel, demo, a)
  typePrompt(panel)

  panel.element('nextBtn').emit('click')
  assertLoading(panel, notes, bravo.id)
  chooseTarget(panel, charts)
  assertLoading(panel, charts, charlie.id)
  assert.deepEqual(panel.modelReads.map((read) => read.agent), [alpha.id, bravo.id, charlie.id])
  assert.deepEqual(storedSelection(panel).perTargetConfig, perTargetConfig)
  await assertDispatchBlocked(panel)

  await panel.modelReads[2].deliver()
  assertPreferences(panel, charts, c)
  await panel.modelReads[1].deliver()
  assertPreferences(panel, charts, c)
  const saved = storedSelection(panel)
  assert.equal(saved.projectId, charts.id)
  assert.deepEqual(saved.perTargetConfig, perTargetConfig)
  assert.deepEqual({ agentId: saved.agentId, modelId: saved.modelId, effort: saved.effort }, c)
  assert.deepEqual(panel.dispatches, [], 'an attempted dispatch while loading is never queued')
  assert.equal(panel.element('dispatchBtn').disabled, false)
  panel.element('prompt').emit('keydown', 'Enter')
  await assertDispatched(panel, charts, c)

  chooseTarget(panel, notes)
  await panel.modelReads[3].deliver()
  assertPreferences(panel, notes, b)
  chooseTarget(panel, demo)
  await panel.modelReads[4].deliver()
  assertPreferences(panel, demo, a)
})

test('switching agent away and back defeats older generations for the same target and agent', async (t) => {
  const panel = await fixture(t, { ...a, perTargetConfig })
  await panel.modelReads[0].deliver()
  chooseTarget(panel, notes)
  assertLoading(panel, notes, bravo.id)
  const select = panel.element('agentSelect')
  select.value = charlie.id
  select.emit('change')
  assertLoading(panel, notes, charlie.id)
  select.value = bravo.id
  select.emit('change')
  assertLoading(panel, notes, bravo.id)
  assert.deepEqual(panel.modelReads.map((read) => read.agent), [alpha.id, bravo.id, charlie.id, bravo.id])

  await panel.modelReads[3].deliver()
  assertPreferences(panel, notes, { agentId: bravo.id, modelId: '', effort: 'default' })
  const legacy = panel.element('modelList').children.find((row) => row.children[0].textContent === 'Bravo Legacy')
  assert.ok(legacy)
  legacy.emit('click')
  const reason = panel.element('reasonSelect')
  reason.value = 'low'
  reason.emit('change')
  panel.element('modelFilter').value = ''
  panel.element('modelFilter').emit('input')
  const chosen = { agentId: bravo.id, modelId: 'fixture/legacy', effort: 'low' }

  await panel.modelReads[1].deliver()
  await panel.modelReads[2].deliver(new Error('Stale catalog failed'))
  assert.equal(panel.element('errorBox').textContent, '')
  assertPreferences(panel, notes, chosen)
  assert.deepEqual(storedSelection(panel).perTargetConfig, { ...perTargetConfig, [key(notes)]: chosen })
})

test('reopening a stored target verifies its preferences before either dispatch handler can send', async (t) => {
  const panel = await fixture(t, { projectId: notes.id, perTargetConfig })
  typePrompt(panel)
  assertLoading(panel, notes, bravo.id)
  await assertDispatchBlocked(panel)

  await panel.modelReads[0].deliver()
  assertPreferences(panel, notes, b)
  assert.equal(panel.element('dispatchBtn').disabled, false)
  panel.element('dispatchBtn').emit('click')
  await assertDispatched(panel, notes, b)
})

test('leaving the reopened target before its catalog arrives preserves its latest saved edit', async (t) => {
  const panel = await fixture(t, { ...a, perTargetConfig: { [key(notes)]: b } })
  assertLoading(panel, demo, alpha.id)
  chooseTarget(panel, notes)
  assertLoading(panel, notes, bravo.id)
  assert.deepEqual(storedSelection(panel).perTargetConfig, { [key(demo)]: a, [key(notes)]: b })

  await panel.modelReads[1].deliver()
  await panel.modelReads[0].deliver()
  assertPreferences(panel, notes, b)
  chooseTarget(panel, demo)
  await panel.modelReads[2].deliver()
  assertPreferences(panel, demo, a)
})

test('a failed catalog leaves the saved model intact for a later refresh', async (t) => {
  const panel = await fixture(t, { projectId: notes.id, perTargetConfig })
  typePrompt(panel)
  await panel.modelReads[0].deliver(new Error('Model catalog unavailable'))
  assert.equal(panel.element('errorBox').textContent, 'Model catalog unavailable')
  assert.equal(panel.element('modelSummary').textContent, 'Models unavailable')
  assert.deepEqual(storedSelection(panel).perTargetConfig, perTargetConfig)
  await assertDispatchBlocked(panel)

  const firstRefreshReply = panel.replies.length
  panel.element('refreshBtn').emit('click')
  await Promise.all(panel.replies.slice(firstRefreshReply))
  await nextTurn()
  assertLoading(panel, notes, bravo.id)
  await panel.modelReads[1].deliver()
  assertPreferences(panel, notes, b)
  panel.element('dispatchBtn').emit('click')
  await assertDispatched(panel, notes, b)
})

test('Auto route can dispatch with the agent default while manual preferences are loading', async (t) => {
  const panel = await fixture(t, { ...a, perTargetConfig })
  await panel.modelReads[0].deliver()
  chooseTarget(panel, notes)
  assertLoading(panel, notes, bravo.id)
  panel.element('modeAutoBtn').emit('click')
  typePrompt(panel)
  assert.equal(panel.element('dispatchBtn').disabled, false)

  const firstRouteReply = panel.replies.length
  panel.element('prompt').emit('keydown', 'Enter')
  await Promise.all(panel.replies.slice(firstRouteReply))
  await nextTurn()
  const { jobs: [job] } = await panel.worker.request('jobs.get')
  assert.ok(job.submissionId)
  assert.equal(job.status, 'dispatched')
  assert.deepEqual(panel.dispatches, [{ mode: 'floating', submissionId: job.submissionId, agent: alpha.id, prompt }])
  assert.deepEqual(panel.launches(), [[
    'agent', 'launch', '--worktree', 'id:global-floating-terminal', '--agent', alpha.id, '--prompt', prompt, '--json'
  ]])
  await panel.modelReads[1].deliver()
  assert.deepEqual(storedSelection(panel).perTargetConfig, perTargetConfig)
})

test('an unsaved target inherits settled preferences, and Edit invalidates a pending restoration', async (t) => {
  const job: DispatchJob = {
    id: 'fixture-job', mode: 'worktree', name: 'Edit me', status: 'dispatched',
    projectId: charts.id, projectName: charts.displayName, botName: null, agent: charlie.id,
    modelId: c.modelId, modelLabel: 'Charlie Sol', effort: c.effort, note: null, error: null,
    prompt, createdAt: '2026-01-01T00:00:00Z', worktreeId: null
  }
  const panel = await fixture(t, { ...a, perTargetConfig: { [key(notes)]: b } }, [job])
  await panel.modelReads[0].deliver()
  chooseTarget(panel, notes)
  chooseTarget(panel, charts)
  assertLoading(panel, charts, alpha.id)

  const edit = panel.element('jobsList').children[0].children[1].children.find((action) => action.textContent === 'Edit')
  assert.ok(edit)
  edit.emit('click')
  assertLoading(panel, charts, charlie.id)
  await assertDispatchBlocked(panel)
  await panel.modelReads[3].deliver()
  await panel.modelReads[2].deliver()
  await panel.modelReads[1].deliver()
  assertPreferences(panel, charts, c)
  assert.deepEqual(storedSelection(panel).perTargetConfig, perTargetConfig)
})
