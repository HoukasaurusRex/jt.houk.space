import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { createHash } from 'node:crypto'
import { journalDate } from './journal-date.ts'
import { mergeTaskProgressUpdates, readTaskMetadata, type TaskProgressUpdate } from './journal-tasks.ts'
import { splitJournal, parseJournalTasks } from './format-journal-core.ts'
import type { EvidenceRunner } from './journal-evidence.ts'

const COMMAND_TIMEOUT_MS = 8_000
const COMMAND_MAX_BUFFER = 256 * 1024
const MAX_CONCURRENCY = 4
const SEARCH_PAGE_SIZE = 25
const MAX_SEARCH_ITEMS = 100
const MAX_TICKET_KEYS = 100
const MAX_CANDIDATE_TEXT = 180
const MAX_PR_URLS = 50
const DEFAULT_LIMIT = 10
const MAX_LIMIT = 25
const TICKET_KEY = /^[A-Z][A-Z0-9]+-\d+$/

export type MorningArguments = {
  morning: true
  offline: boolean
  ticketsOnly: boolean
  date: string | null
  limit: number
  detail: string | null
  tickets: string[]
  help: boolean
}

export type MorningOptions = {
  args?: string[]
  cwd?: string
  journalDir?: string
  now?: Date
  runner?: EvidenceRunner
}

type EvidenceStatus = 'available' | 'unavailable' | 'partial' | 'skipped'
export type MorningCoverage = {
  status: EvidenceStatus
  reason?: string
  observed: number
  omitted?: number
  omittedIsLowerBound?: boolean
  incompleteResults?: boolean | null
  totalCount?: number
  capReached?: boolean
  metadataUnavailable?: number
  duplicateItems?: number
}
type GithubIdentity = { status: 'available' | 'unavailable' | 'skipped'; reason?: string; login: string | null }

export type MorningSource = { file: string; date: string; sha256: string; taskId?: string }
export type MorningMetadata = { ticket?: string; jiraUrl?: string; pullRequests?: string[]; prAuthor?: string; sessionId?: string }
export type MorningProgressUpdate = TaskProgressUpdate & { textLength: number; truncated: boolean }

export type MorningCheckEvidence = {
  items: Array<{ name: string; status: string; conclusion: string | null }>
  observed: number
  total: number
  failed: number
  byStatus: Record<string, number>
  byConclusion: Record<string, number>
  sampled: boolean
}
export type MorningReviewEvidence = {
  items: Array<{ author: string; state: string; submittedAt: string | null }>
  observed: number
  sampled: boolean
}
export type MorningReviewSummary =
  | { status: 'available'; checks: MorningCheckEvidence; reviews: MorningReviewEvidence; rereviewSignal: 'own-prior-review-on-different-commit' | 'own-prior-review-on-current-commit' | 'no-own-prior-review-observed' }
  | { status: 'partial'; checks: MorningCheckEvidence; reviews: MorningReviewEvidence; rereviewSignal: 'own-prior-review-on-different-commit' | 'own-prior-review-on-current-commit' | 'no-own-prior-review-observed'; reason: 'check-runs-sampled' | 'reviews-sampled' | 'checks-and-reviews-sampled' }
  | { status: 'unavailable'; reason: string }
  | { status: 'skipped'; reason: string }

export type MorningCandidateCurrent = {
  url: string
  state: string
  isDraft: boolean
  headRefOid: string
  checksAndReviews: MorningReviewSummary
}

export type MorningPacketCandidate = {
  id: string
  kind: 'carry' | 'today' | 'review-request' | 'reconciliation-only'
  category: string | null
  categorySource: 'journal-heading' | 'prior-metadata' | 'not-a-journal-heading'
  summary: string
  textLength: number
  truncated: boolean
  selectable: boolean
  selectionReason?: string
  source?: MorningSource
  metadata?: MorningMetadata
  updates?: MorningProgressUpdate[]
  updatesOmitted?: number
  updatesTruncated?: number
  current?: MorningCandidateCurrent
}

export type MorningTicket = { key: string; summary: string; status: string }
export type MorningLocalCoverage = {
  todayDraft: 'available' | 'missing' | 'invalid' | 'skipped'
  latestCompleted: 'available' | 'missing' | 'invalid' | 'skipped'
  latestCompletedDate: string | null
  reason?: string
}
export type MorningGithubCoverage = {
  status: EvidenceStatus
  reason?: string
  login: string | null
  search: MorningCoverage
  searchPages: number
  searchItems: number
  currentPullRequestMetadataReads: number
  shortlistedReviewEvidenceReads: number
  shortlistedReviewEvidenceUnavailable: number
  linkedPullRequestStates: number
  linkedPullRequestUnavailable: number
  linkedPullRequestsOmitted: number
  detailIdFormat?: string
}
export type MorningJiraCoverage = {
  status: EvidenceStatus
  reason?: string
  requested: number
  omitted: number
  omittedIsLowerBound: boolean
  returned: number
  notReturned: number
  unsupportedRanges: number
}
export type MorningCoverageSet = {
  local: MorningLocalCoverage
  github: MorningGithubCoverage
  jira: MorningJiraCoverage
  slack: { status: 'not-requested'; reason: 'not-requested' }
}
export type MorningRequestBudget = {
  githubUser: number
  githubSearchPages: number
  githubCurrentPullRequestMetadata: number
  githubShortlistedChecksAndReviews: number
  jiraBatchSearch: number
  concurrencyLimit: number
  timeoutMs: number
}
export type MorningPullRequestDetail =
  | {
      type: 'pull-request'
      status: 'available'
      id: string
      text: string
      url: string
      state: string
      isDraft: boolean
      headRefOid: string
      requestedReviewer: boolean
      category: null
      categorySource: 'not-a-journal-heading'
      checksAndReviews: MorningReviewSummary
      tickets: string[]
    }
  | { type: 'pull-request'; status: 'unavailable'; id: string; reason: string; url: string; tickets: string[] }
  | { type: 'pull-request'; status: 'skipped'; id: string; reason: string; url: string; tickets: string[] }
type PullRequestDetailWithoutTickets =
  | {
      type: 'pull-request'; status: 'available'; id: string; text: string; url: string; state: string;
      isDraft: boolean; headRefOid: string; requestedReviewer: boolean; category: null;
      categorySource: 'not-a-journal-heading'; checksAndReviews: MorningReviewSummary
    }
  | { type: 'pull-request'; status: 'unavailable'; id: string; reason: string; url: string }
  | { type: 'pull-request'; status: 'skipped'; id: string; reason: string; url: string }
export type MorningDetail =
  | {
      type: 'local'
      status: 'available'
      id: string
      text: string
      category: string | null
         categorySource: MorningPacketCandidate['categorySource']
         selectable: boolean
      selectionReason?: string
       source: MorningSource | null
       metadata: MorningMetadata | null
       updates: TaskProgressUpdate[]
       tickets: string[]
    }
  | {
      type: 'candidate-not-found'
      status: 'unavailable'
      id: string
      reason: 'candidate-not-found'
      tickets: string[]
    }
  | MorningPullRequestDetail

