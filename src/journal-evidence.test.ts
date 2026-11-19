import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { createHash } from 'node:crypto'
import { afterEach, test } from 'node:test'
import { parsePrepareArguments, prepareJournalEvidence, prepareJournalEvidenceCli, toJournalDecisionView, type EvidenceRunner } from './journal-evidence.ts'

const tempRoot = path.join(process.env.TMPDIR ?? os.tmpdir(), 'opencode')
fs.mkdirSync(tempRoot, { recursive: true })
const fixtures: string[] = []
const withFixture = async (fn: (root: string, journalDir: string) => Promise<void>) => {
  const root = fs.mkdtempSync(path.join(tempRoot, 'journal-evidence-test-'))
  fixtures.push(root)
  const journalDir = path.join(root, 'content', 'journal')
  fs.mkdirSync(journalDir, { recursive: true })
  await fn(root, journalDir)
}
afterEach(() => {
  for (const directory of fixtures.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
})

const fixedNow = new Date('2026-10-21T15:30:00.000Z')
const journal = (_date: string, body: string, frontmatter = '') => `---\n${frontmatter}\n---\n\n${body}\n`

const fixtureRunner = (calls: Array<{ command: string; args: string[] }>, statusOutput = ''): EvidenceRunner => async (command, args) => {
  calls.push({ command, args })
  if (command === 'git') {
    if (args.includes('status')) return { stdout: statusOutput, stderr: '' }
    return { stdout: '', stderr: '' }
  }
  if (command === 'gh') return {
    stdout: JSON.stringify({
      title: 'A reviewed pull request',
      url: 'https://github.com/example/project/pull/8',
      state: 'OPEN',
      isDraft: false,
      headRefOid: 'abc123',
      reviewDecision: 'APPROVED',
      statusCheckRollup: [{ name: 'tests', status: 'COMPLETED', conclusion: 'SUCCESS' }],
      reviews: [{ author: { login: 'reviewer' }, state: 'APPROVED', submittedAt: '2026-10-21T15:00:00Z', body: 'MUST NOT BE INCLUDED' }],
    }),
    stderr: '',
  }
  return { stdout: JSON.stringify({ fields: { summary: 'Ticket summary', status: { name: 'In Progress' }, updated: '2026-10-21T14:00:00Z' } }), stderr: '' }
}

test('prepares bounded evidence and deduplicates ten tasks sharing the same PR and ticket', async () => {
  await withFixture(async (root, journalDir) => {
    const date = '2026-10-21'
    const tasks = Array.from({ length: 10 }, (_, index) =>
      `- [ ] Follow up on LRX-100 at https://github.com/example/project/pull/8 (session ses_shared) <!-- task-id: stable-${index} -->`).join('\n')
    const text = journal(date, `## Projects\n${tasks}\n- [ ] Handle LRX-100..LRX-102 <!-- task-id: ticket-range -->`)
    const filename = `${date}.draft.md`
    fs.writeFileSync(path.join(journalDir, filename), text)
    const calls: Array<{ command: string; args: string[] }> = []
    const packet = await prepareJournalEvidence({ cwd: root, now: fixedNow, runner: fixtureRunner(calls, `?? content/journal/${filename}\n`) })
    assert.equal(packet.version, 1)
    assert.equal(packet.source.sha256.length, 64)
    assert.equal(packet.tasks.length, 11)
    assert.equal(packet.tasks[0].id, 'stable-0')
    assert.deepEqual(packet.links[10].tickets, ['LRX-100', 'LRX-101', 'LRX-102'])
    assert.deepEqual(packet.links[0].pullRequests, ['https://github.com/example/project/pull/8'])
    assert.deepEqual(packet.links[0].sessionIds, ['ses_shared'])
    assert.deepEqual(packet.evidence.pullRequests[0].data?.reviews.items, [{ author: 'reviewer', state: 'APPROVED', submittedAt: '2026-10-21T15:00:00Z' }])
    assert.equal(JSON.stringify(packet).includes('MUST NOT BE INCLUDED'), false)
    assert.equal(packet.stats.uniquePullRequestReads, 1)
    assert.equal(packet.stats.uniqueTicketReads, 3)
    assert.equal(packet.stats.deduplicatedPullRequestReferences, 9)
    assert.equal(calls.filter((call) => call.command === 'gh').length, 1)
    assert.equal(calls.filter((call) => call.command === 'acli').length, 3)
    assert.equal(packet.git.untrackedChanges, 1)
    assert.equal('conflicts' in packet.git, false)
    assert.ok(packet.git.taskChanges.length > 0)
    assert.equal(packet.git.diff.hasChanges, true)
    const selectedPath = path.join('content', 'journal', filename)
    const gitCalls = calls.filter((call) => call.command === 'git')
    assert.ok(gitCalls.every((call) => call.args[call.args.length - 1] === selectedPath))
    assert.ok(gitCalls.every((call) => call.args[0] === '--no-optional-locks'))
    assert.ok(gitCalls.filter((call) => call.args.includes('diff')).every((call) => call.args.includes('--no-textconv')))
    assert.match(packet.git.routes.status, /--no-optional-locks status/)
    assert.match(packet.git.routes.unstagedDiff, /--no-textconv/)
    assert.match(packet.git.routes.stagedDiff, /--no-textconv/)
    assert.equal(packet.evidence.sessions[0].status, 'unavailable')
    assert.equal(packet.evidence.sessions[0].reason, 'mcp-unavailable')
    assert.deepEqual(packet.evidence.slack, {
      source: 'slack',
      route: 'not requested; Slack data is not read',
      observedAt: fixedNow.toISOString(),
      status: 'unavailable',
      reason: 'not-requested',
    })
    assert.ok(calls.every((call) => call.command !== 'sh'))
  })
})

test('offline mode marks each route skipped and never invokes external reference commands', async () => {
  await withFixture(async (root, journalDir) => {
    const date = '2026-10-21'
    fs.writeFileSync(path.join(journalDir, `${date}.draft.md`), journal(date,
      '## Projects\n- [ ] LRX-22 https://github.com/a/b/pull/3 (session ses_offline) <!-- task-id: task-offline -->'))
    const calls: Array<{ command: string; args: string[] }> = []
    const packet = await prepareJournalEvidence({ cwd: root, now: fixedNow, args: ['--offline'], runner: fixtureRunner(calls) })
    assert.equal(packet.evidence.pullRequests[0].status, 'skipped')
    assert.equal(packet.evidence.pullRequests[0].reason, 'offline')
    assert.equal(packet.evidence.tickets[0].status, 'skipped')
    assert.equal(calls.some((call) => call.command === 'gh' || call.command === 'acli'), false)
    assert.equal(packet.git.diff.hasChanges, false)
    assert.equal(packet.git.stagedChanges, false)
    assert.equal(packet.git.unstagedChanges, false)
    const selectedPath = path.join('content', 'journal', `${date}.draft.md`)
    assert.ok(calls.filter((call) => call.command === 'git').every((call) => call.args[call.args.length - 1] === selectedPath))
  })
})

test('external access failures are structured as unavailable rather than empty status data', async () => {
  await withFixture(async (root, journalDir) => {
    const date = '2026-10-21'
    fs.writeFileSync(path.join(journalDir, `${date}.draft.md`), journal(date,
      '## Projects\n- [ ] LRX-32 https://github.com/a/b/pull/3 <!-- task-id: access-test -->'))
    const runner: EvidenceRunner = async (command) => {
      if (command === 'git') return { stdout: '', stderr: '' }
      throw Object.assign(new Error('authorization denied'), { code: 'EACCES' })
    }
    const packet = await prepareJournalEvidence({ cwd: root, now: fixedNow, runner })
    assert.equal(packet.evidence.pullRequests[0].status, 'unavailable')
    assert.equal(packet.evidence.pullRequests[0].reason, 'command-failed')
    assert.equal(packet.evidence.pullRequests[0].data, undefined)
    assert.equal(packet.evidence.tickets[0].status, 'unavailable')
    assert.equal(packet.evidence.tickets[0].reason, 'command-failed')
  })
})

test('an explicit historical date does not backdate evidence observations', async () => {
  await withFixture(async (root, journalDir) => {
    const date = '2026-10-01'
    fs.writeFileSync(path.join(journalDir, `${date}.draft.md`), journal(date,
      '## Projects\n- [ ] LRX-44 <!-- task-id: old-task -->'))
    const calls: Array<{ command: string; args: string[] }> = []
    const packet = await prepareJournalEvidence({ cwd: root, now: fixedNow, args: ['--date', date], runner: fixtureRunner(calls) })
    assert.equal(packet.selection.selectedDate, date)
    assert.equal(packet.selection.localToday, '2026-10-21')
    assert.equal(packet.observedAt, fixedNow.toISOString())
    assert.equal(packet.evidence.tickets[0].observedAt, fixedNow.toISOString())
  })
})

test('selects latest non-future draft when today is absent and reports fallback', async () => {
  await withFixture(async (root, journalDir) => {
    fs.writeFileSync(path.join(journalDir, '2026-10-20.draft.md'), journal('2026-10-20', '## Projects\n- [ ] Keep working <!-- task-id: prior -->'))
    fs.writeFileSync(path.join(journalDir, '2026-10-22.draft.md'), journal('2026-10-22', '## Projects\n- [ ] Future <!-- task-id: future -->'))
    const packet = await prepareJournalEvidence({ cwd: root, now: fixedNow, args: ['--offline'], runner: fixtureRunner([]) })
    assert.equal(packet.selection.selectedDate, '2026-10-20')
    assert.equal(packet.selection.fallbackReason, 'today-draft-missing')
  })
})

test('blank fresh drafts produce an empty evidence packet without assuming journal activity', async () => {
  await withFixture(async (root, journalDir) => {
    fs.writeFileSync(path.join(journalDir, '2026-10-21.draft.md'), '---\ntitle: Fresh\n---\n\n   \n')
    const calls: Array<{ command: string; args: string[] }> = []
    const packet = await prepareJournalEvidence({ cwd: root, now: fixedNow, args: ['--offline'], runner: fixtureRunner(calls) })
    assert.deepEqual(packet.tasks, [])
    assert.deepEqual(packet.links, [])
    assert.equal(packet.stats.uniquePullRequestReads, 0)
    assert.equal(packet.stats.uniqueTicketReads, 0)
    assert.equal(calls.some((call) => call.command === 'gh' || call.command === 'acli'), false)
  })
})

test('evidence associates bounded progress notes without treating them as task status or external references', async () => {
  await withFixture(async (root, journalDir) => {
    const date = '2026-10-21'
    const longNote = `Waiting for review ${'context '.repeat(40).trimEnd()}`
    const frontmatter = [
      'tasks:', '  - section: "Projects"', '    text: "Continue work"', '    id: "progress-task"',
      '    status: "open"', '    updates:', `      - text: ${JSON.stringify(longNote)}`, '        date: "2026-10-20"',
    ].join('\n')
    const bodyUpdates = [
      `  - 2026-10-20: ${longNote}`,
      '  - 2026-10-21: Note mentions LRX-999 and https://github.com/evil/repo/pull/99',
      ...Array.from({ length: 5 }, (_, index) => `  - 2026-10-21: Additional note ${index + 1}`),
    ].join('\n')
    fs.writeFileSync(path.join(journalDir, `${date}.draft.md`), journal(date,
      `## Projects\n- [ ] Continue work <!-- task-id: progress-task -->\n${bodyUpdates}`, frontmatter))
    const calls: Array<{ command: string; args: string[] }> = []
    const packet = await prepareJournalEvidence({ cwd: root, now: fixedNow, args: ['--offline'], runner: fixtureRunner(calls) })
    assert.equal(packet.tasks[0].completed, false)
    assert.equal(packet.tasks[0].progressUpdates.length, 5)
    assert.equal(packet.tasks[0].progressUpdates[0].date, '2026-10-20')
    assert.equal(packet.tasks[0].progressUpdates[0].truncated, true)
    assert.equal(packet.tasks[0].progressUpdates[0].originalTextLength, longNote.length)
    assert.equal(packet.tasks[0].progressOmitted, 2)
    assert.equal(packet.tasks[0].progressUpdates[1].text, 'Note mentions LRX-999 and https://github.com/evil/repo/pull/99')
    assert.deepEqual(packet.links[0].tickets, [])
    assert.deepEqual(packet.links[0].pullRequests, [])
    assert.equal(packet.evidence.tickets.length, 0)
    assert.equal(packet.evidence.pullRequests.length, 0)
    const compactTask = toJournalDecisionView(packet).tasks[0]
    assert.equal(compactTask.sectionTruncated, false)
    assert.equal(compactTask.outcomeTruncated, false)
    assert.equal(compactTask.notesOmitted, 2)
    assert.deepEqual(compactTask.notes[0], {
      text: longNote.slice(0, 240), date: '2026-10-20', dateSource: 'explicit-note-date', truncated: true, originalTextLength: longNote.length,
    })
  })
})

test('evidence separates current context and explicit next action from dated activity with bounded counts', async () => {
  await withFixture(async (root, journalDir) => {
    const date = '2026-10-21'
    const context = `Current context ${'detail '.repeat(45)}`
    const actionContext = `Action context ${'detail '.repeat(45)}`
    const frontmatter = [
      'tasks:', '  - section: Projects', '    text: "Complete report"', '    id: "report-task"', '    status: completed',
      `    context: ${JSON.stringify(context)}`, '    next_action:', '      text: "Send the report"', '      section: Operations',
      `      context: ${JSON.stringify(actionContext)}`, '    follow_up_of: "parent-task"', '    updates:',
      '      - text: "Prior activity"', '        date: "2026-10-20"', '      - text: "Undated activity"',
    ].join('\n')
    fs.writeFileSync(path.join(journalDir, `${date}.draft.md`), journal(date,
      '## Projects\n- [x] Complete report <!-- task-id: report-task -->', frontmatter))
    const packet = await prepareJournalEvidence({ cwd: root, now: fixedNow, args: ['--offline'], runner: fixtureRunner([]) })
    const task = packet.tasks[0]
    assert.equal(task.completed, true)
    assert.equal(task.context?.text, context.slice(0, 240))
    assert.equal(task.context?.truncated, true)
    assert.equal(task.nextAction?.text, 'Send the report')
    assert.equal(task.nextAction?.section, 'Operations')
    assert.equal(task.nextAction?.context?.text, actionContext.slice(0, 240))
    assert.equal(task.followUpOf, 'parent-task')
    assert.equal(task.activityDate, date)
    const decision = toJournalDecisionView(packet).tasks[0]
    assert.equal(decision.context?.truncated, true)
    assert.equal(decision.nextAction?.text, 'Send the report')
    assert.equal(decision.nextAction?.context?.truncated, true)
    assert.equal(decision.followUpOf, 'parent-task')
    assert.equal(decision.activityDate, date)
    assert.deepEqual(decision.notes[0], {
      text: 'Prior activity', date: '2026-10-20', dateSource: 'explicit-note-date', truncated: false, originalTextLength: 14,
    })
    assert.deepEqual(decision.notes[1], {
      text: 'Undated activity', dateSource: 'containing-journal-entry', truncated: false, originalTextLength: 16,
    })
    const compact = toJournalDecisionView(packet)
    assert.equal(compact.counts.contextTruncated, 1)
    assert.equal(compact.counts.nextActionContextTruncated, 1)
  })
})

test('evidence carries only explicit repository metadata separately from task text', async () => {
  await withFixture(async (root, journalDir) => {
    const date = '2026-10-21'
    const frontmatter = [
      'tasks:', '  - section: Projects', '    text: "Update other/repo integration"', '    id: repo-task',
      '    status: open', '    repo: vend/monocle',
    ].join('\n')
    fs.writeFileSync(path.join(journalDir, `${date}.draft.md`), journal(date,
      '## Projects\n- [ ] Update other/repo integration <!-- task-id: repo-task -->\n- [ ] Text mentions monocle only <!-- task-id: no-repo-task -->', frontmatter))
    const packet = await prepareJournalEvidence({ cwd: root, now: fixedNow, args: ['--offline'], runner: fixtureRunner([]) })
    assert.equal(packet.tasks[0].repo, 'vend/monocle')
    assert.equal(packet.tasks[1].repo, undefined)
    assert.equal(packet.tasks[0].activityDate, date)
    assert.equal(packet.tasks[0].completed, false)
    const decision = toJournalDecisionView(packet)
    assert.equal(decision.tasks[0].repo, 'vend/monocle')
    assert.equal(decision.tasks[1].repo, undefined)
    assert.equal(decision.tasks[0].activityDate, date)
    assert.equal(decision.tasks[0].status, 'open')
  })
})

test('nonblank journals without sections and malformed checkboxes remain invalid', async () => {
  await withFixture(async (root, journalDir) => {
    const draftPath = path.join(journalDir, '2026-10-21.draft.md')
    const calls: Array<{ command: string; args: string[] }> = []
    fs.writeFileSync(draftPath, journal('2026-10-21', 'unsectioned text'))
    await assert.rejects(prepareJournalEvidence({ cwd: root, now: fixedNow, runner: fixtureRunner(calls) }), /section heading/)
    fs.writeFileSync(draftPath, journal('2026-10-21', '## Projects\n- [maybe] malformed'))
    await assert.rejects(prepareJournalEvidence({ cwd: root, now: fixedNow, runner: fixtureRunner(calls) }), /Malformed checkbox task/)
    assert.equal(calls.length, 0)
  })
})

test('invalid arguments and missing explicit drafts fail before invoking any command', async () => {
  await withFixture(async (root, journalDir) => {
    const calls: Array<{ command: string; args: string[] }> = []
    assert.throws(() => parsePrepareArguments(['--output', '/tmp/out.json']), /Unknown or duplicate argument/)
    assert.throws(() => parsePrepareArguments(['--date', '2026-02-30']), /Invalid or duplicate/)
    await assert.rejects(prepareJournalEvidence({ cwd: root, now: fixedNow, args: ['--date', '2026-10-20'], runner: fixtureRunner(calls) }), /No journal draft found/)
    assert.equal(calls.length, 0)
    assert.equal(fs.readdirSync(journalDir).length, 0)
  })
})

test('unsupported or unsafe references are not sent to any command', async () => {
  await withFixture(async (root, journalDir) => {
    const date = '2026-10-21'
    fs.writeFileSync(path.join(journalDir, `${date}.draft.md`), journal(date,
      '## Projects\n- [ ] LRX-1-LRY-60 https://github.com.evil.test/a/b/pull/3 https://github.com/a/b/pull/4?x=1 <!-- task-id: invalid-links -->'))
    const calls: Array<{ command: string; args: string[] }> = []
    const packet = await prepareJournalEvidence({ cwd: root, now: fixedNow, runner: fixtureRunner(calls) })
    assert.equal(packet.evidence.tickets.length, 0)
    assert.equal(packet.evidence.pullRequests.length, 0)
    assert.ok(packet.recommendations.some((item) => item.kind === 'unsupported-ticket-range'))
    assert.equal(calls.some((call) => call.command === 'gh' || call.command === 'acli'), false)
  })
})

test('expands Jira range punctuation and shorthand from journal task text', async () => {
  await withFixture(async (root, journalDir) => {
    const date = '2026-10-21'
    const rangeText = 'LRX-41895–LRX-41900; LRX-41895–41900; LRX-41910—LRX-41912; LRX-41920-LRX-41921; LRX-41930-41931; LRX-41940..LRX-41941; LRX-41950 through LRX-41951; LRX-41960 to 41961'
    fs.writeFileSync(path.join(journalDir, `${date}.draft.md`), journal(date,
      `## Projects\n- [ ] Handle ${rangeText} <!-- task-id: jira-ranges -->\n- [ ] Boundaries LRX-500–549 <!-- task-id: max-range -->`))
    const packet = await prepareJournalEvidence({ cwd: root, now: fixedNow, args: ['--offline'], runner: fixtureRunner([]) })
    assert.deepEqual(packet.links[0].tickets, [
      'LRX-41895', 'LRX-41896', 'LRX-41897', 'LRX-41898', 'LRX-41899', 'LRX-41900',
      'LRX-41910', 'LRX-41911', 'LRX-41912', 'LRX-41920', 'LRX-41921', 'LRX-41930',
      'LRX-41931', 'LRX-41940', 'LRX-41941', 'LRX-41950', 'LRX-41951', 'LRX-41960', 'LRX-41961',
    ])
    assert.equal(packet.links[1].tickets.length, 50)
    assert.equal(packet.links[1].tickets[0], 'LRX-500')
    assert.equal(packet.links[1].tickets[49], 'LRX-549')
  })
})

test('selected-file git status and staged/unstaged diffs never inspect unrelated journal paths', async () => {
  await withFixture(async (root, journalDir) => {
    const date = '2026-10-21'
    const name = `${date}.draft.md`
    fs.writeFileSync(path.join(journalDir, name), journal(date, '## Projects\n- [ ] Keep going <!-- task-id: git-scope -->'))
    const seen: Array<{ command: string; args: string[] }> = []
    const runner: EvidenceRunner = async (command, args) => {
      seen.push({ command, args })
      if (command !== 'git') return { stdout: '', stderr: '' }
      if (args.includes('status')) return { stdout: ` M content/journal/${name}\n`, stderr: '' }
      if (args.includes('--cached')) return { stdout: '+- [x] Staged change\n', stderr: '' }
      return { stdout: '- [ ] Unstaged change\n', stderr: '' }
    }
    const packet = await prepareJournalEvidence({ cwd: root, now: fixedNow, args: ['--offline'], runner })
    const selectedPath = path.join('content', 'journal', name)
    assert.ok(seen.filter((call) => call.command === 'git').every((call) => call.args[call.args.length - 1] === selectedPath))
    assert.equal(packet.git.trackedChanges, 1)
    assert.equal(packet.git.untrackedChanges, 0)
    assert.equal(packet.git.stagedChanges, true)
    assert.equal(packet.git.unstagedChanges, true)
    assert.equal(packet.git.diff.staged, true)
    assert.equal(packet.git.diff.unstaged, true)
  })
})

test('rejects a selected draft symlink that resolves outside content/journal before collecting evidence', async () => {
  await withFixture(async (root, journalDir) => {
    const date = '2026-10-21'
    const external = path.join(root, `${date}.draft.md`)
    fs.writeFileSync(external, journal(date, '## Projects\n- [ ] External file <!-- task-id: outside -->'))
    fs.symlinkSync(external, path.join(journalDir, `${date}.draft.md`))
    const calls: Array<{ command: string; args: string[] }> = []
    await assert.rejects(prepareJournalEvidence({ cwd: root, now: fixedNow, runner: fixtureRunner(calls) }), /Selected journal entry is a symlink/)
    assert.equal(calls.length, 0)
  })
})

test('rejects a selected draft symlink even when its target stays inside the journal directory', async () => {
  await withFixture(async (root, journalDir) => {
    const date = '2026-10-21'
    const target = path.join(journalDir, 'other.md')
    fs.writeFileSync(target, journal(date, '## Projects\n- [ ] Different entry <!-- task-id: internal-link -->'))
    fs.symlinkSync(target, path.join(journalDir, `${date}.draft.md`))
    await assert.rejects(prepareJournalEvidence({ cwd: root, now: fixedNow, args: ['--offline'], runner: fixtureRunner([]) }), /Selected journal entry is a symlink/)
  })
})

test('rejects a symlink in the content/journal directory ancestry', async () => {
  await withFixture(async (root, journalDir) => {
    const targetDir = path.join(root, 'journal-target')
    fs.mkdirSync(targetDir)
    fs.writeFileSync(path.join(targetDir, '2026-10-21.draft.md'), journal('2026-10-21', '## Projects\n- [ ] Target <!-- task-id: symlink-dir -->'))
    fs.rmSync(journalDir, { recursive: true })
    fs.symlinkSync(targetDir, journalDir, 'dir')
    await assert.rejects(prepareJournalEvidence({ cwd: root, now: fixedNow, args: ['--offline'], runner: fixtureRunner([]) }), /Journal directory path contains a symlink/)
  })
})

test('rejects a symlinked content directory before listing journal entries', async () => {
  await withFixture(async (root, journalDir) => {
    const contentDir = path.dirname(journalDir)
    const movedContent = path.join(root, 'content-real')
    fs.renameSync(contentDir, movedContent)
    fs.symlinkSync(movedContent, contentDir, 'dir')
    const calls: Array<{ command: string; args: string[] }> = []
    await assert.rejects(prepareJournalEvidence({ cwd: root, now: fixedNow, runner: fixtureRunner(calls) }), /Journal directory path contains a symlink/)
    assert.equal(calls.length, 0)
  })
})

test('rejects malformed GitHub responses instead of turning missing fields into status facts', async () => {
  await withFixture(async (root, journalDir) => {
    const date = '2026-10-21'
    fs.writeFileSync(path.join(journalDir, `${date}.draft.md`), journal(date,
      '## Projects\n- [ ] Check https://github.com/a/b/pull/3 <!-- task-id: invalid-pr -->'))
    const runner: EvidenceRunner = async (command) => command === 'git'
      ? { stdout: '', stderr: '' }
      : { stdout: JSON.stringify({ title: 'PR', url: 'https://github.com/a/b/pull/3', state: 'OPEN', headRefOid: 'sha' }), stderr: '' }
    const packet = await prepareJournalEvidence({ cwd: root, now: fixedNow, runner })
    assert.equal(packet.evidence.pullRequests[0].status, 'unavailable')
    assert.equal(packet.evidence.pullRequests[0].reason, 'invalid-response')
    assert.equal(packet.evidence.pullRequests[0].data, undefined)
  })
})

test('reports cross-prefix, descending, overlong, and unsafe-number ticket ranges without expansion', async () => {
  await withFixture(async (root, journalDir) => {
    const date = '2026-10-21'
    const invalidRanges = 'LRX-1-LRY-2; LRX-20–LRX-10; LRX-1–LRX-51; LRX-1–LRX-999999999999999999999'
    fs.writeFileSync(path.join(journalDir, `${date}.draft.md`), journal(date,
      `## Projects\n- [ ] Review ${invalidRanges} <!-- task-id: invalid-ranges -->`))
    const packet = await prepareJournalEvidence({ cwd: root, now: fixedNow, args: ['--offline'], runner: fixtureRunner([]) })
    assert.deepEqual(packet.links[0].tickets, [])
    assert.equal(packet.recommendations.filter((item) => item.kind === 'unsupported-ticket-range').length, 4)
    assert.ok(packet.recommendations.every((item) => item.text.includes('not expanded')))
  })
})

test('reports truncation counts and selects the most recent reviews from validated PR data', async () => {
  await withFixture(async (root, journalDir) => {
    const date = '2026-10-21'
    fs.writeFileSync(path.join(journalDir, `${date}.draft.md`), journal(date,
      `## Projects\n- [ ] Implement LRX-55 ${'context '.repeat(40)} https://github.com/a/b/pull/5 <!-- task-id: long-task -->`))
    const reviews = Array.from({ length: 32 }, (_, index) => ({
      author: { login: `reviewer-${index}` },
      state: 'APPROVED',
      submittedAt: new Date(Date.UTC(2026, 0, index + 1)).toISOString(),
    }))
    const runner: EvidenceRunner = async (command) => {
      if (command === 'git') return { stdout: '', stderr: '' }
      if (command === 'gh') return {
        stdout: JSON.stringify({
          title: 'A'.repeat(300),
          url: 'https://github.com/a/b/pull/5',
          state: 'OPEN',
          isDraft: false,
          headRefOid: 'abc123',
          reviewDecision: null,
      statusCheckRollup: Array.from({ length: 31 }, (_, index) => ({
        name: index === 0 ? 'long-check-name-'.repeat(10) : `check-${index}`,
        status: 'COMPLETED', conclusion: 'SUCCESS',
      })),
      reviews: reviews.map((review, index) => index === 30
        ? { ...review, author: { login: 'long-reviewer-login-'.repeat(10) } }
        : review),
        }),
        stderr: '',
      }
      return { stdout: JSON.stringify({ fields: { summary: 'Active task', status: { name: 'Open' }, updated: '2026-10-21' } }), stderr: '' }
    }
    const packet = await prepareJournalEvidence({ cwd: root, now: fixedNow, runner })
    const pr = packet.evidence.pullRequests[0]
    assert.equal(pr.status, 'available')
    assert.equal(pr.data?.titleTruncated, true)
    assert.equal(pr.data?.originalTitleLength, 300)
    assert.equal(pr.data?.statusCheckRollup.totalCount, 31)
    assert.equal(pr.data?.statusCheckRollup.omittedCount, 1)
    assert.equal(pr.data?.reviews.totalCount, 32)
    assert.equal(pr.data?.reviews.omittedCount, 2)
    assert.equal(pr.data?.reviews.items[0].author, 'reviewer-31')
    assert.equal(pr.data?.reviewDecision, null)
    const compactPr = toJournalDecisionView(packet).externalEvidence.find((item) => item.source === 'gh')
    const compactObservation = compactPr?.observation as {
      reviewDecision: unknown
      titleTruncated: boolean
      checks: { truncatedFieldCount: number }
      reviews: {
        truncatedFieldCount: number
        latestObserved: { submittedAt: string }
        latestObservedScope: string
      }
    }
    assert.equal(compactObservation.reviewDecision, 'unknown')
    assert.equal(compactObservation.titleTruncated, true)
    assert.ok(compactObservation.checks.truncatedFieldCount > 0)
    assert.ok(compactObservation.reviews.truncatedFieldCount > 0)
    assert.equal(compactObservation.reviews.latestObserved.submittedAt, new Date(Date.UTC(2026, 1, 1)).toISOString())
    assert.equal(compactObservation.reviews.latestObservedScope, 'retained reviews only; omitted reviews are excluded')
    assert.equal(packet.tasks[0].textTruncated, true)
    assert.ok(packet.tasks[0].originalTextLength > packet.tasks[0].text.length)
    assert.ok(packet.recommendations.some((item) => item.kind === 'implementation-intent-status-review' && /Heuristic only/.test(item.text)))
  })
})

test('preserves GitHub empty-string reviewDecision returned for drafts', async () => {
  await withFixture(async (root, journalDir) => {
    const date = '2026-10-21'
    fs.writeFileSync(path.join(journalDir, `${date}.draft.md`), journal(date,
      '## Projects\n- [ ] Review https://github.com/a/b/pull/6 <!-- task-id: draft-pr -->'))
    const runner: EvidenceRunner = async (command) => command === 'git'
      ? { stdout: '', stderr: '' }
      : command === 'gh'
        ? {
            stdout: JSON.stringify({
              title: 'Draft PR', url: 'https://github.com/a/b/pull/6', state: 'OPEN', isDraft: true,
              headRefOid: 'abc123', reviewDecision: '', statusCheckRollup: [], reviews: [],
            }),
            stderr: '',
          }
        : { stdout: '{}', stderr: '' }
    const packet = await prepareJournalEvidence({ cwd: root, now: fixedNow, runner })
    assert.equal(packet.evidence.pullRequests[0].status, 'available')
    assert.equal(packet.evidence.pullRequests[0].data?.reviewDecision, '')
    const pr = toJournalDecisionView(packet).externalEvidence.find((item) => item.source === 'gh')
    assert.equal(pr?.observation && (pr.observation as Record<string, unknown>).reviewDecision, 'unknown')
  })
})

test('decision view keeps one source task, summarizes evidence, and treats absent review decisions as unknown', async () => {
  await withFixture(async (root, journalDir) => {
    const date = '2026-10-21'
    const filename = `${date}.draft.md`
    const bytesText = journal(date, '## Projects\n- [ ] Review https://github.com/a/b/pull/7 <!-- task-id: compact-task -->')
    fs.writeFileSync(path.join(journalDir, filename), bytesText)
    const runner: EvidenceRunner = async (command, args) => {
      if (command === 'git') {
        if (args.includes('status')) return { stdout: `UU content/journal/${filename}\n`, stderr: '' }
        return { stdout: '', stderr: '' }
      }
      return {
        stdout: JSON.stringify({
          title: 'Current PR', url: 'https://github.com/a/b/pull/7', state: 'OPEN', isDraft: false,
          headRefOid: 'abc123', statusCheckRollup: [{ name: 'tests', status: 'COMPLETED', conclusion: 'SUCCESS' }],
          reviews: [{ author: { login: 'reviewer' }, state: 'APPROVED', submittedAt: '2026-10-21T15:00:00Z' }],
        }),
        stderr: '',
      }
    }
    const output: string[] = []
    const originalLog = console.log
    console.log = (message?: unknown) => { output.push(String(message ?? '')) }
    try {
      await prepareJournalEvidenceCli(['--view', 'decision'], { cwd: root, now: fixedNow, runner })
    } finally {
      console.log = originalLog
    }
    const decision = JSON.parse(output[0])
    assert.equal(decision.view, 'decision')
    assert.equal(decision.source.date, date)
    assert.equal(decision.source.label, 'today draft')
    assert.equal(decision.source.sha256, createHash('sha256').update(bytesText).digest('hex'))
    assert.equal(decision.tasks.length, 1)
    assert.deepEqual(decision.tasks[0], {
      id: 'compact-task', section: 'Projects', sectionTruncated: false, originalSectionLength: 8,
      outcome: 'Review https://github.com/a/b/pull/7', outcomeTruncated: false, originalOutcomeLength: 36,
      checkbox: 'unchecked', status: 'open', activityDate: date, notes: [], notesOmitted: 0,
    })
    assert.equal(decision.git.conflicts, 1)
    const pr = decision.externalEvidence.find((item: { source: string }) => item.source === 'gh')
    assert.equal(pr.observation.reviewDecision, 'unknown')
    assert.deepEqual(pr.observation.reviews.latestObserved, { state: 'APPROVED', submittedAt: '2026-10-21T15:00:00Z' })
    assert.equal('items' in pr.observation.reviews, false)
    assert.equal(JSON.stringify(decision).includes('statusCheckRollup'), false)
    assert.ok(decision.externalEvidence.some((item: { source: string; status: string }) => item.source === 'slack' && item.status === 'unavailable'))
    assert.equal(decision.counts.tasks, 1)
  })
})

test('decision view has a smaller measured UTF-8 JSON payload for repeated tasks and CI/review evidence', async (t) => {
  await withFixture(async (root, journalDir) => {
    const date = '2026-10-21'
    const ids = Array.from({ length: 12 }, (_, index) => `measure-${index}`)
    const body = ids.map((id, index) =>
      `- [${index % 3 === 0 ? 'x' : ' '}] Implement feature ${index} LRX-300 https://github.com/a/b/pull/42 <!-- task-id: ${id} -->`).join('\n')
    fs.writeFileSync(path.join(journalDir, `${date}.draft.md`), journal(date, `## Projects\n${body}`))
    const runner: EvidenceRunner = async (command, args) => {
      if (command === 'git') return { stdout: '', stderr: '' }
      if (command === 'gh') {
        const url = args[2]
        return {
          stdout: JSON.stringify({
            title: 'Representative CI and review evidence', url, state: 'OPEN', isDraft: false,
            headRefOid: 'abcdef0123456789', reviewDecision: 'APPROVED',
            statusCheckRollup: Array.from({ length: 16 }, (_, index) => ({
              name: `workflow-${index}-suite`, status: index % 4 === 0 ? 'QUEUED' : 'COMPLETED',
              conclusion: index % 4 === 0 ? null : index % 5 === 0 ? 'FAILURE' : 'SUCCESS',
            })),
            reviews: Array.from({ length: 12 }, (_, index) => ({
              author: { login: `reviewer-${index}` }, state: index % 3 === 0 ? 'CHANGES_REQUESTED' : 'APPROVED',
              submittedAt: new Date(Date.UTC(2026, 9, 21, 12, index)).toISOString(),
            })),
          }),
          stderr: '',
        }
      }
      return {
        stdout: JSON.stringify({ fields: { summary: 'Implementation ticket', status: { name: 'In Progress' }, updated: '2026-10-21T14:00:00Z' } }),
        stderr: '',
      }
    }
    const packet = await prepareJournalEvidence({ cwd: root, now: fixedNow, runner })
    const fullJson = JSON.stringify(packet, null, 2)
    const decision = toJournalDecisionView(packet, 0)
    const decisionJson = JSON.stringify(decision, null, 2)
    const fullBytes = Buffer.byteLength(fullJson, 'utf8')
    const decisionBytes = Buffer.byteLength(decisionJson, 'utf8')
    t.diagnostic(`Fixture UTF-8 JSON bytes: full=${fullBytes}; decision=${decisionBytes}`)
    assert.ok(decisionBytes < fullBytes, `expected decision JSON (${decisionBytes} bytes) to be smaller than full JSON (${fullBytes} bytes)`)
    assert.deepEqual(decision.tasks.map((task) => task.id), ids)
    assert.equal(new Set(decision.tasks.map((task) => task.id)).size, ids.length)
    assert.deepEqual(decision.tasks.map((task) => task.status), ids.map((_, index) => index % 3 === 0 ? 'complete' : 'open'))
    assert.equal(decision.source.date, date)
    assert.equal(decision.source.sha256, packet.source.sha256)
    assert.equal(decision.externalEvidence.find((item) => item.source === 'gh')?.status, 'available')
    assert.equal(decision.externalEvidence.find((item) => item.source === 'acli')?.status, 'available')
  })
})

test('rejects Jira arrays, blank fields, and unparseable update timestamps as unavailable', async () => {
  await withFixture(async (root, journalDir) => {
    const date = '2026-10-21'
    fs.writeFileSync(path.join(journalDir, `${date}.draft.md`), journal(date,
      '## Projects\n- [ ] Track LRX-77 <!-- task-id: bad-jira -->'))
    const valid = { summary: 'Ticket', status: { name: 'Open' }, updated: '2026-10-21T10:00:00Z' }
    const invalidResponses: unknown[] = [
      [],
      { fields: [] },
      { fields: { ...valid, summary: '  ' } },
      { fields: { ...valid, status: { name: '' } } },
      { fields: { ...valid, updated: 'not-a-date' } },
      { fields: { summary: 'Ticket', status: 'Open' } },
    ]
    for (const response of invalidResponses) {
      const runner: EvidenceRunner = async (command) => command === 'git'
        ? { stdout: '', stderr: '' }
        : command === 'acli'
          ? { stdout: JSON.stringify(response), stderr: '' }
          : { stdout: '{}', stderr: '' }
      const packet = await prepareJournalEvidence({ cwd: root, now: fixedNow, runner })
      assert.equal(packet.evidence.tickets[0].status, 'unavailable')
      assert.equal(packet.evidence.tickets[0].reason, 'invalid-response')
      assert.equal(packet.evidence.tickets[0].data, undefined)
    }
  })
})
