import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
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

const captureAt = new Date('2026-01-15T17:30:00.000Z')
const captureDraftName = '2026-01-15.draft.md'
const captureFixture = fixture.replace('2026-01-15T04:30:00.000Z', '2026-01-15T17:30:00.000Z')

const previewCapture = async (args: string[], journalDir: string, now = captureAt) => {
  const output: string[] = []
  const result = await runCapture(parseCaptureArgs(args), { now, journalDir, logger: { log: (message) => output.push(message) } })
  const approval = output.find((line) => line.startsWith('Preview approval inputs'))
  assert.ok(approval, 'preview should print its exact approval inputs')
  const match = approval.match(/--at (\S+) --approve-hash ([a-f0-9]{64})$/)
  assert.ok(match, 'preview should print a canonical time and SHA-256 hash')
  return { result, at: match[1], hash: match[2], output }
}

const applyCapture = (args: string[], at: string, hash: string) =>
  parseCaptureArgs([...args, '--confirm', '--at', at, '--approve-hash', hash])

test('capture applies only an unchanged source and rejects reuse of a stale preview token', async () => {
  const journalDir = await mkdtemp(path.join(os.tmpdir(), 'journal-capture-apply-'))
  const filePath = path.join(journalDir, captureDraftName)
  const log = console.log
  try {
    await writeFile(filePath, captureFixture)
    const args = ['--task-id', 'task-one', '--complete', 'Completed after review']
    const preview = await previewCapture(args, journalDir)
    assert.equal(await readFile(filePath, 'utf8'), captureFixture)
    const output: string[] = []
    await runCapture(applyCapture(args, preview.at, preview.hash), {
      now: captureAt, journalDir, logger: { log: (message) => output.push(message) },
    })
    const applied = await readFile(filePath, 'utf8')
    assert.match(applied, /- \[x\] First thing LRX-123 <!-- task-id: task-one -->\n  - Completed after review/)
    assert.match(applied, /- \[ \] Second thing LRX-123 <!-- task-id: task-two -->/)
    await assert.rejects(runCapture(applyCapture(args, preview.at, preview.hash), {
      now: captureAt, journalDir, logger: { log: () => {} },
    }), /Approval hash does not match/)
    assert.equal(await readFile(filePath, 'utf8'), applied)
  } finally {
    console.log = log
    await rm(journalDir, { recursive: true, force: true })
  }
})

