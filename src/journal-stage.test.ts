import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, test } from 'node:test'
import { parsePublishArguments, runJournalPublish } from './journal-publish.ts'
import {
  formatStagePreview,
  formatStageDecision,
  parseCompletedStageResponse,
  parseStageArguments,
  runJournalStage,
} from './journal-stage.ts'
import {
  journalStageInternals,
  publishStagedJournal,
  stageConfigurationForPrompt,
  stageJournal,
  type StageConfiguration,
} from './journal-stage-core.ts'
import type { GeneratedJournal } from './format-journal-core.ts'

const rootForTests = path.join(process.env.TMPDIR ?? os.tmpdir(), 'opencode')
fs.mkdirSync(rootForTests, { recursive: true })
const fixtures: string[] = []
const date = '2026-10-20'
const draft = `---
title: "Stage fixture"
summary: "Source summary"
open_tasks:
  - section: "Projects"
    text: "LRX-100 waiting on re-review"
    id: "task-review"
    session_id: "ses_source"
    jira_url: "https://example.invalid/LRX-100"
    pr_url: "https://example.invalid/pr/10"
    pr_author: "JT"
---

## Projects
- [x] Test LRX-100 <!-- task-id: task-test -->
- [ ] LRX-100 waiting on re-review <!-- task-id: task-review -->
`
const generated: GeneratedJournal = {
  tags: ['testing'],
  summary: 'I completed testing for LRX-100; its re-review remains pending.',
  body: '## Projects\nI completed testing for LRX-100; its re-review remains pending.',
}
const config = (prompt = 'fixture system prompt'): StageConfiguration => stageConfigurationForPrompt(prompt)
const fixture = (): { root: string; draftPath: string; updatesPath: string; unrelatedPath: string } => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(rootForTests, 'journal-stage-test-')))
  fixtures.push(root)
  const journalDir = path.join(root, 'content', 'journal')
  fs.mkdirSync(journalDir, { recursive: true })
  const draftPath = path.join(journalDir, `${date}.draft.md`)
  const updatesPath = path.join(root, 'task-updates.json')
  const unrelatedPath = path.join(journalDir, 'unrelated.md')
  fs.writeFileSync(draftPath, draft)
  fs.writeFileSync(updatesPath, JSON.stringify({ date, updates: [
    { id: 'task-review', completed: false, text: 'LRX-100 waiting on re-review' },
  ] }, null, 2))
  fs.writeFileSync(unrelatedPath, `## Other\n${'unwrapped other content '.repeat(12)}\n`)
  return { root, draftPath, updatesPath, unrelatedPath }
}
const mockGenerate = async (): Promise<{ journal: GeneratedJournal; usage: { inputTokens: number; outputTokens: number } }> => ({
  journal: generated,
  usage: { inputTokens: 34, outputTokens: 56 },
})
const stageFixture = (
  paths: ReturnType<typeof fixture>,
  overrides: Partial<Parameters<typeof stageJournal>[0]> = {},
) => stageJournal({
  projectRoot: paths.root,
  date,
  taskUpdatesPath: paths.updatesPath,
  configuration: config(),
  generate: mockGenerate,
  now: () => new Date('2026-10-20T20:00:00.000Z'),
  ...overrides,
})

