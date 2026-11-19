import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { captureOutcome } from './journal-capture.ts'
import { parseJournalAddArgs, runJournalAdd } from './journal-add.ts'

const at = new Date('2026-01-15T17:30:00.000Z')
const dateDraft = '2026-01-15.draft.md'
const raw = `---
title: "Today"
created_at: "2026-01-15T17:30:00.000Z"
tasks:
  - section: "Projects"
    text: "Existing task"
    id: "existing-task"
    status: "open"
    context: "Old context"
---

## Projects
- [ ] Existing task <!-- task-id: existing-task -->
## External Requests
- [x] Completed task <!-- task-id: completed-task -->
`

const preview = async (args: string[], projectRoot: string) => {
  const output: string[] = []
  const result = await runJournalAdd(parseJournalAddArgs(args), { now: at, projectRoot, logger: { log: (line) => output.push(line) } })
  const approval = output.find((line) => line.startsWith('Preview approval inputs'))
  assert.ok(approval)
  const match = approval.match(/--at (\S+) --approve-hash ([a-f0-9]{64})$/)
  assert.ok(match)
  return { result, at: match[1], hash: match[2], output }
}

const apply = (args: string[], token: { at: string; hash: string }) =>
  parseJournalAddArgs([...args, '--confirm', '--at', token.at, '--approve-hash', token.hash])

const tempProject = async () => mkdtemp(path.join(os.tmpdir(), 'journal-add-test-'))
const journalPath = (projectRoot: string) => path.join(projectRoot, 'content', 'journal')

test('add parser supports task creation, exact-target context-only operations, and strict option combinations', () => {
  assert.deepEqual(parseJournalAddArgs(['--section', 'Projects', '--context', 'Why it matters', 'Build a thing']).summary, 'Build a thing')
  assert.equal(parseJournalAddArgs(['--task-id', 'task-a', '--context', 'Updated']).context, 'Updated')
  assert.equal(parseJournalAddArgs(['--task-id', 'task-a', '--complete']).summary, '')
  assert.throws(() => parseJournalAddArgs(['--complete', 'Done']), /explicit --task-id/)
  assert.throws(() => parseJournalAddArgs(['--task-id', '../unsafe', '--context', 'Updated']), /safe stable task ID/)
  assert.throws(() => parseJournalAddArgs(['--clear-context', 'Task']), /explicit --task-id/)
  assert.throws(() => parseJournalAddArgs(['--next-section', 'Projects', '--task-id', 'task-a', '--context', 'Why']), /require --next-action/)
  assert.throws(() => parseJournalAddArgs(['--task-id', 'task-a', '--task-metadata', '{}', 'Note']), /only valid when creating/)
  assert.equal(parseJournalAddArgs(['--task-metadata', '{"repo":" vend/monocle "}', '--repo', 'vend/monocle', 'Create']).metadata?.repo, 'vend/monocle')
  assert.throws(() => parseJournalAddArgs(['--task-metadata', '{"repo":"monocle"}', '--repo', 'other/monocle', 'Create']), /conflicts with repo/)
  assert.throws(() => parseJournalAddArgs(['--task-id', 'task-a', '--repo', 'https://github.com/acme/app']), /repository identifier/)
  assert.throws(() => parseJournalAddArgs(['--repo', 'monocle', '--clear-repo', 'Create']), /may only be specified once/)
  assert.throws(() => parseJournalAddArgs(['--clear-repo', 'Create']), /requires an explicit --task-id/)
  assert.equal(parseJournalAddArgs(['--task-id', 'task-a', '--repo', 'monocle']).summary, '')
  assert.equal(parseJournalAddArgs(['--task-id', 'task-a', '--clear-repo']).repo, null)
  assert.equal(parseJournalAddArgs(['--date', '2026-01-14', '--task-id', 'task-a', '--context', 'Updated']).targetDate, '2026-01-14')
  assert.throws(() => parseJournalAddArgs(['--date', '2026-02-30', 'Create']), /Invalid --date value/)
  assert.throws(() => parseJournalAddArgs(['--date', '2026-01-14', '--date', '2026-01-13', 'Create']), /may only be specified once/)
})

