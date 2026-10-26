import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { buildJournalEntry, ensureJournalEntry } from './entries.ts'
import { journalDate } from './journal-date.ts'
import { todayDraft } from './journal-tasks.ts'

test('journalDate uses the Toronto calendar day across UTC midnight', () => {
  assert.equal(journalDate(new Date('2026-01-15T04:30:00.000Z')), '2026-01-14')
  assert.equal(journalDate(new Date('2026-07-15T03:30:00.000Z')), '2026-07-14')
})

test('journalDate handles the Toronto spring DST transition', () => {
  assert.equal(journalDate(new Date('2026-03-08T06:59:00.000Z')), '2026-03-08')
  assert.equal(journalDate(new Date('2026-03-08T07:01:00.000Z')), '2026-03-08')
})

test('journal draft names and entry metadata use the same Toronto date and UTC instant', async () => {
  const journalDir = await mkdtemp(path.join(os.tmpdir(), 'journal-date-test-'))
  try {
    const now = new Date('2026-01-15T04:30:00.000Z')
    const draft = await todayDraft(false, now, journalDir)
    assert.equal(draft.filePath, path.join(journalDir, '2026-01-14.draft.md'))
    assert.match(draft.raw, /title: "Wednesday, January 14, 2026"/)
    assert.match(draft.raw, /created_at: "2026-01-15T04:30:00\.000Z"/)

    const entry = buildJournalEntry(now.toISOString(), 'Wednesday, January 14, 2026', '2026-01-14', journalDir)
    assert.equal(entry.fileName, '2026-01-14.draft.md')
    assert.match(entry.content, /updated_at: "2026-01-15T04:30:00\.000Z"/)

    const ensured = await ensureJournalEntry(now, journalDir)
    assert.equal(ensured, path.join(journalDir, '2026-01-14.draft.md'))
    assert.match(await readFile(ensured, 'utf8'), /created_at: "2026-01-15T04:30:00\.000Z"/)
  } finally {
    await rm(journalDir, { recursive: true, force: true })
  }
})
