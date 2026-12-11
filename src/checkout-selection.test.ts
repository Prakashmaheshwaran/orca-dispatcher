import { test } from 'node:test'
import { assert } from 'orca/testing'
import type { DispatchJob } from './protocol'
import { demo, mountPanel, nextTurn, notes, projects, worktrees } from './test/project-panel-fixture'

type Panel = Awaited<ReturnType<typeof mountPanel>>
const prompt = 'Update the project readme'
const saved = { mode: 'worktree', projectId: notes.id, worktreeMode: 'existing', existingWorktreeId: 'notes-draft' }

function typePrompt(panel: Panel, text = prompt) {
  panel.element('prompt').value = text
  panel.element('prompt').emit('input')
}

function assertPlaceholder(panel: Panel, message: RegExp, options: string[] = []) {
  const select = panel.element('wtSelect')
  assert.equal(select.value, '')
  assert.match(select.children[0].textContent, message)
  assert.deepEqual(select.children.map((option) => option.value), ['', ...options])
}

async function assertBlocked(panel: Panel) {
  assert.equal(panel.element('dispatchBtn').disabled, true)
  panel.element('dispatchBtn').emit('click')
  panel.element('prompt').emit('keydown', 'Enter')
  await nextTurn()
  assert.deepEqual(panel.dispatches, [])
  assert.deepEqual(panel.launches(), [])
}

async function assertLaunched(panel: Panel, projectId: string, worktreeId: string) {
  const { jobs } = await panel.worker.request('jobs.get')
  const job = jobs.find((row) => row.submissionId)
  assert.ok(job?.submissionId)
  assert.equal(job.status, 'dispatched')
  assert.equal(job.worktreeId, worktreeId)
  assert.deepEqual(panel.dispatches, [{
    mode: 'worktree', submissionId: job.submissionId, projectId, worktreeId, agent: 'fixture-agent', prompt
  }])
  assert.deepEqual(panel.launches(), [
    ['agent', 'launch', '--agent', 'fixture-agent', '--worktree', 'id:' + worktreeId, '--prompt', prompt, '--json']
  ])
}

test('a restored checkout survives discovery and dispatches to its exact saved ID', async (t) => {
  const panel = await mountPanel(t, projects, { selection: saved, holdWorktrees: true })
  typePrompt(panel)
  assert.equal(panel.element('targetName').textContent, notes.displayName)
  assert.equal(panel.catalogReads.length, 1)
  assertPlaceholder(panel, /Loading worktrees/)
  await assertBlocked(panel)

  await panel.catalogReads[0].deliver()
  assert.equal(panel.element('wtSelect').value, 'notes-draft')
  assert.equal(panel.element('dispatchBtn').disabled, false)
  panel.element('prompt').emit('keydown', 'Enter')
  await nextTurn()
  await assertLaunched(panel, notes.id, 'notes-draft')
})

test('Edit keeps a removed checkout through discovery until the user chooses another', async (t) => {
  const old = { id: 'demo-old', name: 'old', projectId: demo.id }
  const rows = [...worktrees, old]
  const job: DispatchJob = {
    id: 'edited-job', name: 'Edited job', mode: 'worktree', status: 'dispatched',
    projectId: demo.id, projectName: demo.displayName, worktreeId: old.id, existingWorktree: true,
    botName: null, agent: 'fixture-agent', modelLabel: null, effort: null, note: null, error: null,
    prompt, createdAt: '2026-01-01T00:00:00Z'
  }
  const panel = await mountPanel(t, projects, { rows, jobs: [job], holdWorktrees: true })
  await panel.catalogReads[0].deliver()
  rows.pop()

  const edit = panel.element('jobsList').children[0].children[1].children.find((action) => action.textContent === 'Edit')
  assert.ok(edit)
  edit.emit('click')
  assert.equal(panel.element('prompt').value, prompt)
  assert.equal((panel.storage.get('od.selection') as typeof saved).existingWorktreeId, old.id)
  assertPlaceholder(panel, /Loading worktrees/)
  await assertBlocked(panel)

  await panel.catalogReads[1].deliver()
  assertPlaceholder(panel, /unavailable/, ['demo-main'])
  await assertBlocked(panel)
  const select = panel.element('wtSelect')
  select.value = 'demo-main'
  select.emit('change')
  assert.equal(panel.element('dispatchBtn').disabled, false)
  panel.element('dispatchBtn').emit('click')
  await nextTurn()
  await assertLaunched(panel, demo.id, 'demo-main')
})