test('new tasks default to Projects, receive stable IDs, and store canonical metadata and snapshots', () => {
  const result = captureOutcome(raw, {
    summary: 'Follow up LRX-321 https://github.com/acme/app/pull/42', operation: 'add',
    complete: false, metadata: { pr_author: 'octocat' }, context: 'Release blocker',
    nextAction: { text: 'Ask for review', section: 'External Requests', context: 'After CI' },
  }, '2026-01-15')
  assert.match(result.raw, /- \[ \] Follow up LRX-321 <!-- task-id: task-20260115-/)
  assert.match(result.raw, /ticket: "LRX-321"/)
  assert.match(result.raw, /jira_url: "https:\/\/lightspeedhq\.atlassian\.net\/browse\/LRX-321"/)
  assert.match(result.raw, /pr_url: "https:\/\/github\.com\/acme\/app\/pull\/42"/)
  assert.match(result.raw, /context: "Release blocker"/)
  assert.match(result.raw, /next_action:\n      text: "Ask for review"\n      section: "External Requests"\n      context: "After CI"/)
  const repeated = captureOutcome(raw, {
    summary: 'Follow up LRX-321 https://github.com/acme/app/pull/42', operation: 'add', complete: false,
  }, '2026-01-15')
  assert.match(repeated.raw, /task-20260115-/)
})

test('exact-target updates append activity, replace or clear context, retain checkbox state, and preserve progress history', () => {
  const updated = captureOutcome(raw, {
    summary: '', operation: 'add', taskId: 'existing-task', complete: false,
    context: 'New context', nextAction: { text: 'Send a note' },
  }, '2026-01-15')
  assert.match(updated.raw, /- \[ \] Existing task <!-- task-id: existing-task -->/)
  assert.match(updated.raw, /context: "New context"/)
  assert.match(updated.raw, /next_action:\n      text: "Send a note"/)
  assert.doesNotMatch(updated.raw, /updates:/)
  const repeatedContext = captureOutcome(updated.raw, {
    summary: '', operation: 'add', taskId: 'existing-task', complete: false,
    context: 'New context', nextAction: { text: 'Send a note' },
  }, '2026-01-15')
  assert.equal(repeatedContext.raw, updated.raw)
  const cleared = captureOutcome(updated.raw, {
    summary: 'Progress today', operation: 'add', taskId: 'existing-task', complete: false,
    context: null, nextAction: null,
  }, '2026-01-15')
  assert.doesNotMatch(cleared.raw, /context: "New context"/)
  assert.doesNotMatch(cleared.raw, /next_action:/)
  assert.match(cleared.raw, /updates:\n\s+- text: "Progress today"/)
  assert.match(cleared.raw, /status: "open"/)
})

test('repo-only exact-target edits set or clear repository metadata without activity or status changes', () => {
  const withRepo = raw.replace('    context: "Old context"', '    context: "Old context"\n    repo: "monocle"')
  const set = captureOutcome(withRepo, {
    summary: '', operation: 'add', taskId: 'existing-task', complete: false, repo: 'vend/monocle',
  }, '2026-01-15')
  assert.match(set.raw, /id: "existing-task"\n    status: "open"[\s\S]*?repo: "vend\/monocle"/)
  assert.match(set.raw, /- \[ \] Existing task <!-- task-id: existing-task -->/)
  assert.doesNotMatch(set.raw, /updates:/)
  assert.match(set.raw, /id: "completed-task"\n    status: "completed"/)
  const contextEdit = captureOutcome(set.raw, {
    summary: '', operation: 'add', taskId: 'existing-task', complete: false, context: 'New context',
  }, '2026-01-15')
  assert.match(contextEdit.raw, /context: "New context"/)
  assert.match(contextEdit.raw, /repo: "vend\/monocle"/)
  const cleared = captureOutcome(set.raw, {
    summary: '', operation: 'add', taskId: 'existing-task', complete: false, repo: null,
  }, '2026-01-15')
  assert.doesNotMatch(cleared.raw, /id: "existing-task"[\s\S]*?repo:/)
  assert.match(cleared.raw, /id: "completed-task"\n    status: "completed"/)
  assert.doesNotMatch(cleared.raw, /updates:/)
})

