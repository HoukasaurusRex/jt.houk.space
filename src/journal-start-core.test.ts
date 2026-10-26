import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { test } from 'node:test'
import { parseJournalTasks } from './format-journal-core.ts'
import {
  applyJournalStart,
  journalStartInternals,
  previewJournalStart,
  type JournalStartOptions,
} from './journal-start-core.ts'
import { runJournalPreview } from './journal-preview.ts'

const date = '2026-10-22'
const at = new Date('2026-10-22T15:04:05.000Z')
const options = (overrides: Partial<JournalStartOptions> = {}): JournalStartOptions => ({
  section: 'Projects', carryIds: [], descriptions: [], ...overrides,
})

const fixture = (): { root: string; journal: string; cleanup: () => void } => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'journal-start-'))
  const journal = path.join(root, 'content', 'journal')
  fs.mkdirSync(journal, { recursive: true })
  return { root, journal, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) }
}

const writePrevious = (journal: string, body = [
  '## Projects',
  '- [ ] Keep project moving <!-- task-id: task-previous-1 -->',
  '- [ ] Separate task <!-- task-id: task-previous-2 -->',
  '',
  '## External Requests',
  '- [ ] LRX-55: Resolve ticket <!-- task-id: task-previous-3 -->',
  '',
].join('\n')): string => {
  const filePath = path.join(journal, '2026-10-21.md')
  const frontmatter = [
    '---', 'title: "Yesterday"', 'open_tasks:',
    '  - section: "Projects"',
    '    text: "Keep project moving"',
    '    id: "task-previous-1"',
    '    jira_url: "https://example.atlassian.net/browse/LRX-55"',
    '    pr_url: "https://github.com/example/repo/pull/42"',
    '    pr_author: "Sam"',
    '  - section: "Projects"',
    '    text: "Separate task"',
    '    id: "task-previous-2"',
    '  - section: "External Requests"',
    '    text: "LRX-55: Resolve ticket"',
    '    id: "task-previous-3"', '---', '',
  ].join('\n')
  fs.writeFileSync(filePath, `${frontmatter}${body}`, 'utf8')
  return filePath
}

const snapshot = (directory: string): Map<string, string> => {
  const files = new Map<string, string>()
  const walk = (current: string) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const fullPath = path.join(current, entry.name)
      if (entry.isDirectory()) walk(fullPath)
      else files.set(path.relative(directory, fullPath), fs.readFileSync(fullPath, 'utf8'))
    }
  }
  walk(directory)
  return files
}

test('preview is filesystem-read-only and carries only selected IDs with source metadata', () => {
  const { root, journal, cleanup } = fixture()
  try {
    writePrevious(journal)
    const existing = [
      '---', 'title: "Today"', 'created_at: "2026-10-22T12:00:00.000Z"',
      'updated_at: "2026-10-22T12:00:00.000Z"', 'open_tasks: []', '---', '',
      '## Projects', '- [ ] Keep today\'s task <!-- task-id: task-today-1 -->', '',
      '## Personal', '- [ ] Unrelated section task <!-- task-id: task-personal-1 -->', '',
    ].join('\n')
    fs.writeFileSync(path.join(journal, `${date}.draft.md`), existing)
    fs.writeFileSync(path.join(root, 'unrelated.txt'), 'leave alone')
    const before = snapshot(root)
    const result = previewJournalStart({
      projectRoot: root,
      options: options({ carryIds: ['task-previous-1'], descriptions: ['Plan next step'] }),
      now: at,
    })
    assert.deepEqual(snapshot(root), before)
    assert.match(result.after, /tasks:/)
    assert.doesNotMatch(result.after, /open_tasks:/)
    assert.match(result.preview, /task-previous-1/)
    assert.match(result.preview, /status: "open"/)
    assert.match(result.preview, /jira_url: "https:\/\/example\.atlassian\.net\/browse\/LRX-55"/)
    assert.match(result.preview, /pr_url: "https:\/\/github\.com\/example\/repo\/pull\/42"/)
    assert.match(result.preview, /pr_author: "Sam"/)
    assert.match(result.preview, /Plan next step/)
    assert.doesNotMatch(result.preview, /task-previous-2/)
    assert.doesNotMatch(result.preview, /LRX-55: Resolve ticket/)
    assert.match(result.approveHash, /^[a-f0-9]{64}$/)
    assert.match(result.sourceFingerprints.pipeline, /^[a-f0-9]{64}$/)
    assert.equal(result.sourceFingerprints.previous?.path, 'content/journal/2026-10-21.md')
  } finally { cleanup() }
})

