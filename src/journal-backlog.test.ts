import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { test } from 'node:test'
import { applyJournalHold, journalBacklogInternals, parseJournalBacklog, previewJournalHold, readJournalBacklog } from './journal-backlog.ts'
import { readTaskMetadata, patchTaskLedger, type JournalTaskMetadata } from './journal-tasks.ts'
import { runJournalBacklog } from './journal-backlog-cli.ts'

const date = '2026-11-17'
const at = '2026-11-17T15:00:00.000Z'
const fixture = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'journal-backlog-'))
  const journal = path.join(root, 'content', 'journal')
  fs.mkdirSync(journal, { recursive: true })
  return { root, journal, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) }
}
const draft = (journal: string, value?: string) => {
  const file = path.join(journal, `${date}.draft.md`)
  fs.writeFileSync(file, value ?? [
    '---', 'title: "Today"', 'tasks:',
    '  - section: "Projects"', '    text: "Move LRX-42"', '    id: "hold-me"', '    status: "open"',
    '    ticket: "LRX-42"', '    pr_url: "https://github.com/acme/app/pull/42"',
    '    pr_author: "jt"', '    repo: "acme/app"', '    context: "Waiting for input"',
    '    next_action:', '      text: "Ask for the input"', '    updates:', '      - text: "old progress"', '        date: "2026-11-16"',
    '  - section: "Projects"', '    text: "Keep this"', '    id: "stay"', '    status: "open"', '---', '',
    '## Projects', '- [ ] Move LRX-42 <!-- task-id: hold-me -->', '  - 2026-11-16: old progress',
    '- [ ] Keep this <!-- task-id: stay -->', 'Unrelated trailing prose  ', '',
  ].join('\n'))
  return file
}

test('canonical task status accepts on-hold and legacy open_tasks remain open', () => {
  const parsed = readTaskMetadata('tasks:\n  - section: "Projects"\n    text: "Parked"\n    id: "parked"\n    status: "on-hold"\n')
  assert.equal(parsed.get('parked')?.status, 'on-hold')
  const roundtrip = readTaskMetadata(patchTaskLedger('---\n---\n', [...parsed.values()]))
  assert.equal(roundtrip.get('parked')?.status, 'on-hold')
  assert.equal(readTaskMetadata('open_tasks:\n  - section: Projects\n    text: Legacy\n    id: legacy\n').get('legacy')?.status, 'open')
  assert.throws(() => readTaskMetadata('tasks:\n  - section: Projects\n    text: Bad\n    id: bad\n    status: waiting\n'), /Invalid canonical task status/)
})

test('absent backlog reads as empty without creating operational files', () => {
  const { root, cleanup } = fixture()
  try {
    assert.deepEqual(readJournalBacklog(root), { version: 1, tasks: [], history: [] })
    assert.equal(fs.existsSync(path.join(root, '.opencode')), false)
  } finally { cleanup() }
})

test('read-only backlog list includes activation context and clearly historical notes', () => {
  const { root, cleanup } = fixture()
  try {
    const directory = path.join(root, '.opencode', 'journal')
    fs.mkdirSync(directory, { recursive: true })
    const entry = {
      task: { id: 'listed', section: 'Projects', text: 'Listed task', status: 'on-hold', context: 'Waiting on a dependency', next_action: { text: 'Ask the owner' }, updates: [{ text: 'Original undated note' }] },
      source: { date, file: `content/journal/${date}.draft.md` },
    }
    fs.writeFileSync(path.join(directory, 'backlog.json'), JSON.stringify({
      version: 1, tasks: [entry], history: [{ ...entry, archivedAt: at }],
    }))
    const output: string[] = []
    const originalLog = console.log
    console.log = (value?: unknown) => { output.push(String(value ?? '')) }
    try { runJournalBacklog([], root) } finally { console.log = originalLog }
    assert.match(output.join('\n'), /- Selectable: listed \[on-hold; Projects\]/)
    assert.match(output.join('\n'), /Context: Waiting on a dependency/)
    assert.match(output.join('\n'), /Next action: Ask the owner/)
    assert.match(output.join('\n'), /Historical note \(date not recorded\): Original undated note/)
    assert.match(output.join('\n'), /Archived move history \(not selectable\)/)
  } finally { cleanup() }
})

