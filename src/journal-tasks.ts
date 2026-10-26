import * as fs from 'fs/promises'
import * as path from 'path'
import { buildJournalEntry, ensureJournalEntry } from './entries.ts'
import { journalDate } from './journal-date.ts'

export const JOURNAL_DIR = path.join(process.cwd(), 'content', 'journal')
export const TICKET_RE = /\bLRX-\d+\b/gi
const TASK_RE = /^(\s*[-*]\s+\[)( |x|X)(\]\s+)(.*)$/
const TASK_ID_RE = /<!--\s*task-id:\s*([^>]+?)\s*-->/i
const SESSION_RE = /\s*\(\s*session\s+(ses_[A-Za-z0-9_-]+)\s*\)\s*[.,;:]?/i
const SESSION_REFERENCES_RE = /\s*\(\s*session\s+(ses_[A-Za-z0-9_-]+)\s*\)\s*[.,;:]?/gi

export interface Task {
  line: string
  id: string
  ticket?: string
  session_id?: string
  open: boolean
}

export interface OpenTaskMetadata {
  id: string
  section: string
  text: string
  ticket?: string
  session_id?: string
  jira_url?: string
  pr_url?: string
  pr_author?: string
}

export type TaskProgressUpdate = { text: string; date?: string }
export type TaskStatus = 'open' | 'completed'
export interface JournalTaskMetadata extends OpenTaskMetadata {
  status: TaskStatus
  updates?: TaskProgressUpdate[]
}

const validIsoDate = (value: unknown): value is string => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const parsed = new Date(`${value}T00:00:00Z`)
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
}

export const mergeTaskProgressUpdates = (...lists: Array<TaskProgressUpdate[] | undefined>): TaskProgressUpdate[] => {
  const seen = new Set<string>()
  const merged: TaskProgressUpdate[] = []
  for (const updates of lists) {
    for (const update of updates ?? []) {
      const key = JSON.stringify([update.date ?? null, update.text])
      if (seen.has(key)) continue
      seen.add(key)
      merged.push({ text: update.text, ...(update.date ? { date: update.date } : {}) })
    }
  }
  return merged
}

export const taskProgressLines = (updates: TaskProgressUpdate[], indent = '  '): string[] => updates.map((update) =>
  `${indent}- ${update.date ? `${update.date}: ` : ''}${update.text}`)

const validateProgressUpdate = (value: unknown): TaskProgressUpdate => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Task progress update must be an object.')
  const update = value as Record<string, unknown>
  if (Object.keys(update).some((key) => key !== 'text' && key !== 'date')) throw new Error('Task progress update has an unsupported field.')
  if (typeof update.text !== 'string' || !update.text.trim() || /[\r\n]/.test(update.text)) {
    throw new Error('Task progress update text must be a non-empty single line.')
  }
  if (update.date !== undefined && !validIsoDate(update.date)) throw new Error('Task progress update date must be a real YYYY-MM-DD date.')
  return { text: update.text.trim(), ...(typeof update.date === 'string' ? { date: update.date } : {}) }
}

export const parseTaskProgressUpdates = (value: unknown): TaskProgressUpdate[] => {
  if (!Array.isArray(value)) throw new Error('Task progress updates must be an array.')
  return value.map(validateProgressUpdate)
}

export const sessionIdFromText = (text: string): string | undefined =>
  text.match(SESSION_RE)?.[1]

export const removeSessionFromText = (text: string): string =>
  text.replace(SESSION_REFERENCES_RE, '').replace(/\(\s*\)/g, '').replace(/\s{2,}/g, ' ').trim()

export const normalizeTickets = (text: string): string =>
  text.replace(TICKET_RE, (ticket) => ticket.toUpperCase())

const hash = (value: string): string => {
  let result = 0
  for (const character of value) result = (result * 31 + character.charCodeAt(0)) >>> 0
  return result.toString(36)
}