test('same-source metadata-only activity survives a context-only add update', () => {
  const withMetadataActivity = raw.replace('    context: "Old context"', [
    '    context: "Old context"',
    '    updates:',
    '      - text: "Metadata-only activity"',
    '        date: "2026-01-14"',
  ].join('\n'))
  const result = captureOutcome(withMetadataActivity, {
    summary: '', operation: 'add', taskId: 'existing-task', complete: false, context: 'New context',
  }, '2026-01-15')
  assert.match(result.raw, /updates:\n\s+- text: "Metadata-only activity"\n\s+date: "2026-01-14"/)
  assert.match(result.raw, /context: "New context"/)
})

test('explicit completion changes only the exact task checkbox and metadata status', () => {
  const result = captureOutcome(raw, {
    summary: 'Finished intentionally', operation: 'add', taskId: 'existing-task', complete: true,
  }, '2026-01-15')
  assert.match(result.raw, /- \[x\] Existing task <!-- task-id: existing-task -->/)
  assert.match(result.raw, /- \[x\] Completed task <!-- task-id: completed-task -->/)
  assert.match(result.raw, /id: "existing-task"\n    status: "completed"/)
  const completedContext = captureOutcome(result.raw, {
    summary: '', operation: 'add', taskId: 'completed-task', complete: false, context: 'Still done',
  }, '2026-01-15')
  assert.match(completedContext.raw, /- \[x\] Completed task <!-- task-id: completed-task -->/)
  assert.match(completedContext.raw, /id: "completed-task"\n    status: "completed"[\s\S]*?context: "Still done"/)
  const completionOnly = captureOutcome(raw, {
    summary: '', operation: 'add', taskId: 'existing-task', complete: true,
  }, '2026-01-15')
  assert.match(completionOnly.raw, /- \[x\] Existing task <!-- task-id: existing-task -->/)
  assert.doesNotMatch(completionOnly.raw, /\n  - (?:Finished intentionally|\d{4}-\d{2}-\d{2}:)/)
})

test('preview is read-only and apply is tied to exact options, source, date, and metadata', async () => {
  const projectRoot = await tempProject()
  const journalDir = journalPath(projectRoot)
  const file = path.join(journalDir, dateDraft)
  try {
    await mkdir(journalDir, { recursive: true })
    await writeFile(file, raw)
    const args = ['--task-metadata', '{"ticket":"LRX-777","repo":"monocle"}', 'Create a task']
    const before = await preview(args, projectRoot)
    assert.equal(await readFile(file, 'utf8'), raw)
    assert.match(before.output.join('\n'), /\+    ticket: "LRX-777"/)
    assert.match(before.output.join('\n'), /\+    repo: "monocle"/)
    await assert.rejects(runJournalAdd(apply(['--task-metadata', '{"ticket":"LRX-778","repo":"monocle"}', 'Create a task'], before), {
      now: at, projectRoot, logger: { log: () => {} },
    }), /Approval hash does not match/)
    assert.equal(await readFile(file, 'utf8'), raw)
    await runJournalAdd(apply(args, before), { now: at, projectRoot, logger: { log: () => {} } })
    const written = await readFile(file, 'utf8')
    assert.match(written, /- \[ \] Create a task <!-- task-id: task-20260115-/)
    assert.match(written, /ticket: "LRX-777"/)
    assert.match(written, /repo: "monocle"/)
    await assert.rejects(runJournalAdd(apply(args, before), { now: at, projectRoot, logger: { log: () => {} } }), /Approval hash does not match/)
    await assert.rejects(runJournalAdd(parseJournalAddArgs(['--task-metadata', '{"ticket":"LRX-778"}', 'Create a task']), {
      now: at, projectRoot, logger: { log: () => {} },
    }), /already exists with different metadata or context; use --task-id/)
    await assert.rejects(runJournalAdd(parseJournalAddArgs(['--context', 'Changed context', '--task-metadata', '{"ticket":"LRX-777"}', 'Create a task']), {
      now: at, projectRoot, logger: { log: () => {} },
    }), /already exists with different metadata or context; use --task-id/)
    await assert.rejects(runJournalAdd(parseJournalAddArgs(['--task-metadata', '{"repo":"other/monocle"}', 'Create a task']), {
      now: at, projectRoot, logger: { log: () => {} },
    }), /already exists with different metadata or context; use --task-id/)
    assert.equal(await readFile(file, 'utf8'), written)
  } finally { await rm(projectRoot, { recursive: true, force: true }) }
})

