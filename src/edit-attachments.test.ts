import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { assert, mockHost, mountWorker } from 'orca/testing'
import type { DispatchJob } from './protocol'
import { mockOrcaCli } from './test/cli-fixture'
import { mountPanel } from './test/panel-fixture'
import * as main from './worker'

const agent = { id: 'fixture-agent', default: true }
const invoice = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x01)
const unrelated = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x02)
const turn = () => new Promise<void>((resolve) => setImmediate(resolve))
type Panel = Awaited<ReturnType<typeof mountPanel>>

function gate() {
  let open!: () => void
  const wait = new Promise<void>((resolve) => { open = resolve })
  return { open, wait }
}

function storedJob(fields: Partial<DispatchJob> = {}): DispatchJob {
  return {
    id: 'legacy-job', name: 'review-invoice', mode: 'floating', status: 'dispatched',
    projectName: null, botName: null, agent: agent.id, modelLabel: null, effort: null, note: null, error: null,
    prompt: 'Review this invoice', createdAt: '2026-01-01T00:00:00.000Z', worktreeId: 'global-floating-terminal',
    ...fields
  }
}

async function fixture(t: TestContext, jobs: DispatchJob[] = []) {
  const root = await mkdtemp(join(tmpdir(), 'dispatcher-edit-'))
  const original = { TMPDIR: process.env.TMPDIR, HOME: process.env.HOME }
  Object.assign(process.env, { TMPDIR: root, HOME: root })
  t.after(async () => {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(root, { recursive: true, force: true })
  })
  const dir = join(root, 'orca-dispatch-attachments')
  await mkdir(dir)
  const calls = mockOrcaCli(t, {
    'agent installed': { agents: [agent] },
    'agent models': { models: [] },
    'agent launch': { worktreeId: 'global-floating-terminal', outcome: { kind: 'terminal', handle: 'term_fixture' } },
    'project list': { projects: [] },
    'repo list': { repos: [] },
    'bot list': { bots: [] },
    'worktree list': { worktrees: [] }
  })
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected provider call') })
  const worker = await mountWorker(main, { host: mockHost({ storage: { jobs } }) })
  t.after(() => worker.deactivate())
  return {
    dir, root, worker,
    launchedPrompts: () => calls.filter(([group, action]) => group === 'agent' && action === 'launch')
      .map((args) => args[args.indexOf('--prompt') + 1])
  }
}

function paste(panel: Panel, name: string, bytes: Uint8Array, reading = Promise.resolve()) {
  panel.prompt.emit('paste', { clipboardData: { files: [{
    name, type: 'image/png', size: bytes.length,
    async arrayBuffer() { await reading; return bytes.buffer }
  }] } })
}

function edit(panel: Panel, name: string) {
  const filter = panel.element('jobFilter')
  filter.value = name
  filter.emit('input')
  panel.rowAction('Edit').emit('click')
}

function agentPrompt(prompt: string, ...files: string[]) {
  return prompt + files.map((path) => '\n\n[Attached image: ' + path + ' — please view it]').join('')
}

test('editing a pasted invoice uses exactly the saved image and ignores the displaced draft and its late paste', async (t) => {
  const { worker, launchedPrompts } = await fixture(t)
  const restore = gate()
  const panel = await mountPanel(worker, {
    async beforeRequest(name) { if (name === 'job.attachments.get') await restore.wait }
  })
  const text = 'Read the invoice total'
  panel.type(text)
  paste(panel, 'invoice.png', invoice)
  await turn()
  panel.enter()
  await panel.settle()
  const path = panel.submissions()[0].attachments?.[0].path
  assert.ok(path)
  const [original] = (await worker.request('jobs.get')).jobs
  assert.deepEqual(original.attachments, [basename(path)])
  assert.deepEqual(await readFile(path), Buffer.from(invoice))

  panel.type('Unrelated draft')
  paste(panel, 'unrelated.png', unrelated)
  await turn()
  assert.equal(panel.element('attChips').children.length, 1)
  const reading = gate()
  paste(panel, 'delayed-unrelated.png', unrelated, reading.wait)
  edit(panel, original.name)
  assert.equal(panel.prompt.value, text)
  assert.equal(panel.dispatch.disabled, true, 'dispatch waits for the saved file check')
  panel.enter()
  panel.dispatch.emit('click')
  assert.equal(panel.submissions().length, 1)
  restore.open()
  await panel.settle()
  reading.open()
  await turn()

  assert.equal(panel.dispatch.disabled, false)
  assert.equal(panel.element('attChips').children.length, 1)
  panel.dispatch.emit('click')
  await panel.settle()
  assert.equal(panel.submissions().length, 2)
  assert.deepEqual(panel.submissions()[1].attachments, [{ name: basename(path), sourceJobId: original.id }])
  assert.equal(panel.requests.filter(({ name }) => name === 'attachment.begin').length, 1)
  assert.deepEqual(launchedPrompts(), [agentPrompt(text, path), agentPrompt(text, path)])
  assert.deepEqual((await worker.request('jobs.get')).jobs[1].attachments, original.attachments)
})

