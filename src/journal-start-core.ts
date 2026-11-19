import * as fs from 'node:fs'
import * as path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { buildJournalEntry } from './entries.ts'
import { parseJournalTasks } from './format-journal-core.ts'
import { journalDate } from './journal-date.ts'
import { activatedBacklogContent, readJournalBacklog, writeJournalPair, BACKLOG_RELATIVE_PATH } from './journal-backlog.ts'
import {
  patchTaskLedger,
  readTaskMetadata,
  mergeTaskProgressUpdates,
  withTaskId,
  parseTaskContext,
  parseTaskNextAction,
  parseTaskRepo,
  isSafeTaskId,
  type JournalTaskMetadata,
  type TaskNextAction,
} from './journal-tasks.ts'

export type JournalStartOptions = {
  section?: string
  carryIds: string[]
  backlogIds?: string[]
  carryUpdates?: Array<{ id: string; text?: string; context?: string | null }>
  followUpId?: string
  moveCarries?: boolean
  descriptions: string[]
  taskMetadata?: JournalStartTaskMetadata[]
}

export type JournalStartTaskMetadata = {
  ticket?: string
  jira_url?: string
  pr_url?: string
  pr_author?: string
  repo?: string
  context?: string
  next_action?: TaskNextAction
  follow_up_of?: string
}

export type JournalStartPreview = {
  date: string
  at: string
  draftPath: string
  before: string
  after: string
  preview: string
  approveHash: string
  sourceFingerprints: { draft: string | null; previous: { path: string; sha256: string } | null; backlog?: string | null; pipeline: string }
  backlogBefore?: string | null
  backlogAfter?: string
}

export type JournalStartDependencies = {
  projectRoot: string
  options: JournalStartOptions
  now?: Date
}

export type ApplyJournalStartDependencies = JournalStartDependencies & {
  at: string
  approveHash: string
}

const sha256 = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex')
const stableJson = (value: unknown): string => JSON.stringify(value)
const PIPELINE_FILES = ['journal-start.ts', 'journal-start-core.ts', 'journal-preview.ts', 'journal-backlog.ts', 'journal-backlog-cli.ts', 'journal-transaction-guard.ts', 'journal-tasks.ts', 'format-journal-core.ts', 'entries.ts', 'journal-date.ts']

const pipelineFingerprint = (): string => {
  const sourceDirectory = path.dirname(fileURLToPath(import.meta.url))
  const sources = PIPELINE_FILES.map((filename) => fs.readFileSync(path.join(sourceDirectory, filename)))
  return sha256(Buffer.concat(sources.flatMap((source) => [source, Buffer.from([0])])))
}

const assertDirectory = (filePath: string): void => {
  const stat = fs.lstatSync(filePath)
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`Refusing non-directory or symlink path: ${filePath}`)
}

const assertRegularFile = (filePath: string): void => {
  const stat = fs.lstatSync(filePath)
  if (stat.isSymbolicLink() || !stat.isFile()) throw new Error(`Refusing non-file or symlink path: ${filePath}`)
}

