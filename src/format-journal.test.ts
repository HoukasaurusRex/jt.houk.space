import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, test } from 'node:test'
import { runFormatter } from './format-journal.ts'
import {
  applyTaskUpdates,
  formatAndPublish,
  parseFormatArguments,
  parseJournalTasks,
  parseTaskUpdates,
  patchTaskLedgerFrontmatter,
  prepareJournal,
  prepareDraftForGeneration,
  redactSessionReferences,
  renderJournalCandidate,
  validateTaskNarrative,
  type GeneratedJournal,
} from './format-journal-core.ts'
import { runFormatterAndWrap, wrapperPlan } from './format-journal-and-wrap.ts'
import { wrapMarkdownContent } from './wrap-markdown-lines.ts'
import {
  mergeTaskProgressUpdates,
  parseTaskRepo,
  readTaskMetadata,
  taskProgressLines,
} from './journal-tasks.ts'

const tempRoot = path.join(process.env.TMPDIR ?? os.tmpdir(), 'opencode')
fs.mkdirSync(tempRoot, { recursive: true })
const fixtures: string[] = []
const withFixture = (fn: (directory: string) => Promise<void>): Promise<void> => {
  const directory = fs.mkdtempSync(path.join(tempRoot, 'format-journal-test-'))
  fixtures.push(directory)
  return fn(directory)
}
afterEach(() => {
  for (const directory of fixtures.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
})

const date = '2026-10-20'
const draftText = `---
title: "Tuesday"
summary: "Draft summary"
open_tasks:
  - section: "Projects"
    text: "LRX-100 waiting on review"
    id: "task-open"
    jira_url: "https://example.invalid/LRX-100"
    pr_url: "https://example.invalid/pr/10"
    pr_author: "JT"
---

## Projects
- [ ] LRX-100 waiting on review <!-- task-id: task-open -->
- [ ] Test LRX-100 <!-- task-id: task-test -->
- [ ] Implement LRX-101; PR #11 awaiting a CI fix <!-- task-id: task-ci -->
`
const goodOutput: GeneratedJournal = {
  tags: ['testing'],
  summary: 'I completed testing for LRX-100; its re-review remains pending.',
  body: '## Projects\nI completed testing for LRX-100, while its re-review remains pending.',
}
const makeDraft = (directory: string): string => {
  const draftPath = path.join(directory, `${date}.draft.md`)
  fs.writeFileSync(draftPath, draftText)
  return draftPath
}

test('rendering rejects invented review follow-up and active-review claims without losing completed CI work', () => {
  const source = `---
title: "Thursday"
summary: ""
tags:
  - ""
---

## Projects
- [x] Check the CI follow-up for PR #7630 <!-- task-id: ci -->
  - Resolved CI issues.
- [ ] Follow up on PR #7630 review from Vicky and Zhijie <!-- task-id: review-followup -->
  - CI issues are resolved; awaiting review from Vicky and Zhijie.
`
  const prepared = prepareJournal(source, date)
  const render = (body: string, summary = 'Resolved CI issues; review is pending.') =>
    renderJournalCandidate(prepared, { tags: ['code-review'], summary, body: `## Projects\n${body}` })
  for (const claim of [
    'I followed up on PR #7630, which Vicky and Zhijie are reviewing.',
    'I followed up on PR #7630. PR #7630 is awaiting review from Vicky and Zhijie.',
    'Vicky and Zhijie are reviewing PR #7630. The review follow-up remains open.',
  ]) assert.throws(() => render(claim), /unsupported.*review|review.*unsupported/i)
  assert.throws(() => render('PR #7630 is awaiting review.', 'Vicky and Zhijie are reviewing PR #7630.'), /unsupported.*review|review.*unsupported/i)
  assert.doesNotThrow(() => render('I checked the CI follow-up for PR #7630 and resolved the CI issues. PR #7630 is awaiting review from Vicky and Zhijie; following up on that review remains open.'))
  assert.doesNotThrow(() => render('I followed up on the CI issues for PR #7630. PR #7630 is awaiting review.'))
  assert.doesNotThrow(() => render('Vicky and Zhijie are not reviewing PR #7630 yet. PR #7630 is awaiting review.'))
  const active = prepareJournal(source.replace('CI issues are resolved; awaiting review from Vicky and Zhijie.', 'Vicky and Zhijie are reviewing PR #7630.'), date)
  assert.doesNotThrow(() => renderJournalCandidate(active, { tags: [], summary: 'Review is in progress.', body: '## Projects\nVicky and Zhijie are reviewing PR #7630; the follow-up remains open.' }))
  const completed = prepareJournal(source.replace('[ ] Follow up', '[x] Follow up').replace('CI issues are resolved; awaiting review from Vicky and Zhijie.', 'Sent a review reminder.'), date)
  assert.doesNotThrow(() => renderJournalCandidate(completed, { tags: [], summary: 'Sent a review reminder.', body: '## Projects\nI followed up on PR #7630 review from Vicky and Zhijie.' }))
})

test('parses formatter arguments and applies task-update date requirements', () => {
  assert.deepEqual(parseFormatArguments(['--task-updates', 'updates.json', '--date', date]), {
    date,
    taskUpdatesPath: 'updates.json',
  })
  assert.throws(() => parseFormatArguments(['--task-updates', 'updates.json']), /requires --date/)
  assert.throws(() => parseFormatArguments(['--date', '2026-02-30']), /Invalid or duplicate/)
  assert.throws(() => wrapperPlan(['--date', date, '--unknown', 'x']), /Usage/)
  let invoked = false
  assert.equal(runFormatterAndWrap(['--task-updates', 'updates.json'], () => { invoked = true; return 0 }), 1)
  assert.equal(invoked, false)
  const calls: string[][] = []
  assert.equal(runFormatterAndWrap(['--date', date], (_command, args) => {
    calls.push(args)
    return 7
  }), 7)
  assert.equal(calls.length, 1, 'wrapping must not run when formatting fails')
  assert.deepEqual(wrapperPlan(['--date', date, '--task-updates', 'updates.json']), {
    date,
    wrapArgs: [`journal/${date}.md`],
  })
})

test('fails closed on malformed, duplicate, date-mismatched, and multiline updates', () => {
  assert.throws(() => parseTaskUpdates('{', date), /valid JSON/)
  assert.throws(() => parseTaskUpdates(JSON.stringify({ date: '2026-10-19', updates: [] }), date), /date must match/)
  assert.throws(() => parseTaskUpdates(JSON.stringify({ date, updates: [
    { id: 'x', completed: true }, { id: 'x', completed: false },
  ] }), date), /Duplicate task update id/)
  assert.throws(() => parseTaskUpdates(JSON.stringify({ date, updates: [
    { id: 'x', completed: true, text: 'line one\nline two' },
  ] }), date), /single line/)
  assert.throws(() => parseTaskUpdates(JSON.stringify({ date, updates: [], extra: true }), date), /only date, updates, and additions/)
})

test('progress helpers preserve source order, exact date/text identity, and ledger round trips', () => {
  const merged = mergeTaskProgressUpdates(
    [{ date, text: 'Ran focused tests' }, { text: 'No date supplied' }],
    [{ date, text: 'Ran focused tests' }, { date: '2026-10-21', text: 'Ran focused tests' }],
  )
  assert.deepEqual(merged, [
    { date, text: 'Ran focused tests' },
    { text: 'No date supplied' },
    { date: '2026-10-21', text: 'Ran focused tests' },
  ])
  assert.deepEqual(taskProgressLines(merged), [
    '  - 2026-10-20: Ran focused tests',
    '  - No date supplied',
    '  - 2026-10-21: Ran focused tests',
  ])
  const raw = `---\ntitle: "Progress"\n---\n\n## Projects\n- [ ] Implement the migration <!-- task-id: progress-id -->\n  - 2026-10-20: Ran focused tests\n  - No date supplied\n`
  const prepared = prepareJournal(raw, date)
  const candidate = renderJournalCandidate(prepared, {
    tags: ['work'], summary: 'I am continuing the migration.',
    body: '## Projects\nI am continuing the migration.',
  })
  const frontmatter = candidate.match(/^---\n([\s\S]*?)\n---/)?.[1] ?? ''
  assert.deepEqual(readTaskMetadata(frontmatter, date).get('progress-id')?.updates, [
    { date, text: 'Ran focused tests' }, { text: 'No date supplied' },
  ])
  const inline = readTaskMetadata([
    'tasks:', '  - section: "Projects"', '    text: "Inline"', '    id: "inline-id"',
    '    status: "open"', '    updates: [{"text":"Inline note","date":"2026-10-20"}]',
  ].join('\n'), date)
  assert.deepEqual(inline.get('inline-id')?.updates, [{ text: 'Inline note', date }])
})

test('inline progress updates do not skip the following task header', () => {
  for (const updates of ['[]', '[{"text":"Recorded activity"}]']) {
    const metadata = readTaskMetadata([
      'tasks:', '  - section: "Projects"', '    text: "First task"',
      '    id: "first-task"', '    status: "completed"', `    updates: ${updates}`,
      '  - section: "Projects"', '    text: "Second task"',
      '    id: "second-task"', '    status: "open"',
    ].join('\n'), date)
    assert.equal(metadata.size, 2)
    assert.deepEqual(metadata.get('first-task')?.updates, JSON.parse(updates))
    assert.equal(metadata.get('second-task')?.text, 'Second task')
    assert.equal(metadata.get('second-task')?.status, 'open')
  }
})

test('task context, next actions, and follow-up links round-trip; source updates survive and clears omit fields', () => {
  const raw = `---\ntitle: "Metadata"\ntasks:\n  - section: "Projects"\n    text: "Complete deployment"\n    id: "deploy"\n    status: "completed"\n    context: "Release is awaiting approval"\n    next_action:\n      text: "Request release approval"\n      section: "Operations"\n      context: "After final verification"\n    follow_up_of: "release"\n    updates:\n      - text: "Historical activity"\n        date: "2026-10-19"\n---\n\n## Projects\n- [x] Complete deployment <!-- task-id: deploy -->\n`
  const metadata = readTaskMetadata(raw.split('---')[1], date).get('deploy')
  assert.deepEqual(metadata?.next_action, {
    text: 'Request release approval', section: 'Operations', context: 'After final verification',
  })
  assert.equal(metadata?.context, 'Release is awaiting approval')
  assert.equal(metadata?.follow_up_of, 'release')
  const sourcePrepared = prepareJournal(raw, date)
  assert.match(sourcePrepared.generationInput, /2026-10-19: Historical activity/)
  assert.match(sourcePrepared.generationInput, /Background\/current context \(not activity\): Release is awaiting approval/)
  assert.match(sourcePrepared.generationInput, /Pending next action \(not completed\): Request release approval/)
  assert.match(sourcePrepared.generationInput, /Follow-up of task: release/)
  const prepared = prepareJournal(raw, date, parseTaskUpdates(JSON.stringify({ date, updates: [
    { id: 'deploy', completed: true, context: null, next_action: null },
  ] }), date))
  assert.deepEqual(prepared.tasks[0].updates, [{ text: 'Historical activity', date: '2026-10-19' }], 'metadata-only notes from this draft survive')
  assert.match(prepared.generationInput, /2026-10-19: Historical activity/)
  const candidate = renderJournalCandidate(prepared, {
    tags: [], summary: 'Completed deployment.', body: '## Projects\nI completed the deployment.',
  })
  const saved = readTaskMetadata(candidate.match(/^---\n([\s\S]*?)\n---/)![1], date).get('deploy')
  assert.equal(saved?.context, undefined)
  assert.equal(saved?.next_action, undefined)
  assert.equal(saved?.follow_up_of, 'release')
  assert.deepEqual(saved?.updates, [{ text: 'Historical activity', date: '2026-10-19' }])

  const addition = parseTaskUpdates(JSON.stringify({ date, updates: [], additions: [{
    id: 'followup', section: 'Projects', text: 'Request approval', completed: false,
    follow_up_of: 'deploy', next_action: { text: 'Wait for response' }, context: 'Approval request sent',
  }] }), date)
  assert.equal(addition.additions?.[0].follow_up_of, 'deploy')
  for (const invalid of [
    { context: 'multi\nline' },
    { next_action: { text: 'ok', extra: 'no' } },
    { next_action: { text: 'ok', section: '###' } },
    { next_action: { text: 'ok', section: '-Invalid' } },
    { follow_up_of: 'not safe!' },
  ]) assert.throws(() => parseTaskUpdates(JSON.stringify({ date, updates: [], additions: [{
    id: 'bad-addition', section: 'Projects', text: 'Task', completed: false, ...invalid,
  }] }), date))
})

test('repository identifiers are explicit, validated context and survive ledger/addition round trips', () => {
  assert.equal(parseTaskRepo(' monocle '), 'monocle')
  assert.equal(parseTaskRepo('vend/monocle'), 'vend/monocle')
  for (const invalid of [undefined, null, '', '  ', '../repo', 'a/../b', 'a/b/c', 'repo name', 'https://host/repo', 'repo\n', 'x'.repeat(201)]) {
    assert.throws(() => parseTaskRepo(invalid))
  }
  const raw = `---\ntitle: "Repo"\ntasks:\n  - section: "Projects"\n    text: "Text mentions vend/other but no explicit repo"\n    id: "repo-task"\n    status: "open"\n    repo: "vend/monocle"\n---\n\n## Projects\n- [ ] Text mentions vend/other but no explicit repo <!-- task-id: repo-task -->\n`
  const prepared = prepareJournal(raw, date)
  assert.equal(prepared.tasks[0].repo, 'vend/monocle')
  assert.match(prepared.generationInput, /Repository context \(not activity\): vend\/monocle/)
  assert.match(prepared.tasks[0].text, /vend\/other/)
  const set = prepareJournal(raw, date, parseTaskUpdates(JSON.stringify({ date, updates: [
    { id: 'repo-task', completed: false, repo: 'monocle' },
  ] }), date))
  assert.equal(set.tasks[0].repo, 'monocle')
  assert.match(set.generationInput, /Repository context \(not activity\): monocle/)
  const setCandidate = renderJournalCandidate(set, {
    tags: [], summary: 'The task remains open.', body: '## Projects\nThe task remains open.',
  })
  assert.equal(readTaskMetadata(setCandidate.match(/^---\n([\s\S]*?)\n---/)![1], date).get('repo-task')?.repo, 'monocle')
  const cleared = prepareJournal(raw, date, parseTaskUpdates(JSON.stringify({ date, updates: [
    { id: 'repo-task', completed: false, text: 'Preserve vend/other as task text', repo: null },
  ] }), date))
  assert.doesNotMatch(cleared.generationInput, /Repository context \(not activity\)/)
  const candidate = renderJournalCandidate(cleared, {
    tags: [], summary: 'The task remains open.', body: '## Projects\nThe task remains open.',
  })
  const saved = readTaskMetadata(candidate.match(/^---\n([\s\S]*?)\n---/)![1], date).get('repo-task')
  assert.equal(saved?.repo, undefined, 'an explicit clear must not resurrect source-ledger metadata')
  assert.equal(saved?.text, 'Preserve vend/other as task text')
  assert.match(candidate, /text: "Preserve vend\/other as task text"/)

  const addition = parseTaskUpdates(JSON.stringify({ date, updates: [], additions: [
    { id: 'repo-addition', section: 'Projects', text: 'Added task', completed: false, repo: 'mono.core/repo_name-1' },
  ] }), date)
  const added = prepareJournal(raw, date, addition)
  assert.match(added.generationInput, /Repository context \(not activity\): mono\.core\/repo_name-1/)
  const addedCandidate = renderJournalCandidate(added, {
    tags: [], summary: 'The task remains open.', body: '## Projects\nThe task remains open.',
  })
  assert.equal(readTaskMetadata(addedCandidate.match(/^---\n([\s\S]*?)\n---/)![1], date).get('repo-addition')?.repo, 'mono.core/repo_name-1')
})

test('review qualifiers in next_action constrain unsupported active-review claims in body and summary', () => {
  const raw = `---\ntitle: "Completed work with pending review"\ntasks:\n  - section: "Projects"\n    text: "Implement LRX-600 integration"\n    id: "implementation-600"\n    status: "completed"\n    next_action:\n      text: "Awaiting review for LRX-600"\n---\n\n## Projects\n- [x] Implement LRX-600 integration <!-- task-id: implementation-600 -->\n`
  const tasks = prepareJournal(raw, date).tasks
  const factual = 'I completed the LRX-600 integration; its review remains pending.'
  assert.doesNotThrow(() => validateTaskNarrative(factual, `## Projects\n${factual}`, tasks))
  assert.throws(() => validateTaskNarrative('Completed the integration.', '## Projects\nReviewers are actively reviewing LRX-600.', tasks), /unsupported active-review claim/)
  assert.throws(() => validateTaskNarrative('Reviewers are actively reviewing LRX-600.', `## Projects\n${factual}`, tasks), /unsupported active-review claim/)
})

test('checkbox child bullets and wrapped continuations are progress; nested checkboxes stay independent', () => {
  const body = [
    '## Projects',
    '- [x] Implement LRX-20; PR #20 awaits CI <!-- task-id: parent -->',
    '  - 2026-10-20: CI is still pending',
    '    while the deployment logs are being reviewed.',
    '  - Added a local regression fixture',
    '  - <!-- hidden comment, not progress -->',
    '  - [ ] Follow-up task <!-- task-id: child -->',
    '    - 2026-10-21: Follow-up remains open',
    '- Unrelated section bullet',
    '```md',
    '  - Code sample is not a progress note',
    '  - [ ] Fake checkbox <!-- task-id: fake -->',
    '```',
    '<!--',
    '  - Comment is not a progress note',
    '  - [ ] Hidden checkbox <!-- task-id: hidden -->',
    '-->',
    'Section prose is not a task update.',
  ].join('\n')
  const tasks = parseJournalTasks(body, date).tasks
  assert.deepEqual(tasks.map((task) => task.id), ['parent', 'child'])
  assert.equal(tasks[0].completed, true)
  assert.deepEqual(tasks[0].updates, [
    { date, text: 'CI is still pending while the deployment logs are being reviewed.' },
    { text: 'Added a local regression fixture' },
  ])
  assert.equal(tasks[1].completed, false)
  assert.deepEqual(tasks[1].updates, [{ date: '2026-10-21', text: 'Follow-up remains open' }])
  const generationInput = prepareDraftForGeneration(body, tasks)
  assert.match(generationInput, /  - 2026-10-20: CI is still pending while the deployment logs are being reviewed\./)
  assert.doesNotMatch(generationInput, /    while the deployment logs/)
  assert.match(generationInput, /    - 2026-10-21: Follow-up remains open/)
})

test('approved progress replacement removes old body and metadata notes from generation input without draft writes', async () => {
  await withFixture(async (directory) => {
    const draftPath = makeDraft(directory)
    const source = draftText
      .replace('open_tasks:\n  - section: "Projects"\n    text: "LRX-100 waiting on review"\n    id: "task-open"\n    jira_url: "https://example.invalid/LRX-100"\n    pr_url: "https://example.invalid/pr/10"\n    pr_author: "JT"', 'tasks:\n  - section: "Projects"\n    text: "LRX-100 waiting on review"\n    id: "task-open"\n    status: "open"\n  - section: "Projects"\n    text: "Test LRX-100"\n    id: "task-test"\n    status: "open"\n    updates:\n      - text: "Old metadata note"')
      .replace('- [ ] Test LRX-100 <!-- task-id: task-test -->', '- [ ] Test LRX-100 <!-- task-id: task-test -->\n  - Old body note')
    fs.writeFileSync(draftPath, source)
    let generatedInput = ''
    await formatAndPublish({
      draftPath,
      date,
      updates: { date, updates: [{ id: 'task-test', completed: true, updates: [{ date, text: 'Approved replacement note' }] }] },
      contextEntries: [],
      generate: async (input) => {
        generatedInput = input
        assert.equal(fs.readFileSync(draftPath, 'utf8'), source)
        return goodOutput
      },
    })
    assert.match(generatedInput, /  - 2026-10-20: Approved replacement note/)
    assert.doesNotMatch(generatedInput, /Old metadata note|Old body note/)
    assert.equal(fs.readFileSync(path.join(directory, `${date}.md`), 'utf8').includes('Approved replacement note'), true)
  })
})

test('explicit additions carry approved status, progress, links, and section without changing draft source', async () => {
  await withFixture(async (directory) => {
    const draftPath = makeDraft(directory)
    const before = fs.readFileSync(draftPath, 'utf8')
    const updates = parseTaskUpdates(JSON.stringify({ date, updates: [], additions: [{
      id: 'approved-follow-up', section: 'Projects', text: 'Follow up on LRX-101', completed: false,
      updates: [{ date, text: 'Explicitly approved follow-up' }], ticket: 'LRX-101',
      jira_url: 'https://example.invalid/LRX-101', pr_url: 'https://example.invalid/pr/101', pr_author: 'JT',
    }] }), date)
    const prepared = prepareJournal(before, date, updates)
    assert.match(prepared.generationInput, /- \[ \] Follow up on LRX-101 <!-- task-id: approved-follow-up -->/)
    assert.match(prepared.generationInput, /  - 2026-10-20: Explicitly approved follow-up/)
    assert.equal(fs.readFileSync(draftPath, 'utf8'), before)
    const candidate = renderJournalCandidate(prepared, {
      tags: ['work'], summary: 'I captured the explicit LRX-101 follow-up.',
      body: '## Projects\nI captured the explicit LRX-101 follow-up.',
    })
    const frontmatter = candidate.match(/^---\n([\s\S]*?)\n---/)?.[1] ?? ''
    const addition = readTaskMetadata(frontmatter, date).get('approved-follow-up')
    assert.equal(addition?.status, 'open')
    assert.equal(addition?.section, 'Projects')
    assert.equal(addition?.jira_url, 'https://example.invalid/LRX-101')
    assert.equal(addition?.pr_url, 'https://example.invalid/pr/101')
    assert.equal(addition?.pr_author, 'JT')
    assert.deepEqual(addition?.updates, [{ date, text: 'Explicitly approved follow-up' }])
    assert.equal(fs.readFileSync(draftPath, 'utf8'), before)
  })
})

test('progress outcomes never change checkbox status and follow-up tasks require explicit additions', () => {
  const raw = `---\ntitle: "Outcomes"\n---\n\n## Projects\n- [ ] Fix CI for LRX-200 <!-- task-id: ci-task -->\n  - 2026-10-20: CI is still pending; PR #20 review remains open.\n- [ ] Finish overall project LRX-200 <!-- task-id: broad-task -->\n  - 2026-10-20: Milestone A is complete.\n`
  const sidecar = parseTaskUpdates(JSON.stringify({
    date,
    updates: [{ id: 'ci-task', completed: true, updates: [{ date, text: 'CI action is complete; PR #20 review is still pending.' }] }],
    additions: [{ id: 'review-follow-up', section: 'Projects', text: 'Review PR #20', completed: false }],
  }), date)
  const prepared = prepareJournal(raw, date, sidecar)
  const candidate = renderJournalCandidate(prepared, {
    tags: ['work'],
    summary: 'I finished the CI action; PR #20 review remains pending. Milestone A is complete, but the overall project remains open.',
    body: '## Projects\nI finished the CI action; PR #20 review remains pending. Milestone A is complete, but the overall project remains open.',
  })
  const frontmatter = candidate.match(/^---\n([\s\S]*?)\n---/)?.[1] ?? ''
  const ledger = readTaskMetadata(frontmatter, date)
  assert.equal(ledger.get('ci-task')?.status, 'completed')
  assert.deepEqual(ledger.get('ci-task')?.updates, [{ date, text: 'CI action is complete; PR #20 review is still pending.' }])
  assert.equal(ledger.get('broad-task')?.status, 'open')
  assert.equal(ledger.get('review-follow-up')?.status, 'open')
  assert.equal(ledger.size, 3)
})

test('addition dates, safe IDs, existing sections, and ID collisions reject before generation', async () => {
  const malformedSidecars = [
    { date, updates: [], additions: [{ id: 'new-id', section: 'Projects', text: 'New', completed: false, updates: [{ date: '2026-02-30', text: 'Bad date' }] }] },
    { date, updates: [], additions: [{ id: '../unsafe', section: 'Projects', text: 'New', completed: false }] },
  ]
  assert.throws(() => parseTaskUpdates(JSON.stringify(malformedSidecars[0]), date), /date must be a real/)
  assert.throws(() => parseTaskUpdates(JSON.stringify(malformedSidecars[1]), date), /safe task ID/)
  const invalidSidecars = [
    { date, updates: [], additions: [{ id: 'new-id', section: 'Missing', text: 'New', completed: false }] },
    { date, updates: [], additions: [{ id: 'task-open', section: 'Projects', text: 'Collision', completed: false }] },
  ]
  for (const sidecar of invalidSidecars) {
    await withFixture(async (directory) => {
      const draftPath = makeDraft(directory)
      let calls = 0
      await assert.rejects(formatAndPublish({
        draftPath,
        date,
        updates: parseTaskUpdates(JSON.stringify(sidecar), date),
        contextEntries: [],
        generate: async () => { calls += 1; return goodOutput },
      }), /existing section|collides with an existing task/)
      assert.equal(calls, 0)
      assert.equal(fs.existsSync(path.join(directory, `${date}.md`)), false)
    })
  }
})

test('unknown update IDs are rejected before generation and preserve source bytes', async () => {
  await withFixture(async (directory) => {
    const draftPath = makeDraft(directory)
    const before = fs.readFileSync(draftPath, 'utf8')
    let modelCalled = false
    await assert.rejects(formatAndPublish({
      draftPath,
      date,
      updates: { date, updates: [{ id: 'unknown', completed: true }] },
      contextEntries: [],
      generate: async () => { modelCalled = true; return goodOutput },
    }), /Unknown task update id/)
    assert.equal(modelCalled, false)
    assert.equal(fs.readFileSync(draftPath, 'utf8'), before)
    assert.equal(fs.existsSync(path.join(directory, `${date}.md`)), false)
  })
})

test('generation receives updated task state/text and line-safe session redaction without mutating the draft', async () => {
  await withFixture(async (directory) => {
    const draftPath = makeDraft(directory)
    const source = draftText.replace(
      '## Projects\n',
      '## Projects\nFirst paragraph (session ses_private1).\n\nSecond paragraph.\n',
    )
    fs.writeFileSync(draftPath, source)
    let generatedInput = ''
    let generatedContext: string[] = []
    await formatAndPublish({
      draftPath,
      date,
      updates: { date, updates: [
        { id: 'task-test', completed: true, text: 'Test LRX-100 after update' },
      ] },
      contextEntries: ['Prior paragraph (session ses_private2).\n\nNext paragraph.'],
      generate: async (input, context) => {
        generatedInput = input
        generatedContext = context
        assert.equal(fs.readFileSync(draftPath, 'utf8'), source)
        return goodOutput
      },
    })
    assert.match(generatedInput, /First paragraph\.\n\nSecond paragraph\./)
    assert.match(generatedInput, /- \[x\] Test LRX-100 after update <!-- task-id: task-test -->/)
    assert.doesNotMatch(generatedInput, /ses_private1/)
    assert.match(generatedContext[0], /Prior paragraph\.\n\nNext paragraph\./)
    assert.doesNotMatch(generatedContext[0], /ses_private2/)
    assert.equal(fs.existsSync(path.join(directory, `${date}.md`)), true)
  })
  const structured = '## Projects\n  - [ ] Task (session ses_private3) <!-- task-id: safe -->\n\nParagraph.\n'
  const redacted = redactSessionReferences(structured)
  assert.equal(redacted.split('\n').length, structured.split('\n').length)
  assert.match(redacted, /^## Projects\n  - \[ \] Task <!-- task-id: safe -->/)
})

test('invalid update file is rejected by orchestration before model calls or journal writes', async () => {
  await withFixture(async (directory) => {
    const draftPath = makeDraft(directory)
    const updatePath = path.join(directory, 'updates.json')
    fs.writeFileSync(updatePath, JSON.stringify({ date, updates: [{ id: 'task-open', completed: 'yes' }] }))
    const before = fs.readFileSync(draftPath, 'utf8')
    let modelCalled = false
    const succeeded = await runFormatter(
      ['--date', date, '--task-updates', updatePath],
      directory,
      async () => { modelCalled = true; return goodOutput },
    )
    assert.equal(succeeded, false)
    assert.equal(modelCalled, false)
    assert.equal(fs.readFileSync(draftPath, 'utf8'), before)
    assert.equal(fs.existsSync(path.join(directory, `${date}.md`)), false)
  })
})

test('preserves the draft and creates no publication when generated headings are rejected', async () => {
  await withFixture(async (directory) => {
    const draftPath = makeDraft(directory)
    let calls = 0
    const before = fs.readFileSync(draftPath, 'utf8')
    await assert.rejects(formatAndPublish({
      draftPath,
      date,
      contextEntries: [],
      generate: async () => { calls += 1; return { ...goodOutput, body: '## Wrong section\nProse.' } },
    }), /headings do not match/)
    assert.equal(calls, 1)
    assert.equal(fs.readFileSync(draftPath, 'utf8'), before)
    assert.equal(fs.existsSync(path.join(directory, `${date}.md`)), false)
  })
  await withFixture(async (directory) => {
    const draftPath = makeDraft(directory)
    await assert.rejects(formatAndPublish({
      draftPath,
      date,
      contextEntries: [],
      generate: async () => ({ ...goodOutput, body: '##\nMissing heading title.' }),
    }), /Malformed generated section heading/)
    assert.equal(fs.readFileSync(draftPath, 'utf8'), draftText)
    assert.equal(fs.existsSync(path.join(directory, `${date}.md`)), false)
  })
})

test('rejects a contradictory generation once and leaves the draft and destination untouched', async () => {
  await withFixture(async (directory) => {
    const draftPath = makeDraft(directory)
    const before = fs.readFileSync(draftPath, 'utf8')
    let calls = 0
    await assert.rejects(formatAndPublish({
      draftPath,
      date,
      updates: { date, updates: [{ id: 'task-test', completed: true }] },
      contextEntries: [],
      generate: async () => {
        calls += 1
        return { ...goodOutput, summary: 'I am still testing LRX-100.' }
      },
    }), /contradicts checkbox task task-test/)
    assert.equal(calls, 1)
    assert.equal(fs.readFileSync(draftPath, 'utf8'), before)
    assert.equal(fs.existsSync(path.join(directory, `${date}.md`)), false)
  })
})

test('rejects generated checkbox lines rather than silently discarding mutated or invented tasks', async () => {
  for (const checkbox of [
    '- [x] Test LRX-100 <!-- task-id: task-test -->',
    '- [ ] Invented unrelated work <!-- task-id: invented -->',
  ]) {
    await withFixture(async (directory) => {
      const draftPath = makeDraft(directory)
      const before = fs.readFileSync(draftPath, 'utf8')
      await assert.rejects(formatAndPublish({
        draftPath,
        date,
        contextEntries: [],
        generate: async () => ({ ...goodOutput, body: `## Projects\n${checkbox}\nProse.` }),
      }), /must not contain checkbox lines/)
      assert.equal(fs.readFileSync(draftPath, 'utf8'), before)
      assert.equal(fs.existsSync(path.join(directory, `${date}.md`)), false)
    })
  }
})

test('refuses to overwrite a published entry or publish after the draft changes during generation', async () => {
  await withFixture(async (directory) => {
    const draftPath = makeDraft(directory)
    const finalPath = path.join(directory, `${date}.md`)
    fs.writeFileSync(finalPath, 'existing published data')
    let modelCalled = false
    await assert.rejects(formatAndPublish({
      draftPath,
      date,
      contextEntries: [],
      generate: async () => { modelCalled = true; return goodOutput },
    }), /already exists/)
    assert.equal(modelCalled, false)
    assert.equal(fs.readFileSync(finalPath, 'utf8'), 'existing published data')
  })
  await withFixture(async (directory) => {
    const draftPath = makeDraft(directory)
    const before = fs.readFileSync(draftPath, 'utf8')
    await assert.rejects(formatAndPublish({
      draftPath,
      date,
      updates: { date, updates: [{ id: 'task-test', completed: true }] },
      contextEntries: [],
      generate: async () => goodOutput,
      beforePublish: () => fs.appendFileSync(draftPath, '\nconcurrent edit'),
    }), /Draft changed while formatting/)
    assert.equal(fs.readFileSync(draftPath, 'utf8'), `${before}\nconcurrent edit`)
    assert.equal(fs.existsSync(path.join(directory, `${date}.md`)), false)
  })
  await withFixture(async (directory) => {
    const draftPath = makeDraft(directory)
    const finalPath = path.join(directory, `${date}.md`)
    const before = fs.readFileSync(draftPath, 'utf8')
    await assert.rejects(formatAndPublish({
      draftPath,
      date,
      updates: { date, updates: [{ id: 'task-test', completed: true }] },
      contextEntries: [],
      generate: async () => goodOutput,
      beforePublish: () => fs.writeFileSync(finalPath, 'racing publication'),
    }))
    assert.equal(fs.readFileSync(finalPath, 'utf8'), 'racing publication')
    assert.equal(fs.readFileSync(draftPath, 'utf8'), before)
  })
})

test('publishes prose-only body and writes checkbox-derived status for every task', async () => {
  await withFixture(async (directory) => {
    const draftPath = makeDraft(directory)
    const source = draftText.replace('    pr_author: "JT"', '    pr_author: "JT"\n    session_id: "ses_task"')
    fs.writeFileSync(draftPath, source)
    const updates = parseTaskUpdates(JSON.stringify({ date, updates: [
      { id: 'task-open', completed: false, text: 'LRX-100 re-review pending' },
      { id: 'task-test', completed: true },
    ] }), date)
    await formatAndPublish({
      draftPath,
      date,
      updates,
      contextEntries: [],
      generate: async () => ({
        tags: ['testing'],
        summary: 'I completed testing for LRX-100, while its re-review remains pending. I implemented LRX-101; PR #11 is awaiting a CI fix.',
        body: '## Projects\nI completed testing for LRX-100, while its re-review remains pending. I implemented LRX-101; PR #11 is awaiting a CI fix.',
      }),
    })
    const published = fs.readFileSync(path.join(directory, `${date}.md`), 'utf8')
    const [, body] = published.split(/\r?\n---\r?\n\r?\n/)
    assert.equal(body, '## Projects\nI completed testing for LRX-100, while its re-review remains pending. I implemented LRX-101; PR #11 is awaiting a CI fix.\n')
    assert.doesNotMatch(body, /^\s*[-*+]\s+\[[ xX]\]/m)
    assert.deepEqual([...body.matchAll(/^##.*$/gm)].map(([heading]) => heading), ['## Projects'])
    assert.match(published, /jira_url: "https:\/\/example\.invalid\/LRX-100"/)
    assert.match(published, /pr_url: "https:\/\/example\.invalid\/pr\/10"/)
    assert.match(published, /pr_author: "JT"/)
    assert.match(published, /session_id: "ses_task"/)
    const ledger = published.match(/tasks:\n([\s\S]*?)\n---/)?.[1] ?? ''
    assert.match(ledger, /section: "Projects"\n    text: "LRX-100 re-review pending"\n    id: "task-open"\n    status: "open"/)
    assert.match(ledger, /id: "task-test"\n    status: "completed"/)
    assert.match(ledger, /id: "task-ci"\n    status: "open"/)
    assert.doesNotMatch(published, /^open_tasks:/m)
    assert.equal(fs.existsSync(draftPath), false)
  })
})

test('retains completed ledger records when every task is complete', async () => {
  await withFixture(async (directory) => {
    const draftPath = makeDraft(directory)
    const updates = parseTaskUpdates(JSON.stringify({ date, updates: [
      { id: 'task-open', completed: true },
      { id: 'task-test', completed: true },
      { id: 'task-ci', completed: true },
    ] }), date)
    await formatAndPublish({
      draftPath,
      date,
      updates,
      contextEntries: [],
      generate: async () => ({
        tags: ['testing'],
        summary: 'I finished the LRX-100 re-review and testing, and implemented LRX-101 while addressing PR #11 CI.',
        body: '## Projects\nI finished the LRX-100 re-review and testing, and implemented LRX-101 while addressing PR #11 CI.',
      }),
    })
    const published = fs.readFileSync(path.join(directory, `${date}.md`), 'utf8')
    const body = published.split(/\r?\n---\r?\n\r?\n/)[1]
    assert.ok(body)
    assert.doesNotMatch(body, /^\s*[-*+]\s+\[[ xX]\]/m)
    assert.doesNotMatch(published, /^open_tasks:/m)
    const ledger = published.match(/tasks:\n([\s\S]*?)\n---/)?.[1] ?? ''
    assert.equal((ledger.match(/status: "completed"/g) ?? []).length, 3)
    assert.doesNotMatch(ledger, /status: "open"/)
  })
})

test('writes the full six-task ledger with five completed and one open from checkboxes and sidecar only', () => {
  const tasks = ['One', 'Two', 'Three', 'Four', 'Five', 'Six']
  const body = `## Projects\n${tasks.map((label, index) => `- [ ] ${label} <!-- task-id: stable-${index + 1} -->`).join('\n')}`
  const raw = `---\ntitle: "Six tasks"\nopen_tasks:\n  - section: "Projects"\n    text: "Six"\n    id: "stable-6"\n    jira_url: "https://example.invalid/LRX-6"\n    pr_url: "https://example.invalid/pr/6"\n    pr_author: "JT"\n    session_id: "ses_six"\n---\n\n${body}`
  const updates = parseTaskUpdates(JSON.stringify({ date, updates: tasks.slice(0, 5).map((_, index) => ({
    id: `stable-${index + 1}`, completed: true,
  })) }), date)
  const prepared = prepareJournal(raw, date, updates)
  const candidate = renderJournalCandidate(prepared, {
    tags: ['work'],
    summary: 'I finished the first five tasks and completed Six.',
    body: '## Projects\nI finished the first five tasks and completed Six.',
  })
  const frontmatter = candidate.match(/^---\n([\s\S]*?)\n---/)?.[1] ?? ''
  const ledger = readTaskMetadata(frontmatter, date)
  assert.deepEqual([...ledger.values()].map(({ id, status }) => [id, status]), [
    ['stable-1', 'completed'], ['stable-2', 'completed'], ['stable-3', 'completed'],
    ['stable-4', 'completed'], ['stable-5', 'completed'], ['stable-6', 'open'],
  ])
  assert.equal(ledger.get('stable-6')?.section, 'Projects')
  assert.equal(ledger.get('stable-6')?.jira_url, 'https://example.invalid/LRX-6')
  assert.equal(ledger.get('stable-6')?.pr_url, 'https://example.invalid/pr/6')
  assert.equal(ledger.get('stable-6')?.pr_author, 'JT')
  assert.equal(ledger.get('stable-6')?.session_id, 'ses_six')
  assert.match(candidate, /^tasks:/m)
  assert.doesNotMatch(candidate, /^open_tasks:/m)
  assert.doesNotMatch(candidate.split(/\r?\n---\r?\n\r?\n/)[1] ?? '', /^\s*[-*+]\s+\[[ xX]\]/m)
})

test('on-hold is preserved by formatting and cannot enter normal generation while active in a draft', () => {
  const source = `---\ntasks:\n  - section: "Projects"\n    text: "Parked task"\n    id: "parked"\n    status: "on-hold"\n---\n\n## Projects\n- [ ] Parked task <!-- task-id: parked -->\n`
  const parsed = readTaskMetadata('tasks:\n  - section: "Projects"\n    text: "Parked task"\n    id: "parked"\n    status: "on-hold"\n')
  const formatted = patchTaskLedgerFrontmatter('---\ntasks:\n  - section: "Projects"\n    text: "Parked task"\n    id: "parked"\n    status: "on-hold"\n---\n', [{ ...parsed.get('parked')!, status: 'on-hold' }])
  assert.match(formatted, /status: "on-hold"/)
  assert.throws(() => prepareJournal(source, date), /must be activated from the backlog/)
  assert.throws(() => prepareJournal(source.replace('- [ ]', '- [x]'), date), /cannot have a checked checkbox/)
})

test('canonical empty tasks masks legacy metadata and invalid statuses or duplicate IDs fail closed', () => {
  assert.equal(readTaskMetadata([
    'tasks: []',
    'open_tasks:',
    '  - section: "Projects"',
    '    text: "Legacy task"',
    '    id: "legacy-id"',
  ].join('\n')).size, 0)
  const invalidStatus = [
    'tasks:', '  - section: "Projects"', '    text: "Task"', '    id: "same"', '    status: "pending"',
  ].join('\n')
  assert.throws(() => readTaskMetadata(invalidStatus), /Invalid canonical task status/)
  const duplicateIds = [
    'tasks:',
    '  - section: "Projects"', '    text: "First"', '    id: "same"', '    status: "open"',
    '  - section: "Projects"', '    text: "Second"', '    id: "same"', '    status: "completed"',
  ].join('\n')
  assert.throws(() => readTaskMetadata(duplicateIds), /Duplicate canonical task ID/)
  const invalidProgress = [
    'tasks:', '  - section: "Projects"', '    text: "Task"', '    id: "one"', '    status: "open"',
    '    updates:', '      - text: "Progress"', '        actor: "unknown"',
  ].join('\n')
  assert.throws(() => readTaskMetadata(invalidProgress), /Unsupported nested task progress field/)
  const invalidProgressDate = [
    'tasks:', '  - section: "Projects"', '    text: "Task"', '    id: "one"', '    status: "open"',
    '    updates:', '      - text: "Progress"', '        date: "2026-02-30"',
  ].join('\n')
  assert.throws(() => readTaskMetadata(invalidProgressDate), /real YYYY-MM-DD/)
})

test('invalid canonical task ledgers fail before generation or publication', async () => {
  const invalidLedgers = [
    'tasks:\n  - section: "Projects"\n    text: "Task"\n    id: "one"\n    status: "pending"',
    'tasks:\n  - section: "Projects"\n    text: "First"\n    id: "same"\n    status: "open"\n  - section: "Projects"\n    text: "Second"\n    id: "same"\n    status: "completed"',
  ]
  for (const ledger of invalidLedgers) {
    await withFixture(async (directory) => {
      const draftPath = makeDraft(directory)
      fs.writeFileSync(draftPath, `---\n${ledger}\n---\n\n## Projects\n- [ ] Task <!-- task-id: task-open -->\n`)
      let calls = 0
      await assert.rejects(formatAndPublish({
        draftPath,
        date,
        contextEntries: [],
        generate: async () => { calls += 1; return goodOutput },
      }), /Invalid canonical task status|Duplicate canonical task ID/)
      assert.equal(calls, 0)
      assert.equal(fs.existsSync(path.join(directory, `${date}.md`)), false)
    })
  }
})

test('migrates legacy open_tasks into one canonical ledger while preserving linked metadata', () => {
  const parsed = parseJournalTasks('## Projects\n- [ ] LRX-100 original <!-- task-id: keep -->', date)
  const inline = 'title: "Example"\ntasks: []\nsummary: "Old"'
  const first = patchTaskLedgerFrontmatter(inline, parsed.tasks)
  assert.equal(first.match(/^tasks:/gm)?.length, 1)
  const duplicatedLegacy = [
    'title: "Example"',
    'open_tasks: []',
    'open_tasks:',
    '  - section: "Projects"',
    '    text: "stale"',
    '    id: "keep"',
    'summary: "Old"',
  ].join('\n')
  const deduplicated = patchTaskLedgerFrontmatter(duplicatedLegacy, parsed.tasks)
  assert.equal(deduplicated.match(/^tasks:/gm)?.length, 1)
  assert.doesNotMatch(deduplicated, /^open_tasks:/m)
  const existingBlock = [
    'title: "Example"',
    'open_tasks:',
    '  - section: "Projects"',
    '    text: "LRX-100 original"',
    '    id: "keep"',
    '    session_id: "ses_retained"',
    '    jira_url: "https://example.invalid/LRX-100"',
    'summary: "Old"',
  ].join('\n')
  applyTaskUpdates(parsed.tasks, [{ id: 'keep', completed: false, text: 'LRX-100 edited' }])
  const second = patchTaskLedgerFrontmatter(existingBlock, parsed.tasks)
  assert.equal(second.match(/^tasks:/gm)?.length, 1)
  assert.match(second, /session_id: "ses_retained"/)
  assert.match(second, /jira_url: "https:\/\/example\.invalid\/LRX-100"/)
  assert.match(second, /text: "LRX-100 edited"/)
  assert.match(second, /status: "open"/)
  const repeated = patchTaskLedgerFrontmatter(second, parsed.tasks)
  assert.equal(repeated.match(/^tasks:/gm)?.length, 1)
})

test('rejects selected explicit task/status contradictions without conflating same-ticket tasks', () => {
  const tasks = parseJournalTasks(`## Projects\n- [x] Review PR #10 for LRX-100 <!-- task-id: review -->\n- [ ] LRX-100 waiting on re-review <!-- task-id: pending-review -->\n- [x] Test LRX-100 <!-- task-id: test -->\n- [x] Implement LRX-101; PR #11 awaiting a CI fix <!-- task-id: ci -->`, date).tasks
  assert.throws(() => validateTaskNarrative('I reviewed PR #10; review is still pending.', '## Projects\nThe review of PR #10 is awaiting review.', tasks), /contradicts checkbox task review/)
  assert.throws(() => validateTaskNarrative('PR #10 review is still pending.', '## Projects\nI completed review of PR #10.', tasks), /contradicts checkbox task review/)
  assert.throws(() => validateTaskNarrative('I completed the re-review for LRX-100.', '## Projects\nThe re-review is complete.', tasks), /contradicts checkbox task pending-review/)
  assert.throws(() => validateTaskNarrative('PR #11 is merged after CI passed.', '## Projects\nThe CI passed and PR #11 is ready.', tasks), /pending CI qualifier/)
  assert.throws(() => validateTaskNarrative('PR #11 is ready for review.', '## Projects\nPR #11 is ready.', tasks), /pending CI qualifier/)
  assert.throws(() => validateTaskNarrative('Testing continues for LRX-100.', '## Projects\nI am still testing LRX-100.', tasks), /contradicts checkbox task test/)
  assert.doesNotThrow(() => validateTaskNarrative(
    'I completed my review of PR #10. LRX-100 remains awaiting re-review. Testing for LRX-100 is complete.',
    '## Projects\nI completed my review of PR #10. LRX-100 remains awaiting re-review. Testing for LRX-100 is complete.',
    tasks,
  ))
  assert.doesNotThrow(() => validateTaskNarrative(
    'PR #11 is awaiting a CI fix, while PR #12 for LRX-101 passed CI; the unrelated re-review of LRX-100 is pending.',
    '## Projects\nI completed review of PR #10. Testing for LRX-100 is complete.',
    tasks,
  ))
  const reviewAwaitingReview = parseJournalTasks(
    '## Projects\n- [ ] Review PR #10 awaiting review <!-- task-id: review-awaiting -->',
    date,
  ).tasks
  assert.doesNotThrow(() => validateTaskNarrative(
    'PR #10 is ready for review.',
    '## Projects\nPR #10 is ready for review.',
    reviewAwaitingReview,
  ))
  const prefixTasks = parseJournalTasks(
    '## Projects\n- [x] Review PR #1 for LRX-100 <!-- task-id: short-pr -->\n- [x] Test LRX-100 <!-- task-id: short-ticket -->\n- [ ] Implement LRX-100; PR #1 awaiting CI fix <!-- task-id: short-ci -->',
    date,
  ).tasks
  assert.doesNotThrow(() => validateTaskNarrative(
    'PR #11 is awaiting review. Testing continues for LRX-1000. PR #11 is ready.',
    '## Projects\nPR #11 is awaiting review. Testing continues for LRX-1000. PR #11 is ready.',
    prefixTasks,
  ))
  assert.throws(() => validateTaskNarrative(
    'PR #1 is awaiting review.',
    '## Projects\nPR #1 is awaiting review.',
    prefixTasks,
  ), /contradicts checkbox task short-pr/)
  assert.throws(() => validateTaskNarrative(
    'Testing continues for LRX-100.',
    '## Projects\nTesting continues for LRX-100.',
    prefixTasks,
  ), /contradicts checkbox task short-ticket/)
  assert.throws(() => validateTaskNarrative(
    'PR #1 is ready.',
    '## Projects\nPR #1 is ready.',
    prefixTasks,
  ), /pending CI qualifier/)
})

test('long canonical checkbox lines are never wrapped', () => {
  const checkbox = `- [ ] ${'long task detail '.repeat(12)}<!-- task-id: stable-id -->`
  const input = `## Projects\n${checkbox}\n`
  const wrapped = wrapMarkdownContent(input)
  assert.equal(wrapped.modified, false)
  assert.equal(wrapped.content, input)
})

test('task ID remains stable when explicit text is updated', () => {
  const parsed = parseJournalTasks('## Projects\n- [ ] Original task <!-- task-id: keep-me -->', date)
  const updated = applyTaskUpdates(parsed.tasks, [{ id: 'keep-me', completed: true, text: 'Edited task' }])
  assert.equal(updated[0].id, 'keep-me')
  assert.equal(updated[0].text, 'Edited task')
})
