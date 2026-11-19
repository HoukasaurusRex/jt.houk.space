import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, test } from 'node:test'
import { collectJournalMorning, parseMorningArguments } from './journal-morning.ts'
import { runJournalPrepare } from './journal-prepare.ts'
import type { EvidenceRunner } from './journal-evidence.ts'

const tempRoot = path.join(process.env.TMPDIR ?? os.tmpdir(), 'opencode')
fs.mkdirSync(tempRoot, { recursive: true })
const fixtures: string[] = []
const withFixture = async (fn: (root: string, journalDir: string) => Promise<void>) => {
  const root = fs.mkdtempSync(path.join(tempRoot, 'journal-morning-test-'))
  fixtures.push(root)
  const journalDir = path.join(root, 'content', 'journal')
  fs.mkdirSync(journalDir, { recursive: true })
  await fn(root, journalDir)
}
afterEach(() => {
  for (const directory of fixtures.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
})

const fixedNow = new Date('2026-10-22T03:30:00.000Z')
const entry = (frontmatter: string, body: string) => `---\n${frontmatter}\n---\n\n${body}\n`

test('parses bounded morning flags, repeated ticket keys, and rejects unsafe or duplicate inputs', () => {
  assert.deepEqual(parseMorningArguments(['--morning', '--offline', '--date', '2026-10-22', '--limit', '3', '--detail', 'local-abc', '--ticket', 'lrx-1', '--ticket', 'LRX-1']), {
    morning: true, offline: true, ticketsOnly: false, date: '2026-10-22', limit: 3, detail: 'local-abc', tickets: ['LRX-1'], help: false,
  })
  assert.throws(() => parseMorningArguments(['--morning', '--limit', '100']), /integer from 1 to/)
  assert.throws(() => parseMorningArguments(['--morning', '--date', '2026-02-30']), /Invalid/)
  assert.throws(() => parseMorningArguments(['--morning', '--detail', 'bad/argument']), /candidate ID/)
  assert.throws(() => parseMorningArguments(['--morning', '--offline', '--offline']), /Unknown or duplicate/)
  assert.throws(() => parseMorningArguments(['--morning', '--tickets-only']), /requires at least one/)
  assert.throws(() => parseMorningArguments(['--morning', '--tickets-only', '--ticket', 'LRX-1', '--detail', 'local-x']), /cannot be combined/)
  assert.throws(() => parseMorningArguments(['--morning', '--tickets-only', '--ticket', 'bad-key']), /Invalid --ticket/)
})

test('morning suppresses parked task snapshots and reports only backlog availability/count', async () => {
  await withFixture(async (root, journalDir) => {
    fs.writeFileSync(path.join(journalDir, '2026-10-20.md'), entry('', '## Projects\n- [ ] Parked secret LRX-77 <!-- task-id: parked-id -->'))
    fs.writeFileSync(path.join(journalDir, '2026-10-21.draft.md'), entry('', '## Projects\n- [ ] Current task <!-- task-id: current-id -->'))
    const operational = path.join(root, '.opencode', 'journal')
    fs.mkdirSync(operational, { recursive: true })
    fs.writeFileSync(path.join(operational, 'backlog.json'), JSON.stringify({
      version: 1,
      tasks: [{ task: { id: 'parked-id', section: 'Projects', text: 'Parked secret LRX-77', status: 'on-hold', ticket: 'LRX-77' }, source: { date: '2026-10-20', file: 'content/journal/2026-10-20.draft.md' } }],
      history: [],
    }))
    const packet = await collectJournalMorning({ cwd: root, now: fixedNow, args: ['--morning', '--offline', '--date', '2026-10-21'] })
    assert.equal(packet.backlog?.available, true)
    assert.equal(packet.backlog?.count, 1)
    assert.doesNotMatch(JSON.stringify(packet.candidates), /Parked secret|LRX-77/)
  })
})

test('morning works without a draft, carries latest completed open tasks and lets checked boxes beat stale metadata', async () => {
  await withFixture(async (root, journalDir) => {
    fs.writeFileSync(path.join(journalDir, '2026-10-20.md'), entry(
      `open_tasks:\n  - section: Projects\n    text: "Stale open task"\n    id: checked-id\n  - section: Operations\n    text: "Metadata-only carry"\n    id: metadata-id\n    jira_url: "https://jira.example/browse/LRX-10"`,
      '## Projects\n- [ ] Carry exactly LRX-10 <!-- task-id: carry-id -->\n- [x] Completed today LRX-11 <!-- task-id: checked-id -->\n- [ ] Legacy task without writer ID',
    ))
    const result = await collectJournalMorning({ cwd: root, now: fixedNow, args: ['--morning', '--offline'], runner: async () => { throw new Error('offline should not run commands') } })
    assert.equal(result.date, '2026-10-21') // Toronto is still the previous calendar day.
    assert.equal(result.coverage.local.todayDraft, 'missing')
    assert.equal(result.coverage.local.latestCompletedDate, '2026-10-20')
    assert.equal(result.counts.local, 3)
    const carry = result.candidates.find((candidate) => candidate.kind === 'carry' && candidate.summary.includes('Carry exactly'))
    assert.ok(carry)
    assert.equal(carry?.source?.sha256.length, 64)
    assert.equal(carry?.source?.taskId, 'carry-id')
    assert.equal(carry?.metadata?.ticket, undefined)
    assert.equal(carry?.activityProvenance, 'previous-day-activity')
    const metadataOnly = result.candidates.find((candidate) => candidate.summary === 'Metadata-only carry')
    assert.ok(metadataOnly && metadataOnly.kind === 'carry')
    assert.equal(metadataOnly?.selectable, true)
    assert.equal(metadataOnly?.category, 'Operations')
    assert.equal(metadataOnly?.source?.taskId, 'metadata-id')
    assert.equal(metadataOnly?.metadata?.jiraUrl, 'https://jira.example/browse/LRX-10')
    const noWriterId = result.candidates.find((candidate) => candidate.summary === 'Legacy task without writer ID')
    assert.equal(noWriterId?.kind, 'carry')
    assert.equal(noWriterId?.selectable, true)
    assert.equal(noWriterId?.source?.taskId?.startsWith('task-20261020-'), true)
    assert.equal(noWriterId?.selectionReason, undefined)
    assert.equal(result.candidates.some((candidate) => candidate.summary === 'Stale open task'), false)
    assert.equal(result.coverage.github.status, 'skipped')
    assert.equal(result.coverage.jira.status, 'skipped')
    assert.equal(fs.readdirSync(journalDir).length, 1)
  })
})

test('canonical ledger offers only open metadata-only tasks and today completion masks prior carry', async () => {
  await withFixture(async (root, journalDir) => {
    fs.writeFileSync(path.join(journalDir, '2026-10-20.md'), entry(
      `tasks:\n  - section: Operations\n    text: "Carry this metadata task"\n    id: ledger-open\n    status: open\n    repo: monocle\n    jira_url: "https://jira.example/browse/LRX-20"\n    pr_url: "https://github.com/acme/app/pull/20"\n    pr_author: "JT"\n    session_id: "ses_20"\n  - section: Projects\n    text: "Never offer completed metadata"\n    id: ledger-complete\n    status: completed`,
      '## Projects\nProse-only completed journal.'))
    let result = await collectJournalMorning({
      cwd: root, now: fixedNow, args: ['--morning', '--offline'],
      runner: async () => { throw new Error('offline should not run commands') },
    })
    const open = result.candidates.find((candidate) => candidate.summary === 'Carry this metadata task')
    assert.equal(open?.kind, 'carry')
    assert.equal(open?.selectable, true)
    assert.equal(open?.source?.taskId, 'ledger-open')
    assert.equal(open?.category, 'Operations')
    assert.equal(open?.metadata?.jiraUrl, 'https://jira.example/browse/LRX-20')
    assert.deepEqual(open?.metadata?.pullRequests, ['https://github.com/acme/app/pull/20'])
    assert.equal(open?.metadata?.prAuthor, 'JT')
    assert.equal(open?.metadata?.sessionId, 'ses_20')
    assert.equal(open?.repo, 'monocle')
    const metadataDetail = await collectJournalMorning({
      cwd: root, now: fixedNow, args: ['--morning', '--offline', '--detail', open!.id],
      runner: async () => { throw new Error('offline should not run commands') },
    })
    if (metadataDetail.view !== 'detail' || metadataDetail.detail?.type !== 'local') throw new Error('expected metadata-only detail packet')
    assert.equal(metadataDetail.detail.repo, 'monocle')
    assert.equal(metadataDetail.detail.source?.taskId, 'ledger-open')
    assert.equal(result.candidates.some((candidate) => candidate.source?.taskId === 'ledger-complete'), false)

    fs.writeFileSync(path.join(journalDir, '2026-10-21.draft.md'), entry(
      `tasks:\n  - section: Operations\n    text: "Carry this metadata task"\n    id: ledger-open\n    status: completed`,
      '## Projects\nToday prose only.'))
    result = await collectJournalMorning({
      cwd: root, now: fixedNow, args: ['--morning', '--offline'],
      runner: async () => { throw new Error('offline should not run commands') },
    })
    assert.equal(result.candidates.some((candidate) => candidate.source?.taskId === 'ledger-open'), false)
  })
})

test('only completed tasks with explicit structured next actions offer follow-up candidates, with current lineage deduplication', async () => {
  await withFixture(async (root, journalDir) => {
    fs.writeFileSync(path.join(journalDir, '2026-10-20.md'), entry([
      'tasks:',
      '  - section: Projects', '    text: "Completed parent task"', '    id: "parent-task"', '    status: completed',
      '    context: "Current context, not activity"', '    repo: "acme/register"', '    next_action:', '      text: "Continue with the recorded action"',
      '      section: Operations', '      context: "Action-specific context"', '    pr_url: "https://github.com/acme/app/pull/42"', '    pr_author: "jt"',
      '    updates:', '      - text: "Historical note"', '        date: "2026-10-19"',
      '  - section: Projects', '    text: "Completed with prose only"', '    id: "plain-completed"', '    status: completed',
    ].join('\n'), '## Projects\n- [x] Completed parent task <!-- task-id: parent-task -->\n- [x] Completed with prose only <!-- task-id: plain-completed -->'))
    const runner: EvidenceRunner = async () => { throw new Error('offline must not execute') }
    let result = await collectJournalMorning({ cwd: root, now: fixedNow, args: ['--morning', '--offline'], runner })
    const suggestion = result.candidates.find((candidate) => candidate.kind === 'follow-up')
    assert.ok(suggestion)
    assert.equal(suggestion?.source?.taskId, 'parent-task')
    assert.equal(suggestion?.summary, 'Continue with the recorded action')
    assert.equal(suggestion?.category, 'Operations')
    assert.equal(suggestion?.context?.text, 'Current context, not activity')
    assert.equal(suggestion?.nextAction?.context, 'Action-specific context')
    assert.deepEqual(suggestion?.metadata?.pullRequests, ['https://github.com/acme/app/pull/42'])
    assert.equal(suggestion?.metadata?.prAuthor, 'jt')
    assert.equal(suggestion?.activityDate, '2026-10-20')
    assert.equal(suggestion?.activityProvenance, 'previous-day-activity')
    assert.equal(suggestion?.repo, 'acme/register')
    assert.equal(suggestion?.source?.date, '2026-10-20')
    assert.equal(suggestion?.contextRole, 'background-context')
    assert.deepEqual(suggestion?.updates, [{ text: 'Historical note', date: '2026-10-19', textLength: 15, truncated: false }])
    const detail = await collectJournalMorning({
      cwd: root, now: fixedNow, args: ['--morning', '--offline', '--detail', suggestion!.id], runner,
    })
    if (detail.view !== 'detail' || detail.detail?.type !== 'local') throw new Error('expected local follow-up detail packet')
    assert.equal(detail.detail.repo, 'acme/register')
    assert.equal(detail.detail.source?.date, '2026-10-20')
    assert.equal(detail.detail.activityProvenance, 'previous-day-activity')
    assert.equal(result.candidates.some((candidate) => candidate.source?.taskId === 'plain-completed'), false)

    fs.writeFileSync(path.join(journalDir, '2026-10-21.draft.md'), entry(
      'tasks:\n  - section: Projects\n    text: "Parent task"\n    id: "parent-task"\n    status: completed',
      '## Projects\n- [x] Parent task <!-- task-id: parent-task -->'))
    result = await collectJournalMorning({ cwd: root, now: fixedNow, args: ['--morning', '--offline'], runner })
    assert.equal(result.candidates.some((candidate) => candidate.kind === 'follow-up'), false)

    fs.writeFileSync(path.join(journalDir, '2026-10-21.draft.md'), entry(
      'tasks:\n  - section: Projects\n    text: "Child task already started"\n    id: "child-task"\n    status: open\n    follow_up_of: "parent-task"',
      '## Projects\n- [ ] Child task already started <!-- task-id: child-task -->'))
    result = await collectJournalMorning({ cwd: root, now: fixedNow, args: ['--morning', '--offline'], runner })
    assert.equal(result.candidates.some((candidate) => candidate.kind === 'follow-up'), false)
  })
})

test('today tasks deduplicate carried IDs and exact detail text is available without truncation', async () => {
  await withFixture(async (root, journalDir) => {
    const longText = `Today exact description ${'context '.repeat(60)}LRX-20`
    fs.writeFileSync(path.join(journalDir, '2026-10-20.md'), entry('', '## Projects\n- [ ] Old text <!-- task-id: same-id -->'))
    fs.writeFileSync(path.join(journalDir, '2026-10-21.draft.md'), entry('', `## Projects\n- [ ] ${longText} <!-- task-id: same-id -->`))
    const offlineRunner: EvidenceRunner = async () => { throw new Error('offline must not execute') }
    const initial = await collectJournalMorning({ cwd: root, now: fixedNow, args: ['--morning', '--offline'], runner: offlineRunner })
    assert.equal(initial.counts.local, 1)
    assert.equal(initial.candidates[0].kind, 'today')
    assert.equal(initial.candidates[0].truncated, true)
    assert.equal(initial.candidates[0].activityProvenance, 'current-entry-activity')
    const exact = await collectJournalMorning({ cwd: root, now: fixedNow, args: ['--morning', '--offline', '--detail', initial.candidates[0].id], runner: offlineRunner })
    if (exact.view !== 'detail' || exact.detail?.type !== 'local') throw new Error('expected local detail packet')
    assert.equal(exact.detail.text, longText)
    assert.equal(exact.detail.text.length, longText.length)
    assert.equal(exact.coverage.local.todayDraft, 'available')

    fs.writeFileSync(path.join(journalDir, '2026-10-20.md'), entry('', '## Projects\n- [ ] Previously open <!-- task-id: completed-today -->'))
    fs.writeFileSync(path.join(journalDir, '2026-10-21.draft.md'), entry('', '## Projects\n- [x] Previously open <!-- task-id: completed-today -->'))
    const completed = await collectJournalMorning({ cwd: root, now: fixedNow, args: ['--morning', '--offline'], runner: offlineRunner })
    assert.equal(completed.candidates.some((candidate) => candidate.summary === 'Previously open'), false)
  })
})

test('morning bounds overview progress and exposes every deduplicated dated note in exact detail', async () => {
  await withFixture(async (root, journalDir) => {
    const updates = Array.from({ length: 7 }, (_, index) => `  - 2026-10-${String(15 + index).padStart(2, '0')}: Progress note ${index + 1}`).join('\n')
    const metadataUpdates = [
      '    updates:', '      - text: "Progress note 1"', '        date: "2026-10-15"',
    ].join('\n')
    fs.writeFileSync(path.join(journalDir, '2026-10-21.draft.md'), entry(
      `tasks:\n  - section: Projects\n    text: "Tracked task"\n    id: progress-task\n    status: open\n${metadataUpdates}`,
      `## Projects\n- [ ] Tracked task <!-- task-id: progress-task -->\n${updates}`,
    ))
    const runner: EvidenceRunner = async () => { throw new Error('offline must not execute') }
    const overview = await collectJournalMorning({ cwd: root, now: fixedNow, args: ['--morning', '--offline'], runner })
    const candidate = overview.candidates.find((item) => item.source?.taskId === 'progress-task')
    assert.equal(candidate?.summary, 'Tracked task')
    assert.equal(candidate?.kind, 'today')
    assert.equal(candidate?.updates?.length, 5)
    assert.equal(candidate?.updatesOmitted, 2)
    const detail = await collectJournalMorning({ cwd: root, now: fixedNow, args: ['--morning', '--offline', '--detail', candidate!.id], runner })
    if (detail.view !== 'detail' || detail.detail?.type !== 'local') throw new Error('expected local detail packet')
    assert.deepEqual(detail.detail.updates, Array.from({ length: 7 }, (_, index) => ({
      date: `2026-10-${String(15 + index).padStart(2, '0')}`, text: `Progress note ${index + 1}`,
    })))
  })
})

test('current GitHub review requests exclude team-only, historical, and no-longer-requested PRs; reads are bounded and deduplicated', async (t) => {
  await withFixture(async (root, journalDir) => {
    fs.writeFileSync(path.join(journalDir, '2026-10-21.draft.md'), entry('',
      '## Projects\n- [ ] Review https://github.com/acme/app/pull/1 and LRX-1..LRX-3 <!-- task-id: linked -->\n- [ ] Duplicate LRX-1 with https://github.com/acme/app/pull/1 <!-- task-id: duplicate -->'))
    const calls: Array<{ command: string; args: string[] }> = []
    const runner: EvidenceRunner = async (command, args) => {
      calls.push({ command, args })
      const apiPath = args.includes('search/issues') ? 'search/issues' : args[1]
      if (command === 'acli' && args[args.indexOf('--jql') + 1]?.startsWith('key in')) return { stdout: JSON.stringify({ issues: [
        { key: 'LRX-1', fields: { summary: 'First', status: { name: 'Open' } } },
        { key: 'LRX-2', fields: { summary: 'Second', status: { name: 'In Progress' } } },
        { key: 'LRX-3', fields: { summary: 'Third', status: { name: 'Done' } } },
        { key: 'LRX-45', fields: { summary: 'From fresh PR title', status: { name: 'Open' } } },
        { key: 'LRX-999', fields: { summary: 'Unexpected result', status: { name: 'Open' } } },
      ] }), stderr: 'credential text must not leak' }
      if (command === 'acli') return { stdout: JSON.stringify({ issues: [] }), stderr: '' }
      if (command !== 'gh') throw new Error('unexpected command')
      if (apiPath === 'user') return { stdout: 'current-user\n', stderr: '' }
      if (apiPath === 'search/issues') return { stdout: JSON.stringify({ total_count: 4, incomplete_results: false, items: [
      { html_url: 'https://github.com/acme/app/pull/1', title: 'Review one LRX-45' },
        { html_url: 'https://github.com/acme/app/pull/2', title: 'Team only' },
        { html_url: 'https://github.com/acme/app/pull/3', title: 'Historical' },
        { html_url: 'https://github.com/acme/app/pull/4', title: 'No longer assigned' },
        { html_url: 'https://github.com/acme/app/pull/1', title: 'Duplicate stale result' },
      ] }), stderr: '' }
      const longFreshTitle = `Fresh API title LRX-45 ${'long-title '.repeat(30)}`
      if (apiPath === 'repos/acme/app/pulls/1') return { stdout: JSON.stringify({
        title: longFreshTitle, state: 'open', draft: false, head: { sha: 'a'.repeat(40) }, requested_reviewers: ['current-user'], requested_teams: [],
      }), stderr: '' }
      if (apiPath === 'repos/acme/app/pulls/2') return { stdout: JSON.stringify({
        title: 'Team title', state: 'open', draft: false, head: { sha: 'b'.repeat(40) }, requested_reviewers: [], requested_teams: ['team'],
      }), stderr: '' }
      if (apiPath === 'repos/acme/app/pulls/3') return { stdout: JSON.stringify({
        title: 'Historical title', state: 'closed', draft: false, head: { sha: 'c'.repeat(40) }, requested_reviewers: ['current-user'], requested_teams: [],
      }), stderr: '' }
      if (apiPath === 'repos/acme/app/pulls/4') return { stdout: JSON.stringify({
        title: 'No longer assigned title', state: 'open', draft: false, head: { sha: 'd'.repeat(40) }, requested_reviewers: [], requested_teams: [],
      }), stderr: '' }
      if (apiPath === `repos/acme/app/commits/${'a'.repeat(40)}/check-runs?per_page=30`) return { stdout: JSON.stringify({ total_count: 4, check_runs: [
        { name: 'unit', status: 'completed', conclusion: 'success' },
        { name: 'lint', status: 'completed', conclusion: 'success' },
        { name: 'typecheck', status: 'completed', conclusion: 'success' },
        { name: 'integration', status: 'completed', conclusion: 'failure' },
      ] }), stderr: '' }
      if (apiPath === 'repos/acme/app/pulls/1/reviews?per_page=100') return { stdout: JSON.stringify([
        { user: 'current-user', state: 'COMMENTED', submitted_at: '2026-10-20T10:00:00Z', commit_id: 'old-head' },
      ]), stderr: '' }
      return { stdout: '{}', stderr: '' }
    }
    const result = await collectJournalMorning({ cwd: root, now: fixedNow, args: ['--morning'], runner })
    assert.equal(calls.filter((call) => call.command === 'gh' && call.args[1] === 'user').length, 1)
    assert.equal(calls.filter((call) => call.command === 'gh' && call.args.includes('search/issues')).length, 1)
    assert.equal(result.coverage.github.search.duplicateItems, 1)
    assert.ok(calls.find((call) => call.args.includes('search/issues'))?.args.includes('{total_count, incomplete_results, items: [.items[] | {html_url, title}]}'))
    assert.ok(calls.find((call) => call.args.includes('search/issues'))?.args.includes('sort=updated'))
    assert.ok(calls.find((call) => call.args.includes('search/issues'))?.args.includes('order=desc'))
    assert.ok(calls.find((call) => call.args[1] === 'user')?.args.includes('.login'))
    assert.equal(result.candidates.filter((candidate) => candidate.kind === 'review-request').length, 1)
    const request = result.candidates.find((candidate) => candidate.kind === 'review-request')
    assert.equal(request?.id, 'pr~acme~app~1')
    assert.equal(request?.summary, `Fresh API title LRX-45 ${'long-title '.repeat(30)}`.slice(0, 180))
    assert.equal(request?.truncated, true)
    assert.ok(request?.textLength > 180)
    assert.equal(request?.categorySource, 'not-a-journal-heading')
    const reviewEvidence = request?.current?.checksAndReviews
    if (!reviewEvidence || (reviewEvidence.status !== 'available' && reviewEvidence.status !== 'partial')) throw new Error('expected review evidence')
    assert.equal(reviewEvidence.rereviewSignal, 'own-prior-review-on-different-commit')
    assert.equal(reviewEvidence.checks.failed, 1)
    assert.equal(reviewEvidence.checks.total, 4)
    assert.equal(reviewEvidence.checks.sampled, true)
    assert.equal(reviewEvidence.status, 'partial')
    assert.deepEqual(result.evidence.tickets, [
      { key: 'LRX-1', summary: 'First', status: 'Open' },
      { key: 'LRX-2', summary: 'Second', status: 'In Progress' },
      { key: 'LRX-3', summary: 'Third', status: 'Done' },
      { key: 'LRX-45', summary: 'From fresh PR title', status: 'Open' },
    ])
    const jiraCalls = calls.filter((call) => call.command === 'acli')
    assert.equal(jiraCalls.length, 2)
    const batchCall = jiraCalls.find((call) => call.args[call.args.indexOf('--jql') + 1]?.startsWith('key in'))
    assert.ok(batchCall?.args.includes('key in (LRX-1,LRX-2,LRX-3,LRX-45)'))
    assert.ok(batchCall?.args.includes('--limit') && batchCall.args.includes('4'))
    assert.equal(calls.filter((call) => call.command === 'gh' && call.args[1]?.includes('/reviews?')).length, 1)
    assert.ok(calls.find((call) => call.args[1]?.includes('/reviews?'))?.args.some((arg) => arg.includes('commit_id')))
    assert.equal(calls.filter((call) => call.command === 'gh' && call.args[1] === 'repos/acme/app/pulls/1').length, 1)
    assert.deepEqual(result.requestBudget, {
      githubUser: 1, githubSearchPages: 1, githubCurrentPullRequestMetadata: 4,
      githubShortlistedChecksAndReviews: 2, jiraBatchSearch: 1, assignedJiraSearch: 1, directJiraDetail: 0,
      concurrencyLimit: 4, timeoutMs: 8_000,
    })
    assert.equal(calls.length, 10)
    assert.equal(JSON.stringify(result).includes('credential text'), false)
    assert.equal(JSON.stringify(result).includes('Unexpected result'), false)
    const payloadSize = Buffer.byteLength(JSON.stringify(result), 'utf8')
    assert.ok(payloadSize < 12_000, `payload was ${payloadSize} bytes`)
    t.diagnostic(`representative fixture: ${calls.length} API commands, ${payloadSize} UTF-8 payload bytes`)
    assert.equal(fs.readdirSync(journalDir).length, 1)
  })
})

test('search paginates only to the 100-item cap and reports omitted coverage honestly', async (t) => {
  await withFixture(async (root) => {
    const calls: string[][] = []
    let active = 0
    let maxActive = 0
    const runner: EvidenceRunner = async (command, args) => {
      if (command !== 'gh') throw new Error('unexpected command')
      calls.push(args)
      active += 1
      maxActive = Math.max(maxActive, active)
      await new Promise((resolve) => setTimeout(resolve, 1))
      try {
        if (args[1] === 'user') return { stdout: 'jt', stderr: '' }
        if (args.includes('search/issues')) {
          const page = Number(args.find((arg) => arg.startsWith('page='))?.slice(5))
          return { stdout: JSON.stringify({ total_count: 120, incomplete_results: true, items: Array.from({ length: 25 }, (_, index) => ({ html_url: `https://github.com/o/r/pull/${(page - 1) * 25 + index + 1}`, title: 'stale title' })) }), stderr: '' }
        }
        const pr = Number(args[1].match(/\/pulls\/(\d+)/)?.[1])
        if (args[1].includes('/check-runs?')) return { stdout: JSON.stringify({ total_count: 0, check_runs: [] }), stderr: '' }
        if (args[1].includes('/reviews?')) return { stdout: '[]', stderr: '' }
        return { stdout: JSON.stringify({ title: `Fresh ${pr}`, state: 'open', draft: false, head: { sha: pr.toString(16).padStart(40, '0') }, requested_reviewers: ['jt'], requested_teams: [] }), stderr: '' }
      } finally {
        active -= 1
      }
    }
    const result = await collectJournalMorning({ cwd: root, now: fixedNow, args: ['--morning', '--limit', '2'], runner })
    assert.equal(calls.filter((args) => args.includes('search/issues')).length, 4)
    assert.equal(result.coverage.github.search.status, 'partial')
    assert.ok((result.coverage.github.search.omitted ?? 0) > 0)
    assert.equal(result.coverage.github.search.observed, 100)
    assert.equal(result.coverage.github.search.totalCount, 120)
    assert.equal(result.coverage.github.search.incompleteResults, true)
    assert.equal(result.coverage.github.search.omitted, 20)
    assert.equal(result.coverage.github.search.capReached, true)
    assert.deepEqual(result.requestBudget, {
      githubUser: 1, githubSearchPages: 4, githubCurrentPullRequestMetadata: 100,
      githubShortlistedChecksAndReviews: 4, jiraBatchSearch: 0, assignedJiraSearch: 1, directJiraDetail: 0,
      concurrencyLimit: 4, timeoutMs: 8_000,
    })
    assert.equal(calls.length, 109)
    t.diagnostic(`100-result cap fixture: ${calls.length} API commands, concurrency ${maxActive}`)
    assert.ok(maxActive <= 4, `observed concurrency ${maxActive}`)
  })
})

test('bounded candidate slots keep recent review requests visible alongside many local tasks', async () => {
  await withFixture(async (root, journalDir) => {
    const localTasks = Array.from({ length: 12 }, (_, index) => `- [ ] Local task ${index} <!-- task-id: local-${index} -->`).join('\n')
    fs.writeFileSync(path.join(journalDir, '2026-10-21.draft.md'), entry('', `## Projects\n${localTasks}`))
    const runner: EvidenceRunner = async (command, args) => {
      if (command !== 'gh') throw new Error('no Jira keys to query')
      if (args[1] === 'user') return { stdout: 'jt', stderr: '' }
      if (args.includes('search/issues')) return { stdout: JSON.stringify({
        total_count: 1, incomplete_results: false,
        items: [{ html_url: 'https://github.com/o/r/pull/7', title: 'Recent review' }],
      }), stderr: '' }
      if (args[1] === 'repos/o/r/pulls/7') return { stdout: JSON.stringify({
        title: 'Fresh recent review', state: 'open', draft: false, head: { sha: 'f'.repeat(40) }, requested_reviewers: ['jt'], requested_teams: [],
      }), stderr: '' }
      if (args[1].includes('/check-runs?')) return { stdout: JSON.stringify({ total_count: 0, check_runs: [] }), stderr: '' }
      if (args[1].includes('/reviews?')) return { stdout: '[]', stderr: '' }
      throw new Error('unexpected route')
    }
    const result = await collectJournalMorning({ cwd: root, now: fixedNow, args: ['--morning', '--limit', '4'], runner })
    assert.equal(result.candidates.length, 4)
    assert.equal(result.candidates.filter((candidate) => candidate.kind === 'review-request').length, 1)
    assert.equal(result.candidates.some((candidate) => candidate.summary === 'Fresh recent review'), true)
    assert.equal(result.counts.omittedLocal, 9)
    assert.equal(result.coverage.github.detailIdFormat, 'pr~OWNER~REPO~NUMBER; direct detail does not rerun search')
  })
})

test('invalid PR head SHAs are not used to request check-run evidence', async () => {
  await withFixture(async (root) => {
    const calls: string[][] = []
    const runner: EvidenceRunner = async (command, args) => {
      assert.equal(command, 'gh')
      calls.push(args)
      if (args[1] === 'user') return { stdout: 'jt', stderr: '' }
      if (args.includes('search/issues')) return { stdout: JSON.stringify({
        total_count: 1, incomplete_results: false,
        items: [{ html_url: 'https://github.com/o/r/pull/8', title: 'Search title' }],
      }), stderr: '' }
      if (args[1] === 'repos/o/r/pulls/8') return { stdout: JSON.stringify({
        title: 'Fresh title', state: 'open', draft: false, head: { sha: 'not-a-hex-sha' },
        requested_reviewers: ['jt'], requested_teams: [],
      }), stderr: '' }
      throw new Error(`unexpected or unsafe API request: ${args[1]}`)
    }
    const result = await collectJournalMorning({ cwd: root, now: fixedNow, args: ['--morning'], runner })
    assert.equal(calls.some((args) => args[1].includes('/check-runs?')), false)
    assert.equal(result.coverage.github.search.metadataUnavailable, 1)
    assert.equal(result.candidates.some((candidate) => candidate.kind === 'review-request'), false)
  })
})

test('Jira batch expands bounded ticket ranges, deduplicates keys, and caps the unique-key request', async () => {
  await withFixture(async (root, journalDir) => {
    const keys = Array.from({ length: 101 }, (_, index) => `LRX-${1000 + index}`)
    fs.writeFileSync(path.join(journalDir, '2026-10-21.draft.md'), entry('', `## Projects\n- [ ] ${keys.join(' ')} LRX-1000..LRX-1002 LRX-1..LRX-60 <!-- task-id: many-keys -->`))
    let jql = ''
    let jiraArgs: string[] = []
    const runner: EvidenceRunner = async (command, args) => {
      if (command === 'gh') throw new Error('no GitHub response needed for no matching requests')
      if (command !== 'acli') throw new Error('unexpected command')
      jiraArgs = args
      jql = args[args.indexOf('--jql') + 1]
      return { stdout: JSON.stringify({ issues: [{ key: 'LRX-99999', fields: { summary: 'Unexpected key', status: 'Open' } }] }), stderr: '' }
    }
    const result = await collectJournalMorning({ cwd: root, now: fixedNow, args: ['--morning'], runner })
    assert.equal(result.coverage.jira.requested, 100)
    assert.equal(result.coverage.jira.omitted, 1)
    assert.equal(result.coverage.jira.unsupportedRanges, 1)
    assert.equal(jql.split(',').length, 100)
    assert.equal(jql.includes('LRX-1100'), false)
    assert.ok(jiraArgs.includes('--limit') && jiraArgs.includes('100'))
    assert.deepEqual(result.evidence.tickets, [])
  })
})

test('untrusted metadata ticket values are validated before becoming Jira query syntax', async () => {
  await withFixture(async (root, journalDir) => {
    fs.writeFileSync(path.join(journalDir, '2026-10-21.draft.md'), entry(
      `open_tasks:\n  - section: Projects\n    text: "Plain task"\n    id: stable\n    ticket: "LRX-1) OR project = SECRET"`,
      '## Projects\n- [ ] Plain task <!-- task-id: stable -->',
    ))
    const calls: string[][] = []
    const runner: EvidenceRunner = async (command, args) => {
      calls.push(args)
      if (command === 'acli') return { stdout: JSON.stringify({ issues: [] }), stderr: '' }
      if (command !== 'gh') throw new Error('invalid metadata must not start Jira hydration')
      if (args[1] === 'user') return { stdout: 'jt', stderr: '' }
      return { stdout: JSON.stringify({ total_count: 0, incomplete_results: false, items: [] }), stderr: '' }
    }
    const result = await collectJournalMorning({ cwd: root, now: fixedNow, args: ['--morning'], runner })
    assert.equal(calls.some((args) => args[args.indexOf('--jql') + 1]?.startsWith('key in')), false)
    assert.equal(result.counts.tickets, 0)
  })
})

test('--tickets-only hydrates explicit Jira keys without reading local paths or starting GitHub collection', async () => {
  await withFixture(async (root) => {
    const calls: Array<{ command: string; args: string[] }> = []
    const outsideJournal = path.join(root, '..', 'not-a-journal')
    const runner: EvidenceRunner = async (command, args) => {
      calls.push({ command, args })
      assert.equal(command, 'acli')
      return { stdout: JSON.stringify([{ key: 'LRX-7', summary: 'Only ticket', status: 'Open' }]), stderr: '' }
    }
    const result = await collectJournalMorning({
      cwd: root, journalDir: outsideJournal, now: fixedNow,
      args: ['--morning', '--tickets-only', '--ticket', 'LRX-7'], runner,
    })
    if (result.view !== 'tickets-only') throw new Error('expected tickets-only packet')
    assert.equal(calls.length, 1)
    assert.equal(calls[0].args.includes('--limit') && calls[0].args.includes('1'), true)
    assert.equal(result.coverage.github.reason, 'tickets-only')
    assert.equal(result.coverage.local.reason, 'tickets-only')
    assert.equal(result.coverage.jira.status, 'available')
    assert.equal(result.evidence.tickets[0].key, 'LRX-7')
  })
})

test('default overview paginates all assigned Jira issues, fairly caps candidates, and keeps a complete key index', async () => {
  await withFixture(async (root, journalDir) => {
    fs.writeFileSync(path.join(journalDir, '2026-10-21.draft.md'), entry('', '## Projects\n- [ ] Local-only task <!-- task-id: local-only -->'))
    const calls: Array<{ command: string; args: string[] }> = []
    const longSummary = `Assigned ticket 1 ${'long Jira title '.repeat(20)}`
    const assigned = Array.from({ length: 5 }, (_, index) => ({
      key: `LRX-${index + 1}`, fields: { summary: index === 0 ? longSummary : `Assigned ticket ${index + 1}`, status: { name: index === 0 ? 'In Progress' : 'Open' } },
    }))
    const runner: EvidenceRunner = async (command, args) => {
      calls.push({ command, args })
      if (command === 'gh') throw new Error('GitHub is unavailable in this fixture')
      assert.equal(command, 'acli')
      return { stdout: JSON.stringify({ issues: assigned }), stderr: '' }
    }
    const result = await collectJournalMorning({ cwd: root, now: fixedNow, args: ['--morning', '--limit', '3'], runner })
    if (result.view !== 'overview') throw new Error('expected overview')
    const search = calls.find(({ args }) => args.includes('--jql'))!
    const query = search.args[search.args.indexOf('--jql') + 1]
    assert.equal(query, 'assignee = currentUser() AND statusCategory != Done ORDER BY key ASC')
    assert.equal(search.args.includes('--paginate'), true)
    assert.equal(search.args.includes('--limit'), false)
    assert.equal(query.includes('priority'), false)
    assert.equal(result.coverage.jira.assigned.status, 'available')
    assert.equal(result.coverage.jira.assigned.complete, true)
    assert.equal(result.coverage.jira.assigned.paginated, true)
    assert.equal(result.coverage.jira.assigned.observed, 5)
    assert.equal(result.coverage.jira.assigned.unique, 5)
    assert.equal(result.coverage.jira.assigned.shown, 2)
    assert.equal(result.coverage.jira.assigned.omitted, 3)
    assert.deepEqual(result.assignedTicketIndex, assigned.map(({ key }) => ({ key, id: `jira~${key}`, deferred: false })))
    assert.equal(result.candidates.filter((candidate) => candidate.kind === 'jira-assigned').length, 2)
    assert.equal(result.candidates.some((candidate) => candidate.kind === 'today'), true)
    assert.equal(result.candidates.find((candidate) => candidate.kind === 'jira-assigned')?.category, null)
    assert.equal(result.candidates.find((candidate) => candidate.kind === 'jira-assigned')?.externalStatus, 'In Progress')
    const visibleTicket = result.candidates.find((candidate) => candidate.kind === 'jira-assigned')
    assert.equal(visibleTicket?.summary, longSummary.slice(0, 180))
    assert.equal(visibleTicket?.textLength, longSummary.length)
    assert.equal(visibleTicket?.truncated, true)
    assert.equal(result.requestBudget.assignedJiraSearch, 1)
    assert.equal(result.requestBudget.jiraBatchSearch, 0)
    assert.equal(calls.filter(({ command }) => command === 'acli').length, 1)
  })
})

test('assigned Jira matches for explicit backlog tickets are deferred without corrupting discovery coverage', async () => {
  await withFixture(async (root, journalDir) => {
    fs.writeFileSync(path.join(journalDir, '2026-10-20.md'), entry('', '## Projects\n- [ ] Parked LRX-1 <!-- task-id: parked-task -->'))
    fs.writeFileSync(path.join(journalDir, '2026-10-21.draft.md'), entry('', '## Projects\n- [ ] Current task <!-- task-id: current-task -->'))
    const operational = path.join(root, '.opencode', 'journal')
    fs.mkdirSync(operational, { recursive: true })
    fs.writeFileSync(path.join(operational, 'backlog.json'), JSON.stringify({
      version: 1,
      tasks: [{ task: { id: 'parked-task', section: 'Projects', text: 'Private parked detail', status: 'on-hold', ticket: 'LRX-1' }, source: { date: '2026-10-20', file: 'content/journal/2026-10-20.draft.md' } }],
      history: [],
    }))
    const runner: EvidenceRunner = async (command, args) => {
      if (command === 'gh') {
        if (args[1] === 'user') return { stdout: 'jt', stderr: '' }
        if (args.includes('search/issues')) return { stdout: JSON.stringify({ total_count: 1, incomplete_results: false, items: [{ html_url: 'https://github.com/acme/app/pull/42', title: 'Review LRX-1' }] }), stderr: '' }
        if (args[1] === 'repos/acme/app/pulls/42') return { stdout: JSON.stringify({ title: 'Review LRX-1', state: 'open', draft: false, head: { sha: 'a'.repeat(40) }, requested_reviewers: ['jt'], requested_teams: [] }), stderr: '' }
        if (args[1].includes('/check-runs?')) return { stdout: JSON.stringify({ total_count: 0, check_runs: [] }), stderr: '' }
        if (args[1].includes('/reviews?')) return { stdout: '[]', stderr: '' }
        throw new Error('unexpected GitHub route')
      }
      return { stdout: JSON.stringify({ issues: [
        { key: 'LRX-1', fields: { summary: 'Deferred assigned issue', status: { name: 'Open' } } },
        { key: 'LRX-2', fields: { summary: 'Selectable assigned issue', status: { name: 'Open' } } },
      ] }), stderr: '' }
    }
    const result = await collectJournalMorning({ cwd: root, now: fixedNow, args: ['--morning', '--limit', '10', '--date', '2026-10-21'], runner })
    assert.equal(result.backlog?.count, 1)
    assert.equal(result.backlog?.deferredAssignedCount, 1)
    assert.equal(result.coverage.jira.assigned.observed, 2)
    assert.equal(result.coverage.jira.assigned.unique, 2)
    assert.equal(result.coverage.jira.assigned.deferred, 1)
    assert.equal(result.coverage.jira.assigned.shown, 1)
    assert.equal(result.coverage.jira.assigned.omitted, 0)
    assert.deepEqual(result.assignedTicketIndex, [
      { key: 'LRX-1', id: 'jira~LRX-1', deferred: true },
      { key: 'LRX-2', id: 'jira~LRX-2', deferred: false },
    ])
    assert.equal(result.candidates.some((candidate) => candidate.kind === 'jira-assigned' && candidate.id === 'jira~LRX-1'), false)
    assert.equal(result.candidates.some((candidate) => candidate.kind === 'jira-assigned' && candidate.id === 'jira~LRX-2'), true)
    assert.equal(result.candidates.some((candidate) => candidate.kind === 'review-request'), true, 'PR review outcomes stay eligible even when their title mentions a deferred ticket')
    assert.doesNotMatch(JSON.stringify(result), /Private parked detail/)
  })
})

test('assigned Jira reports zero results and flags invalid and duplicate records as incomplete coverage', async () => {
  await withFixture(async (root) => {
    let response: unknown = { issues: [] }
    const runner: EvidenceRunner = async (command) => {
      if (command === 'gh') throw new Error('GitHub unavailable')
      return { stdout: JSON.stringify(response), stderr: '' }
    }
    let result = await collectJournalMorning({ cwd: root, now: fixedNow, args: ['--morning'], runner })
    assert.equal(result.coverage.jira.assigned.status, 'available')
    assert.equal(result.coverage.jira.assigned.complete, true)
    assert.deepEqual(result.assignedTicketIndex, [])
    response = { issues: [
      { key: 'LRX-9', fields: { summary: 'Valid title', status: 'Open' } },
      { key: 'LRX-9', fields: { summary: 'Duplicate title', status: 'Open' } },
      { key: 'bad-key', fields: { summary: 'Invalid key', status: 'Open' } },
    ] }
    result = await collectJournalMorning({ cwd: root, now: fixedNow, args: ['--morning'], runner })
    assert.equal(result.coverage.jira.assigned.status, 'partial')
    assert.equal(result.coverage.jira.assigned.complete, false)
    assert.equal(result.coverage.jira.assigned.observed, 3)
    assert.equal(result.coverage.jira.assigned.unique, 1)
    assert.equal(result.coverage.jira.assigned.invalid, 1)
    assert.equal(result.coverage.jira.assigned.duplicate, 1)
    assert.equal(result.coverage.jira.assigned.reason, 'invalid-records')
    assert.deepEqual(result.assignedTicketIndex, [{ key: 'LRX-9', id: 'jira~LRX-9', deferred: false }])
    response = { issues: [{ key: 'LRX-10', fields: { summary: 'Partial page', status: 'Open' } }], total: 3 }
    result = await collectJournalMorning({ cwd: root, now: fixedNow, args: ['--morning'], runner })
    assert.equal(result.coverage.jira.assigned.status, 'partial')
    assert.equal(result.coverage.jira.assigned.complete, false)
    assert.equal(result.coverage.jira.assigned.reason, 'response-incomplete')
  })
})

test('Jira exact detail reads only the requested issue and returns the complete title', async () => {
  await withFixture(async (root) => {
    const fullSummary = `Exact assigned Jira summary ${'complete text '.repeat(30)}`
    const calls: Array<{ command: string; args: string[] }> = []
    const runner: EvidenceRunner = async (command, args) => {
      calls.push({ command, args })
      assert.equal(command, 'acli')
      return { stdout: JSON.stringify({ key: 'LRX-77', fields: { summary: fullSummary, status: { name: 'In Progress' } } }), stderr: '' }
    }
    const result = await collectJournalMorning({
      cwd: root, journalDir: path.join(root, '..', 'must-not-be-read'), now: fixedNow,
      args: ['--morning', '--detail', 'jira~LRX-77'], runner,
    })
    assert.equal(calls.length, 1)
    assert.deepEqual(calls[0].args, ['jira', 'workitem', 'view', 'LRX-77', '--fields', 'key,summary,status', '--json'])
    assert.equal(result.view, 'detail')
    if (result.view !== 'detail' || result.detail?.type !== 'jira-assigned' || result.detail.status !== 'available') throw new Error('expected Jira issue detail')
    assert.equal(result.detail.text, fullSummary)
    assert.equal(result.detail.text.length, fullSummary.length)
    assert.equal(result.detail.externalStatus, 'In Progress')
    assert.equal(result.detail.category, null)
    assert.equal(result.detail.metadata.ticket, 'LRX-77')
    assert.equal(result.detail.metadata.jiraUrl, 'https://lightspeedhq.atlassian.net/browse/LRX-77')
    assert.equal(result.requestBudget.directJiraDetail, 1)
    assert.equal(result.requestBudget.assignedJiraSearch, 0)
    assert.equal(result.requestBudget.jiraBatchSearch, 0)
  })
})

test('assigned ticket status stays separate from a linked local task and existing local metadata', async () => {
  await withFixture(async (root, journalDir) => {
    fs.writeFileSync(path.join(journalDir, '2026-10-21.draft.md'), entry(
      `tasks:\n  - section: Operations\n    text: "Track LRX-55 locally"\n    id: local-55\n    status: open\n    jira_url: "https://jira.example/browse/LRX-55"\n    repo: "example/repo"`,
      '## Operations\n- [ ] Track LRX-55 locally <!-- task-id: local-55 -->',
    ))
    const jiraArgs: string[][] = []
    const reusedSummary = `Assigned summary ${'long '.repeat(45)}`
    const runner: EvidenceRunner = async (command, args) => {
      if (command === 'gh') throw new Error('GitHub unavailable')
      jiraArgs.push(args)
      return { stdout: JSON.stringify({ issues: [{ key: 'LRX-55', fields: { summary: reusedSummary, status: 'Done' } }] }), stderr: '' }
    }
    const result = await collectJournalMorning({ cwd: root, now: fixedNow, args: ['--morning', '--limit', '1'], runner })
    const local = result.candidates.find((candidate) => candidate.source?.taskId === 'local-55')
    const assigned = result.candidates.find((candidate) => candidate.kind === 'jira-assigned')
    assert.equal(local?.metadata?.jiraUrl, 'https://jira.example/browse/LRX-55')
    assert.equal(local?.repo, 'example/repo')
    assert.equal(local?.kind, 'today')
    assert.equal(local?.externalStatus, undefined)
    assert.equal(assigned, undefined, 'the assigned candidate is omitted at this overview limit')
    assert.equal(jiraArgs.length, 1, 'assigned ticket evidence is reused instead of batch-hydrated')
    assert.equal(result.coverage.jira.assigned.observed, 1)
    assert.equal(result.coverage.jira.assigned.shown, 0)
    assert.equal(result.coverage.jira.assigned.omitted, 1)
    assert.equal(result.coverage.jira.requested, 0)
    assert.equal(result.coverage.jira.returned, 0, 'hydration return count excludes reused search evidence')
    assert.equal(result.coverage.jira.reusedAssigned, 1)
    assert.deepEqual(result.evidence.tickets, [{ key: 'LRX-55', summary: reusedSummary.slice(0, 160), status: 'Done' }])
  })
})

test('PR review proposals use the actual author and conservatively classify from the local teammate map', async () => {
  const cases: Array<{
    name: string
    map?: string
    author: string | null
    expectedClassification: string
    expectedSection: string | null
    expectedName: string
    overview?: boolean
    title?: string
  }> = [
    {
      name: 'case-insensitive teammate match',
      map: JSON.stringify({ JT: { full_name: 'Jane Teammate', github: 'AcTuAl-AuThOr', nickname: 'jt', slack: 'do-not-emit-this' } }),
      author: 'actual-author', expectedClassification: 'team', expectedSection: 'Team Reviews', expectedName: 'jt', overview: true,
    },
    {
      name: 'valid map external author', map: JSON.stringify({ JT: { full_name: 'Jane Teammate', github: 'jt', nickname: 'jt' } }),
      author: 'actual-author', expectedClassification: 'external', expectedSection: 'External Reviews', expectedName: '@actual-author',
      title: 'Review changes LRX-42 and LRX-43',
    },
    {
      name: 'missing map', author: 'actual-author', expectedClassification: 'unavailable', expectedSection: null, expectedName: '@actual-author',
    },
    {
      name: 'multiline nickname',
      map: JSON.stringify({ JT: { full_name: 'Jane Teammate', github: 'actual-author', nickname: 'Jane\n## Injected' } }),
      author: 'actual-author', expectedClassification: 'unavailable', expectedSection: null, expectedName: '@actual-author',
    },
    {
      name: 'malformed map', map: '{not json', author: 'actual-author', expectedClassification: 'unavailable', expectedSection: null, expectedName: '@actual-author',
    },
    {
      name: 'multiline full name is rejected',
      map: JSON.stringify({ JT: { full_name: 'Jane Teammate\n## Injected Section', github: 'actual-author', nickname: 'jt' } }),
      author: 'actual-author', expectedClassification: 'unavailable', expectedSection: null, expectedName: '@actual-author',
    },
    {
      name: 'conflicting case-variant mappings',
      map: JSON.stringify({ A: { full_name: 'First Name', github: 'actual-author', nickname: 'a' }, B: { full_name: 'Other Name', github: 'ACTUAL-AUTHOR', nickname: 'b' } }),
      author: 'actual-author', expectedClassification: 'ambiguous', expectedSection: null, expectedName: '@actual-author',
    },
    {
      name: 'missing author', map: JSON.stringify({ JT: { full_name: 'Jane Teammate', github: 'jt', nickname: 'jt' } }),
      author: null, expectedClassification: 'unknown', expectedSection: null, expectedName: 'unknown author',
    },
    {
      name: 'long overview proposal is bounded',
      map: JSON.stringify({ JT: { full_name: 'Jane Teammate', github: 'actual-author', nickname: 'jt' } }),
      author: 'actual-author', expectedClassification: 'team', expectedSection: 'Team Reviews', expectedName: 'jt', overview: true,
      title: `Long review title ${'more context '.repeat(30)}`,
    },
  ]

  for (const scenario of cases) {
    await withFixture(async (root) => {
      if (scenario.map !== undefined) {
        const configDir = path.join(root, 'config')
        fs.mkdirSync(configDir, { recursive: true })
        fs.writeFileSync(path.join(configDir, 'journal-teammates.local.json'), scenario.map)
      }
      const title = scenario.title ?? 'Review changes LRX-42'
      const calls: string[][] = []
      const runner: EvidenceRunner = async (command, args) => {
        calls.push(args)
        if (command === 'acli') return { stdout: JSON.stringify([{ key: 'LRX-42', summary: 'Ticket', status: 'Open' }]), stderr: '' }
        assert.equal(command, 'gh')
        if (args[1] === 'user') return { stdout: 'current-reviewer', stderr: '' }
        if (args.includes('search/issues')) return { stdout: JSON.stringify({
          total_count: 1, incomplete_results: false,
          items: [{ html_url: 'https://github.com/acme/app/pull/42', title }],
        }), stderr: '' }
        if (args[1] === 'repos/acme/app/pulls/42') return { stdout: JSON.stringify({
          title, user: scenario.author, state: 'open', draft: false, head: { sha: 'a'.repeat(40) },
          requested_reviewers: ['current-reviewer'], requested_teams: [],
        }), stderr: '' }
        if (args[1].includes('/check-runs?')) return { stdout: JSON.stringify({ total_count: 0, check_runs: [] }), stderr: '' }
        if (args[1].includes('/reviews?')) return { stdout: '[]', stderr: '' }
        throw new Error(`unexpected route: ${args[1]}`)
      }
      const result = await collectJournalMorning({
        cwd: root, now: fixedNow,
        args: scenario.overview ? ['--morning'] : ['--morning', '--detail', 'pr~acme~app~42'],
        runner,
      })
      const author = result.view === 'overview'
        ? result.candidates.find((candidate) => candidate.kind === 'review-request')?.current?.author
        : result.view === 'detail' && result.detail?.type === 'pull-request' && result.detail.status === 'available'
          ? result.detail.author : undefined
      const proposal = result.view === 'overview'
        ? result.candidates.find((candidate) => candidate.kind === 'review-request')?.suggestedTask
        : result.view === 'detail' && result.detail?.type === 'pull-request' && result.detail.status === 'available'
          ? result.detail.suggestedTask : undefined
      assert.ok(author, scenario.name)
      assert.equal(author?.login, scenario.author, scenario.name)
      assert.equal(author?.classification, scenario.expectedClassification, scenario.name)
      assert.equal(author?.suggestedSection, scenario.expectedSection, scenario.name)
      assert.equal(author?.displayName, scenario.expectedClassification === 'ambiguous' || scenario.author === null ? null : scenario.expectedName, scenario.name)
      assert.ok(proposal, scenario.name)
      assert.equal(proposal?.section, scenario.expectedSection, scenario.name)
      const fullOutcome = `Review ${scenario.expectedName}'s PR: ${title}`
      assert.equal(proposal?.outcome, scenario.overview ? fullOutcome.slice(0, 180) : fullOutcome, scenario.name)
      assert.equal(proposal?.outcomeLength, fullOutcome.length, scenario.name)
      assert.equal(proposal?.outcomeTruncated, Boolean(scenario.overview && fullOutcome.length > 180), scenario.name)
      assert.equal(proposal?.metadata.pr_url, 'https://github.com/acme/app/pull/42', scenario.name)
      assert.equal(proposal?.metadata.pr_author, scenario.author ?? undefined, scenario.name)
      assert.equal(proposal?.classification.evidence.source, author?.evidence.source, scenario.name)
      assert.equal(proposal?.metadata.ticket, scenario.title ? undefined : 'LRX-42', scenario.name)
      assert.equal(proposal?.metadata.jira_url, scenario.title ? undefined : 'https://lightspeedhq.atlassian.net/browse/LRX-42', scenario.name)
      if (result.view === 'detail' && result.detail?.type === 'pull-request' && result.detail.status === 'available') {
        assert.equal(result.detail.text, title, scenario.name)
        assert.equal(result.detail.suggestedTask.outcome, fullOutcome, scenario.name)
        assert.equal(result.detail.suggestedTask.outcomeTruncated, false, scenario.name)
        assert.equal(result.detail.requestedReviewer, true, scenario.name)
        assert.equal(calls.some((args) => args.includes('search/issues')), false, scenario.name)
        assert.equal(calls.filter((args) => args[1] === 'repos/acme/app/pulls/42').length, 1, scenario.name)
      } else {
        const candidate = result.view === 'overview' ? result.candidates.find((item) => item.kind === 'review-request') : undefined
        assert.equal(candidate?.summary, title.slice(0, 180), scenario.name)
        assert.equal(candidate?.truncated, title.length > 180, scenario.name)
      }
      assert.equal(JSON.stringify(result).includes('nickname'), false, scenario.name)
      assert.equal(JSON.stringify(result).includes('do-not-emit-this'), false, scenario.name)
    })
  }
})

test('PR detail resolves omitted IDs directly, verifies current reviewer assignment, and avoids search', async () => {
  await withFixture(async (root) => {
    const calls: string[][] = []
    const fullTitle = `Exact long review title LRX-77 ${'more '.repeat(50)}`
    const runner: EvidenceRunner = async (command, args) => {
      calls.push(args)
      if (command === 'acli') return { stdout: JSON.stringify([{ key: 'LRX-77', summary: 'Review ticket', status: 'In Progress' }]), stderr: '' }
      assert.equal(command, 'gh')
      const endpoint = args[1]
      if (endpoint === 'user') return { stdout: 'jt\n', stderr: '' }
      if (endpoint === 'repos/acme/app/pulls/99') return { stdout: JSON.stringify({
        title: fullTitle, user: 'actual-author', state: 'open', draft: true, head: { sha: 'e'.repeat(40) },
        requested_reviewers: ['jt'], requested_teams: [],
      }), stderr: '' }
      if (endpoint.endsWith('/check-runs?per_page=30')) return { stdout: JSON.stringify({
        total_count: 4, check_runs: [
          { name: 'one', status: 'completed', conclusion: 'success' },
          { name: 'two', status: 'completed', conclusion: 'success' },
          { name: 'three', status: 'completed', conclusion: 'success' },
          { name: 'failed', status: 'completed', conclusion: 'failure' },
        ],
      }), stderr: '' }
      if (endpoint.endsWith('/reviews?per_page=100')) return { stdout: JSON.stringify([
        { user: 'jt', state: 'COMMENTED', submitted_at: '2026-10-20T10:00:00Z', commit_id: 'old-head' },
      ]), stderr: '' }
      throw new Error('unexpected GitHub route')
    }
    const result = await collectJournalMorning({
      cwd: root, now: fixedNow, args: ['--morning', '--detail', 'pr~acme~app~99'], runner,
    })
    if (result.view !== 'detail' || result.detail?.type !== 'pull-request' || result.detail.status !== 'available') throw new Error('expected available pull-request detail')
    assert.equal(result.detail.text, fullTitle)
    assert.equal(result.detail.suggestedTask.outcome, `Review @actual-author's PR: ${fullTitle}`)
    assert.equal(result.detail.suggestedTask.outcomeTruncated, false)
    assert.equal(result.detail.requestedReviewer, true)
    assert.equal(result.coverage.github.search.reason, 'detail-mode')
    assert.equal(calls.some((args) => args.includes('search/issues')), false)
    assert.equal(calls.filter((args) => args[1] === 'repos/acme/app/pulls/99').length, 1)
    assert.equal(result.evidence.tickets[0].key, 'LRX-77')
    if (result.detail.checksAndReviews.status !== 'available' && result.detail.checksAndReviews.status !== 'partial') throw new Error('expected review evidence')
    assert.equal(result.detail.checksAndReviews.checks.failed, 1)
  })
})

test('journal directory symlinks and configured paths outside cwd are refused before reading', async () => {
  await withFixture(async (root, journalDir) => {
    const target = path.join(root, 'journal-target')
    fs.mkdirSync(target)
    fs.writeFileSync(path.join(target, '2026-10-21.draft.md'), entry('', '## Projects\n- [ ] Must not read <!-- task-id: unsafe -->'))
    fs.rmSync(journalDir, { recursive: true })
    fs.symlinkSync(target, journalDir, 'dir')
    await assert.rejects(collectJournalMorning({ cwd: root, now: fixedNow, args: ['--morning', '--offline'] }), /symlink/)
    await assert.rejects(collectJournalMorning({ cwd: root, journalDir: path.join(root, '..', 'outside'), now: fixedNow, args: ['--morning', '--offline'] }), /outside the project/)
  })
})

test('GitHub and Jira failures are unavailable without stderr, while offline avoids all external reads', async () => {
  await withFixture(async (root, journalDir) => {
    fs.writeFileSync(path.join(journalDir, '2026-10-21.draft.md'), entry('', '## Projects\n- [ ] Work LRX-88 <!-- task-id: x -->'))
    const failedCalls: string[] = []
    const failing: EvidenceRunner = async (command) => {
      failedCalls.push(command)
      throw Object.assign(new Error('token=SECRET'), { code: 'EACCES' })
    }
    const unavailable = await collectJournalMorning({ cwd: root, now: fixedNow, args: ['--morning'], runner: failing })
    assert.equal(unavailable.coverage.github.status, 'unavailable')
    assert.equal(unavailable.coverage.jira.status, 'unavailable')
    assert.equal(unavailable.coverage.jira.assigned.status, 'unavailable')
    assert.equal(unavailable.coverage.jira.assigned.complete, false)
    assert.equal(JSON.stringify(unavailable).includes('SECRET'), false)
    assert.deepEqual(failedCalls, ['gh', 'acli', 'acli'])
    const calls: string[] = []
    const offline = await collectJournalMorning({ cwd: root, now: fixedNow, args: ['--morning', '--offline'], runner: async (command) => { calls.push(command); throw new Error() } })
    assert.equal(offline.coverage.github.status, 'skipped')
    assert.equal(offline.coverage.jira.status, 'skipped')
    assert.deepEqual(calls, [])
  })
})

test('morning is intercepted while default prepare retains its existing behavior', async () => {
  const originalLog = console.log
  const output: string[] = []
  console.log = (message?: unknown) => { output.push(String(message ?? '')) }
  try {
    await runJournalPrepare(['--morning', '--offline'])
    assert.equal(JSON.parse(output[0]).mode, 'morning')
    output.length = 0
    await runJournalPrepare(['--help'])
    assert.match(output.join('\n'), /bounded JSON evidence packet/)
  } finally { console.log = originalLog }
})