const pathExists = (filePath: string): boolean => {
  try { fs.lstatSync(filePath); return true } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

const safeJournalDirectory = (projectRoot: string, allowMissing: boolean): string => {
  const root = path.resolve(projectRoot)
  assertDirectory(root)
  const content = path.join(root, 'content')
  const journal = path.join(content, 'journal')
  if (!pathExists(content)) {
    if (!allowMissing) throw new Error(`Journal directory does not exist: ${journal}`)
    return journal
  }
  assertDirectory(content)
  if (!pathExists(journal)) {
    if (!allowMissing) throw new Error(`Journal directory does not exist: ${journal}`)
    return journal
  }
  assertDirectory(journal)
  return journal
}

const maybeReadRegularFile = (filePath: string): string | null => {
  if (!pathExists(filePath)) return null
  assertRegularFile(filePath)
  return fs.readFileSync(filePath, 'utf8')
}

const latestCompletedPath = (journalDirectory: string, date: string): string | null => {
  if (!pathExists(journalDirectory)) return null
  const candidates = fs.readdirSync(journalDirectory)
    .filter((filename) => /^\d{4}-\d{2}-\d{2}\.md$/.test(filename))
    .map((filename) => filename.slice(0, -3))
    .filter((candidateDate) => candidateDate < date)
    .sort()
  return candidates.length ? path.join(journalDirectory, `${candidates[candidates.length - 1]}.md`) : null
}

const canonicalAt = (value: string): Date => {
  const date = new Date(value)
  if (Number.isNaN(date.getTime()) || date.toISOString() !== value) {
    throw new Error('--at must be a canonical ISO timestamp (for example 2026-10-22T15:04:05.000Z).')
  }
  return date
}

const longDate = (at: Date): string => new Intl.DateTimeFormat('en-US', {
  weekday: 'long', year: 'numeric', month: 'long', day: 'numeric', timeZone: 'America/Toronto',
}).format(at)

const updateTimestamp = (frontmatter: string, at: string): string => {
  const timestamp = `updated_at: ${JSON.stringify(at)}`
  if (/^updated_at\s*:/m.test(frontmatter)) return frontmatter.replace(/^updated_at\s*:[^\r\n]*/m, timestamp)
  const ending = frontmatter.includes('\r\n') ? '\r\n' : '\n'
  return frontmatter.replace(/\r?\n---\r?\n?$/, `${ending}${timestamp}${ending}---${ending}`)
}

const splitStartFrontmatter = (raw: string): { frontmatter: string; body: string } => {
  const match = raw.match(/^(---\r?\n[\s\S]*?\r?\n---\r?\n?)([\s\S]*)$/)
  return match ? { frontmatter: match[1], body: match[2] } : { frontmatter: '', body: raw }
}

type JournalLine = { content: string; ending: string }

const journalLines = (value: string): JournalLine[] => {
  const lines: JournalLine[] = []
  let start = 0
  for (let index = 0; index < value.length; index += 1) {
    if (value[index] !== '\n' && value[index] !== '\r') continue
    const ending = value.slice(index, value[index] === '\r' && value[index + 1] === '\n' ? index + 2 : index + 1)
    lines.push({ content: value.slice(start, index), ending })
    index += ending.length - 1
    start = index + 1
  }
  if (start < value.length) lines.push({ content: value.slice(start), ending: '' })
  return lines
}

const sectionFromHeading = (line: string): string | undefined => line.match(/^##\s+(.+?)\s*#*\s*$/)?.[1].trim()

const targetSection = (body: string, requested: string): { canonical: string; found: boolean } => {
  const matches = journalLines(body).map(({ content }) => sectionFromHeading(content))
    .filter((section): section is string => Boolean(section && section.toLowerCase() === requested.toLowerCase()))
  if (matches.length > 1) throw new Error(`Today's draft has ambiguous case-insensitive section headings for "${requested}".`)
  return { canonical: matches[0] ?? requested, found: matches.length === 1 }
}

const appendTargetTasks = (body: string, section: string, additions: string[]): string => {
  if (!additions.length) return body
  const lines = journalLines(body)
  const headingIndex = lines.findIndex(({ content }) => sectionFromHeading(content)?.toLowerCase() === section.toLowerCase())
  const ending = lines.find(({ ending }) => ending)?.ending ?? '\n'
  if (headingIndex < 0) {
    const separator = body ? (body.endsWith('\n') || body.endsWith('\r') ? '' : ending) : ''
    const prefix = body ? `${body}${separator}${ending}` : ''
    return `${prefix}## ${section}${ending}${ending}${additions.map((line) => `${line}${ending}`).join('')}`
  }
  let insertIndex = lines.findIndex(({ content }, index) => index > headingIndex && Boolean(sectionFromHeading(content)))
  if (insertIndex < 0) insertIndex = lines.length
  while (insertIndex > headingIndex + 1 && lines[insertIndex - 1].content.trim() === '') insertIndex -= 1
  const before = lines.slice(0, insertIndex)
  const after = lines.slice(insertIndex)
  if (before[before.length - 1]?.ending === '') before[before.length - 1].ending = ending
  const needsBlank = before.length > headingIndex + 1 && before[before.length - 1]?.content.trim() !== ''
  const inserted = [
    ...(needsBlank ? [{ content: '', ending }] : []),
    ...additions.map((content) => ({ content, ending })),
  ]
  return [...before, ...inserted, ...after].map(({ content, ending: lineEnding }) => `${content}${lineEnding}`).join('')
}

const taskIdComment = /<!--\s*(?:task[-_ ]?id|id)\s*[:=]?\s*([^>]+?)\s*-->/i
const withStableTaskId = (line: string, id: string): string => taskIdComment.test(line)
  ? line.replace(taskIdComment, `<!-- task-id: ${id} -->`)
  : withTaskId(line, id)

const withTaskDescription = (line: string, text: string): string => {
  const match = line.match(/^(\s*[-*+]\s+\[[ xX]\]\s+)(.*?)(\s+<!--\s*(?:task[-_ ]?id|id)\s*[:=]?.*?-->\s*)?$/i)
  return match ? `${match[1]}${text}${match[3] ?? ''}` : line
}

const collectorTaskId = (date: string, section: string, text: string): string => {
  const parsed = parseJournalTasks(`## ${section}\n- [ ] ${text}`, date)
  return parsed.tasks[0].id
}

const sameTask = (left: { section: string; text: string }, right: { section: string; text: string }): boolean =>
  left.section.toLowerCase() === right.section.toLowerCase() && left.text.trim().toLowerCase() === right.text.trim().toLowerCase()

const tasksFromCollector = (body: string, date: string) => {
  if (!/^##(?:\s|$)/m.test(body) && !/^\s*[-*+]\s+\[[ xX]\]/m.test(body)) return []
  return parseJournalTasks(body, date).tasks
}

type DiffEdit = { type: 'context' | 'add' | 'remove'; line: string }

const diffLines = (before: string, after: string): DiffEdit[] => {
  const lines = (content: string): string[] => {
    if (!content) return []
    const result = content.split(/\r?\n/)
    if (result[result.length - 1] === '') result.pop()
    return result
  }
  const left = lines(before)
  const right = lines(after)
  const trace: Array<Map<number, number>> = []
  const furthest = new Map<number, number>([[1, 0]])
  let finalDistance = 0
  outer: for (let distance = 0; distance <= left.length + right.length; distance += 1) {
    trace.push(new Map(furthest))
    for (let diagonal = -distance; diagonal <= distance; diagonal += 2) {
      const x = diagonal === -distance || (diagonal !== distance && (furthest.get(diagonal - 1) ?? -1) < (furthest.get(diagonal + 1) ?? -1))
        ? (furthest.get(diagonal + 1) ?? 0)
        : (furthest.get(diagonal - 1) ?? 0) + 1
      let nextX = x
      let nextY = nextX - diagonal
      while (nextX < left.length && nextY < right.length && left[nextX] === right[nextY]) {
        nextX += 1
        nextY += 1
      }
      furthest.set(diagonal, nextX)
      if (nextX >= left.length && nextY >= right.length) {
        finalDistance = distance
        break outer
      }
    }
  }

  let x = left.length
  let y = right.length
  const reversed: DiffEdit[] = []
  for (let distance = finalDistance; distance >= 0; distance -= 1) {
    const previous = trace[distance]
    const diagonal = x - y
    const previousDiagonal = diagonal === -distance || (diagonal !== distance && (previous.get(diagonal - 1) ?? -1) < (previous.get(diagonal + 1) ?? -1))
      ? diagonal + 1
      : diagonal - 1
    const previousX = previous.get(previousDiagonal) ?? 0
    const previousY = previousX - previousDiagonal
    while (x > previousX && y > previousY) {
      reversed.push({ type: 'context', line: left[x - 1] })
      x -= 1
      y -= 1
    }
    if (distance === 0) break
    if (x === previousX) {
      reversed.push({ type: 'add', line: right[y - 1] })
      y -= 1
    } else {
      reversed.push({ type: 'remove', line: left[x - 1] })
      x -= 1
    }
  }
  return reversed.reverse()
}

const fullDiff = (relativePath: string, before: string, after: string): string => {
  if (before === after) return `No changes needed: ${relativePath}`
  const edits = diffLines(before, after)
  const changedRanges: Array<{ start: number; end: number }> = []
  for (let index = 0; index < edits.length; index += 1) {
    if (edits[index].type === 'context') continue
    const start = Math.max(0, index - 3)
    const end = Math.min(edits.length, index + 4)
    const previous = changedRanges[changedRanges.length - 1]
    if (previous && start <= previous.end) previous.end = Math.max(previous.end, end)
    else changedRanges.push({ start, end })
  }
  let oldBefore = 0
  let newBefore = 0
  let rangeIndex = 0
  const hunkLines: string[] = []
  for (let index = 0; index < edits.length;) {
    const range = changedRanges[rangeIndex]
    if (!range || index < range.start) {
      if (edits[index].type !== 'add') oldBefore += 1
      if (edits[index].type !== 'remove') newBefore += 1
      index += 1
      continue
    }
    let oldCount = 0
    let newCount = 0
    for (let cursor = range.start; cursor < range.end; cursor += 1) {
      if (edits[cursor].type !== 'add') oldCount += 1
      if (edits[cursor].type !== 'remove') newCount += 1
    }
    const oldStart = oldBefore + (oldCount === 0 ? 0 : 1)
    const newStart = newBefore + (newCount === 0 ? 0 : 1)
    hunkLines.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`)
    for (; index < range.end; index += 1) {
      const edit = edits[index]
      hunkLines.push(`${edit.type === 'context' ? ' ' : edit.type === 'add' ? '+' : '-'}${edit.line}`)
      if (edit.type !== 'add') oldBefore += 1
      if (edit.type !== 'remove') newBefore += 1
    }
    rangeIndex += 1
  }
  return [
    `--- a/${relativePath}`,
    `+++ b/${relativePath}`,
    ...hunkLines,
  ].join('\n') + '\n'
}

const validHttpsUrl = (value: string): URL | null => {
  if (value !== value.trim() || /\s/.test(value)) return null
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash ? url : null
  } catch { return null }
}

const jiraUrlKey = (value: string): string | undefined => {
  const url = validHttpsUrl(value)
  if (!url || url.port || !/(?:^|\.)atlassian\.net$/i.test(url.hostname)) return undefined
  return url.pathname.match(/^\/browse\/([A-Z][A-Z0-9]*-\d+)\/?$/i)?.[1].toUpperCase()
}

const isPullRequestUrl = (value: string): boolean => {
  const url = validHttpsUrl(value)
  return Boolean(url && !url.port && url.hostname.toLowerCase() === 'github.com' && /^\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d+\/?$/.test(url.pathname))
}

const normalizeNewTask = (description: string, supplied: JournalStartTaskMetadata = {}): { text: string; metadata: JournalStartTaskMetadata } => {
  const links: JournalStartTaskMetadata = {}
  const extract = (value: string): string => {
    const trimmed = value.replace(/[.,;!?]+$/, '')
    if (isPullRequestUrl(trimmed)) {
      if (links.pr_url && links.pr_url !== trimmed) throw new Error('Task description contains conflicting pull-request URLs.')
      links.pr_url = trimmed
      return ''
    }
    if (jiraUrlKey(trimmed)) {
      if (links.jira_url && links.jira_url !== trimmed) throw new Error('Task description contains conflicting Jira URLs.')
      links.jira_url = trimmed
      return ''
    }
    return value
  }
  let text = description.replace(/\[([^\]]*)\]\((https:\/\/[^)\s]+)\)/g, (whole, label: string, url: string) => {
    const extracted = extract(url)
    return extracted === '' ? label : whole
  })
  text = text.replace(/https:\/\/[^\s)\]>]+/g, (url) => extract(url))
  text = text.replace(/\s+/g, ' ').trim()
  if (!text) throw new Error('Task descriptions must contain meaningful text after removing metadata URLs.')

  const textTickets = [...text.matchAll(/\b[A-Z][A-Z0-9]*-\d+\b/gi)].map((match) => match[0].toUpperCase())
  const uniqueTextTickets = [...new Set(textTickets)]
  if (uniqueTextTickets.length > 1) throw new Error('Task description contains multiple Jira ticket keys; specify one ticket explicitly.')
  const ticket = supplied.ticket?.toUpperCase() ?? uniqueTextTickets[0] ?? jiraUrlKey(links.jira_url ?? '')
  if (supplied.ticket && !/^[A-Z][A-Z0-9]*-\d+$/i.test(supplied.ticket)) throw new Error('Task metadata ticket must be a valid Jira key.')
  if (supplied.ticket && uniqueTextTickets.length && supplied.ticket.toUpperCase() !== uniqueTextTickets[0]) {
    throw new Error('Explicit ticket does not match the ticket in the task description.')
  }
  const providedJira = supplied.jira_url ?? links.jira_url
  if (supplied.jira_url && !jiraUrlKey(supplied.jira_url)) throw new Error('Task metadata jira_url must be a valid HTTPS Jira browse URL.')
  if (providedJira && jiraUrlKey(providedJira) && ticket && jiraUrlKey(providedJira) !== ticket) {
    throw new Error('Explicit ticket does not match the Jira URL.')
  }
  if (supplied.pr_url && !isPullRequestUrl(supplied.pr_url)) throw new Error('Task metadata pr_url must be a valid HTTPS GitHub pull-request URL.')
  if (supplied.pr_author && !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37})$/.test(supplied.pr_author)) {
    throw new Error('Task metadata pr_author must be a valid GitHub login.')
  }
  if (supplied.jira_url && links.jira_url && supplied.jira_url !== links.jira_url && jiraUrlKey(supplied.jira_url) !== jiraUrlKey(links.jira_url)) {
    throw new Error('Task metadata jira_url conflicts with the Jira URL in the description.')
  }
  if (supplied.pr_url && links.pr_url && supplied.pr_url !== links.pr_url) throw new Error('Task metadata pr_url conflicts with the pull-request URL in the description.')
  const metadata: JournalStartTaskMetadata = {
    ...(ticket ? { ticket } : {}),
    ...((ticket ? `https://lightspeedhq.atlassian.net/browse/${ticket}` : (supplied.jira_url ?? links.jira_url))
      ? { jira_url: ticket ? `https://lightspeedhq.atlassian.net/browse/${ticket}` : (supplied.jira_url ?? links.jira_url) } : {}),
    ...((supplied.pr_url ?? links.pr_url) ? { pr_url: supplied.pr_url ?? links.pr_url } : {}),
    ...(supplied.pr_author ? { pr_author: supplied.pr_author } : {}),
    ...(supplied.repo !== undefined ? { repo: parseTaskRepo(supplied.repo) } : {}),
    ...(supplied.context ? { context: parseTaskContext(supplied.context) } : {}),
    ...(supplied.next_action ? { next_action: parseTaskNextAction(supplied.next_action) } : {}),
    ...(supplied.follow_up_of ? { follow_up_of: supplied.follow_up_of } : {}),
  }
  return { text, metadata }
}

const validateOptions = (options: JournalStartOptions): { section?: string; carryIds: string[]; backlogIds: string[]; carryUpdates: Array<{ id: string; text?: string; context?: string | null }>; followUpId?: string; moveCarries: boolean; descriptions: string[]; taskMetadata: JournalStartTaskMetadata[]; taskMetadataWasProvided: boolean } => {
  if (!Array.isArray(options.carryIds) || !Array.isArray(options.descriptions)) throw new Error('Invalid journal:start options.')
  if (options.taskMetadata !== undefined && (!Array.isArray(options.taskMetadata) || options.taskMetadata.length !== options.descriptions.length)) {
    throw new Error('Task metadata must have one entry per task description.')
  }
  if (options.moveCarries !== undefined && typeof options.moveCarries !== 'boolean') throw new Error('Invalid journal:start options.')
  const moveCarries = options.moveCarries ?? false
  const section = options.section?.trim()
  const backlogIds = options.backlogIds ?? []
  if (!Array.isArray(backlogIds)) throw new Error('Backlog IDs must be an array.')
  if ((options.carryIds.length || options.descriptions.length) && !section) {
    throw new Error('--section is required when carrying or adding tasks.')
  }
  if (new Set(backlogIds).size !== backlogIds.length) throw new Error('Selected backlog task IDs must be unique.')
  for (const id of backlogIds) if (!isSafeTaskId(id)) throw new Error(`Invalid backlog task ID: ${id}`)
  if (backlogIds.some((id) => options.carryIds.includes(id))) throw new Error('A task cannot be selected as both --carry and --backlog.')
  if (moveCarries && options.carryIds.length === 0) throw new Error('--move-carries requires at least one --carry task ID.')
  if (section && (/^[#\s]*$/.test(section) || /[\r\n]/.test(section) || section.startsWith('-'))) {
    throw new Error('Section must be a non-empty single-line heading.')
  }
  if (new Set(options.carryIds).size !== options.carryIds.length) throw new Error('Selected carry task IDs must be unique.')
  for (const id of options.carryIds) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(id)) throw new Error(`Invalid carry task ID: ${id}`)
  }
  if (options.followUpId !== undefined && !isSafeTaskId(options.followUpId)) throw new Error('Invalid follow-up task ID.')
  if (options.carryUpdates !== undefined && !Array.isArray(options.carryUpdates)) throw new Error('Carry updates must be an array.')
  const carryUpdates = options.carryUpdates ?? []
  const updateIds = new Set<string>()
  for (const update of carryUpdates) {
    if (!update || typeof update !== 'object' || !isSafeTaskId(update.id)) throw new Error('Invalid carry update.')
    if (Object.keys(update).some((key) => !['id', 'text', 'context'].includes(key))) throw new Error(`Carry update ${update.id} may only edit id, text, and context.`)
    if (updateIds.has(update.id)) throw new Error(`Carry update ${update.id} was selected more than once.`)
    updateIds.add(update.id)
    if (!options.carryIds.includes(update.id)) throw new Error(`Carry update ${update.id} requires the same selected --carry ID.`)
    if (update.text !== undefined) parseTaskContext(update.text)
    if (update.context !== undefined && update.context !== null) parseTaskContext(update.context)
    if (update.text === undefined && update.context === undefined) throw new Error(`Carry update ${update.id} must change text or context.`)
  }
  const taskMetadata = options.descriptions.map((description, index) => {
    if (typeof description !== 'string' || !description.trim() || /[\r\n]/.test(description)) {
      throw new Error('Task descriptions must be non-empty single-line values.')
    }
    const supplied = options.taskMetadata?.[index] ?? {}
    if (!supplied || typeof supplied !== 'object' || Array.isArray(supplied)) throw new Error('Invalid task metadata entry.')
    for (const key of Object.keys(supplied)) {
      if (!['ticket', 'jira_url', 'pr_url', 'pr_author', 'repo', 'context', 'next_action', 'follow_up_of'].includes(key)) throw new Error(`Unknown task metadata field: ${key}.`)
      const value = (supplied as Record<string, unknown>)[key]
      if (key === 'repo') parseTaskRepo(value)
      else if (key === 'next_action') parseTaskNextAction(value)
      else if (key === 'follow_up_of') {
        if (!isSafeTaskId(value)) throw new Error('Task metadata follow_up_of must be a valid task ID.')
      } else if (typeof value !== 'string' || !value.trim() || /[\r\n]/.test(value)) throw new Error(`Task metadata field ${key} must be a non-empty single-line string.`)
    }
    return normalizeNewTask(description, supplied)
  })
  return {
    ...(section ? { section } : {}), carryIds: [...options.carryIds], backlogIds: [...backlogIds], carryUpdates: carryUpdates.map((update) => ({ ...update })),
    ...(options.followUpId ? { followUpId: options.followUpId } : {}), moveCarries,
    descriptions: taskMetadata.map((task) => task.text), taskMetadata: taskMetadata.map((task) => task.metadata),
    taskMetadataWasProvided: options.taskMetadata !== undefined,
  }
}

const planJournalStart = (dependencies: JournalStartDependencies & { at: string }): JournalStartPreview => {
  const projectRoot = fs.realpathSync(path.resolve(dependencies.projectRoot))
  const atDate = canonicalAt(dependencies.at)
  const date = journalDate(atDate)
  const options = validateOptions(dependencies.options)
  const backlog = options.backlogIds.length ? readJournalBacklog(projectRoot) : null
  const backlogPath = path.join(projectRoot, BACKLOG_RELATIVE_PATH)
  const backlogBefore = backlog ? maybeReadRegularFile(backlogPath) : null
  const selectedBacklog = backlog ? options.backlogIds.map((id) => {
    const entry = backlog.tasks.find((candidate) => candidate.task.id === id)
    if (!entry) throw new Error(`Selected task ${id} is not in the backlog.`)
    return entry
  }) : []
  const backlogSections = [...new Set(selectedBacklog.map((entry) => entry.task.section))]
  const parkedIds = new Set(readJournalBacklog(projectRoot).tasks.map((entry) => entry.task.id))
  const journalDirectory = safeJournalDirectory(projectRoot, true)
  const draft = path.join(journalDirectory, `${date}.draft.md`)
  const published = path.join(journalDirectory, `${date}.md`)
  if (pathExists(published)) {
    assertRegularFile(published)
    throw new Error(`Published journal already exists: ${published}`)
  }

  const sourceBefore = maybeReadRegularFile(draft)
  const before = sourceBefore ?? ''
  const workingSource = sourceBefore ?? ((options.carryIds.length || options.backlogIds.length || options.descriptions.length || options.followUpId)
    ? buildJournalEntry(atDate.toISOString(), longDate(atDate), date, journalDirectory).content
    : '')
  const split = splitStartFrontmatter(workingSource)
  if (workingSource && !split.frontmatter) throw new Error(`Malformed frontmatter in ${draft}`)

  const previousPath = options.carryIds.length || options.followUpId ? latestCompletedPath(journalDirectory, date) : null
  const previousRaw = previousPath ? maybeReadRegularFile(previousPath) : null
  const previousSplit = previousRaw === null ? null : splitStartFrontmatter(previousRaw)
  if (previousRaw !== null && !previousSplit?.frontmatter) throw new Error(`Malformed frontmatter in ${previousPath}`)
  const previousDate = previousPath ? path.basename(previousPath, '.md') : date
  const previousMetadata = previousSplit ? readTaskMetadata(previousSplit.frontmatter, previousDate) : new Map<string, JournalTaskMetadata>()
  const sourceOpenTasks = new Map<string, { line: string; section: string; text: string; metadata: JournalTaskMetadata }>()
  const sourceTasks = new Map<string, { line: string; section: string; text: string; metadata: JournalTaskMetadata }>()
  if (previousSplit) {
    const lines = previousSplit.body.split(/\r?\n/)
    const sourceCheckboxes = tasksFromCollector(previousSplit.body, previousDate)
    for (const task of sourceCheckboxes) {
      const metadata = previousMetadata.get(task.id) ?? [...previousMetadata.values()].find((entry) => sameTask(entry, task))
      if (metadata?.status === 'on-hold' && task.completed) throw new Error(`On-hold task ${task.id} cannot have a checked checkbox.`)
      const status = metadata?.status === 'on-hold' ? 'on-hold' : task.completed ? 'completed' : 'open'
      const id = metadata?.id ?? task.id
      if (sourceTasks.has(id)) throw new Error(`Latest completed journal contains duplicate task ID: ${id}`)
      const record: JournalTaskMetadata = {
        ...metadata,
        id,
        section: task.section,
        text: task.text,
        status,
        ...(task.ticket ? { ticket: task.ticket } : {}),
        ...(task.session_id ? { session_id: task.session_id } : {}),
      }
      const source = {
        line: withStableTaskId(lines[task.sourceLineIndex as number], id),
        section: task.section,
        text: task.text,
        metadata: record,
      }
      sourceTasks.set(id, source)
      if (status === 'open' && !parkedIds.has(id)) sourceOpenTasks.set(id, source)
    }
    for (const metadata of previousMetadata.values()) {
      const matchingCheckbox = sourceCheckboxes.find((task) => task.id === metadata.id || sameTask(task, metadata))
      if (matchingCheckbox) continue // Checkbox state is authoritative, including checked tasks.
      if (sourceTasks.has(metadata.id)) continue
      const source = {
        line: `- [ ] ${metadata.text} <!-- task-id: ${metadata.id} -->`,
        section: metadata.section,
        text: metadata.text,
        metadata,
      }
      sourceTasks.set(metadata.id, source)
      if (metadata.status === 'open' && !parkedIds.has(metadata.id)) sourceOpenTasks.set(metadata.id, source)
    }
  }

  const followUpSource = options.followUpId ? sourceTasks.get(options.followUpId) : undefined
  let followUpSection: string | undefined
  if (options.followUpId) {
    if (!followUpSource) throw new Error(`Selected task ${options.followUpId} is not in the latest completed journal.`)
    if (followUpSource.metadata.status !== 'completed') throw new Error(`Selected task ${options.followUpId} is not completed in the latest completed journal.`)
    if (!followUpSource.metadata.next_action) throw new Error(`Selected task ${options.followUpId} has no explicit next_action.`)
    followUpSection = followUpSource.metadata.next_action.section ?? followUpSource.section
    if (/^[#\s]*$/.test(followUpSection) || /[\r\n]/.test(followUpSection) || followUpSection.startsWith('-')) {
      throw new Error(`Follow-up task ${options.followUpId} resolves to an invalid section heading.`)
    }
    if (options.section && options.section.toLowerCase() !== followUpSection.toLowerCase()) {
      throw new Error(`Follow-up task ${options.followUpId} resolves to section "${followUpSection}", not "${options.section}".`)
    }
  }

  let nextBody = split.body
  let after = before
  if (options.carryIds.length || options.backlogIds.length || options.descriptions.length || options.followUpId) {
    const requestedSection = options.section ?? followUpSection ?? backlogSections[0]
    if (!requestedSection) throw new Error('A section is required to route selected tasks.')
    const section = targetSection(nextBody, requestedSection).canonical
    const existingTasks = tasksFromCollector(nextBody, date)
    const currentMetadata = readTaskMetadata(split.frontmatter, date)
    const currentIds = new Set([...existingTasks.map((task) => task.id), ...currentMetadata.keys()])
    const targetTexts = new Set(existingTasks
      .filter((task) => task.section.toLowerCase() === section.toLowerCase())
      .map((task) => task.text.toLowerCase()))
    for (const task of currentMetadata.values()) {
      if (task.section.toLowerCase() === section.toLowerCase()) targetTexts.add(task.text.toLowerCase())
    }
    const additions: string[] = []
    const selectedBacklogLines = new Map<string, string[]>()
    const selectedMetadata = new Map<string, JournalTaskMetadata>()
    const newCarryIds = new Set<string>()
    const metadataByText = new Map<string, JournalStartTaskMetadata>()
    const existingMetadataByText = new Map<string, JournalStartTaskMetadata>()
    for (const task of existingTasks) {
      if (task.section.toLowerCase() !== section.toLowerCase()) continue
      const prior = [...currentMetadata.values()].find((entry) => sameTask(entry, task))
      existingMetadataByText.set(task.text.toLowerCase(), {
        ...(prior?.ticket ?? task.ticket ? { ticket: prior?.ticket ?? task.ticket } : {}),
        ...(prior?.jira_url ?? task.jira_url ? { jira_url: prior?.jira_url ?? task.jira_url } : {}),
        ...(prior?.pr_url ?? task.pr_url ? { pr_url: prior?.pr_url ?? task.pr_url } : {}),
        ...(prior?.pr_author ? { pr_author: prior.pr_author } : {}),
        ...(prior?.repo ? { repo: prior.repo } : {}),
        ...(prior?.context ? { context: prior.context } : {}),
        ...(prior?.next_action ? { next_action: prior.next_action } : {}),
        ...(prior?.follow_up_of ? { follow_up_of: prior.follow_up_of } : {}),
      })
    }
    for (const metadata of currentMetadata.values()) {
      if (metadata.section.toLowerCase() === section.toLowerCase() && !existingMetadataByText.has(metadata.text.toLowerCase())) {
        existingMetadataByText.set(metadata.text.toLowerCase(), {
          ...(metadata.ticket ? { ticket: metadata.ticket } : {}),
          ...(metadata.jira_url ? { jira_url: metadata.jira_url } : {}),
          ...(metadata.pr_url ? { pr_url: metadata.pr_url } : {}),
          ...(metadata.pr_author ? { pr_author: metadata.pr_author } : {}),
          ...(metadata.repo ? { repo: metadata.repo } : {}),
          ...(metadata.context ? { context: metadata.context } : {}),
          ...(metadata.next_action ? { next_action: metadata.next_action } : {}),
          ...(metadata.follow_up_of ? { follow_up_of: metadata.follow_up_of } : {}),
        })
      }
    }

    for (const id of options.carryIds) {
      const task = sourceOpenTasks.get(id)
      if (!task) throw new Error(`Selected task ${id} is not open in the latest completed journal.`)
      if (!options.moveCarries && task.section.toLowerCase() !== section.toLowerCase()) {
        throw new Error(`Selected task ${id} belongs to section "${task.section}", not "${section}".`)
      }
      // Task IDs remain authoritative even if today's checkbox is completed or edited.
      if (currentIds.has(id)) continue
      const edit = options.carryUpdates.find((update) => update.id === id)
      const carriedText = edit?.text ?? task.text
      if (!edit?.text && targetTexts.has(carriedText.toLowerCase())) continue
      if (targetTexts.has(carriedText.toLowerCase())) throw new Error(`Carry text duplicates an existing task: ${carriedText}`)
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      const { updates: _sourceUpdates, ...sourceMetadata } = task.metadata
      const metadata: JournalTaskMetadata = { ...sourceMetadata, id, section, text: carriedText, status: 'open' }
      if (edit?.context === null) delete metadata.context
      else if (edit?.context !== undefined) metadata.context = edit.context
      const line = edit?.text ? withTaskDescription(task.line, carriedText) : task.line
      additions.push(withStableTaskId(line, id))
      selectedMetadata.set(id, metadata)
      newCarryIds.add(id)
      targetTexts.add(carriedText.toLowerCase())
      currentIds.add(id)
    }

    for (const entry of selectedBacklog) {
      const task = entry.task
      if (currentIds.has(task.id)) throw new Error(`Backlog task ${task.id} collides with a task already in today's draft.`)
      const metadata: JournalTaskMetadata = { ...task, section: task.section, status: 'open', updates: [] }
      const taskLine = withStableTaskId(`- [ ] ${task.text}`, task.id)
      const lines = selectedBacklogLines.get(task.section) ?? []
      lines.push(taskLine)
      selectedBacklogLines.set(task.section, lines)
      selectedMetadata.set(task.id, metadata)
      newCarryIds.add(task.id)
      currentIds.add(task.id)
      targetTexts.add(task.text.toLowerCase())
    }

    for (const [descriptionIndex, description] of options.descriptions.entries()) {
      const normalized = description.trim().replace(/\b[A-Z][A-Z0-9]*-\d+\b/gi, (ticket) => ticket.toUpperCase())
      const normalizedMetadata = options.taskMetadata[descriptionIndex]
      const textKey = normalized.toLowerCase()
      if (targetTexts.has(textKey)) {
        if (Object.keys(normalizedMetadata).length || options.taskMetadataWasProvided) {
          const previous = metadataByText.get(textKey) ?? existingMetadataByText.get(textKey) ?? {}
          if (JSON.stringify(previous) !== JSON.stringify(normalizedMetadata)) {
            throw new Error(`Duplicate task description has conflicting metadata: ${normalized}`)
          }
          metadataByText.set(textKey, normalizedMetadata)
        }
        continue
      }
      const id = collectorTaskId(date, section, normalized)
      if (currentIds.has(id)) throw new Error(`Task ID collision while adding: ${id}`)
      if (normalizedMetadata.follow_up_of === id) throw new Error('Task metadata follow_up_of cannot reference the new task itself.')
      additions.push(withStableTaskId(`- [ ] ${normalized}`, id))
      if (Object.keys(normalizedMetadata).length) {
        selectedMetadata.set(id, {
          id, section, text: normalized, status: 'open', ...normalizedMetadata,
        })
      }
      if (Object.keys(normalizedMetadata).length || options.taskMetadataWasProvided) metadataByText.set(textKey, normalizedMetadata)
      targetTexts.add(normalized.toLowerCase())
      currentIds.add(id)
    }

    if (followUpSource) {
      const existingFollowUp = [...currentMetadata.values()].find((task) => task.follow_up_of === options.followUpId) ??
        existingTasks.find((task) => task.follow_up_of === options.followUpId)
      if (!existingFollowUp) {
        const action = followUpSource.metadata.next_action as TaskNextAction
        const followUpText = action.text.replace(/\b[A-Z][A-Z0-9]*-\d+\b/gi, (ticket) => ticket.toUpperCase())
        const baseId = collectorTaskId(date, section, followUpText)
        let id = baseId
        let suffix = 2
        while (currentIds.has(id)) id = `${baseId}-${suffix++}`
        additions.push(withStableTaskId(`- [ ] ${followUpText}`, id))
        selectedMetadata.set(id, {
          id, section, text: followUpText, status: 'open', follow_up_of: options.followUpId as string,
          ...(action.context ? { context: action.context } : {}),
          ...(followUpSource.metadata.ticket ? { ticket: followUpSource.metadata.ticket } : {}),
          ...(followUpSource.metadata.jira_url ? { jira_url: followUpSource.metadata.jira_url } : {}),
          ...(followUpSource.metadata.pr_url ? { pr_url: followUpSource.metadata.pr_url } : {}),
          ...(followUpSource.metadata.pr_author ? { pr_author: followUpSource.metadata.pr_author } : {}),
          ...(followUpSource.metadata.repo ? { repo: followUpSource.metadata.repo } : {}),
        })
        currentIds.add(id)
        targetTexts.add(followUpText.toLowerCase())
      }
    }

    if (additions.length) {
      nextBody = appendTargetTasks(nextBody, section, additions)
    }
    for (const [backlogSection, lines] of selectedBacklogLines) nextBody = appendTargetTasks(nextBody, backlogSection, lines)
    const ledger = new Map(currentMetadata)
    for (const task of tasksFromCollector(nextBody, date)) {
      const matchedByText = [...ledger.values()].find((entry) => sameTask(entry, task)) ??
        (selectedMetadata.has(task.id) ? undefined : [...previousMetadata.values()].find((entry) => sameTask(entry, task)))
      const prior = ledger.get(task.id) ?? selectedMetadata.get(task.id) ?? previousMetadata.get(task.id) ?? matchedByText
      const id = prior?.id ?? task.id
      const { updates: priorUpdates, ...priorFields } = prior ?? {}
      const updates = newCarryIds.has(task.id) ? [] : mergeTaskProgressUpdates(priorUpdates, task.updates)
      const metadata: JournalTaskMetadata = {
        ...priorFields,
        id,
        section: task.section,
        text: task.text,
        status: task.completed ? 'completed' : 'open',
        ...(task.ticket ? { ticket: task.ticket } : {}),
        ...(task.session_id ? { session_id: task.session_id } : {}),
        ...(options.backlogIds.includes(task.id) ? { updates: [] } : updates.length ? { updates } : {}),
      }
      if (id !== task.id) ledger.delete(task.id)
      ledger.set(id, metadata)
    }
    const patchedFrontmatter = patchTaskLedger(split.frontmatter, [...ledger.values()])
    if (patchedFrontmatter !== split.frontmatter || nextBody !== split.body) {
      after = `${updateTimestamp(patchedFrontmatter, atDate.toISOString())}${nextBody}`
    }
  }

  const draftFingerprint = pathExists(draft) ? sha256(fs.readFileSync(draft)) : null
  const previousFingerprint = previousPath && previousRaw !== null
    ? { path: path.relative(projectRoot, previousPath), sha256: sha256(previousRaw) }
    : null
  const pipeline = pipelineFingerprint()
  const backlogAfter = backlog ? activatedBacklogContent(backlog, options.backlogIds, atDate.toISOString()) : undefined
  const sourceFingerprints = { draft: draftFingerprint, previous: previousFingerprint, ...(options.backlogIds.length ? { backlog: backlogBefore === null ? null : sha256(backlogBefore) } : {}), pipeline }
  const identity = {
    version: 1,
    at: atDate.toISOString(),
    date,
    options,
    draftPath: path.relative(projectRoot, draft),
    sourceFingerprints,
    ...(backlogAfter !== undefined ? { backlogAfterSha256: sha256(backlogAfter) } : {}),
    beforeSha256: sha256(before),
    afterSha256: sha256(after),
  }
  return {
    date,
    at: atDate.toISOString(),
    draftPath: path.relative(projectRoot, draft),
    before,
    after,
    preview: `${fullDiff(path.relative(projectRoot, draft), before, after)}${backlogAfter !== undefined ? `\n${fullDiff(path.relative(projectRoot, backlogPath), backlogBefore ?? '', backlogAfter)}` : ''}`,
    approveHash: sha256(stableJson(identity)),
    sourceFingerprints,
    ...(options.backlogIds.length ? { backlogBefore, backlogAfter } : {}),
  }
}

export const previewJournalStart = (dependencies: JournalStartDependencies): JournalStartPreview => {
  const at = (dependencies.now ?? new Date()).toISOString()
  return planJournalStart({ ...dependencies, at })
}

export const applyJournalStart = (dependencies: ApplyJournalStartDependencies): { draftPath: string; changed: boolean } => {
  const at = canonicalAt(dependencies.at)
  if (journalDate(dependencies.now ?? new Date()) !== journalDate(at)) {
    throw new Error('Preview date has rolled over in America/Toronto; create a fresh preview.')
  }
  if (!/^[a-f0-9]{64}$/.test(dependencies.approveHash)) throw new Error('--approve-hash must be a 64-character lowercase SHA-256 hash.')
  const preview = planJournalStart({ ...dependencies, at: at.toISOString() })
  if (preview.approveHash !== dependencies.approveHash) {
    throw new Error('Approval hash does not match this exact preview; inputs or source files changed.')
  }

  const root = fs.realpathSync(path.resolve(dependencies.projectRoot))
  const journalDirectory = safeJournalDirectory(root, true)
  const draftPath = path.join(journalDirectory, `${preview.date}.draft.md`)
  const current = maybeReadRegularFile(draftPath)
  const currentHash = current === null ? null : sha256(current)
  if (currentHash !== preview.sourceFingerprints.draft) throw new Error('Today\'s draft changed since preview; create a fresh preview.')
  if (preview.before === preview.after && preview.backlogBefore === preview.backlogAfter) return { draftPath, changed: false }

  if (!pathExists(journalDirectory)) fs.mkdirSync(journalDirectory, { recursive: true })
  safeJournalDirectory(root, false)

  if (preview.backlogAfter !== undefined) {
    const rechecked = planJournalStart({ ...dependencies, at: at.toISOString() })
    if (rechecked.approveHash !== dependencies.approveHash) throw new Error('Journal inputs changed during apply; create a fresh preview.')
    const latestDraft = maybeReadRegularFile(draftPath)
    const latestBacklog = maybeReadRegularFile(path.join(root, BACKLOG_RELATIVE_PATH))
    if ((latestDraft === null ? null : sha256(latestDraft)) !== preview.sourceFingerprints.draft || latestBacklog !== preview.backlogBefore) {
      throw new Error('Draft or backlog changed during apply; create a fresh preview.')
    }
    const publishedPath = path.join(journalDirectory, `${preview.date}.md`)
    if (pathExists(publishedPath)) throw new Error(`Published journal already exists: ${publishedPath}`)
    writeJournalPair([
      { path: draftPath, before: preview.before || null, after: preview.after },
      { path: path.join(root, BACKLOG_RELATIVE_PATH), before: preview.backlogBefore ?? null, after: preview.backlogAfter },
    ])
    return { draftPath, changed: true }
  }

  const temporary = path.join(journalDirectory, `.${preview.date}.${randomUUID()}.start.tmp`)
  try {
    const mode = pathExists(draftPath) ? fs.statSync(draftPath).mode & 0o777 : 0o644
    fs.writeFileSync(temporary, preview.after, { encoding: 'utf8', flag: 'wx', mode })
    // Recheck source fingerprints immediately before commit. This is optimistic
    // concurrency protection, not a directory-handle transaction; a hostile
    // concurrent filesystem actor can still race the final path operations.
    const rechecked = planJournalStart({ ...dependencies, at: at.toISOString() })
    if (rechecked.approveHash !== dependencies.approveHash) {
      throw new Error('Journal inputs changed during apply; create a fresh preview.')
    }
    const latest = maybeReadRegularFile(draftPath)
    if ((latest === null ? null : sha256(latest)) !== preview.sourceFingerprints.draft) {
      throw new Error('Today\'s draft changed during apply; create a fresh preview.')
    }
    const publishedPath = path.join(journalDirectory, `${preview.date}.md`)
    if (pathExists(publishedPath)) throw new Error(`Published journal already exists: ${publishedPath}`)
    if (pathExists(draftPath)) {
      assertRegularFile(draftPath)
      fs.renameSync(temporary, draftPath)
    } else {
      fs.linkSync(temporary, draftPath)
      fs.unlinkSync(temporary)
    }
  } finally {
    try { fs.unlinkSync(temporary) } catch { /* file was renamed or removed */ }
  }
  return { draftPath, changed: true }
}

export const journalStartInternals = { sha256, pipelineFingerprint, planJournalStart, fullDiff }