test('editing a text-only history row removes the current images', async (t) => {
  const job = storedJob({ prompt: 'Summarize invoice policy' })
  const { worker, launchedPrompts } = await fixture(t, [job])
  const panel = await mountPanel(worker)
  panel.type('Draft with its own image')
  paste(panel, 'different.png', unrelated)
  await turn()
  assert.equal(panel.element('attChips').children.length, 1)

  edit(panel, job.name)
  assert.equal(panel.element('attChips').children.length, 0)
  panel.enter()
  await panel.settle()
  assert.equal(panel.submissions()[0].attachments, undefined)
  assert.deepEqual(launchedPrompts(), [job.prompt])
})

test('legacy saved filenames restore multiple images in their original order', async (t) => {
  const names = ['review-invoice-1209-125950-0.png', 'review-invoice-1209-125950-1.jpg']
  const job = storedJob({ attachments: names })
  const { dir, worker, launchedPrompts } = await fixture(t, [job])
  const paths = names.map((name) => join(dir, name))
  await Promise.all([writeFile(paths[0], invoice), writeFile(paths[1], unrelated)])
  const panel = await mountPanel(worker)
  edit(panel, job.name)
  await panel.settle()
  assert.deepEqual(panel.element('attChips').children.map((chip) => chip.children[0].textContent), names)
  panel.enter()
  await panel.settle()
  assert.deepEqual(panel.submissions()[0].attachments, names.map((name) => ({ name, sourceJobId: job.id })))
  assert.deepEqual(launchedPrompts(), [agentPrompt(job.prompt, ...paths)])
})

test('missing images block dispatch until explicitly removed, and can be reattached', async (t) => {
  const kept = 'kept.png'
  const missing = 'removed.png'
  const job = storedJob({ attachments: [kept, missing] })
  const { dir, worker, launchedPrompts } = await fixture(t, [job])
  await writeFile(join(dir, kept), invoice)
  const panel = await mountPanel(worker)
  edit(panel, job.name)
  await panel.settle()
  const status = panel.element('attachmentStatus')
  const [, missingChip] = panel.element('attChips').children
  assert.match(missingChip.children[0].textContent, /Missing: removed\.png/)
  assert.equal(status.hidden, false)
  assert.match(status.textContent, /Remove unavailable images.*reattach/)
  assert.equal(panel.dispatch.disabled, true)
  panel.enter()
  panel.dispatch.emit('click')
  await panel.settle()
  assert.deepEqual(panel.submissions(), [])
  assert.deepEqual(launchedPrompts(), [])

  missingChip.children[1].emit('click')
  paste(panel, 'replacement.png', unrelated)
  await turn()
  assert.equal(status.hidden, true)
  assert.equal(panel.dispatch.disabled, false)
  panel.enter()
  await panel.settle()
  const [restored, replacement] = panel.submissions()[0].attachments || []
  assert.deepEqual(restored, { name: kept, sourceJobId: job.id })
  assert.ok(replacement.path)
  assert.deepEqual(await readFile(replacement.path), Buffer.from(unrelated))
  assert.deepEqual(launchedPrompts(), [agentPrompt(job.prompt, join(dir, kept), replacement.path)])
})

test('the worker refuses a file removed after Edit and keeps the draft available to resolve', async (t) => {
  const name = 'invoice.png'
  const job = storedJob({ attachments: [name] })
  const { dir, worker, launchedPrompts } = await fixture(t, [job])
  const path = join(dir, name)
  await writeFile(path, invoice)
  const panel = await mountPanel(worker)
  edit(panel, job.name)
  await panel.settle()
  assert.equal(panel.dispatch.disabled, false)

  await rm(path)
  panel.enter()
  await panel.settle()
  assert.match(panel.element('errorBox').textContent, /invoice\.png.*unavailable.*Remove.*reattach/)
  assert.equal(panel.prompt.value, job.prompt)
  assert.deepEqual(launchedPrompts(), [])
  assert.equal((await worker.request('jobs.get')).jobs.length, 1)

  panel.element('attChips').children[0].children[1].emit('click')
  panel.enter()
  await panel.settle()
  assert.deepEqual(launchedPrompts(), [job.prompt])
})

