import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parsePrepareArguments } from './journal-prepare.ts'
import { runJournalPrepare } from './journal-prepare.ts'

test('prepare command accepts only read-only date/offline/help options', () => {
  assert.deepEqual(parsePrepareArguments(['--date', '2026-10-21', '--offline']), {
    date: '2026-10-21', offline: true, help: false,
  })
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