test('empty selection is a no-op and explicit carry must match its source section', () => {
  const { root, journal, cleanup } = fixture()
  try {
    writePrevious(journal)
    const before = snapshot(root)
    const empty = previewJournalStart({ projectRoot: root, options: options(), now: at })
    assert.equal(empty.before, empty.after)
    assert.deepEqual(snapshot(root), before)
    assert.throws(() => previewJournalStart({
      projectRoot: root,
      options: options({ carryIds: ['task-previous-1'], section: 'External Requests' }),
      now: at,
    }), /belongs to section "Projects"/)
    assert.deepEqual(snapshot(root), before)
  } finally { cleanup() }
})

test('a completed source checkbox overrides stale open_tasks metadata', () => {
  const { root, journal, cleanup } = fixture()
  try {
    writePrevious(journal, '## Projects\n- [x] Keep project moving <!-- task-id: task-previous-1 -->\n')
    assert.throws(() => previewJournalStart({
      projectRoot: root,
      options: options({ carryIds: ['task-previous-1'] }),
      now: at,
    }), /is not open in the latest completed journal/)
  } finally { cleanup() }
})

test('metadata-only open ledger tasks carry with exact IDs, categories, and links; completed ledger tasks do not', () => {
  const { root, journal, cleanup } = fixture()
  try {
    const previous = [
      '---', 'title: "Yesterday"', 'tasks:',
      '  - section: "External Requests"',
      '    text: "LRX-77 metadata-only follow-up"',
      '    id: "ledger-carry-id"',
      '    status: "open"',
      '    ticket: "LRX-77"',
      '    jira_url: "https://example.invalid/LRX-77"',
      '    pr_url: "https://example.invalid/pr/77"',
      '    pr_author: "JT"',
      '    session_id: "ses_ledger"',
      '  - section: "Projects"',
      '    text: "Already completed"',
      '    id: "ledger-done-id"',
      '    status: "completed"',
      '---', '', '## Projects', 'Yesterday prose only.', '',
    ].join('\n')
    fs.writeFileSync(path.join(journal, '2026-10-21.md'), previous)
    fs.writeFileSync(path.join(journal, `${date}.draft.md`), [
      '---', 'title: "Today"', 'tasks:',
      '  - section: "Projects"', '    text: "Already completed"',
      '    id: "today-completed"', '    status: "completed"', '---', '', '## Projects',
    'Today work.', '',
    ].join('\n'))
    const result = previewJournalStart({
      projectRoot: root,
      options: options({ section: 'External Requests', carryIds: ['ledger-carry-id'] }),
      now: at,
    })
    assert.match(result.after, /- \[ \] LRX-77 metadata-only follow-up <!-- task-id: ledger-carry-id -->/)
    for (const metadata of [
      'section: "External Requests"', 'id: "ledger-carry-id"', 'status: "open"',
      'jira_url: "https://example.invalid/LRX-77"', 'pr_url: "https://example.invalid/pr/77"',
      'pr_author: "JT"', 'session_id: "ses_ledger"',
    ]) assert.ok(result.after.includes(metadata), `expected carried metadata ${metadata}`)
    assert.doesNotMatch(result.after, /ledger-done-id/)
    assert.match(result.after, /id: "today-completed"\n    status: "completed"/)
    assert.throws(() => previewJournalStart({
      projectRoot: root,
      options: options({ carryIds: ['ledger-done-id'] }),
      now: at,
    }), /is not open in the latest completed journal/)
  } finally { cleanup() }
})

