import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { journalDate } from './journal-date.ts'
import { mergeTaskProgressUpdates, readTaskMetadata, type TaskNextAction, type TaskProgressUpdate } from './journal-tasks.ts'
import { parseJournalTasks, splitJournal, type JournalTask } from './format-journal-core.ts'
import { assertJournalBacklogTransactionClear } from './journal-transaction-guard.ts'

export type BriefArguments = { date: string | null; priorityTaskIds: string[]; format: 'markdown' | 'json'; view: 'full' | 'decision'; help: boolean }

export type JournalBriefV1 = {
  version: 1
  source: { file: string; date: string; label: string }
  selection: { requestedDate: string | null; localToday: string; fallback: boolean }
  outcomes: JournalBriefOutcome[]
  completed: JournalBriefTask[]
  open: JournalBriefTask[]
  blockers: JournalBriefTask[]
  followUps: JournalBriefTask[]
  nextDayRemaining: { dateLabel: string; tasks: JournalBriefTask[] }
  explicitlySelectedPriorityTasks: JournalBriefTask[]
  notes: string[]
}

export type JournalBriefTask = {
  id: string
  section: string
  text: string
  status: 'complete' | 'open'
  source: {
    journalDate: string
    file: string
    statusSource: 'checkbox' | 'task-metadata'
    checkbox: 'complete' | 'open' | null
    metadataField?: 'tasks' | 'open_tasks'
  }
  updates: TaskProgressUpdate[]
  context?: string
  next_action?: TaskNextAction
  follow_up_of?: string
  repo?: string
}

export type JournalBriefOutcome = {
  section: string
  text: string
  source: { journalDate: string; file: string; kind: 'non-checkbox-bullet' | 'journal-prose' }
}

export type JournalBriefDecisionViewV1 = {
  version: 1
  view: 'decision'
  source: { file: string; date: string; label: string; sha256: string }
  selection: JournalBriefV1['selection']
  tasks: Array<{
    id: string
    section: string
    sectionTruncated: boolean
    originalSectionLength: number
    outcome: string
    outcomeTruncated: boolean
    originalOutcomeLength: number
    context?: { text: string; truncated: boolean; originalTextLength: number }
    nextAction?: {
      text: string; truncated: boolean; originalTextLength: number; section?: string
      context?: { text: string; truncated: boolean; originalTextLength: number }
    }
    followUpOf?: string
    repo?: string
    checkbox: 'checked' | 'unchecked' | null
    status: 'complete' | 'open'
    source: {
      statusSource: 'checkbox' | 'task-metadata'
      metadataField?: 'tasks' | 'open_tasks'
    }
    notes: Array<{ text: string; date?: string; dateSource?: 'explicit-note-date' | 'containing-journal-entry'; truncated: boolean; originalTextLength: number }>
    notesOmitted: number
    notesTruncated: number
  }>
  outcomes: Array<{ section: string; text: string; kind: JournalBriefOutcome['source']['kind'] }>
  notes: string[]
  counts: {
    tasks: number
    sectionTruncated: number
    taskTextTruncated: number
    taskNotesTruncated: number
    omittedTaskNotes: number
    contextTruncated: number
    nextActionTruncated: number
    nextActionContextTruncated: number
    outcomes: number
    omittedOutcomes: number
    outcomeTextTruncated: number
  }
}

export type BuildBriefOptions = {
  args?: string[]
  cwd?: string
  journalDir?: string
  now?: Date
  timeZone?: string
}

const validDate = (value: string): boolean => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const parsed = new Date(`${value}T00:00:00Z`)
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
}

