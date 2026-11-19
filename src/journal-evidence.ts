import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { createHash } from 'node:crypto'
import { execFile as nodeExecFile } from 'node:child_process'
import { promisify } from 'node:util'
import { journalDate } from './journal-date.ts'
import { assertJournalBacklogTransactionClear } from './journal-transaction-guard.ts'
import { mergeTaskProgressUpdates, openTaskMetadata, readTaskMetadata } from './journal-tasks.ts'
import { parseJournalTasks, splitJournal, type JournalTask } from './format-journal-core.ts'

const execFile = promisify(nodeExecFile)
const MAX_RANGE_SIZE = 50
const MAX_TITLE_LENGTH = 240
const MAX_TASK_LENGTH = 240
const MAX_DIFF_BYTES = 96_000
const MAX_DIFF_TASKS = 24
const MAX_PROGRESS_UPDATES = 5
const MAX_PROGRESS_TEXT = 240
const MAX_CHECKS = 30
const MAX_REVIEWS = 30
const MAX_CONCURRENT_READS = 4
const MAX_UNIQUE_READS = 100
const COMMAND_TIMEOUT_MS = 8_000
const COMMAND_MAX_BUFFER = 256 * 1024

export type JournalLink = {
  taskId: string
  tickets: string[]
  pullRequests: string[]
  sessionIds: string[]
}

export type JournalRouteResult<T> = {
  source: 'gh' | 'acli' | 'mcp'
  route: string
  key: string
  observedAt: string
  status: 'available' | 'unavailable' | 'skipped'
  reason?: 'offline' | 'command-failed' | 'invalid-json' | 'invalid-response' | 'timeout' | 'mcp-unavailable' | 'read-limit'
  data?: T
}

export type JournalEvidencePacketV1 = {
  version: 1
  source: { file: string; date: string; sha256: string }
  selection: {
    requestedDate: string | null
    localToday: string
    selectedDate: string
    fallbackReason: 'none' | 'today-draft-missing'
  }
  observedAt: string
  tasks: Array<{
    id: string
    section: string
    sectionTruncated: boolean
    originalSectionLength: number
    text: string
    textTruncated: boolean
    originalTextLength: number
    completed: boolean
    repo?: string
    context?: { text: string; truncated: boolean; originalTextLength: number }
    nextAction?: {
      text: string; truncated: boolean; originalTextLength: number; section?: string
      context?: { text: string; truncated: boolean; originalTextLength: number }
    }
    followUpOf?: string
    activityDate: string
    progressUpdates: Array<{ text: string; date?: string; truncated: boolean; originalTextLength: number }>
    progressOmitted: number
  }>
  links: JournalLink[]
  git: {
    source: 'git'
    observedAt: string
    routes: { status: string; unstagedDiff: string; stagedDiff: string }
    status: 'available' | 'unavailable'
    trackedChanges: number
    untrackedChanges: number
    stagedChanges: boolean
    unstagedChanges: boolean
    taskChanges: Array<{ kind: 'added' | 'removed'; text: string; textTruncated: boolean; originalTextLength: number }>
    diff: {
      hasChanges: boolean
      staged: boolean
      unstaged: boolean
      truncated: boolean
      omittedBytes?: number
      omittedTaskChanges?: number
      truncatedTaskTextCount?: number
    }
  }
  evidence: {
    pullRequests: Array<JournalRouteResult<{
      title: string
      url: string
      state: string
      isDraft: boolean
      headRefOid: string
      reviewDecision: string | null
      statusCheckRollup: {
        items: Array<{ name: string; status: string; conclusion: string | null; conclusionReported: boolean }>
        totalCount: number
        omittedCount: number
        truncatedFieldCount: number
      }
      reviews: {
        items: Array<{ author: string; state: string; submittedAt: string | null }>
        totalCount: number
        omittedCount: number
        truncatedFieldCount: number
      }
      titleTruncated: boolean
      originalTitleLength: number
    }>>
    tickets: Array<JournalRouteResult<{
      summary: string
      summaryTruncated: boolean
      originalSummaryLength: number
      status: string
      updated: string
    }>>
    sessions: Array<JournalRouteResult<never>>
    slack: {
      source: 'slack'
      route: 'not requested; Slack data is not read'
      observedAt: string
      status: 'unavailable'
      reason: 'not-requested'
    }
  }
  recommendations: Array<{ kind: string; taskId: string; text: string }>
  stats: {
    uniquePullRequestReads: number
    uniqueTicketReads: number
    deduplicatedPullRequestReferences: number
    deduplicatedTicketReferences: number
    durationMs: number
  }
}

export type EvidenceCommandResult = { stdout: string; stderr: string }
export type EvidenceRunner = (
  command: 'git' | 'gh' | 'acli',
  args: string[],
  options: { cwd: string; timeout: number; maxBuffer: number },
) => Promise<EvidenceCommandResult>

export type PrepareEvidenceOptions = {
  args?: string[]
  cwd?: string
  journalDir?: string
  now?: Date
  timeZone?: string
  runner?: EvidenceRunner
}

export type PrepareArguments = { date: string | null; offline: boolean; help: boolean; view: 'full' | 'decision' }

