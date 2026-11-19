import { pathToFileURL } from 'url'
import * as path from 'path'
import * as fs from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import {
  appendToSection, mergeTaskProgressUpdates, normalizeTickets, parseTaskProgressUpdates, patchTaskLedger,
  readTaskMetadata, splitFrontmatter, taskProgressLines, taskLine, parseTaskContext, parseTaskNextAction,
  todayDraft, parseTaskRepo, type JournalTaskMetadata, type TaskNextAction,
} from './journal-tasks.ts'
import { parseJournalTasks, prepareJournal, splitJournal } from './format-journal-core.ts'
import { journalDate } from './journal-date.ts'
import { assertJournalBacklogTransactionClear } from './journal-transaction-guard.ts'

export interface CaptureOptions {
  summary: string
  confirm: boolean
  section?: string
  taskId?: string
  complete: boolean
  at?: string
  approveHash?: string
  /** Explicit existing draft date; supported by journal:add, not journal:capture. */
  targetDate?: string
  operation?: 'capture' | 'add'
  context?: string | null
  nextAction?: TaskNextAction | null
  /** Exact-task repo update; null explicitly clears it. */
  repo?: string | null
  metadata?: { ticket?: string; jira_url?: string; pr_url?: string; pr_author?: string; repo?: string }
}

const parseContext = (value: string): string => parseTaskContext(value)

const normalizeNewTask = (
  description: string,
  supplied: CaptureOptions['metadata'] = {},
): { text: string; metadata: NonNullable<CaptureOptions['metadata']> } => {
  const metadata: NonNullable<CaptureOptions['metadata']> = {}
  const jiraKey = (value: string): string | undefined => {
    try {
      const url = new URL(value)
      if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash ||
        !/(?:^|\.)atlassian\.net$/i.test(url.hostname)) return undefined
      return url.pathname.match(/^\/browse\/([A-Z][A-Z0-9]*-\d+)\/?$/i)?.[1].toUpperCase()
    } catch { return undefined }
  }
  const isPrUrl = (value: string): boolean => {
    try {
      const url = new URL(value)
      return url.protocol === 'https:' && !url.username && !url.password && !url.port && !url.search && !url.hash &&
        url.hostname.toLowerCase() === 'github.com' && /^\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d+\/?$/.test(url.pathname)
    } catch { return false }
  }
  const links: { jira?: string; pr?: string } = {}
  const cleanLink = (original: string): string | undefined => {
    const url = original.replace(/[.,;!?]+$/, '')
    if (jiraKey(url)) {
      if (links.jira && links.jira !== url && jiraKey(links.jira) !== jiraKey(url)) throw new Error('Task description contains conflicting Jira URLs.')
      links.jira = url
      return ''
    }
    if (isPrUrl(url)) {
      if (links.pr && links.pr !== url) throw new Error('Task description contains conflicting pull-request URLs.')
      links.pr = url
      return ''
    }
    return undefined
  }
  let text = description.replace(/\[([^\]]*)\]\((https:\/\/[^)\s]+)\)/g, (whole, label: string, url: string) => {
    return cleanLink(url) === '' ? label : whole
  }).replace(/https:\/\/[^\s)\]>]+/g, (url) => cleanLink(url) ?? url).replace(/\s+/g, ' ').trim()
  text = normalizeTickets(text)
  if (!text || /[\r\n]/.test(text) || /^\s*(?:[-*+]\s+\[[ xX]\]|#{1,6}\s+)/.test(text) || /<!--|-->|\b(?:task[-_ ]?id|id)\s*[:=]/i.test(text)) {
    throw new Error('Task description must be meaningful single-line text without task or heading syntax.')
  }
  const textTickets = [...text.matchAll(/\b[A-Z][A-Z0-9]*-\d+\b/gi)].map((match) => match[0].toUpperCase())
  if (new Set(textTickets).size > 1) throw new Error('Task description contains multiple Jira ticket keys.')
  const explicitTicket = supplied?.ticket?.trim().toUpperCase()
  if (explicitTicket && !/^[A-Z][A-Z0-9]*-\d+$/.test(explicitTicket)) throw new Error('Task metadata ticket must be a valid Jira key.')
  const suppliedJiraKey = supplied?.jira_url ? jiraKey(supplied.jira_url) : undefined
  if (supplied?.jira_url && !suppliedJiraKey) throw new Error('Task metadata jira_url must be a valid HTTPS Jira browse URL.')
  const linkedJiraKey = links.jira ? jiraKey(links.jira) : undefined
  const ticket = explicitTicket ?? textTickets[0] ?? suppliedJiraKey ?? linkedJiraKey
  if (textTickets[0] && ticket !== textTickets[0]) throw new Error('Explicit ticket does not match the ticket in the task description.')
  if (suppliedJiraKey && ticket !== suppliedJiraKey || linkedJiraKey && ticket !== linkedJiraKey) throw new Error('Explicit ticket does not match the Jira URL.')
  const prUrl = supplied?.pr_url ?? links.pr
  if (prUrl && !isPrUrl(prUrl)) throw new Error('Task metadata pr_url must be a valid HTTPS GitHub pull-request URL.')
  if (supplied?.pr_url && links.pr && supplied.pr_url !== links.pr) throw new Error('Conflicting pull-request URLs.')
  if (supplied?.pr_author && !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37})$/.test(supplied.pr_author)) throw new Error('Task metadata pr_author must be a valid GitHub login.')
  if (supplied?.repo !== undefined) metadata.repo = parseTaskRepo(supplied.repo)
  if (ticket) {
    metadata.ticket = ticket
    metadata.jira_url = `https://lightspeedhq.atlassian.net/browse/${ticket}`
  } else if (supplied?.jira_url ?? links.jira) metadata.jira_url = supplied?.jira_url ?? links.jira
  if (prUrl) metadata.pr_url = prUrl
  if (supplied?.pr_author) metadata.pr_author = supplied.pr_author
  return { text, metadata }
}