test('capture preview prints only deterministic changed lines and its exact source and approval inputs', async () => {
  const journalDir = await mkdtemp(path.join(os.tmpdir(), 'journal-capture-output-'))
  const filePath = path.join(journalDir, captureDraftName)
  const source = `${captureFixture}\n## Private Notes\nUnrelated unchanged journal context.\n`
  try {
    await writeFile(filePath, source)
    const preview = await previewCapture(['--task-id', 'task-one', '--complete', 'Completed after review'], journalDir)
    const printed = preview.output.join('\n')
    assert.match(printed, new RegExp(`Dry run: ${filePath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\(2026-01-15\\)`))
    assert.match(printed, /Source SHA-256: [a-f0-9]{64}/)
    assert.match(printed, /-- \[ \] First thing LRX-123/)
    assert.match(printed, /\+- \[x\] First thing LRX-123/)
    assert.match(printed, /\+  - Completed after review/)
    assert.match(printed, /\+    status: "completed"/)
    assert.match(printed, /\+    status: "open"/)
    assert.doesNotMatch(printed, /Unrelated unchanged journal context/)
    assert.doesNotMatch(printed, /## Private Notes/)
    assert.equal((printed.match(/--at /g) ?? []).length, 1)
    assert.equal((printed.match(/--approve-hash /g) ?? []).length, 1)
    assert.equal(await readFile(filePath, 'utf8'), source)
  } finally {
    await rm(journalDir, { recursive: true, force: true })
  }
})

test('capture rejects changed source and changed options before writing', async () => {
  const journalDir = await mkdtemp(path.join(os.tmpdir(), 'journal-capture-stale-'))
  const filePath = path.join(journalDir, captureDraftName)
  try {
    const args = ['--task-id', 'task-one', 'Progress note']
    await writeFile(filePath, captureFixture)
    const optionPreview = await previewCapture(args, journalDir)
    await assert.rejects(runCapture(applyCapture(['--task-id', 'task-one', 'Different note'], optionPreview.at, optionPreview.hash), {
      now: captureAt, journalDir, logger: { log: () => {} },
    }), /Approval hash does not match/)
    assert.equal(await readFile(filePath, 'utf8'), captureFixture)

    const sourcePreview = await previewCapture(args, journalDir)
    const changedSource = captureFixture.replace('- [ ] First thing', '- [x] First thing')
    await writeFile(filePath, changedSource)
    await assert.rejects(runCapture(applyCapture(args, sourcePreview.at, sourcePreview.hash), {
      now: captureAt, journalDir, logger: { log: () => {} },
    }), /Approval hash does not match/)
    assert.equal(await readFile(filePath, 'utf8'), changedSource)
  } finally {
    await rm(journalDir, { recursive: true, force: true })
  }
})

test('capture rejects a preview after the America/Toronto date rolls over', async () => {
  const journalDir = await mkdtemp(path.join(os.tmpdir(), 'journal-capture-rollover-'))
  const filePath = path.join(journalDir, captureDraftName)
  try {
    await writeFile(filePath, captureFixture)
    const args = ['A safe outcome']
    const preview = await previewCapture(args, journalDir)
    await assert.rejects(runCapture(applyCapture(args, preview.at, preview.hash), {
      now: new Date('2026-01-16T17:30:00.000Z'), journalDir, logger: { log: () => {} },
    }), /Preview date has rolled over in America\/Toronto/)
    assert.equal(await readFile(filePath, 'utf8'), captureFixture)
  } finally {
    await rm(journalDir, { recursive: true, force: true })
  }
})

test('capture approval arguments reject missing, malformed, duplicate, and preview-only tokens', () => {
  assert.throws(() => parseCaptureArgs(['--confirm', 'Outcome']), /requires both --at and --approve-hash/)
  assert.throws(() => parseCaptureArgs(['--confirm', '--at', 'yesterday', '--approve-hash', 'bad', 'Outcome']), /canonical ISO timestamp/)
  assert.throws(() => parseCaptureArgs(['--confirm', '--at', captureAt.toISOString(), '--approve-hash', 'bad', 'Outcome']), /64-character lowercase SHA-256/)
  assert.throws(() => parseCaptureArgs(['--confirm', '--at', captureAt.toISOString(), '--at', captureAt.toISOString(), '--approve-hash', 'a'.repeat(64), 'Outcome']), /--at may only be specified once/)
  assert.throws(() => parseCaptureArgs(['--confirm', '--at', captureAt.toISOString(), '--approve-hash', 'a'.repeat(64), '--approve-hash', 'a'.repeat(64), 'Outcome']), /--approve-hash may only be specified once/)
  assert.throws(() => parseCaptureArgs(['--at', captureAt.toISOString(), 'Outcome']), /only valid with --confirm/)
  assert.throws(() => parseCaptureArgs(['--date', '2026-01-14', 'Outcome']), /Unknown option/)
})

test('capture preview and apply safely support an initially missing draft', async () => {
  const journalDir = await mkdtemp(path.join(os.tmpdir(), 'journal-capture-missing-'))
  const filePath = path.join(journalDir, captureDraftName)
  try {
    const args = ['First outcome']
    const preview = await previewCapture(args, journalDir)
    assert.deepEqual(await readdir(journalDir), [])
    const diff = preview.output.find((line) => line.startsWith('--- /dev/null'))
    assert.ok(diff, 'a missing draft should use new-file diff headers')
    assert.match(diff, /^\+\+\+ /m)
    assert.match(diff, /^\+title: /m, 'preview should include the generated scaffold')
    const addedLines = diff.split('\n')
      .filter((line) => line.startsWith('+') && !line.startsWith('+++ '))
      .map((line) => line.slice(1))
    assert.equal(addedLines.join('\n'), preview.result.raw)
    await runCapture(applyCapture(args, preview.at, preview.hash), {
      now: captureAt, journalDir, logger: { log: () => {} },
    })
    assert.equal(await readFile(filePath, 'utf8'), preview.result.raw)
    assert.match(await readFile(filePath, 'utf8'), /- First outcome/)
  } finally {
    await rm(journalDir, { recursive: true, force: true })
  }
})

test('capture approval cannot be reused for a different target path', async () => {
  const sourceDir = await mkdtemp(path.join(os.tmpdir(), 'journal-capture-target-source-'))
  const targetDir = await mkdtemp(path.join(os.tmpdir(), 'journal-capture-target-other-'))
  try {
    await writeFile(path.join(sourceDir, captureDraftName), captureFixture)
    const args = ['Different target']
    const preview = await previewCapture(args, sourceDir)
    await assert.rejects(runCapture(applyCapture(args, preview.at, preview.hash), {
      now: captureAt, journalDir: targetDir, logger: { log: () => {} },
    }), /Approval hash does not match/)
    assert.deepEqual(await readdir(targetDir), [])
    assert.equal(await readFile(path.join(sourceDir, captureDraftName), 'utf8'), captureFixture)
  } finally {
    await rm(sourceDir, { recursive: true, force: true })
    await rm(targetDir, { recursive: true, force: true })
  }
})