export type JournalDecisionViewV1 = {
  version: 1
  view: 'decision'
  source: { file: string; date: string; label: string; sha256: string }
  selection: JournalEvidencePacketV1['selection']
  observedAt: string
  tasks: Array<{
    id: string
    section: string
    sectionTruncated: boolean
    originalSectionLength: number
    outcome: string
    outcomeTruncated: boolean
    originalOutcomeLength: number
    repo?: string
    checkbox: 'checked' | 'unchecked'
    status: 'complete' | 'open'
    context?: { text: string; truncated: boolean; originalTextLength: number }
    nextAction?: {
      text: string; truncated: boolean; originalTextLength: number; section?: string
      context?: { text: string; truncated: boolean; originalTextLength: number }
    }
    followUpOf?: string
    activityDate: string
    notes: Array<{ text: string; date?: string; dateSource: 'explicit-note-date' | 'containing-journal-entry'; truncated: boolean; originalTextLength: number }>
    notesOmitted: number
  }>
  git: {
    status: 'available' | 'unavailable'
    trackedChanges: number
    untrackedChanges: number
    staged: boolean
    unstaged: boolean
    conflicts: number | null
    taskChanges: JournalEvidencePacketV1['git']['taskChanges']
    truncated: boolean
    omittedBytes?: number
    omittedTaskChanges?: number
  }
  externalEvidence: Array<{
    source: string
    route: string
    key: string
    observedAt: string
    status: string
    reason?: string
    observation: Record<string, unknown> | 'unknown'
  }>
  counts: {
    tasks: number
    taskTextTruncated: number
    sectionTruncated: number
    taskNotesTruncated: number
    omittedTaskNotes: number
    contextTruncated: number
    nextActionTruncated: number
    nextActionContextTruncated: number
    gitTaskChanges: number
    omittedGitTaskChanges: number
    externalEvidence: number
    unavailableExternalEvidence: number
    skippedExternalEvidence: number
  }
}

const validDate = (value: string): boolean => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const parsed = new Date(`${value}T00:00:00Z`)
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
}

export const parsePrepareArguments = (args: string[]): PrepareArguments => {
  let date: string | null = null
  let offline = false
  let help = false
  let view: 'full' | 'decision' = 'full'
  let viewSet = false
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index]
    if (flag === '--help' && !help) { help = true; continue }
    if (flag === '--offline' && !offline) { offline = true; continue }
    if (flag === '--view') {
      const value = args[index + 1]
      if (viewSet || (value !== 'full' && value !== 'decision')) {
        throw new Error('--view must be full or decision and may be supplied once.')
      }
      view = value
      viewSet = true
      index += 1
      continue
    }
    if (flag === '--date') {
      const value = args[index + 1]
      if (date !== null || !value || value.startsWith('--') || !validDate(value)) {
        throw new Error(`Invalid or duplicate --date value: ${value ?? ''}`)
      }
      date = value
      index += 1
      continue
    }
    throw new Error(`Unknown or duplicate argument: ${flag}. Usage: journal:prepare [--date YYYY-MM-DD] [--offline] [--view full|decision] [--help]`)
  }
  return { date, offline, help, view }
}

const defaultRunner: EvidenceRunner = async (command, args, options) => {
  const result = await execFile(command, args, {
    cwd: options.cwd,
    timeout: options.timeout,
    maxBuffer: options.maxBuffer,
    encoding: 'utf8',
    shell: false,
  })
  return { stdout: result.stdout, stderr: result.stderr }
}

const runRead = async (
  runner: EvidenceRunner,
  command: 'git' | 'gh' | 'acli',
  args: string[],
  cwd: string,
): Promise<EvidenceCommandResult> => runner(command, args, {
  cwd,
  timeout: COMMAND_TIMEOUT_MS,
  maxBuffer: COMMAND_MAX_BUFFER,
})

const dateFromDraftName = (name: string): string | null => {
  const match = name.match(/^(\d{4}-\d{2}-\d{2})\.draft\.md$/)
  return match && validDate(match[1]) ? match[1] : null
}

const isWithin = (parent: string, child: string): boolean => {
  const relative = path.relative(parent, child)
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))
}

const canonicalJournalDir = async (cwd: string, journalDir: string): Promise<string> => {
  if (!isWithin(cwd, journalDir)) throw new Error('Journal directory resolves outside the project; refusing to read it.')
  let cursor = cwd
  for (const component of path.relative(cwd, journalDir).split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, component)
    let metadata: Awaited<ReturnType<typeof fs.lstat>>
    try { metadata = await fs.lstat(cursor) } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return journalDir
      throw error
    }
    if (metadata.isSymbolicLink()) throw new Error('Journal directory path contains a symlink; refusing to read it.')
    if (!metadata.isDirectory()) throw new Error('Journal directory path contains a non-directory; refusing to read it.')
  }
  return fs.realpath(journalDir)
}

const canonicalDraftPath = async (journalDir: string, filePath: string): Promise<string> => {
  const metadata = await fs.lstat(filePath)
  if (metadata.isSymbolicLink()) throw new Error('Selected journal entry is a symlink; refusing to read it.')
  if (!metadata.isFile()) throw new Error('Selected journal entry is not a regular file; refusing to read it.')
  const [realJournalDir, realFile] = await Promise.all([fs.realpath(journalDir), fs.realpath(filePath)])
  if (!isWithin(realJournalDir, realFile)) throw new Error('Selected journal entry resolves outside content/journal; refusing to read it.')
  return realFile
}

const selectDraft = async (
  journalDir: string,
  requestedDate: string | null,
  localToday: string,
): Promise<{ date: string; filePath: string; fallbackReason: 'none' | 'today-draft-missing' }> => {
  let names: string[]
  try { names = await fs.readdir(journalDir) } catch { names = [] }
  const drafts = names.map((name) => ({ name, date: dateFromDraftName(name) }))
    .filter((entry): entry is { name: string; date: string } => entry.date !== null)
  if (requestedDate) {
    const exact = drafts.find((entry) => entry.date === requestedDate)
    if (!exact) throw new Error(`No journal draft found for ${requestedDate} in ${journalDir}.`)
    return { date: exact.date, filePath: path.join(journalDir, exact.name), fallbackReason: 'none' }
  }
  const today = drafts.find((entry) => entry.date === localToday)
  if (today) return { date: today.date, filePath: path.join(journalDir, today.name), fallbackReason: 'none' }
  const priorDrafts = drafts.filter((entry) => entry.date <= localToday).sort((a, b) => a.date.localeCompare(b.date))
  const fallback = priorDrafts[priorDrafts.length - 1]
  if (!fallback) throw new Error(`No journal draft found for ${localToday} or any earlier date in ${journalDir}.`)
  return { date: fallback.date, filePath: path.join(journalDir, fallback.name), fallbackReason: 'today-draft-missing' }
}