type MorningPacketBase = {
  version: 1
  mode: 'morning'
  date: string
  observedAt: string
  candidates: MorningPacketCandidate[]
  counts: {
    local: number
    reviewRequests: number
    linkedPullRequests: number
    tickets: number
    shown: number
    omitted: number
    omittedLocal: number
    omittedReviewRequests: number
  }
  coverage: MorningCoverageSet
  evidence: { tickets: MorningTicket[]; linkedPullRequests: Array<{ url: string; current: PullRequestCurrent }> }
  freshness: { localDraftDate?: string | null; latestCompletedDate?: string | null; externalEvidenceObservedAt?: string }
  requestBudget: MorningRequestBudget
  suppliedTickets?: string[]
  stats: { durationMs: number }
}
export type MorningOverviewPacket = MorningPacketBase & { view: 'overview' }
export type MorningDetailPacket = MorningPacketBase & { view: 'detail'; detail: MorningDetail | null }
export type MorningTicketsOnlyPacket = MorningPacketBase & { view: 'tickets-only' }
export type MorningPacket = MorningOverviewPacket | MorningDetailPacket | MorningTicketsOnlyPacket

type Candidate = {
  id: string
  kind: 'carry' | 'today' | 'review-request' | 'reconciliation-only'
  category: string | null
  categorySource: MorningPacketCandidate['categorySource']
  text: string
  selectable: boolean
  selectionReason?: string
  source?: MorningSource
  metadata?: MorningMetadata
  updates?: TaskProgressUpdate[]
  current?: MorningCandidateCurrent
}
type Coverage = MorningCoverage

const MAX_PROGRESS_UPDATES = 5
const MAX_PROGRESS_TEXT = 180

const validDate = (value: string): boolean => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const parsed = new Date(`${value}T00:00:00Z`)
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
}

export const parseMorningArguments = (args: string[]): MorningArguments => {
  let offline = false
  let ticketsOnly = false
  let date: string | null = null
  let limit = DEFAULT_LIMIT
  let detail: string | null = null
  let help = false
  const tickets: string[] = []
  const seen = new Set<string>()
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index]
    if (flag === '--morning' && !seen.has(flag)) { seen.add(flag); continue }
    if (flag === '--offline' && !seen.has(flag)) { seen.add(flag); offline = true; continue }
    if (flag === '--tickets-only' && !seen.has(flag)) { seen.add(flag); ticketsOnly = true; continue }
    if (flag === '--help' && !seen.has(flag)) { seen.add(flag); help = true; continue }
    if (flag === '--date' || flag === '--limit' || flag === '--detail' || flag === '--ticket') {
      const value = args[index + 1]
      if (!value || value.startsWith('--')) throw new Error(`Missing value for ${flag}.`)
      if (flag !== '--ticket' && seen.has(flag)) throw new Error(`${flag} may only be specified once.`)
      seen.add(flag)
      index += 1
      if (flag === '--date') {
        if (!validDate(value)) throw new Error(`Invalid --date value: ${value}`)
        date = value
      } else if (flag === '--limit') {
        if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > MAX_LIMIT) {
          throw new Error(`--limit must be an integer from 1 to ${MAX_LIMIT}.`)
        }
        limit = Number(value)
      } else if (flag === '--detail') {
        if (!/^[A-Za-z0-9:_~.-]{1,120}$/.test(value)) throw new Error('Invalid --detail candidate ID.')
        detail = value
      } else {
        const key = value.toUpperCase()
        if (!TICKET_KEY.test(key)) throw new Error(`Invalid --ticket key: ${value}`)
        tickets.push(key)
      }
      continue
    }
    throw new Error(`Unknown or duplicate argument: ${flag}. Usage: journal:prepare --morning [--offline] [--date YYYY-MM-DD] [--limit N] [--detail CANDIDATE_ID] [--ticket KEY] [--tickets-only]`)
  }
  if (!seen.has('--morning')) throw new Error('Morning mode requires --morning.')
  if (ticketsOnly && !tickets.length) throw new Error('--tickets-only requires at least one --ticket KEY.')
  if (ticketsOnly && detail) throw new Error('--tickets-only cannot be combined with --detail.')
  const uniqueTickets = [...new Set(tickets)]
  if (uniqueTickets.length > MAX_TICKET_KEYS) throw new Error(`At most ${MAX_TICKET_KEYS} unique --ticket values are supported.`)
  return { morning: true, offline, ticketsOnly, date, limit, detail, tickets: uniqueTickets, help }
}

const hash = (value: string): string => createHash('sha256').update(value).digest('hex')
const compactText = (value: string): string => value.replace(/[\r\n\t]+/g, ' ').trim()
const bounded = (value: unknown, max: number): string => typeof value === 'string' ? compactText(value).slice(0, max) : ''
const isObject = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const parseJson = (stdout: string): unknown => JSON.parse(stdout)

const defaultRunner: EvidenceRunner = async (command, args, options) => {
  const { execFile } = await import('node:child_process')
  const { promisify } = await import('node:util')
  const run = promisify(execFile)
  const result = await run(command, args, {
    cwd: options.cwd, timeout: options.timeout, maxBuffer: options.maxBuffer,
    encoding: 'utf8', shell: false,
  })
  return { stdout: result.stdout, stderr: result.stderr }
}

const runRead = (runner: EvidenceRunner, command: 'git' | 'gh' | 'acli', args: string[], cwd: string) =>
  runner(command, args, { cwd, timeout: COMMAND_TIMEOUT_MS, maxBuffer: COMMAND_MAX_BUFFER })

const limitRunnerConcurrency = (runner: EvidenceRunner, limit: number): EvidenceRunner => {
  let active = 0
  const waiters: Array<() => void> = []
  return async (command, args, options) => {
    if (active >= limit) await new Promise<void>((resolve) => waiters.push(resolve))
    active += 1
    try { return await runner(command, args, options) }
    finally {
      active -= 1
      waiters.shift()?.()
    }
  }
}

const reasonFor = (error: unknown): string => {
  const code = (error as NodeJS.ErrnoException)?.code
  if (code === 'ETIMEDOUT' || code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return 'timeout'
  return 'command-failed'
}

const mapConcurrent = async <T, R>(items: T[], fn: (item: T) => Promise<R>): Promise<R[]> => {
  const output = new Array<R>(items.length)
  let next = 0
  await Promise.all(Array.from({ length: Math.min(MAX_CONCURRENCY, items.length) }, async () => {
    while (true) {
      const index = next++
      if (index >= items.length) return
      output[index] = await fn(items[index])
    }
  }))
  return output
}

const readJournalFile = async (filePath: string, journalDir: string): Promise<string | null> => {
  try {
    const stat = await fs.lstat(filePath)
    if (!stat.isFile() || stat.isSymbolicLink()) return null
    const [realRoot, realFile] = await Promise.all([fs.realpath(journalDir), fs.realpath(filePath)])
    const relative = path.relative(realRoot, realFile)
    if (relative.startsWith('..') || path.isAbsolute(relative)) return null
    return await fs.readFile(realFile, 'utf8')
  } catch { return null }
}

const isWithin = (parent: string, child: string): boolean => {
  const relative = path.relative(parent, child)
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))
}

const canonicalJournalDir = async (cwd: string, requestedDir: string): Promise<string> => {
  if (!isWithin(cwd, requestedDir)) throw new Error('Journal directory resolves outside the project; refusing to read it.')
  const components = path.relative(cwd, requestedDir).split(path.sep).filter(Boolean)
  let cursor = cwd
  for (let index = 0; index < components.length; index += 1) {
    cursor = path.join(cursor, components[index])
    let metadata: Awaited<ReturnType<typeof fs.lstat>>
    try { metadata = await fs.lstat(cursor) } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return path.join(cursor, ...components.slice(index + 1))
      throw error
    }
    if (metadata.isSymbolicLink()) throw new Error('Journal directory path contains a symlink; refusing to read it.')
    if (!metadata.isDirectory()) throw new Error('Journal directory path contains a non-directory; refusing to read it.')
  }
  return fs.realpath(requestedDir)
}