export interface CaptureResult {
  raw: string
  message: string
}

const usage = () => console.log(`Usage: journal-capture [--section SECTION] [--task-id ID [--complete]] SUMMARY

Capture an outcome in today's draft. Without --task-id, an outcome bullet is
added and no task is changed. With --task-id, append the outcome to that exact
task; add --complete only when intentionally completing it.
Preview is the default. To apply an exact preview, pass --confirm --at ISO
--approve-hash SHA256 with the same capture options and summary.`)

export const parseCaptureArgs = (args: string[]): CaptureOptions => {
  let confirm = false
  let complete = false
  let section: string | undefined
  let taskId: string | undefined
  let at: string | undefined
  let approveHash: string | undefined
  const summary: string[] = []

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (arg === '--confirm') {
      if (confirm) throw new Error('--confirm may only be specified once.')
      confirm = true
    } else if (arg === '--complete') {
      if (complete) throw new Error('--complete may only be specified once.')
      complete = true
    } else if (arg === '--section' || arg === '--task-id') {
      const value = args[index + 1]?.trim()
      if (!value || value.startsWith('-') || /[\r\n]/.test(value)) {
        throw new Error(`${arg} requires a non-empty single-line value.`)
      }
      if (arg === '--section') {
        if (section !== undefined) throw new Error('--section may only be specified once.')
        section = value
      } else {
        if (taskId !== undefined) throw new Error('--task-id may only be specified once.')
        taskId = value
      }
      index += 1
    } else if (arg === '--at' || arg === '--approve-hash') {
      const value = args[index + 1]?.trim()
      if (!value || value.startsWith('-')) throw new Error(`${arg} requires a value.`)
      if (arg === '--at') {
        if (at !== undefined) throw new Error('--at may only be specified once.')
        at = value
      } else {
        if (approveHash !== undefined) throw new Error('--approve-hash may only be specified once.')
        approveHash = value
      }
      index += 1
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}. Use --help for usage.`)
    } else {
      summary.push(arg)
    }
  }

  const text = summary.join(' ').trim()
  if (!text) throw new Error('A summary is required. Use --help for usage.')
  if (/[\r\n]/.test(text) || /^\s*(?:[-*+]\s+\[[ xX]\]|#{1,6}\s+)/.test(text)) {
    throw new Error('Summary must be a single line without task or heading syntax.')
  }
  if (/<!--|-->|\b(?:task[-_ ]?id|id)\s*[:=]/i.test(text)) {
    throw new Error('Summary must not contain HTML comments or task identifier syntax.')
  }
  if (complete && !taskId) throw new Error('--complete requires an explicit --task-id.')
  if (confirm && (!at || !approveHash)) {
    throw new Error('--confirm requires both --at and --approve-hash from the exact preview.')
  }
  if (at) {
    const parsedAt = new Date(at)
    if (Number.isNaN(parsedAt.getTime()) || parsedAt.toISOString() !== at) {
      throw new Error('--at must be a canonical ISO timestamp.')
    }
  }
  if (approveHash && !/^[a-f0-9]{64}$/.test(approveHash)) {
    throw new Error('--approve-hash must be a 64-character lowercase SHA-256 hash.')
  }
  if (!confirm && (at || approveHash)) {
    throw new Error('--at and --approve-hash are only valid with --confirm.')
  }
  return {
    summary: normalizeTickets(text), confirm, complete,
    ...(section ? { section } : {}), ...(taskId ? { taskId } : {}),
    ...(at ? { at } : {}), ...(approveHash ? { approveHash } : {}),
  }
}

/** Purely transform a draft; targeting is always by exact stable task ID. */
export const captureOutcome = (
  raw: string,
  options: Pick<CaptureOptions, 'summary' | 'section' | 'taskId' | 'complete' | 'operation' | 'context' | 'nextAction' | 'repo' | 'metadata'>,
  date = journalDate(),
): CaptureResult => {
  const { frontmatter, body } = splitFrontmatter(raw)
  if (!frontmatter) throw new Error('Malformed journal frontmatter.')
  const summary = normalizeTickets(options.summary.trim())
  const isAdd = options.operation === 'add'
  if (options.repo !== undefined && options.repo !== null) parseTaskRepo(options.repo)
  if ((!summary && !(isAdd && options.taskId && (options.context !== undefined || options.nextAction !== undefined || options.repo !== undefined || options.complete))) || /[\r\n]/.test(summary) || /^\s*(?:[-*+]\s+\[[ xX]\]|#{1,6}\s+)/.test(summary)) {
    throw new Error('Summary must be a non-empty single-line value without task or heading syntax.')
  }
  if (/<!--|-->|\b(?:task[-_ ]?id|id)\s*[:=]/i.test(summary)) {
    throw new Error('Summary must not contain HTML comments or task identifier syntax.')
  }
  if (options.complete && !options.taskId) throw new Error('--complete requires an explicit --task-id.')
  if (options.context !== undefined && options.context !== null) parseContext(options.context)
  const nextAction = options.nextAction !== undefined && options.nextAction !== null
    ? parseTaskNextAction(options.nextAction) : options.nextAction

  if (isAdd && !options.taskId) {
    const section = options.section ?? 'Projects'
    if (/^[#\s]*$/.test(section) || /[\r\n]/.test(section) || section.startsWith('-')) {
      throw new Error('Section must be a non-empty single-line heading.')
    }
    const sectionHeadings = [...body.matchAll(/^##\s+(.+?)\s*$/gm)].map((match) => match[1].trim().toLowerCase())
    if (sectionHeadings.filter((heading) => heading === section.toLowerCase()).length > 1) {
      throw new Error(`Today's draft has ambiguous case-insensitive section headings for "${section}".`)
    }
    const normalized = normalizeNewTask(summary, options.metadata)
    const bodyTasks = /^##(?:\s|$)/m.test(body) ? parseJournalTasks(body, date).tasks : []
    const ledger = readTaskMetadata(frontmatter, date)
    const matchingBodyTasks = bodyTasks.filter((task) =>
      task.section.toLowerCase() === section.toLowerCase() && task.text.toLowerCase() === normalized.text.toLowerCase())
    const matchingLedger = [...ledger.values()].filter((task) =>
      task.section.toLowerCase() === section.toLowerCase() && task.text.toLowerCase() === normalized.text.toLowerCase())
    const matchesById = new Map([...matchingBodyTasks.map((task) => [task.id, task] as const), ...matchingLedger.map((task) => [task.id, task] as const)])
    if (matchesById.size > 1) {
      throw new Error(`Multiple tasks already match "${normalized.text}" in ${section}; use --task-id to select the exact task.`)
    }
    if (matchesById.size === 1) {
      const [existingId, existing] = [...matchesById.entries()][0]
      const existingMetadata = ledger.get(existingId)
      if (!matchingBodyTasks.some((task) => task.id === existingId)) {
        throw new Error(`Task metadata already exists without a matching checkbox for "${normalized.text}"; repair the task before adding it again.`)
      }
      const requestedFields = normalized.metadata
      const storedFields = {
        ...(existingMetadata?.ticket ?? existing.ticket ? { ticket: existingMetadata?.ticket ?? existing.ticket } : {}),
        ...(existingMetadata?.jira_url ?? existing.jira_url ? { jira_url: existingMetadata?.jira_url ?? existing.jira_url } : {}),
        ...(existingMetadata?.pr_url ?? existing.pr_url ? { pr_url: existingMetadata?.pr_url ?? existing.pr_url } : {}),
        ...(existingMetadata?.pr_author ? { pr_author: existingMetadata.pr_author } : {}),
        ...(existingMetadata?.repo ? { repo: existingMetadata.repo } : {}),
      }
      const compareFields = new Set([...Object.keys(requestedFields), ...Object.keys(options.metadata ?? {})])
      const changedMetadata = [...compareFields].some((key) =>
        (requestedFields as Record<string, string | undefined>)[key] !== (storedFields as Record<string, string | undefined>)[key])
      const changedContext = options.context !== undefined && options.context !== null &&
        parseContext(options.context) !== existingMetadata?.context
      const changedNextAction = nextAction !== undefined && nextAction !== null &&
        JSON.stringify(nextAction) !== JSON.stringify(existingMetadata?.next_action)
      if (changedMetadata || changedContext || changedNextAction) {
        throw new Error(`Task "${existingId}" already exists with different metadata or context; use --task-id ${existingId} for context/next-action edits and reconcile link/author metadata explicitly.`)
      }
      return { raw, message: `Task already exists in ${section}: ${normalized.text}` }
    }
    const usedIds = new Set([...bodyTasks.map((task) => task.id), ...ledger.keys()])
    const line = taskLine(normalized.text, section, date, usedIds)
    const id = line.match(/<!-- task-id: ([^ ]+) -->/)?.[1]
    if (!id) throw new Error('Unable to generate a stable task ID.')
    ledger.set(id, {
      id, section, text: normalized.text, status: 'open', ...normalized.metadata,
      ...(options.context !== undefined && options.context !== null ? { context: parseContext(options.context) } : {}),
      ...(nextAction ? { next_action: nextAction } : {}),
    })
    return {
      raw: `${patchTaskLedger(frontmatter, [...ledger.values()])}${appendToSection(body, section, [line])}`,
      message: `Task added to ${section}: ${normalized.text}`,
    }
  }

  if (options.taskId) {
    const lines = body.split(/\r?\n/)
    const parsed = parseJournalTasks(body, date)
    const matches = parsed.tasks.filter((task) => task.id === options.taskId)
    if (!matches.length) throw new Error(`No task found with task-id "${options.taskId}".`)
    if (matches.length > 1) throw new Error(`Multiple tasks have task-id "${options.taskId}"; refusing an ambiguous target.`)
    const match = matches[0]
    const existingMetadata = readTaskMetadata(frontmatter)
    const parked = existingMetadata.get(match.id) ?? [...existingMetadata.values()].find((entry) => entry.section === match.section && entry.text === match.text)
    if (parked?.status === 'on-hold') throw new Error(`On-hold task ${match.id} must be activated from the backlog before capture.`)
    const datedSummary = summary.match(/^(\d{4}-\d{2}-\d{2}):\s+(.+)$/)
    const update = summary ? datedSummary
      ? parseTaskProgressUpdates([{ date: datedSummary[1], text: datedSummary[2] }])[0]
      : parseTaskProgressUpdates([{ text: summary }])[0] : undefined
    if (options.complete && !match.completed) {
      const lineIndex = match.sourceLineIndex as number
      lines[lineIndex] = lines[lineIndex].replace(/^([ \t]*[-*+]\s+\[) (\])/, '$1x$2')
    }
    let insertIndex = (match.sourceLineIndex as number) + 1
    while (insertIndex < lines.length && !/^\s+[-*+]\s+\[[ xX]\]/.test(lines[insertIndex]) &&
      lines[insertIndex].trim() && /^\s+\S/.test(lines[insertIndex])) insertIndex += 1
    const taskLine = lines[match.sourceLineIndex as number]
    const taskIndent = taskLine.match(/^[ \t]*/)?.[0] ?? ''
    if (update) lines.splice(insertIndex, 0, ...taskProgressLines([update], `${taskIndent}  `))
    const metadata = existingMetadata
    const reconciledTasks = parseJournalTasks(lines.join('\n'), date).tasks
    const ledger = new Map(metadata)
    for (const task of reconciledTasks) {
      const textMatches = [...metadata.values()].filter((entry) =>
        entry.section.toLowerCase() === task.section.toLowerCase() && entry.text.toLowerCase() === task.text.toLowerCase())
      const prior = metadata.get(task.id) ?? (textMatches.length === 1 ? textMatches[0] : undefined)
      if (!metadata.has(task.id) && textMatches.length > 1) {
        throw new Error(`Task metadata is ambiguous for task "${task.id}"; refusing capture.`)
      }
      const updates = mergeTaskProgressUpdates(prior?.updates, task.updates)
      const taskMetadata: JournalTaskMetadata = {
        ...prior,
        id: task.id,
        section: task.section,
        text: task.text,
        status: task.completed ? 'completed' : 'open',
        ...(task.ticket ? { ticket: task.ticket } : prior?.ticket ? { ticket: prior.ticket } : {}),
        ...(task.session_id ? { session_id: task.session_id } : prior?.session_id ? { session_id: prior.session_id } : {}),
        ...(updates.length ? { updates } : {}),
        ...(task.id === match.id && options.context !== undefined && options.context !== null
          ? { context: parseContext(options.context) } : {}),
        ...(task.id === match.id && options.context === null ? { context: undefined } : {}),
        ...(task.id === match.id && nextAction !== undefined && nextAction !== null
          ? { next_action: nextAction } : {}),
        ...(task.id === match.id && nextAction === null ? { next_action: undefined } : {}),
        ...(task.id === match.id && typeof options.repo === 'string' ? { repo: parseTaskRepo(options.repo) } : {}),
        ...(task.id === match.id && options.repo === null ? { repo: undefined } : {}),
      }
      if (prior && prior.id !== task.id) ledger.delete(prior.id)
      ledger.set(task.id, taskMetadata)
    }
    const patchedFrontmatter = patchTaskLedger(frontmatter, [...ledger.values()])
    return {
      raw: `${patchedFrontmatter}${lines.join('\n')}`,
      message: options.complete
        ? !match.completed ? `Completed task in ${match.section}: ${match.text}` : `Task already completed in ${match.section}: ${match.text}`
        : update ? `Recorded progress in ${match.section}: ${match.text}` : `Updated task details in ${match.section}: ${match.text}`,
    }
  }

  const target = options.section ?? (summary.match(/\bLRX-\d+\b/i) ? 'External Requests' : 'Projects')
  return {
    raw: `${frontmatter}${appendToSection(body, target, [`- ${summary}`])}`,
    message: `Session outcome added to ${target}.`,
  }
}