const ticketReferences = (text: string): { tickets: string[]; unsupportedRanges: string[] } => {
  const tickets = new Set<string>()
  const unsupportedRanges: string[] = []
  const rangePattern = /\b([A-Z][A-Z0-9]+)-(\d+)\s*(?:\.\.|–|—|through\b|to\b|-)\s*(?:([A-Z][A-Z0-9]+)-)?(\d+)\b/gi
  const consumed: Array<[number, number]> = []
  for (const match of text.matchAll(rangePattern)) {
    const start = Number(match[2])
    const end = Number(match[4])
    consumed.push([match.index, match.index + match[0].length])
    const endPrefix = match[3]?.toUpperCase()
    if (
      (endPrefix && match[1].toUpperCase() !== endPrefix) ||
      !Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
      end < start || end - start + 1 > MAX_RANGE_SIZE
    ) {
      unsupportedRanges.push(match[0].slice(0, 80))
      continue
    }
    for (let id = start; id <= end; id += 1) tickets.add(`${match[1].toUpperCase()}-${id}`)
  }
  for (const match of text.matchAll(/\b([A-Z][A-Z0-9]+-\d+)\b/g)) {
    if (consumed.some(([start, end]) => match.index >= start && match.index < end)) continue
    tickets.add(match[1].toUpperCase())
  }
  return { tickets: [...tickets], unsupportedRanges }
}

const validPullRequestUrl = (candidate: string): string | null => {
  try {
    const url = new URL(candidate)
    if (url.protocol !== 'https:' || url.hostname !== 'github.com' || url.port || url.username || url.password) return null
    if (url.search || url.hash) return null
    const match = url.pathname.match(/^\/([A-Za-z0-9_.-]{1,100})\/([A-Za-z0-9_.-]{1,100})\/pull\/(\d+)\/?$/)
    return match ? `https://github.com/${match[1]}/${match[2]}/pull/${match[3]}` : null
  } catch { return null }
}

const bounded = (value: unknown, max = MAX_TITLE_LENGTH): string =>
  typeof value === 'string' ? value.replace(/[\r\n\t]+/g, ' ').trim().slice(0, max) : ''

const safeStatus = (value: unknown): string | null => typeof value === 'string' ? bounded(value, 80) : null
const owns = (record: Record<string, unknown>, key: string): boolean => Object.prototype.hasOwnProperty.call(record, key)
const stringTruncated = (value: string, max: number): boolean => value.length > max

const taskLinks = (tasks: JournalTask[], frontmatter: string) => {
  const metadata = openTaskMetadata(frontmatter)
  const unsupportedRanges: Array<{ taskId: string; range: string }> = []
  const links = tasks.map((task): JournalLink => {
    const meta = metadata.get(task.id)
    const text = `${task.text}\n${meta?.ticket ?? ''}\n${meta?.pr_url ?? ''}\n${task.session_id ?? ''}\n${meta?.session_id ?? ''}`
    const parsedTickets = ticketReferences(text)
    for (const range of parsedTickets.unsupportedRanges) unsupportedRanges.push({ taskId: task.id, range })
    const pullRequests = new Set<string>()
    for (const candidate of text.match(/https:\/\/[^\s<>"')]+/gi) ?? []) {
      const valid = validPullRequestUrl(candidate.replace(/[.,;:]+$/, ''))
      if (valid) pullRequests.add(valid)
    }
    const sessionIds = new Set(text.match(/\bses_[A-Za-z0-9_-]+\b/g) ?? [])
    return {
      taskId: task.id,
      tickets: parsedTickets.tickets,
      pullRequests: [...pullRequests],
      sessionIds: [...sessionIds],
    }
  })
  return { links, unsupportedRanges }
}

const parseJson = (stdout: string): unknown => JSON.parse(stdout)

const unavailableReason = (error: unknown): 'command-failed' | 'timeout' => {
  const code = (error as NodeJS.ErrnoException)?.code
  return code === 'ETIMEDOUT' || code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? 'timeout' : 'command-failed'
}

const boundedMap = async <T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> => {
  const output = new Array<R>(items.length)
  let next = 0
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = next++
      if (index >= items.length) return
      output[index] = await fn(items[index])
    }
  }))
  return output
}

