import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, test } from 'node:test'
import { buildJournalBrief, journalBriefCli, parseBriefArguments, renderJournalBriefMarkdown } from './journal-brief.ts'

const tempRoot = path.join(process.env.TMPDIR ?? os.tmpdir(), 'opencode')
fs.mkdirSync(tempRoot, { recursive: true })
const fixtures: string[] = []
const withFixture = async (fn: (root: string, journalDir: string) => Promise<void>) => {
  const root = fs.mkdtempSync(path.join(tempRoot, 'journal-brief-test-'))
  fixtures.push(root)
  const journalDir = path.join(root, 'content', 'journal')
  fs.mkdirSync(journalDir, { recursive: true })
  await fn(root, journalDir)
}
afterEach(() => {
  for (const directory of fixtures.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
})

const now = new Date('2026-10-21T15:30:00.000Z')
const entry = (body: string) => `---\ntitle: Journal\n---\n\n${body}\n`

test('brief reports checkbox facts, explicit blockers/follow-ups, and no inferred priority', async () => {
  await withFixture(async (root, journalDir) => {
    const date = '2026-10-21'
    fs.writeFileSync(path.join(journalDir, `${date}.draft.md`), entry([
      '## Projects',
      '- [x] Completed test task <!-- task-id: done-1 -->',
      '- [x] Implement LRX-21; PR #4 awaiting a CI fix <!-- task-id: completed-follow-up -->',
      '- [ ] Blocked on LRX-20 dependency <!-- task-id: blocked-1 -->',
      '- [ ] Waiting for review <!-- task-id: followup-1 -->',
      '- [ ] Continue implementation <!-- task-id: ordinary-1 -->',
      '- Captured outcome: shipped the reporting endpoint',
    ].join('\n')))
    const brief = await buildJournalBrief({ cwd: root, now, args: ['--priority-task', 'ordinary-1'] })
    assert.deepEqual(brief.completed.map((task) => task.id), ['done-1', 'completed-follow-up'])
    assert.deepEqual(brief.open.map((task) => task.id), ['blocked-1', 'followup-1', 'ordinary-1'])
    assert.deepEqual(brief.blockers.map((task) => task.id), ['blocked-1'])
    assert.deepEqual(brief.followUps.map((task) => task.id), ['completed-follow-up', 'followup-1'])
    assert.equal(brief.followUps[0].source.checkbox, 'complete')
    assert.deepEqual(brief.outcomes.map((outcome) => outcome.text), ['Captured outcome: shipped the reporting endpoint'])
    assert.equal(brief.outcomes[0].source.kind, 'non-checkbox-bullet')
    assert.deepEqual(brief.explicitlySelectedPriorityTasks.map((task) => task.id), ['ordinary-1'])
    assert.deepEqual(brief.nextDayRemaining.tasks.map((task) => task.id), ['blocked-1', 'followup-1', 'ordinary-1'])
    assert.match(brief.nextDayRemaining.dateLabel, /2026-10-22/)
    assert.equal(brief.source.date, date)
    assert.equal(brief.selection.localToday, '2026-10-21')
    assert.equal(brief.selection.fallback, false)
    assert.equal(brief.open[0].source.checkbox, 'open')
    assert.equal(brief.completed[0].source.checkbox, 'complete')
    assert.equal(brief.notes.some((note) => note.includes('No priority was inferred')), false)
    const markdown = renderJournalBriefMarkdown(brief)
    assert.match(markdown, /Captured outcomes \(source journal text; not completion claims\)/)
    assert.match(markdown, /\[x\] \*\*Projects\*\*: Implement LRX-21; PR #4 awaiting a CI fix/)
    assert.match(markdown, /Follow-up wording on checked tasks is retained as a follow-up signal; those tasks were not reopened\./)
  })
})

test('task progress remains associated with task facts and is not recast as a section outcome or status', async () => {
  await withFixture(async (root, journalDir) => {
    const date = '2026-10-21'
    const frontmatter = [
      'title: Journal', 'tasks:', '  - section: "Projects"', '    text: "Continue implementation"',
      '    id: "progress-task"', '    status: "open"', '    updates:',
      '      - text: "Waiting for review"', '        date: "2026-10-20"',
    ].join('\n')
    fs.writeFileSync(path.join(journalDir, `${date}.draft.md`), `---\n${frontmatter}\n---\n\n## Projects\n- [ ] Continue implementation <!-- task-id: progress-task -->\n  - 2026-10-20: Waiting for review\n`)
    const brief = await buildJournalBrief({ cwd: root, now })
    assert.equal(brief.open[0].source.checkbox, 'open')
    assert.deepEqual(brief.open[0].updates, [{ date: '2026-10-20', text: 'Waiting for review' }])
    assert.deepEqual(brief.followUps, [])
    assert.deepEqual(brief.outcomes, [])
    assert.match(renderJournalBriefMarkdown(brief), /2026-10-20: Waiting for review/)
  })
})

test('published prose-only entries expose canonical ledger tasks with explicit metadata provenance', async () => {
  await withFixture(async (root, journalDir) => {
    const frontmatter = [
      'title: Published', 'tasks:',
      '  - section: "Projects"', '    text: "Waiting for review"', '    id: "ledger-open"', '    status: "open"',
      '    updates:', '      - text: "Review requested"', '        date: "2026-10-20"',
      '  - section: "Operations"', '    text: "Completed report"', '    id: "ledger-done"', '    status: "completed"',
      '    updates:', '      - text: "Verified in production"', '        date: "2026-10-19"',
    ].join('\n')
    fs.writeFileSync(path.join(journalDir, '2026-10-20.md'), `---\n${frontmatter}\n---\n\n## Projects\nPublished prose only.\n`)
    const brief = await buildJournalBrief({ cwd: root, now, args: ['--date', '2026-10-20', '--priority-task', 'ledger-open'] })
    assert.deepEqual(brief.open.map((task) => task.id), ['ledger-open'])
    assert.deepEqual(brief.completed.map((task) => task.id), ['ledger-done'])
    assert.equal(brief.open[0].source.statusSource, 'task-metadata')
    assert.equal(brief.open[0].source.metadataField, 'tasks')
    assert.equal(brief.open[0].source.checkbox, null)
    assert.equal(brief.open[0].status, 'open')
    assert.deepEqual(brief.open[0].updates, [{ date: '2026-10-20', text: 'Review requested' }])
    assert.equal(brief.completed[0].status, 'complete')
    assert.equal(brief.completed[0].source.checkbox, null)
    assert.deepEqual(brief.completed[0].updates, [{ date: '2026-10-19', text: 'Verified in production' }])
    assert.deepEqual(brief.followUps.map((task) => task.id), ['ledger-open'])
    assert.match(brief.notes.join('\n'), /metadata-only tasks is shown as a signal; task-metadata status is preserved/)
    assert.match(brief.notes.join('\n'), /metadata-only published task status comes from the task ledger/)
    const markdown = renderJournalBriefMarkdown(brief)
    assert.match(markdown, /\[OPEN · task metadata\] Projects/)
    assert.match(markdown, /\[COMPLETE · task metadata\] Operations/)
    assert.doesNotMatch(markdown, /\[x\].*Completed report/)
    await assert.rejects(
      buildJournalBrief({ cwd: root, now, args: ['--date', '2026-10-20', '--priority-task', 'ledger-done'] }),
      /must be open/,
    )
  })
})

test('published checkbox status overrides stale metadata while keeping ledger progress attached', async () => {
  await withFixture(async (root, journalDir) => {
    const frontmatter = [
      'title: Published', 'tasks:',
      '  - section: "Projects"', '    text: "Was open"', '    id: "stale-ledger-id"', '    status: "open"',
      '    updates:', '      - text: "Prior note"', '        date: "2026-10-19"',
      '  - section: "Projects"', '    text: "Was completed"', '    id: "open-now"', '    status: "completed"',
    ].join('\n')
    const body = [
      '## Projects', '- [x] Was open <!-- task-id: checked-now -->', '- [ ] Was completed <!-- task-id: open-now -->',
    ].join('\n')
    fs.writeFileSync(path.join(journalDir, '2026-10-20.md'), `---\n${frontmatter}\n---\n\n${body}\n`)
    const brief = await buildJournalBrief({ cwd: root, now, args: ['--date', '2026-10-20'] })
    assert.deepEqual(brief.completed.map((task) => task.id), ['checked-now'])
    assert.deepEqual(brief.open.map((task) => task.id), ['open-now'])
    assert.equal(brief.completed[0].source.statusSource, 'checkbox')
    assert.equal(brief.completed[0].source.checkbox, 'complete')
    assert.equal(brief.open[0].source.statusSource, 'checkbox')
    assert.equal(brief.open[0].source.checkbox, 'open')
    assert.deepEqual(brief.completed[0].updates, [{ date: '2026-10-19', text: 'Prior note' }])
  })
})

test('published legacy open_tasks records are metadata-sourced, while draft ledger-only records are excluded', async () => {
  await withFixture(async (root, journalDir) => {
    const legacy = [
      'title: Published', 'open_tasks:', '  - section: "Projects"', '    text: "Legacy open task"', '    id: "legacy-open"',
    ].join('\n')
    fs.writeFileSync(path.join(journalDir, '2026-10-19.md'), `---\n${legacy}\n---\n\n## Projects\nOlder prose.\n`)
    const published = await buildJournalBrief({ cwd: root, now, args: ['--date', '2026-10-19'] })
    assert.equal(published.open[0].id, 'legacy-open')
    assert.equal(published.open[0].source.statusSource, 'task-metadata')
    assert.equal(published.open[0].source.metadataField, 'open_tasks')
    assert.equal(published.open[0].source.checkbox, null)

    const draftMetadata = [
      'title: Draft', 'tasks:', '  - section: "Projects"', '    text: "Draft metadata-only"',
      '    id: "draft-ledger"', '    status: "open"',
    ].join('\n')
    fs.writeFileSync(path.join(journalDir, '2026-10-21.draft.md'), `---\n${draftMetadata}\n---\n\n## Projects\nDraft prose only.\n`)
    const draft = await buildJournalBrief({ cwd: root, now })
    assert.deepEqual(draft.open, [])
    assert.deepEqual(draft.completed, [])
    await assert.rejects(buildJournalBrief({ cwd: root, now, args: ['--priority-task', 'draft-ledger'] }), /Unknown --priority-task ID/)
  })
})

test('falls back to latest published journal without reading other sources', async () => {
  await withFixture(async (root, journalDir) => {
    fs.writeFileSync(path.join(journalDir, '2026-10-20.md'), entry('## Projects\n- [ ] Remaining task <!-- task-id: carry -->'))
    fs.writeFileSync(path.join(journalDir, '2026-10-22.md'), entry('## Projects\n- [x] Future task <!-- task-id: future -->'))
    fs.writeFileSync(path.join(journalDir, '2026-10-19.draft.md'), entry('## Projects\n- [x] Old draft <!-- task-id: draft -->'))
    const brief = await buildJournalBrief({ cwd: root, now })
    assert.equal(brief.source.date, '2026-10-20')
    assert.equal(brief.source.label, 'latest published journal (no today draft)')
    assert.equal(brief.selection.fallback, true)
    assert.deepEqual(brief.nextDayRemaining.tasks.map((task) => task.id), ['carry'])
    assert.equal(brief.completed.length, 0)
  })
})

test('validates explicitly selected priority IDs and refuses inferred or completed priorities', async () => {
  await withFixture(async (root, journalDir) => {
    fs.writeFileSync(path.join(journalDir, '2026-10-21.draft.md'), entry('## Projects\n- [x] Done <!-- task-id: done -->\n- [ ] Open <!-- task-id: open -->'))
    await assert.rejects(buildJournalBrief({ cwd: root, now, args: ['--priority-task', 'missing'] }), /Unknown --priority-task ID/)
    await assert.rejects(buildJournalBrief({ cwd: root, now, args: ['--priority-task', 'done'] }), /must be open/)
    assert.throws(() => parseBriefArguments(['--output', 'elsewhere']), /Unknown argument/)
    assert.throws(() => parseBriefArguments(['--priority-task', '../path']), /valid task ID/)
    assert.deepEqual(parseBriefArguments([]).format, 'markdown')
    assert.equal(parseBriefArguments(['--format', 'json']).format, 'json')
    assert.throws(() => parseBriefArguments(['--format', 'yaml']), /markdown or json/)
    assert.throws(() => parseBriefArguments(['--format', 'json', '--format', 'markdown']), /may be supplied once/)
    assert.deepEqual(parseBriefArguments([]).priorityTaskIds, [])
  })
})

test('refuses journal symlinks escaping content/journal before reading the target', async () => {
  await withFixture(async (root, journalDir) => {
    const date = '2026-10-21'
    const external = path.join(root, `${date}.draft.md`)
    fs.writeFileSync(external, entry('## Work\n- [ ] Outside journal <!-- task-id: outside -->'))
    fs.symlinkSync(external, path.join(journalDir, `${date}.draft.md`))
    await assert.rejects(buildJournalBrief({ cwd: root, now }), /Selected journal entry is a symlink/)
  })
})

test('refuses symlinked content/journal ancestry', async () => {
  await withFixture(async (root, journalDir) => {
    const targetDir = path.join(root, 'journal-target')
    fs.mkdirSync(targetDir)
    fs.writeFileSync(path.join(targetDir, '2026-10-21.draft.md'), entry('## Work\n- [ ] Target <!-- task-id: target -->'))
    fs.rmSync(journalDir, { recursive: true })
    fs.symlinkSync(targetDir, journalDir, 'dir')
    await assert.rejects(buildJournalBrief({ cwd: root, now }), /Journal directory path contains a symlink/)
  })
})

test('brief CLI defaults to Markdown, supports JSON, and handles help without reading files', async () => {
  await withFixture(async (root, journalDir) => {
    const date = '2026-10-21'
    fs.writeFileSync(path.join(journalDir, `${date}.draft.md`), entry('## Work\n- [ ] Continue <!-- task-id: cli-task -->'))
    const originalLog = console.log
    const output: string[] = []
    console.log = (message?: unknown) => { output.push(String(message ?? '')) }
    try {
      await journalBriefCli([], { cwd: root, now })
      assert.match(output[0], /^# Standup brief — 2026-10-21/)
      await journalBriefCli(['--format', 'json'], { cwd: root, now })
      assert.equal(JSON.parse(output[1]).version, 1)
      await journalBriefCli(['--help'], { cwd: path.join(root, 'missing') })
      assert.match(output[2], /--format markdown\|json/)
    } finally {
      console.log = originalLog
    }
  })
})

test('brief states when both tasks and captured outcome bullets are absent', async () => {
  await withFixture(async (root, journalDir) => {
    fs.writeFileSync(path.join(journalDir, '2026-10-21.draft.md'), entry('## Work'))
    const brief = await buildJournalBrief({ cwd: root, now })
    assert.ok(brief.notes.includes('No checkbox tasks are recorded in the selected source.'))
    assert.ok(brief.notes.includes('No outcome bullets or section prose are recorded in the selected source.'))
  })
})

test('blank fresh drafts produce an empty-source brief without requiring section headings', async () => {
  await withFixture(async (root, journalDir) => {
    fs.writeFileSync(path.join(journalDir, '2026-10-21.draft.md'), '---\ntitle: Fresh\n---\n\n   \n')
    const brief = await buildJournalBrief({ cwd: root, now })
    assert.deepEqual(brief.completed, [])
    assert.deepEqual(brief.open, [])
    assert.deepEqual(brief.outcomes, [])
    assert.ok(brief.notes.includes('No checkbox tasks are recorded in the selected source.'))
    assert.ok(brief.notes.includes('No outcome bullets or section prose are recorded in the selected source.'))
  })
})

test('non-checkbox published prose and wrapped bullets are retained, while code and comments are skipped', async () => {
  await withFixture(async (root, journalDir) => {
    const body = [
      '## Projects',
      'Approved the reconciliation endpoint and completed the rollout.',
      'The wrapped continuation records the final verification.',
      '',
      '- Captured release outcome with',
      'its wrapped continuation.',
      '',
      '```ts',
      'const fakeOutcome = "must not appear"',
      '```',
      '<!-- hidden journal note -->',
      '- [x] Checkbox task remains a task fact <!-- task-id: still-task -->',
    ].join('\n')
    fs.writeFileSync(path.join(journalDir, '2026-10-20.md'), `---\ntitle: Published\n---\n\n${body}\n`)
    const brief = await buildJournalBrief({ cwd: root, now })
    assert.equal(brief.outcomes.length, 2)
    assert.deepEqual(brief.outcomes.map((outcome) => outcome.text), [
      'Approved the reconciliation endpoint and completed the rollout. The wrapped continuation records the final verification.',
      'Captured release outcome with its wrapped continuation.',
    ])
    assert.deepEqual(brief.outcomes.map((outcome) => outcome.source.kind), ['journal-prose', 'non-checkbox-bullet'])
    assert.deepEqual(brief.completed.map((task) => task.id), ['still-task'])
    assert.equal(brief.outcomes.some((outcome) => outcome.text.includes('must not appear')), false)
  })
})

test('nonblank journals without a section heading and malformed checkbox lines remain errors', async () => {
  await withFixture(async (root, journalDir) => {
    fs.writeFileSync(path.join(journalDir, '2026-10-21.draft.md'), entry('unsectioned prose'))
    await assert.rejects(buildJournalBrief({ cwd: root, now }), /section heading/)
    fs.writeFileSync(path.join(journalDir, '2026-10-21.draft.md'), entry('## Work\n- [maybe] invalid'))
    await assert.rejects(buildJournalBrief({ cwd: root, now }), /Malformed checkbox task/)
  })
})

test('explicit date can select a published journal and source attribution remains date-labeled', async () => {
  await withFixture(async (root, journalDir) => {
    fs.writeFileSync(path.join(journalDir, '2026-10-01.md'), entry('## Work\n- [ ] Explicit source <!-- task-id: historical -->'))
    const brief = await buildJournalBrief({ cwd: root, now, args: ['--date', '2026-10-01'] })
    assert.equal(brief.source.date, '2026-10-01')
    assert.equal(brief.open[0].source.journalDate, '2026-10-01')
    assert.match(brief.nextDayRemaining.dateLabel, /2026-10-02/)
  })
})