type LocalRead = {
  candidates: Candidate[]
  completedTaskIds: string[]
  completedFingerprints: string[]
  status: 'available' | 'missing' | 'invalid'
  file?: string
  date?: string
  sha256?: string
}

const localCandidates = async (
  journalDir: string,
  cwd: string,
  file: string,
  date: string,
  kind: 'today' | 'carry',
): Promise<LocalRead> => {
  const fullPath = path.join(journalDir, file)
  const raw = await readJournalFile(fullPath, journalDir)
  if (raw === null) return { candidates: [], completedTaskIds: [], completedFingerprints: [], status: 'missing' }
  const digest = hash(raw)
  try {
    const { frontmatter, body } = splitJournal(raw)
    const parsed = body.trim() ? parseJournalTasks(body, date) : { tasks: [] }
    const metadata = readTaskMetadata(frontmatter, date)
    const byId = new Map(parsed.tasks.map((task) => [task.id, task]))
    const completedTasks = parsed.tasks.filter((task) => task.completed)
    const completedTaskIds = completedTasks.map((task) => task.id)
    const completedFingerprints = completedTasks.map((task) => hash(`${task.section}\n${task.text}`))
    const tasks: Candidate[] = []
    for (const task of parsed.tasks) {
      if (task.completed) continue
      const meta = metadata.get(task.id) ?? [...metadata.values()].find((entry) => entry.text === task.text && entry.section === task.section)
      const taskId = meta?.id ?? task.id
      const updates = mergeTaskProgressUpdates(meta?.updates, task.updates)
      const hasWriterId = /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(taskId)
      tasks.push({
        id: `local-${hash(taskId).slice(0, 16)}`,
        kind: hasWriterId ? kind : 'reconciliation-only',
        category: task.section,
        categorySource: 'journal-heading',
        text: task.text,
        updates,
        selectable: hasWriterId,
        ...(!hasWriterId ? { selectionReason: 'task-id-not-writer-safe' } : {}),
        source: { file: path.relative(cwd, fullPath), date, sha256: digest, taskId },
        ...(meta ? { metadata: {
          ...(meta.ticket ? { ticket: meta.ticket } : {}),
          ...(meta.jira_url ? { jiraUrl: meta.jira_url } : {}),
          ...(meta.pr_url ? { pullRequests: [meta.pr_url] } : {}),
          ...(meta.pr_author ? { prAuthor: meta.pr_author } : {}),
          ...(meta.session_id ? { sessionId: meta.session_id } : {}),
        } } : {}),
      })
    }
    for (const meta of metadata.values()) {
      if (!meta.id || !meta.text.trim()) continue
      const matchingTask = byId.get(meta.id) ?? parsed.tasks.find((task) => task.text === meta.text && task.section === meta.section)
      if (matchingTask) {
        if (matchingTask.completed) {
          if (!completedTaskIds.includes(meta.id)) completedTaskIds.push(meta.id)
          const fingerprint = hash(`${matchingTask.section}\n${matchingTask.text}`)
          if (!completedFingerprints.includes(fingerprint)) completedFingerprints.push(fingerprint)
        }
        continue
      }
      if (meta.status === 'completed') {
        if (!completedTaskIds.includes(meta.id)) completedTaskIds.push(meta.id)
        const fingerprint = hash(`${meta.section}\n${meta.text}`)
        if (!completedFingerprints.includes(fingerprint)) completedFingerprints.push(fingerprint)
        continue
      }
      const hasWriterId = /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(meta.id)
      const updates = mergeTaskProgressUpdates(meta.updates)
      tasks.push({
        id: `local-${hash(meta.id).slice(0, 16)}`,
        kind: hasWriterId ? kind : 'reconciliation-only',
        category: meta.section || 'Projects',
        categorySource: 'prior-metadata',
        text: meta.text,
        updates,
        selectable: hasWriterId,
        ...(!hasWriterId ? { selectionReason: 'task-id-not-writer-safe' } : {}),
        source: { file: path.relative(cwd, fullPath), date, sha256: digest, taskId: meta.id },
        metadata: {
          ...(meta.ticket ? { ticket: meta.ticket } : {}),
          ...(meta.jira_url ? { jiraUrl: meta.jira_url } : {}),
          ...(meta.pr_url ? { pullRequests: [meta.pr_url] } : {}),
          ...(meta.pr_author ? { prAuthor: meta.pr_author } : {}),
          ...(meta.session_id ? { sessionId: meta.session_id } : {}),
        },
      })
    }
    return { candidates: tasks, completedTaskIds, completedFingerprints, status: 'available', file: path.relative(cwd, fullPath), date, sha256: digest }
  } catch {
    return { candidates: [], completedTaskIds: [], completedFingerprints: [], status: 'invalid', file: path.relative(cwd, fullPath), date, sha256: digest }
  }
}

const ticketKeysFrom = (text: string): string[] => {
  const tickets = new Set<string>()
  const consumed: Array<[number, number]> = []
  const range = /\b([A-Z][A-Z0-9]+)-(\d+)\s*(?:\.\.|–|—|through\b|to\b|-)\s*(?:([A-Z][A-Z0-9]+)-)?(\d+)\b/gi
  for (const match of text.matchAll(range)) {
    consumed.push([match.index, match.index + match[0].length])
    const start = Number(match[2])
    const end = Number(match[4])
    const prefix = match[1].toUpperCase()
    if ((match[3] && match[3].toUpperCase() !== prefix) || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start || end - start >= 50) continue
    for (let number = start; number <= end; number += 1) tickets.add(`${prefix}-${number}`)
  }
  for (const match of text.matchAll(/\b([A-Z][A-Z0-9]+-\d+)\b/g)) {
    if (!consumed.some(([start, end]) => match.index >= start && match.index < end)) tickets.add(match[1].toUpperCase())
  }
  return [...tickets]
}

const validPrUrl = (value: string): { url: string; owner: string; repo: string; number: string } | null => {
  try {
    const url = new URL(value)
    const match = url.pathname.match(/^\/([A-Za-z0-9_.-]{1,100})\/([A-Za-z0-9_.-]{1,100})\/pull\/(\d+)\/?$/)
    if (url.protocol !== 'https:' || url.hostname !== 'github.com' || url.port || url.username || url.password || url.search || url.hash || !match) return null
    return { url: `https://github.com/${match[1]}/${match[2]}/pull/${match[3]}`, owner: match[1], repo: match[2], number: match[3] }
  } catch { return null }
}

type GithubItem = { owner: string; repo: string; number: string; url: string; title: string }
type PullRequestCurrent =
  | {
      status: 'available'
      title: string
      state: string
      isDraft: boolean
      headRefOid: string
      requestedReviewers: string[]
      requestedTeams: number
    }
  | { status: 'unavailable'; reason: string }
type PullRequestCurrentRequest = { item: GithubItem; result: Extract<PullRequestCurrent, { status: 'available' }> }

const prCandidateId = (item: Pick<GithubItem, 'owner' | 'repo' | 'number'>): string =>
  `pr~${item.owner}~${item.repo}~${item.number}`

const prFromCandidateId = (id: string): GithubItem | null => {
  const match = id.match(/^pr~([A-Za-z0-9_.-]{1,100})~([A-Za-z0-9_.-]{1,100})~(\d+)$/)
  if (!match) return null
  const [owner, repo, number] = [match[1], match[2], match[3]]
  return { owner, repo, number, url: `https://github.com/${owner}/${repo}/pull/${number}`, title: '' }
}

