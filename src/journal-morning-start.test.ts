import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, test } from 'node:test'
import { parseJournalTasks, splitJournal } from './format-journal-core.ts'
import { collectJournalMorning } from './journal-morning.ts'
import { applyJournalStart, previewJournalStart, type JournalStartOptions } from './journal-start-core.ts'
import type { EvidenceRunner } from './journal-evidence.ts'

const fixtures: string[] = []
const fixedNow = new Date('2026-10-22T15:04:05.000Z')

const snapshot = (root: string): Map<string, string> => {
  const files = new Map<string, string>()
  const walk = (directory: string) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const filePath = path.join(directory, entry.name)
      if (entry.isDirectory()) walk(filePath)
      else files.set(path.relative(root, filePath), fs.readFileSync(filePath, 'utf8'))
    }
  }
  walk(root)
  return files
}

afterEach(() => {
  for (const root of fixtures.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

test('morning carry packet flows through read-only previews and hash-approved section applies', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'journal-morning-start-'))
  fixtures.push(root)
  const journal = path.join(root, 'content', 'journal')
  fs.mkdirSync(journal, { recursive: true })
  const previousPath = path.join(journal, '2026-10-21.md')
  const previousBytes = [
    '---',
    'title: Yesterday',
    'open_tasks: []',
    '---',
    '',
    '## Projects',
    '- [ ] Explicit project task <!-- task-id: explicit-project -->',
    '',
    '## Operations & Support',
    '- [ ] Idless operational task',
    '- [ ] Unselected operational task <!-- task-id: unselected-operation -->',
    '',
  ].join('\n')
  fs.writeFileSync(previousPath, previousBytes, 'utf8')
  const untouchedPath = path.join(root, 'content', 'articles', 'keep.md')
  fs.mkdirSync(path.dirname(untouchedPath), { recursive: true })
  fs.writeFileSync(untouchedPath, 'unchanged article bytes\n', 'utf8')
  const before = snapshot(root)
  const runner: EvidenceRunner = async () => { throw new Error('offline collection must not make network calls') }

  const packet = await collectJournalMorning({
    cwd: root,
    now: fixedNow,
    args: ['--morning', '--offline'],
    runner,
  })
  assert.equal(packet.view, 'overview')
  assert.equal(packet.coverage.local.todayDraft, 'missing')
  assert.deepEqual(snapshot(root), before)

  const generatedCarry = packet.candidates.find((candidate) => candidate.kind === 'carry' && candidate.summary === 'Idless operational task')
  const explicitCarry = packet.candidates.find((candidate) => candidate.kind === 'carry' && candidate.summary === 'Explicit project task')
  if (!generatedCarry?.selectable || !generatedCarry.source?.taskId || generatedCarry.category === null) throw new Error('expected selectable idless carry')
  if (!explicitCarry?.selectable || !explicitCarry.source?.taskId || explicitCarry.category === null) throw new Error('expected selectable explicit carry')
  assert.equal(generatedCarry?.category, 'Operations & Support')
  assert.equal(explicitCarry?.category, 'Projects')
  assert.equal(generatedCarry?.source?.file, 'content/journal/2026-10-21.md')
  assert.ok(generatedCarry?.source?.taskId)
  assert.equal(generatedCarry?.source?.taskId?.startsWith('task-20261021-'), true)

  const firstOptions: JournalStartOptions = {
    section: generatedCarry.category ?? undefined,
    carryIds: [generatedCarry.source.taskId],
    descriptions: [],
  }
  const firstPreview = previewJournalStart({ projectRoot: root, options: firstOptions, now: fixedNow })
  assert.equal(firstPreview.before, '')
  assert.deepEqual(snapshot(root), before, 'preview must not write the current draft')
  const currentDraft = path.join(journal, '2026-10-22.draft.md')
  assert.equal(fs.existsSync(currentDraft), false)

  const firstApply = applyJournalStart({
    projectRoot: root,
    options: firstOptions,
    at: firstPreview.at,
    approveHash: firstPreview.approveHash,
    now: fixedNow,
  })
  assert.equal(firstApply.changed, true)
  const firstAppliedBytes = fs.readFileSync(currentDraft, 'utf8')
  assert.equal(firstAppliedBytes, firstPreview.after)
  const firstTasks = parseJournalTasks(splitJournal(firstAppliedBytes).body, '2026-10-22').tasks
  assert.deepEqual(firstTasks.map(({ id, section, text }) => ({ id, section, text })), [{
    id: generatedCarry.source.taskId,
    section: 'Operations & Support',
    text: 'Idless operational task',
  }])
  assert.equal(firstAppliedBytes.includes('Explicit project task'), false)
  assert.equal(firstAppliedBytes.includes('Unselected operational task'), false)

  const secondOptions: JournalStartOptions = {
    section: explicitCarry.category ?? undefined,
    carryIds: [explicitCarry.source.taskId],
    descriptions: [],
  }
  const secondPreview = previewJournalStart({ projectRoot: root, options: secondOptions, now: fixedNow })
  assert.equal(secondPreview.before, firstAppliedBytes)
  assert.equal(secondPreview.after.includes('Idless operational task'), true)
  assert.equal(secondPreview.after.includes('Explicit project task'), true)
  assert.deepEqual(snapshot(root).get(path.relative(root, currentDraft)), firstAppliedBytes, 'fresh preview must remain read-only')

  assert.throws(() => applyJournalStart({
    projectRoot: root,
    options: firstOptions,
    at: firstPreview.at,
    approveHash: firstPreview.approveHash,
    now: fixedNow,
  }), /Approval hash does not match/)

  const secondApply = applyJournalStart({
    projectRoot: root,
    options: secondOptions,
    at: secondPreview.at,
    approveHash: secondPreview.approveHash,
    now: fixedNow,
  })
  assert.equal(secondApply.changed, true)
  const finalBytes = fs.readFileSync(currentDraft, 'utf8')
  assert.equal(finalBytes, secondPreview.after)
  const finalTasks = parseJournalTasks(splitJournal(finalBytes).body, '2026-10-22').tasks
  assert.deepEqual(finalTasks.map(({ id, section, text }) => ({ id, section, text })), [
    { id: generatedCarry.source.taskId, section: 'Operations & Support', text: 'Idless operational task' },
    { id: explicitCarry.source.taskId, section: 'Projects', text: 'Explicit project task' },
  ])

  const after = snapshot(root)
  assert.equal(after.size, before.size + 1, 'only the new draft should be added')
  for (const [relativePath, bytes] of before) assert.equal(after.get(relativePath), bytes, `${relativePath} should remain unchanged`)
  assert.equal(after.get(path.relative(root, untouchedPath)), 'unchanged article bytes\n')
  assert.equal(after.get(path.relative(root, previousPath)), previousBytes)
})