const resultForPullRequest = async (
  url: string,
  observedAt: string,
  offline: boolean,
  runner: EvidenceRunner,
  cwd: string,
): Promise<JournalRouteResult<NonNullable<JournalEvidencePacketV1['evidence']['pullRequests'][number]['data']>>> => {
  const base = { source: 'gh' as const, route: 'gh pr view', key: url, observedAt }
  if (offline) return { ...base, status: 'skipped', reason: 'offline' }
  try {
    const result = await runRead(runner, 'gh', [
      'pr', 'view', url, '--json', 'title,url,state,isDraft,headRefOid,reviewDecision,statusCheckRollup,reviews',
    ], cwd)
    const raw = parseJson(result.stdout) as Record<string, unknown>
    if (
      !raw || typeof raw !== 'object' || Array.isArray(raw) ||
      typeof raw.title !== 'string' || !raw.title.trim() ||
      typeof raw.url !== 'string' || validPullRequestUrl(raw.url) !== url ||
      typeof raw.state !== 'string' || !raw.state.trim() || raw.state.length > 80 ||
      typeof raw.isDraft !== 'boolean' ||
      typeof raw.headRefOid !== 'string' || !raw.headRefOid.trim() || raw.headRefOid.length > 80 ||
      (owns(raw, 'reviewDecision') && raw.reviewDecision !== null && (typeof raw.reviewDecision !== 'string' || raw.reviewDecision.length > 80)) ||
      !Array.isArray(raw.statusCheckRollup) || !Array.isArray(raw.reviews)
    ) return { ...base, status: 'unavailable', reason: 'invalid-response' }
    const allChecks: Array<{ name: string; status: string; conclusion: string | null; conclusionReported: boolean }> = []
    for (const value of raw.statusCheckRollup) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return { ...base, status: 'unavailable', reason: 'invalid-response' }
      const check = value as Record<string, unknown>
      const name = typeof check.name === 'string' ? check.name : check.context
      const status = typeof check.status === 'string' ? check.status : check.state
      if (
        typeof name !== 'string' || !name.trim() || typeof status !== 'string' || !status.trim() ||
        (owns(check, 'conclusion') && check.conclusion !== null && typeof check.conclusion !== 'string')
      ) return { ...base, status: 'unavailable', reason: 'invalid-response' }
      allChecks.push({
        name,
        status,
        conclusion: typeof check.conclusion === 'string' ? check.conclusion : null,
        conclusionReported: owns(check, 'conclusion'),
      })
    }
    const allReviews: Array<{ author: string; state: string; submittedAt: string | null }> = []
    for (const value of raw.reviews) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return { ...base, status: 'unavailable', reason: 'invalid-response' }
      const review = value as Record<string, unknown>
      const author = review.author && typeof review.author === 'object' && !Array.isArray(review.author)
        ? (review.author as Record<string, unknown>).login
        : undefined
      if (
        typeof author !== 'string' || !author.trim() || typeof review.state !== 'string' || !review.state.trim() ||
        !owns(review, 'submittedAt') ||
        (review.submittedAt !== null && (typeof review.submittedAt !== 'string' || Number.isNaN(Date.parse(review.submittedAt))))
      ) return { ...base, status: 'unavailable', reason: 'invalid-response' }
      allReviews.push({ author, state: review.state, submittedAt: review.submittedAt as string | null })
    }
    allReviews.sort((a, b) => {
      const timeA = a.submittedAt ? Date.parse(a.submittedAt) : Number.NEGATIVE_INFINITY
      const timeB = b.submittedAt ? Date.parse(b.submittedAt) : Number.NEGATIVE_INFINITY
      return timeB - timeA
    })
    const checks = allChecks.slice(0, MAX_CHECKS)
    const reviews = allReviews.slice(0, MAX_REVIEWS)
    const checkTruncatedFieldCount = checks.reduce((count, check) =>
      count + Number(stringTruncated(check.name, 100)) + Number(stringTruncated(check.status, 80)) + Number(check.conclusion !== null && stringTruncated(check.conclusion, 80)), 0)
    const reviewTruncatedFieldCount = reviews.reduce((count, review) =>
      count + Number(stringTruncated(review.author, 100)) + Number(stringTruncated(review.state, 80)) + Number(review.submittedAt !== null && stringTruncated(review.submittedAt, 80)), 0)
    const title = raw.title
    return {
      ...base,
      status: 'available',
      data: {
        title: bounded(title),
        titleTruncated: stringTruncated(title, MAX_TITLE_LENGTH),
        originalTitleLength: title.length,
        url: bounded(raw.url, 500),
        state: bounded(raw.state, 80),
        isDraft: raw.isDraft,
        headRefOid: bounded(raw.headRefOid, 80),
        reviewDecision: safeStatus(raw.reviewDecision),
        statusCheckRollup: {
          items: checks.map((check) => ({
            name: bounded(check.name, 100),
            status: bounded(check.status, 80),
            conclusion: safeStatus(check.conclusion),
            conclusionReported: check.conclusionReported,
          })),
          totalCount: allChecks.length,
          omittedCount: allChecks.length - checks.length,
          truncatedFieldCount: checkTruncatedFieldCount,
        },
        reviews: {
          items: reviews.map((review) => ({ author: bounded(review.author, 100), state: bounded(review.state, 80), submittedAt: safeStatus(review.submittedAt) })),
          totalCount: allReviews.length,
          omittedCount: allReviews.length - reviews.length,
          truncatedFieldCount: reviewTruncatedFieldCount,
        },
      },
    }
  } catch (error) {
    return { ...base, status: 'unavailable', reason: error instanceof SyntaxError ? 'invalid-json' : unavailableReason(error) }
  }
}

const resultForTicket = async (
  key: string,
  observedAt: string,
  offline: boolean,
  runner: EvidenceRunner,
  cwd: string,
): Promise<JournalRouteResult<{
  summary: string
  summaryTruncated: boolean
  originalSummaryLength: number
  status: string
  updated: string
}>> => {
  const base = { source: 'acli' as const, route: 'acli jira workitem view', key, observedAt }
  if (offline) return { ...base, status: 'skipped', reason: 'offline' }
  try {
    const result = await runRead(runner, 'acli', [
      'jira', 'workitem', 'view', key, '--fields', 'summary,status,updated', '--json',
    ], cwd)
    const parsed = parseJson(result.stdout)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ...base, status: 'unavailable', reason: 'invalid-response' }
    const raw = parsed as Record<string, unknown>
    const fieldValue = owns(raw, 'fields') ? raw.fields : raw
    if (!fieldValue || typeof fieldValue !== 'object' || Array.isArray(fieldValue)) return { ...base, status: 'unavailable', reason: 'invalid-response' }
    const fields = fieldValue as Record<string, unknown>
    const statusValue = fields.status
    if (statusValue && typeof statusValue === 'object' && Array.isArray(statusValue)) {
      return { ...base, status: 'unavailable', reason: 'invalid-response' }
    }
    const status = statusValue && typeof statusValue === 'object'
      ? (statusValue as Record<string, unknown>).name
      : statusValue
    const summary = fields.summary
    const updated = fields.updated
    if (
      typeof summary !== 'string' || !summary.trim() ||
      typeof status !== 'string' || !status.trim() || status.length > 80 ||
      typeof updated !== 'string' || !updated.trim() || updated.length > 80 || Number.isNaN(Date.parse(updated))
    ) {
      return { ...base, status: 'unavailable', reason: 'invalid-response' }
    }
    return {
      ...base,
      status: 'available',
      data: {
        summary: bounded(summary),
        summaryTruncated: stringTruncated(summary, MAX_TITLE_LENGTH),
        originalSummaryLength: summary.length,
        status: bounded(status),
        updated: bounded(updated, 80),
      },
    }
  } catch (error) {
    return { ...base, status: 'unavailable', reason: error instanceof SyntaxError ? 'invalid-json' : unavailableReason(error) }
  }
}