test('deferral preview is read-only and exact approval moves selected task and metadata', () => {
  const { root, journal, cleanup } = fixture()
  try {
    const source = draft(journal)
    const original = fs.readFileSync(source, 'utf8')
    const preview = previewJournalHold(root, date, ['hold-me'], at)
    assert.equal(fs.readFileSync(source, 'utf8'), original)
    assert.equal(fs.existsSync(path.join(root, '.opencode', 'journal', 'backlog.json')), false)
    assert.match(preview.preview, /--- a\/content\/journal\/2026-11-17\.draft\.md/)
    assert.match(preview.preview, /-- \[ \] Move LRX-42/)
    assert.match(preview.preview, /\+\+\+ b\/\.opencode\/journal\/backlog\.json/)
    assert.match(preview.preview, /\+\s+"id": "hold-me"/)
    applyJournalHold(root, date, ['hold-me'], at, preview.approveHash)
    const changed = fs.readFileSync(source, 'utf8')
    assert.doesNotMatch(changed, /hold-me|Move LRX-42|old progress/)
    assert.match(changed, /Keep this/)
    assert.match(changed, /  - section: "Projects"\n    text: "Keep this"\n    id: "stay"\n    status: "open"/)
    assert.doesNotMatch(changed, /updates: \[\]/)
    assert.match(changed, /Unrelated trailing prose  \n/)
    const backlog = readJournalBacklog(root)
    assert.equal(backlog.tasks.length, 1)
    assert.deepEqual(backlog.tasks[0].task, {
      id: 'hold-me', section: 'Projects', text: 'Move LRX-42', status: 'on-hold', ticket: 'LRX-42',
      pr_url: 'https://github.com/acme/app/pull/42', pr_author: 'jt', repo: 'acme/app',
      updates: [{ text: 'old progress', date: '2026-11-16' }], context: 'Waiting for input',
      next_action: { text: 'Ask for the input' },
    })
    assert.equal(backlog.tasks[0].source.date, date)
  } finally { cleanup() }
})

test('backlog parser strictly rejects unsupported lifecycle states and duplicate IDs', () => {
  const task: JournalTaskMetadata = { id: 'parked', section: 'Projects', text: 'Parked', status: 'on-hold' }
  const base = { version: 1, tasks: [{ task, source: { date, file: `content/journal/${date}.draft.md` } }], history: [] }
  assert.equal(parseJournalBacklog(JSON.stringify(base)).tasks[0].task.status, 'on-hold')
  assert.throws(() => parseJournalBacklog(JSON.stringify({ ...base, extra: true })), /strict version 1 schema/)
  assert.throws(() => parseJournalBacklog(JSON.stringify({ ...base, tasks: [base.tasks[0], base.tasks[0]] })), /Duplicate backlog task ID/)
  assert.throws(() => parseJournalBacklog(JSON.stringify({ ...base, tasks: [{ ...base.tasks[0], task: { ...task, status: 'open' } }] })), /status on-hold/)
})

test('stale source approval and symlink source are rejected without modifying backlog', () => {
  const { root, journal, cleanup } = fixture()
  try {
    const source = draft(journal)
    const preview = previewJournalHold(root, date, ['hold-me'], at)
    fs.appendFileSync(source, 'edited\n')
    assert.throws(() => applyJournalHold(root, date, ['hold-me'], at, preview.approveHash), /exact backlog preview|changed/)
    assert.equal(fs.existsSync(path.join(root, '.opencode')), false)
    fs.unlinkSync(source)
    fs.symlinkSync(path.join(root, 'missing'), source)
    assert.throws(() => previewJournalHold(root, date, ['hold-me'], at), /symlink/)
  } finally { cleanup() }
})

