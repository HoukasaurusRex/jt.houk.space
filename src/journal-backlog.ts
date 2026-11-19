import * as fs from 'node:fs'
import * as path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { journalStartInternals } from './journal-start-core.ts'
import { assertJournalBacklogTransactionClear, journalBacklogTransactionMarkerPath } from './journal-transaction-guard.ts'
import { parseJournalTasks } from './format-journal-core.ts'
import { mergeTaskProgressUpdates, readTaskMetadata, serializeTaskLedger, type JournalTaskMetadata } from './journal-tasks.ts'

export const BACKLOG_RELATIVE_PATH = path.join('.opencode', 'journal', 'backlog.json')
const BACKLOG_PIPELINE = ['journal-backlog.ts', 'journal-backlog-cli.ts', 'journal-start.ts', 'journal-preview.ts', 'journal-start-core.ts', 'journal-transaction-guard.ts', 'journal-tasks.ts', 'format-journal-core.ts']
const sha256 = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex')
const safeDate = (value: unknown): value is string => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const date = new Date(`${value}T00:00:00Z`)
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value
}
const pipelineHash = (): string => {
  const dir = path.dirname(fileURLToPath(import.meta.url))
  return sha256(Buffer.concat(BACKLOG_PIPELINE.map((name) => Buffer.concat([fs.readFileSync(path.join(dir, name)), Buffer.from([0])]))))
}
const ensureDirectory = (filePath: string): void => {
  const stat = fs.lstatSync(filePath)
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`Refusing non-directory or symlink path: ${filePath}`)
}
const exists = (filePath: string): boolean => {
  try { fs.lstatSync(filePath); return true } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}
const regularText = (filePath: string): string | null => {
  if (!exists(filePath)) return null
  const stat = fs.lstatSync(filePath)
  if (stat.isSymbolicLink() || !stat.isFile()) throw new Error(`Refusing non-file or symlink path: ${filePath}`)
  return fs.readFileSync(filePath, 'utf8')
}
const assertNoInterruptedTransaction = (root: string): void => {
  assertJournalBacklogTransactionClear(root)
}
const canonicalTimestamp = (value: string): void => {
  const timestamp = new Date(value)
  if (Number.isNaN(timestamp.getTime()) || timestamp.toISOString() !== value) throw new Error('--at must be a canonical ISO timestamp.')
}

export type BacklogRecord = { task: JournalTaskMetadata; source: { date: string; file: string } }
export type ArchivedBacklogRecord = BacklogRecord & { archivedAt: string }
export type JournalBacklog = { version: 1; tasks: BacklogRecord[]; history: ArchivedBacklogRecord[] }
const taskKeys = new Set(['id', 'section', 'text', 'status', 'ticket', 'session_id', 'jira_url', 'pr_url', 'pr_author', 'repo', 'updates', 'context', 'next_action', 'follow_up_of'])

const serialize = (value: JournalBacklog): string => `${JSON.stringify(value, null, 2)}\n`
export const emptyJournalBacklog = (): JournalBacklog => ({ version: 1, tasks: [], history: [] })

