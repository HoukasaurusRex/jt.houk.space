import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseStartArguments } from './journal-start.ts'

test('start parser preserves descriptions and explicit section regardless of option position', () => {
  assert.deepEqual(parseStartArguments([
    'first task', '--section', 'External Requests', '--carry', 'task-123', 'second task',
  ]), {
    confirm: false,
    section: 'External Requests',
    carryIds: ['task-123'],
    descriptions: ['first task', 'second task'],
    help: false,
  })
})

test('start parser rejects additions without explicit section', () => {
  assert.throws(() => parseStartArguments(['first task']), /--section is required/)
  assert.throws(() => parseStartArguments(['--carry', 'task-123']), /--section is required/)
  assert.deepEqual(parseStartArguments([]), {
    confirm: false, carryIds: [], descriptions: [], help: false,
  })
})

test('start parser validates safe/repeated options, preview binding, and single-line values', () => {
  assert.throws(() => parseStartArguments(['--unknown', '--section', 'Projects']), /Unknown option/)
  assert.throws(() => parseStartArguments(['--section', 'Projects', '--section', 'Other']), /may only be specified once/)
  assert.throws(() => parseStartArguments(['--section']), /requires a non-empty single-line heading/)
  assert.throws(() => parseStartArguments(['--section', '--confirm']), /requires a non-empty single-line heading/)
  assert.throws(() => parseStartArguments(['--section', 'Projects', '--carry', '../escape']), /valid task ID/)
  assert.throws(() => parseStartArguments(['--section', 'Projects', '--carry', 'task-1', '--carry', 'task-1']), /selected more than once/)
  assert.throws(() => parseStartArguments(['--section', 'Projects', 'task\nwith newline']), /single-line/)
  assert.throws(() => parseStartArguments(['--section', 'Projects\n']), /single-line heading/)
  assert.throws(() => parseStartArguments(['--confirm', '--section', 'Projects']), /requires both --at and --approve-hash/)
  assert.throws(() => parseStartArguments(['--section', 'Projects', '--at', '2026-10-22T00:00:00.000Z']), /only valid with --confirm/)
  assert.throws(() => parseStartArguments(['--confirm', '--section', 'Projects', '--at', 'x', '--approve-hash', 'y']), /canonical ISO timestamp/)
})

test('start parser recognizes help', () => {
  assert.deepEqual(parseStartArguments(['--help']), {
    confirm: false, carryIds: [], descriptions: [], help: true,
  })
})