const sha256 = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex')
const stableJson = (value: unknown): string => JSON.stringify(value)
const CAPTURE_PIPELINE_FILES = [
  'journal-capture.ts', 'journal-add.ts', 'journal-tasks.ts', 'format-journal-core.ts', 'journal-date.ts', 'entries.ts',
]

const capturePipelineFingerprint = (): string => {
  const sourceDirectory = path.dirname(fileURLToPath(import.meta.url))
  const sources = CAPTURE_PIPELINE_FILES.map((filename) => fs.readFileSync(path.join(sourceDirectory, filename)))
  return sha256(Buffer.concat(sources.flatMap((source) => [source, Buffer.from([0])])))
}

const readCaptureSource = async (filePath: string): Promise<{ sourceHash: string | null; raw: string }> => {
  try {
    const stat = fs.lstatSync(filePath)
    if (stat.isSymbolicLink() || !stat.isFile()) throw new Error(`Refusing non-file or symlink journal draft: ${filePath}`)
    const bytes = await readFile(filePath)
    return { sourceHash: sha256(bytes), raw: bytes.toString('utf8') }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return { sourceHash: null, raw: '' }
  }
}

const approvalHash = (
  sourceHash: string | null,
  targetPath: string,
  date: string,
  options: Pick<CaptureOptions, 'summary' | 'section' | 'taskId' | 'complete' | 'operation' | 'context' | 'nextAction' | 'repo' | 'metadata' | 'targetDate'>,
  at: string,
  result: CaptureResult,
): string => sha256(stableJson({
  source: sourceHash,
  targetPath,
  date,
  at,
  options: {
    summary: options.summary, section: options.section ?? null, taskId: options.taskId ?? null,
    complete: options.complete, operation: options.operation ?? 'capture',
    targetDate: options.targetDate === undefined ? { unset: true } : options.targetDate,
    context: options.context === undefined ? { unset: true } : options.context,
    nextAction: options.nextAction === undefined ? { unset: true } : options.nextAction,
    repo: options.repo === undefined ? { unset: true } : options.repo,
    metadata: options.metadata ?? null,
  },
  result: result.raw,
  message: result.message,
  pipeline: capturePipelineFingerprint(),
}))