const githubRequest = async (runner: EvidenceRunner, cwd: string, args: string[]) => runRead(runner, 'gh', args, cwd)

const pullRequestCurrent = async (runner: EvidenceRunner, cwd: string, item: GithubItem): Promise<PullRequestCurrent> => {
  try {
    const response = await githubRequest(runner, cwd, [
      'api', `repos/${item.owner}/${item.repo}/pulls/${item.number}`,
      '--jq', '{title, state, draft, head: {sha: .head.sha}, requested_reviewers: [.requested_reviewers[].login], requested_teams: [.requested_teams[].slug]}',
    ])
    const data = parseJson(response.stdout)
    if (
      !isObject(data) || typeof data.title !== 'string' || !data.title.trim() ||
      typeof data.state !== 'string' || typeof data.draft !== 'boolean' || !isObject(data.head) ||
      typeof data.head.sha !== 'string' || !/^[a-f0-9]{40,64}$/i.test(data.head.sha)
    ) {
      return { status: 'unavailable' as const, reason: 'invalid-response' }
    }
    const reviewers = Array.isArray(data.requested_reviewers)
      ? data.requested_reviewers.flatMap((entry) => typeof entry === 'string' ? [entry] : isObject(entry) && typeof entry.login === 'string' ? [entry.login] : [])
      : []
    return {
      status: 'available' as const,
      title: data.title,
      state: bounded(data.state, 30),
      isDraft: data.draft,
      headRefOid: bounded(data.head.sha, 80),
      requestedReviewers: reviewers,
      requestedTeams: Array.isArray(data.requested_teams) ? data.requested_teams.length : 0,
    }
  } catch (error) { return { status: 'unavailable' as const, reason: reasonFor(error) } }
}

const pullRequestReviewEvidence = async (runner: EvidenceRunner, cwd: string, item: GithubItem, head: string, login: string): Promise<MorningReviewSummary> => {
  try {
    const [checksResult, reviewsResult] = await Promise.all([
      githubRequest(runner, cwd, ['api', `repos/${item.owner}/${item.repo}/commits/${head}/check-runs?per_page=30`, '--jq', '{total_count, check_runs: [.check_runs[] | {name, status, conclusion}]}']),
      githubRequest(runner, cwd, ['api', `repos/${item.owner}/${item.repo}/pulls/${item.number}/reviews?per_page=100`, '--jq', '[.[] | {user: .user.login, state, submitted_at, commit_id}]']),
    ])
    const checksRaw = parseJson(checksResult.stdout)
    const reviewsRaw = parseJson(reviewsResult.stdout)
    if (!isObject(checksRaw) || !Array.isArray(checksRaw.check_runs) || !Array.isArray(reviewsRaw)) return { status: 'unavailable' as const, reason: 'invalid-response' }
    const allChecks = checksRaw.check_runs.filter(isObject).map((check) => ({
      name: bounded(check.name, 60), status: bounded(check.status, 24), conclusion: typeof check.conclusion === 'string' ? bounded(check.conclusion, 24) : null,
    }))
    const byConclusion: Record<string, number> = {}
    const byStatus: Record<string, number> = {}
    for (const check of allChecks) {
      byStatus[check.status || 'unknown'] = (byStatus[check.status || 'unknown'] ?? 0) + 1
      const conclusion = (check.conclusion ?? 'none').toLowerCase()
      byConclusion[conclusion] = (byConclusion[conclusion] ?? 0) + 1
    }
    const failedChecks = allChecks.filter((check) => check.conclusion !== null && !['success', 'neutral', 'skipped'].includes(check.conclusion.toLowerCase())).length
    const totalChecks = typeof checksRaw.total_count === 'number' && Number.isSafeInteger(checksRaw.total_count) ? checksRaw.total_count : allChecks.length
    const checks = allChecks.slice(0, 3)
    const allReviews = reviewsRaw.filter(isObject).map((review) => {
      const user = typeof review.user === 'string' ? review.user : isObject(review.user) ? review.user.login : undefined
      return {
        author: bounded(user, 40), state: bounded(review.state, 24), submittedAt: typeof review.submitted_at === 'string' ? bounded(review.submitted_at, 30) : null,
        commitId: typeof review.commit_id === 'string' ? review.commit_id : null,
      }
    }).filter((review) => review.author && review.state)
    const ownReviews = allReviews.filter((review) => review.author.toLowerCase() === login.toLowerCase() && review.commitId !== null)
    const reviews = allReviews.slice(-3).reverse()
    const rereviewSignal: Extract<MorningReviewSummary, { status: 'available' }>['rereviewSignal'] = ownReviews.some((review) => review.commitId !== head)
      ? 'own-prior-review-on-different-commit'
      : ownReviews.length ? 'own-prior-review-on-current-commit' : 'no-own-prior-review-observed'
    const checksSampled = allChecks.length < totalChecks || checks.length < allChecks.length
    const reviewsSampled = reviewsRaw.length >= 100 || reviews.length < allReviews.length
    const reason = checksSampled && reviewsSampled ? 'checks-and-reviews-sampled' as const
      : checksSampled ? 'check-runs-sampled' as const
        : reviewsSampled ? 'reviews-sampled' as const : undefined
    const evidence = {
      checks: { items: checks, observed: allChecks.length, total: totalChecks, failed: failedChecks, byStatus, byConclusion, sampled: checksSampled },
      reviews: { items: reviews.map(({ author, state, submittedAt }) => ({ author, state, submittedAt })), observed: reviewsRaw.length, sampled: reviewsSampled },
      rereviewSignal,
      // A rereview signal is evidence only and does not imply readiness.
    }
    return reason ? { status: 'partial', ...evidence, reason } : { status: 'available', ...evidence }
  } catch (error) { return { status: 'unavailable' as const, reason: reasonFor(error) } }
}