test('legacy metadata-only open tasks remain carryable and migrate to the canonical ledger', () => {
  const { root, journal, cleanup } = fixture()
  try {
    fs.writeFileSync(path.join(journal, '2026-10-21.md'), [
      '---', 'title: "Yesterday"', 'open_tasks:',
      '  - section: "Operations"',
      '    text: "Legacy metadata follow-up"',
      '    id: "legacy-carry-id"',
      '    pr_url: "https://example.invalid/pr/31"',
      '---', '', '## Projects', 'Prose only.', '',
    ].join('\n'))
    const result = previewJournalStart({
      projectRoot: root,
      options: options({ section: 'Operations', carryIds: ['legacy-carry-id'] }),
      now: at,
    })
    assert.match(result.after, /- \[ \] Legacy metadata follow-up <!-- task-id: legacy-carry-id -->/)
    assert.match(result.after, /id: "legacy-carry-id"\n    status: "open"/)
    assert.match(result.after, /pr_url: "https:\/\/example\.invalid\/pr\/31"/)
    assert.doesNotMatch(result.after, /open_tasks:/)
  } finally { cleanup() }
})

test('apply binds exact section/options/time and updates only the today draft atomically', () => {
  const { root, journal, cleanup } = fixture()
  try {
    writePrevious(journal)
    const draftPath = path.join(journal, `${date}.draft.md`)
    const original = [
      '---', 'title: "Today"', 'created_at: "2026-10-22T12:00:00.000Z"',
      'updated_at: "2026-10-22T12:00:00.000Z"', 'open_tasks: []', '---', '',
      '## Projects', '- [ ] Existing task <!-- task-id: task-today-1 -->', '',
      '## Personal', '- [ ] Keep this section untouched <!-- task-id: task-personal-1 -->', '',
    ].join('\n')
    fs.writeFileSync(draftPath, original)
    fs.writeFileSync(path.join(root, 'unrelated.txt'), 'unchanged')
    const selected = options({ carryIds: ['task-previous-1'], descriptions: ['Plan next step'] })
    const preview = previewJournalStart({ projectRoot: root, options: selected, now: at })
    assert.equal(fs.readFileSync(draftPath, 'utf8'), original)
    assert.throws(() => applyJournalStart({
      projectRoot: root, options: options({ ...selected, descriptions: ['different task'] }),
      at: preview.at, approveHash: preview.approveHash, now: at,
    }), /Approval hash does not match/)
    const applied = applyJournalStart({ projectRoot: root, options: selected, at: preview.at, approveHash: preview.approveHash, now: at })
    assert.equal(applied.changed, true)
    assert.equal(fs.realpathSync(applied.draftPath), fs.realpathSync(draftPath))
    assert.equal(fs.readFileSync(draftPath, 'utf8'), preview.after)
    assert.equal(fs.readFileSync(path.join(root, 'unrelated.txt'), 'utf8'), 'unchanged')
    assert.deepEqual(fs.readdirSync(journal).sort(), ['2026-10-21.md', `${date}.draft.md`].sort())
    const second = previewJournalStart({ projectRoot: root, options: selected, now: at })
    assert.equal(second.before, second.after)
    assert.equal(applyJournalStart({ projectRoot: root, options: selected, at: second.at, approveHash: second.approveHash, now: at }).changed, false)
    assert.equal((fs.readFileSync(draftPath, 'utf8').match(/^- \[ \] Plan next step/gm) ?? []).length, 1)
    assert.equal((fs.readFileSync(draftPath, 'utf8').match(/^- \[ \] Keep project moving/gm) ?? []).length, 1)
  } finally { cleanup() }
})

test('apply rejects stale draft, stale previous source, and Toronto date rollover', () => {
  const { root, journal, cleanup } = fixture()
  try {
    const previous = writePrevious(journal)
    const draftPath = path.join(journal, `${date}.draft.md`)
    const draft = ['---', 'title: "Today"', 'updated_at: "old"', '---', '', '## Projects', ''].join('\n')
    fs.writeFileSync(draftPath, draft)
    const opts = options({ carryIds: ['task-previous-1'], descriptions: ['Add item'] })
    const draftPreview = previewJournalStart({ projectRoot: root, options: opts, now: at })
    fs.appendFileSync(draftPath, '\nchanged\n')
    assert.throws(() => applyJournalStart({ projectRoot: root, options: opts, at: draftPreview.at, approveHash: draftPreview.approveHash, now: at }), /Approval hash does not match/)

    fs.writeFileSync(draftPath, draft)
    const previousPreview = previewJournalStart({ projectRoot: root, options: opts, now: at })
    fs.appendFileSync(previous, '\nchanged source\n')
    assert.throws(() => applyJournalStart({ projectRoot: root, options: opts, at: previousPreview.at, approveHash: previousPreview.approveHash, now: at }), /Approval hash does not match/)

    assert.throws(() => applyJournalStart({
      projectRoot: root, options: opts, at: previousPreview.at, approveHash: previousPreview.approveHash,
      now: new Date('2026-10-23T04:30:00.000Z'),
    }), /rolled over in America\/Toronto/)
  } finally { cleanup() }
})