const collectGitFacts = async (
  runner: EvidenceRunner,
  cwd: string,
  selectedFile: string,
  tasks: JournalTask[],
  observedAt: string,
): Promise<JournalEvidencePacketV1['git'] & { conflicts: number }> => {
  try {
    const [statusResult, diffResult, cachedResult] = await Promise.all([
      runRead(runner, 'git', ['--no-optional-locks', 'status', '--porcelain=v1', '--untracked-files=all', '--', selectedFile], cwd),
      runRead(runner, 'git', ['--no-optional-locks', 'diff', '--no-ext-diff', '--no-textconv', '--unified=0', '--', selectedFile], cwd),
      runRead(runner, 'git', ['--no-optional-locks', 'diff', '--cached', '--no-ext-diff', '--no-textconv', '--unified=0', '--', selectedFile], cwd),
    ])
    const statusLines = statusResult.stdout.split(/\r?\n/).filter(Boolean)
    let trackedChanges = 0
    let untrackedChanges = 0
    let conflicts = 0
    for (const line of statusLines) {
      const code = line.slice(0, 2)
      if (code === '??') untrackedChanges += 1
      else trackedChanges += 1
      if (/[U]/.test(code) || ['AA', 'DD'].includes(code)) conflicts += 1
    }
    const diff = [diffResult.stdout, cachedResult.stdout].filter(Boolean).join('\n')
    const taskChanges: JournalEvidencePacketV1['git']['taskChanges'] = []
    let taskChangesSeen = 0
    for (const line of diff.split(/\r?\n/)) {
      if (!/^[+-]\s*[-*+]\s+\[[ xX]\]\s+/.test(line)) continue
      taskChangesSeen += 1
      if (taskChanges.length < MAX_DIFF_TASKS) {
        const taskText = line.slice(1).replace(/^\s*[-*+]\s+\[[ xX]\]\s+/, '').replace(/<!--.*?-->/g, '').trim()
        taskChanges.push({
          kind: line.startsWith('+') ? 'added' : 'removed',
          text: bounded(taskText, MAX_TASK_LENGTH),
          textTruncated: stringTruncated(taskText, MAX_TASK_LENGTH),
          originalTextLength: taskText.length,
        })
      }
    }
    const selectedUntracked = statusLines.some((line) => line.slice(0, 2) === '??' && line.slice(3).trim() === selectedFile)
    if (selectedUntracked) {
      for (const task of tasks) {
        taskChangesSeen += 1
        if (taskChanges.length < MAX_DIFF_TASKS) {
          const taskText = `${task.completed ? '[x]' : '[ ]'} ${task.text}`
          taskChanges.push({
            kind: 'added',
            text: bounded(taskText, MAX_TASK_LENGTH),
            textTruncated: stringTruncated(taskText, MAX_TASK_LENGTH),
            originalTextLength: taskText.length,
          })
        }
      }
    }
    const size = Buffer.byteLength(diff, 'utf8')
    const truncatedTaskTextCount = taskChanges.filter((change) => change.textTruncated).length
    return {
      source: 'git',
      observedAt,
      routes: {
        status: 'git --no-optional-locks status --porcelain=v1 --untracked-files=all -- <selected-file>',
        unstagedDiff: 'git --no-optional-locks diff --no-ext-diff --no-textconv --unified=0 -- <selected-file>',
        stagedDiff: 'git --no-optional-locks diff --cached --no-ext-diff --no-textconv --unified=0 -- <selected-file>',
      },
      status: 'available',
      trackedChanges,
      untrackedChanges,
      stagedChanges: cachedResult.stdout.length > 0,
      unstagedChanges: diffResult.stdout.length > 0,
      conflicts,
      taskChanges,
      diff: {
        hasChanges: size > 0 || trackedChanges > 0 || untrackedChanges > 0,
        staged: cachedResult.stdout.length > 0,
        unstaged: diffResult.stdout.length > 0,
        truncated: size > MAX_DIFF_BYTES || taskChangesSeen > MAX_DIFF_TASKS || truncatedTaskTextCount > 0,
        ...(size > MAX_DIFF_BYTES ? { omittedBytes: size - MAX_DIFF_BYTES } : {}),
        ...(taskChangesSeen > MAX_DIFF_TASKS ? { omittedTaskChanges: taskChangesSeen - MAX_DIFF_TASKS } : {}),
        ...(truncatedTaskTextCount > 0 ? { truncatedTaskTextCount } : {}),
      },
    }
  } catch {
    return {
      source: 'git',
      observedAt,
      routes: {
        status: 'git --no-optional-locks status --porcelain=v1 --untracked-files=all -- <selected-file>',
        unstagedDiff: 'git --no-optional-locks diff --no-ext-diff --no-textconv --unified=0 -- <selected-file>',
        stagedDiff: 'git --no-optional-locks diff --cached --no-ext-diff --no-textconv --unified=0 -- <selected-file>',
      },
      status: 'unavailable',
      trackedChanges: 0,
      untrackedChanges: 0,
      stagedChanges: false,
      unstagedChanges: false,
      conflicts: 0,
      taskChanges: [],
      diff: { hasChanges: false, staged: false, unstaged: false, truncated: false },
    }
  }
}

