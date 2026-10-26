import * as fs from 'node:fs'
import * as path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { buildJournalEntry } from './entries.ts'
import { parseJournalTasks } from './format-journal-core.ts'
import { journalDate } from './journal-date.ts'
import {
  patchTaskLedger,
  readTaskMetadata,
  mergeTaskProgressUpdates,
  taskProgressLines,
  withTaskId,
  type JournalTaskMetadata,
} from './journal-tasks.ts'

export type JournalStartOptions = {
  section?: string
  carryIds: string[]
  descriptions: string[]
}

export type JournalStartPreview = {
  date: string
  at: string
  draftPath: string
  before: string
  after: string
  preview: string
  approveHash: string
  sourceFingerprints: { draft: string | null; previous: { path: string; sha256: string } | null; pipeline: string }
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
const PIPELINE_FILES = ['journal-start.ts', 'journal-start-core.ts', 'journal-tasks.ts', 'format-journal-core.ts', 'entries.ts', 'journal-date.ts']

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

const validateOptions = (options: JournalStartOptions): { section?: string; carryIds: string[]; descriptions: string[] } => {
  if (!Array.isArray(options.carryIds) || !Array.isArray(options.descriptions)) throw new Error('Invalid journal:start options.')
  const section = options.section?.trim()
  if ((options.carryIds.length || options.descriptions.length) && !section) {
    throw new Error('--section is required when carrying or adding tasks.')
  }
  if (section && (/^[#\s]*$/.test(section) || /[\r\n]/.test(section) || section.startsWith('-'))) {
    throw new Error('Section must be a non-empty single-line heading.')
  }
  if (new Set(options.carryIds).size !== options.carryIds.length) throw new Error('Selected carry task IDs must be unique.')
  for (const id of options.carryIds) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(id)) throw new Error(`Invalid carry task ID: ${id}`)
  }
  for (const description of options.descriptions) {
    if (typeof description !== 'string' || !description.trim() || /[\r\n]/.test(description)) {
      throw new Error('Task descriptions must be non-empty single-line values.')
    }
  }
  return { ...(section ? { section } : {}), carryIds: [...options.carryIds], descriptions: [...options.descriptions] }
}

const planJournalStart = (dependencies: JournalStartDependencies & { at: string }): JournalStartPreview => {
  const projectRoot = fs.realpathSync(path.resolve(dependencies.projectRoot))
  const atDate = canonicalAt(dependencies.at)
  const date = journalDate(atDate)
  const options = validateOptions(dependencies.options)
  const journalDirectory = safeJournalDirectory(projectRoot, true)
  const draft = path.join(journalDirectory, `${date}.draft.md`)
  const published = path.join(journalDirectory, `${date}.md`)
  if (pathExists(published)) {
    assertRegularFile(published)
    throw new Error(`Published journal already exists: ${published}`)
  }

  const sourceBefore = maybeReadRegularFile(draft)
  const before = sourceBefore ?? ''
  const workingSource = sourceBefore ?? ((options.carryIds.length || options.descriptions.length)
    ? buildJournalEntry(atDate.toISOString(), longDate(atDate), date, journalDirectory).content
    : '')
  const split = splitStartFrontmatter(workingSource)
  if (workingSource && !split.frontmatter) throw new Error(`Malformed frontmatter in ${draft}`)

  const previousPath = options.carryIds.length ? latestCompletedPath(journalDirectory, date) : null
  const previousRaw = previousPath ? maybeReadRegularFile(previousPath) : null
  const previousSplit = previousRaw === null ? null : splitStartFrontmatter(previousRaw)
  if (previousRaw !== null && !previousSplit?.frontmatter) throw new Error(`Malformed frontmatter in ${previousPath}`)
  const previousDate = previousPath ? path.basename(previousPath, '.md') : date
  const previousMetadata = previousSplit ? readTaskMetadata(previousSplit.frontmatter, previousDate) : new Map<string, JournalTaskMetadata>()
  const sourceOpenTasks = new Map<string, { line: string; section: string; text: string; metadata: JournalTaskMetadata }>()
  if (previousSplit) {
    const lines = previousSplit.body.split(/\r?\n/)
    const sourceCheckboxes = tasksFromCollector(previousSplit.body, previousDate)
    for (const task of sourceCheckboxes) {
      const metadata = previousMetadata.get(task.id) ?? [...previousMetadata.values()].find((entry) => sameTask(entry, task))
      const status = task.completed ? 'completed' : 'open'
      if (status !== 'open') continue
      const id = metadata?.id ?? task.id
      if (sourceOpenTasks.has(id)) throw new Error(`Latest completed journal contains duplicate task ID: ${id}`)
      const updates = mergeTaskProgressUpdates(metadata?.updates, task.updates)
      const record: JournalTaskMetadata = {
        ...metadata,
        id,
        section: task.section,
        text: task.text,
        status,
        ...(task.ticket ? { ticket: task.ticket } : {}),
        ...(task.session_id ? { session_id: task.session_id } : {}),
        ...(updates.length ? { updates } : {}),
      }
      sourceOpenTasks.set(id, {
        line: withStableTaskId(lines[task.sourceLineIndex as number], id),
        section: task.section,
        text: task.text,
        metadata: record,
      })
    }
    for (const metadata of previousMetadata.values()) {
      if (metadata.status !== 'open') continue
      const matchingCheckbox = sourceCheckboxes.find((task) => task.id === metadata.id || sameTask(task, metadata))
      if (matchingCheckbox) continue // Checkbox state is authoritative, including checked tasks.
      if (sourceOpenTasks.has(metadata.id)) continue
      sourceOpenTasks.set(metadata.id, {
        line: `- [ ] ${metadata.text} <!-- task-id: ${metadata.id} -->`,
        section: metadata.section,
        text: metadata.text,
        metadata,
      })
    }
  }

  let nextBody = split.body
  let after = before
  if (options.carryIds.length || options.descriptions.length) {
    const section = targetSection(nextBody, options.section as string).canonical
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
    const selectedMetadata = new Map<string, JournalTaskMetadata>()

    for (const id of options.carryIds) {
      const task = sourceOpenTasks.get(id)
      if (!task) throw new Error(`Selected task ${id} is not open in the latest completed journal.`)
      if (task.section.toLowerCase() !== section.toLowerCase()) {
        throw new Error(`Selected task ${id} belongs to section "${task.section}", not "${section}".`)
      }
      // Task IDs remain authoritative even if today's checkbox is completed or edited.
      if (currentIds.has(id) || targetTexts.has(task.text.toLowerCase())) continue
      const updates = mergeTaskProgressUpdates(task.metadata.updates)
      const taskIndent = task.line.match(/^[ \t]*/)?.[0] ?? ''
      const taskLines = [withStableTaskId(task.line, id), ...taskProgressLines(updates, `${taskIndent}  `)]
      additions.push(...taskLines)
      selectedMetadata.set(id, { ...task.metadata, ...(updates.length ? { updates } : {}) })
      targetTexts.add(task.text.toLowerCase())
      currentIds.add(id)
    }

    for (const description of options.descriptions) {
      const normalized = description.trim().replace(/\bLRX-\d+\b/gi, (ticket) => ticket.toUpperCase())
      if (targetTexts.has(normalized.toLowerCase())) continue
      const id = collectorTaskId(date, section, normalized)
      if (currentIds.has(id)) throw new Error(`Task ID collision while adding: ${id}`)
      additions.push(withStableTaskId(`- [ ] ${normalized}`, id))
      targetTexts.add(normalized.toLowerCase())
      currentIds.add(id)
    }

    if (additions.length) {
      nextBody = appendTargetTasks(nextBody, section, additions)
    }
    const ledger = new Map(currentMetadata)
    for (const task of tasksFromCollector(nextBody, date)) {
      const matchedByText = [...ledger.values()].find((entry) => sameTask(entry, task)) ??
        [...previousMetadata.values()].find((entry) => sameTask(entry, task))
      const prior = ledger.get(task.id) ?? selectedMetadata.get(task.id) ?? previousMetadata.get(task.id) ?? matchedByText
      const id = prior?.id ?? task.id
      const updates = mergeTaskProgressUpdates(prior?.updates, task.updates)
      const metadata: JournalTaskMetadata = {
        ...prior,
        id,
        section: task.section,
        text: task.text,
        status: task.completed ? 'completed' : 'open',
        ...(task.ticket ? { ticket: task.ticket } : {}),
        ...(task.session_id ? { session_id: task.session_id } : {}),
        ...(updates.length ? { updates } : {}),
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
  const sourceFingerprints = { draft: draftFingerprint, previous: previousFingerprint, pipeline }
  const identity = {
    version: 1,
    at: atDate.toISOString(),
    date,
    options,
    draftPath: path.relative(projectRoot, draft),
    sourceFingerprints,
    beforeSha256: sha256(before),
    afterSha256: sha256(after),
  }
  return {
    date,
    at: atDate.toISOString(),
    draftPath: path.relative(projectRoot, draft),
    before,
    after,
    preview: fullDiff(path.relative(projectRoot, draft), before, after),
    approveHash: sha256(stableJson(identity)),
    sourceFingerprints,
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
  if (preview.before === preview.after) return { draftPath, changed: false }

  if (!pathExists(journalDirectory)) fs.mkdirSync(journalDirectory, { recursive: true })
  safeJournalDirectory(root, false)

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