test('preview is read-only and an exact repeated add is idempotent on a fresh preview', async () => {
  const projectRoot = await tempProject()
  const file = path.join(journalPath(projectRoot), dateDraft)
  try {
    const args = ['--context', 'Initial context', '--next-action', 'Review task', '--task-metadata', '{"ticket":"LRX-777"}', 'Create an initial task']
    const first = await preview(args, projectRoot)
    assert.deepEqual(await readdir(projectRoot), [])
    await runJournalAdd(apply(args, first), { now: at, projectRoot, logger: { log: () => {} } })
    const written = await readFile(file, 'utf8')
    const second = await preview(args, projectRoot)
    assert.notEqual(second.hash, first.hash)
    assert.equal(second.result.raw, written)
    assert.equal((second.result.raw.match(/- \[ \] Create an initial task/g) ?? []).length, 1)
    await runJournalAdd(apply(args, second), { now: at, projectRoot, logger: { log: () => {} } })
    assert.equal(await readFile(file, 'utf8'), written)
  } finally { await rm(projectRoot, { recursive: true, force: true }) }
})

test('repo edits are approval-bound and a draft repo change invalidates the preview', async () => {
  const projectRoot = await tempProject()
  const file = path.join(journalPath(projectRoot), dateDraft)
  try {
    await mkdir(journalPath(projectRoot), { recursive: true })
    await writeFile(file, raw)
    const args = ['--task-id', 'existing-task', '--repo', 'monocle']
    const first = await preview(args, projectRoot)
    await assert.rejects(runJournalAdd(apply(['--task-id', 'existing-task', '--repo', 'vend/monocle'], first), {
      now: at, projectRoot, logger: { log: () => {} },
    }), /Approval hash does not match/)
    const changed = raw.replace('    context: "Old context"', '    context: "Old context"\n    repo: "other/repo"')
    await writeFile(file, changed)
    await assert.rejects(runJournalAdd(apply(args, first), {
      now: at, projectRoot, logger: { log: () => {} },
    }), /Approval hash does not match/)
    assert.equal(await readFile(file, 'utf8'), changed)
  } finally { await rm(projectRoot, { recursive: true, force: true }) }
})

test('capture-backed add refuses a symlink draft without changing its target', async () => {
  const projectRoot = await tempProject()
  const journalDir = journalPath(projectRoot)
  const outside = path.join(journalDir, 'outside.md')
  const draft = path.join(journalDir, dateDraft)
  try {
    await mkdir(journalDir, { recursive: true })
    await writeFile(outside, raw)
    await symlink(outside, draft)
    await assert.rejects(runJournalAdd(parseJournalAddArgs(['New task']), {
      now: at, projectRoot, logger: { log: () => {} },
    }), /symlink journal draft/)
    assert.equal(await readFile(outside, 'utf8'), raw)
  } finally { await rm(projectRoot, { recursive: true, force: true }) }
})

