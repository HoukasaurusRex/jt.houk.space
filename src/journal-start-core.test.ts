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
import { applyJournalHold, previewJournalHold, readJournalBacklog } from './journal-backlog.ts'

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
    '    repo: "monocle"',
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
    assert.match(result.preview, /repo: "monocle"/)
    assert.match(result.preview, /Plan next step/)
    assert.doesNotMatch(result.preview, /task-previous-2/)
    assert.doesNotMatch(result.preview, /LRX-55: Resolve ticket/)
    assert.match(result.approveHash, /^[a-f0-9]{64}$/)
    assert.match(result.sourceFingerprints.pipeline, /^[a-f0-9]{64}$/)
    assert.equal(result.sourceFingerprints.previous?.path, 'content/journal/2026-10-21.md')
  } finally { cleanup() }
})

test('explicit backlog activation moves one parked task back open with stable metadata and archived history', () => {
  const { root, journal, cleanup } = fixture()
  try {
    const source = [
      '---', 'title: "Today"', 'tasks:', '  - section: "Projects"', '    text: "Resume LRX-88"',
      '    id: "parked-task"', '    status: "open"', '    ticket: "LRX-88"',
      '    pr_url: "https://github.com/acme/app/pull/88"', '    pr_author: "jt"',
      '    repo: "acme/app"', '    context: "Waiting for a dependency"',
      '    next_action:', '      text: "Ask for a dependency"', '---', '', '## Projects',
      '- [ ] Resume LRX-88 <!-- task-id: parked-task -->', '  - 2026-10-21: Previous progress note', '',
    ].join('\n')
    fs.writeFileSync(path.join(journal, `${date}.draft.md`), source)
    const defer = previewJournalHold(root, date, ['parked-task'], at.toISOString())
    applyJournalHold(root, date, ['parked-task'], at.toISOString(), defer.approveHash)
    const activation = previewJournalStart({ projectRoot: root, options: options({ backlogIds: ['parked-task'] }), now: at })
    assert.match(activation.preview, /parked-task/)
    assert.match(activation.preview, /history/)
    assert.equal(readJournalBacklog(root).tasks.length, 1, 'preview does not move backlog data')
    assert.match(activation.after, /- \[ \] Resume LRX-88 <!-- task-id: parked-task -->/)
    assert.match(activation.after, /id: "parked-task"\n    status: "open"/)
    assert.match(activation.after, /pr_url: "https:\/\/github\.com\/acme\/app\/pull\/88"/)
    assert.match(activation.after, /repo: "acme\/app"/)
    assert.match(activation.after, /updates: \[\]/)
    assert.doesNotMatch(activation.after, /Previous progress note/)
    applyJournalStart({ projectRoot: root, options: options({ backlogIds: ['parked-task'] }), now: at, at: activation.at, approveHash: activation.approveHash })
    const backlog = readJournalBacklog(root)
    assert.equal(backlog.tasks.length, 0)
    assert.equal(backlog.history.length, 1)
    assert.equal(backlog.history[0].task.updates?.[0].text, 'Previous progress note')
    assert.equal(backlog.history[0].task.id, 'parked-task')
    const saved = fs.readFileSync(path.join(journal, `${date}.draft.md`), 'utf8')
    assert.equal((saved.match(/task-id: parked-task/g) ?? []).length, 1)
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

test('explicit carry moves retain metadata but omit prior progress while preserving the source', () => {
  const { root, journal, cleanup } = fixture()
  try {
    const previous = [
      '---', 'title: "Yesterday"', 'tasks:',
      '  - section: "Projects"', '    text: "Move this follow-up"',
      '    id: "stable-move-id"', '    status: "open"',
      '    jira_url: "https://example.invalid/LRX-88"',
      '    pr_url: "https://example.invalid/pr/88"',
      '    pr_author: "JT"', '    session_id: "ses_move"',
      '    updates:', '      - text: "Waiting for review"', '        date: "2026-10-20"',
      '      - text: "Verified the reproduction"',
      '---', '', '## Projects', '- [ ] Move this follow-up <!-- task-id: stable-move-id -->',
      '  - 2026-10-20: Waiting for review', '  - Verified the reproduction', '',
    ].join('\n')
    const previousPath = path.join(journal, '2026-10-21.md')
    fs.writeFileSync(previousPath, previous)
    const draftPath = path.join(journal, `${date}.draft.md`)
    const originalDraft = ['---', 'title: "Today"', 'updated_at: "old"', 'tasks: []', '---', '',
      '## External Requests', 'Existing work.', ''].join('\n')
    fs.writeFileSync(draftPath, originalDraft)
    const before = snapshot(root)
    const selected = options({ section: 'External Requests', carryIds: ['stable-move-id'], moveCarries: true })
    const preview = previewJournalStart({ projectRoot: root, options: selected, now: at })

    assert.deepEqual(snapshot(root), before, 'preview does not write any files')
    let cliOutput = ''
    const originalLog = console.log
    console.log = (...values: unknown[]) => { cliOutput += `${values.join(' ')}\n` }
    try {
      runJournalPreview(['--section', 'External Requests', '--carry', 'stable-move-id', '--move-carries'], root, at)
    } finally { console.log = originalLog }
    assert.ok(cliOutput.includes(preview.approveHash))
    assert.match(cliOutput, /repeat the same --section, --carry, --carry-updates, --follow-up, --move-carries/)
    assert.deepEqual(snapshot(root), before, 'CLI preview does not write any files')
    assert.match(preview.after, /## External Requests[\s\S]*- \[ \] Move this follow-up <!-- task-id: stable-move-id -->/)
    assert.match(preview.after, /section: "External Requests"\n    text: "Move this follow-up"\n    id: "stable-move-id"\n    status: "open"/)
    for (const metadata of [
      'jira_url: "https://example.invalid/LRX-88"',
      'pr_url: "https://example.invalid/pr/88"',
      'pr_author: "JT"', 'session_id: "ses_move"',
    ]) assert.ok(preview.after.includes(metadata), `expected moved metadata ${metadata}`)
    assert.match(preview.after, /- \[ \] Move this follow-up <!-- task-id: stable-move-id -->\n/)
    assert.doesNotMatch(preview.after, /Waiting for review|Verified the reproduction/)
    assert.doesNotMatch(preview.after, /updates:/)

    const hashProbeOptions = options({ carryIds: ['stable-move-id'], moveCarries: true })
    const hashProbe = previewJournalStart({ projectRoot: root, options: hashProbeOptions, now: at })
    assert.throws(() => applyJournalStart({
      projectRoot: root,
      options: { ...hashProbeOptions, moveCarries: false },
      at: hashProbe.at,
      approveHash: hashProbe.approveHash,
      now: at,
    }), /Approval hash does not match/)
    const applied = applyJournalStart({
      projectRoot: root, options: selected, at: preview.at, approveHash: preview.approveHash, now: at,
    })
    assert.equal(applied.changed, true)
    assert.equal(fs.readFileSync(draftPath, 'utf8'), preview.after)
    assert.equal(fs.readFileSync(previousPath, 'utf8'), previous, 'published source entry bytes remain unchanged')
    assert.equal(fs.readFileSync(previousPath, 'utf8'), before.get(path.relative(root, previousPath)))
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

test('carried open task omits historical progress from today while preserving the published source', () => {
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
    assert.match(result.after, /- \[ \] Keep project moving <!-- task-id: task-previous-1 -->/)
    assert.doesNotMatch(result.after, /Waiting for review|updates:/)
    assert.doesNotMatch(result.after, /- \[x\] Keep project moving/)
    assert.equal(fs.readFileSync(path.join(journal, '2026-10-21.md'), 'utf8'), previous)
  } finally { cleanup() }
})

test('today progress survives an idempotent carry start without importing source progress', () => {
  const { root, journal, cleanup } = fixture()
  try {
    const source = [
      '---', 'title: "Yesterday"', 'tasks:', '  - section: "Projects"',
      '    text: "Carry this"', '    id: "stable-carry"', '    status: "open"',
      '    updates:', '      - text: "Old source update"', '---', '', '## Projects',
      '- [ ] Carry this <!-- task-id: stable-carry -->', '  - Old source update', '',
    ].join('\n')
    fs.writeFileSync(path.join(journal, '2026-10-21.md'), source)
    const today = [
      '---', 'title: "Today"', 'tasks:', '  - section: "Projects"', '    text: "Carry this"',
      '    id: "stable-carry"', '    status: "open"', '    updates:', '      - text: "Today actual update"', '---', '',
      '## Projects', '- [ ] Carry this <!-- task-id: stable-carry -->', '  - Today actual update', '',
    ].join('\n')
    fs.writeFileSync(path.join(journal, `${date}.draft.md`), today)
    const result = previewJournalStart({ projectRoot: root, options: options({ carryIds: ['stable-carry'] }), now: at })
    assert.match(result.after, /Today actual update/)
    assert.doesNotMatch(result.after, /Old source update/)
  } finally { cleanup() }
})

test('carry text/context edits keep the source ID, omit old updates, and are approval-hash bound', () => {
  const { root, journal, cleanup } = fixture()
  try {
    const source = [
      '---', 'title: "Yesterday"', 'tasks:', '  - section: "Projects"', '    text: "Old wording"',
      '    id: "stable-carry"', '    status: "open"', '    context: "old context"',
      '    updates:', '      - text: "historical"', '---', '', '## Projects',
      '- [ ] Old wording <!-- task-id: stable-carry -->', '  - historical', '',
    ].join('\n')
    fs.writeFileSync(path.join(journal, '2026-10-21.md'), source)
    const selected = options({ carryIds: ['stable-carry'], carryUpdates: [{ id: 'stable-carry', text: 'New wording', context: null }] })
    const preview = previewJournalStart({ projectRoot: root, options: selected, now: at })
    assert.match(preview.after, /- \[ \] New wording <!-- task-id: stable-carry -->/)
    assert.match(preview.after, /id: "stable-carry"/)
    assert.doesNotMatch(preview.after, /historical|old context/)
    assert.throws(() => applyJournalStart({
      projectRoot: root,
      options: options({ carryIds: ['stable-carry'], carryUpdates: [{ id: 'stable-carry', text: 'Changed again', context: null }] }),
      at: preview.at, approveHash: preview.approveHash, now: at,
    }), /Approval hash does not match/)
    assert.throws(() => previewJournalStart({
      projectRoot: root, options: options({ carryIds: ['stable-carry'], carryUpdates: [{ id: 'other-id', context: 'x' }] }), now: at,
    }), /requires the same selected --carry ID/)
  } finally { cleanup() }
})

test('explicit follow-up creates a deterministic new task with lineage and inherited metadata', () => {
  const { root, journal, cleanup } = fixture()
  try {
    const source = [
      '---', 'title: "Yesterday"', 'tasks:', '  - section: "Projects"', '    text: "Complete XEO-42"',
      '    id: "parent-task"', '    status: "open"', '    ticket: "XEO-42"',
      '    jira_url: "https://lightspeedhq.atlassian.net/browse/XEO-42"',
      '    pr_url: "https://github.com/acme/app/pull/42"', '    pr_author: "octocat"', '    repo: "vend/monocle"',
      '    context: "parent context"', '    next_action:', '      text: "Deploy XEO-42"',
      '      section: "Operations"', '      context: "after approval"', '---', '',
      '## Projects', '- [x] Complete XEO-42 <!-- task-id: parent-task -->', '  - old progress', '',
    ].join('\n')
    fs.writeFileSync(path.join(journal, '2026-10-21.md'), source)
    const baseId = parseJournalTasks('## Operations\n- [ ] Deploy XEO-42', date).tasks[0].id
    fs.writeFileSync(path.join(journal, `${date}.draft.md`), [
      '---', 'title: "Today"', 'updated_at: "old"', 'tasks: []', '---', '', '## Operations',
      `- [ ] Existing collision <!-- task-id: ${baseId} -->`, '',
    ].join('\n'))
    const selected = options({ followUpId: 'parent-task', section: 'Operations' })
    const preview = previewJournalStart({ projectRoot: root, options: selected, now: at })
    assert.match(preview.after, /## Operations/)
    const generatedId = preview.after.match(/- \[ \] Deploy XEO-42 <!-- task-id: ([^>]+) -->/)?.[1]
    assert.ok(generatedId)
    assert.notEqual(generatedId, 'parent-task')
    assert.equal(generatedId, `${baseId}-2`, 'ID collision is resolved deterministically')
    assert.match(preview.after, /- \[ \] Deploy XEO-42 <!-- task-id: [^>]+ -->/)
    assert.match(preview.after, /follow_up_of: "parent-task"/)
    assert.match(preview.after, /context: "after approval"/)
    assert.match(preview.after, /ticket: "XEO-42"/)
    assert.match(preview.after, /jira_url: "https:\/\/lightspeedhq\.atlassian\.net\/browse\/XEO-42"/)
    assert.match(preview.after, /pr_url: "https:\/\/github\.com\/acme\/app\/pull\/42"/)
    assert.match(preview.after, /pr_author: "octocat"/)
    assert.match(preview.after, /repo: "vend\/monocle"/)
    assert.doesNotMatch(preview.after, /old progress|parent context/)
    assert.match(preview.after, /^---\r?\n[\s\S]*?\r?\n---\r?\n/)
    assert.throws(() => previewJournalStart({
      projectRoot: root, options: options({ followUpId: 'parent-task', section: 'Projects' }), now: at,
    }), /resolves to section "Operations"/)

    fs.writeFileSync(path.join(journal, `${date}.draft.md`), preview.after)
    const repeated = previewJournalStart({ projectRoot: root, options: selected, now: at })
    assert.equal(repeated.before, repeated.after)
    assert.match(repeated.after, /repo: "vend\/monocle"/)
    const completedToday = preview.after.replace(`- [ ] Deploy XEO-42 <!-- task-id: ${generatedId} -->`, `- [x] Deploy XEO-42 <!-- task-id: ${generatedId} -->`)
    fs.writeFileSync(path.join(journal, `${date}.draft.md`), completedToday)
    const completedRepeat = previewJournalStart({ projectRoot: root, options: selected, now: at })
    assert.match(completedRepeat.after, new RegExp(`text: "Deploy XEO-42"\n    id: "${generatedId}"\n    status: "completed"`))
    assert.match(completedRepeat.after, new RegExp(`- \\[x\\] Deploy XEO-42 <!-- task-id: ${generatedId} -->`))
    assert.equal((completedRepeat.after.match(/follow_up_of: "parent-task"/g) ?? []).length, 1)
    fs.writeFileSync(path.join(journal, `${date}.draft.md`), completedRepeat.after)
    const stableCompleted = previewJournalStart({ projectRoot: root, options: selected, now: at })
    assert.equal(stableCompleted.before, stableCompleted.after)
  } finally { cleanup() }
})

test('follow-up selection requires an explicit next action and completed source checkbox', () => {
  const { root, journal, cleanup } = fixture()
  try {
    fs.writeFileSync(path.join(journal, '2026-10-21.md'), [
      '---', 'title: "Yesterday"', 'tasks:', '  - section: "Projects"', '    text: "No action"',
      '    id: "no-action"', '    status: "completed"', '  - section: "Projects"',
      '    text: "Still open"', '    id: "open-action"', '    status: "completed"',
      '    next_action:', '      text: "Should not follow"', '---', '', '## Projects',
      '- [x] No action <!-- task-id: no-action -->',
      '  This prose mentions a possible next action but is not metadata.',
      '- [ ] Still open <!-- task-id: open-action -->', '',
    ].join('\n'))
    assert.throws(() => previewJournalStart({ projectRoot: root, options: options({ followUpId: 'no-action' }), now: at }), /no explicit next_action/)
    assert.throws(() => previewJournalStart({ projectRoot: root, options: options({ followUpId: 'open-action' }), now: at }), /not completed/)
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

test('new-task metadata keeps outcomes link-free, derives Jira links for all ticket keys, and survives carry', () => {
  const { root, journal, cleanup } = fixture()
  try {
    const selected = options({
      descriptions: ['Ship the XEO-42 fix [PR #17](https://github.com/acme/app/pull/17) and [ticket](https://lightspeedhq.atlassian.net/browse/XEO-42)'],
      taskMetadata: [{
        ticket: 'XEO-42', pr_author: 'octocat', repo: 'vend/monocle', context: 'current context',
        next_action: { text: 'Verify deployment', section: 'Operations', context: 'after release' },
        follow_up_of: 'parent-task',
      }],
    })
    const preview = previewJournalStart({ projectRoot: root, options: selected, now: at })
    assert.match(preview.after, /- \[ \] Ship the XEO-42 fix PR #17 and ticket/)
    assert.doesNotMatch(preview.after.match(/^- \[ \] Ship.*$/m)?.[0] ?? '', /https:\/\//)
    assert.match(preview.after, /ticket: "XEO-42"/)
    assert.match(preview.after, /jira_url: "https:\/\/lightspeedhq\.atlassian\.net\/browse\/XEO-42"/)
    assert.match(preview.after, /pr_url: "https:\/\/github\.com\/acme\/app\/pull\/17"/)
    assert.match(preview.after, /pr_author: "octocat"/)
    assert.match(preview.after, /repo: "vend\/monocle"/)
    assert.match(preview.after, /context: "current context"/)
    assert.match(preview.after, /next_action:\n      text: "Verify deployment"\n      section: "Operations"\n      context: "after release"/)
    assert.match(preview.after, /follow_up_of: "parent-task"/)
    assert.throws(() => applyJournalStart({
      projectRoot: root,
      options: options({ ...selected, taskMetadata: [{ ticket: 'XEO-42', pr_author: 'someone-else', repo: 'vend/monocle' }] }),
      at: preview.at, approveHash: preview.approveHash, now: at,
    }), /Approval hash does not match/)
    assert.equal(applyJournalStart({ projectRoot: root, options: selected, at: preview.at, approveHash: preview.approveHash, now: at }).changed, true)
    const saved = fs.readFileSync(path.join(journal, `${date}.draft.md`), 'utf8')
    const task = parseJournalTasks(saved.slice(saved.indexOf('\n## Projects')), date).tasks[0]
    fs.writeFileSync(path.join(journal, `${date}.md`), saved)
    const nextAt = new Date('2026-10-23T15:04:05.000Z')
    const carried = previewJournalStart({
      projectRoot: root,
      options: options({ carryIds: [task.id] }),
      now: nextAt,
    })
    assert.match(carried.after, /jira_url: "https:\/\/lightspeedhq\.atlassian\.net\/browse\/XEO-42"/)
    assert.match(carried.after, /pr_url: "https:\/\/github\.com\/acme\/app\/pull\/17"/)
    assert.match(carried.after, /pr_author: "octocat"/)
    assert.match(carried.after, /repo: "vend\/monocle"/)
    assert.match(carried.after, /context: "current context"/)
    assert.match(carried.after, /next_action:/)
    assert.match(carried.after, /follow_up_of: "parent-task"/)
  } finally { cleanup() }
})

test('metadata validates URLs and explicit ticket identity, and duplicate descriptions cannot change metadata', () => {
  const { root, journal, cleanup } = fixture()
  try {
    for (const metadata of [
      { ticket: 'XEO-42', jira_url: 'https://lightspeedhq.atlassian.net/browse/XEO-43' },
      { jira_url: 'javascript:alert(1)' },
      { pr_url: 'https://github.com/acme/app/issues/17' },
      { pr_author: 'not a login' },
      { repo: 'https://github.com/acme/app' },
    ]) assert.throws(() => previewJournalStart({
      projectRoot: root, options: options({ descriptions: ['Work item'], taskMetadata: [metadata] }), now: at,
    }))

    const original = ['---', 'title: "Today"', 'tasks:', '  - section: "Projects"',
      '    text: "Existing item"', '    id: "existing-item"', '    status: "open"',
      '    pr_url: "https://github.com/acme/app/pull/17"', '---', '', '## Projects',
      '- [ ] Existing item <!-- task-id: existing-item -->', ''].join('\n')
    fs.writeFileSync(path.join(journal, `${date}.draft.md`), original)
    assert.throws(() => previewJournalStart({
      projectRoot: root,
      options: options({ descriptions: ['Existing item'], taskMetadata: [{ pr_url: 'https://github.com/acme/app/pull/18' }] }),
      now: at,
    }), /conflicting metadata/)
    assert.throws(() => previewJournalStart({
      projectRoot: root,
      options: options({ descriptions: ['Existing item'], taskMetadata: [{ repo: 'monocle' }] }),
      now: at,
    }), /conflicting metadata/)
    assert.throws(() => previewJournalStart({
      projectRoot: root,
      options: options({ descriptions: ['New item', 'New item'], taskMetadata: [
        { pr_author: 'octocat' }, { pr_author: 'another-user' },
      ] }),
      now: at,
    }), /conflicting metadata/)
  } finally { cleanup() }
})

test('only canonical PR and Jira links are removed from outcome text', () => {
  const { root, cleanup } = fixture()
  try {
    const result = previewJournalStart({
      projectRoot: root,
      options: options({ descriptions: ['Review [PR](https://github.com/acme/app/pull/9) and [spec](https://example.com/spec)'] }),
      now: at,
    })
    assert.match(result.after, /Review PR and \[spec\]\(https:\/\/example\.com\/spec\)/)
    assert.match(result.after, /pr_url: "https:\/\/github\.com\/acme\/app\/pull\/9"/)
    assert.doesNotMatch(result.after, /jira_url:/)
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