const recommendationsFor = (
  tasks: JournalTask[],
  links: JournalLink[],
  prs: JournalEvidencePacketV1['evidence']['pullRequests'],
  tickets: JournalEvidencePacketV1['evidence']['tickets'],
): JournalEvidencePacketV1['recommendations'] => {
  const recommendations: JournalEvidencePacketV1['recommendations'] = []
  const prByUrl = new Map(prs.map((item) => [item.key, item]))
  const ticketByKey = new Map(tickets.map((item) => [item.key, item]))
  const linksByTask = new Map(links.map((link) => [link.taskId, link]))
  for (const task of tasks) {
    if (task.completed) continue
    const text = task.text.toLowerCase()
    const taskLinks = linksByTask.get(task.id)
    for (const ticket of taskLinks?.tickets ?? []) {
      const linkedTicket = ticketByKey.get(ticket)
      if (linkedTicket?.status === 'available' && linkedTicket.data?.status.toLowerCase() === 'done') {
        recommendations.push({ kind: 'ticket-status-may-be-stale', taskId: task.id, text: `Linked ticket ${ticket} is Done while this journal task remains open; verify before changing the checkbox.` })
      }
      if (
        linkedTicket?.status === 'available' && linkedTicket.data?.status.toLowerCase() === 'open' &&
        /\b(implement(?:ation|ing|ed)?|build(?:ing)?|develop(?:ment|ing|ed)?)\b/i.test(task.text)
      ) {
        recommendations.push({
          kind: 'implementation-intent-status-review',
          taskId: task.id,
          text: `Heuristic only: this open journal task uses implementation wording while Jira reports ${ticket} as Open. Consider verifying whether the status should reflect active work; no Jira transition was made.`,
        })
      }
    }
    for (const url of taskLinks?.pullRequests ?? []) {
      const pr = prByUrl.get(url)
      if (pr?.status === 'available' && pr.data?.state.toLowerCase() === 'closed' && /\b(open|waiting|pending|review|merge)\b/.test(text)) {
        recommendations.push({ kind: 'pr-status-may-be-stale', taskId: task.id, text: `Linked PR ${url} is closed while task wording indicates pending work; verify the journal task.` })
      }
    }
  }
  return recommendations
}

const prepareJournalEvidenceDetailed = async (options: PrepareEvidenceOptions = {}): Promise<{ packet: JournalEvidencePacketV1; gitConflicts: number }> => {
  const started = Date.now()
  const args = parsePrepareArguments(options.args ?? [])
  if (args.help) throw new Error('HELP_REQUESTED')
  const now = options.now ?? new Date()
  const observedAt = now.toISOString()
  const localToday = journalDate(now, options.timeZone ?? 'America/Toronto')
  const cwd = await fs.realpath(path.resolve(options.cwd ?? process.cwd()))
  assertJournalBacklogTransactionClear(cwd)
  const journalDir = await canonicalJournalDir(cwd, path.resolve(options.journalDir ?? path.join(cwd, 'content', 'journal')))
  const selected = await selectDraft(journalDir, args.date, localToday)
  const selectedPath = await canonicalDraftPath(journalDir, selected.filePath)
  const originalBytes = await fs.readFile(selectedPath)
  const original = originalBytes.toString('utf8')
  const { frontmatter, body } = splitJournal(original)
  const parsedTasks = body.trim() ? parseJournalTasks(body, selected.date).tasks : []
  const taskMetadata = readTaskMetadata(frontmatter, selected.date)
  const tasks = parsedTasks.flatMap((task) => {
    const metadata = taskMetadata.get(task.id) ?? [...taskMetadata.values()].find((entry) => entry.section === task.section && entry.text === task.text)
    if (metadata?.status === 'on-hold') {
      if (task.completed) throw new Error(`On-hold task ${task.id} cannot have a checked checkbox.`)
      return []
    }
    return [{
      ...task,
      ...(metadata?.context ? { context: metadata.context } : {}),
      ...(metadata?.next_action ? { next_action: metadata.next_action } : {}),
      ...(metadata?.follow_up_of ? { follow_up_of: metadata.follow_up_of } : {}),
      ...(metadata?.repo ? { repo: metadata.repo } : {}),
      updates: mergeTaskProgressUpdates(metadata?.updates, task.updates),
    }]
  })
  const { links, unsupportedRanges } = taskLinks(tasks, frontmatter)
  const runner = options.runner ?? defaultRunner
  const relativeSelectedFile = path.relative(cwd, selectedPath)
  const uniquePrUrls = [...new Set(links.flatMap((link) => link.pullRequests))]
  const uniqueTicketKeys = [...new Set(links.flatMap((link) => link.tickets))]
  const readRequests = [
    ...uniquePrUrls.map((key) => ({ kind: 'pr' as const, key })),
    ...uniqueTicketKeys.map((key) => ({ kind: 'ticket' as const, key })),
  ]
  const externalReadsPromise = boundedMap(readRequests.slice(0, MAX_UNIQUE_READS), MAX_CONCURRENT_READS, async (request) => request.kind === 'pr'
    ? { kind: 'pr' as const, result: await resultForPullRequest(request.key, observedAt, args.offline, runner, cwd) }
    : { kind: 'ticket' as const, result: await resultForTicket(request.key, observedAt, args.offline, runner, cwd) })
  const [gitFacts, collectedExternalReads] = await Promise.all([
    collectGitFacts(runner, cwd, relativeSelectedFile, tasks, observedAt),
    externalReadsPromise,
  ])
  const skippedByLimit = readRequests.slice(MAX_UNIQUE_READS).map((request) => request.kind === 'pr'
    ? {
        kind: 'pr' as const,
        result: { source: 'gh' as const, route: 'gh pr view', key: request.key, observedAt, status: 'skipped' as const, reason: 'read-limit' as const },
      }
    : {
        kind: 'ticket' as const,
        result: { source: 'acli' as const, route: 'acli jira workitem view', key: request.key, observedAt, status: 'skipped' as const, reason: 'read-limit' as const },
      })
  const externalReads = [...collectedExternalReads, ...skippedByLimit]
  const pullRequests = externalReads.filter((read) => read.kind === 'pr').map((read) => read.result)
  const tickets = externalReads.filter((read) => read.kind === 'ticket').map((read) => read.result)
  const sessions = [...new Set(links.flatMap((link) => link.sessionIds))].map((key): JournalRouteResult<never> => ({
    source: 'mcp', route: 'session MCP is not available to this local CLI; no session service was queried', key,
    observedAt, status: 'unavailable', reason: 'mcp-unavailable',
  }))
  const recommendations = recommendationsFor(tasks, links, pullRequests, tickets)
  for (const unsupported of unsupportedRanges) {
    recommendations.push({
      kind: 'unsupported-ticket-range',
      taskId: unsupported.taskId,
      text: `Ticket range “${unsupported.range}” was not expanded; ranges must be ascending, use one prefix, and contain at most ${MAX_RANGE_SIZE} tickets.`,
    })
  }
  const uniquePullRequests = new Set(links.flatMap((link) => link.pullRequests)).size
  const uniqueTickets = new Set(links.flatMap((link) => link.tickets)).size
  const attemptedPullRequestReads = args.offline ? 0 : Math.min(uniquePrUrls.length, MAX_UNIQUE_READS)
  const attemptedTicketReads = args.offline
    ? 0
    : Math.min(uniqueTicketKeys.length, Math.max(0, MAX_UNIQUE_READS - uniquePrUrls.length))
  const allPrRefs = links.reduce((sum, link) => sum + link.pullRequests.length, 0)
  const allTicketRefs = links.reduce((sum, link) => sum + link.tickets.length, 0)
  const { conflicts: gitConflicts, ...git } = gitFacts
  const packet: JournalEvidencePacketV1 = {
    version: 1,
    source: {
      file: relativeSelectedFile,
      date: selected.date,
      sha256: createHash('sha256').update(originalBytes).digest('hex'),
    },
    selection: {
      requestedDate: args.date,
      localToday,
      selectedDate: selected.date,
      fallbackReason: selected.fallbackReason,
    },
    observedAt,
    tasks: tasks.map((task) => ({
      id: task.id,
      section: bounded(task.section, 100),
      sectionTruncated: stringTruncated(task.section, 100),
      originalSectionLength: task.section.length,
      text: bounded(task.text, MAX_TASK_LENGTH),
      textTruncated: stringTruncated(task.text, MAX_TASK_LENGTH),
      originalTextLength: task.text.length,
      completed: task.completed,
      ...(task.repo ? { repo: task.repo } : {}),
      ...(task.context ? { context: {
        text: bounded(task.context, MAX_PROGRESS_TEXT), truncated: stringTruncated(task.context, MAX_PROGRESS_TEXT),
        originalTextLength: task.context.length,
      } } : {}),
      ...(task.next_action ? { nextAction: {
        text: bounded(task.next_action.text, MAX_PROGRESS_TEXT), truncated: stringTruncated(task.next_action.text, MAX_PROGRESS_TEXT),
        originalTextLength: task.next_action.text.length,
        ...(task.next_action.section ? { section: bounded(task.next_action.section, 100) } : {}),
        ...(task.next_action.context ? { context: {
          text: bounded(task.next_action.context, MAX_PROGRESS_TEXT), truncated: stringTruncated(task.next_action.context, MAX_PROGRESS_TEXT),
          originalTextLength: task.next_action.context.length,
        } } : {}),
      } } : {}),
      ...(task.follow_up_of ? { followUpOf: task.follow_up_of } : {}),
      activityDate: selected.date,
      progressUpdates: (task.updates ?? []).slice(0, MAX_PROGRESS_UPDATES).map((update) => ({
        ...update,
        text: bounded(update.text, MAX_PROGRESS_TEXT),
        truncated: stringTruncated(update.text, MAX_PROGRESS_TEXT),
        originalTextLength: update.text.length,
      })),
      progressOmitted: Math.max(0, (task.updates?.length ?? 0) - MAX_PROGRESS_UPDATES),
    })),
    links,
    git,
    evidence: {
      pullRequests,
      tickets,
      sessions,
      slack: {
        source: 'slack',
        route: 'not requested; Slack data is not read',
        observedAt,
        status: 'unavailable',
        reason: 'not-requested',
      },
    },
    recommendations,
    stats: {
      uniquePullRequestReads: attemptedPullRequestReads,
      uniqueTicketReads: attemptedTicketReads,
      deduplicatedPullRequestReferences: allPrRefs - uniquePullRequests,
      deduplicatedTicketReferences: allTicketRefs - uniqueTickets,
      durationMs: Math.max(0, Date.now() - started),
    },
  }
  return { packet, gitConflicts }
}

