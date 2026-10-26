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
      `tasks:\n  - section: Operations\n    text: "Carry this metadata task"\n    id: ledger-open\n    status: open\n    jira_url: "https://jira.example/browse/LRX-20"\n    pr_url: "https://github.com/acme/app/pull/20"\n    pr_author: "JT"\n    session_id: "ses_20"\n  - section: Projects\n    text: "Never offer completed metadata"\n    id: ledger-complete\n    status: completed`,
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
      if (command === 'acli') return { stdout: JSON.stringify({ issues: [
        { key: 'LRX-1', fields: { summary: 'First', status: { name: 'Open' } } },
        { key: 'LRX-2', fields: { summary: 'Second', status: { name: 'In Progress' } } },
        { key: 'LRX-3', fields: { summary: 'Third', status: { name: 'Done' } } },
        { key: 'LRX-45', fields: { summary: 'From fresh PR title', status: { name: 'Open' } } },
        { key: 'LRX-999', fields: { summary: 'Unexpected result', status: { name: 'Open' } } },
      ] }), stderr: 'credential text must not leak' }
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
    assert.equal(jiraCalls.length, 1)
    assert.ok(jiraCalls[0].args.includes('key in (LRX-1,LRX-2,LRX-3,LRX-45)'))
    assert.ok(jiraCalls[0].args.includes('--limit') && jiraCalls[0].args.includes('4'))
    assert.equal(calls.filter((call) => call.command === 'gh' && call.args[1]?.includes('/reviews?')).length, 1)
    assert.ok(calls.find((call) => call.args[1]?.includes('/reviews?'))?.args.some((arg) => arg.includes('commit_id')))
    assert.equal(calls.filter((call) => call.command === 'gh' && call.args[1] === 'repos/acme/app/pulls/1').length, 1)
    assert.deepEqual(result.requestBudget, {
      githubUser: 1, githubSearchPages: 1, githubCurrentPullRequestMetadata: 4,
      githubShortlistedChecksAndReviews: 2, jiraBatchSearch: 1, concurrencyLimit: 4, timeoutMs: 8_000,
    })
    assert.equal(calls.length, 9)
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
      githubShortlistedChecksAndReviews: 4, jiraBatchSearch: 0, concurrencyLimit: 4, timeoutMs: 8_000,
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
      if (command !== 'gh') throw new Error('invalid metadata must not start Jira search')
      if (args[1] === 'user') return { stdout: 'jt', stderr: '' }
      return { stdout: JSON.stringify({ total_count: 0, incomplete_results: false, items: [] }), stderr: '' }
    }
    const result = await collectJournalMorning({ cwd: root, now: fixedNow, args: ['--morning'], runner })
    assert.equal(calls.some((args) => args[0] === 'jira'), false)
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
        title: fullTitle, state: 'open', draft: true, head: { sha: 'e'.repeat(40) },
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
    assert.equal(JSON.stringify(unavailable).includes('SECRET'), false)
    assert.deepEqual(failedCalls, ['gh', 'acli'])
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