export const parseJournalBacklog = (raw: string): JournalBacklog => {
  let input: unknown
  try { input = JSON.parse(raw) } catch { throw new Error('Journal backlog must be valid JSON.') }
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Journal backlog must be an object.')
  const record = input as Record<string, unknown>
  if (Object.keys(record).some((key) => !['version', 'tasks', 'history'].includes(key)) || record.version !== 1 || !Array.isArray(record.tasks) || !Array.isArray(record.history)) {
    throw new Error('Journal backlog must use the strict version 1 schema.')
  }
  const parseRecord = (value: unknown, archived: boolean): BacklogRecord | ArchivedBacklogRecord => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Journal backlog entries must be objects.')
    const entry = value as Record<string, unknown>
    if (Object.keys(entry).some((key) => !['task', 'source', ...(archived ? ['archivedAt'] : [])].includes(key))) throw new Error('Journal backlog entry has an unsupported field.')
    if (!entry.task || typeof entry.task !== 'object' || Array.isArray(entry.task)) throw new Error('Journal backlog entry requires task metadata.')
    const task = entry.task as Record<string, unknown>
    if (Object.keys(task).some((key) => !taskKeys.has(key)) || task.status !== 'on-hold') throw new Error('Journal backlog tasks must have only supported fields and status on-hold.')
    if (!entry.source || typeof entry.source !== 'object' || Array.isArray(entry.source)) throw new Error('Journal backlog entry requires source provenance.')
    const source = entry.source as Record<string, unknown>
    if (Object.keys(source).some((key) => !['date', 'file'].includes(key)) || !safeDate(source.date) || typeof source.file !== 'string' || source.file !== `content/journal/${source.date}.draft.md`) {
      throw new Error('Journal backlog source provenance is invalid.')
    }
    if (archived) {
      if (typeof entry.archivedAt !== 'string') throw new Error('Archived backlog entry requires archivedAt.')
      canonicalTimestamp(entry.archivedAt)
    }
    const frontmatter = `---\ntasks:\n${serializeTaskLedger([task]).join('\n')}\n---\n`
    // Reuse the canonical task validator while retaining the exact supported values.
    const validated = readTaskMetadata(frontmatter)
    const normalized = validated.get(String(task.id))
    if (!normalized || normalized.status !== 'on-hold') throw new Error('Journal backlog task metadata is invalid.')
    return { task: normalized, source: { date: source.date, file: source.file }, ...(archived ? { archivedAt: entry.archivedAt as string } : {}) }
  }
  const tasks = record.tasks.map((entry) => parseRecord(entry, false) as BacklogRecord)
  const history = record.history.map((entry) => parseRecord(entry, true) as ArchivedBacklogRecord)
  const ids = new Set<string>()
  for (const item of tasks) {
    if (ids.has(item.task.id)) throw new Error(`Duplicate backlog task ID: ${item.task.id}`)
    ids.add(item.task.id)
  }
  return { version: 1, tasks, history }
}

export const readJournalBacklog = (projectRoot = process.cwd()): JournalBacklog => {
  const root = path.resolve(projectRoot)
  ensureDirectory(root)
  assertNoInterruptedTransaction(root)
  const opencode = path.join(root, '.opencode')
  if (!exists(opencode)) return emptyJournalBacklog()
  ensureDirectory(opencode)
  const journal = path.join(opencode, 'journal')
  if (!exists(journal)) return emptyJournalBacklog()
  ensureDirectory(journal)
  const raw = regularText(path.join(journal, 'backlog.json'))
  return raw === null ? emptyJournalBacklog() : parseJournalBacklog(raw)
}