/** A deterministic unified diff with no context lines, to avoid printing unrelated journal content. */
const captureDiff = (targetPath: string, before: string, after: string, newFile = false): string => {
  const oldLines = newFile ? [] : before.split('\n')
  const newLines = after.split('\n')
  const width = newLines.length + 1
  const lengths = new Uint32Array((oldLines.length + 1) * width)
  for (let oldIndex = oldLines.length - 1; oldIndex >= 0; oldIndex -= 1) {
    for (let newIndex = newLines.length - 1; newIndex >= 0; newIndex -= 1) {
      const offset = oldIndex * width + newIndex
      lengths[offset] = oldLines[oldIndex] === newLines[newIndex]
        ? lengths[(oldIndex + 1) * width + newIndex + 1] + 1
        : Math.max(lengths[(oldIndex + 1) * width + newIndex], lengths[offset + 1])
    }
  }

  const hunks: Array<{ oldStart: number; newStart: number; removed: string[]; added: string[] }> = []
  let oldIndex = 0
  let newIndex = 0
  while (oldIndex < oldLines.length || newIndex < newLines.length) {
    if (oldIndex < oldLines.length && newIndex < newLines.length && oldLines[oldIndex] === newLines[newIndex]) {
      oldIndex += 1
      newIndex += 1
      continue
    }
    const hunk = { oldStart: oldIndex, newStart: newIndex, removed: [] as string[], added: [] as string[] }
    while (oldIndex < oldLines.length || newIndex < newLines.length) {
      if (oldIndex < oldLines.length && newIndex < newLines.length && oldLines[oldIndex] === newLines[newIndex]) break
      const oldRemaining = oldIndex < oldLines.length ? lengths[(oldIndex + 1) * width + newIndex] : -1
      const newRemaining = newIndex < newLines.length ? lengths[oldIndex * width + newIndex + 1] : -1
      if (oldIndex < oldLines.length && (newIndex >= newLines.length || oldRemaining >= newRemaining)) {
        hunk.removed.push(oldLines[oldIndex])
        oldIndex += 1
      } else {
        hunk.added.push(newLines[newIndex])
        newIndex += 1
      }
    }
    hunks.push(hunk)
  }

  if (!hunks.length) return '(no content changes)'
  const range = (start: number, count: number) => `${count === 0 ? start : start + 1},${count}`
  return [
    `--- ${newFile ? '/dev/null' : targetPath}`,
    `+++ ${targetPath}`,
    ...hunks.flatMap(({ oldStart, newStart, removed, added }) => [
      `@@ -${range(oldStart, removed.length)} +${range(newStart, added.length)} @@`,
      ...removed.map((line) => `-${line}`),
      ...added.map((line) => `+${line}`),
    ]),
  ].join('\n')
}

