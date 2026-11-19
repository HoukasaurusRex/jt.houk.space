import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parsePrepareArguments } from './journal-prepare.ts'
import { runJournalPrepare } from './journal-prepare.ts'

test('prepare command accepts only read-only date/offline/help options', () => {
  assert.deepEqual(parsePrepareArguments(['--date', '2026-10-21', '--offline']), {
    date: '2026-10-21', offline: true, help: false, view: 'full',
  })
  assert.equal(parsePrepareArguments(['--view', 'decision']).view, 'decision')
  assert.throws(() => parsePrepareArguments(['--view', 'compact']), /must be full or decision/)
  assert.throws(() => parsePrepareArguments(['--view', 'decision', '--view', 'full']), /may be supplied once/)
  assert.throws(() => parsePrepareArguments(['--output', 'packet.json']), /Unknown or duplicate argument/)
  assert.throws(() => parsePrepareArguments(['--repo', 'other']), /Unknown or duplicate argument/)
  assert.throws(() => parsePrepareArguments(['--offline', '--offline']), /Unknown or duplicate argument/)
})

test('prepare help is successful and does not start collection', async () => {
  const originalLog = console.log
  const output: string[] = []
  console.log = (message?: unknown) => { output.push(String(message ?? '')) }
  try {
    await runJournalPrepare(['--help'])
  } finally {
    console.log = originalLog
  }
  assert.match(output.join('\n'), /read-only/i)
  assert.match(output.join('\n'), /--offline/)
})
