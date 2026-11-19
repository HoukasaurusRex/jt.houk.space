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
    backlogIds: [],
    moveCarries: false,
    descriptions: ['first task', 'second task'],
    help: false,
  })
})

test('start parser rejects additions without explicit section', () => {
  assert.throws(() => parseStartArguments(['first task']), /--section is required/)
  assert.throws(() => parseStartArguments(['--carry', 'task-123']), /--section is required/)
  assert.deepEqual(parseStartArguments([]), {
    confirm: false, carryIds: [], backlogIds: [], moveCarries: false, descriptions: [], help: false,
  })
})

test('start parser validates safe/repeated options, preview binding, and single-line values', () => {
  assert.throws(() => parseStartArguments(['--unknown', '--section', 'Projects']), /Unknown option/)
  assert.throws(() => parseStartArguments(['--section', 'Projects', '--section', 'Other']), /may only be specified once/)
  assert.throws(() => parseStartArguments(['--section']), /requires a non-empty single-line heading/)
  assert.throws(() => parseStartArguments(['--section', '--confirm']), /requires a non-empty single-line heading/)
  assert.throws(() => parseStartArguments(['--section', 'Projects', '--carry', '../escape']), /valid task ID/)
  assert.throws(() => parseStartArguments(['--section', 'Projects', '--carry', 'task-1', '--carry', 'task-1']), /selected more than once/)
  assert.throws(() => parseStartArguments(['--backlog', '../escape']), /valid task ID/)
  assert.throws(() => parseStartArguments(['--backlog', 'task-1', '--backlog', 'task-1']), /selected more than once/)
  assert.throws(() => parseStartArguments(['--section', 'Projects', '--move-carries']), /requires at least one --carry/)
  assert.throws(() => parseStartArguments(['--section', 'Projects', '--move-carries', '--move-carries', '--carry', 'task-1']), /may only be specified once/)
  assert.throws(() => parseStartArguments(['--section', 'Projects', 'task\nwith newline']), /single-line/)
  assert.throws(() => parseStartArguments(['--section', 'Projects\n']), /single-line heading/)
  assert.throws(() => parseStartArguments(['--confirm', '--section', 'Projects']), /requires both --at and --approve-hash/)
  assert.throws(() => parseStartArguments(['--section', 'Projects', '--at', '2026-10-22T00:00:00.000Z']), /only valid with --confirm/)
  assert.throws(() => parseStartArguments(['--confirm', '--section', 'Projects', '--at', 'x', '--approve-hash', 'y']), /canonical ISO timestamp/)
})

test('start parser recognizes help', () => {
  assert.deepEqual(parseStartArguments(['--help']), {
    confirm: false, carryIds: [], backlogIds: [], moveCarries: false, descriptions: [], help: true,
  })
})

test('start parser accepts repeatable explicit backlog selections without requiring a section', () => {
  assert.deepEqual(parseStartArguments(['--backlog', 'parked-1', '--backlog', 'parked-2']), {
    confirm: false,
    carryIds: [],
    backlogIds: ['parked-1', 'parked-2'],
    moveCarries: false,
    descriptions: [],
    help: false,
  })
})

test('start parser accepts aligned task metadata and rejects malformed or unsafe entries', () => {
  assert.deepEqual(parseStartArguments([
    '--section', 'Projects', '--task-metadata', '[{"ticket":"XEO-12","pr_author":"octocat","repo":" vend/monocle "},{}]',
    'Fix XEO-12', 'Plan follow-up',
  ]), {
    confirm: false, section: 'Projects', carryIds: [], backlogIds: [], moveCarries: false,
    descriptions: ['Fix XEO-12', 'Plan follow-up'],
    taskMetadata: [{ ticket: 'XEO-12', pr_author: 'octocat', repo: 'vend/monocle' }, {}], help: false,
  })
  for (const [args, pattern] of [
    [['--section', 'Projects', 'task', 'another task', '--task-metadata', '[{}]'], /one entry per task/],
    [['--section', 'Projects', 'task', '--task-metadata', '{"ticket":"XEO-1"}'], /JSON array/],
    [['--section', 'Projects', 'task', '--task-metadata', '[{"status":"open"}]'], /Unknown task metadata field/],
    [['--section', 'Projects', 'task', '--task-metadata', '[{"id":"unsafe"}]'], /Unknown task metadata field/],
    [['--section', 'Projects', 'task', '--task-metadata', '[{"ticket":"XEO-1\\nXEO-2"}]'], /single-line/],
    [['--section', 'Projects', 'task', '--task-metadata', '[{"repo":"https://github.com/acme/app"}]'], /repository identifier/],
    [['--section', 'Projects', 'task', '--task-metadata', '[{"repo":"a//b"}]'], /repository identifier/],
  ] as const) assert.throws(() => parseStartArguments([...args]), pattern)
})

test('start parser accepts explicit carry edits, follow-ups, and new-task context metadata', () => {
  assert.deepEqual(parseStartArguments([
    '--section', 'Projects', '--carry', 'carry-1', '--carry-updates', '[{"id":"carry-1","text":"Updated wording","context":null}]',
    '--follow-up', 'done-1', '--task-metadata', '[{"context":"current","next_action":{"text":"Next","section":"Operations"},"follow_up_of":"parent-1"}]',
    'New task',
  ]), {
    confirm: false,
    section: 'Projects',
    carryIds: ['carry-1'],
    carryUpdates: [{ id: 'carry-1', text: 'Updated wording', context: null }],
    followUpId: 'done-1',
    backlogIds: [],
    moveCarries: false,
    descriptions: ['New task'],
    taskMetadata: [{ context: 'current', next_action: { text: 'Next', section: 'Operations' }, follow_up_of: 'parent-1' }],
    help: false,
  })
  for (const [args, pattern] of [
    [['--section', 'Projects', '--carry', 'carry-1', '--carry-updates', '[{"id":"other","context":"x"}]'], /same selected --carry/],
    [['--section', 'Projects', '--carry', 'carry-1', '--carry-updates', '[{"id":"carry-1","status":"completed"}]'], /only edit id, text, and context/],
    [['--follow-up', 'bad/id'], /valid task ID/],
    [['--section', 'Projects', 'task', '--task-metadata', '[{"next_action":{"text":"x","status":"open"}}]'], /unsupported field/],
  ] as const) assert.throws(() => parseStartArguments([...args]), pattern)
})