test('stale backlog approval is rejected and published journal bytes are never touched', () => {
  const { root, journal, cleanup } = fixture()
  try {
    const source = draft(journal)
    const published = path.join(journal, `${date}.md`)
    fs.writeFileSync(published, 'published bytes')
    const preview = previewJournalHold(root, date, ['hold-me'], at)
    const backlogPath = path.join(root, '.opencode', 'journal', 'backlog.json')
    fs.mkdirSync(path.dirname(backlogPath), { recursive: true })
    fs.writeFileSync(backlogPath, JSON.stringify({ version: 1, tasks: [], history: [] }))
    const before = fs.readFileSync(source, 'utf8')
    assert.throws(() => applyJournalHold(root, date, ['hold-me'], at, preview.approveHash), /exact backlog preview/)
    assert.equal(fs.readFileSync(source, 'utf8'), before)
    assert.equal(fs.readFileSync(published, 'utf8'), 'published bytes')
  } finally { cleanup() }
})

test('paired write failure restores the original file and does not lose a selected task', () => {
  const { root, cleanup } = fixture()
  try {
    const left = path.join(root, 'content', 'journal', `${date}.draft.md`)
    const operational = path.join(root, '.opencode', 'journal')
    fs.mkdirSync(operational, { recursive: true })
    const right = path.join(operational, 'backlog.json')
    fs.writeFileSync(left, 'old-left')
    let calls = 0
    assert.throws(() => journalBacklogInternals.writePair([
      { path: left, before: 'old-left', after: 'new-left' },
      { path: right, before: null, after: 'selected-task' },
    ], (from, to) => {
      calls += 1
      if (calls === 2) throw new Error('injected rename failure')
      fs.renameSync(from, to)
    }), /injected rename failure/)
    assert.equal(fs.readFileSync(left, 'utf8'), 'old-left')
    assert.equal(fs.existsSync(right), false)
  } finally { cleanup() }
})

test('marker acquisition failure never rolls back or deletes targets owned by another writer', () => {
  const { root, journal, cleanup } = fixture()
  try {
    const source = path.join(journal, `${date}.draft.md`)
    const op = path.join(root, '.opencode', 'journal')
    fs.mkdirSync(op, { recursive: true })
    const backlog = path.join(op, 'backlog.json')
    fs.writeFileSync(source, 'external source')
    fs.writeFileSync(backlog, 'external backlog')
    assert.throws(() => journalBacklogInternals.writePair([
      { path: source, before: 'external source', after: 'must-not-write-source' },
      { path: backlog, before: 'external backlog', after: 'must-not-write-backlog' },
    ], fs.renameSync, () => {
      fs.writeFileSync(source, 'new external source')
      fs.writeFileSync(backlog, 'new external backlog')
      throw new Error('marker acquisition failed')
    }), /marker acquisition failed/)
    assert.equal(fs.readFileSync(source, 'utf8'), 'new external source')
    assert.equal(fs.readFileSync(backlog, 'utf8'), 'new external backlog')
    assert.equal(fs.existsSync(journalBacklogInternals.transactionMarkerPath(root)), false)
  } finally { cleanup() }
})

test('interrupted transaction marker blocks reads and writes with concrete recovery location', () => {
  const { root, cleanup } = fixture()
  try {
    const marker = journalBacklogInternals.transactionMarkerPath(root)
    fs.mkdirSync(path.dirname(marker), { recursive: true })
    fs.writeFileSync(marker, JSON.stringify({
      version: 1,
      files: [
        { path: `content/journal/${date}.draft.md`, beforeSha256: 'before', afterSha256: 'after', rollbackPath: `content/journal/${date}.draft.md.rollback` },
        { path: '.opencode/journal/backlog.json', beforeSha256: null, afterSha256: 'after', rollbackPath: null },
      ],
    }))
    assert.throws(() => readJournalBacklog(root), /interrupted journal backlog transaction.*backlog\.json\.transaction\.json.*rollback paths/)
    assert.throws(() => previewJournalHold(root, date, ['task'], at), /interrupted journal backlog transaction/)
    assert.equal(fs.existsSync(path.join(root, '.opencode', 'journal', 'backlog.json')), false)
  } finally { cleanup() }
})