const currentPullRequestCandidates = async (
  runner: EvidenceRunner,
  cwd: string,
  login: string,
  limit: number,
): Promise<{
  candidates: Candidate[]
  coverage: Coverage
  detailReads: number
  searchPages: number
  searchItems: number
  searchTotalCount: number | null
  incompleteResults: boolean | null
  duplicateSearchItems: number
  metadataReads: number
  currentByUrl: Map<string, Awaited<ReturnType<typeof pullRequestCurrent>>>
}> => {
  const searchItems: GithubItem[] = []
  const seenUrls = new Set<string>()
  let duplicateSearchItems = 0
  let searchTotalCount: number | null = null
  let incompleteResults: boolean | null = null
  let pages = 0
  let failed = false
  for (let page = 1; page <= Math.ceil(MAX_SEARCH_ITEMS / SEARCH_PAGE_SIZE); page += 1) {
    try {
      const response = await githubRequest(runner, cwd, [
        'api', '-X', 'GET', 'search/issues', '-f', `q=is:pr is:open review-requested:${login}`,
        '-f', `per_page=${SEARCH_PAGE_SIZE}`, '-f', `page=${page}`, '-f', 'sort=updated', '-f', 'order=desc',
        '--jq', '{total_count, incomplete_results, items: [.items[] | {html_url, title}]}',
      ])
      const parsed = parseJson(response.stdout)
      if (!isObject(parsed) || !Array.isArray(parsed.items)) { failed = true; break }
      if (typeof parsed.total_count === 'number' && Number.isSafeInteger(parsed.total_count)) searchTotalCount = parsed.total_count
      if (typeof parsed.incomplete_results === 'boolean') incompleteResults = parsed.incomplete_results
      pages += 1
      for (const value of parsed.items) {
        if (!isObject(value) || typeof value.html_url !== 'string' || typeof value.title !== 'string') continue
        const pr = validPrUrl(value.html_url)
        if (!pr) continue
        if (seenUrls.has(pr.url)) { duplicateSearchItems += 1; continue }
        seenUrls.add(pr.url)
        if (searchItems.length < MAX_SEARCH_ITEMS) searchItems.push({ ...pr, title: value.title })
      }
      if (parsed.items.length < SEARCH_PAGE_SIZE || searchItems.length >= MAX_SEARCH_ITEMS) break
    } catch { failed = true; break }
  }
  const current = await mapConcurrent(searchItems, async (item) => ({ item, result: await pullRequestCurrent(runner, cwd, item) }))
  const currentRequests = current.filter((entry): entry is PullRequestCurrentRequest =>
    entry.result.status === 'available' && entry.result.state.toLowerCase() === 'open' &&
    entry.result.requestedReviewers.some((reviewer) => reviewer.toLowerCase() === login.toLowerCase()))
  const shortlist = currentRequests.slice(0, limit)
  const evidenced = await mapConcurrent(shortlist, async ({ item, result }) => ({ item, result, evidence: await pullRequestReviewEvidence(runner, cwd, item, result.headRefOid, login) }))
  const evidenceByUrl = new Map(evidenced.map(({ item, evidence }) => [item.url, evidence]))
  const candidates = currentRequests.map(({ item, result }): Candidate => ({
    id: prCandidateId(item),
    kind: 'review-request',
    category: null,
    categorySource: 'not-a-journal-heading',
    text: result.title,
    selectable: true,
    current: {
      url: item.url, state: result.state, isDraft: result.isDraft, headRefOid: result.headRefOid,
      checksAndReviews: evidenceByUrl.get(item.url) ?? { status: 'skipped', reason: 'not-shortlisted' },
    },
  }))
  const capReached = searchItems.length >= MAX_SEARCH_ITEMS
  const hasMore = capReached || (searchTotalCount !== null && searchTotalCount > searchItems.length)
  const metadataFailures = current.filter(({ result }) => result.status !== 'available').length
  const searchMetadataMissing = searchTotalCount === null || incompleteResults === null
  const partial = failed || hasMore || metadataFailures > 0 || incompleteResults === true || searchMetadataMissing
  const status: EvidenceStatus = partial ? (currentRequests.length || searchItems.length ? 'partial' : 'unavailable') : 'available'
  const currentByUrl = new Map(current.map(({ item, result }) => [item.url, result]))
  return {
    candidates,
    coverage: {
      status,
      ...(failed ? { reason: 'search-failed' } : incompleteResults ? { reason: 'github-search-incomplete' } : searchMetadataMissing ? { reason: 'search-coverage-unreported' } : metadataFailures ? { reason: 'current-metadata-unavailable' } : hasMore ? { reason: 'search-cap-or-additional-results' } : {}),
      observed: currentRequests.length,
      ...(hasMore ? { omitted: searchTotalCount === null ? 1 : Math.max(0, searchTotalCount - searchItems.length), omittedIsLowerBound: capReached || searchTotalCount === null } : {}),
      incompleteResults,
      ...(searchTotalCount !== null ? { totalCount: searchTotalCount } : {}),
      capReached,
      metadataUnavailable: metadataFailures,
    },
    detailReads: shortlist.length,
    searchPages: pages,
    searchItems: searchItems.length,
    searchTotalCount,
    incompleteResults,
    duplicateSearchItems,
    metadataReads: current.length,
    currentByUrl,
  }
}

type TicketEvidenceResult =
  | { status: 'available' | 'partial'; items: MorningTicket[]; observed: number; omitted?: number; notReturned?: number }
  | { status: 'unavailable'; reason: string; items: MorningTicket[]; observed: 0 }
  | { status: 'skipped'; reason: string; items: MorningTicket[]; observed: number }

const batchTickets = async (runner: EvidenceRunner, cwd: string, keys: string[]): Promise<TicketEvidenceResult> => {
  if (!keys.length) return { status: 'available', items: [], observed: 0 }
  const requested = keys.slice(0, MAX_TICKET_KEYS)
  try {
    const response = await runRead(runner, 'acli', [
      'jira', 'workitem', 'search', '--jql', `key in (${requested.join(',')})`, '--fields', 'key,summary,status', '--limit', String(requested.length), '--json',
    ], cwd)
    const parsed = parseJson(response.stdout)
    const entries = Array.isArray(parsed) ? parsed : isObject(parsed) && Array.isArray(parsed.issues) ? parsed.issues : null
    if (!entries) return { status: 'unavailable', reason: 'invalid-response', items: [], observed: 0 }
    const requestedSet = new Set(requested)
    const items = entries.flatMap((value) => {
      if (!isObject(value)) return []
      const fields = isObject(value.fields) ? value.fields : value
      const key = typeof value.key === 'string' ? value.key.toUpperCase() : ''
      const statusValue = fields.status
      const statusName = isObject(statusValue) ? statusValue.name : statusValue
      if (!TICKET_KEY.test(key) || !requestedSet.has(key) || typeof fields.summary !== 'string' || typeof statusName !== 'string') return []
      return [{ key, summary: bounded(fields.summary, 160), status: bounded(statusName, 50) } satisfies MorningTicket]
    })
    const uniqueItems = [...new Map(items.map((item) => [item.key, item])).values()]
    const notReturned = Math.max(0, requested.length - uniqueItems.length)
    const partial = keys.length > MAX_TICKET_KEYS || notReturned > 0
    return {
      status: partial ? 'partial' : 'available',
      items: uniqueItems,
      observed: uniqueItems.length,
      ...(keys.length > MAX_TICKET_KEYS ? { omitted: keys.length - MAX_TICKET_KEYS } : {}),
      ...(notReturned > 0 ? { notReturned } : {}),
    }
  } catch (error) { return { status: 'unavailable', reason: reasonFor(error), items: [], observed: 0 } }
}

const collectGithub = async (runner: EvidenceRunner, cwd: string): Promise<GithubIdentity> => {
  try {
    const response = await githubRequest(runner, cwd, ['api', 'user', '--jq', '.login'])
    const raw = response.stdout.trim()
    let parsed: unknown = null
    try { parsed = parseJson(raw) } catch { /* gh --jq .login emits unquoted raw text */ }
    const login = typeof parsed === 'string' ? parsed : isObject(parsed) ? parsed.login : raw
    if (typeof login !== 'string' || !/^[A-Za-z0-9-]{1,39}$/.test(login)) {
      return { status: 'unavailable' as const, reason: 'invalid-response', login: null }
    }
    return { status: 'available' as const, login }
  } catch (error) { return { status: 'unavailable' as const, reason: reasonFor(error), login: null } }
}

const selectCandidates = (local: Candidate[], reviews: Candidate[], limit: number): Candidate[] => {
  if (limit === 1) return reviews.length ? [reviews[0]] : local.slice(0, 1)
  const reviewSlots = Math.min(reviews.length, Math.max(1, Math.floor(limit / 2)))
  const localSlots = Math.min(local.length, limit - reviewSlots)
  const selected = [...local.slice(0, localSlots), ...reviews.slice(0, reviewSlots)]
  const remaining = [...local.slice(localSlots), ...reviews.slice(reviewSlots)]
  for (const item of remaining) {
    if (selected.length >= limit) break
    selected.push(item)
  }
  return selected
}