export const prepareJournalEvidence = async (options: PrepareEvidenceOptions = {}): Promise<JournalEvidencePacketV1> =>
  (await prepareJournalEvidenceDetailed(options)).packet

const summarizePullRequest = (result: JournalEvidencePacketV1['evidence']['pullRequests'][number]): JournalDecisionViewV1['externalEvidence'][number] => {
  if (result.status !== 'available' || !result.data) return {
    source: result.source, route: result.route, key: result.key, observedAt: result.observedAt,
    status: result.status, ...(result.reason ? { reason: result.reason } : {}), observation: 'unknown',
  }
  const data = result.data
  const checks = data.statusCheckRollup.items
  const checkSummary = checks.reduce<Record<string, number>>((summary, check) => {
    const key = `${check.status}/${check.conclusion ?? 'unknown'}`
    summary[key] = (summary[key] ?? 0) + 1
    return summary
  }, {})
  const latestReview = data.reviews.items.reduce((latest, review) => {
    if (!review.submittedAt) return latest
    if (!latest?.submittedAt || Date.parse(review.submittedAt) > Date.parse(latest.submittedAt)) return review
    return latest
  }, undefined as (typeof data.reviews.items)[number] | undefined)
  return {
    source: result.source, route: result.route, key: result.key, observedAt: result.observedAt,
    status: result.status,
    observation: {
      title: data.title,
      titleTruncated: data.titleTruncated,
      originalTitleLength: data.originalTitleLength,
      state: data.state,
      draft: data.isDraft,
      headRefOid: data.headRefOid,
      reviewDecision: data.reviewDecision ? data.reviewDecision : 'unknown',
      checks: {
        total: data.statusCheckRollup.totalCount,
        observed: data.statusCheckRollup.items.length,
        omitted: data.statusCheckRollup.omittedCount,
        truncatedFieldCount: data.statusCheckRollup.truncatedFieldCount,
        byStatus: checkSummary,
      },
      reviews: {
        total: data.reviews.totalCount,
        observed: data.reviews.items.length,
        omitted: data.reviews.omittedCount,
        truncatedFieldCount: data.reviews.truncatedFieldCount,
        latestObserved: latestReview ? { state: latestReview.state, submittedAt: latestReview.submittedAt } : 'unknown',
        latestObservedScope: 'retained reviews only; omitted reviews are excluded',
      },
    },
  }
}