export const taskIdFor = (date: string, section: string, description: string): string =>
  `task-${date.replace(/-/g, '')}-${hash(`${section}\n${description}`)}`

export const taskLine = (description: string, section: string, date: string, usedIds?: Set<string>): string => {
  const normalized = normalizeTickets(removeSessionFromText(description.trim()))
  const baseId = taskIdFor(date, section, normalized)
  let id = baseId
  let suffix = 2
  while (usedIds?.has(id)) id = `${baseId}-${suffix++}`
  usedIds?.add(id)
  return `- [ ] ${normalized} <!-- task-id: ${id} -->`
}

export const parseTask = (line: string): Task | null => {
  const match = line.match(TASK_RE)
  if (!match) return null
  const rawDescription = match[4].replace(TASK_ID_RE, '').trim()
  const description = removeSessionFromText(rawDescription)
  const metadata = line.match(TASK_ID_RE)?.[1].trim()
  const ticket = description.match(TICKET_RE)?.[0]?.toUpperCase()
  const session_id = sessionIdFromText(rawDescription)
  return { line, id: metadata ?? ticket ?? '', ticket, ...(session_id ? { session_id } : {}), open: match[2] === ' ' }
}

export const taskDescription = (line: string): string => {
  const match = line.match(TASK_RE)
  return match ? normalizeTickets(removeSessionFromText(match[4].replace(TASK_ID_RE, '').trim())) : line
}

export const withTaskId = (line: string, id: string): string =>
  TASK_ID_RE.test(line)
    ? line.replace(TASK_ID_RE, `<!-- task-id: ${id} -->`)
    : `${line} <!-- task-id: ${id} -->`

export const withTaskText = (line: string, text: string): string => {
  const match = line.match(TASK_RE)
  if (!match) return line
  const taskId = match[4].match(TASK_ID_RE)?.[0]
  return `${match[1]}${match[2]}${match[3]}${text}${taskId ? ` ${taskId}` : ''}`
}