export const parseBriefArguments = (args: string[]): BriefArguments => {
  let date: string | null = null
  let help = false
  let format: 'markdown' | 'json' = 'markdown'
  let formatSet = false
  let view: 'full' | 'decision' = 'full'
  let viewSet = false
  const priorityTaskIds: string[] = []
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index]
    if (flag === '--help' && !help) { help = true; continue }
    if (flag === '--date') {
      const value = args[index + 1]
      if (date !== null || !value || value.startsWith('--') || !validDate(value)) {
        throw new Error(`Invalid or duplicate --date value: ${value ?? ''}`)
      }
      date = value
      index += 1
      continue
    }
    if (flag === '--format') {
      const value = args[index + 1]
      if (formatSet || (value !== 'markdown' && value !== 'json')) {
        throw new Error('--format must be markdown or json and may be supplied once.')
      }
      format = value
      formatSet = true
      index += 1
      continue
    }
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
    if (flag === '--priority-task') {
      const value = args[index + 1]
      if (!value || value.startsWith('--') || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/.test(value)) {
        throw new Error('--priority-task requires a valid task ID.')
      }
      if (priorityTaskIds.includes(value)) throw new Error(`Duplicate priority task ID: ${value}`)
      priorityTaskIds.push(value)
      index += 1
      continue
    }
    throw new Error(`Unknown argument: ${flag}. Usage: journal:brief [--date YYYY-MM-DD] [--priority-task TASK_ID ...] [--format markdown|json] [--view full|decision] [--help]`)
  }
  return { date, priorityTaskIds, format, view, help }
}