type Plan = {
  sourcePath: string
  backlogPath: string
  sourceBefore: string
  sourceAfter: string
  backlogBefore: string | null
  backlogAfter: string
  approveHash: string
  at: string
  preview: string
  fingerprints: { source: string; backlog: string | null; pipeline: string }
}
const planHold = (root: string, date: string, ids: string[], at: string): Plan => {
  if (!safeDate(date)) throw new Error('--date must be a real YYYY-MM-DD date.')
  canonicalTimestamp(at)
  assertNoInterruptedTransaction(root)
  if (!ids.length || new Set(ids).size !== ids.length) throw new Error('At least one unique task ID is required.')
  const journalDir = path.join(root, 'content', 'journal')
  ensureDirectory(path.join(root, 'content'))
  ensureDirectory(journalDir)
  const sourcePath = path.join(journalDir, `${date}.draft.md`)
  const sourceBefore = regularText(sourcePath)
  if (sourceBefore === null) throw new Error(`Editable draft does not exist: ${sourcePath}`)
  const backlogPath = path.join(root, BACKLOG_RELATIVE_PATH)
  const opencodePath = path.join(root, '.opencode')
  const backlogDirectory = path.dirname(backlogPath)
  if (exists(opencodePath)) ensureDirectory(opencodePath)
  if (exists(backlogDirectory)) ensureDirectory(backlogDirectory)
  const backlogBefore = regularText(backlogPath)
  const backlog = backlogBefore === null ? emptyJournalBacklog() : parseJournalBacklog(backlogBefore)
  const match = sourceBefore.match(/^(---\r?\n[\s\S]*?\r?\n---\r?\n?)([\s\S]*)$/)
  if (!match) throw new Error(`Malformed journal frontmatter: ${sourcePath}`)
  const frontmatter = match[1]
  const body = match[2]
  const metadata = readTaskMetadata(frontmatter, date)
  const parsed = parseJournalTasks(body, date)
  const selected: BacklogRecord[] = []
  const removeLines = new Set<number>()
  const removeMetadataIds = new Set(ids)
  for (const id of ids) {
    const tasks = parsed.tasks.filter((task) => task.id === id)
    if (tasks.length !== 1) throw new Error(`Task ID ${id} is missing or ambiguous in the selected draft.`)
    const task = tasks[0]
    const prior = metadata.get(id) ?? [...metadata.values()].find((entry) => entry.section === task.section && entry.text === task.text)
    if (prior) removeMetadataIds.add(prior.id)
    if (prior?.status === 'on-hold') throw new Error(`Task ${id} is already on hold.`)
    if (task.completed) throw new Error(`Completed task ${id} cannot be deferred.`)
    if (backlog.tasks.some((entry) => entry.task.id === id)) throw new Error(`Task ${id} already exists in the backlog.`)
    const record: JournalTaskMetadata = {
      ...prior, id, section: task.section, text: task.text, status: 'on-hold',
      ...(task.ticket ? { ticket: task.ticket } : {}), ...(task.session_id ? { session_id: task.session_id } : {}),
      updates: mergeTaskProgressUpdates(prior?.updates, task.updates),
    }
    selected.push({ task: record, source: { date, file: `content/journal/${date}.draft.md` } })
    removeLines.add(task.sourceLineIndex as number)
    for (const note of task.sourceNoteLineIndexes ?? []) removeLines.add(note)
  }
  const bodyLines = rawLines(body)
  const patchedFrontmatter = removeMetadataEntries(frontmatter, removeMetadataIds)
  const sourceAfter = `${patchedFrontmatter}${bodyLines.filter((_line, index) => !removeLines.has(index)).join('')}`
  const backlogAfter = serialize({ ...backlog, tasks: [...backlog.tasks, ...selected] })
  const fingerprints = { source: sha256(sourceBefore), backlog: backlogBefore === null ? null : sha256(backlogBefore), pipeline: pipelineHash() }
  const identity = { version: 1, at, date, ids, source: `content/journal/${date}.draft.md`, fingerprints, sourceAfter: sha256(sourceAfter), backlogAfter: sha256(backlogAfter) }
  const preview = `${journalStartInternals.fullDiff(`content/journal/${date}.draft.md`, sourceBefore, sourceAfter)}\n${journalStartInternals.fullDiff(BACKLOG_RELATIVE_PATH, backlogBefore ?? '', backlogAfter)}`
  return { sourcePath, backlogPath, sourceBefore, sourceAfter, backlogBefore, backlogAfter, approveHash: sha256(JSON.stringify(identity)), at, preview, fingerprints }
}

const rawLines = (value: string): string[] => {
  const result: string[] = []
  let start = 0
  for (let index = 0; index < value.length; index += 1) {
    if (value[index] !== '\r' && value[index] !== '\n') continue
    const end = value[index] === '\r' && value[index + 1] === '\n' ? index + 2 : index + 1
    result.push(value.slice(start, end))
    index = end - 1
    start = end
  }
  if (start < value.length) result.push(value.slice(start))
  return result
}