const localSourcesForDate = async (cwd: string, journalDir: string, date: string) => {
  const names = await fs.readdir(journalDir).catch(() => [] as string[])
  const previousDates = names.filter((name) => /^\d{4}-\d{2}-\d{2}\.md$/.test(name))
    .map((name) => name.slice(0, 10)).filter((entry) => validDate(entry) && entry < date).sort()
  const previousDate = previousDates.length ? previousDates[previousDates.length - 1] : undefined
  const [today, previous] = await Promise.all([
    localCandidates(journalDir, cwd, `${date}.draft.md`, date, 'today'),
    previousDate
      ? localCandidates(journalDir, cwd, `${previousDate}.md`, previousDate, 'carry')
      : Promise.resolve({ candidates: [], completedTaskIds: [], completedFingerprints: [], status: 'missing' as const }),
  ])
  const completedToday = new Set(today.completedTaskIds)
  const completedFingerprints = new Set(today.completedFingerprints)
  const byTask = new Map<string, Candidate>()
  for (const candidate of [...previous.candidates.filter((item) =>
    !completedToday.has(item.source?.taskId ?? '') && !completedFingerprints.has(hash(`${item.category}\n${item.text}`))), ...today.candidates]) {
    byTask.set(candidate.source?.taskId ?? candidate.id, candidate)
  }
  return { today, previous, previousDate: previousDate ?? null, candidates: [...byTask.values()] }
}

const resolveLocalDetail = async (cwd: string, journalDir: string, date: string, id: string) => {
  const sources = await localSourcesForDate(cwd, journalDir, date)
  return { sources, candidate: sources.candidates.find((candidate) => candidate.id === id) }
}

const ticketKeysForCandidates = (candidates: Candidate[], supplied: string[]): string[] => [...new Set([
  ...supplied,
  ...candidates.flatMap((candidate) => ticketKeysFrom(candidate.text)),
  ...candidates.flatMap((candidate) => {
    const ticket = candidate.metadata?.ticket?.toUpperCase()
    return ticket && TICKET_KEY.test(ticket) ? [ticket] : []
  }),
  ])].slice(0, MAX_TICKET_KEYS + 1)

const unsupportedTicketRanges = (candidates: Candidate[]): number => candidates.reduce((total, candidate) => {
  const range = /\b([A-Z][A-Z0-9]+)-(\d+)\s*(?:\.\.|–|—|through\b|to\b|-)\s*(?:([A-Z][A-Z0-9]+)-)?(\d+)\b/gi
  for (const match of candidate.text.matchAll(range)) {
    const start = Number(match[2])
    const end = Number(match[4])
    if ((match[3] && match[3].toUpperCase() !== match[1].toUpperCase()) || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start || end - start >= 50) total += 1
  }
  return total
}, 0)

const ticketCoverage = (evidence: TicketEvidenceResult, requested: number, unsupportedRanges = 0): MorningJiraCoverage => ({
  status: evidence.status,
  ...('reason' in evidence && evidence.reason ? { reason: evidence.reason } : {}),
  requested: Math.min(requested, MAX_TICKET_KEYS),
  omitted: Math.max(0, requested - MAX_TICKET_KEYS),
  omittedIsLowerBound: requested > MAX_TICKET_KEYS,
  returned: evidence.items.length,
  notReturned: 'notReturned' in evidence ? evidence.notReturned ?? 0 : 0,
  unsupportedRanges,
})

const localCoverage = (today: LocalRead, previous: LocalRead, previousDate: string | null): MorningLocalCoverage => ({
  todayDraft: today.status,
  latestCompleted: previous.status,
  latestCompletedDate: previousDate,
})

const ticketResult = async (runner: EvidenceRunner, cwd: string, keys: string[], offline: boolean) => offline
  ? { status: 'skipped' as const, reason: 'offline', items: [] as MorningTicket[], observed: 0 }
  : batchTickets(runner, cwd, keys)

const skippedCoverage = (reason: string): Coverage => ({ status: 'skipped', reason, observed: 0 })

const githubCoverage = (
  status: EvidenceStatus,
  reason: string,
  searchReason: string,
  login: string | null = null,
): MorningGithubCoverage => ({
  status, reason, login, search: skippedCoverage(searchReason),
  searchPages: 0, searchItems: 0, currentPullRequestMetadataReads: 0,
  shortlistedReviewEvidenceReads: 0, shortlistedReviewEvidenceUnavailable: 0,
  linkedPullRequestStates: 0, linkedPullRequestUnavailable: 0, linkedPullRequestsOmitted: 0,
  detailIdFormat: 'pr~OWNER~REPO~NUMBER; direct detail does not rerun search',
})

type PullRequestDetailResult = {
  github: MorningGithubCoverage
  detail: PullRequestDetailWithoutTickets
  requestBudget: Pick<MorningRequestBudget, 'githubUser' | 'githubSearchPages' | 'githubCurrentPullRequestMetadata' | 'githubShortlistedChecksAndReviews'>
}

const directPullRequestDetail = async (
  runner: EvidenceRunner,
  cwd: string,
  item: GithubItem,
  offline: boolean,
): Promise<PullRequestDetailResult> => {
  if (offline) return {
    github: githubCoverage('skipped', 'offline', 'detail-mode'),
    detail: { type: 'pull-request', id: prCandidateId(item), status: 'skipped', reason: 'offline', url: item.url },
    requestBudget: { githubUser: 0, githubSearchPages: 0, githubCurrentPullRequestMetadata: 0, githubShortlistedChecksAndReviews: 0 },
  }
  const identity = await collectGithub(runner, cwd)
  const login = identity.login
  if (!login) return {
    github: githubCoverage(identity.status, identity.reason ?? 'github-user-unavailable', 'detail-mode'),
    detail: { type: 'pull-request', id: prCandidateId(item), status: 'unavailable', reason: 'github-user-unavailable', url: item.url },
    requestBudget: { githubUser: 1, githubSearchPages: 0, githubCurrentPullRequestMetadata: 0, githubShortlistedChecksAndReviews: 0 },
  }
  const current = await pullRequestCurrent(runner, cwd, item)
  if (current.status !== 'available') return {
    github: githubCoverage('unavailable', current.reason, 'detail-mode'),
    detail: { type: 'pull-request', id: prCandidateId(item), status: 'unavailable', reason: current.reason, url: item.url },
    requestBudget: { githubUser: 1, githubSearchPages: 0, githubCurrentPullRequestMetadata: 1, githubShortlistedChecksAndReviews: 0 },
  }
  const assignmentCurrent = current.state.toLowerCase() === 'open' && current.requestedReviewers.some((reviewer) => reviewer.toLowerCase() === login.toLowerCase())
  const checksAndReviews = assignmentCurrent
    ? await pullRequestReviewEvidence(runner, cwd, item, current.headRefOid, login)
    : { status: 'skipped' as const, reason: 'not-currently-requested-reviewer' }
  const coverage = githubCoverage(
    checksAndReviews.status === 'unavailable' || checksAndReviews.status === 'partial' ? 'partial' : 'available',
    checksAndReviews.status === 'unavailable' ? 'shortlisted-evidence-unavailable' : checksAndReviews.status === 'partial' ? checksAndReviews.reason : 'detail-mode',
    'detail-mode', login,
  )
  return {
    github: coverage,
    detail: {
      type: 'pull-request', id: prCandidateId(item), status: 'available', text: current.title, url: item.url,
      state: current.state, isDraft: current.isDraft, headRefOid: current.headRefOid,
      requestedReviewer: assignmentCurrent, category: null, categorySource: 'not-a-journal-heading',
      checksAndReviews,
    },
    requestBudget: { githubUser: 1, githubSearchPages: 0, githubCurrentPullRequestMetadata: 1, githubShortlistedChecksAndReviews: assignmentCurrent ? 2 : 0 },
  }
}

