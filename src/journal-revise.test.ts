import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, test } from 'node:test'
import { formatRevisionResult, parseReviseArguments, runJournalRevise } from './journal-revise.ts'
import { publishStagedJournal, stageConfigurationForPrompt, stageJournal } from './journal-stage-core.ts'
import type { GeneratedJournal } from './format-journal-core.ts'

const roots: string[] = []
const testBase = path.join(process.env.TMPDIR ?? os.tmpdir(), 'opencode')
fs.mkdirSync(testBase, { recursive: true })
const date = '2026-10-20'
const draft = `---
title: "Revision fixture"
summary: "Original source"
tags:
  - "journal"
open_tasks: []
---

## Notes
Source prose remains intact.
`
const config = stageConfigurationForPrompt('revision test configuration')

const fixture = () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(testBase, 'journal-revise-test-')))
  roots.push(root)
  const journal = path.join(root, 'content', 'journal')
  fs.mkdirSync(journal, { recursive: true })
  const draftPath = path.join(journal, `${date}.draft.md`)
  const updatesPath = path.join(root, 'task-updates.json')
  fs.writeFileSync(draftPath, draft)
  fs.writeFileSync(updatesPath, JSON.stringify({ date, updates: [] }))
  return { root, draftPath, updatesPath, cache: path.join(root, '.cache', 'journal') }
}

const stage = async (root: string) => stageJournal({
  projectRoot: root,
  date,
  taskUpdatesPath: path.join(root, 'task-updates.json'),
  configuration: config,
  generate: async (): Promise<{ journal: GeneratedJournal }> => ({
    journal: { tags: ['journal'], summary: 'Initial generated summary', body: '## Notes\nGenerated prose remains unchanged.' },
  }),
})