const removeMetadataEntries = (frontmatter: string, ids: Set<string>): string => {
  const lines = rawLines(frontmatter)
  const contents = lines.map((line) => line.replace(/(?:\r\n|\n|\r)$/, ''))
  const canonicalIndex = contents.findIndex((line) => /^tasks\s*:/.test(line))
  const headerIndex = canonicalIndex >= 0 ? canonicalIndex : contents.findIndex((line) => /^open_tasks\s*:/.test(line))
  if (headerIndex < 0 || contents[headerIndex].includes('[]')) return frontmatter
  const remove = new Set<number>()
  let index = headerIndex + 1
  let removed = 0
  while (index < contents.length && !/^---\s*$/.test(contents[index]) && (!contents[index] || /^\s/.test(contents[index]))) {
    if (!/^ {2}-\s/.test(contents[index])) { index += 1; continue }
    const start = index
    index += 1
    while (index < contents.length && !/^ {2}-\s/.test(contents[index]) && !/^---\s*$/.test(contents[index]) && (!contents[index] || /^\s/.test(contents[index]))) index += 1
    const id = contents.slice(start, index).map((line) => line.match(/^ {4}id:\s*(?:"([^"]+)"|'([^']+)'|([^\s#]+))/)?.slice(1).find(Boolean)).find(Boolean)
    if (id && ids.has(id)) {
      for (let cursor = start; cursor < index; cursor += 1) remove.add(cursor)
      removed += 1
    }
  }
  if (removed > ids.size) throw new Error('Task metadata removal was ambiguous.')
  return lines.filter((_line, lineIndex) => !remove.has(lineIndex)).join('')
}

export const previewJournalHold = (projectRoot: string, date: string, ids: string[], at: string): Plan => planHold(path.resolve(projectRoot), date, ids, at)

const writePair = (
  entries: Array<{ path: string; before: string | null; after: string }>,
  rename = fs.renameSync,
  writeMarker: typeof fs.writeFileSync = fs.writeFileSync,
): void => {
  const temps: string[] = []
  const backups: string[] = entries.map(() => '')
  const backedUp = entries.map(() => false)
  const installed = entries.map(() => false)
  const backlog = entries.find((entry) => path.basename(entry.path) === 'backlog.json')
  if (!backlog) throw new Error('Paired journal write requires the backlog file as its recovery anchor.')
  const root = path.resolve(path.dirname(backlog.path), '..', '..')
  const markerPath = journalBacklogTransactionMarkerPath(root)
  ensureSafeParent(root, markerPath)
  if (exists(markerPath)) throw new Error(`An interrupted transaction blocks this write; inspect ${markerPath}.`)
  const markerDirectory = path.dirname(markerPath)
  ensureDirectory(markerDirectory)
  for (const entry of entries) {
    ensureSafeParent(root, entry.path)
    const current = regularText(entry.path)
    if (current !== entry.before) throw new Error(`Paired-write input changed before commit: ${entry.path}`)
  }
  const marker = {
    version: 1,
    files: entries.map((entry) => ({
      path: path.relative(root, entry.path),
      beforeSha256: entry.before === null ? null : sha256(entry.before),
      afterSha256: sha256(entry.after),
      rollbackPath: entry.before === null ? null : `${entry.path}.${randomUUID()}.rollback`,
    })),
  }
  let markerWritten = false
  let rolledBack = false
  let allCommitted = false
  try {
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index]
      const directory = path.dirname(entry.path)
      ensureDirectory(directory)
      const temp = path.join(directory, `.${path.basename(entry.path)}.${randomUUID()}.tmp`)
      fs.writeFileSync(temp, entry.after, { flag: 'wx', mode: 0o600 })
      temps.push(temp)
      backups[index] = (marker.files[index].rollbackPath as string | null) ?? ''
    }
    writeMarker(markerPath, `${JSON.stringify(marker, null, 2)}\n`, { flag: 'wx', mode: 0o600 })
    markerWritten = true
    for (const entry of entries) {
      const current = regularText(entry.path)
      if (current !== entry.before) throw new Error(`Paired-write input changed before rename: ${entry.path}`)
    }
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index]
      const stat = exists(entry.path) ? fs.lstatSync(entry.path) : null
      if (stat && (stat.isSymbolicLink() || !stat.isFile())) throw new Error(`Refusing non-file or symlink path: ${entry.path}`)
      if (stat) {
        const backup = backups[index]
        rename(entry.path, backup)
        backedUp[index] = true
      }
    }
    entries.forEach((entry, index) => {
      rename(temps[index], entry.path)
      installed[index] = true
    })
    temps.length = 0
    allCommitted = true
    for (const backup of backups) if (backup) try { fs.unlinkSync(backup) } catch { /* committed data is safe; leave a recovery copy */ }
    backups.length = 0
    fs.unlinkSync(markerPath)
    markerWritten = false
  } catch (error) {
    if (allCommitted) throw error
    let restored = true
    if (markerWritten) {
      for (let index = entries.length - 1; index >= 0; index -= 1) {
        const backup = backups[index]
        if (installed[index]) {
          try { fs.unlinkSync(entries[index].path) } catch { restored = false }
        }
        if (backedUp[index]) {
          if (exists(backup)) {
            try { fs.renameSync(backup, entries[index].path) } catch { restored = false }
          } else restored = false
        }
      }
    }
    rolledBack = markerWritten && restored
    throw error
  } finally {
    for (const temp of temps) try { fs.unlinkSync(temp) } catch { /* already renamed */ }
    if (markerWritten && rolledBack) try { fs.unlinkSync(markerPath) } catch { /* keep guard if cleanup failed */ }
  }
}

