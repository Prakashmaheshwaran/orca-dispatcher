import { test } from 'node:test'
import { runInContext } from 'node:vm'
import { assert } from 'orca/testing'
import { demo, mountPanel, nextTurn, projects, worktrees } from './test/project-panel-fixture'

const prompt = 'Update the project readme'
const deletedProjectId = 'github:fixture/deleted'

const cases = [
  { label: 'empty storage', selection: undefined },
  { label: 'a deleted saved project in New mode', selection: { mode: 'worktree', projectId: deletedProjectId, worktreeMode: 'new' } }
]

for (const { label, selection } of cases) {
  test(`manual dispatch matches the visible project with ${label}`, async (t) => {
    const { context, dispatches, element, launches, worker } = await mountPanel(t, projects, { selection })
    assert.equal(element('targetName').textContent, demo.displayName)
    const current = element('browseList').children.find((row) => row.classList.contains('current'))
    assert.equal(current?.children[1].textContent, demo.displayName)
    assert.equal(runInContext('sel.projectId', context), demo.id)
    assert.equal(element('worktreeRow').style.display, '')
    assert.equal(element('wtNewBtn').classList.contains('active'), true)
    assert.equal(element('wtPickerRow').style.display, 'none')

    const composer = element('prompt')
    composer.value = prompt
    composer.emit('input')
    assert.equal(element('dispatchBtn').disabled, false)
    element('dispatchBtn').emit('click')
    await nextTurn()

    assert.equal(element('errorBox').textContent, '')
    const { jobs } = await worker.request('jobs.get')
    assert.equal(jobs.length, 1)
    assert.ok(jobs[0].submissionId)
    assert.deepEqual(dispatches, [{
      mode: 'worktree',
      submissionId: jobs[0].submissionId,
      projectId: demo.id,
      agent: 'fixture-agent',
      prompt
    }])
    assert.equal(jobs[0].status, 'dispatched')
    assert.equal(jobs[0].projectId, demo.id)
    assert.equal(jobs[0].projectName, demo.displayName)
    const [create] = launches()
    assert.equal(launches().length, 1)
    assert.equal(create[create.indexOf('--project') + 1], demo.id)
  })
}

test('a deleted saved project requires an explicit replacement for an existing checkout', async (t) => {
  const selection = { mode: 'worktree', projectId: deletedProjectId, worktreeMode: 'existing', existingWorktreeId: 'deleted-main' }
  const rows = [...worktrees, { id: 'deleted-main', name: 'old', projectId: deletedProjectId }]
  const { context, dispatches, element, launches, worker } = await mountPanel(t, projects, { selection, rows })
  assert.equal(element('targetName').textContent, demo.displayName)
  assert.equal(runInContext('sel.projectId', context), demo.id)
  assert.equal(runInContext('existingWorktreeId', context), 'deleted-main')
  assert.equal(element('wtExistingBtn').classList.contains('active'), true)
  const select = element('wtSelect')
  assert.equal(select.value, '')
  assert.match(select.children[0].textContent, /unavailable/)
  assert.deepEqual(select.children.map((option) => option.value), ['', 'demo-main'])

  const composer = element('prompt')
  composer.value = prompt
  composer.emit('input')
  assert.equal(element('dispatchBtn').disabled, true)
  composer.emit('keydown', 'Enter')
  await nextTurn()
  assert.deepEqual(dispatches, [])
  assert.deepEqual(launches(), [])

  select.value = 'demo-main'
  select.emit('change')
  assert.equal(element('dispatchBtn').disabled, false)
  element('dispatchBtn').emit('click')
  await nextTurn()

  const { jobs } = await worker.request('jobs.get')
  assert.equal(jobs.length, 1)
  assert.ok(jobs[0].submissionId)
  assert.deepEqual(dispatches, [{
    mode: 'worktree',
    submissionId: jobs[0].submissionId,
    projectId: demo.id,
    worktreeId: 'demo-main',
    agent: 'fixture-agent',
    prompt
  }])
  assert.deepEqual(launches(), [
    ['agent', 'launch', '--agent', 'fixture-agent', '--worktree', 'id:demo-main', '--prompt', prompt, '--json']
  ])
})

test('an empty catalog never submits a worktree without a project', async (t) => {
  const { cli, context, dispatches, element, worker } = await mountPanel(t, [], { selection: { projectId: demo.id } })
  assert.equal(element('targetName').textContent, 'Choose a target')
  assert.ok(element('browseList').children.every((row) => !row.classList.contains('current')))
  assert.equal(runInContext('sel.projectId', context), '')
  assert.equal(element('worktreeRow').style.display, 'none')

  const composer = element('prompt')
  composer.value = prompt
  composer.emit('input')
  assert.equal(element('dispatchBtn').disabled, true)
  element('dispatchBtn').emit('click')
  composer.emit('keydown', 'Enter')
  await nextTurn()
  assert.equal(dispatches.length, 0)

  composer.value = '@current ' + prompt
  composer.emit('input')
  composer.emit('keydown', 'Enter')
  await nextTurn()
  assert.match(element('errorBox').textContent, /Choose a project/)
  assert.deepEqual(dispatches, [])
  assert.deepEqual((await worker.request('jobs.get')).jobs, [])
  assert.ok(cli.every(([, verb]) => verb !== 'create' && verb !== 'launch'))
})

test('refreshing after the last project is removed disables an enabled dispatch', async (t) => {
  const catalog = [demo]
  const { dispatches, element, replies } = await mountPanel(t, catalog)
  element('prompt').value = prompt
  element('prompt').emit('input')
  assert.equal(element('dispatchBtn').disabled, false)

  catalog.pop()
  const firstRefreshReply = replies.length
  element('refreshBtn').emit('click')
  await Promise.all(replies.slice(firstRefreshReply))
  await nextTurn()

  assert.equal(element('targetName').textContent, 'Choose a target')
  assert.equal(element('worktreeRow').style.display, 'none')
  assert.equal(element('dispatchBtn').disabled, true)
  element('prompt').emit('keydown', 'Enter')
  assert.deepEqual(dispatches, [])
})
