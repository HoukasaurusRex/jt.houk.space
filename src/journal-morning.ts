import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { createHash } from 'node:crypto'
import { journalDate } from './journal-date.ts'
import { mergeTaskProgressUpdates, readTaskMetadata, type TaskNextAction, type TaskProgressUpdate } from './journal-tasks.ts'
import { splitJournal, parseJournalTasks } from './format-journal-core.ts'
import type { EvidenceRunner } from './journal-evidence.ts'
import { readJournalBacklog } from './journal-backlog.ts'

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
const ASSIGNED_JIRA_QUERY = 'assignee = currentUser() AND statusCategory != Done ORDER BY key ASC'
const MAX_TEAMMATE_MAP_BYTES = 64 * 1024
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
export type MorningNextAction = { text: string; textLength: number; truncated: boolean; section?: string; context?: string; contextLength?: number; contextTruncated?: boolean }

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
  author: MorningReviewAuthor
}

export type MorningReviewAuthor = {
  login: string | null
  displayName: string | null
  classification: 'team' | 'external' | 'unavailable' | 'unknown' | 'ambiguous'
  suggestedSection: 'Team Reviews' | 'External Reviews' | null
  evidence: {
    source: 'local-teammate-map' | 'valid-map-no-match' | 'teammate-map-unavailable' | 'author-unavailable' | 'conflicting-map-matches'
    matches: number
  }
}
export type MorningSuggestedTask = {
  section: 'Team Reviews' | 'External Reviews' | null
  outcome: string
  outcomeLength: number
  outcomeTruncated: boolean
  metadata: { ticket?: string; jira_url?: string; pr_url: string; pr_author?: string }
  classification: MorningReviewAuthor
}

export type MorningPacketCandidate = {
  id: string
  kind: 'carry' | 'today' | 'follow-up' | 'review-request' | 'reconciliation-only' | 'jira-assigned'
  category: string | null
  categorySource: 'journal-heading' | 'prior-metadata' | 'not-a-journal-heading'
  summary: string
  textLength: number
  truncated: boolean
  selectable: boolean
  selectionReason?: string
  source?: MorningSource
  metadata?: MorningMetadata
  repo?: string
  context?: { text: string; textLength: number; truncated: boolean }
  nextAction?: MorningNextAction
  followUpOf?: string
  activityDate?: string
  activityProvenance?: 'previous-day-activity' | 'current-entry-activity'
  contextRole?: 'background-context'
  updates?: MorningProgressUpdate[]
  updatesOmitted?: number
  updatesTruncated?: number
  current?: MorningCandidateCurrent
  suggestedTask?: MorningSuggestedTask
  externalStatus?: string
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
  reusedAssigned: number
  assigned: MorningJiraAssignedCoverage
  directDetail?: { status: EvidenceStatus; requested: number; returned: number; reason?: string }
}
export type MorningJiraAssignedCoverage = {
  status: EvidenceStatus
  query: string
  source: 'acli jira workitem search --paginate'
  identityProvenance: 'currentUser() Jira query'
  observed: number
  unique: number
  shown: number
  omitted: number
  deferred?: number
  invalid: number
  duplicate: number
  complete: boolean
  paginated: boolean
  reason?: string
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
  assignedJiraSearch: number
  directJiraDetail: number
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
      author: MorningReviewAuthor
      suggestedTask: MorningSuggestedTask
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
      isDraft: boolean; headRefOid: string; requestedReviewer: boolean; author: MorningReviewAuthor; suggestedTask: MorningSuggestedTask; category: null;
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
        repo?: string
        updates: TaskProgressUpdate[]
        context: string | null
        nextAction: TaskNextAction | null
        followUpOf: string | null
        activityProvenance: 'previous-day-activity' | 'current-entry-activity' | null
        contextRole: 'background-context' | null
        tickets: string[]
    }
  | {
      type: 'jira-assigned'
      status: 'available'
      id: string
      text: string
      key: string
      externalStatus: string
      category: null
      categorySource: 'not-a-journal-heading'
      metadata: MorningMetadata
      tickets: string[]
    }
  | { type: 'jira-assigned'; status: 'unavailable' | 'skipped'; id: string; reason: string; tickets: string[] }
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
  backlog?: { available: boolean; count: number; deferredAssignedCount: number }
  candidates: MorningPacketCandidate[]
  counts: {
    local: number
    reviewRequests: number
    linkedPullRequests: number
    tickets: number
    assignedTickets?: number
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
  assignedTicketIndex?: Array<{ key: string; id: string; deferred: boolean }>
  stats: { durationMs: number }
}
export type MorningOverviewPacket = MorningPacketBase & { view: 'overview' }
export type MorningDetailPacket = MorningPacketBase & { view: 'detail'; detail: MorningDetail | null }
export type MorningTicketsOnlyPacket = MorningPacketBase & { view: 'tickets-only' }
export type MorningPacket = MorningOverviewPacket | MorningDetailPacket | MorningTicketsOnlyPacket