const ensureSafeParent = (root: string, filePath: string): void => {
  const relative = path.relative(root, filePath)
  if (!relative || relative.startsWith(`..${path.sep}`) || relative === '..' || path.isAbsolute(relative)) throw new Error(`Refusing path outside the project root: ${filePath}`)
  ensureDirectory(root)
  const parts = relative.split(path.sep).slice(0, -1)
  let cursor = root
  for (const part of parts) {
    cursor = path.join(cursor, part)
    if (exists(cursor)) ensureDirectory(cursor)
    else fs.mkdirSync(cursor)
  }
}

export const applyJournalHold = (projectRoot: string, date: string, ids: string[], at: string, approveHash: string): void => {
  const preview = planHold(path.resolve(projectRoot), date, ids, at)
  if (preview.approveHash !== approveHash) throw new Error('Approval hash does not match the exact backlog preview; source, backlog, or pipeline changed.')
  const latestSource = regularText(preview.sourcePath)
  const latestBacklog = regularText(preview.backlogPath)
  if (latestSource !== preview.sourceBefore || latestBacklog !== preview.backlogBefore) throw new Error('Backlog inputs changed during apply; create a fresh preview.')
  writePair([
    { path: preview.sourcePath, before: preview.sourceBefore, after: preview.sourceAfter },
    { path: preview.backlogPath, before: preview.backlogBefore, after: preview.backlogAfter },
  ])
}

export const activatedBacklogContent = (backlog: JournalBacklog, ids: string[], at: string): string => {
  if (new Set(ids).size !== ids.length) throw new Error('Backlog task IDs must be unique.')
  const selected = ids.map((id) => {
    const entry = backlog.tasks.find((candidate) => candidate.task.id === id)
    if (!entry) throw new Error(`Selected task ${id} is not in the backlog.`)
    return entry
  })
  return serialize({
    ...backlog,
    tasks: backlog.tasks.filter((entry) => !ids.includes(entry.task.id)),
    history: [...backlog.history, ...selected.map((entry) => ({ ...entry, archivedAt: at }))],
  })
}

export const writeJournalPair = (entries: Array<{ path: string; before: string | null; after: string }>): void => writePair(entries)

export const journalBacklogInternals = { pipelineHash, writePair, serialize, sha256, transactionMarkerPath: journalBacklogTransactionMarkerPath }