test('new task additions remain in the requested section and duplicates are idempotent', () => {
  const { root, journal, cleanup } = fixture()
  try {
    const original = ['---', 'title: "Today"', 'updated_at: "old"', 'open_tasks: []', '---', '',
      '## Projects', '- [ ] Other task <!-- task-id: existing-1 -->', '',
      '## Personal', '- [ ] Personal task <!-- task-id: personal-1 -->', ''].join('\n')
    fs.writeFileSync(path.join(journal, `${date}.draft.md`), original)
    const result = previewJournalStart({
      projectRoot: root,
      options: options({ section: 'Personal', descriptions: ['Personal task', 'New item'] }),
      now: at,
    })
    const body = result.after.slice(result.after.indexOf('\n## Projects'))
    assert.equal((body.match(/^- \[ \] Personal task/gm) ?? []).length, 1)
    assert.match(body, /## Projects\n- \[ \] Other task/)
    assert.match(body, /## Personal[\s\S]*- \[ \] New item/)
    const projectsSection = body.match(/## Projects[\s\S]*?(?=## Personal)/)?.[0] ?? ''
    assert.doesNotMatch(projectsSection, /New item/)
  } finally { cleanup() }
})

test('unrelated section body and metadata bytes survive a selected-section update', () => {
  const { root, journal, cleanup } = fixture()
  try {
    const unrelatedMetadata = [
      '  - section: "Personal"',
      '    text: "Metadata-only keeper"',
      '    id: "meta-personal"',
      '    status: "open"',
      '    pr_author: "Keep exactly"',
      '',
    ].join('\n')
    const unrelatedBody = [
      '## Personal',
      '- [ ] This task has no explicit ID',
      'Unrelated prose is preserved byte-for-byte.',
      '',
    ].join('\n')
    const original = [
      '---', 'title: "Today"', 'updated_at: "old"', 'tasks:',
      '  - section: "Projects"', '    text: "Existing task"', '    id: "existing-project-task"', '    status: "open"',
      unrelatedMetadata.trimEnd(), '---', '',
      '## Projects', '- [ ] Existing task <!-- task-id: existing-project-task -->', '',
      unrelatedBody,
    ].join('\n').replace(/\n/g, '\r\n')
    const unrelatedMetadataCrLf = unrelatedMetadata.trimEnd().replace(/\n/g, '\r\n')
    const unrelatedBodyCrLf = unrelatedBody.replace(/\n/g, '\r\n')
    fs.writeFileSync(path.join(journal, `${date}.draft.md`), original)
    const result = previewJournalStart({
      projectRoot: root,
      options: options({ section: 'projects', descriptions: ['New selected task'] }),
      now: at,
    })
    assert.ok(result.after.includes(unrelatedBodyCrLf))
    assert.ok(result.after.includes(unrelatedMetadataCrLf))
    assert.match(result.after, /## Projects[\s\S]*- \[ \] New selected task/)
    assert.match(result.after, /  - section: "Projects"\r?\n    text: "New selected task"\r?\n    id: "[^"]+"\r?\n    status: "open"/)
    assert.doesNotMatch(result.after, /## projects\n/)
    assert.doesNotMatch(result.preview, /-## Personal/)
    assert.match(result.preview, / ## Personal/)
  } finally { cleanup() }
})

test('a carry without an explicit source ID uses the collector stable ID for the source date', () => {
  const { root, journal, cleanup } = fixture()
  try {
    const sourceBody = '## Projects\n- [ ] Legacy task without an ID\n'
    const sourceId = parseJournalTasks(sourceBody, '2026-10-21').tasks[0].id
    fs.writeFileSync(path.join(journal, '2026-10-21.md'), `---\ntitle: "Yesterday"\nopen_tasks: []\n---\n\n${sourceBody}`)
    const result = previewJournalStart({
      projectRoot: root,
      options: options({ carryIds: [sourceId] }),
      now: at,
    })
    assert.match(result.after, new RegExp(`- \\[ \\] Legacy task without an ID <!-- task-id: ${sourceId} -->`))
    assert.match(result.after, new RegExp(`id: "${sourceId}"\\r?\\n    status: "open"`))
  } finally { cleanup() }
})

test('carried open task preserves dated progress in its body and canonical metadata without changing its checkbox', () => {
  const { root, journal, cleanup } = fixture()
  try {
    const previous = [
      '---', 'title: "Yesterday"', 'tasks:',
      '  - section: "Projects"', '    text: "Keep project moving"', '    id: "task-previous-1"', '    status: "open"',
      '    updates:', '      - text: "Waiting for review"', '        date: "2026-10-20"',
      '---', '', '## Projects', '- [ ] Keep project moving <!-- task-id: task-previous-1 -->',
      '  - 2026-10-20: Waiting for review', '',
    ].join('\n')
    fs.writeFileSync(path.join(journal, '2026-10-21.md'), previous)
    const result = previewJournalStart({
      projectRoot: root, options: options({ carryIds: ['task-previous-1'] }), now: at,
    })
    assert.match(result.after, /- \[ \] Keep project moving <!-- task-id: task-previous-1 -->\n  - 2026-10-20: Waiting for review/)
    assert.match(result.after, /updates:\n\s+- text: "Waiting for review"\n\s+date: "2026-10-20"/)
    assert.doesNotMatch(result.after, /- \[x\] Keep project moving/)
    assert.equal((result.after.match(/2026-10-20: Waiting for review/g) ?? []).length, 1)
  } finally { cleanup() }
})

test('later start reconciliation keeps existing metadata and body progress, including completed records', () => {
  const { root, journal, cleanup } = fixture()
  try {
    const current = [
      '---', 'title: "Today"', 'tasks:',
      '  - section: "Projects"', '    text: "Done task"', '    id: "done-with-note"', '    status: "completed"',
      '    updates:', '      - text: "Waiting on final verification"', '        date: "2026-10-21"',
      '---', '', '## Projects', '- [x] Done task <!-- task-id: done-with-note -->',
      '  - 2026-10-21: Waiting on final verification', '',
    ].join('\n')
    fs.writeFileSync(path.join(journal, `${date}.draft.md`), current)
    const result = previewJournalStart({
      projectRoot: root, options: options({ descriptions: ['New task'] }), now: at,
    })
    assert.match(result.after, /- \[x\] Done task <!-- task-id: done-with-note -->\n  - 2026-10-21: Waiting on final verification/)
    assert.match(result.after, /text: "Done task"\n    id: "done-with-note"\n    status: "completed"[\s\S]*?Waiting on final verification/)
    assert.equal((result.after.match(/2026-10-21: Waiting on final verification/g) ?? []).length, 1)
  } finally { cleanup() }
})

test('a completed current checkbox masks previous carry and remains recorded in the ledger', () => {
  const { root, journal, cleanup } = fixture()
  try {
    const previous = [
      '---', 'title: "Yesterday"', 'tasks: []', '---', '',
      '## Projects', '- [ ] Original wording <!-- task-id: stable-carry-id -->', '',
    ].join('\n')
    const current = [
      '---', 'title: "Today"', 'updated_at: "leave timestamp"', 'tasks:',
      '  - section: "Projects"', '    text: "Edited wording"',
      '    id: "stable-carry-id"', '    status: "open"', '---', '',
      '## Projects', '', '## Personal', '- [x] Edited wording <!-- task-id: stable-carry-id -->', '',
    ].join('\n')
    fs.writeFileSync(path.join(journal, '2026-10-21.md'), previous)
    fs.writeFileSync(path.join(journal, `${date}.draft.md`), current)
    const result = previewJournalStart({
      projectRoot: root,
      options: options({ carryIds: ['stable-carry-id'] }),
      now: at,
    })
    assert.equal(result.before, current)
    assert.match(result.after, /id: "stable-carry-id"\n    status: "completed"/)
    assert.doesNotMatch(result.after, /open_tasks:/)
    assert.doesNotMatch(result.after, /Original wording/)
  } finally { cleanup() }
})

test('no selection with no current draft is a true no-op and apply creates no directories', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'journal-start-empty-'))
  try {
    const result = previewJournalStart({ projectRoot: root, options: { carryIds: [], descriptions: [] }, now: at })
    assert.equal(result.before, '')
    assert.equal(result.after, '')
    assert.equal(result.preview, `No changes needed: ${result.draftPath}`)
    assert.equal(applyJournalStart({
      projectRoot: root, options: { carryIds: [], descriptions: [] },
      at: result.at, approveHash: result.approveHash, now: at,
    }).changed, false)
    assert.equal(fs.existsSync(path.join(root, 'content')), false)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('new-file preview displays the actual scaffold and identical descriptions do not rewrite timestamps', () => {
  const { root, journal, cleanup } = fixture()
  try {
    const created = previewJournalStart({
      projectRoot: root, options: options({ descriptions: ['Start new task'] }), now: at,
    })
    assert.equal(created.before, '')
    assert.match(created.preview, /^--- a\/content\/journal\/2026-10-22\.draft\.md\n\+\+\+ b\/content\/journal\/2026-10-22\.draft\.md\n@@ -0,0 \+/)
    assert.match(created.preview, /\+created_at: "2026-10-22T15:04:05.000Z"/)
    assert.match(created.preview, /\+tasks:/)
    assert.match(created.preview, /\+    status: "open"/)

    const existing = [
      '---', 'title: "Today"', 'updated_at: "must not change"', 'open_tasks: []', '---', '',
      '## Projects', '- [ ] Already planned', '',
    ].join('\n')
    fs.writeFileSync(path.join(journal, `${date}.draft.md`), existing)
    const duplicate = previewJournalStart({
      projectRoot: root, options: options({ descriptions: ['Already planned'] }), now: at,
    })
    assert.match(duplicate.after, /updated_at: "2026-10-22T15:04:05.000Z"/)
    assert.match(duplicate.after, /tasks:\n[\s\S]*text: "Already planned"\n    id: "task-20261022-[^"]+"\n    status: "open"/)
  } finally { cleanup() }
})

test('preview diffs remain complete while omitting unchanged distant lines', () => {
  const before = Array.from({ length: 24 }, (_, index) => `line-${index + 1}`).join('\n') + '\n'
  const after = before.replace('line-2', 'changed-2').replace('line-22', 'changed-22')
  const diff = journalStartInternals.fullDiff('journal.md', before, after)
  assert.equal((diff.match(/^@@ /gm) ?? []).length, 2)
  assert.match(diff, /-line-2\n\+changed-2/)
  assert.match(diff, /-line-22\n\+changed-22/)
  assert.doesNotMatch(diff, / line-12/)
})

test('published journal and symlink draft paths are rejected without creating cache artifacts', () => {
  const { root, journal, cleanup } = fixture()
  try {
    fs.writeFileSync(path.join(journal, `${date}.md`), 'published')
    assert.throws(() => previewJournalStart({ projectRoot: root, options: options(), now: at }), /Published journal already exists/)
    fs.unlinkSync(path.join(journal, `${date}.md`))
    fs.symlinkSync(path.join(root, 'outside.md'), path.join(journal, `${date}.draft.md`))
    assert.throws(() => previewJournalStart({ projectRoot: root, options: options(), now: at }), /symlink path/)
    assert.deepEqual(fs.readdirSync(root).sort(), ['content'])
    assert.equal(journalStartInternals.pipelineFingerprint().length, 64)
  } finally { cleanup() }
})

test('preview-only entrypoint rejects confirmation and write flags', () => {
  assert.throws(() => runJournalPreview(['--confirm']), /preview-only/)
  assert.throws(() => runJournalPreview(['--write', '--section', 'Projects']), /Unknown option/)
  assert.throws(() => runJournalPreview(['--at', '2026-10-22T15:04:05.000Z']), /only valid with --confirm/)
})