export const collectJournalMorning = async (options: MorningOptions = {}): Promise<MorningPacket> => {
  const started = Date.now()
  const args = parseMorningArguments(options.args ?? ['--morning'])
  if (args.help) throw new Error('HELP_REQUESTED')
  const now = options.now ?? new Date()
  const date = args.date ?? journalDate(now, 'America/Toronto')
  const observedAt = now.toISOString()
  const cwd = await fs.realpath(path.resolve(options.cwd ?? process.cwd()))
  const runner = limitRunnerConcurrency(options.runner ?? defaultRunner, MAX_CONCURRENCY)
  const requestedJournalDir = path.resolve(cwd, options.journalDir ?? path.join(cwd, 'content', 'journal'))
  const journalDir = args.ticketsOnly ? null : await canonicalJournalDir(cwd, requestedJournalDir)
  const skippedLocal: MorningLocalCoverage = { todayDraft: 'skipped', latestCompleted: 'skipped', latestCompletedDate: null, reason: 'tickets-only' }
  const skippedGithub = githubCoverage('skipped', 'tickets-only', 'tickets-only')

  if (args.ticketsOnly) {
    const ticketEvidence = await ticketResult(runner, cwd, args.tickets, args.offline)
    return {
      view: 'tickets-only', version: 1, mode: 'morning', date, observedAt, candidates: [],
      counts: { local: 0, reviewRequests: 0, linkedPullRequests: 0, tickets: args.tickets.length, shown: 0, omitted: 0, omittedLocal: 0, omittedReviewRequests: 0 },
      coverage: {
        local: skippedLocal,
        github: skippedGithub,
        jira: ticketCoverage(ticketEvidence, args.tickets.length),
        slack: { status: 'not-requested', reason: 'not-requested' },
      },
      evidence: { tickets: ticketEvidence.items, linkedPullRequests: [] },
      freshness: { externalEvidenceObservedAt: observedAt },
      requestBudget: {
        githubUser: 0, githubSearchPages: 0, githubCurrentPullRequestMetadata: 0, githubShortlistedChecksAndReviews: 0,
        jiraBatchSearch: !args.offline ? Number(args.tickets.length > 0) : 0,
        concurrencyLimit: MAX_CONCURRENCY, timeoutMs: COMMAND_TIMEOUT_MS,
      },
      suppliedTickets: args.tickets,
      stats: { durationMs: Math.max(0, Date.now() - started) },
    }
  }

  if (args.detail) {
    const prId = prFromCandidateId(args.detail)
    if (prId) {
      const prDetail = await directPullRequestDetail(runner, cwd, prId, args.offline)
      const detailCandidates: Candidate[] = prDetail.detail.status === 'available'
        ? [{
            id: prDetail.detail.id, kind: 'review-request', category: null,
            categorySource: 'not-a-journal-heading', text: prDetail.detail.text, selectable: true,
          }]
        : []
      const keys = ticketKeysForCandidates(detailCandidates, args.tickets)
      const ticketEvidence = await ticketResult(runner, cwd, keys, args.offline)
      return {
        view: 'detail', version: 1, mode: 'morning', date, observedAt, candidates: [],
        counts: { local: 0, reviewRequests: 0, linkedPullRequests: 0, tickets: keys.length, shown: 0, omitted: 0, omittedLocal: 0, omittedReviewRequests: 0 },
        coverage: {
          local: { todayDraft: 'skipped', latestCompleted: 'skipped', latestCompletedDate: null, reason: 'detail-mode' },
          github: prDetail.github,
          jira: ticketCoverage(ticketEvidence, keys.length, unsupportedTicketRanges(detailCandidates)),
          slack: { status: 'not-requested', reason: 'not-requested' },
        },
        evidence: { tickets: ticketEvidence.items, linkedPullRequests: [] },
        freshness: { externalEvidenceObservedAt: observedAt },
        requestBudget: {
          ...prDetail.requestBudget,
          jiraBatchSearch: keys.length && !args.offline ? 1 : 0,
          concurrencyLimit: MAX_CONCURRENCY, timeoutMs: COMMAND_TIMEOUT_MS,
        },
        detail: { ...prDetail.detail, tickets: args.tickets },
        ...(args.tickets.length ? { suppliedTickets: args.tickets } : {}),
        stats: { durationMs: Math.max(0, Date.now() - started) },
      }
    }

    const sources = await resolveLocalDetail(cwd, journalDir!, date, args.detail)
    const selected = sources.candidate
    const keys = ticketKeysForCandidates(selected ? [selected] : [], args.tickets)
    const ticketEvidence = await ticketResult(runner, cwd, keys, args.offline)
    return {
      view: 'detail', version: 1, mode: 'morning', date, observedAt, candidates: [],
      counts: { local: selected ? 1 : 0, reviewRequests: 0, linkedPullRequests: 0, tickets: keys.length, shown: 0, omitted: 0, omittedLocal: 0, omittedReviewRequests: 0 },
      coverage: {
        local: localCoverage(sources.sources.today, sources.sources.previous, sources.sources.previousDate),
        github: githubCoverage('skipped', 'local-detail-mode', 'local-detail-mode'),
        jira: ticketCoverage(ticketEvidence, keys.length, unsupportedTicketRanges(selected ? [selected] : [])),
        slack: { status: 'not-requested', reason: 'not-requested' },
      },
      evidence: { tickets: ticketEvidence.items, linkedPullRequests: [] },
      freshness: { localDraftDate: sources.sources.today.date ?? null, latestCompletedDate: sources.sources.previousDate, externalEvidenceObservedAt: observedAt },
      requestBudget: {
        githubUser: 0, githubSearchPages: 0, githubCurrentPullRequestMetadata: 0, githubShortlistedChecksAndReviews: 0,
        jiraBatchSearch: keys.length && !args.offline ? 1 : 0,
        concurrencyLimit: MAX_CONCURRENCY, timeoutMs: COMMAND_TIMEOUT_MS,
      },
      detail: selected ? {
        type: 'local', status: 'available', id: selected.id, text: selected.text, category: selected.category,
        categorySource: selected.categorySource,
        selectable: selected.selectable, ...(selected.selectionReason ? { selectionReason: selected.selectionReason } : {}),
         source: selected.source ?? null, metadata: selected.metadata ?? null, tickets: args.tickets,
         updates: selected.updates ?? [],
      } : { type: 'candidate-not-found', status: 'unavailable', id: args.detail, reason: 'candidate-not-found', tickets: args.tickets },
      ...(args.tickets.length ? { suppliedTickets: args.tickets } : {}),
      stats: { durationMs: Math.max(0, Date.now() - started) },
    }
  }

  const sources = await localSourcesForDate(cwd, journalDir!, date)
  const local = sources.candidates
  const github: GithubIdentity = args.offline ? { status: 'skipped', reason: 'offline', login: null } : await collectGithub(runner, cwd)
  const emptyRequests = {
    candidates: [] as Candidate[], coverage: skippedCoverage(args.offline ? 'offline' : 'github-user-unavailable'), detailReads: 0,
    searchPages: 0, searchItems: 0, searchTotalCount: null as number | null, incompleteResults: null as boolean | null,
    duplicateSearchItems: 0, metadataReads: 0, currentByUrl: new Map<string, Awaited<ReturnType<typeof pullRequestCurrent>>>(),
  }
  const requested = !args.offline && github.login
    ? await currentPullRequestCandidates(runner, cwd, github.login, args.limit)
    : emptyRequests

  const referencedPrs = new Map<string, NonNullable<ReturnType<typeof validPrUrl>>>()
  for (const candidate of local) {
    const refs = [...(candidate.metadata?.pullRequests ?? []), ...(candidate.text.match(/https:\/\/github\.com\/[^\s<>"')]+/g) ?? [])]
    for (const ref of refs) {
      const parsed = validPrUrl(ref.replace(/[.,;:]+$/, ''))
      if (parsed) referencedPrs.set(parsed.url, parsed)
    }
  }
  const ticketKeys = ticketKeysForCandidates([...local, ...requested.candidates], args.tickets)
  const ticketEvidence = await ticketResult(runner, cwd, ticketKeys, args.offline)
  const linkedPullRequests = new Map<string, PullRequestCurrent>()
  let linkedPullRequestReads = 0
  if (!args.offline && github.login) {
    const linked = [...referencedPrs.values()].slice(0, MAX_PR_URLS)
    const results = await mapConcurrent(linked, async (pr) => {
      const cached = requested.currentByUrl.get(pr.url)
      if (cached) return { url: pr.url, result: cached }
      linkedPullRequestReads += 1
      return { url: pr.url, result: await pullRequestCurrent(runner, cwd, { ...pr, title: '' }) }
    })
    for (const item of results) linkedPullRequests.set(item.url, item.result)
  }

  const selectedCandidates = selectCandidates(local, requested.candidates, args.limit)
  const candidates: MorningPacketCandidate[] = selectedCandidates.map((candidate) => ({
    id: candidate.id, kind: candidate.kind, category: candidate.category, categorySource: candidate.categorySource,
    selectable: candidate.selectable, ...(candidate.selectionReason ? { selectionReason: candidate.selectionReason } : {}),
    summary: bounded(candidate.text, MAX_CANDIDATE_TEXT), textLength: candidate.text.length,
    truncated: candidate.text.length > MAX_CANDIDATE_TEXT,
    ...(candidate.source ? { source: candidate.source } : {}),
    ...(candidate.metadata ? { metadata: candidate.metadata } : {}),
    ...(candidate.updates?.length ? {
      updates: candidate.updates.slice(0, MAX_PROGRESS_UPDATES).map((update) => ({
        ...update,
        textLength: update.text.length,
        text: bounded(update.text, MAX_PROGRESS_TEXT),
        truncated: update.text.length > MAX_PROGRESS_TEXT,
      })),
      ...(candidate.updates.length > MAX_PROGRESS_UPDATES ? { updatesOmitted: candidate.updates.length - MAX_PROGRESS_UPDATES } : {}),
      ...(candidate.updates.filter((update) => update.text.length > MAX_PROGRESS_TEXT).length ? {
        updatesTruncated: candidate.updates.slice(0, MAX_PROGRESS_UPDATES).filter((update) => update.text.length > MAX_PROGRESS_TEXT).length,
      } : {}),
    } : {}),
    ...(candidate.current ? { current: candidate.current } : {}),
  }))
  const shownLocal = selectedCandidates.filter((candidate) => candidate.kind !== 'review-request').length
  const shownReviews = selectedCandidates.filter((candidate) => candidate.kind === 'review-request').length
  const omittedLocal = Math.max(0, local.length - shownLocal)
  const omittedReviewRequests = Math.max(0, requested.candidates.length - shownReviews)
  const reviewEvidenceUnavailable = requested.candidates.filter((candidate) => {
    const evidence = candidate.current?.checksAndReviews
    return isObject(evidence) && evidence.status === 'unavailable'
  }).length
  const reviewEvidencePartial = requested.candidates.filter((candidate) => candidate.current?.checksAndReviews.status === 'partial').length
  const linkedPullRequestUnavailable = [...linkedPullRequests.values()].filter((result) => isObject(result) && result.status !== 'available').length
  const githubCoverageStatus: EvidenceStatus = github.status === 'available' && (requested.coverage.status === 'partial' || reviewEvidenceUnavailable > 0 || reviewEvidencePartial > 0 || linkedPullRequestUnavailable > 0)
    ? 'partial'
    : github.status
  const searchCoverage = requested.coverage.status === 'skipped'
    ? requested.coverage
    : { ...requested.coverage, duplicateItems: requested.duplicateSearchItems }
  return {
    view: 'overview', version: 1, mode: 'morning', date, observedAt, candidates,
    counts: {
      local: local.length, reviewRequests: requested.coverage.observed, linkedPullRequests: referencedPrs.size,
      tickets: ticketKeys.length, shown: candidates.length, omitted: omittedLocal + omittedReviewRequests,
      omittedLocal, omittedReviewRequests,
    },
    coverage: {
      local: localCoverage(sources.today, sources.previous, sources.previousDate),
      github: {
        status: githubCoverageStatus,
        ...(github.reason ? { reason: github.reason } : reviewEvidenceUnavailable || linkedPullRequestUnavailable ? { reason: 'some-current-evidence-unavailable' } : {}),
        login: github.login, search: searchCoverage, searchPages: requested.searchPages, searchItems: requested.searchItems,
        detailIdFormat: 'pr~OWNER~REPO~NUMBER; direct detail does not rerun search',
        currentPullRequestMetadataReads: requested.metadataReads + linkedPullRequestReads,
        shortlistedReviewEvidenceReads: requested.detailReads,
        shortlistedReviewEvidenceUnavailable: reviewEvidenceUnavailable,
        linkedPullRequestStates: linkedPullRequests.size, linkedPullRequestUnavailable,
        linkedPullRequestsOmitted: Math.max(0, referencedPrs.size - MAX_PR_URLS),
      },
      jira: ticketCoverage(ticketEvidence, ticketKeys.length, unsupportedTicketRanges([...local, ...requested.candidates])),
      slack: { status: 'not-requested', reason: 'not-requested' },
    },
    evidence: { tickets: ticketEvidence.items, linkedPullRequests: [...linkedPullRequests].map(([url, current]) => ({ url, current })) },
    freshness: { localDraftDate: sources.today.date ?? null, latestCompletedDate: sources.previousDate, externalEvidenceObservedAt: observedAt },
    requestBudget: {
      githubUser: args.offline ? 0 : 1, githubSearchPages: requested.searchPages,
      githubCurrentPullRequestMetadata: requested.metadataReads + linkedPullRequestReads,
      githubShortlistedChecksAndReviews: requested.detailReads * 2,
      jiraBatchSearch: ticketKeys.length && !args.offline ? 1 : 0,
      concurrencyLimit: MAX_CONCURRENCY, timeoutMs: COMMAND_TIMEOUT_MS,
    },
    stats: { durationMs: Math.max(0, Date.now() - started) },
  }
}

export const journalMorningCli = async (args: string[] = process.argv.slice(2)): Promise<void> => {
  const parsed = parseMorningArguments(args)
  if (parsed.help) {
    console.log('Usage: journal:prepare --morning [--offline] [--date YYYY-MM-DD] [--limit 1..25] [--detail CANDIDATE_ID] [--ticket KEY ...] [--tickets-only]\n--tickets-only requires --ticket and skips local/GitHub reads.\nPR detail IDs use pr~OWNER~REPO~NUMBER.\nRead-only: emits one compact JSON object and writes no files.')
    return
  }
  console.log(JSON.stringify(await collectJournalMorning({ args })))
}