test('explicit historical date previews and applies only to that existing draft, including metadata-only task updates', async () => {
  const projectRoot = await tempProject()
  const journalDir = journalPath(projectRoot)
  const todayFile = path.join(journalDir, dateDraft)
  const historicalDate = '2026-01-14'
  const historicalFile = path.join(journalDir, `${historicalDate}.draft.md`)
  const historicalRaw = raw.replace('2026-01-15T17:30:00.000Z', '2026-01-14T17:30:00.000Z')
  try {
    await mkdir(journalDir, { recursive: true })
    await writeFile(todayFile, raw)
    await writeFile(historicalFile, historicalRaw)
    const args = ['--date', historicalDate, '--task-id', 'existing-task', '--context', 'Historical context']
    const before = await preview(args, projectRoot)
    assert.match(before.output.join('\n'), new RegExp(`${historicalDate}\\.draft\\.md \\(${historicalDate}\\)`))
    assert.equal(await readFile(todayFile, 'utf8'), raw)
    assert.equal(await readFile(historicalFile, 'utf8'), historicalRaw)
    await runJournalAdd(apply(args, before), { now: at, projectRoot, logger: { log: () => {} } })
    const written = await readFile(historicalFile, 'utf8')
    assert.match(written, /context: "Historical context"/)
    assert.equal(await readFile(todayFile, 'utf8'), raw)
  } finally { await rm(projectRoot, { recursive: true, force: true }) }
})

