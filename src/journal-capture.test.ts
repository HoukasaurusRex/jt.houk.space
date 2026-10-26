import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { captureOutcome, parseCaptureArgs, runCapture } from './journal-capture.ts'
import { wrapMarkdownContent } from './wrap-markdown-lines.ts'

const fixture = `---
title: "Today"
created_at: "2026-01-15T04:30:00.000Z"
---

## External Requests
- [ ] First thing LRX-123 <!-- task-id: task-one -->
- [ ] Second thing LRX-123 <!-- task-id: task-two -->
`

test('capture outcome does not complete a ticket-matched task implicitly', () => {
  const result = captureOutcome(fixture, { summary: 'Finished LRX-123 work', complete: false })
  assert.match(result.raw, /- \[ \] First thing LRX-123/)
  assert.match(result.raw, /- \[ \] Second thing LRX-123/)
  assert.match(result.raw, /- Finished LRX-123 work/)
})

test('explicit task ID takes precedence over other tasks with the same ticket', () => {
  const result = captureOutcome(fixture, {
    summary: 'Verified PR #42', taskId: 'task-two', complete: true,
  })
  assert.match(result.raw, /- \[ \] First thing LRX-123/)
  assert.match(result.raw, /- \[x\] Second thing LRX-123 <!-- task-id: task-two -->\n  - Verified PR #42/)
  assert.doesNotMatch(result.raw, /task-id: PR/)
})

test('unknown task targets and invalid completion flags are rejected', () => {
  assert.throws(() => captureOutcome(fixture, {
    summary: 'Done', taskId: 'missing', complete: true,
  }), /No task found/)
  assert.throws(() => parseCaptureArgs(['--complete', 'Done']), /requires an explicit --task-id/)
  assert.throws(() => parseCaptureArgs(['--task-id', '--complete', 'Done']), /--task-id requires/)
  assert.throws(() => parseCaptureArgs(['--strange', 'Done']), /Unknown option/)
})

test('duplicate stable IDs are rejected rather than selecting the first task', () => {
  const duplicate = fixture.replace('task-two', 'task-one')
  assert.throws(() => captureOutcome(duplicate, {
    summary: 'Done', taskId: 'task-one', complete: true,
  }), /duplicate task IDs|Multiple tasks have task-id/)
})

test('task capture appends undated progress without rewriting its description or reopening a completed task', () => {
  const open = captureOutcome(fixture, { summary: 'Still in progress', taskId: 'task-one', complete: false })
  assert.match(open.raw, /- \[ \] First thing LRX-123 <!-- task-id: task-one -->\n  - Still in progress/)
  assert.doesNotMatch(open.raw, /2026-01-14: Still in progress/)
  assert.doesNotMatch(open.raw, /- \[x\] First thing LRX-123/)
  assert.match(open.raw, /text: "First thing LRX-123"[\s\S]*?id: "task-one"[\s\S]*?status: "open"/)

  const result = captureOutcome(fixture.replace('- [ ] First thing LRX-123 <!-- task-id: task-one -->', '- [x] First thing LRX-123 <!-- task-id: task-one -->'), {
    summary: 'Waiting for review', taskId: 'task-one', complete: false,
  })
  assert.match(result.raw, /- \[x\] First thing LRX-123 <!-- task-id: task-one -->\n  - Waiting for review/)
  assert.match(result.raw, /text: "First thing LRX-123"[\s\S]*?id: "task-one"[\s\S]*?status: "completed"/)
  assert.match(result.raw, /updates:\n\s+- text: "Waiting for review"\n(?!\s+date:)/)
  assert.doesNotMatch(result.raw, /First thing LRX-123 — Waiting for review/)
})

test('task capture preserves an explicit dated progress prefix', () => {
  const result = captureOutcome(fixture, {
    summary: '2026-02-03: Waiting for review', taskId: 'task-one', complete: false,
  })
  assert.match(result.raw, /- 2026-02-03: Waiting for review/)
  assert.match(result.raw, /updates:\n\s+- text: "Waiting for review"\n\s+date: "2026-02-03"/)
})

test('fenced and commented checkbox examples cannot be selected as capture targets', () => {
  const raw = fixture.replace('## External Requests', [
    '## External Requests',
    '<!--', '- [ ] Commented task <!-- task-id: comment-task -->', '-->',
    '```md', '- [ ] Fenced task <!-- task-id: fenced-task -->', '```',
  ].join('\n'))
  for (const taskId of ['comment-task', 'fenced-task']) {
    assert.throws(() => captureOutcome(raw, {
      summary: 'Must not target ignored markup', taskId, complete: false,
    }), /No task found/)
  }
})

test('capture reconciles sibling checkbox status and preserves body and metadata task history and links', () => {
  const raw = `---
title: "Today"
created_at: "2026-01-15T04:30:00.000Z"
tasks:
  - section: "External Requests"
    text: "First thing LRX-123"
    id: "task-one"
    status: "open"
    updates:
      - text: "Ledger history"
        date: "2026-01-10"
  - section: "External Requests"
    text: "Second thing LRX-123"
    id: "task-two"
    status: "open"
    pr_url: "https://github.com/example/project/pull/42"
    updates:
      - text: "Sibling history"
        date: "2026-01-11"
---

## External Requests
- [ ] First thing LRX-123 <!-- task-id: task-one -->
  - 2026-01-12: Prior body note
- [x] Second thing LRX-123 <!-- task-id: task-two -->
  - 2026-01-12: Sibling body note
`
  const result = captureOutcome(raw, { summary: 'New progress', taskId: 'task-one', complete: false })
  assert.match(result.raw, /- \[ \] First thing LRX-123 <!-- task-id: task-one -->\n  - 2026-01-12: Prior body note\n  - New progress/)
  assert.match(result.raw, /- \[x\] Second thing LRX-123 <!-- task-id: task-two -->\n  - 2026-01-12: Sibling body note/)
  assert.match(result.raw, /text: "First thing LRX-123"\n    id: "task-one"\n    status: "open"[\s\S]*?Ledger history[\s\S]*?Prior body note[\s\S]*?New progress/)
  assert.match(result.raw, /text: "Second thing LRX-123"\n    id: "task-two"\n    status: "completed"\n    ticket: "LRX-123"\n    pr_url: "https:\/\/github\.com\/example\/project\/pull\/42"[\s\S]*?Sibling history[\s\S]*?Sibling body note/)
})

test('task capture rejects comment-closing and task-ID comment injection', () => {
  assert.throws(() => captureOutcome(fixture, {
    summary: 'Progress --> <!-- task-id: injected -->', taskId: 'task-one', complete: false,
  }), /HTML comments or task identifier/)
})

test('task progress rejects multiline and checkbox-injection summaries', () => {
  assert.throws(() => captureOutcome(fixture, { summary: 'first\n- [ ] injected', taskId: 'task-one', complete: false }), /single-line/)
  assert.throws(() => captureOutcome(fixture, { summary: '- [ ] injected task', taskId: 'task-one', complete: false }), /task or heading syntax/)
})

test('markdown wrapping leaves a long nested progress note attached to its task', () => {
  const note = `  - 2026-01-15: ${'progress detail '.repeat(15)}`
  const content = `## Projects\n- [ ] Task <!-- task-id: task-one -->\n${note}\n`
  const result = wrapMarkdownContent(content)
  assert.equal(result.content, content)
  assert.equal(result.modified, false)
})

test('preview mode leaves the injected journal directory untouched', async () => {
  const journalDir = await mkdtemp(path.join(os.tmpdir(), 'journal-capture-test-'))
  const log = console.log
  try {
    console.log = () => {}
    await runCapture(parseCaptureArgs(['No write LRX-456']), {
      now: new Date('2026-01-15T04:30:00.000Z'), journalDir, logger: { log: () => {} },
    })
    assert.deepEqual(await readdir(journalDir), [])
  } finally {
    console.log = log
    await rm(journalDir, { recursive: true, force: true })
  }
})