test('an empty refresh blocks dispatch and retains the recorded checkout for later discovery', async (t) => {
  const rows = [...worktrees]
  const panel = await mountPanel(t, projects, { selection: saved, rows, holdWorktrees: true })
  await panel.catalogReads[0].deliver()
  typePrompt(panel)
  assert.equal(panel.element('dispatchBtn').disabled, false)

  rows.length = 0
  panel.element('refreshBtn').emit('click')
  assertPlaceholder(panel, /Loading worktrees/)
  await panel.catalogReads[1].deliver()
  assertPlaceholder(panel, /unavailable/)
  await assertBlocked(panel)

  rows.push(...worktrees)
  panel.element('refreshBtn').emit('click')
  await panel.catalogReads[2].deliver()
  assert.equal(panel.element('wtSelect').value, 'notes-draft')
  assert.equal(panel.element('dispatchBtn').disabled, false)
})

test('a stale response cannot make a checkout from an older catalog selectable', async (t) => {
  const rows = [...worktrees]
  const panel = await mountPanel(t, projects, { selection: saved, rows, holdWorktrees: true })
  await panel.catalogReads[0].ready
  rows.pop()
  panel.element('refreshBtn').emit('click')
  await panel.catalogReads[1].deliver()
  typePrompt(panel)
  assertPlaceholder(panel, /unavailable/, ['notes-main'])

  await panel.catalogReads[0].deliver()
  assertPlaceholder(panel, /unavailable/, ['notes-main'])
  await assertBlocked(panel)
})

test('changing projects retains the recorded checkout without offering it in another project', async (t) => {
  const panel = await mountPanel(t, projects, { selection: saved })
  typePrompt(panel)
  panel.element('prevBtn').emit('click')
  assert.equal(panel.element('targetName').textContent, demo.displayName)
  assertPlaceholder(panel, /unavailable/, ['demo-main'])
  await assertBlocked(panel)

  panel.element('nextBtn').emit('click')
  assert.equal(panel.element('targetName').textContent, notes.displayName)
  assert.equal(panel.element('wtSelect').value, 'notes-draft')
  assert.equal(panel.element('dispatchBtn').disabled, false)
})

test('Existing mode requires a choice with an empty or newly populated catalog', async (t) => {
  const rows: typeof worktrees = []
  const panel = await mountPanel(t, projects, { rows, holdWorktrees: true })
  panel.element('wtExistingBtn').emit('click')
  await panel.catalogReads[0].deliver()
  typePrompt(panel)
  assertPlaceholder(panel, /No worktrees found/)
  await assertBlocked(panel)

  rows.push(...worktrees)
  panel.element('refreshBtn').emit('click')
  await panel.catalogReads[1].deliver()
  assertPlaceholder(panel, /Choose an existing worktree/, ['demo-main'])
  await assertBlocked(panel)
  const current = panel.element('wtCurrentBtn')
  assert.equal(current.hidden, false)
  current.emit('click')
  assert.equal(panel.element('wtSelect').value, 'demo-main')
  assert.equal(panel.element('dispatchBtn').disabled, false)
  panel.element('prompt').emit('keydown', 'Enter')
  await nextTurn()
  await assertLaunched(panel, demo.id, 'demo-main')
})

test('the worker rejects an existing checkout removed after the panel discovery', async (t) => {
  const rows = [...worktrees]
  const panel = await mountPanel(t, projects, { selection: saved, rows })
  typePrompt(panel)
  assert.equal(panel.element('dispatchBtn').disabled, false)
  rows.length = 0
  panel.element('prompt').emit('keydown', 'Enter')
  await nextTurn()
  assert.equal(panel.dispatches.length, 1)
  assert.match(panel.element('errorBox').textContent, /unknown worktree: notes-draft/)
  assert.deepEqual(panel.launches(), [])
  assert.deepEqual((await panel.worker.request('jobs.get')).jobs, [])
})

test('a focused checkout without a project cannot inherit the manual project', async (t) => {
  const rows = [{ id: 'unassigned', name: 'unassigned', projectId: null }, ...worktrees]
  const panel = await mountPanel(t, projects, { rows })
  typePrompt(panel, '@current ' + prompt)
  panel.element('prompt').emit('keydown', 'Enter')
  await nextTurn()
  assert.match(panel.element('errorBox').textContent, /Choose a project/)
  assert.deepEqual(panel.dispatches, [])
  assert.deepEqual(panel.launches(), [])
})