const writeEdits = (root: string, name: string, value: unknown): string => {
  const file = path.join(root, name)
  fs.writeFileSync(file, JSON.stringify(value))
  return file
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

test('revise CLI accepts only a candidate and edits path', () => {
  const id = 'a'.repeat(64)
  assert.deepEqual(parseReviseArguments(['--candidate', id, '--edits', 'summary.json']), {
    candidateId: id,
    editsPath: 'summary.json',
  })
  assert.throws(() => parseReviseArguments(['--candidate', '../bad', '--edits', 'summary.json']), /64-character/)
  assert.throws(() => parseReviseArguments(['--candidate', id, '--edits', 'summary.json', '--edits', 'other.json']), /Duplicate/)
  assert.throws(() => parseReviseArguments(['--candidate', id, '--edits', 'summary.json', '--unexpected', 'x']), /Usage/)
})

test('summary-only revision is model-free, immutable, linked, re-revisable, and publishes only by its new hash', async () => {
  const paths = fixture()
  const parent = await stage(paths.root)
  const parentCandidatePath = path.join(paths.cache, `candidate-${parent.manifest.candidateId}.md`)
  const parentManifestPath = path.join(paths.cache, `manifest-${parent.manifest.candidateId}.json`)
  const parentCandidate = fs.readFileSync(parentCandidatePath, 'utf8')
  const parentManifest = fs.readFileSync(parentManifestPath, 'utf8')
  const firstEdits = writeEdits(paths.root, 'edits.json', { summary: 'A corrected, exact summary.' })
  const first = await runJournalRevise(
    ['--candidate', parent.manifest.candidateId, '--edits', firstEdits],
    paths.root,
    async () => config,
  )

  assert.equal(first.modelCallsThisRun, 0)
  assert.equal(first.manifest.generation.modelCalls, 1, 'historical generation count remains visible')
  assert.equal(first.manifest.revision?.parentCandidateId, parent.manifest.candidateId)
  assert.equal(first.manifest.revision?.parentCandidateSha256, parent.manifest.candidateSha256)
  assert.notEqual(first.manifest.candidateId, parent.manifest.candidateId)
  assert.notEqual(first.manifest.candidateSha256, parent.manifest.candidateSha256)
  assert.equal(fs.readFileSync(parentCandidatePath, 'utf8'), parentCandidate)
  assert.equal(fs.readFileSync(parentManifestPath, 'utf8'), parentManifest)
  assert.match(first.candidate, /summary: "A corrected, exact summary\."/)
  assert.equal(first.candidate.replace(/summary: .*$/m, 'summary: <changed>'), parentCandidate.replace(/summary: .*$/m, 'summary: <changed>'))
  assert.match(first.preview, /^--- a\/\.cache\/journal\/candidate-/)
  assert.match(first.preview, /^-summary: "Initial generated summary"$/m)
  assert.match(first.preview, /^\+summary: "A corrected, exact summary\."$/m)
  assert.doesNotMatch(first.preview, /Generated prose remains unchanged/)
  assert.match(formatRevisionResult(first), new RegExp(`Destination: ${first.manifest.destinationPath}`))

  const secondEdits = writeEdits(paths.root, 'edits-again.json', { summary: 'Second revision stays linked.' })
  const second = await runJournalRevise(
    ['--candidate', first.manifest.candidateId, '--edits', secondEdits],
    paths.root,
    async () => config,
  )
  assert.equal(second.modelCallsThisRun, 0)
  assert.equal(second.manifest.revision?.parentCandidateId, first.manifest.candidateId)

  assert.throws(() => publishStagedJournal({
    projectRoot: paths.root,
    candidateId: second.manifest.candidateId,
    approveHash: first.manifest.candidateSha256,
    configuration: config,
  }), /Approval hash does not match/)
  const result = publishStagedJournal({
    projectRoot: paths.root,
    candidateId: second.manifest.candidateId,
    approveHash: second.manifest.candidateSha256,
    configuration: config,
  })
  assert.equal(fs.readFileSync(result.publishedPath, 'utf8'), second.candidate)
})

test('revision rejects narrative task edits and stale source or configuration', async () => {
  const paths = fixture()
  const staged = await stage(paths.root)
  const taskEdits = writeEdits(paths.root, 'task-edits.json', {
    summary: 'No task update is accepted here.',
    tasks: [{ id: 'task-1', completed: true }],
  })
  await assert.rejects(runJournalRevise(
    ['--candidate', staged.manifest.candidateId, '--edits', taskEdits], paths.root, async () => config,
  ), /only a non-empty, single-line summary/)

  const validEdits = writeEdits(paths.root, 'valid-edits.json', { summary: 'A valid replacement.' })
  fs.appendFileSync(paths.draftPath, '\nChanged after staging.\n')
  await assert.rejects(runJournalRevise(
    ['--candidate', staged.manifest.candidateId, '--edits', validEdits], paths.root, async () => config,
  ), /Draft changed since staging/)

  const sidecarFixture = fixture()
  const sidecarStaged = await stage(sidecarFixture.root)
  const sidecarEdits = writeEdits(sidecarFixture.root, 'edits.json', { summary: 'Sidecar is guarded.' })
  fs.writeFileSync(sidecarFixture.updatesPath, JSON.stringify({ date, updates: [{ id: 'changed', completed: true }] }))
  await assert.rejects(runJournalRevise(
    ['--candidate', sidecarStaged.manifest.candidateId, '--edits', sidecarEdits],
    sidecarFixture.root,
    async () => config,
  ), /Task update file changed since staging/)

  const configFixture = fixture()
  const configStaged = await stage(configFixture.root)
  const configEdits = writeEdits(configFixture.root, 'edits.json', { summary: 'Configuration is checked.' })
  await assert.rejects(runJournalRevise(
    ['--candidate', configStaged.manifest.candidateId, '--edits', configEdits],
    configFixture.root,
    async () => stageConfigurationForPrompt('changed revision configuration'),
  ), /changed since staging/)
})

test('unchanged, empty, and whitespace-only summaries are rejected without creating candidates', async () => {
  const paths = fixture()
  const staged = await stage(paths.root)
  const cacheBefore = fs.readdirSync(paths.cache).sort()
  const edits = [
    { summary: 'Initial generated summary' },
    { summary: '' },
    { summary: ' \t ' },
  ]
  const expectedErrors = [/summary is unchanged/, /non-empty, single-line summary/, /non-empty, single-line summary/]
  for (const [index, edit] of edits.entries()) {
    const editsPath = writeEdits(paths.root, `no-op-${index}.json`, edit)
    await assert.rejects(runJournalRevise(
      ['--candidate', staged.manifest.candidateId, '--edits', editsPath], paths.root, async () => config,
    ), expectedErrors[index])
  }
  assert.deepEqual(fs.readdirSync(paths.cache).sort(), cacheBefore)
})

test('revision refuses tampered parent candidate metadata and body', async () => {
  const metadataFixture = fixture()
  const metadataParent = await stage(metadataFixture.root)
  const firstEdits = writeEdits(metadataFixture.root, 'first.json', { summary: 'Linked candidate summary.' })
  const child = await runJournalRevise(
    ['--candidate', metadataParent.manifest.candidateId, '--edits', firstEdits], metadataFixture.root, async () => config,
  )
  const grandchildEdits = writeEdits(metadataFixture.root, 'grandchild.json', { summary: 'Second linked candidate summary.' })
  const grandchild = await runJournalRevise(
    ['--candidate', child.manifest.candidateId, '--edits', grandchildEdits], metadataFixture.root, async () => config,
  )
  const parentManifestPath = path.join(metadataFixture.cache, `manifest-${metadataParent.manifest.candidateId}.json`)
  const parentManifest = JSON.parse(fs.readFileSync(parentManifestPath, 'utf8')) as Record<string, unknown>
  parentManifest.candidateSha256 = '0'.repeat(64)
  fs.writeFileSync(parentManifestPath, `${JSON.stringify(parentManifest)}\n`)
  const nextEdits = writeEdits(metadataFixture.root, 'next.json', { summary: 'Do not accept changed parent metadata.' })
  await assert.rejects(runJournalRevise(
    ['--candidate', grandchild.manifest.candidateId, '--edits', nextEdits], metadataFixture.root, async () => config,
  ), /candidate content hash is invalid/)

  const bodyFixture = fixture()
  const bodyParent = await stage(bodyFixture.root)
  const bodyChildEdits = writeEdits(bodyFixture.root, 'first.json', { summary: 'Child with a body-linked parent.' })
  const bodyChild = await runJournalRevise(
    ['--candidate', bodyParent.manifest.candidateId, '--edits', bodyChildEdits], bodyFixture.root, async () => config,
  )
  const bodyGrandchildEdits = writeEdits(bodyFixture.root, 'grandchild.json', { summary: 'Second body-linked candidate.' })
  const bodyGrandchild = await runJournalRevise(
    ['--candidate', bodyChild.manifest.candidateId, '--edits', bodyGrandchildEdits], bodyFixture.root, async () => config,
  )
  const parentCandidatePath = path.join(bodyFixture.cache, `candidate-${bodyParent.manifest.candidateId}.md`)
  fs.appendFileSync(parentCandidatePath, '\nTampered parent body.\n')
  const bodyNextEdits = writeEdits(bodyFixture.root, 'next.json', { summary: 'Do not accept changed parent body.' })
  await assert.rejects(runJournalRevise(
    ['--candidate', bodyGrandchild.manifest.candidateId, '--edits', bodyNextEdits], bodyFixture.root, async () => config,
  ), /candidate content hash is invalid/)
})