test('late restored files cannot cross into a different edited job', async (t) => {
  const first = storedJob({ attachments: ['first.png'] })
  const second = storedJob({ id: 'second', name: 'second-job', prompt: 'Second job' })
  const { dir, worker, launchedPrompts } = await fixture(t, [first, second])
  await writeFile(join(dir, 'first.png'), invoice)
  const restore = gate()
  const panel = await mountPanel(worker, {
    async afterRequest(name) { if (name === 'job.attachments.get') await restore.wait }
  })

  edit(panel, first.name)
  edit(panel, second.name)
  restore.open()
  await panel.settle()
  assert.equal(panel.element('attChips').children.length, 0)
  assert.equal(panel.element('attachmentStatus').hidden, true)
  panel.enter()
  await panel.settle()
  assert.deepEqual(launchedPrompts(), [second.prompt])
})

test('a previous dispatch receipt cannot clear an edited draft with the same prompt', async (t) => {
  const name = 'invoice.png'
  const job = storedJob({ attachments: [name] })
  const { dir, worker, launchedPrompts } = await fixture(t, [job])
  const path = join(dir, name)
  await writeFile(path, invoice)
  const dispatched = gate()
  const receipt = gate()
  const panel = await mountPanel(worker, {
    async afterRequest(request) {
      if (request !== 'dispatch.send') return
      dispatched.open()
      await receipt.wait
    }
  })
  panel.type(job.prompt)
  panel.enter()
  await dispatched.wait
  edit(panel, job.name)
  receipt.open()
  await panel.settle()

  assert.equal(panel.prompt.value, job.prompt)
  assert.equal(panel.element('attChips').children[0].children[0].textContent, name)
  panel.enter()
  await panel.settle()
  assert.deepEqual(launchedPrompts(), [job.prompt, agentPrompt(job.prompt, path)])
})

test('inline image callers retain independent files for later edits', async (t) => {
  const { dir, worker, launchedPrompts } = await fixture(t)
  const prompt = 'Review invoice'
  const send = (bytes: Uint8Array) => worker.request('dispatch.send', {
    mode: 'floating', prompt, attachments: [{
      name: 'invoice.png', dataUrl: 'data:image/png;base64,' + Buffer.from(bytes).toString('base64')
    }]
  })
  const { job: first } = await send(invoice)
  const { job: second } = await send(unrelated)
  const [firstName] = first.attachments || []
  const [secondName] = second.attachments || []
  assert.notEqual(firstName, secondName)
  const firstPath = join(dir, firstName)
  assert.deepEqual(await readFile(firstPath), Buffer.from(invoice))
  assert.deepEqual(await readFile(join(dir, secondName)), Buffer.from(unrelated))

  await worker.request('dispatch.send', {
    mode: 'floating', prompt, attachments: [{ name: firstName, sourceJobId: first.id }]
  })
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(launchedPrompts()[2], agentPrompt(prompt, firstPath))
})

test('saved references are bound to job history and reject paths and links outside the attachment directory', async (t) => {
  const withImages = storedJob({ attachments: ['owned.png', '../outside.png', 'linked.png'] })
  const withoutImages = storedJob({ id: 'without-images' })
  const { dir, root, worker, launchedPrompts } = await fixture(t, [withImages, withoutImages])
  const outside = join(root, 'outside.png')
  const link = join(dir, 'linked.png')
  await Promise.all([writeFile(outside, unrelated), writeFile(join(dir, 'owned.png'), invoice)])
  await symlink(outside, link)
  const { attachments } = await worker.request('job.attachments.get', { id: withImages.id })
  assert.deepEqual(attachments.map(({ available }) => available), [true, false, false])

  for (const [name, sourceJobId] of [
    ['owned.png', withoutImages.id],
    [outside, withImages.id],
    ['../outside.png', withImages.id],
    ['linked.png', withImages.id]
  ]) {
    await assert.rejects(() => worker.request('dispatch.send', {
      mode: 'floating', prompt: 'Fixture', attachments: [{ name, sourceJobId }]
    }), /Saved image .* is unavailable/)
  }
  await assert.rejects(() => worker.request('dispatch.send', {
    mode: 'floating', prompt: 'Fixture', attachments: [{ name: 'linked.png', path: link }]
  }), /file not found/)
  assert.deepEqual(launchedPrompts(), [])
  assert.equal((await worker.request('jobs.get')).jobs.length, 2)
})
