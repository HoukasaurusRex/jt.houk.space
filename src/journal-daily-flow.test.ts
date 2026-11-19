import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { test } from 'node:test'
import { parseAddArguments, runJournalAdd } from './journal-add.ts'
import { splitJournal } from './format-journal-core.ts'
import { applyJournalHold, previewJournalHold, readJournalBacklog } from './journal-backlog.ts'
import { collectJournalMorning } from './journal-morning.ts'
import { applyJournalStart, previewJournalStart } from './journal-start-core.ts'
import { publishStagedJournal, stageConfigurationForPrompt, stageJournal } from './journal-stage-core.ts'
import { readTaskMetadata } from './journal-tasks.ts'

const dayOne = new Date('2026-11-02T16:00:00.000Z')
const dayTwo = new Date('2026-11-03T16:00:00.000Z')
const dayThree = new Date('2026-11-04T16:00:00.000Z')

test('daily lifecycle keeps completed implementation history on its day and carries only linked remaining work', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'journal-daily-flow-')))
  const journal = path.join(root, 'content', 'journal')
  const draftFor = (date: string) => path.join(journal, `${date}.draft.md`)
  const readTasks = (file: string) => readTaskMetadata(splitJournal(fs.readFileSync(file, 'utf8')).frontmatter)
  const addWithApproval = async (args: string[], now: Date) => {
    const output: string[] = []
    const dependencies = { projectRoot: root, now, logger: { log: (line: string) => { output.push(line) } } }
    await runJournalAdd(parseAddArguments(args), dependencies)
    const approval = output.join('\n').match(/--at (\S+) --approve-hash ([a-f0-9]{64})/)
    assert.ok(approval, 'add preview must print exact approval tokens')
    await runJournalAdd(parseAddArguments([...args, '--confirm', '--at', approval[1], '--approve-hash', approval[2]]), dependencies)
  }
  const configuration = stageConfigurationForPrompt('Offline daily lifecycle fixture; no model or network.')
  const publish = async (date: string, prose: string, expectedInput: string[], taskUpdates?: Record<string, unknown>) => {
    const draftPath = draftFor(date)
    const source = fs.readFileSync(draftPath)
    const taskUpdatesPath = taskUpdates ? path.join(root, `task-updates-${date}.json`) : undefined
    if (taskUpdatesPath) fs.writeFileSync(taskUpdatesPath, JSON.stringify(taskUpdates))
    let calls = 0
    const staged = await stageJournal({
      projectRoot: root, date, configuration,
      ...(taskUpdatesPath ? { taskUpdatesPath } : {}),
      expectSourceHash: createHash('sha256').update(source).digest('hex'),
      generate: async (input) => {
        calls += 1
        for (const fact of expectedInput) assert.ok(input.draftBody.includes(fact), `generation input missing ${fact}`)
        return { journal: { tags: ['testing'], summary: prose, body: `## Projects\n\n${prose}` } }
      },
    })
    assert.equal(calls, 1, 'only the injected fake generator is called')
    assert.deepEqual(fs.readFileSync(draftPath), source, 'staging cannot change the draft')
    await publishStagedJournal({
      projectRoot: root, candidateId: staged.manifest.candidateId,
      approveHash: staged.manifest.candidateSha256, configuration,
    })
    return fs.readFileSync(path.join(journal, `${date}.md`), 'utf8')
  }
  try {
    await addWithApproval([
      '--section', 'Projects', '--context', 'Preserve compatibility with the current emitter.',
      '--task-metadata', JSON.stringify({
        ticket: 'LRX-900', pr_url: 'https://github.com/acme/register/pull/90', pr_author: 'teammate', repo: 'acme/register',
      }),
      'Implement LRX-900 event emitter on register',
    ], dayOne)
    const implementation = [...readTasks(draftFor('2026-11-02')).values()][0]
    assert.equal(implementation.status, 'open')
    assert.equal(implementation.repo, 'acme/register')
    assert.match(implementation.text, /on register$/)
    await addWithApproval([
      '--task-id', implementation.id,
      'Progress before completion: implementation is ready for final verification.',
    ], dayOne)
    const inProgress = [...readTasks(draftFor('2026-11-02')).values()][0]
    assert.equal(inProgress.status, 'open', 'progress alone does not complete a task')
    assert.deepEqual(inProgress.updates?.map((update) => update.text), [
      'Progress before completion: implementation is ready for final verification.',
    ])
    await addWithApproval([
      '--task-id', implementation.id, '--complete',
      '--context', 'Implementation is submitted in PR #90; review is pending.',
      '--next-action', 'Await review of PR #90', '--next-section', 'Projects',
      '--next-context', 'PR #90 is awaiting review.',
      'Implemented the event emitter and submitted PR #90 for review.',
    ], dayOne)
    await addWithApproval([
      '--task-id', implementation.id,
      'Post-completion progress: CI results are being recorded.',
    ], dayOne)
    const completedWithProgress = [...readTasks(draftFor('2026-11-02')).values()][0]
    assert.equal(completedWithProgress.status, 'completed', 'progress does not reopen a completed task')
    const firstPublished = await publish('2026-11-02',
      'I implemented the LRX-900 event emitter and submitted PR #90. Review of PR #90 is pending.',
      [
        'Progress before completion', 'Implemented the event emitter', 'Post-completion progress',
        'Approved sidecar: CI checks passed.',
        'Await review of PR #90', 'Approved finish-sidecar context',
      ],
      {
        date: '2026-11-02',
        updates: [{
          id: implementation.id,
          completed: true,
          context: 'Approved finish-sidecar context: implementation submitted; review pending.',
          updates: [
            { text: 'Progress before completion: implementation is ready for final verification.', date: '2026-11-02' },
            { text: 'Implemented the event emitter and submitted PR #90 for review.', date: '2026-11-02' },
            { text: 'Post-completion progress: CI results are being recorded.', date: '2026-11-02' },
            { text: 'Approved sidecar: CI checks passed.', date: '2026-11-02' },
          ],
        }],
      })
    const firstLedger = readTasks(path.join(journal, '2026-11-02.md'))
    const completedImplementation = firstLedger.get(implementation.id)
    assert.equal(completedImplementation?.status, 'completed', 'completion comes from the explicit task update')
    assert.deepEqual(completedImplementation?.updates?.map((update) => update.text), [
      'Progress before completion: implementation is ready for final verification.',
      'Implemented the event emitter and submitted PR #90 for review.',
      'Post-completion progress: CI results are being recorded.',
      'Approved sidecar: CI checks passed.',
    ])
    assert.equal(completedImplementation?.context, 'Approved finish-sidecar context: implementation submitted; review pending.')
    assert.equal(completedImplementation?.repo, 'acme/register')
    assert.equal(completedImplementation?.ticket, 'LRX-900')
    assert.equal(completedImplementation?.jira_url, 'https://lightspeedhq.atlassian.net/browse/LRX-900')
    assert.equal(completedImplementation?.pr_url, 'https://github.com/acme/register/pull/90')
    assert.equal(completedImplementation?.pr_author, 'teammate')
    assert.equal(completedImplementation?.next_action?.text, 'Await review of PR #90')

    const morning = await collectJournalMorning({
      cwd: root, now: dayTwo, args: ['--morning', '--offline'],
      runner: async () => { throw new Error('offline morning must not call external routes') },
    })
    const candidate = morning.candidates.find((item) => item.kind === 'follow-up')
    assert.equal(candidate?.source?.taskId, implementation.id)
    assert.equal(candidate?.repo, 'acme/register')
    assert.equal(candidate?.context?.text, 'Approved finish-sidecar context: implementation submitted; review pending.')
    assert.equal(candidate?.nextAction?.text, 'Await review of PR #90')
    assert.deepEqual(candidate?.updates?.map((update) => update.text), completedImplementation?.updates?.map((update) => update.text))
    assert.equal(morning.candidates.some((item) => item.kind === 'carry' && item.source?.taskId === implementation.id), false)
    const followUpOptions = { section: 'Projects', carryIds: [], followUpId: implementation.id, descriptions: [] }
    const followUp = previewJournalStart({ projectRoot: root, options: followUpOptions, now: dayTwo })
    assert.equal(fs.existsSync(draftFor('2026-11-03')), false, 'start preview is read-only')
    assert.doesNotMatch(followUp.after, /Progress before completion|Implemented the event emitter|Post-completion progress|Approved sidecar: CI checks passed/)
    applyJournalStart({ projectRoot: root, options: followUpOptions, now: dayTwo, at: followUp.at, approveHash: followUp.approveHash })
    const review = [...readTasks(draftFor('2026-11-03')).values()][0]
    assert.notEqual(review.id, implementation.id)
    assert.equal(review.follow_up_of, implementation.id)
    assert.equal(review.status, 'open')
    assert.equal(review.text, 'Await review of PR #90')
    assert.equal(review.context, 'PR #90 is awaiting review.')
    assert.equal(review.pr_author, 'teammate')
    assert.equal(review.ticket, 'LRX-900')
    assert.equal(review.repo, 'acme/register')
    assert.equal(review.pr_url, implementation.pr_url)
    assert.equal(review.jira_url, 'https://lightspeedhq.atlassian.net/browse/LRX-900')
    assert.equal(review.updates?.length ?? 0, 0)
    assert.equal(review.next_action, undefined)

    await addWithApproval([
      '--task-id', review.id, '--context', 'Still awaiting requested reviewers.', 'Clarified a reviewer question.',
    ], dayTwo)
    const beforeRepeat = fs.readFileSync(draftFor('2026-11-03'), 'utf8')
    const repeat = previewJournalStart({ projectRoot: root, options: followUpOptions, now: dayTwo })
    assert.equal(repeat.after, beforeRepeat, 'repeating selection preserves today\'s activity and context')
    const secondPublished = await publish('2026-11-03',
      'Review of PR #90 remains pending. I clarified a reviewer question.', ['Clarified a reviewer question.'])

    const carry = previewJournalStart({
      projectRoot: root, now: dayThree, options: { section: 'Projects', carryIds: [review.id], descriptions: [] },
    })
    applyJournalStart({
      projectRoot: root, now: dayThree, options: { section: 'Projects', carryIds: [review.id], descriptions: [] },
      at: carry.at, approveHash: carry.approveHash,
    })
    const remaining = readTasks(draftFor('2026-11-04')).get(review.id)
    assert.equal(remaining?.status, 'open')
    assert.equal(remaining?.repo, 'acme/register')
    assert.equal(remaining?.context, 'Still awaiting requested reviewers.')
    assert.equal(remaining?.follow_up_of, implementation.id)
    assert.equal(remaining?.updates?.length ?? 0, 0)
    assert.doesNotMatch(carry.after, /Clarified a reviewer question|Implemented the event emitter and submitted/)

    await addWithApproval([
      '--task-id', review.id, '--context', 'Day-three state updated through the task update command.',
      'Day three activity belongs to the current task.',
    ], dayThree)
    const currentDraft = fs.readFileSync(draftFor('2026-11-04'), 'utf8')
    const attemptedCarryEdit = previewJournalStart({
      projectRoot: root, now: dayThree,
      options: {
        section: 'Projects', carryIds: [review.id], descriptions: [],
        carryUpdates: [{ id: review.id, text: 'Do not replace today\'s task.', context: 'Do not replace today\'s context.' }],
      },
    })
    assert.equal(attemptedCarryEdit.after, currentDraft, 'carry-updates does not edit an existing current-draft task')
    const currentTask = readTasks(draftFor('2026-11-04')).get(review.id)
    assert.equal(currentTask?.text, 'Await review of PR #90')
    assert.equal(currentTask?.context, 'Day-three state updated through the task update command.')
    assert.deepEqual(currentTask?.updates?.map((update) => update.text), ['Day three activity belongs to the current task.'])
    assert.equal(fs.readFileSync(path.join(journal, '2026-11-02.md'), 'utf8'), firstPublished)
    assert.equal(fs.readFileSync(path.join(journal, '2026-11-03.md'), 'utf8'), secondPublished)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('finish deferral preview and decline do not write; approved moves require refreshed draft evidence', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'journal-finish-deferral-')))
  const journal = path.join(root, 'content', 'journal')
  const date = '2026-11-02'
  const draftPath = path.join(journal, `${date}.draft.md`)
  const backlogPath = path.join(root, '.opencode', 'journal', 'backlog.json')
  fs.mkdirSync(journal, { recursive: true })
  fs.writeFileSync(draftPath, [
    '---', 'title: "Finish deferral fixture"', 'tasks:',
    '  - section: "Projects"', '    text: "Defer LRX-901"', '    id: "defer-me"', '    status: "open"',
    '    updates:', '      - text: "Original progress from yesterday"', '        date: "2026-11-01"',
    '  - section: "Projects"', '    text: "Keep active LRX-902"', '    id: "stay-active"', '    status: "open"',
    '  - section: "Projects"', '    text: "Already completed LRX-903"', '    id: "already-done"', '    status: "completed"',
    '---', '', '## Projects',
    '- [ ] Defer LRX-901 <!-- task-id: defer-me -->',
    '  - 2026-11-01: Original progress from yesterday',
    '- [ ] Keep active LRX-902 <!-- task-id: stay-active -->',
    '- [x] Already completed LRX-903 <!-- task-id: already-done -->', '',
  ].join('\n'))

  try {
    const original = fs.readFileSync(draftPath)
    const oldHash = createHash('sha256').update(original).digest('hex')
    const preview = previewJournalHold(root, date, ['defer-me'], dayOne.toISOString())
    assert.match(preview.preview, /draft\.md/)
    assert.match(preview.preview, /backlog\.json/)
    assert.match(preview.preview, /Original progress from yesterday/)
    assert.deepEqual(fs.readFileSync(draftPath), original, 'preview does not move source content')
    assert.equal(fs.existsSync(backlogPath), false, 'preview does not create the backlog')
    assert.throws(() => previewJournalHold(root, date, ['already-done'], dayOne.toISOString()), /Completed task already-done cannot be deferred/)

    // Declining the exact preview means no apply call and leaves original evidence intact.
    assert.deepEqual(fs.readFileSync(draftPath), original, 'decline leaves the draft unchanged')
    assert.equal(fs.existsSync(backlogPath), false, 'decline leaves the backlog absent')

    applyJournalHold(root, date, ['defer-me'], preview.at, preview.approveHash)
    const refreshedSource = fs.readFileSync(draftPath)
    const refreshedHash = createHash('sha256').update(refreshedSource).digest('hex')
    assert.notEqual(refreshedHash, oldHash, 'approved move changes the source identity')
    const refreshedText = refreshedSource.toString('utf8')
    assert.doesNotMatch(refreshedText, /Defer LRX-901|Original progress from yesterday|task-id: defer-me/)
    assert.match(refreshedText, /Keep active LRX-902/)
    assert.match(refreshedText, /Already completed LRX-903/)
    const deferred = readJournalBacklog(root).tasks.find((entry) => entry.task.id === 'defer-me')
    assert.deepEqual(deferred?.task.updates, [{ text: 'Original progress from yesterday', date: '2026-11-01' }])
    assert.equal(deferred?.source.date, date)

    const configuration = stageConfigurationForPrompt('Offline finish-deferral fixture; no model or network.')
    let staleHashCalls = 0
    await assert.rejects(stageJournal({
      projectRoot: root, date, configuration, expectSourceHash: oldHash,
      generate: async () => {
        staleHashCalls += 1
        throw new Error('stale evidence must not invoke generation')
      },
    }), /Source draft hash does not match --expect-source-hash/)
    assert.equal(staleHashCalls, 0, 'pre-deferral hash is rejected before any model/generator call')

    let refreshedCalls = 0
    const staged = await stageJournal({
      projectRoot: root, date, configuration, expectSourceHash: refreshedHash,
      generate: async (input) => {
        refreshedCalls += 1
        assert.doesNotMatch(input.draftBody, /Defer LRX-901|Original progress from yesterday/)
        assert.match(input.draftBody, /Keep active LRX-902/)
        return { journal: { tags: ['testing'], summary: 'The refreshed active draft was prepared.', body: '## Projects\n\nThe active task remains.' } }
      },
    })
    assert.equal(refreshedCalls, 1, 'only the injected local fake generator runs for refreshed evidence')
    assert.equal(staged.manifest.draftSha256, refreshedHash)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})