const dateFromName = (name: string, extension: 'draft' | 'published'): string | null => {
  const suffix = extension === 'draft' ? '.draft.md' : '.md'
  if (!name.endsWith(suffix)) return null
  const date = name.slice(0, -suffix.length)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null
  const parsed = new Date(`${date}T00:00:00Z`)
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date ? date : null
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

const canonicalJournalFile = async (journalDir: string, filePath: string): Promise<string> => {
  const metadata = await fs.lstat(filePath)
  if (metadata.isSymbolicLink()) throw new Error('Selected journal entry is a symlink; refusing to read it.')
  if (!metadata.isFile()) throw new Error('Selected journal entry is not a regular file; refusing to read it.')
  const [realJournalDir, realFile] = await Promise.all([fs.realpath(journalDir), fs.realpath(filePath)])
  if (!isWithin(realJournalDir, realFile)) throw new Error('Selected journal entry resolves outside content/journal; refusing to read it.')
  return realFile
}

const selectJournal = async (
  journalDir: string,
  requestedDate: string | null,
  localToday: string,
): Promise<{ date: string; filePath: string; label: string }> => {
  let names: string[]
  try { names = await fs.readdir(journalDir) } catch { names = [] }
  const drafts = names.map((name) => ({ name, date: dateFromName(name, 'draft') }))
    .filter((entry): entry is { name: string; date: string } => entry.date !== null)
  const published = names.map((name) => ({ name, date: dateFromName(name, 'published') }))
    .filter((entry): entry is { name: string; date: string } => entry.date !== null)
  if (requestedDate) {
    const exactDraft = drafts.find((entry) => entry.date === requestedDate)
    if (exactDraft) return { date: requestedDate, filePath: path.join(journalDir, exactDraft.name), label: 'requested journal draft' }
    const exactPublished = published.find((entry) => entry.date === requestedDate)
    if (exactPublished) return { date: requestedDate, filePath: path.join(journalDir, exactPublished.name), label: 'requested published journal' }
    throw new Error(`No journal draft or published journal found for ${requestedDate}.`)
  }
  const todayDraft = drafts.find((entry) => entry.date === localToday)
  if (todayDraft) return { date: todayDraft.date, filePath: path.join(journalDir, todayDraft.name), label: 'today draft' }
  const priorPublished = published.filter((entry) => entry.date <= localToday).sort((a, b) => a.date.localeCompare(b.date))
  const latestPublished = priorPublished[priorPublished.length - 1]
  if (latestPublished) return { date: latestPublished.date, filePath: path.join(journalDir, latestPublished.name), label: 'latest published journal (no today draft)' }
  throw new Error(`No journal draft for ${localToday} or earlier published journal found in ${journalDir}.`)
}

type BriefSourceTask = JournalTask & {
  statusSource: 'checkbox' | 'task-metadata'
  metadataField?: 'tasks' | 'open_tasks'
}

const toBriefTask = (task: BriefSourceTask, date: string, file: string): JournalBriefTask => ({
  id: task.id,
  section: task.section,
  text: task.text,
  status: task.completed ? 'complete' : 'open',
  source: {
    journalDate: date,
    file,
    statusSource: task.statusSource,
    checkbox: task.statusSource === 'checkbox' ? task.completed ? 'complete' : 'open' : null,
    ...(task.metadataField ? { metadataField: task.metadataField } : {}),
  },
  updates: task.updates ?? [],
  ...(task.context ? { context: task.context } : {}),
  ...(task.next_action ? { next_action: task.next_action } : {}),
  ...(task.follow_up_of ? { follow_up_of: task.follow_up_of } : {}),
  ...(task.repo ? { repo: task.repo } : {}),
})

const nextCalendarDate = (date: string): string => {
  const next = new Date(`${date}T00:00:00Z`)
  next.setUTCDate(next.getUTCDate() + 1)
  return next.toISOString().slice(0, 10)
}

const outcomesFromBody = (body: string, date: string, file: string): JournalBriefOutcome[] => {
  const outcomes: JournalBriefOutcome[] = []
  let section = ''
  let fence: { character: '`' | '~'; length: number } | null = null
  let inComment = false
  let paragraph: string[] = []
  let bullet: string[] = []
  let skippingNestedContinuation = false
  const addOutcome = (lines: string[], kind: JournalBriefOutcome['source']['kind']) => {
    const text = lines.map((line) => line.trim()).filter(Boolean).join(' ')
    if (section && text) outcomes.push({ section, text, source: { journalDate: date, file, kind } })
  }
  const flushParagraph = () => {
    addOutcome(paragraph, 'journal-prose')
    paragraph = []
  }
  const flushBullet = () => {
    addOutcome(bullet, 'non-checkbox-bullet')
    bullet = []
  }
  const withoutComments = (source: string): string => {
    let line = source
    let output = ''
    while (line) {
      if (inComment) {
        const end = line.indexOf('-->')
        if (end < 0) return output
        line = line.slice(end + 3)
        inComment = false
        continue
      }
      const start = line.indexOf('<!--')
      if (start < 0) return output + line
      output += line.slice(0, start)
      line = line.slice(start + 4)
      inComment = true
    }
    return output
  }
  for (const sourceLine of body.split(/\r?\n/)) {
    const fenceMatch = sourceLine.match(/^\s*(`{3,}|~{3,})/)
    if (fenceMatch) {
      const marker = fenceMatch[1]
      if (!fence) {
        flushBullet()
        flushParagraph()
        fence = { character: marker[0] as '`' | '~', length: marker.length }
      } else if (marker[0] === fence.character && marker.length >= fence.length) {
        fence = null
      }
      continue
    }
    if (fence) continue
    const line = withoutComments(sourceLine)
    if (inComment || !line.trim()) {
      flushBullet()
      flushParagraph()
      skippingNestedContinuation = false
      continue
    }
    const heading = line.match(/^##\s+(.+?)\s*$/)
    if (heading) {
      flushBullet()
      flushParagraph()
      section = heading[1]
      continue
    }
    if (/^\s*#{1,6}\s+/.test(line)) {
      flushBullet()
      flushParagraph()
      continue
    }
    if (/^\s*[-*+]\s+\[/.test(line)) {
      flushBullet()
      flushParagraph()
      skippingNestedContinuation = /^\s+/.test(line)
      continue
    }
    const listItem = line.match(/^(\s*)[-*+]\s+(.+?)\s*$/)
    if (listItem) {
      flushBullet()
      flushParagraph()
      if (listItem[1]) {
        skippingNestedContinuation = true
        continue
      }
      skippingNestedContinuation = false
      if (section) bullet = [listItem[2]]
      continue
    }
    if (skippingNestedContinuation && /^\s+/.test(line)) continue
    skippingNestedContinuation = false
    if (bullet.length) {
      bullet.push(line.trim())
      continue
    }
    flushBullet()
    if (section) paragraph.push(line.trim())
  }
  flushBullet()
  flushParagraph()
  return outcomes
}

const buildJournalBriefDetailed = async (options: BuildBriefOptions = {}): Promise<{ brief: JournalBriefV1; sourceSha256: string; taskOrder: string[] }> => {
  const args = parseBriefArguments(options.args ?? [])
  if (args.help) throw new Error('HELP_REQUESTED')
  const now = options.now ?? new Date()
  const localToday = journalDate(now, options.timeZone ?? 'America/Toronto')
  const cwd = await fs.realpath(path.resolve(options.cwd ?? process.cwd()))
  assertJournalBacklogTransactionClear(cwd)
  const journalDir = await canonicalJournalDir(cwd, path.resolve(options.journalDir ?? path.join(cwd, 'content', 'journal')))
  const selected = await selectJournal(journalDir, args.date, localToday)
  const selectedFile = await canonicalJournalFile(journalDir, selected.filePath)
  const rawBytes = await fs.readFile(selectedFile)
  const raw = rawBytes.toString('utf8')
  const { frontmatter, body } = splitJournal(raw)
  const parsedTasks = body.trim() ? parseJournalTasks(body, selected.date).tasks : []
  const metadata = readTaskMetadata(frontmatter, selected.date)
  const sourceFile = path.basename(selected.filePath)
  const isPublished = sourceFile.endsWith('.md') && !sourceFile.endsWith('.draft.md')
  const metadataField: 'tasks' | 'open_tasks' = /^tasks\s*:/m.test(frontmatter) ? 'tasks' : 'open_tasks'
  const textKey = (section: string, text: string): string => `${section.toLowerCase()}\n${text.toLowerCase()}`
  const checkboxTextCounts = new Map<string, number>()
  for (const task of parsedTasks) {
    const key = textKey(task.section, task.text)
    checkboxTextCounts.set(key, (checkboxTextCounts.get(key) ?? 0) + 1)
  }
  const matchedMetadataIds = new Set<string>()
  const tasks: BriefSourceTask[] = parsedTasks.flatMap((task) => {
    const textMatches = [...metadata.values()].filter((entry) => textKey(entry.section, entry.text) === textKey(task.section, task.text))
    const matchingMetadata = metadata.get(task.id) ?? (
      checkboxTextCounts.get(textKey(task.section, task.text)) === 1 && textMatches.length === 1
        ? textMatches[0]
        : undefined
    )
    if (matchingMetadata) matchedMetadataIds.add(matchingMetadata.id)
    if (matchingMetadata?.status === 'on-hold') {
      if (task.completed) throw new Error(`On-hold task ${task.id} cannot have a checked checkbox.`)
      return []
    }
    return [{
      ...task,
      statusSource: 'checkbox',
      updates: mergeTaskProgressUpdates(matchingMetadata?.updates, task.updates),
      ...(matchingMetadata?.context ? { context: matchingMetadata.context } : {}),
      ...(matchingMetadata?.next_action ? { next_action: matchingMetadata.next_action } : {}),
      ...(matchingMetadata?.follow_up_of ? { follow_up_of: matchingMetadata.follow_up_of } : {}),
      ...(matchingMetadata?.repo ? { repo: matchingMetadata.repo } : {}),
    }]
  })
  if (isPublished) {
    for (const task of metadata.values()) {
      if (task.status === 'on-hold') continue
      if (matchedMetadataIds.has(task.id)) continue
      tasks.push({
        section: task.section,
        text: task.text,
        id: task.id,
        completed: task.status === 'completed',
        statusSource: 'task-metadata',
        metadataField,
        updates: task.updates ?? [],
        ...(task.context ? { context: task.context } : {}),
        ...(task.next_action ? { next_action: task.next_action } : {}),
        ...(task.follow_up_of ? { follow_up_of: task.follow_up_of } : {}),
        ...(task.repo ? { repo: task.repo } : {}),
        ...(task.ticket ? { ticket: task.ticket } : {}),
        ...(task.session_id ? { session_id: task.session_id } : {}),
      })
    }
  }
  const taskById = new Map(tasks.map((task) => [task.id, task]))
  for (const id of args.priorityTaskIds) {
    const task = taskById.get(id)
    if (!task) throw new Error(`Unknown --priority-task ID for ${selected.date}: ${id}`)
    if (task.completed) throw new Error(`Priority task must be open: ${id}`)
  }
  const file = path.relative(cwd, selectedFile)
  const completed = tasks.filter((task) => task.completed).map((task) => toBriefTask(task, selected.date, file))
  const openTasks = tasks.filter((task) => !task.completed)
  const open = openTasks.map((task) => toBriefTask(task, selected.date, file))
  const blockers = tasks.filter((task) => /\b(blocker|blocked|blocking)\b/i.test(task.text))
    .map((task) => toBriefTask(task, selected.date, file))
  const followUps = tasks.filter((task) => /\b(follow[- ]?up|waiting|awaiting|pending)\b/i.test(task.text))
    .map((task) => toBriefTask(task, selected.date, file))
  const selectedPriorities = args.priorityTaskIds.map((id) => toBriefTask(taskById.get(id)!, selected.date, file))
  const outcomes = outcomesFromBody(body, selected.date, file)
  const brief: JournalBriefV1 = {
    version: 1,
    source: { file, date: selected.date, label: selected.label },
    selection: { requestedDate: args.date, localToday, fallback: selected.label.startsWith('latest published journal') },
    outcomes,
    completed,
    open,
    blockers,
    followUps,
    nextDayRemaining: { dateLabel: `${nextCalendarDate(selected.date)} (next day after ${selected.date})`, tasks: open },
    explicitlySelectedPriorityTasks: selectedPriorities,
    notes: [
      tasks.some((task) => task.statusSource === 'task-metadata')
        ? 'Checkbox-backed task status comes from source journal checkboxes; metadata-only published task status comes from the task ledger. No external status or completion inference was used.'
        : 'Task status comes only from source journal checkboxes; no external status or completion inference was used.',
      blockers.length ? 'Blockers below are only tasks whose text explicitly uses blocker wording.' : 'No blocker is explicitly described in the selected journal tasks.',
      followUps.some((task) => task.status === 'complete')
        ? followUps.some((task) => task.status === 'complete' && task.source.statusSource === 'task-metadata')
          ? 'Follow-up wording on completed checkbox or task-metadata records is retained as a signal; no task status was inferred or changed.'
          : 'Follow-up wording on checked tasks is retained as a follow-up signal; those tasks were not reopened.'
        : followUps.some((task) => task.source.statusSource === 'task-metadata')
          ? 'Follow-up wording on metadata-only tasks is shown as a signal; task-metadata status is preserved.'
        : 'Follow-up wording is shown without changing checkbox state.',
      outcomes.length
        ? 'Captured outcomes include non-checkbox bullets and section prose; they are source text only and do not imply task completion.'
        : 'No outcome bullets or section prose are recorded in the selected source.',
      !tasks.some((task) => task.statusSource === 'checkbox') ? 'No checkbox tasks are recorded in the selected source.' : '',
      tasks.some((task) => task.statusSource === 'task-metadata')
        ? 'Metadata-only published task status comes from the task ledger, not a source checkbox.' : '',
      args.priorityTaskIds.length ? 'Priority tasks are only those explicitly selected by --priority-task.' : 'No priority was inferred or assigned.',
      'No assignment or ownership is inferred.',
    ].filter(Boolean),
  }
  return { brief, sourceSha256: createHash('sha256').update(rawBytes).digest('hex'), taskOrder: tasks.map((task) => task.id) }
}

export const buildJournalBrief = async (options: BuildBriefOptions = {}): Promise<JournalBriefV1> =>
  (await buildJournalBriefDetailed(options)).brief

const DECISION_TEXT_LIMIT = 240
const DECISION_NOTES_LIMIT = 5
const DECISION_OUTCOMES_LIMIT = 20
const compactText = (text: string): string => text.replace(/[\r\n\t]+/g, ' ').trim().slice(0, DECISION_TEXT_LIMIT)

const toJournalBriefDecisionView = (brief: JournalBriefV1, sourceSha256: string, taskOrder: string[]): JournalBriefDecisionViewV1 => {
  const taskById = new Map([...brief.completed, ...brief.open].map((task) => [task.id, task]))
  const tasks = taskOrder.flatMap((id) => taskById.has(id) ? [taskById.get(id)!] : [])
  const outcomes = brief.outcomes.slice(0, DECISION_OUTCOMES_LIMIT)
  return {
    version: 1,
    view: 'decision',
    source: { ...brief.source, sha256: sourceSha256 },
    selection: brief.selection,
    tasks: tasks.map((task) => ({
      id: task.id,
      section: compactText(task.section),
      sectionTruncated: task.section.length > DECISION_TEXT_LIMIT,
      originalSectionLength: task.section.length,
      outcome: compactText(task.text),
      outcomeTruncated: task.text.length > DECISION_TEXT_LIMIT,
      originalOutcomeLength: task.text.length,
      ...(task.context ? { context: {
        text: compactText(task.context), truncated: task.context.length > DECISION_TEXT_LIMIT, originalTextLength: task.context.length,
      } } : {}),
      ...(task.next_action ? { nextAction: {
        text: compactText(task.next_action.text), truncated: task.next_action.text.length > DECISION_TEXT_LIMIT,
        originalTextLength: task.next_action.text.length,
        ...(task.next_action.section ? { section: compactText(task.next_action.section) } : {}),
        ...(task.next_action.context ? { context: {
          text: compactText(task.next_action.context), truncated: task.next_action.context.length > DECISION_TEXT_LIMIT,
          originalTextLength: task.next_action.context.length,
        } } : {}),
      } } : {}),
      ...(task.follow_up_of ? { followUpOf: task.follow_up_of } : {}),
      ...(task.repo ? { repo: task.repo } : {}),
      checkbox: task.source.statusSource === 'checkbox'
        ? task.source.checkbox === 'complete' ? 'checked' : 'unchecked'
        : null,
      status: task.status,
      activityDate: task.source.journalDate,
      source: {
        statusSource: task.source.statusSource,
        ...(task.source.metadataField ? { metadataField: task.source.metadataField } : {}),
      },
      notes: task.updates.slice(0, DECISION_NOTES_LIMIT)
        .map((update) => ({
          text: update.text.slice(0, DECISION_TEXT_LIMIT),
          ...(update.date ? { date: update.date } : {}),
          dateSource: update.date ? 'explicit-note-date' as const : 'containing-journal-entry' as const,
          truncated: update.text.length > DECISION_TEXT_LIMIT,
          originalTextLength: update.text.length,
        })),
      notesOmitted: Math.max(0, task.updates.length - DECISION_NOTES_LIMIT),
      notesTruncated: task.updates.filter((update) => update.text.length > DECISION_TEXT_LIMIT).length,
    })),
    outcomes: outcomes.map((outcome) => ({
      section: compactText(outcome.section), text: compactText(outcome.text), kind: outcome.source.kind,
    })),
    notes: brief.notes,
    counts: {
      tasks: tasks.length,
      sectionTruncated: tasks.filter((task) => task.section.length > DECISION_TEXT_LIMIT).length,
      taskTextTruncated: tasks.filter((task) => task.text.length > DECISION_TEXT_LIMIT).length,
      taskNotesTruncated: tasks.reduce((count, task) => count + task.updates.filter((update) =>
        update.text.length > DECISION_TEXT_LIMIT).length, 0),
      omittedTaskNotes: tasks.reduce((count, task) => count + Math.max(0, task.updates.length - DECISION_NOTES_LIMIT), 0),
      contextTruncated: tasks.filter((task) => Boolean(task.context && task.context.length > DECISION_TEXT_LIMIT)).length,
      nextActionTruncated: tasks.filter((task) => Boolean(task.next_action && task.next_action.text.length > DECISION_TEXT_LIMIT)).length,
      nextActionContextTruncated: tasks.filter((task) => Boolean(task.next_action?.context && task.next_action.context.length > DECISION_TEXT_LIMIT)).length,
      outcomes: outcomes.length,
      omittedOutcomes: brief.outcomes.length - outcomes.length,
      outcomeTextTruncated: outcomes.filter((outcome) => outcome.text.length > DECISION_TEXT_LIMIT).length,
    },
  }
}

export const renderJournalBriefDecisionMarkdown = (view: JournalBriefDecisionViewV1): string => {
  const lines = [
    `# Decision brief — ${view.source.date}`,
    '',
    `Source: \`${view.source.file}\` (${view.source.label}); SHA-256: \`${view.source.sha256}\`; requested date: ${view.selection.requestedDate ?? 'none'}; local today: ${view.selection.localToday}; ${view.selection.fallback ? 'fallback used' : 'no fallback used'}.`,
    '',
    '## Tasks (source status; no completion inference)',
    ...(view.tasks.length ? view.tasks.map((task) => {
      const checkbox = task.checkbox === null ? 'metadata' : task.checkbox === 'checked' ? 'x' : ' '
      const source = task.source.statusSource === 'task-metadata'
        ? `; task-metadata:${task.source.metadataField ?? 'unknown'}; no checkbox`
        : ''
      const section = `${task.section || 'Unsectioned'}${task.sectionTruncated ? ' [truncated]' : ''}`
      const outcome = `${task.outcome}${task.outcomeTruncated ? ' [truncated]' : ''}`
      const notes = task.notes.length ? ` — ${task.notes.map((note) =>
        `${note.date ? `${note.date}: ` : `[undated; recorded in ${task.activityDate} entry] `}${note.text}${note.truncated ? ' [truncated]' : ''}`).join('; ')}` : ''
      const context = task.context ? `; context: ${task.context.text}${task.context.truncated ? ' [truncated]' : ''}` : ''
      const nextAction = task.nextAction ? `; next action: ${task.nextAction.text}${task.nextAction.truncated ? ' [truncated]' : ''}${task.nextAction.section ? ` [section: ${task.nextAction.section}]` : ''}${task.nextAction.context ? ` (action context: ${task.nextAction.context.text}${task.nextAction.context.truncated ? ' [truncated]' : ''})` : ''}` : ''
      const lineage = task.followUpOf ? `; follow-up of: ${task.followUpOf}` : ''
      const repo = task.repo ? `; repository: ${task.repo}` : ''
      const omitted = task.notesOmitted ? ` (${task.notesOmitted} notes omitted)` : ''
      const truncated = task.notesTruncated ? ` (${task.notesTruncated} notes truncated)` : ''
      return `- [${checkbox}] **${section}** (${task.status}; ${task.id}${source}): ${outcome}${repo}${context}${nextAction}${lineage}${notes}${omitted}${truncated}`
    }) : ['_No tasks recorded._']),
    '',
    '## Captured source outcomes (not task completion claims)',
    ...(view.outcomes.length ? view.outcomes.map((outcome) => `- **${outcome.section || 'Unsectioned'}**: ${outcome.text}`) : ['_No source outcomes recorded._']),
    '',
    '## Notes',
    ...view.notes.map((note) => `- ${note}`),
     `- Truncation counts: ${JSON.stringify({ section: view.counts.sectionTruncated, taskText: view.counts.taskTextTruncated, taskNotes: view.counts.taskNotesTruncated, context: view.counts.contextTruncated, nextAction: view.counts.nextActionTruncated, nextActionContext: view.counts.nextActionContextTruncated, omittedTaskNotes: view.counts.omittedTaskNotes, omittedOutcomes: view.counts.omittedOutcomes, outcomeText: view.counts.outcomeTextTruncated })}`,
  ]
  return `${lines.join('\n')}\n`
}

const markdownTask = (task: JournalBriefTask): string =>
  [
    task.source.statusSource === 'checkbox'
      ? `- [${task.source.checkbox === 'complete' ? 'x' : ' '}] **${task.section || 'Unsectioned'}**: ${task.text} (task ${task.id})`
      : `- **[${task.status.toUpperCase()} · task metadata] ${task.section || 'Unsectioned'}**: ${task.text} (task ${task.id}; ${task.source.metadataField})`,
    ...task.updates.map((update) => update.date
      ? `  - ${update.date}: ${update.text}`
      : `  - Undated activity recorded in ${task.source.journalDate} entry: ${update.text}`),
    ...(task.context ? [`  - Current task context: ${task.context}`] : []),
    ...(task.next_action ? [`  - Explicit next action: ${task.next_action.text}${task.next_action.section ? ` (section: ${task.next_action.section})` : ''}${task.next_action.context ? ` — ${task.next_action.context}` : ''}`] : []),
    ...(task.follow_up_of ? [`  - Follow-up of task: ${task.follow_up_of}`] : []),
    ...(task.repo ? [`  - Repository context (not activity): ${task.repo}`] : []),
  ].join('\n')

export const renderJournalBriefMarkdown = (brief: JournalBriefV1): string => {
  const section = (title: string, tasks: JournalBriefTask[], empty: string): string => [
    `## ${title}`,
    ...(tasks.length ? tasks.map(markdownTask) : [`_${empty}_`]),
  ].join('\n')
  const outcomeLines = brief.outcomes.map((outcome) => `- **${outcome.section || 'Unsectioned'}**: ${outcome.text}`)
  const lines = [
    `# Standup brief — ${brief.source.date}`,
    '',
    `Source: \`${brief.source.file}\` (${brief.source.label}); requested date: ${brief.selection.requestedDate ?? 'none'}; local today: ${brief.selection.localToday}; ${brief.selection.fallback ? 'using latest published fallback' : 'no fallback used'}.`,
    '',
    '## Captured outcomes (source journal text; not completion claims)',
    ...(outcomeLines.length ? outcomeLines : ['_No outcome bullets or section prose are recorded._']),
    '',
    section('Completed (checkbox or task metadata)', brief.completed, 'No completed tasks recorded.'),
    '',
    section('Open', brief.open, 'No open checkbox tasks recorded.'),
    '',
    section('Explicit blockers', brief.blockers, 'No task explicitly describes a blocker.'),
    '',
    section('Explicit follow-ups (source status preserved)', brief.followUps, 'No explicit follow-up wording recorded.'),
    '',
    `## Next-day remaining — ${brief.nextDayRemaining.dateLabel}`,
    ...(brief.nextDayRemaining.tasks.length ? brief.nextDayRemaining.tasks.map(markdownTask) : ['_No open tasks to carry forward._']),
    '',
    section('Explicitly selected priorities', brief.explicitlySelectedPriorityTasks, 'No priority was selected or inferred.'),
    '',
    '## Caveats',
    ...brief.notes.map((note) => `- ${note}`),
  ]
  return `${lines.join('\n')}\n`
}

export const journalBriefCli = async (
  args = process.argv.slice(2),
  options: Omit<BuildBriefOptions, 'args'> = {},
): Promise<void> => {
  const parsed = parseBriefArguments(args)
  if (parsed.help) {
    console.log('Usage: journal:brief [--date YYYY-MM-DD] [--priority-task TASK_ID ...] [--format markdown|json] [--view full|decision] [--help]\nRead-only: emits a deterministic standup brief from journal source facts only.')
    return
  }
  const { brief, sourceSha256, taskOrder } = await buildJournalBriefDetailed({ ...options, args })
  if (parsed.view === 'decision') {
    const decision = toJournalBriefDecisionView(brief, sourceSha256, taskOrder)
    console.log(parsed.format === 'json' ? JSON.stringify(decision, null, 2) : renderJournalBriefDecisionMarkdown(decision))
  } else {
    console.log(parsed.format === 'json' ? JSON.stringify(brief, null, 2) : renderJournalBriefMarkdown(brief))
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  journalBriefCli().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : 'Journal brief generation failed.')
    process.exitCode = 1
  })
}