afterEach(() => {
  for (const root of fixtures.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

test('stage and publish CLIs enforce strict argument allowlists', () => {
  assert.deepEqual(parseStageArguments(['--date', date, '--task-updates', 'tasks.json']), {
    date,
    taskUpdatesPath: 'tasks.json',
  })
  assert.deepEqual(parseStageArguments(['--date', date, '--expect-source-hash', 'a'.repeat(64)]), {
    date,
    expectSourceHash: 'a'.repeat(64),
  })
  assert.equal(parseStageArguments(['--date', date]).view, undefined, 'full view remains the default')
  assert.equal(parseStageArguments(['--date', date, '--view', 'decision']).view, 'decision')
  assert.equal(parseStageArguments(['--date', date, '--view', 'full']).view, 'full')
  assert.throws(() => parseStageArguments([]), /requires --date/)
  assert.throws(() => parseStageArguments(['--date', '2026-02-30']), /Invalid --date/)
  assert.throws(() => parseStageArguments(['--date', '2026-13-01']), /Invalid --date/)
  assert.throws(() => parseStageArguments(['--date', date, '--other', 'x']), /Usage/)
  assert.throws(() => parseStageArguments(['--date', date, '--date', date]), /Duplicate/)
  assert.throws(() => parseStageArguments(['--date', date, '--expect-source-hash', 'not-a-hash']), /64-character/)
  assert.throws(() => parseStageArguments(['--date', date, '--view', 'compact']), /must be full or decision/)
  assert.throws(() => parseStageArguments(['--date', date, '--view', 'decision', '--view', 'full']), /Duplicate --view/)
  assert.deepEqual(parsePublishArguments(['--candidate', 'a'.repeat(64), '--approve-hash', 'b'.repeat(64)]), {
    candidateId: 'a'.repeat(64),
    approveHash: 'b'.repeat(64),
  })
  assert.throws(() => parsePublishArguments(['--candidate', '../escape', '--approve-hash', 'b'.repeat(64)]), /64-character/)
})

test('decision view emits candidate metadata, prose once, and compact sidecar task facts without the full diff', async () => {
  const paths = fixture()
  const result = await stageFixture(paths, {
    generate: async () => ({
      journal: {
        tags: ['testing'],
        summary: 'Unique decision summary.',
        body: '## Projects\nThe unique body prose remains pending for LRX-100.',
      },
    }),
  })
  const output = formatStageDecision(result)
  assert.match(output, new RegExp(`Candidate ID: ${result.manifest.candidateId}`))
  assert.match(output, new RegExp(`Candidate SHA-256 \\(approval hash\\): ${result.manifest.candidateSha256}`))
  assert.match(output, new RegExp(`Destination: ${result.manifest.destinationPath}`))
  assert.match(output, new RegExp(`Source SHA-256: ${result.manifest.draftSha256}`))
  assert.match(output, new RegExp(`Task sidecar: ${paths.updatesPath}`))
  assert.match(output, /Model calls this run: 1/)
  assert.match(output, /Summary: Unique decision summary\./)
  assert.equal(output.split('The unique body prose remains pending for LRX-100.').length - 1, 1)
  assert.equal(output.split('## Projects').length - 1, 1)
  assert.match(output, /Update task-review: requested open/)
  assert.match(output, /text="LRX-100 waiting on re-review"/)
  assert.doesNotMatch(output, /Unified diff|^--- a\//m)
  assert.doesNotMatch(output, /title: "Stage fixture"/)
})

test('expected source hash is checked before cached candidate reuse or generation', async () => {
  const paths = fixture()
  const staged = await stageFixture(paths)
  const actualHash = createHash('sha256').update(fs.readFileSync(paths.draftPath)).digest('hex')
  let calls = 0
  const generate = async () => {
    calls += 1
    return mockGenerate()
  }
  await assert.rejects(runJournalStage(
    ['--date', date, '--task-updates', paths.updatesPath, '--expect-source-hash', 'f'.repeat(64)],
    paths.root,
    generate,
    async () => config(),
  ), /does not match --expect-source-hash; no candidate was reused or generated/)
  const reused = await runJournalStage(
    ['--date', date, '--task-updates', paths.updatesPath, '--expect-source-hash', actualHash],
    paths.root,
    generate,
    async () => config(),
  )
  assert.equal(reused.manifest.candidateId, staged.manifest.candidateId)
  assert.equal(reused.cacheHit, true)
  assert.equal(calls, 0)
})

test('completed stage responses parse only after a normal end_turn', () => {
  const text = 'TAGS: testing, journal\nSUMMARY: Complete summary\n\n## Projects\nCompleted body.'
  const response = {
    stop_reason: 'end_turn',
    content: [{ type: 'text', text }],
    usage: { input_tokens: 12, output_tokens: 34 },
  }
  assert.deepEqual(parseCompletedStageResponse(response), {
    journal: {
      tags: ['testing', 'journal'],
      summary: 'Complete summary',
      body: '## Projects\nCompleted body.',
    },
    usage: { inputTokens: 12, outputTokens: 34 },
  })

  const truncatedButParseable = {
    ...response,
    stop_reason: 'max_tokens',
    content: [{ type: 'text', text: 'TAGS: testing\nSUMMARY: Apparently valid\n\n## Projects\nTruncated body.' }],
  }
  assert.throws(() => parseCompletedStageResponse(truncatedButParseable), /did not complete normally.*max_tokens.*no candidate was staged/)
  for (const stopReason of [undefined, null, 'stop_sequence', 'tool_use', 'unknown']) {
    assert.throws(() => parseCompletedStageResponse({ ...response, stop_reason: stopReason }), /did not complete normally/)
  }
})

test('an abnormal completion fails staging once without candidate or publication', async () => {
  const paths = fixture()
  const originalDraft = fs.readFileSync(paths.draftPath, 'utf8')
  const publishedPath = path.join(paths.root, 'content', 'journal', `${date}.md`)
  let calls = 0
  const generate = async () => {
    calls += 1
    return parseCompletedStageResponse({
      stop_reason: 'max_tokens',
      content: [{ type: 'text', text: 'TAGS: testing\nSUMMARY: Parseable-looking partial\n\n## Projects\nPartial.' }],
      usage: { input_tokens: 12, output_tokens: 4096 },
    })
  }
  await assert.rejects(runJournalStage(
    ['--date', date, '--task-updates', paths.updatesPath], paths.root, generate, async () => config(),
  ), /did not complete normally.*max_tokens.*no candidate was staged/)
  await assert.rejects(runJournalStage(
    ['--date', date, '--task-updates', paths.updatesPath], paths.root, generate, async () => config(),
  ), /already failed; remediate the inputs/)
  assert.equal(calls, 1, 'abnormal completion is not retried')
  assert.equal(fs.readFileSync(paths.draftPath, 'utf8'), originalDraft)
  assert.equal(fs.existsSync(publishedPath), false)
  const artifacts = fs.readdirSync(path.join(paths.root, '.cache', 'journal'))
  assert.equal(artifacts.some((file) => file.startsWith('candidate-') || file.startsWith('manifest-')), false)
})

test('stages once, stores only ignored cache artifacts, and reuses identical inputs without another call', async () => {
  const paths = fixture()
  const originalDraft = fs.readFileSync(paths.draftPath, 'utf8')
  const originalUnrelated = fs.readFileSync(paths.unrelatedPath, 'utf8')
  let calls = 0
  const generate = async (input: { systemPrompt: string; draftBody: string }) => {
    calls += 1
    assert.equal(input.systemPrompt, 'fixture system prompt')
    assert.match(input.draftBody, /- \[x\] Test LRX-100/)
    assert.match(input.draftBody, /LRX-100 waiting on re-review/)
    return mockGenerate()
  }
  const first = await stageFixture(paths, { generate })
  const second = await stageFixture(paths, { generate })
  assert.equal(calls, 1)
  assert.equal(first.cacheHit, false)
  assert.equal(first.modelCallsThisRun, 1)
  assert.equal(second.cacheHit, true)
  assert.equal(second.modelCallsThisRun, 0)
  assert.equal(first.manifest.candidateId, second.manifest.candidateId)
  assert.equal(first.candidate, second.candidate)
  assert.equal(first.preview, second.preview)
  assert.match(first.preview, new RegExp(`^--- a/content/journal/${date}\\.draft\\.md`, 'm'))
  assert.match(first.preview, new RegExp(`^\\+\\+\\+ b/content/journal/${date}\\.md`, 'm'))
  assert.match(first.preview, /^-title: "Stage fixture"$/m)
  assert.match(first.preview, /^\+title: "Stage fixture"$/m)
  assert.equal(journalStageInternals.sha256(originalDraft), first.manifest.draftSha256)
  assert.equal(journalStageInternals.sha256(first.candidate), first.manifest.candidateSha256)
  const preview = formatStagePreview(first)
  assert.match(preview, new RegExp(`Source SHA-256: ${first.manifest.draftSha256}`))
  assert.match(preview, new RegExp(`Candidate SHA-256 \\(approval hash\\): ${first.manifest.candidateSha256}`))
  assert.match(preview, new RegExp(`Task updates: ${paths.updatesPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))
  assert.match(preview, new RegExp(`Task updates SHA-256: ${first.manifest.updatesBytesSha256}`))
  assert.match(preview, new RegExp(`Normalized task updates SHA-256: ${first.manifest.normalizedUpdatesSha256}`))
  assert.ok(preview.includes(first.preview.trimEnd()))
  assert.match(preview, /Token usage: input=34 output=56/)
  assert.equal(preview.includes(first.candidate), false)
  assert.match(preview, /yarn journal:publish --candidate [a-f0-9]{64} --approve-hash [a-f0-9]{64}/)
  assert.doesNotMatch(preview, /BEGIN STAGED CANDIDATE/)
  assert.equal(first.manifest.generation.inputTokens, 34)
  assert.equal(first.manifest.generation.outputTokens, 56)
  assert.equal(first.manifest.generation.modelCalls, 1)
  assert.equal(fs.readFileSync(paths.draftPath, 'utf8'), originalDraft)
  assert.equal(fs.readFileSync(paths.unrelatedPath, 'utf8'), originalUnrelated)
  assert.equal(fs.existsSync(path.join(paths.root, 'content', 'journal', `${date}.md`)), false)
  assert.equal(fs.existsSync(path.join(paths.root, '.cache', 'journal', `candidate-${first.manifest.candidateId}.md`)), true)
  assert.equal(JSON.stringify(first.manifest).includes('fixture system prompt'), false)
  assert.equal(first.manifest.destinationPath, `content/journal/${date}.md`)
  const candidateBody = first.candidate.split(/\r?\n---\r?\n\r?\n/)[1] ?? ''
  assert.match(candidateBody, /^## Projects$/m)
  assert.doesNotMatch(candidateBody, /^\s*[-*+]\s+\[[ xX]\]/m)
  assert.match(first.candidate, /id: "task-review"/)
  assert.match(first.candidate, /status: "open"/)
  assert.match(first.candidate, /status: "completed"/)
  assert.doesNotMatch(first.candidate, /^open_tasks:/m)
  assert.match(first.candidate, /jira_url: "https:\/\/example\.invalid\/LRX-100"/)
  assert.match(first.candidate, /session_id: "ses_source"/)
})

test('draft, update sidecar, and prompt changes each invalidate a cached candidate', async () => {
  const paths = fixture()
  let calls = 0
  const generate = async () => { calls += 1; return mockGenerate() }
  const first = await stageFixture(paths, { generate })
  const hit = await stageFixture(paths, { generate })
  assert.equal(hit.cacheHit, true)
  fs.writeFileSync(paths.updatesPath, JSON.stringify({ date, updates: [
    { id: 'task-review', completed: false, text: 'LRX-100 re-review still pending' },
  ] }))
  const updatesChanged = await stageFixture(paths, { generate })
  fs.appendFileSync(paths.draftPath, '\nA new approved draft note.')
  const draftChanged = await stageFixture(paths, { generate })
  const promptChanged = await stageFixture(paths, { generate, configuration: config('changed prompt') })
  assert.equal(calls, 4)
  assert.equal(new Set([first.manifest.candidateId, updatesChanged.manifest.candidateId, draftChanged.manifest.candidateId, promptChanged.manifest.candidateId]).size, 4)
})

test('a failed generation is attempted exactly once and leaves no candidate or publication', async () => {
  const paths = fixture()
  let calls = 0
  await assert.rejects(stageFixture(paths, {
    generate: async () => { calls += 1; throw new Error('provider failure') },
  }), /provider failure/)
  await assert.rejects(stageFixture(paths, {
    generate: async () => { calls += 1; return mockGenerate() },
  }), /already failed; remediate the inputs/)
  assert.equal(calls, 1)
  assert.equal(fs.readFileSync(paths.draftPath, 'utf8'), draft)
  assert.equal(fs.existsSync(path.join(paths.root, 'content', 'journal', `${date}.md`)), false)
  const artifacts = fs.readdirSync(path.join(paths.root, '.cache', 'journal'))
  assert.equal(artifacts.some((file) => file.startsWith('candidate-') || file.startsWith('manifest-')), false)
  const markerName = artifacts.find((file) => file.startsWith('failed-'))
  assert.ok(markerName)
  const marker = fs.readFileSync(path.join(paths.root, '.cache', 'journal', markerName), 'utf8')
  assert.doesNotMatch(marker, /provider failure/)
})

test('a validation failure is not retried for identical inputs', async () => {
  const paths = fixture()
  let calls = 0
  const invalid = { ...generated, body: `${generated.body}\n- [ ] generated checkbox` }
  const generate = async () => { calls += 1; return { journal: invalid } }
  await assert.rejects(stageFixture(paths, { generate }), /must not contain checkbox lines/)
  await assert.rejects(stageFixture(paths, { generate }), /already failed; remediate the inputs/)
  assert.equal(calls, 1)
  assert.equal(fs.readFileSync(paths.draftPath, 'utf8'), draft)
})

test('invalid sidecar input fails before recording an attempted generation', async () => {
  const paths = fixture()
  const invalidUpdatesPath = path.join(paths.root, 'invalid-updates.json')
  fs.writeFileSync(invalidUpdatesPath, '{ invalid json')
  await assert.rejects(stageFixture(paths, { taskUpdatesPath: invalidUpdatesPath }), /must be valid JSON/)
  assert.equal(fs.existsSync(path.join(paths.root, '.cache', 'journal')), false)
  let calls = 0
  const valid = await stageFixture(paths, { generate: async () => { calls += 1; return mockGenerate() } })
  assert.equal(calls, 1)
  assert.equal(valid.modelCallsThisRun, 1)
})

test('external and symlink-ancestor task-update paths are rejected before generation', async () => {
  const paths = fixture()
  const outsideRoot = fs.realpathSync(fs.mkdtempSync(path.join(rootForTests, 'journal-stage-outside-')))
  fixtures.push(outsideRoot)
  const outsideUpdatesPath = path.join(outsideRoot, 'updates.json')
  fs.writeFileSync(outsideUpdatesPath, fs.readFileSync(paths.updatesPath))
  let calls = 0
  await assert.rejects(stageFixture(paths, {
    taskUpdatesPath: outsideUpdatesPath,
    generate: async () => { calls += 1; return mockGenerate() },
  }), /inside the project root/)
  assert.equal(calls, 0)

  const realUpdatesDir = path.join(paths.root, 'real-updates')
  const symlinkedUpdatesDir = path.join(paths.root, 'linked-updates')
  fs.mkdirSync(realUpdatesDir)
  fs.writeFileSync(path.join(realUpdatesDir, 'updates.json'), fs.readFileSync(paths.updatesPath))
  fs.symlinkSync(realUpdatesDir, symlinkedUpdatesDir)
  await assert.rejects(stageFixture(paths, {
    taskUpdatesPath: path.join(symlinkedUpdatesDir, 'updates.json'),
    generate: async () => { calls += 1; return mockGenerate() },
  }), /symlink in task update path/)
  assert.equal(calls, 0)
  assert.equal(fs.existsSync(path.join(paths.root, '.cache', 'journal')), false)
})

test('publishes only exact approved staged bytes and removes only the unchanged source draft', async () => {
  const paths = fixture()
  let calls = 0
  const staged = await stageFixture(paths, { generate: async () => { calls += 1; return mockGenerate() } })
  const result = publishStagedJournal({
    projectRoot: paths.root,
    candidateId: staged.manifest.candidateId,
    approveHash: staged.manifest.candidateSha256,
    configuration: config(),
  })
  assert.equal(calls, 1)
  assert.equal(result.publishedPath, path.join(paths.root, 'content', 'journal', `${date}.md`))
  assert.equal(result.draftRemoved, true)
  assert.equal(fs.readFileSync(result.publishedPath, 'utf8'), staged.candidate)
  assert.equal(fs.existsSync(paths.draftPath), false)
  assert.equal(fs.readFileSync(paths.unrelatedPath, 'utf8').startsWith('## Other'), true)
  assert.throws(() => publishStagedJournal({
    projectRoot: paths.root,
    candidateId: staged.manifest.candidateId,
    approveHash: staged.manifest.candidateSha256,
    configuration: config(),
  }), /already exists/)
})

test('bad approval hash, candidate tampering, prompt mismatch, and source/update tampering reject before publication', async () => {
  const paths = fixture()
  const staged = await stageFixture(paths)
  const publish = (approveHash = staged.manifest.candidateSha256, configuration = config()) => publishStagedJournal({
    projectRoot: paths.root,
    candidateId: staged.manifest.candidateId,
    approveHash,
    configuration,
  })
  assert.throws(() => publish('c'.repeat(64)), /Approval hash/)
  assert.throws(() => publish(staged.manifest.candidateSha256, config('changed prompt')), /configuration changed/)
  fs.appendFileSync(paths.updatesPath, ' ')
  assert.throws(() => publish(), /Task update file changed/)
  fs.writeFileSync(paths.updatesPath, JSON.stringify({ date, updates: [
    { id: 'task-review', completed: false, text: 'LRX-100 waiting on re-review' },
  ] }, null, 2))
  fs.appendFileSync(paths.draftPath, '\nchanged source')
  assert.throws(() => publish(), /Draft changed since staging/)
  assert.equal(fs.existsSync(path.join(paths.root, 'content', 'journal', `${date}.md`)), false)
})

test('sidecar changes during the commit window reject publication and preserve the draft', async () => {
  const paths = fixture()
  const staged = await stageFixture(paths)
  const originalDraft = fs.readFileSync(paths.draftPath, 'utf8')
  const publishedPath = path.join(paths.root, 'content', 'journal', `${date}.md`)
  assert.throws(() => publishStagedJournal({
    projectRoot: paths.root,
    candidateId: staged.manifest.candidateId,
    approveHash: staged.manifest.candidateSha256,
    configuration: config(),
    beforeCommit: () => fs.appendFileSync(paths.updatesPath, ' '),
  }), /Task update file changed since staging/)
  assert.equal(fs.existsSync(publishedPath), false)
  assert.equal(fs.readFileSync(paths.draftPath, 'utf8'), originalDraft)
})

test('publication rejects a task-update parent changed to a symlink before commit', async () => {
  const paths = fixture()
  const originalDraft = fs.readFileSync(paths.draftPath, 'utf8')
  const updateDirectory = path.join(paths.root, 'task-updates')
  const movedDirectory = path.join(paths.root, 'task-updates-real')
  fs.mkdirSync(updateDirectory)
  const nestedUpdatesPath = path.join(updateDirectory, 'updates.json')
  fs.writeFileSync(nestedUpdatesPath, fs.readFileSync(paths.updatesPath))
  const staged = await stageFixture(paths, { taskUpdatesPath: nestedUpdatesPath })
  const publishedPath = path.join(paths.root, 'content', 'journal', `${date}.md`)
  assert.throws(() => publishStagedJournal({
    projectRoot: paths.root,
    candidateId: staged.manifest.candidateId,
    approveHash: staged.manifest.candidateSha256,
    configuration: config(),
    beforeCommit: () => {
      fs.renameSync(updateDirectory, movedDirectory)
      fs.symlinkSync(movedDirectory, updateDirectory)
    },
  }), /symlink in task update path/)
  assert.equal(fs.existsSync(publishedPath), false)
  assert.equal(fs.readFileSync(paths.draftPath, 'utf8'), originalDraft)
})

test('source symlinks introduced during the commit window reject publication', async () => {
  const paths = fixture()
  const staged = await stageFixture(paths)
  const publishedPath = path.join(paths.root, 'content', 'journal', `${date}.md`)
  assert.throws(() => publishStagedJournal({
    projectRoot: paths.root,
    candidateId: staged.manifest.candidateId,
    approveHash: staged.manifest.candidateSha256,
    configuration: config(),
    beforeCommit: () => {
      fs.unlinkSync(paths.draftPath)
      fs.symlinkSync(paths.unrelatedPath, paths.draftPath)
    },
  }), /symlink path/)
  assert.equal(fs.existsSync(publishedPath), false)
})

test('staging refuses symlinked source drafts and journal cache directories', async () => {
  const sourcePaths = fixture()
  fs.unlinkSync(sourcePaths.draftPath)
  fs.symlinkSync(sourcePaths.unrelatedPath, sourcePaths.draftPath)
  await assert.rejects(stageFixture(sourcePaths), /symlink path/)

  const cachePaths = fixture()
  const cacheParent = path.join(cachePaths.root, '.cache')
  const externalCache = path.join(cachePaths.root, 'outside-cache')
  fs.mkdirSync(cacheParent)
  fs.mkdirSync(externalCache)
  fs.symlinkSync(externalCache, path.join(cacheParent, 'journal'))
  await assert.rejects(stageFixture(cachePaths), /symlink path/)
})

test('candidate artifact tampering and a raced destination cannot overwrite or remove the draft', async () => {
  const paths = fixture()
  const staged = await stageFixture(paths)
  const candidatePath = path.join(paths.root, '.cache', 'journal', `candidate-${staged.manifest.candidateId}.md`)
  fs.appendFileSync(candidatePath, 'tampered')
  let regenerationCalls = 0
  await assert.rejects(stageFixture(paths, {
    generate: async () => { regenerationCalls += 1; return mockGenerate() },
  }), /candidate content hash is invalid/)
  assert.equal(regenerationCalls, 0)
  assert.throws(() => publishStagedJournal({
    projectRoot: paths.root,
    candidateId: staged.manifest.candidateId,
    approveHash: staged.manifest.candidateSha256,
    configuration: config(),
  }), /Candidate artifact hash/)

  const racePaths = fixture()
  const raceCandidate = await stageFixture(racePaths)
  const finalPath = path.join(racePaths.root, 'content', 'journal', `${date}.md`)
  const sourceBefore = fs.readFileSync(racePaths.draftPath, 'utf8')
  assert.throws(() => publishStagedJournal({
    projectRoot: racePaths.root,
    candidateId: raceCandidate.manifest.candidateId,
    approveHash: raceCandidate.manifest.candidateSha256,
    configuration: config(),
    beforeCommit: () => fs.writeFileSync(finalPath, 'another publisher won'),
  }), /EEXIST/)
  assert.equal(fs.readFileSync(finalPath, 'utf8'), 'another publisher won')
  assert.equal(fs.readFileSync(racePaths.draftPath, 'utf8'), sourceBefore)
})

test('manifest corruption is rejected and CLIs are import-safe with injected dependencies', async () => {
  const paths = fixture()
  const staged = await stageFixture(paths)
  const manifestPath = path.join(paths.root, '.cache', 'journal', `manifest-${staged.manifest.candidateId}.json`)
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  manifest.destinationPath = 'content/journal/../outside.md'
  fs.writeFileSync(manifestPath, JSON.stringify(manifest))
  assert.throws(() => publishStagedJournal({
    projectRoot: paths.root,
    candidateId: staged.manifest.candidateId,
    approveHash: staged.manifest.candidateSha256,
    configuration: config(),
  }), /identity|paths/)
  const cleanManifest = { ...staged.manifest }
  cleanManifest.destinationPath = `content/journal/${date}.md`
  cleanManifest.promptConfigFingerprint = 'f'.repeat(64)
  fs.writeFileSync(manifestPath, JSON.stringify(cleanManifest))
  assert.throws(() => publishStagedJournal({
    projectRoot: paths.root,
    candidateId: staged.manifest.candidateId,
    approveHash: staged.manifest.candidateSha256,
    configuration: config(),
  }), /identity or candidate ID is corrupt/)

  const cliPaths = fixture()
  let cliCalls = 0
  const result = await runJournalStage(
    ['--date', date, '--task-updates', cliPaths.updatesPath],
    cliPaths.root,
    async () => { cliCalls += 1; return mockGenerate() },
    async () => config(),
  )
  assert.equal(cliCalls, 1)
  assert.equal(result.cacheHit, false)
  const publishResult = await runJournalPublish(
    ['--candidate', result.manifest.candidateId, '--approve-hash', result.manifest.candidateSha256],
    cliPaths.root,
    async () => config(),
  )
  assert.equal(fs.existsSync(publishResult.publishedPath), true)
})

test('manifest generation duration and hashes are type-checked and duration must be nonnegative', async () => {
  const paths = fixture()
  const staged = await stageFixture(paths)
  const manifestPath = path.join(paths.root, '.cache', 'journal', `manifest-${staged.manifest.candidateId}.json`)
  const original = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  const invalidManifests = [
    { ...original, generation: { ...original.generation, durationMs: -1 } },
    { ...original, generation: { ...original.generation, durationMs: '1' } },
    { ...original, candidateId: { value: original.candidateId } },
  ]
  for (const manifest of invalidManifests) {
    fs.writeFileSync(manifestPath, JSON.stringify(manifest))
    assert.throws(() => publishStagedJournal({
      projectRoot: paths.root,
      candidateId: staged.manifest.candidateId,
      approveHash: staged.manifest.candidateSha256,
      configuration: config(),
    }), /Staged manifest fields are invalid/)
  }
  const infiniteDuration = JSON.stringify(original).replace(/"durationMs":\s*[^,}]+/, '"durationMs":1e400')
  fs.writeFileSync(manifestPath, infiniteDuration)
  assert.throws(() => publishStagedJournal({
    projectRoot: paths.root,
    candidateId: staged.manifest.candidateId,
    approveHash: staged.manifest.candidateSha256,
    configuration: config(),
  }), /Staged manifest fields are invalid/)
  assert.equal(fs.existsSync(path.join(paths.root, 'content', 'journal', `${date}.md`)), false)
})

test('invalid calendar dates are rejected before loading configuration or generating', async () => {
  const paths = fixture()
  let configurationLoads = 0
  let generationCalls = 0
  await assert.rejects(runJournalStage(
    ['--date', '2026-02-30'],
    paths.root,
    async () => { generationCalls += 1; return mockGenerate() },
    async () => { configurationLoads += 1; return config() },
  ), /Invalid --date/)
  assert.equal(configurationLoads, 0)
  assert.equal(generationCalls, 0)
})

test('cache identity helper hashes normalized task updates', () => {
  const forward = { date, updates: [
    { id: 'task-b', completed: false },
    { id: 'task-a', completed: true },
  ] }
  const reverse = { date, updates: [...forward.updates].reverse() }
  assert.equal(journalStageInternals.normalizeUpdates(date, forward), journalStageInternals.normalizeUpdates(date, reverse))
})

test('progress and addition fields affect normalized update hashes while note order remains meaningful', () => {
  const base = { date, updates: [{ id: 'task-a', completed: false }] }
  const first = { ...base, updates: [{ id: 'task-a', completed: false, updates: [
    { date, text: 'First note' }, { text: 'Second note' },
  ] }] }
  const reversed = { ...base, updates: [{ id: 'task-a', completed: false, updates: [
    { text: 'Second note' }, { date, text: 'First note' },
  ] }] }
  const withAddition = { ...base, additions: [{
    id: 'approved-follow-up', section: 'Projects', text: 'Follow up', completed: false,
    updates: [{ date, text: 'Approved note' }], jira_url: 'https://example.invalid/1',
  }] }
  assert.notEqual(journalStageInternals.normalizeUpdates(date, first), journalStageInternals.normalizeUpdates(date, base))
  assert.notEqual(journalStageInternals.normalizeUpdates(date, first), journalStageInternals.normalizeUpdates(date, reversed))
  assert.notEqual(journalStageInternals.normalizeUpdates(date, withAddition), journalStageInternals.normalizeUpdates(date, base))
  const withContext = { ...base, updates: [{ id: 'task-a', completed: false, context: 'Release is blocked' }] }
  const withNextAction = { ...base, updates: [{ id: 'task-a', completed: false, next_action: { text: 'Request approval' } }] }
  const withFollowUp = { ...base, additions: [{ id: 'next', section: 'Projects', text: 'Request approval', completed: false, follow_up_of: 'task-a' }] }
  assert.notEqual(journalStageInternals.normalizeUpdates(date, withContext), journalStageInternals.normalizeUpdates(date, base))
  assert.notEqual(journalStageInternals.normalizeUpdates(date, withNextAction), journalStageInternals.normalizeUpdates(date, base))
  assert.notEqual(journalStageInternals.normalizeUpdates(date, withFollowUp), journalStageInternals.normalizeUpdates(date, base))
  const withRepo = { ...base, updates: [{ id: 'task-a', completed: false, repo: 'vend/monocle' }] }
  const withClearedRepo = { ...base, updates: [{ id: 'task-a', completed: false, repo: null }] }
  const withAdditionRepo = { ...base, additions: [{ id: 'next', section: 'Projects', text: 'Task', completed: false, repo: 'monocle' }] }
  assert.notEqual(journalStageInternals.normalizeUpdates(date, withRepo), journalStageInternals.normalizeUpdates(date, base))
  assert.notEqual(journalStageInternals.normalizeUpdates(date, withClearedRepo), journalStageInternals.normalizeUpdates(date, base))
  assert.notEqual(journalStageInternals.normalizeUpdates(date, withAdditionRepo), journalStageInternals.normalizeUpdates(date, base))
})

test('repo-only sidecar edits invalidate staged cache and are visible as context and decision facts', async () => {
  const paths = fixture()
  fs.writeFileSync(paths.updatesPath, JSON.stringify({ date, updates: [
    { id: 'task-review', completed: false, text: 'LRX-100 waiting on re-review' },
  ] }))
  let calls = 0
  let latestInput = ''
  const generate = async (input: { draftBody: string }) => {
    calls += 1
    latestInput = input.draftBody
    return {
      journal: {
        tags: ['testing'],
        summary: 'The re-review remains pending.',
        body: '## Projects\nThe re-review remains pending.',
      },
      usage: { inputTokens: 1, outputTokens: 1 },
    }
  }
  const first = await stageFixture(paths, { generate })
  fs.writeFileSync(paths.updatesPath, JSON.stringify({ date, updates: [
    { id: 'task-review', completed: false, text: 'LRX-100 waiting on re-review', repo: 'vend/monocle' },
  ] }))
  const second = await stageFixture(paths, { generate })
  assert.equal(calls, 2)
  assert.notEqual(first.manifest.candidateId, second.manifest.candidateId)
  assert.notEqual(first.manifest.normalizedUpdatesSha256, second.manifest.normalizedUpdatesSha256)
  assert.equal(second.cacheHit, false)
  const output = formatStageDecision(second)
  assert.match(output, /Repository context: "vend\/monocle"/)
  const candidateMetadata = second.candidate.match(/^---\n([\s\S]*?)\n---/)?.[1] ?? ''
  assert.match(candidateMetadata, /repo: "vend\/monocle"/)
  assert.match(latestInput, /Repository context \(not activity\): vend\/monocle/)
})

test('decision view exposes full validated context, next action, and progress sidecar facts', async () => {
  const paths = fixture()
  fs.writeFileSync(paths.updatesPath, JSON.stringify({ date, updates: [{
    id: 'task-review', completed: false, context: 'Release remains blocked',
    next_action: { text: 'Request approval', section: 'Operations' },
    updates: [{ date: '2026-10-19', text: 'Historical note' }],
  }] }))
  const result = await stageFixture(paths)
  const output = formatStageDecision(result)
  assert.match(output, /Context: "Release remains blocked"/)
  assert.match(output, /Next action: \{"text":"Request approval","section":"Operations"\}/)
  assert.match(output, /Progress \(2026-10-19\): Historical note/)
})

test('staged progress and additions publish exact candidate bytes and reject sidecar tampering', async () => {
  const paths = fixture()
  const approved = { date, updates: [
    { id: 'task-review', completed: false, updates: [{ date, text: 'Review remains pending' }] },
  ], additions: [{
    id: 'approved-follow-up', section: 'Projects', text: 'Follow up on LRX-100', completed: false,
    updates: [{ text: 'Explicit follow-up' }], jira_url: 'https://example.invalid/follow-up',
  }] }
  fs.writeFileSync(paths.updatesPath, JSON.stringify(approved))
  const staged = await stageFixture(paths, {
    generate: async (input) => {
      assert.match(input.draftBody, /Review remains pending/)
      assert.match(input.draftBody, /Follow up on LRX-100/)
      assert.match(input.draftBody, /Explicit follow-up/)
      return mockGenerate()
    },
  })
  const publishedPath = path.join(paths.root, 'content', 'journal', `${date}.md`)
  assert.equal(fs.existsSync(publishedPath), false)
  assert.match(staged.candidate, /id: "task-review"\n    status: "open"[\s\S]*?updates:\n      - text: "Review remains pending"\n        date: "2026-10-20"/)
  assert.match(staged.candidate, /id: "approved-follow-up"\n    status: "open"\n    jira_url: "https:\/\/example\.invalid\/follow-up"/)
  const published = publishStagedJournal({
    projectRoot: paths.root,
    candidateId: staged.manifest.candidateId,
    approveHash: staged.manifest.candidateSha256,
    configuration: config(),
  })
  assert.equal(fs.readFileSync(published.publishedPath, 'utf8'), staged.candidate)

  const tamperedPaths = fixture()
  fs.writeFileSync(tamperedPaths.updatesPath, JSON.stringify(approved))
  const tamperedStage = await stageFixture(tamperedPaths)
  fs.writeFileSync(tamperedPaths.updatesPath, JSON.stringify({
    ...approved,
    additions: [{ ...approved.additions[0], text: 'Changed after approval' }],
  }))
  assert.throws(() => publishStagedJournal({
    projectRoot: tamperedPaths.root,
    candidateId: tamperedStage.manifest.candidateId,
    approveHash: tamperedStage.manifest.candidateSha256,
    configuration: config(),
  }), /Task update file changed/)
  assert.equal(fs.existsSync(path.join(tamperedPaths.root, 'content', 'journal', `${date}.md`)), false)
})

test('stage pipeline fingerprint includes shared journal task ledger implementation', () => {
  assert.ok(journalStageInternals.pipelineSourceFiles.includes('journal-tasks.ts'))
  assert.ok(journalStageInternals.pipelineSourceFiles.includes('journal-stage.ts'))
  assert.ok(journalStageInternals.pipelineSourceFiles.includes('journal-stage-core.ts'))
  assert.ok(journalStageInternals.pipelineSourceFiles.includes('journal-revise.ts'))
})