export const runCapture = async (
  options: CaptureOptions,
  dependencies: {
    now?: Date
    journalDir?: string
    logger?: Pick<Console, 'log'>
  } = {},
): Promise<CaptureResult> => {
  const now = dependencies.now ?? new Date()
  const at = options.at ?? now.toISOString()
  if (options.confirm && (!options.at || !options.approveHash)) {
    throw new Error('--confirm requires both --at and --approve-hash from the exact preview.')
  }
  if (options.at) {
    const parsedAt = new Date(options.at)
    if (Number.isNaN(parsedAt.getTime()) || parsedAt.toISOString() !== options.at) {
      throw new Error('--at must be a canonical ISO timestamp.')
    }
  }
  if (options.approveHash && !/^[a-f0-9]{64}$/.test(options.approveHash)) {
    throw new Error('--approve-hash must be a 64-character lowercase SHA-256 hash.')
  }
  if (!options.confirm && (options.at || options.approveHash)) {
    throw new Error('--at and --approve-hash are only valid with --confirm.')
  }
  if (options.confirm && journalDate(now) !== journalDate(new Date(at))) {
    throw new Error('Preview date has rolled over in America/Toronto; create a fresh preview.')
  }
  if (options.targetDate !== undefined && options.operation !== 'add') {
    throw new Error('Explicit --date is only supported by journal:add.')
  }
  const date = options.targetDate ?? journalDate(new Date(at))
  if (options.targetDate !== undefined) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`Invalid --date value: ${date}`)
    const parsedDate = new Date(`${date}T00:00:00.000Z`)
    if (Number.isNaN(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10) !== date) {
      throw new Error(`Invalid --date value: ${date}`)
    }
    if (date > journalDate(now)) throw new Error(`--date cannot be in the future: ${date}`)
  }
  const journalDir = dependencies.journalDir
  const projectRoot = journalDir ? path.resolve(journalDir, '..', '..') : process.cwd()
  assertJournalBacklogTransactionClear(projectRoot)
  let draft: { filePath: string; raw: string }
  if (options.targetDate !== undefined) {
    const explicitDraftPath = path.join(journalDir ?? path.join(process.cwd(), 'content', 'journal'), `${date}.draft.md`)
    const publishedPath = path.join(path.dirname(explicitDraftPath), `${date}.md`)
    try {
      fs.lstatSync(publishedPath)
      throw new Error(`Published journal already exists: ${publishedPath}`)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    try {
      const stat = fs.lstatSync(explicitDraftPath)
      if (stat.isSymbolicLink() || !stat.isFile()) throw new Error(`Refusing non-file or symlink journal draft: ${explicitDraftPath}`)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(`No existing journal draft found for ${date}.`)
      throw error
    }
    draft = { filePath: explicitDraftPath, raw: '' }
  } else {
    draft = await todayDraft(false, new Date(at), journalDir)
  }
  const targetPath = path.resolve(draft.filePath)
  const parentPath = path.dirname(targetPath)
  if (fs.existsSync(parentPath)) {
    const parentStat = fs.lstatSync(parentPath)
    if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) throw new Error(`Refusing non-directory or symlink journal directory: ${parentPath}`)
  }
  const current = await readCaptureSource(draft.filePath)
  if (options.targetDate !== undefined && current.sourceHash === null) {
    throw new Error(`No existing journal draft found for ${date}.`)
  }
  const sourceHash = current.sourceHash
  const before = sourceHash === null ? draft.raw : current.raw
  if (options.targetDate !== undefined) {
    const { frontmatter } = splitJournal(before)
    const createdAt = frontmatter.match(/^created_at\s*:\s*(?:"([^"]+)"|'([^']+)'|(\S+))\s*$/m)?.slice(1).find(Boolean)
    if (createdAt) {
      const created = new Date(createdAt)
      if (Number.isNaN(created.getTime()) || journalDate(created) !== date) {
        throw new Error(`Journal draft date does not match ${date}.`)
      }
    }
    // Reuse publication-time validation for canonical task statuses and task metadata.
    prepareJournal(before, date)
  }
  const result = captureOutcome(before, options, date)
  const expectedHash = approvalHash(sourceHash, targetPath, date, options, at, result)
  const logger = dependencies.logger ?? console
  if (options.confirm) {
    if (!/^[a-f0-9]{64}$/.test(options.approveHash ?? '')) {
      throw new Error('--approve-hash must be a 64-character lowercase SHA-256 hash.')
    }
    if (expectedHash !== options.approveHash) {
      throw new Error('Approval hash does not match this exact preview; inputs or source files changed.')
    }
    const latest = await readCaptureSource(draft.filePath)
    if (latest.sourceHash !== sourceHash || latest.raw !== current.raw) {
      throw new Error('Selected draft changed since preview; create a fresh preview.')
    }
    if (before !== result.raw) {
      const directory = path.dirname(draft.filePath)
      if (fs.existsSync(directory)) {
        const directoryStat = fs.lstatSync(directory)
        if (directoryStat.isSymbolicLink() || !directoryStat.isDirectory()) throw new Error(`Refusing non-directory or symlink journal directory: ${directory}`)
      } else fs.mkdirSync(directory, { recursive: true })
      const immediatelyBeforeWrite = await readCaptureSource(draft.filePath)
      if (immediatelyBeforeWrite.sourceHash !== sourceHash || immediatelyBeforeWrite.raw !== current.raw) {
        throw new Error('Selected draft changed during apply; create a fresh preview.')
      }
      const temporary = path.join(directory, `.${path.basename(draft.filePath)}.${randomUUID()}.capture.tmp`)
      try {
        const mode = sourceHash === null ? 0o644 : fs.statSync(draft.filePath).mode & 0o777
        fs.writeFileSync(temporary, result.raw, { encoding: 'utf8', flag: 'wx', mode })
        const rechecked = await readCaptureSource(draft.filePath)
        if (rechecked.sourceHash !== sourceHash || rechecked.raw !== current.raw) {
          throw new Error('Selected draft changed during apply; create a fresh preview.')
        }
        if (sourceHash === null) {
          fs.linkSync(temporary, draft.filePath)
          fs.unlinkSync(temporary)
        } else {
          fs.renameSync(temporary, draft.filePath)
        }
      } finally {
        try { fs.unlinkSync(temporary) } catch { /* renamed or removed */ }
      }
      logger.log(result.message)
      logger.log(`Updated ${draft.filePath}`)
    } else {
      logger.log(result.message)
      logger.log('No changes needed.')
    }
  } else {
    logger.log(result.message)
    logger.log(`Dry run: ${targetPath} (${date}); no changes written.`)
    logger.log(`Source SHA-256: ${sourceHash ?? 'absent'}`)
    logger.log(captureDiff(targetPath, sourceHash === null ? '' : current.raw, result.raw, sourceHash === null))
    logger.log(`Preview approval inputs (not proof of human consent): --at ${at} --approve-hash ${expectedHash}`)
  }
  return result
}

export const main = async () => {
  const args = process.argv.slice(2)
  if (args.includes('--help') || args.includes('-h')) { usage(); return }
  await runCapture(parseCaptureArgs(args))
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main().catch((error) => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1 })
}