const summarizeExternal = (packet: JournalEvidencePacketV1): JournalDecisionViewV1['externalEvidence'] => [
  ...packet.evidence.pullRequests.map(summarizePullRequest),
  ...packet.evidence.tickets.map((result): JournalDecisionViewV1['externalEvidence'][number] => ({
    source: result.source, route: result.route, key: result.key, observedAt: result.observedAt,
    status: result.status, ...(result.reason ? { reason: result.reason } : {}),
    observation: result.status === 'available' && result.data
      ? {
          summary: result.data.summary,
          summaryTruncated: result.data.summaryTruncated,
          originalSummaryLength: result.data.originalSummaryLength,
          status: result.data.status,
          updated: result.data.updated,
        }
      : 'unknown',
  })),
  ...packet.evidence.sessions.map((result): JournalDecisionViewV1['externalEvidence'][number] => ({
    source: result.source, route: result.route, key: result.key, observedAt: result.observedAt,
    status: result.status, ...(result.reason ? { reason: result.reason } : {}), observation: 'unknown',
  })),
  {
    source: packet.evidence.slack.source,
    route: packet.evidence.slack.route,
    key: 'slack',
    observedAt: packet.evidence.slack.observedAt,
    status: packet.evidence.slack.status,
    reason: packet.evidence.slack.reason,
    observation: 'unknown',
  },
]

export const toJournalDecisionView = (packet: JournalEvidencePacketV1, conflicts?: number): JournalDecisionViewV1 => {
  const externalEvidence = summarizeExternal(packet)
  const omittedGitTaskChanges = packet.git.diff.omittedTaskChanges ?? 0
  return {
    version: 1,
    view: 'decision',
    source: {
      ...packet.source,
      label: packet.selection.requestedDate
        ? 'requested journal draft'
        : packet.selection.fallbackReason === 'today-draft-missing' ? 'latest available draft (today draft missing)' : 'today draft',
    },
    selection: packet.selection,
    observedAt: packet.observedAt,
    tasks: packet.tasks.map((task) => ({
      id: task.id,
      section: task.section,
      sectionTruncated: task.sectionTruncated,
      originalSectionLength: task.originalSectionLength,
      outcome: task.text,
      outcomeTruncated: task.textTruncated,
      originalOutcomeLength: task.originalTextLength,
      ...(task.repo ? { repo: task.repo } : {}),
      checkbox: task.completed ? 'checked' : 'unchecked',
      status: task.completed ? 'complete' : 'open',
      ...(task.context ? { context: task.context } : {}),
      ...(task.nextAction ? { nextAction: task.nextAction } : {}),
      ...(task.followUpOf ? { followUpOf: task.followUpOf } : {}),
      activityDate: task.activityDate,
      notes: task.progressUpdates.map((update) => ({
        text: update.text,
        ...(update.date ? { date: update.date } : {}),
        dateSource: update.date ? 'explicit-note-date' as const : 'containing-journal-entry' as const,
        truncated: update.truncated,
        originalTextLength: update.originalTextLength,
      })),
      notesOmitted: task.progressOmitted,
    })),
    git: {
      status: packet.git.status,
      trackedChanges: packet.git.trackedChanges,
      untrackedChanges: packet.git.untrackedChanges,
      staged: packet.git.stagedChanges,
      unstaged: packet.git.unstagedChanges,
      conflicts: conflicts ?? null,
      taskChanges: packet.git.taskChanges,
      truncated: packet.git.diff.truncated,
      ...(packet.git.diff.omittedBytes ? { omittedBytes: packet.git.diff.omittedBytes } : {}),
      ...(omittedGitTaskChanges ? { omittedTaskChanges: omittedGitTaskChanges } : {}),
    },
    externalEvidence,
    counts: {
      tasks: packet.tasks.length,
      taskTextTruncated: packet.tasks.filter((task) => task.textTruncated).length,
      sectionTruncated: packet.tasks.filter((task) => task.sectionTruncated).length,
      taskNotesTruncated: packet.tasks.reduce((count, task) => count + task.progressUpdates.filter((update) => update.truncated).length, 0),
      omittedTaskNotes: packet.tasks.reduce((count, task) => count + task.progressOmitted, 0),
      contextTruncated: packet.tasks.filter((task) => Boolean(task.context?.truncated)).length,
      nextActionTruncated: packet.tasks.filter((task) => Boolean(task.nextAction?.truncated)).length,
      nextActionContextTruncated: packet.tasks.filter((task) => Boolean(task.nextAction?.context?.truncated)).length,
      gitTaskChanges: packet.git.taskChanges.length,
      omittedGitTaskChanges,
      externalEvidence: externalEvidence.length,
      unavailableExternalEvidence: externalEvidence.filter((item) => item.status === 'unavailable').length,
      skippedExternalEvidence: externalEvidence.filter((item) => item.status === 'skipped').length,
    },
  }
}

export const prepareJournalEvidenceCli = async (
  args = process.argv.slice(2),
  options: Omit<PrepareEvidenceOptions, 'args'> = {},
): Promise<void> => {
  let parsed: PrepareArguments
  try { parsed = parsePrepareArguments(args) } catch (error) { throw error }
  if (parsed.help) {
    console.log('Usage: journal:prepare [--date YYYY-MM-DD] [--offline] [--view full|decision] [--help]\nRead-only: emits a bounded JSON evidence packet; it does not write files.')
    return
  }
  const { packet, gitConflicts } = await prepareJournalEvidenceDetailed({ ...options, args })
  console.log(JSON.stringify(parsed.view === 'decision' ? toJournalDecisionView(packet, gitConflicts) : packet, null, 2))
}