type Candidate = {
  id: string
  kind: 'carry' | 'today' | 'follow-up' | 'review-request' | 'reconciliation-only' | 'jira-assigned'
  category: string | null
  categorySource: MorningPacketCandidate['categorySource']
  text: string
  selectable: boolean
  selectionReason?: string
  source?: MorningSource
  metadata?: MorningMetadata
  repo?: string
  context?: string
  nextAction?: TaskNextAction
  followUpOf?: string
  activityDate?: string
  activityProvenance?: 'previous-day-activity' | 'current-entry-activity'
  contextRole?: 'background-context'
  updates?: TaskProgressUpdate[]
  current?: MorningCandidateCurrent
  suggestedTask?: MorningSuggestedTask
  externalStatus?: string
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
  taskIds: string[]
  followUpOf: string[]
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
   if (raw === null) return { candidates: [], completedTaskIds: [], completedFingerprints: [], taskIds: [], followUpOf: [], status: 'missing' }
  const digest = hash(raw)
  try {
    const { frontmatter, body } = splitJournal(raw)
    const parsed = body.trim() ? parseJournalTasks(body, date) : { tasks: [] }
    const metadata = readTaskMetadata(frontmatter, date)
    const byId = new Map(parsed.tasks.map((task) => [task.id, task]))
    const completedTasks = parsed.tasks.filter((task) => task.completed)
    const completedTaskIds = completedTasks.map((task) => task.id)
    const completedFingerprints = completedTasks.map((task) => hash(`${task.section}\n${task.text}`))
    const taskIds = [...new Set([...parsed.tasks.map((task) => task.id), ...[...metadata.values()].map((task) => task.id)])]
    const followUpOf = [...new Set([...metadata.values()].flatMap((task) => task.follow_up_of ? [task.follow_up_of] : []))]
    const tasks: Candidate[] = []
    for (const task of parsed.tasks) {
      const meta = metadata.get(task.id) ?? [...metadata.values()].find((entry) => entry.text === task.text && entry.section === task.section)
      const taskId = meta?.id ?? task.id
      if (meta?.status === 'on-hold') {
        if (task.completed) throw new Error(`On-hold task ${task.id} cannot have a checked checkbox.`)
        continue
      }
      const updates = mergeTaskProgressUpdates(meta?.updates, task.updates)
      if (task.completed) {
        if (kind === 'carry' && meta?.next_action) tasks.push({
          id: `follow-up-${hash(taskId).slice(0, 16)}`, kind: 'follow-up', category: meta.next_action.section ?? task.section,
          categorySource: 'prior-metadata', text: meta.next_action.text, selectable: true,
          source: { file: path.relative(cwd, fullPath), date, sha256: digest, taskId },
            ...(meta.context ? { context: meta.context } : {}), nextAction: meta.next_action,
            ...(meta.follow_up_of ? { followUpOf: meta.follow_up_of } : {}), activityDate: date,
            ...(meta.repo ? { repo: meta.repo } : {}),
            activityProvenance: 'previous-day-activity', ...(meta.context ? { contextRole: 'background-context' as const } : {}),
          updates,
          metadata: {
            ...(meta.ticket ? { ticket: meta.ticket } : {}),
            ...(meta.jira_url ? { jiraUrl: meta.jira_url } : {}),
            ...(meta.pr_url ? { pullRequests: [meta.pr_url] } : {}),
            ...(meta.pr_author ? { prAuthor: meta.pr_author } : {}),
            ...(meta.session_id ? { sessionId: meta.session_id } : {}),
          },
        })
        continue
      }
      const hasWriterId = /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(taskId)
      tasks.push({
        id: `local-${hash(taskId).slice(0, 16)}`,
        kind: hasWriterId ? kind : 'reconciliation-only',
        category: task.section,
        categorySource: 'journal-heading',
        text: task.text,
        updates,
        ...(meta?.context ? { context: meta.context } : {}),
        ...(meta?.next_action ? { nextAction: meta.next_action } : {}),
        ...((meta?.repo ?? task.repo) ? { repo: meta?.repo ?? task.repo } : {}),
        ...(meta?.follow_up_of ? { followUpOf: meta.follow_up_of } : {}),
        activityDate: date,
        activityProvenance: kind === 'carry' ? 'previous-day-activity' : 'current-entry-activity',
        ...(meta?.context ? { contextRole: 'background-context' as const } : {}),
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
       if (meta.status === 'on-hold') {
         if (matchingTask?.completed) throw new Error(`On-hold task ${meta.id} cannot have a checked checkbox.`)
         continue
       }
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
         if (kind === 'carry' && meta.next_action) tasks.push({
           id: `follow-up-${hash(meta.id).slice(0, 16)}`, kind: 'follow-up', category: meta.next_action.section ?? meta.section,
           categorySource: 'prior-metadata', text: meta.next_action.text, selectable: true,
           source: { file: path.relative(cwd, fullPath), date, sha256: digest, taskId: meta.id },
           ...(meta.context ? { context: meta.context } : {}), nextAction: meta.next_action,
           ...(meta.follow_up_of ? { followUpOf: meta.follow_up_of } : {}), activityDate: date,
           ...(meta.repo ? { repo: meta.repo } : {}),
           activityProvenance: 'previous-day-activity', ...(meta.context ? { contextRole: 'background-context' as const } : {}),
           updates: mergeTaskProgressUpdates(meta.updates),
           metadata: {
             ...(meta.ticket ? { ticket: meta.ticket } : {}),
             ...(meta.jira_url ? { jiraUrl: meta.jira_url } : {}),
             ...(meta.pr_url ? { pullRequests: [meta.pr_url] } : {}),
             ...(meta.pr_author ? { prAuthor: meta.pr_author } : {}),
             ...(meta.session_id ? { sessionId: meta.session_id } : {}),
           },
         })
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
         ...(meta.context ? { context: meta.context } : {}),
          ...(meta.next_action ? { nextAction: meta.next_action } : {}),
          ...(meta.follow_up_of ? { followUpOf: meta.follow_up_of } : {}),
          ...(meta.repo ? { repo: meta.repo } : {}),
          activityDate: date,
         activityProvenance: kind === 'carry' ? 'previous-day-activity' : 'current-entry-activity',
         ...(meta.context ? { contextRole: 'background-context' as const } : {}),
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
    return { candidates: tasks, completedTaskIds, completedFingerprints, taskIds, followUpOf, status: 'available', file: path.relative(cwd, fullPath), date, sha256: digest }
  } catch {
    return { candidates: [], completedTaskIds: [], completedFingerprints: [], taskIds: [], followUpOf: [], status: 'invalid', file: path.relative(cwd, fullPath), date, sha256: digest }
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
      authorLogin: string | null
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

type TeammateMap = { status: 'available'; entries: Array<{ nickname: string; github: string | null }> } | { status: 'unavailable' }

const readTeammateMap = async (cwd: string): Promise<TeammateMap> => {
  const file = path.join(cwd, 'config', 'journal-teammates.local.json')
  try {
    const stat = await fs.lstat(file)
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_TEAMMATE_MAP_BYTES) return { status: 'unavailable' }
    const realRoot = await fs.realpath(cwd)
    const realFile = await fs.realpath(file)
    if (!isWithin(realRoot, realFile)) return { status: 'unavailable' }
    const contents = await fs.readFile(realFile, 'utf8')
    if (Buffer.byteLength(contents, 'utf8') > MAX_TEAMMATE_MAP_BYTES) return { status: 'unavailable' }
    const parsed: unknown = parseJson(contents)
    if (!isObject(parsed)) return { status: 'unavailable' }
    const entries: Array<{ nickname: string; github: string | null }> = []
    for (const [name, value] of Object.entries(parsed)) {
      if (!name.trim() || !isObject(value) || typeof value.full_name !== 'string' || !value.full_name.trim() || value.full_name.length > 120 || /[\r\n]/.test(value.full_name) ||
        !(value.github === null || (typeof value.github === 'string' && /^[A-Za-z0-9-]{1,39}$/.test(value.github))) ||
        typeof value.nickname !== 'string' || !value.nickname.trim() || value.nickname.length > 120 || /[\r\n]/.test(value.nickname)) return { status: 'unavailable' }
      if (value.github !== null) entries.push({ nickname: value.nickname.trim(), github: value.github })
    }
    return { status: 'available', entries }
  } catch { return { status: 'unavailable' } }
}

const reviewAuthor = (login: string | null, teammates: TeammateMap): MorningReviewAuthor => {
  if (!login) return {
    login: null, displayName: null, classification: 'unknown', suggestedSection: null,
    evidence: { source: 'author-unavailable', matches: 0 },
  }
  if (teammates.status !== 'available') return {
    login, displayName: `@${login}`, classification: 'unavailable', suggestedSection: null,
    evidence: { source: 'teammate-map-unavailable', matches: 0 },
  }
  const matches = teammates.entries.filter((entry) => entry.github?.toLowerCase() === login.toLowerCase())
  if (matches.length > 1) return {
    login, displayName: null, classification: 'ambiguous', suggestedSection: null,
    evidence: { source: 'conflicting-map-matches', matches: matches.length },
  }
  if (matches.length === 1) return {
    login, displayName: matches[0].nickname, classification: 'team', suggestedSection: 'Team Reviews',
    evidence: { source: 'local-teammate-map', matches: 1 },
  }
  return {
    login, displayName: `@${login}`, classification: 'external', suggestedSection: 'External Reviews',
    evidence: { source: 'valid-map-no-match', matches: 0 },
  }
}

const suggestedReviewTask = (title: string, url: string, author: MorningReviewAuthor): MorningSuggestedTask => {
  const ticketMatches = [...title.matchAll(/\b([A-Z][A-Z0-9]+-\d+)\b/g)].map((match) => match[1])
  const tickets = [...new Set(ticketMatches)]
  const ticket = tickets.length === 1 ? tickets[0] : undefined
  const displayName = author.displayName ?? (author.login ? `@${author.login}` : 'unknown author')
  const outcome = `Review ${displayName}'s PR: ${title}`
  return {
    section: author.suggestedSection,
    outcome,
    outcomeLength: outcome.length,
    outcomeTruncated: false,
    metadata: {
      ...(ticket ? { ticket, jira_url: `https://lightspeedhq.atlassian.net/browse/${ticket}` } : {}),
      pr_url: url,
      ...(author.login ? { pr_author: author.login } : {}),
    },
    classification: author,
  }
}

const pullRequestCurrent = async (runner: EvidenceRunner, cwd: string, item: GithubItem): Promise<PullRequestCurrent> => {
  try {
    const response = await githubRequest(runner, cwd, [
      'api', `repos/${item.owner}/${item.repo}/pulls/${item.number}`,
      '--jq', '{title, user: .user.login, state, draft, head: {sha: .head.sha}, requested_reviewers: [.requested_reviewers[].login], requested_teams: [.requested_teams[].slug]}',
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
      authorLogin: typeof data.user === 'string' && /^[A-Za-z0-9-]{1,39}$/.test(data.user) ? data.user : null,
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
  const teammates = currentRequests.length ? await readTeammateMap(cwd) : { status: 'unavailable' as const }
  const candidates = currentRequests.map(({ item, result }): Candidate => ({
    id: prCandidateId(item),
    kind: 'review-request',
    category: null,
    categorySource: 'not-a-journal-heading',
    text: result.title,
    selectable: true,
    suggestedTask: suggestedReviewTask(result.title, item.url, reviewAuthor(result.authorLogin, teammates)),
    current: {
      url: item.url, state: result.state, isDraft: result.isDraft, headRefOid: result.headRefOid,
      checksAndReviews: evidenceByUrl.get(item.url) ?? { status: 'skipped', reason: 'not-shortlisted' },
      author: reviewAuthor(result.authorLogin, teammates),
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

type AssignedJiraResult = {
  status: EvidenceStatus
  reason?: string
  items: MorningTicket[]
  observed: number
  invalid: number
  duplicate: number
  complete: boolean
}

const jiraEntries = (parsed: unknown): { entries: unknown[]; explicitlyPartial: boolean } | null => {
  if (Array.isArray(parsed)) return { entries: parsed, explicitlyPartial: false }
  if (!isObject(parsed)) return null
  const entries = Array.isArray(parsed.issues) ? parsed.issues
    : Array.isArray(parsed.workItems) ? parsed.workItems : null
  if (!entries) return null
  const reportedTotal = [parsed.total, parsed.totalCount, parsed.total_count].find((value) => typeof value === 'number' && Number.isSafeInteger(value))
  const hasNextPage = typeof parsed.nextPageToken === 'string' && parsed.nextPageToken.length > 0
  const explicitlyPartial = parsed.isLast === false || parsed.hasMore === true || parsed.partial === true || hasNextPage ||
    (typeof reportedTotal === 'number' && reportedTotal !== entries.length)
  return { entries, explicitlyPartial }
}

const parseJiraTicket = (value: unknown): MorningTicket | null => {
  if (!isObject(value)) return null
  const fields = isObject(value.fields) ? value.fields : value
  const key = typeof value.key === 'string' ? value.key.toUpperCase() : ''
  const statusValue = fields.status
  const statusName = isObject(statusValue) ? statusValue.name : statusValue
  if (!TICKET_KEY.test(key) || typeof fields.summary !== 'string' || !fields.summary.trim() ||
    typeof statusName !== 'string' || !statusName.trim()) return null
  return { key, summary: fields.summary, status: compactText(statusName) }
}

const discoverAssignedJira = async (runner: EvidenceRunner, cwd: string): Promise<AssignedJiraResult> => {
  try {
    const response = await runRead(runner, 'acli', [
      'jira', 'workitem', 'search', '--jql', ASSIGNED_JIRA_QUERY,
      '--paginate', '--fields', 'key,summary,status', '--json',
    ], cwd)
    const parsed = jiraEntries(parseJson(response.stdout))
    if (!parsed) return { status: 'unavailable', reason: 'invalid-response', items: [], observed: 0, invalid: 0, duplicate: 0, complete: false }
    const { entries, explicitlyPartial } = parsed
    const byKey = new Map<string, MorningTicket>()
    let invalid = 0
    let duplicate = 0
    for (const entry of entries) {
      const ticket = parseJiraTicket(entry)
      if (!ticket) { invalid += 1; continue }
      if (byKey.has(ticket.key)) { duplicate += 1; continue }
      byKey.set(ticket.key, ticket)
    }
    const complete = invalid === 0 && duplicate === 0 && !explicitlyPartial
    return {
      status: complete ? 'available' : 'partial',
      ...(!complete ? { reason: invalid ? 'invalid-records' : duplicate ? 'duplicate-records' : 'response-incomplete' } : {}),
      items: [...byKey.values()].sort((left, right) => left.key.localeCompare(right.key)),
      observed: entries.length, invalid, duplicate, complete,
    }
  } catch (error) {
    return { status: 'unavailable', reason: reasonFor(error), items: [], observed: 0, invalid: 0, duplicate: 0, complete: false }
  }
}

const jiraCandidateId = (key: string): string => `jira~${key}`

const directJiraDetail = async (runner: EvidenceRunner, cwd: string, key: string): Promise<{
  detail: Extract<MorningDetail, { type: 'jira-assigned' }>
  status: EvidenceStatus
  reason?: string
}> => {
  try {
    const response = await runRead(runner, 'acli', [
      'jira', 'workitem', 'view', key, '--fields', 'key,summary,status', '--json',
    ], cwd)
    const raw = parseJson(response.stdout)
    const ticket = parseJiraTicket(raw)
    if (!ticket || ticket.key !== key) {
      return {
        status: 'unavailable', reason: 'invalid-response',
        detail: { type: 'jira-assigned', status: 'unavailable', id: jiraCandidateId(key), reason: 'invalid-response', tickets: [] },
      }
    }
    return {
      status: 'available',
      detail: {
        type: 'jira-assigned', status: 'available', id: jiraCandidateId(key), text: ticket.summary,
        key: ticket.key, externalStatus: ticket.status, category: null, categorySource: 'not-a-journal-heading',
        metadata: { ticket: ticket.key, jiraUrl: `https://lightspeedhq.atlassian.net/browse/${ticket.key}` }, tickets: [],
      },
    }
  } catch (error) {
    const reason = reasonFor(error)
    return {
      status: 'unavailable', reason,
      detail: { type: 'jira-assigned', status: 'unavailable', id: jiraCandidateId(key), reason, tickets: [] },
    }
  }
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

const selectCandidates = (local: Candidate[], reviews: Candidate[], jira: Candidate[], limit: number): Candidate[] => {
  const groups = [local, reviews, jira]
  const positions = [0, 0, 0]
  const selected: Candidate[] = []
  // Keep the historical PR-first choice at limit one, then rotate among all
  // populated sources so one source cannot consume every overview slot.
  const order = [1, 0, 2]
  let cursor = 0
  while (selected.length < limit && groups.some((group, index) => positions[index] < group.length)) {
    let found = false
    for (let attempt = 0; attempt < order.length; attempt += 1) {
      const source = order[(cursor + attempt) % order.length]
      if (positions[source] >= groups[source].length) continue
      selected.push(groups[source][positions[source]++])
      cursor = (cursor + attempt + 1) % order.length
      found = true
      break
    }
    if (!found) break
  }
  return selected
}

const localSourcesForDate = async (cwd: string, journalDir: string, date: string) => {
  const backlog = readJournalBacklog(cwd)
  const parkedIds = new Set(backlog.tasks.map((entry) => entry.task.id))
  const backlogTickets = new Set(backlog.tasks.flatMap(({ task }) => {
    const fromUrl = task.jira_url?.match(/\/browse\/([A-Z][A-Z0-9]+-\d+)\/?$/i)?.[1]
    const key = task.ticket ?? fromUrl
    return key && TICKET_KEY.test(key) ? [key.toUpperCase()] : []
  }))
  const names = await fs.readdir(journalDir).catch(() => [] as string[])
  const previousDates = names.filter((name) => /^\d{4}-\d{2}-\d{2}\.md$/.test(name))
    .map((name) => name.slice(0, 10)).filter((entry) => validDate(entry) && entry < date).sort()
  const previousDate = previousDates.length ? previousDates[previousDates.length - 1] : undefined
  const [today, previous] = await Promise.all([
    localCandidates(journalDir, cwd, `${date}.draft.md`, date, 'today'),
    previousDate
       ? localCandidates(journalDir, cwd, `${previousDate}.md`, previousDate, 'carry')
       : Promise.resolve({ candidates: [], completedTaskIds: [], completedFingerprints: [], taskIds: [], followUpOf: [], status: 'missing' as const }),
  ])
  const completedToday = new Set(today.completedTaskIds)
  const completedFingerprints = new Set(today.completedFingerprints)
  const byTask = new Map<string, Candidate>()
  const todayIds = new Set(today.taskIds)
  const todayLineage = new Set(today.followUpOf)
  for (const candidate of [...previous.candidates.filter((item) => {
    const sourceId = item.source?.taskId ?? ''
    if (item.kind === 'follow-up') return !todayIds.has(sourceId) && !todayLineage.has(sourceId)
    return !completedToday.has(sourceId) && !completedFingerprints.has(hash(`${item.category}\n${item.text}`))
  }), ...today.candidates]) {
    byTask.set(candidate.source?.taskId ?? candidate.id, candidate)
  }
  const candidates = [...byTask.values()].filter((candidate) =>
    !(candidate.source?.taskId && parkedIds.has(candidate.source.taskId) && ['carry', 'today', 'follow-up'].includes(candidate.kind)))
  return { today, previous, previousDate: previousDate ?? null, candidates, backlogCount: backlog.tasks.length, backlogTickets }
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

const skippedAssignedJira = (reason: string): MorningJiraAssignedCoverage => ({
  status: 'skipped', query: ASSIGNED_JIRA_QUERY, source: 'acli jira workitem search --paginate',
  identityProvenance: 'currentUser() Jira query', observed: 0, unique: 0, shown: 0, omitted: 0,
  invalid: 0, duplicate: 0, complete: false, paginated: false, reason,
})

const ticketCoverage = (
  evidence: TicketEvidenceResult,
  requested: number,
  unsupportedRanges = 0,
  assigned: MorningJiraAssignedCoverage = skippedAssignedJira('not-requested'),
  directDetail?: MorningJiraCoverage['directDetail'],
  reusedAssigned = 0,
): MorningJiraCoverage => ({
  status: evidence.status,
  ...('reason' in evidence && evidence.reason ? { reason: evidence.reason } : {}),
  requested: Math.min(requested, MAX_TICKET_KEYS),
  omitted: Math.max(0, requested - MAX_TICKET_KEYS),
  omittedIsLowerBound: requested > MAX_TICKET_KEYS,
  returned: evidence.items.length,
  notReturned: 'notReturned' in evidence ? evidence.notReturned ?? 0 : 0,
  unsupportedRanges,
  reusedAssigned,
  assigned,
  ...(directDetail ? { directDetail } : {}),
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
  const teammates = await readTeammateMap(cwd)
  const author = reviewAuthor(current.authorLogin, teammates)
  const suggestedTask = suggestedReviewTask(current.title, item.url, author)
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
      requestedReviewer: assignmentCurrent, author, suggestedTask, category: null, categorySource: 'not-a-journal-heading',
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
  const backlog = readJournalBacklog(cwd)
  const backlogSummary = { available: backlog.tasks.length > 0, count: backlog.tasks.length, deferredAssignedCount: 0 }
  const runner = limitRunnerConcurrency(options.runner ?? defaultRunner, MAX_CONCURRENCY)
  const jiraDetailKey = args.detail?.match(/^jira~([A-Z][A-Z0-9]+-\d+)$/)?.[1] ?? null
  if (jiraDetailKey) {
    const result = args.offline
      ? {
          status: 'skipped' as const, reason: 'offline',
          detail: { type: 'jira-assigned' as const, status: 'skipped' as const, id: jiraCandidateId(jiraDetailKey), reason: 'offline', tickets: args.tickets },
        }
      : await directJiraDetail(runner, cwd, jiraDetailKey)
    const assigned = skippedAssignedJira('detail-mode')
    const ticketEvidence: TicketEvidenceResult = { status: 'skipped', reason: 'direct-detail-only', items: [], observed: 0 }
    return {
      view: 'detail', version: 1, mode: 'morning', date, observedAt, backlog: backlogSummary, candidates: [],
      counts: { local: 0, reviewRequests: 0, linkedPullRequests: 0, tickets: 0, shown: 0, omitted: 0, omittedLocal: 0, omittedReviewRequests: 0 },
      coverage: {
        local: { todayDraft: 'skipped', latestCompleted: 'skipped', latestCompletedDate: null, reason: 'jira-detail-mode' },
        github: githubCoverage('skipped', 'jira-detail-mode', 'jira-detail-mode'),
        jira: ticketCoverage(ticketEvidence, 0, 0, assigned, {
          status: result.status, requested: args.offline ? 0 : 1,
          returned: result.status === 'available' ? 1 : 0,
          ...('reason' in result && result.reason ? { reason: result.reason } : {}),
        }),
        slack: { status: 'not-requested', reason: 'not-requested' },
      },
      evidence: { tickets: result.detail.status === 'available' ? [{ key: result.detail.key, summary: result.detail.text, status: result.detail.externalStatus }] : [], linkedPullRequests: [] },
      freshness: { externalEvidenceObservedAt: observedAt },
      requestBudget: {
        githubUser: 0, githubSearchPages: 0, githubCurrentPullRequestMetadata: 0, githubShortlistedChecksAndReviews: 0,
        jiraBatchSearch: 0, assignedJiraSearch: 0, directJiraDetail: args.offline ? 0 : 1,
        concurrencyLimit: MAX_CONCURRENCY, timeoutMs: COMMAND_TIMEOUT_MS,
      },
      detail: { ...result.detail, tickets: args.tickets },
      ...(args.tickets.length ? { suppliedTickets: args.tickets } : {}),
      stats: { durationMs: Math.max(0, Date.now() - started) },
    }
  }
  const requestedJournalDir = path.resolve(cwd, options.journalDir ?? path.join(cwd, 'content', 'journal'))
  const journalDir = args.ticketsOnly ? null : await canonicalJournalDir(cwd, requestedJournalDir)
  const skippedLocal: MorningLocalCoverage = { todayDraft: 'skipped', latestCompleted: 'skipped', latestCompletedDate: null, reason: 'tickets-only' }
  const skippedGithub = githubCoverage('skipped', 'tickets-only', 'tickets-only')

  if (args.ticketsOnly) {
    const ticketEvidence = await ticketResult(runner, cwd, args.tickets, args.offline)
    return {
      view: 'tickets-only', version: 1, mode: 'morning', date, observedAt, backlog: backlogSummary, candidates: [],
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
        assignedJiraSearch: 0, directJiraDetail: 0,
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
        view: 'detail', version: 1, mode: 'morning', date, observedAt, backlog: backlogSummary, candidates: [],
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
           assignedJiraSearch: 0, directJiraDetail: 0,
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
        view: 'detail', version: 1, mode: 'morning', date, observedAt, backlog: backlogSummary, candidates: [],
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
        assignedJiraSearch: 0, directJiraDetail: 0,
        concurrencyLimit: MAX_CONCURRENCY, timeoutMs: COMMAND_TIMEOUT_MS,
      },
      detail: selected ? {
        type: 'local', status: 'available', id: selected.id, text: selected.text, category: selected.category,
        categorySource: selected.categorySource,
        selectable: selected.selectable, ...(selected.selectionReason ? { selectionReason: selected.selectionReason } : {}),
          source: selected.source ?? null, metadata: selected.metadata ?? null,
          ...(selected.repo ? { repo: selected.repo } : {}),
          context: selected.context ?? null, nextAction: selected.nextAction ?? null, followUpOf: selected.followUpOf ?? null,
          activityProvenance: selected.activityProvenance ?? null, contextRole: selected.contextRole ?? null,
          tickets: args.tickets,
         updates: selected.updates ?? [],
      } : { type: 'candidate-not-found', status: 'unavailable', id: args.detail, reason: 'candidate-not-found', tickets: args.tickets },
      ...(args.tickets.length ? { suppliedTickets: args.tickets } : {}),
      stats: { durationMs: Math.max(0, Date.now() - started) },
    }
  }

  const sources = await localSourcesForDate(cwd, journalDir!, date)
  const local = sources.candidates
  const [github, assignedJira] = args.offline
    ? [{ status: 'skipped', reason: 'offline', login: null } as GithubIdentity,
      { status: 'skipped', reason: 'offline', items: [], observed: 0, invalid: 0, duplicate: 0, complete: false } as AssignedJiraResult]
    : await Promise.all([collectGithub(runner, cwd), discoverAssignedJira(runner, cwd)])
  const emptyRequests = {
    candidates: [] as Candidate[], coverage: skippedCoverage(args.offline ? 'offline' : 'github-user-unavailable'), detailReads: 0,
    searchPages: 0, searchItems: 0, searchTotalCount: null as number | null, incompleteResults: null as boolean | null,
    duplicateSearchItems: 0, metadataReads: 0, currentByUrl: new Map<string, Awaited<ReturnType<typeof pullRequestCurrent>>>(),
  }
  const requested = !args.offline && github.login
    ? await currentPullRequestCandidates(runner, cwd, github.login, args.limit)
    : emptyRequests

  const deferredAssignedCount = assignedJira.items.filter((ticket) => sources.backlogTickets.has(ticket.key.toUpperCase())).length
  const assignedCandidates: Candidate[] = assignedJira.items.filter((ticket) => !sources.backlogTickets.has(ticket.key.toUpperCase())).map((ticket) => ({
    id: jiraCandidateId(ticket.key), kind: 'jira-assigned', category: null,
    categorySource: 'not-a-journal-heading', text: ticket.summary, selectable: true,
    externalStatus: ticket.status,
    metadata: { ticket: ticket.key, jiraUrl: `https://lightspeedhq.atlassian.net/browse/${ticket.key}` },
  }))

  const referencedPrs = new Map<string, NonNullable<ReturnType<typeof validPrUrl>>>()
  for (const candidate of local) {
    const refs = [...(candidate.metadata?.pullRequests ?? []), ...(candidate.text.match(/https:\/\/github\.com\/[^\s<>"')]+/g) ?? [])]
    for (const ref of refs) {
      const parsed = validPrUrl(ref.replace(/[.,;:]+$/, ''))
      if (parsed) referencedPrs.set(parsed.url, parsed)
    }
  }
  const ticketKeys = ticketKeysForCandidates([...local, ...requested.candidates], args.tickets)
  const assignedKeys = new Set(assignedJira.items.map((ticket) => ticket.key))
  const hydrationKeys = ticketKeys.filter((key) => !assignedKeys.has(key))
  const ticketEvidence = await ticketResult(runner, cwd, hydrationKeys, args.offline)
  const reusedAssignedTickets = assignedJira.items
    .filter((ticket) => ticketKeys.includes(ticket.key))
    .map((ticket) => ({ key: ticket.key, summary: bounded(ticket.summary, 160), status: bounded(ticket.status, 50) }))
  const evidenceTickets = [...ticketEvidence.items, ...reusedAssignedTickets]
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

  const selectedCandidates = selectCandidates(local, requested.candidates, assignedCandidates, args.limit)
  const candidates: MorningPacketCandidate[] = selectedCandidates.map((candidate) => ({
    id: candidate.id, kind: candidate.kind, category: candidate.category, categorySource: candidate.categorySource,
    selectable: candidate.selectable, ...(candidate.selectionReason ? { selectionReason: candidate.selectionReason } : {}),
    summary: bounded(candidate.text, MAX_CANDIDATE_TEXT), textLength: candidate.text.length,
    truncated: candidate.text.length > MAX_CANDIDATE_TEXT,
    ...(candidate.source ? { source: candidate.source } : {}),
    ...(candidate.metadata ? { metadata: candidate.metadata } : {}),
    ...(candidate.repo ? { repo: candidate.repo } : {}),
    ...(candidate.context ? { context: {
      text: bounded(candidate.context, MAX_PROGRESS_TEXT), textLength: candidate.context.length,
      truncated: candidate.context.length > MAX_PROGRESS_TEXT,
    } } : {}),
    ...(candidate.nextAction ? { nextAction: {
      text: bounded(candidate.nextAction.text, MAX_PROGRESS_TEXT), textLength: candidate.nextAction.text.length,
      truncated: candidate.nextAction.text.length > MAX_PROGRESS_TEXT,
      ...(candidate.nextAction.section ? { section: bounded(candidate.nextAction.section, 100) } : {}),
      ...(candidate.nextAction.context ? {
        context: bounded(candidate.nextAction.context, MAX_PROGRESS_TEXT), contextLength: candidate.nextAction.context.length,
        contextTruncated: candidate.nextAction.context.length > MAX_PROGRESS_TEXT,
      } : {}),
    } } : {}),
    ...(candidate.followUpOf ? { followUpOf: candidate.followUpOf } : {}),
    ...(candidate.activityDate ? { activityDate: candidate.activityDate } : {}),
    ...(candidate.activityProvenance ? { activityProvenance: candidate.activityProvenance } : {}),
    ...(candidate.contextRole ? { contextRole: candidate.contextRole } : {}),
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
    ...(candidate.externalStatus ? { externalStatus: candidate.externalStatus } : {}),
    ...(candidate.suggestedTask ? { suggestedTask: {
      ...candidate.suggestedTask,
      outcome: bounded(candidate.suggestedTask.outcome, MAX_CANDIDATE_TEXT),
      outcomeLength: candidate.suggestedTask.outcome.length,
      outcomeTruncated: candidate.suggestedTask.outcome.length > MAX_CANDIDATE_TEXT,
    } } : {}),
  }))
  const shownLocal = selectedCandidates.filter((candidate) => candidate.kind !== 'review-request' && candidate.kind !== 'jira-assigned').length
  const shownReviews = selectedCandidates.filter((candidate) => candidate.kind === 'review-request').length
  const shownAssigned = selectedCandidates.filter((candidate) => candidate.kind === 'jira-assigned').length
  const omittedLocal = Math.max(0, local.length - shownLocal)
  const omittedReviewRequests = Math.max(0, requested.candidates.length - shownReviews)
  const omittedAssigned = Math.max(0, assignedJira.items.length - shownAssigned - deferredAssignedCount)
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
    view: 'overview', version: 1, mode: 'morning', date, observedAt,
    backlog: { available: sources.backlogCount > 0, count: sources.backlogCount, deferredAssignedCount }, candidates,
    counts: {
      local: local.length, reviewRequests: requested.coverage.observed, linkedPullRequests: referencedPrs.size,
      tickets: ticketKeys.length + assignedJira.items.filter((ticket) => !ticketKeys.includes(ticket.key)).length,
      assignedTickets: assignedJira.items.length, shown: candidates.length, omitted: omittedLocal + omittedReviewRequests + omittedAssigned,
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
      jira: ticketCoverage(ticketEvidence, hydrationKeys.length, unsupportedTicketRanges([...local, ...requested.candidates]), {
        status: assignedJira.status, query: ASSIGNED_JIRA_QUERY,
        source: 'acli jira workitem search --paginate', identityProvenance: 'currentUser() Jira query',
        observed: assignedJira.observed, unique: assignedJira.items.length, shown: shownAssigned, omitted: omittedAssigned, deferred: deferredAssignedCount,
        invalid: assignedJira.invalid, duplicate: assignedJira.duplicate, complete: assignedJira.complete,
        paginated: !args.offline, ...(assignedJira.reason ? { reason: assignedJira.reason } : {}),
      }, undefined, ticketKeys.length - hydrationKeys.length),
      slack: { status: 'not-requested', reason: 'not-requested' },
    },
    evidence: { tickets: evidenceTickets, linkedPullRequests: [...linkedPullRequests].map(([url, current]) => ({ url, current })) },
    assignedTicketIndex: assignedJira.items.map(({ key }) => ({
      key, id: jiraCandidateId(key), deferred: sources.backlogTickets.has(key.toUpperCase()),
    })),
    freshness: { localDraftDate: sources.today.date ?? null, latestCompletedDate: sources.previousDate, externalEvidenceObservedAt: observedAt },
    requestBudget: {
      githubUser: args.offline ? 0 : 1, githubSearchPages: requested.searchPages,
      githubCurrentPullRequestMetadata: requested.metadataReads + linkedPullRequestReads,
      githubShortlistedChecksAndReviews: requested.detailReads * 2,
      jiraBatchSearch: hydrationKeys.length && !args.offline ? 1 : 0,
      assignedJiraSearch: args.offline ? 0 : 1, directJiraDetail: 0,
      concurrencyLimit: MAX_CONCURRENCY, timeoutMs: COMMAND_TIMEOUT_MS,
    },
    stats: { durationMs: Math.max(0, Date.now() - started) },
  }
}

export const journalMorningCli = async (args: string[] = process.argv.slice(2)): Promise<void> => {
  const parsed = parseMorningArguments(args)
  if (parsed.help) {
    console.log('Usage: journal:prepare --morning [--offline] [--date YYYY-MM-DD] [--limit 1..25] [--detail CANDIDATE_ID] [--ticket KEY ...] [--tickets-only]\n--tickets-only requires --ticket and skips local/GitHub reads.\nPR detail IDs use pr~OWNER~REPO~NUMBER; assigned Jira detail IDs use jira~KEY.\nRead-only: emits one compact JSON object and writes no files.')
    return
  }
  console.log(JSON.stringify(await collectJournalMorning({ args })))
}