test('historical grouped outcome keeps multiple ticket keys in context and adds one Projects checkbox only to its draft', async () => {
  const projectRoot = await tempProject()
  const journalDir = journalPath(projectRoot)
  const todayFile = path.join(journalDir, dateDraft)
  const historicalDate = '2026-01-14'
  const historicalFile = path.join(journalDir, `${historicalDate}.draft.md`)
  const historicalRaw = raw.replace('2026-01-15T17:30:00.000Z', '2026-01-14T17:30:00.000Z')
  const args = [
    '--date', historicalDate,
    '--context', 'LRX-123 and LRX-456',
    'Group related ticket follow-ups into one project outcome',
  ]
  try {
    await mkdir(journalDir, { recursive: true })
    await writeFile(todayFile, raw)
    await writeFile(historicalFile, historicalRaw)
    const before = await preview(args, projectRoot)
    assert.equal(await readFile(todayFile, 'utf8'), raw)
    assert.equal(await readFile(historicalFile, 'utf8'), historicalRaw, 'preview must not write the historical draft')
    assert.match(before.result.raw, /## Projects[\s\S]*- \[ \] Group related ticket follow-ups into one project outcome <!-- task-id: task-20260114-/)
    assert.match(before.result.raw, /context: "LRX-123 and LRX-456"/)
    assert.doesNotMatch(before.result.raw, /ticket:|jira_url:/, 'ticket references stay as context, not generated ticket metadata')
    assert.equal((before.result.raw.match(/- \[[ x]\] /g) ?? []).length, (historicalRaw.match(/- \[[ x]\] /g) ?? []).length + 1)

    await runJournalAdd(apply(args, before), { now: at, projectRoot, logger: { log: () => {} } })
    assert.equal(await readFile(historicalFile, 'utf8'), before.result.raw)
    assert.equal(await readFile(todayFile, 'utf8'), raw, 'apply must leave today\'s draft untouched')
  } finally { await rm(projectRoot, { recursive: true, force: true }) }
})

test('explicit add dates reject invalid future missing published and mismatched draft targets', async () => {
  const projectRoot = await tempProject()
  const journalDir = journalPath(projectRoot)
  try {
    await mkdir(journalDir, { recursive: true })
    assert.throws(() => parseJournalAddArgs(['--date', '2026-02-30', 'Create']), /Invalid --date value/)
    await assert.rejects(runJournalAdd(parseJournalAddArgs(['--date', '2026-01-16', 'Create']), {
      now: at, projectRoot, logger: { log: () => {} },
    }), /cannot be in the future/)
    await assert.rejects(runJournalAdd(parseJournalAddArgs(['--date', '2026-01-14', 'Create']), {
      now: at, projectRoot, logger: { log: () => {} },
    }), /No existing journal draft found/)
    await writeFile(path.join(journalDir, '2026-01-14.md'), 'published')
    await writeFile(path.join(journalDir, '2026-01-14.draft.md'), raw)
    await assert.rejects(runJournalAdd(parseJournalAddArgs(['--date', '2026-01-14', 'Create']), {
      now: at, projectRoot, logger: { log: () => {} },
    }), /Published journal already exists/)
    await rm(path.join(journalDir, '2026-01-14.md'))
    await assert.rejects(runJournalAdd(parseJournalAddArgs(['--date', '2026-01-14', 'Create']), {
      now: at, projectRoot, logger: { log: () => {} },
    }), /draft date does not match/)
    await writeFile(path.join(journalDir, '2026-01-14.draft.md'), raw
      .replace('2026-01-15T17:30:00.000Z', '2026-01-14T17:30:00.000Z')
      .replace('status: "open"', 'status: "invalid"'))
    await assert.rejects(runJournalAdd(parseJournalAddArgs(['--date', '2026-01-14', 'Create']), {
      now: at, projectRoot, logger: { log: () => {} },
    }), /Invalid canonical task status/)
  } finally { await rm(projectRoot, { recursive: true, force: true }) }
})

test('explicit historical targets reject symlink drafts and preserve their targets', async () => {
  const projectRoot = await tempProject()
  const journalDir = journalPath(projectRoot)
  const outside = path.join(journalDir, 'outside.md')
  const draft = path.join(journalDir, '2026-01-14.draft.md')
  try {
    await mkdir(journalDir, { recursive: true })
    await writeFile(outside, raw.replace('2026-01-15T17:30:00.000Z', '2026-01-14T17:30:00.000Z'))
    await symlink(outside, draft)
    await assert.rejects(runJournalAdd(parseJournalAddArgs(['--date', '2026-01-14', 'Create']), {
      now: at, projectRoot, logger: { log: () => {} },
    }), /symlink journal draft/)
    assert.equal(await readFile(outside, 'utf8'), raw.replace('2026-01-15T17:30:00.000Z', '2026-01-14T17:30:00.000Z'))
  } finally { await rm(projectRoot, { recursive: true, force: true }) }
})

test('explicit date input is approval-bound, source changes are stale, and rollover protection still applies', async () => {
  const projectRoot = await tempProject()
  const journalDir = journalPath(projectRoot)
  const historicalDate = '2026-01-14'
  const file = path.join(journalDir, `${historicalDate}.draft.md`)
  const historicalRaw = raw.replace('2026-01-15T17:30:00.000Z', '2026-01-14T17:30:00.000Z')
  try {
    await mkdir(journalDir, { recursive: true })
    await writeFile(file, historicalRaw)
    await writeFile(path.join(journalDir, '2026-01-13.draft.md'), historicalRaw.replaceAll('2026-01-14', '2026-01-13').replaceAll('2026-01-14T', '2026-01-13T'))
    await writeFile(path.join(journalDir, dateDraft), raw)
    const args = ['--date', historicalDate, '--task-id', 'existing-task', 'Historical progress']
    const before = await preview(args, projectRoot)
    await assert.rejects(runJournalAdd(apply(['--date', '2026-01-13', '--task-id', 'existing-task', 'Historical progress'], before), {
      now: at, projectRoot, logger: { log: () => {} },
    }), /Approval hash does not match/)
    const changed = historicalRaw.replace('Old context', 'Changed context')
    await writeFile(file, changed)
    await assert.rejects(runJournalAdd(apply(args, before), { now: at, projectRoot, logger: { log: () => {} } }), /Approval hash does not match/)
    assert.equal(await readFile(file, 'utf8'), changed)

    const sameDayImplicit = await preview(['--task-id', 'existing-task', 'Historical progress'], projectRoot)
    const sameDayExplicit = await preview(['--date', '2026-01-15', '--task-id', 'existing-task', 'Historical progress'], projectRoot)
    await assert.rejects(runJournalAdd(apply(['--date', '2026-01-15', '--task-id', 'existing-task', 'Historical progress'], sameDayImplicit), {
      now: at, projectRoot, logger: { log: () => {} },
    }), /Approval hash does not match/)
    assert.notEqual(sameDayImplicit.hash, sameDayExplicit.hash)
    await assert.rejects(runJournalAdd(apply(args, sameDayExplicit), {
      now: new Date('2026-01-16T17:30:00.000Z'), projectRoot, logger: { log: () => {} },
    }), /Preview date has rolled over in America\/Toronto/)
  } finally { await rm(projectRoot, { recursive: true, force: true }) }
})