export const sectionForLine = (lines: string[], index: number): string => {
  for (let i = index; i >= 0; i -= 1) {
    const match = lines[i].match(/^##\s+(.+?)\s*$/)
    if (match) return match[1]
  }
  return 'Projects'
}

export const latestCompletedJournal = async (today: string, journalDir = JOURNAL_DIR): Promise<string | null> => {
  let files: string[]
  try {
    files = await fs.readdir(journalDir)
  } catch {
    return null
  }
  const candidates = files
    .filter((file) => /^\d{4}-\d{2}-\d{2}\.md$/.test(file))
    .map((file) => file.replace('.md', ''))
    .filter((date) => date < today)
    .sort()
  return candidates.length ? path.join(journalDir, `${candidates[candidates.length - 1]}.md`) : null
}

export const uncheckedBySection = (body: string): Map<string, string[]> => {
  const result = new Map<string, string[]>()
  const lines = body.split(/\r?\n/)
  let section = 'Projects'
  for (const line of lines) {
    const heading = line.match(/^##\s+(.+?)\s*$/)
    if (heading) {
      section = heading[1]
      continue
    }
    const task = parseTask(line)
    if (task?.open) result.set(section, [...(result.get(section) ?? []), line])
  }
  return result
}

type MetadataList = { present: boolean; entries: Array<Record<string, unknown>> }

const parseProgressMetadata = (lines: string[], start: number, value: string): { updates: TaskProgressUpdate[]; next: number } => {
  if (value.trim() === '[]') return { updates: [], next: start }
  if (value.trim()) {
    let inline: unknown
    try { inline = JSON.parse(value) } catch { throw new Error('Task progress updates must be a YAML list or inline JSON list.') }
    if (!Array.isArray(inline)) throw new Error('Task progress updates must be a list.')
    return { updates: inline.map(validateProgressUpdate), next: start }
  }
  const updates: TaskProgressUpdate[] = []
  let current: Record<string, unknown> | null = null
  let index = start
  const finish = () => {
    if (!current) return
    updates.push(validateProgressUpdate(current))
    current = null
  }
  for (; index < lines.length; index += 1) {
    const line = lines[index]
    if (line.trim() === '') continue
    if (/^ {4}\S/.test(line) || /^\S/.test(line) || /^ {2}-/.test(line)) break
    const item = line.match(/^ {6}-\s*(?:(\w[\w-]*)\s*:\s*(.*))?$/)
    if (item) {
      finish()
      current = item[1] ? { [item[1]]: yamlValue(item[2]) } : {}
      continue
    }
    const field = line.match(/^ {8}(\w[\w-]*)\s*:\s*(.*)$/)
    if (field && current) {
      if (field[1] !== 'text' && field[1] !== 'date') throw new Error(`Unsupported nested task progress field: ${field[1]}`)
      if (Object.hasOwn(current, field[1])) throw new Error(`Duplicate nested task progress field: ${field[1]}`)
      current[field[1]] = yamlValue(field[2])
      continue
    }
    throw new Error(`Malformed nested task progress metadata: ${line}`)
  }
  finish()
  return { updates, next: index - 1 }
}

const metadataList = (frontmatter: string, key: 'tasks' | 'open_tasks'): MetadataList => {
  const lines = frontmatter.split(/\r?\n/)
  const headers = lines.flatMap((line, index) => {
    const match = line.match(new RegExp(`^${key}:\\s*(.*?)\\s*(?:#.*)?$`))
    return match ? [{ index, value: match[1].trim() }] : []
  })
  if (key === 'tasks' && headers.length > 1) throw new Error(`Frontmatter contains duplicate ${key} fields.`)
  if (!headers.length) return { present: false, entries: [] }
  const entries: Array<Record<string, unknown>> = []
  for (let headerIndex = 0; headerIndex < headers.length; headerIndex += 1) {
    const { index: start, value } = headers[headerIndex]
    if (value === '[]') continue
    if (value) throw new Error(`Frontmatter ${key} must be a list.`)
    let current: Record<string, unknown> | null = null
    for (let lineIndex = start + 1; lineIndex < lines.length; lineIndex += 1) {
      const line = lines[lineIndex]
      if (line.trim() === '---' || (/^\S/.test(line) && !/^---/.test(line))) break
      const item = line.match(/^ {2}-\s*(?:(\w[\w-]*)\s*:\s*(.*)|(.+))$/)
      if (item) {
        if (current) entries.push(current)
        current = item[1] ? { [item[1]]: yamlValue(item[2]) } : { text: yamlValue(item[3]) }
        continue
      }
      const field = line.match(/^ {4}(\w[\w-]*)\s*:\s*(.*)$/)
      if (field && current) {
        if (field[1] === 'updates') {
          if (Object.hasOwn(current, 'updates')) throw new Error('Duplicate task progress updates field.')
          const parsed = parseProgressMetadata(lines, lineIndex + 1, field[2])
          current.updates = parsed.updates
          lineIndex = parsed.next
        } else {
          current[field[1]] = yamlValue(field[2])
        }
        continue
      }
      if (/^ {5,}\S/.test(line) && current) {
        throw new Error(`Malformed nested task metadata: ${line}`)
      }
    }
    if (current) entries.push(current)
  }
  return { present: true, entries }
}

/** Canonical `tasks` is authoritative, including an explicit empty list. */
export const readTaskMetadata = (frontmatter: string, date = '1970-01-01'): Map<string, JournalTaskMetadata> => {
  const canonical = metadataList(frontmatter, 'tasks')
  const source = canonical.present ? canonical : metadataList(frontmatter, 'open_tasks')
  const result = new Map<string, JournalTaskMetadata>()
  const ids = new Set<string>()
  for (const entry of source.entries) {
    const status = canonical.present ? entry.status : 'open'
    if (canonical.present && status !== 'open' && status !== 'completed') {
      throw new Error(`Invalid canonical task status for ${typeof entry.id === 'string' ? entry.id : '(missing id)'}.`)
    }
    const text = typeof entry.text === 'string' ? entry.text : typeof entry.description === 'string' ? entry.description : ''
    const sectionValue = typeof entry.section === 'string' ? entry.section.trim() : ''
    const idValue = typeof entry.id === 'string' ? entry.id.trim() : ''
    const section = sectionValue || 'Projects'
    const id = idValue || taskIdFor(date, section, text)
    if (!text.trim() || !id || (canonical.present && (!sectionValue || !idValue))) {
      if (canonical.present) throw new Error('Canonical task metadata requires non-empty id, section, and text.')
      continue
    }
    if (canonical.present && ids.has(id)) throw new Error(`Duplicate canonical task ID: ${id}`)
    ids.add(id)
    result.set(id, {
      id,
      section,
      text,
      status: status as TaskStatus,
      ...(typeof entry.ticket === 'string' && entry.ticket ? { ticket: entry.ticket } : {}),
      ...(typeof entry.jira_url === 'string' && entry.jira_url ? { jira_url: entry.jira_url } : {}),
      ...(typeof entry.pr_url === 'string' && entry.pr_url ? { pr_url: entry.pr_url } : {}),
      ...(typeof entry.pr_author === 'string' && entry.pr_author ? { pr_author: entry.pr_author } : {}),
      ...(typeof entry.session_id === 'string' && entry.session_id ? { session_id: entry.session_id } : {}),
      ...(Array.isArray(entry.updates) ? { updates: mergeTaskProgressUpdates(entry.updates as TaskProgressUpdate[]) } : {}),
    })
  }
  return result
}

/** Parse open tasks, honoring statuses from the canonical ledger when present. */
export const openTasksBySection = (frontmatter: string, date: string): Map<string, string[]> => {
  const result = new Map<string, string[]>()
  for (const task of readTaskMetadata(frontmatter, date).values()) {
    if (task.status !== 'open') continue
    const line = `- [ ] ${normalizeTickets(task.text)} <!-- task-id: ${task.id} -->`
    result.set(task.section, [...(result.get(task.section) ?? []), line])
  }
  return result
}

/** Read open-task metadata, filtering the canonical ledger by its status when present. */
export const openTaskMetadata = (frontmatter: string): Map<string, OpenTaskMetadata> => {
  return new Map([...readTaskMetadata(frontmatter)].filter(([, task]) => task.status === 'open'))
}

export const serializeTaskLedger = (tasks: JournalTaskMetadata[]): string[] => tasks.flatMap((task) => [
  `  - section: ${JSON.stringify(task.section)}`,
  `    text: ${JSON.stringify(task.text)}`,
  `    id: ${JSON.stringify(task.id)}`,
  `    status: ${JSON.stringify(task.status)}`,
  ...(task.ticket ? [`    ticket: ${JSON.stringify(task.ticket)}`] : []),
  ...(task.jira_url ? [`    jira_url: ${JSON.stringify(task.jira_url)}`] : []),
  ...(task.pr_url ? [`    pr_url: ${JSON.stringify(task.pr_url)}`] : []),
  ...(task.pr_author ? [`    pr_author: ${JSON.stringify(task.pr_author)}`] : []),
  ...(task.session_id ? [`    session_id: ${JSON.stringify(task.session_id)}`] : []),
  ...(task.updates !== undefined ? task.updates.length ? [
    '    updates:',
    ...task.updates.flatMap((update) => [
      `      - text: ${JSON.stringify(update.text)}`,
      ...(update.date ? [`        date: ${JSON.stringify(update.date)}`] : []),
    ]),
  ] : ['    updates: []'] : []),
])

/** Replace legacy and canonical task lists with one canonical status ledger. */
export const patchTaskLedger = (frontmatter: string, tasks: JournalTaskMetadata[]): string => {
  const lines = frontmatter.split(/\r?\n/)
  const ending = frontmatter.includes('\r\n') ? '\r\n' : '\n'
  const retained: string[] = []
  for (let index = 0; index < lines.length; index += 1) {
    if (!/^(?:tasks|open_tasks):\s*(?:\[\s*\])?\s*(?:#.*)?$/.test(lines[index])) {
      retained.push(lines[index])
      continue
    }
    index += 1
    while (index < lines.length && (/^\s/.test(lines[index]) || lines[index] === '')) index += 1
    index -= 1
  }
  const yaml = tasks.length ? ['tasks:', ...serializeTaskLedger(tasks)] : ['tasks: []']
  const closing = retained.lastIndexOf('---')
  retained.splice(closing >= 0 ? closing : retained.length, 0, ...yaml)
  return retained.join(ending)
}

const yamlValue = (value: string): string => {
  const trimmed = value.trim()
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try { return JSON.parse(trimmed) as string } catch { return trimmed.slice(1, -1) }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/\\(["'])/g, '$1')
  }
  return trimmed
}

export const splitFrontmatter = (raw: string): { frontmatter: string; body: string } => {
  const match = raw.match(/^(---\n[\s\S]*?\n---\n?)([\s\S]*)$/)
  return match ? { frontmatter: match[1], body: match[2] } : { frontmatter: '', body: raw }
}

export const ensureSection = (body: string, section: string): string => {
  const lines = body.replace(/\s*$/, '').split(/\r?\n/)
  const headingIndex = lines.findIndex(
    (line) => line.match(/^##\s+(.+?)\s*$/)?.[1].toLowerCase() === section.trim().toLowerCase(),
  )
  if (headingIndex >= 0) return lines.join('\n')
  return `${lines.join('\n')}\n\n## ${section.trim()}\n`
}

export const appendToSection = (body: string, section: string, additions: string[]): string => {
  if (!additions.length) return body
  const prepared = ensureSection(body, section)
  const lines = prepared.replace(/\s*$/, '').split(/\r?\n/)
  let headingIndex = lines.findIndex(
    (line) => line.match(/^##\s+(.+?)\s*$/)?.[1].toLowerCase() === section.trim().toLowerCase(),
  )
  if (headingIndex < 0) {
    lines.push('', `## ${section.trim()}`)
    headingIndex = lines.length - 1
  }
  let end = headingIndex + 1
  while (end < lines.length && !/^##\s+/.test(lines[end])) end += 1
  lines.splice(end, 0, '', ...additions)
  return `${lines.join('\n').replace(/\s*$/, '')}\n`
}

export const todayDraft = async (
  confirm: boolean,
  now = new Date(),
  journalDir = JOURNAL_DIR,
): Promise<{ filePath: string; raw: string }> => {
  const date = journalDate(now)
  const filePath = path.join(journalDir, `${date}.draft.md`)
  try {
    return { filePath, raw: await fs.readFile(filePath, 'utf8') }
  } catch {
    if (confirm) {
      const created = await ensureJournalEntry(now, journalDir)
      return { filePath: created, raw: await fs.readFile(created, 'utf8') }
    }
    const built = buildJournalEntry(now.toISOString(), new Intl.DateTimeFormat('en-US', {
      weekday: 'long', year: 'numeric', month: 'long', day: 'numeric',
      timeZone: 'America/Toronto',
    }).format(now), date, journalDir)
    return { filePath, raw: built.content }
  }
}

export const writeOrPreview = async (filePath: string, before: string, after: string, confirm: boolean) => {
  if (before === after) {
    console.log('No changes needed.')
    return
  }
  if (confirm) {
    await fs.writeFile(filePath, after, 'utf8')
    console.log(`Updated ${filePath}`)
  } else {
    console.log(`Dry run (pass --confirm to write): ${filePath}`)
    console.log(after)
  }
}
