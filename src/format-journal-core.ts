import * as fs from 'fs'
import * as path from 'path'
import { createHash, randomUUID } from 'crypto'
import {
  mergeTaskProgressUpdates,
  isSafeTaskId,
  parseTaskContext,
  parseTaskNextAction,
  parseTaskProgressUpdates,
  parseTaskRepo,
  patchTaskLedger,
  readTaskMetadata,
  removeSessionFromText,
  sessionIdFromText,
  taskProgressLines,
  type JournalTaskMetadata,
  type TaskProgressUpdate,
  type TaskNextAction,
} from './journal-tasks.ts'
import { assertJournalBacklogTransactionClear } from './journal-transaction-guard.ts'

export type FormatArguments = { date: string | null; taskUpdatesPath: string | null }
export type TaskUpdate = { id: string; completed: boolean; text?: string; updates?: TaskProgressUpdate[]; context?: string | null; next_action?: TaskNextAction | null; repo?: string | null }
export type TaskAddition = {
  id: string
  section: string
  text: string
  completed: boolean
  updates?: TaskProgressUpdate[]
  context?: string
  next_action?: TaskNextAction
  follow_up_of?: string
  ticket?: string
  jira_url?: string
  pr_url?: string
  pr_author?: string
  repo?: string
}
export type TaskUpdatesFile = { date: string; updates: TaskUpdate[]; additions?: TaskAddition[] }
export type JournalTask = {
  section: string
  text: string
  id: string
  completed: boolean
  ticket?: string
  session_id?: string
  jira_url?: string
  pr_url?: string
  pr_author?: string
  repo?: string
  updates?: TaskProgressUpdate[]
  context?: string
  next_action?: TaskNextAction
  follow_up_of?: string
  contextCleared?: boolean
  nextActionCleared?: boolean
  repoCleared?: boolean
  sourceLineIndex?: number
  sourceNoteLineIndexes?: number[]
  sourceIndent?: string
  sourcePrefix?: string
  sourceMiddle?: string
}
export type GeneratedJournal = { tags: string[]; summary: string; body: string }

const realDate = (date: unknown): date is string => {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return false
  const parsed = new Date(`${date}T00:00:00Z`)
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date
}

export const parseFormatArguments = (args: string[]): FormatArguments => {
  let date: string | null = null
  let taskUpdatesPath: string | null = null
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index]
    const value = args[index + 1]
    if ((flag !== '--date' && flag !== '--task-updates') || !value || value.startsWith('--')) {
      throw new Error('Usage: yarn format-journal [--date YYYY-MM-DD [--task-updates PATH]]')
    }
    if (flag === '--date') {
      if (date !== null || !realDate(value)) throw new Error(`Invalid or duplicate --date value: ${value}`)
      date = value
    } else {
      if (taskUpdatesPath !== null) throw new Error('Duplicate --task-updates argument.')
      taskUpdatesPath = value
    }
    index += 1
  }
  if (taskUpdatesPath && !date) throw new Error('--task-updates requires --date YYYY-MM-DD.')
  return { date, taskUpdatesPath }
}

export const parseTaskUpdates = (raw: string, expectedDate: string): TaskUpdatesFile => {
  let input: unknown
  try {
    input = JSON.parse(raw)
  } catch {
    throw new Error('Task updates must be valid JSON.')
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('Task updates must be an object containing date and updates.')
  }
  const record = input as Record<string, unknown>
  if (Object.keys(record).some((key) => !['date', 'updates', 'additions'].includes(key))) {
    throw new Error('Task updates may contain only date, updates, and additions.')
  }
  if (!realDate(record.date) || record.date !== expectedDate) {
    throw new Error(`Task updates date must match ${expectedDate}.`)
  }
  if (!Array.isArray(record.updates)) throw new Error('Task updates must be an array.')
  const ids = new Set<string>()
  const updates = record.updates.map((value, index): TaskUpdate => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error(`Task update ${index + 1} must be an object.`)
    }
    const update = value as Record<string, unknown>
    if (Object.keys(update).some((key) => !['id', 'completed', 'text', 'updates', 'context', 'next_action', 'repo'].includes(key))) {
      throw new Error(`Task update ${index + 1} has an unsupported field.`)
    }
    if (!isSafeTaskId(update.id)) {
      throw new Error(`Task update ${index + 1} needs a safe task ID.`)
    }
    const id = update.id.trim()
    if (ids.has(id)) throw new Error(`Duplicate task update id: ${id}`)
    ids.add(id)
    if (typeof update.completed !== 'boolean') {
      throw new Error(`Task update ${update.id} needs a boolean completed value.`)
    }
    if (update.text !== undefined && (
      typeof update.text !== 'string' || !update.text.trim() || /[\r\n]/.test(update.text)
    )) {
      throw new Error(`Task update ${update.id} text must be a non-empty single line.`)
    }
    if (update.context !== undefined && update.context !== null) {
      try { parseTaskContext(update.context) } catch { throw new Error(`Task update ${id} context must be a non-empty single line or null.`) }
    }
    let next_action: TaskNextAction | null | undefined
    if (update.next_action !== undefined) {
      if (update.next_action === null) next_action = null
      else {
        try { next_action = parseTaskNextAction(update.next_action) } catch { throw new Error(`Task update ${id} next_action must be a valid object or null.`) }
      }
    }
    let repo: string | null | undefined
    if (update.repo !== undefined) {
      if (update.repo === null) repo = null
      else {
        try { repo = parseTaskRepo(update.repo) } catch { throw new Error(`Task update ${id} repo must be a valid repository identifier or null.`) }
      }
    }
    return {
      id,
      completed: update.completed,
      ...(typeof update.text === 'string' ? { text: update.text.trim() } : {}),
      ...(update.updates !== undefined ? { updates: mergeTaskProgressUpdates(parseTaskProgressUpdates(update.updates)) } : {}),
      ...(update.context !== undefined ? { context: update.context === null ? null : parseTaskContext(update.context) } : {}),
      ...(next_action !== undefined ? { next_action } : {}),
      ...(repo !== undefined ? { repo } : {}),
    }
  })
  if (record.additions !== undefined && !Array.isArray(record.additions)) throw new Error('Task additions must be an array.')
  const additionIds = new Set<string>()
  const additions = (record.additions as unknown[] | undefined)?.map((value, index): TaskAddition => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`Task addition ${index + 1} must be an object.`)
    const addition = value as Record<string, unknown>
    const allowed = ['id', 'section', 'text', 'completed', 'updates', 'ticket', 'jira_url', 'pr_url', 'pr_author', 'context', 'next_action', 'follow_up_of', 'repo']
    if (Object.keys(addition).some((key) => !allowed.includes(key))) throw new Error(`Task addition ${index + 1} has an unsupported field.`)
    if (!isSafeTaskId(addition.id)) {
      throw new Error(`Task addition ${index + 1} needs a safe task ID.`)
    }
    const id = addition.id
    if (additionIds.has(id) || ids.has(id)) throw new Error(`Duplicate task addition ID: ${id}`)
    additionIds.add(id)
    const lineValue = (key: string): string => {
      const field = addition[key]
      if (typeof field !== 'string' || !field.trim() || /[\r\n]/.test(field)) {
        throw new Error(`Task addition ${id} needs a non-empty single-line ${key}.`)
      }
      return field.trim()
    }
    if (typeof addition.completed !== 'boolean') throw new Error(`Task addition ${id} needs a boolean completed value.`)
    const result: TaskAddition = {
      id,
      section: lineValue('section'),
      text: lineValue('text'),
      completed: addition.completed,
      ...(addition.updates !== undefined ? { updates: mergeTaskProgressUpdates(parseTaskProgressUpdates(addition.updates)) } : {}),
    }
    if (addition.ticket !== undefined) result.ticket = lineValue('ticket')
    for (const key of ['jira_url', 'pr_url'] as const) {
      if (addition[key] === undefined) continue
      const link = lineValue(key)
      let parsed: URL
      try { parsed = new URL(link) } catch { throw new Error(`Task addition ${id} ${key} must be an absolute HTTP(S) URL.`) }
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new Error(`Task addition ${id} ${key} must be an absolute HTTP(S) URL.`)
      result[key] = link
    }
    if (addition.pr_author !== undefined) result.pr_author = lineValue('pr_author')
    if (addition.repo !== undefined) {
      try { result.repo = parseTaskRepo(addition.repo) } catch { throw new Error(`Task addition ${id} repo must be a valid repository identifier.`) }
    }
    if (addition.context !== undefined) result.context = parseTaskContext(addition.context)
    if (addition.next_action !== undefined) result.next_action = parseTaskNextAction(addition.next_action)
    if (addition.follow_up_of !== undefined) {
      if (!isSafeTaskId(addition.follow_up_of) || addition.follow_up_of === id) throw new Error(`Task addition ${id} follow_up_of must be a safe, different task ID.`)
      result.follow_up_of = addition.follow_up_of
    }
    return result
  })
  return { date: expectedDate, updates, ...(additions !== undefined ? { additions } : {}) }
}

export const splitJournal = (raw: string): { frontmatter: string; body: string } => {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/)
  if (!match) throw new Error('Malformed journal frontmatter.')
  return { frontmatter: match[1], body: match[2].replace(/\s+$/, '') }
}

const taskIdFrom = (date: string, section: string, text: string): string =>
  `task-${date.replace(/-/g, '')}-${createHash('sha1').update(`${section}\n${text}`).digest('hex').slice(0, 12)}`

const cleanTaskText = (text: string): string => removeSessionFromText(text)
  .replace(/<!--\s*(?:task[-_ ]?id|id)\s*[:=]?\s*[^>]*-->/gi, '')
  .replace(/\s+/g, ' ')
  .trim()

export const redactSessionReferences = (text: string): string =>
  text.split(/(\r\n|\n|\r)/).map((part, index) => index % 2 === 1
    ? part
    : part.replace(/[ \t]*\([ \t]*session[ \t]+ses_[A-Za-z0-9_-]+[ \t]*\)/gi, (match, offset: number) => {
        if (offset === 0) return match.match(/^[ \t]*/)?.[0] ?? ''
        return ''
      })
  ).join('')

export const parseJournalTasks = (body: string, date: string): { sections: string[]; headingLines: string[]; tasks: JournalTask[] } => {
  const sections: string[] = []
  const headingLines: string[] = []
  const tasks: JournalTask[] = []
  let section = ''
  const taskStack: Array<{ task: JournalTask; indent: number }> = []
  let lastNote: { task: JournalTask; indent: number; updateIndex: number } | null = null
  let fence: string | null = null
  let inComment = false
  const lines = body.split(/\r?\n/)
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex]
    if (/^\s*(```+|~~~+)/.test(line)) {
      const marker = line.trim().slice(0, 3)
      if (!fence) fence = marker
      else if (marker === fence) fence = null
      lastNote = null
      continue
    }
    if (fence) continue
    if (inComment) {
      if (line.includes('-->')) inComment = false
      lastNote = null
      continue
    }
    if (line.trimStart().startsWith('<!--')) {
      if (!line.includes('-->')) inComment = true
      lastNote = null
      continue
    }
    if (/^##(?:\s|$)/.test(line)) {
      const heading = line.match(/^##\s+(.+?)\s*#*\s*$/)
      if (!heading || !heading[1].trim()) throw new Error(`Malformed section heading: ${line}`)
      section = heading[1].trim()
      sections.push(section)
      headingLines.push(line)
      taskStack.length = 0
      lastNote = null
      continue
    }
    const checkbox = line.match(/^([ \t]*[-*+]\s+\[)([ xX])(\]\s+)(.+?)\s*$/)
    if (!checkbox && /^\s*[-*+]\s+\[/.test(line)) throw new Error(`Malformed checkbox task: ${line}`)
    const indent = line.match(/^[ \t]*/)?.[0].length ?? 0
    if (checkbox) {
      while (taskStack.length && taskStack[taskStack.length - 1].indent >= indent) taskStack.pop()
      if (!section) throw new Error('Checkbox tasks must appear under a ## section heading.')
      const rawText = checkbox[4]
      const idMatch = rawText.match(/<!--\s*(?:task[-_ ]?id|id)\s*[:=]?\s*([^>]+?)\s*-->/i)
      const text = cleanTaskText(rawText)
      if (!text) throw new Error('Checkbox tasks must have non-empty text.')
      const task: JournalTask = {
        section,
        text,
        id: idMatch?.[1].trim() || taskIdFrom(date, section, text),
        completed: checkbox[2].toLowerCase() === 'x',
        sourceLineIndex: lineIndex,
        sourcePrefix: checkbox[1],
        sourceMiddle: checkbox[3],
        sourceIndent: checkbox[1].match(/^[ \t]*/)?.[0] ?? '',
        sourceNoteLineIndexes: [],
        ...(text.match(/\b[A-Z][A-Z0-9]+-\d+\b/) ? { ticket: text.match(/\b[A-Z][A-Z0-9]+-\d+\b/)![0] } : {}),
        ...(sessionIdFromText(rawText) ? { session_id: sessionIdFromText(rawText) } : {}),
      }
      if (!isSafeTaskId(task.id)) throw new Error(`Checkbox task has an unsafe task ID: ${task.id}`)
      tasks.push(task)
      taskStack.push({ task, indent })
      lastNote = null
      continue
    }
    if (!line.trim()) {
      lastNote = null
      continue
    }
    while (taskStack.length && taskStack[taskStack.length - 1].indent >= indent) taskStack.pop()
    const owner = taskStack[taskStack.length - 1]?.task
    const progressBullet = line.match(/^([ \t]*)([-*+])\s+(.+?)\s*$/)
    if (owner && progressBullet && indent > (owner.sourceIndent?.length ?? 0)) {
      const rawUpdate = progressBullet[3].trim()
      if (rawUpdate.startsWith('<!--')) {
        if (!rawUpdate.includes('-->')) inComment = true
        lastNote = null
        continue
      }
      const dated = rawUpdate.match(/^(\d{4}-\d{2}-\d{2}):(?:\s+(.*))?$/)
      const update = dated
        ? parseTaskProgressUpdates([{ date: dated[1], text: dated[2] }])[0]
        : parseTaskProgressUpdates([{ text: rawUpdate }])[0]
      owner.updates = mergeTaskProgressUpdates(owner.updates, [update])
      const updateIndex = owner.updates.findIndex((entry) => entry.date === update.date && entry.text === update.text)
      owner.sourceNoteLineIndexes?.push(lineIndex)
      lastNote = { task: owner, indent: indent, updateIndex }
      continue
    }
    if (owner && lastNote?.task === owner && indent > lastNote.indent && !/^[ \t]*[-*+]/.test(line)) {
      const continuation = line.trim()
      if (continuation && owner.updates?.[lastNote.updateIndex]) {
        owner.updates[lastNote.updateIndex].text = `${owner.updates[lastNote.updateIndex].text} ${continuation}`
        owner.sourceNoteLineIndexes?.push(lineIndex)
      }
      continue
    }
    lastNote = null
    taskStack.length = 0
  }
  if (!sections.length) throw new Error('Journal body must contain at least one ## section heading.')
  if (new Set(sections).size !== sections.length) throw new Error('Draft contains duplicate ## section headings.')
  if (new Set(tasks.map((task) => task.id)).size !== tasks.length) throw new Error('Draft contains duplicate task IDs.')
  return { sections, headingLines, tasks }
}

export const applyTaskUpdates = (tasks: JournalTask[], updates: TaskUpdate[]): JournalTask[] => {
  const byId = new Map(tasks.map((task) => [task.id, task]))
  for (const update of updates) {
    const task = byId.get(update.id)
    if (!task) throw new Error(`Unknown task update id: ${update.id}`)
    task.completed = update.completed
    if (update.updates !== undefined) task.updates = update.updates.map((entry) => ({ ...entry }))
    if (update.context !== undefined) {
      if (update.context === null) { delete task.context; task.contextCleared = true }
      else { task.context = parseTaskContext(update.context); task.contextCleared = false }
    }
    if (update.next_action !== undefined) {
      if (update.next_action === null) { delete task.next_action; task.nextActionCleared = true }
      else { task.next_action = parseTaskNextAction(update.next_action); task.nextActionCleared = false }
    }
    if (update.repo !== undefined) {
      if (update.repo === null) { delete task.repo; task.repoCleared = true }
      else { task.repo = parseTaskRepo(update.repo); task.repoCleared = false }
    }
    if (update.text !== undefined) {
      const updatedSession = sessionIdFromText(update.text)
      task.text = cleanTaskText(update.text)
      if (!task.text) throw new Error(`Task update ${update.id} text must not be empty.`)
      const ticket = task.text.match(/\b[A-Z][A-Z0-9]+-\d+\b/)?.[0]
      task.ticket = ticket
      if (updatedSession) task.session_id = updatedSession
    }
  }
  return tasks
}

export const prepareDraftForGeneration = (body: string, tasks: JournalTask[]): string => {
  const taskContextLines = (task: JournalTask, indent = '  '): string[] => [
    ...(task.repo !== undefined ? [`${indent}- Repository context (not activity): ${parseTaskRepo(task.repo)}`] : []),
    ...(task.context !== undefined ? [`${indent}- Background/current context (not activity): ${task.context}`] : []),
    ...(task.next_action !== undefined ? [`${indent}- Pending next action (not completed): ${task.next_action.text}${task.next_action.section ? ` (section: ${task.next_action.section})` : ''}${task.next_action.context ? ` — ${task.next_action.context}` : ''}`] : []),
    ...(task.follow_up_of !== undefined ? [`${indent}- Follow-up of task: ${task.follow_up_of}`] : []),
  ]
  const sourceLines = body.split(/\r?\n/)
  const removedNotes = new Set(tasks.flatMap((task) => task.sourceNoteLineIndexes ?? []))
  const tasksByLine = new Map(tasks
    .filter((task) => task.sourceLineIndex !== undefined)
    .map((task) => [task.sourceLineIndex as number, task]))
  const lines: string[] = []
  for (let index = 0; index < sourceLines.length; index += 1) {
    if (removedNotes.has(index)) continue
    const task = tasksByLine.get(index)
    if (!task || task.sourcePrefix === undefined || task.sourceMiddle === undefined) {
      lines.push(sourceLines[index])
      continue
    }
    lines.push(`${task.sourcePrefix}${task.completed ? 'x' : ' '}${task.sourceMiddle}${task.text} <!-- task-id: ${task.id} -->`)
    lines.push(...taskProgressLines(task.updates ?? [], `${task.sourceIndent ?? ''}  `))
    lines.push(...taskContextLines(task, `${task.sourceIndent ?? ''}  `))
  }
  const additions = tasks.filter((task) => task.sourceLineIndex === undefined)
  const bySection = new Map<string, JournalTask[]>()
  for (const task of additions) bySection.set(task.section, [...(bySection.get(task.section) ?? []), task])
  const headingIndexes = new Map<string, number>()
  let fence: string | null = null
  for (let index = 0; index < lines.length; index += 1) {
    if (/^\s*(```+|~~~+)/.test(lines[index])) {
      const marker = lines[index].trim().slice(0, 3)
      if (!fence) fence = marker
      else if (marker === fence) fence = null
      continue
    }
    if (fence) continue
    const heading = lines[index].match(/^##\s+(.+?)\s*#*\s*$/)?.[1].trim()
    if (heading) headingIndexes.set(heading, index)
  }
  for (const [section, sectionTasks] of bySection) {
    const headingIndex = headingIndexes.get(section)
    if (headingIndex === undefined) throw new Error(`Task addition section is missing from generated input: ${section}`)
    const insertion = headingIndex + 1
    const additionLines = sectionTasks.flatMap((task) => [
      `- [${task.completed ? 'x' : ' '}] ${task.text} <!-- task-id: ${task.id} -->`,
      ...taskProgressLines(task.updates ?? []),
      ...taskContextLines(task),
    ])
    lines.splice(insertion, 0, ...additionLines)
    for (const [heading, index] of headingIndexes) if (index > headingIndex) headingIndexes.set(heading, index + additionLines.length)
  }
  return redactSessionReferences(lines.join('\n'))
}

export type PreparedJournal = {
  frontmatter: string
  body: string
  sections: string[]
  headingLines: string[]
  tasks: JournalTask[]
  generationInput: string
}

export const prepareJournal = (
  raw: string,
  date: string,
  updates?: TaskUpdatesFile,
): PreparedJournal => {
  const { frontmatter, body } = splitJournal(raw)
  const metadata = readTaskMetadata(frontmatter, date)
  const parsed = parseJournalTasks(body, date)
  for (const task of parsed.tasks) {
    const prior = metadata.get(task.id) ?? [...metadata.values()].find((entry) => entry.section === task.section && entry.text.toLowerCase() === task.text.toLowerCase())
    if (prior?.status === 'on-hold') {
      if (task.completed) throw new Error(`On-hold task ${task.id} cannot have a checked checkbox.`)
      throw new Error(`On-hold task ${task.id} must be activated from the backlog before journal preparation.`)
    }
  }
  if (updates && updates.date !== date) throw new Error(`Task updates date must match ${date}.`)
  const tasks = parsed.tasks.map((task) => {
    const prior = metadata.get(task.id) ?? [...metadata.values()].find((entry) =>
      entry.section === task.section && entry.text.toLowerCase() === task.text.toLowerCase())
    // Reconcile body notes with metadata from this same draft; prior-day inheritance belongs to the start lane.
    return {
      ...task,
      ...(prior?.context !== undefined ? { context: prior.context } : {}),
      ...(prior?.repo !== undefined ? { repo: parseTaskRepo(prior.repo) } : {}),
      ...(prior?.next_action !== undefined ? { next_action: prior.next_action } : {}),
      ...(prior?.follow_up_of !== undefined ? { follow_up_of: prior.follow_up_of } : {}),
      ...(prior?.updates !== undefined || task.updates !== undefined
        ? { updates: mergeTaskProgressUpdates(prior?.updates, task.updates) }
        : {}),
    }
  })
  applyTaskUpdates(tasks, updates?.updates ?? [])
  const taskIds = new Set(tasks.map((task) => task.id))
  const updateIds = new Set((updates?.updates ?? []).map((update) => update.id))
  const additions = updates?.additions ?? []
  for (const addition of additions) {
    const matchingSections = parsed.sections.filter((entry) => entry.toLowerCase() === addition.section.toLowerCase())
    if (matchingSections.length !== 1) throw new Error(`Task addition ${addition.id} must use one existing section.`)
    const section = matchingSections[0]
    if (taskIds.has(addition.id) || updateIds.has(addition.id)) throw new Error(`Task addition ID collides with an existing task or update: ${addition.id}`)
    taskIds.add(addition.id)
    tasks.push({
      id: addition.id,
      section,
      text: addition.text,
      completed: addition.completed,
      ...(addition.ticket ? { ticket: addition.ticket } : {}),
      ...(addition.repo !== undefined ? { repo: addition.repo } : {}),
      ...(addition.updates !== undefined ? { updates: addition.updates } : {}),
      ...(addition.context !== undefined ? { context: addition.context } : {}),
      ...(addition.next_action !== undefined ? { next_action: addition.next_action } : {}),
      ...(addition.follow_up_of !== undefined ? { follow_up_of: addition.follow_up_of } : {}),
      ...(addition.jira_url ? { jira_url: addition.jira_url } : {}),
      ...(addition.pr_url ? { pr_url: addition.pr_url } : {}),
      ...(addition.pr_author ? { pr_author: addition.pr_author } : {}),
    })
  }
  return {
    frontmatter,
    body,
    sections: parsed.sections,
    headingLines: parsed.headingLines,
    tasks,
    generationInput: prepareDraftForGeneration(body, tasks),
  }
}

export const renderJournalCandidate = (
  prepared: PreparedJournal,
  generated: GeneratedJournal,
): string => {
  if (!generated.summary.trim() || !generated.body.trim()) throw new Error('AI response must include a summary and body.')
  const summary = redactSessionReferences(generated.summary.trim())
  const body = redactSessionReferences(generated.body)
  const validatedBody = validateGeneratedBody(body, prepared.sections, prepared.tasks, prepared.headingLines)
  validateTaskNarrative(summary, validatedBody, prepared.tasks)
  const frontmatter = patchFrontmatter(prepared.frontmatter, generated.tags, summary, prepared.tasks)
  return `---\n${frontmatter.replace(/\n*$/, '\n')}---\n\n${validatedBody}`
}

const quote = (value: string): string => JSON.stringify(value)

export const patchTaskLedgerFrontmatter = (frontmatter: string, tasks: JournalTask[]): string => {
  const existing = readTaskMetadata(frontmatter)
  const metadata: JournalTaskMetadata[] = tasks.map((task) => {
    const prior = existing.get(task.id) ?? [...existing.values()].find((entry) =>
      entry.section === task.section && entry.text.toLowerCase() === task.text.toLowerCase())
    if (prior?.status === 'on-hold' && task.completed) {
      throw new Error(`On-hold task ${task.id} cannot have a checked checkbox; use the backlog lifecycle command.`)
    }
    return {
      ...prior,
      section: task.section,
      text: task.text,
      id: task.id,
      status: prior?.status === 'on-hold' ? 'on-hold' : task.completed ? 'completed' : 'open',
      ...(task.ticket ? { ticket: task.ticket } : {}),
      ...(task.session_id ? { session_id: task.session_id } : {}),
      ...(task.jira_url ? { jira_url: task.jira_url } : {}),
      ...(task.pr_url ? { pr_url: task.pr_url } : {}),
      ...(task.pr_author ? { pr_author: task.pr_author } : {}),
      ...(task.repo !== undefined ? { repo: parseTaskRepo(task.repo) } : task.repoCleared ? { repo: undefined } : prior?.repo !== undefined ? { repo: prior.repo } : {}),
      updates: task.updates,
      ...(task.context !== undefined ? { context: task.context } : task.contextCleared ? { context: undefined } : prior?.context !== undefined ? { context: prior.context } : {}),
      ...(task.next_action !== undefined ? { next_action: task.next_action } : task.nextActionCleared ? { next_action: undefined } : prior?.next_action !== undefined ? { next_action: prior.next_action } : {}),
      ...(task.follow_up_of !== undefined ? { follow_up_of: task.follow_up_of } : prior?.follow_up_of !== undefined ? { follow_up_of: prior.follow_up_of } : {}),
    }
  })
  return patchTaskLedger(frontmatter, metadata)
}

export const validateGeneratedBody = (
  generatedBody: string,
  sections: string[],
  tasks: JournalTask[],
  expectedHeadingLines: string[] = sections.map((section) => `## ${section}`),
): string => {
  const output: string[] = []
  const foundSections: string[] = []
  const foundHeadingLines: string[] = []
  let currentSection = ''
  for (const line of generatedBody.trim().split(/\r?\n/)) {
    if (/^##(?:\s|$)/.test(line)) {
      const match = line.match(/^##\s+(.+?)\s*#*\s*$/)
      if (!match || !match[1].trim()) throw new Error(`Malformed generated section heading: ${line}`)
      currentSection = match[1].trim()
      foundSections.push(currentSection)
      foundHeadingLines.push(line)
      output.push(line)
      continue
    }
    if (/^\s*[-*+]\s+\[/.test(line)) throw new Error(`Generated output must not contain checkbox lines: ${line}`)
    output.push(line)
  }
  if (
    foundSections.length !== sections.length ||
    foundSections.some((section, index) => section !== sections[index]) ||
    foundHeadingLines.some((line, index) => line !== expectedHeadingLines[index])
  ) {
    throw new Error('Generated section headings do not match the draft.')
  }
  if (tasks.some((task) => !foundSections.includes(task.section))) throw new Error('A task section is missing from generated output.')
  return output.join('\n').trim() + '\n'
}

type TaskIntent = 'review' | 're-review' | 'test' | 'implementation' | 'other'
const taskIntent = (text: string): TaskIntent => {
  if (/\b(re-review|rereview)\b/i.test(text)) return 're-review'
  if (/\breview\b/i.test(text)) return 'review'
  if (/\b(test|testing|tests)\b/i.test(text)) return 'test'
  if (/\b(implement|implementation|build|develop|de-angularise|de-angularize)\b/i.test(text)) return 'implementation'
  return 'other'
}

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

const hasExactIdentifier = (text: string, identifier: string): boolean =>
  new RegExp(`(?:^|[^A-Za-z0-9_])${escapeRegExp(identifier)}(?![A-Za-z0-9_])`, 'i').test(text)

const referencesTask = (text: string, task: JournalTask): boolean => {
  const pullRequests = task.text.match(/#\d+/g) ?? []
  if (pullRequests.length) return pullRequests.some((id) => hasExactIdentifier(text, id))
  const identifiers = [task.ticket].filter((value): value is string => Boolean(value))
  if (identifiers.length) return identifiers.some((id) => hasExactIdentifier(text, id))
  const words = task.text.toLowerCase().match(/[a-z]{5,}/g) ?? []
  return words.length > 0 && words.every((word) => text.toLowerCase().includes(word))
}

const clausesFor = (text: string): string[] => text
  .split(/\r?\n/)
  .filter((line) => !/^\s*[-*+]\s+\[/.test(line))
  .join('\n')
  .replace(/^##[^\n]*$/gm, '')
  .split(/(?<=[.!?;,])\s+|\s+(?:while|whereas|but)\s+|\r?\n+/i)
  .map((clause) => clause.trim())
  .filter(Boolean)

const intentPattern = (intent: TaskIntent): RegExp | null => {
  if (intent === 'review') return /(?<!re-)\breview(?:ing)?\b/i
  if (intent === 're-review') return /\b(re-review|rereview)(?:ing)?\b/i
  if (intent === 'test') return /\b(test|testing|tests)\b/i
  if (intent === 'implementation') return /\b(implement(?:ed|ation|ing)?|build|built|develop(?:ed|ment)?|de-angularis\w*)\b/i
  return null
}

const contradictionFor = (intent: TaskIntent, completed: boolean): RegExp | null => {
  if (intent === 'review') {
    return completed
      ? /\b(pending|awaiting|still needs|needs? another|not yet)\b.{0,30}\breview\b|\breview\b.{0,30}\b(pending|awaiting|still needed|not complete)\b/i
      : /\breview(?:ing)?\b.{0,20}\b(?:is\s+|was\s+|has been\s+)?(?:complete|completed|finished|done|passed|merged)\b|\b(?:completed|finished|did|passed|merged)\s+(?:the\s+)?review\b/i
  }
  if (intent === 're-review') {
    return completed
      ? /\b(pending|awaiting|still needs|needs? another|not yet)\b.{0,30}\b(re-review|rereview)\b|\b(re-review|rereview)\b.{0,30}\b(pending|awaiting|still needed|not complete)\b/i
      : /\b(re-review|rereview)(?:ing)?\b.{0,20}\b(?:is\s+|was\s+|has been\s+)?(?:complete|completed|finished|done|passed|merged)\b|\b(?:completed|finished|did|passed|merged)\s+(?:the\s+)?(?:re-review|rereview)\b/i
  }
  if (intent === 'test') {
    return completed
      ? /\b(still testing|testing continues|tests? (?:remain|are) (?:in progress|unfinished)|needs? testing|testing (?:is )?pending)\b/i
      : /\b(?:testing|tests?)\s+(?:is\s+|are\s+|was\s+|were\s+)?(?:complete|completed|finished|done|passed)\b|\b(?:completed|finished|did|passed)\s+(?:the\s+)?(?:testing|tests?)\b/i
  }
  if (intent === 'implementation') {
    return completed
      ? /\b(still implementing|implementation (?:is )?ongoing|implementation (?:is )?pending|not yet implemented)\b/i
      : /\b(?:implementation|implement(?:ed|ing)?)\s+(?:is\s+|was\s+)?(?:complete|completed|finished|done|passed|merged)\b|\b(?:completed|finished|did|passed|merged)\s+(?:the\s+)?(?:implementation|implementation work)\b/i
  }
  return null
}

/** Bounded clause/entity checks only; this is not semantic fact verification. */
export const validateTaskNarrative = (summary: string, body: string, tasks: JournalTask[]): void => {
  const clauses = [...clausesFor(body), ...clausesFor(summary)]
  // Keep comma-linked actors and wrapped PR references together for these narrow checks.
  const sentences = [body, summary].flatMap((text) => text.replace(/^##[^\n]*$/gm, '').replace(/\s+/g, ' ').split(/(?<=[.!?])\s+/))
  const activeReview = /\b(?:is|are|was|were)\s+(?:actively\s+)?(?:re-)?reviewing\b/i
  const reviewFollowup = /\bfollow[ -]up\b.*\breview\b/i
  for (const task of tasks) {
    const related = tasks.filter((entry) => entry.id === task.id || referencesTask(entry.text, task))
    const taskEvidence = (entry: JournalTask): string[] => [
      entry.text,
      ...(entry.updates ?? []).map((update) => update.text),
      ...(entry.context === undefined ? [] : [entry.context]),
      ...(entry.next_action === undefined ? [] : [entry.next_action.text, ...(entry.next_action.context === undefined ? [] : [entry.next_action.context])]),
    ]
    const source = taskEvidence(task).join(' ')
    const pendingReview = /\b(?:awaiting|waiting\s+(?:on|for)|pending)\b.{0,40}\b(?:re-)?review\b/i.test(source)
    const supportedActiveReview = related.some((entry) => taskEvidence(entry).some((text) => activeReview.test(text)))
    const supportedFollowup = related.some((entry) => entry.completed && reviewFollowup.test(entry.text))
    for (const sentence of sentences) {
      if (!referencesTask(sentence, task)) continue
      if (pendingReview && activeReview.test(sentence) && !supportedActiveReview) {
        throw new Error(`Generated prose makes an unsupported active-review claim for task ${task.id}.`)
      }
      if (!task.completed && reviewFollowup.test(task.text) && !supportedFollowup && /\bI\s+(?:have\s+)?followed\s+up\b/i.test(sentence) && !/\b(?:CI|continuous integration)\b/i.test(sentence)) {
        throw new Error(`Generated prose makes an unsupported review follow-up claim for task ${task.id}.`)
      }
    }
    const intent = taskIntent(task.text)
    const action = intentPattern(intent)
    for (const clause of clauses) {
      if (!referencesTask(clause, task)) continue
      const pendingCiQualifier = /\b(awaiting|pending|needs?|blocked|red|failed|failing|failure|broken|fix(?:es)?|required)\b.{0,25}\b(?:CI|continuous integration)\b|\b(?:CI|continuous integration)\b.{0,25}\b(awaiting|pending|needs?|blocked|red|failed|failing|failure|broken|fix(?:es)?|required)\b/i
      if (pendingCiQualifier.test(task.text)) {
        const pullRequest = task.text.match(/#\d+/)?.[0]
        const statusAnchor = pullRequest
          ? hasExactIdentifier(clause, pullRequest)
          : Boolean(task.ticket && hasExactIdentifier(clause, task.ticket))
        const ciStatusImproved = /\b(?:CI|continuous integration)\b.{0,30}\b(passed|fixed|green|ready|merged|cleared)\b|\b(passed|fixed|green|ready|merged|cleared)\b.{0,30}\b(?:CI|continuous integration)\b/i.test(clause) ||
          Boolean(pullRequest && new RegExp(`(?:^|[^A-Za-z0-9_])${escapeRegExp(pullRequest)}(?![A-Za-z0-9_])[^.!?;]{0,35}\\b(ready|merged|passed|green)\\b`, 'i').test(clause))
        if (statusAnchor && ciStatusImproved) throw new Error(`Generated prose changes the pending CI qualifier for task ${task.id}.`)
      }
      if (!action?.test(clause)) continue
      if (contradictionFor(intent, task.completed)?.test(clause)) {
        throw new Error(`Generated prose contradicts checkbox task ${task.id}.`)
      }
    }
  }
}

export const patchFrontmatter = (frontmatter: string, tags: string[], summary: string, tasks: JournalTask[]): string => {
  const tagYaml = tags.map((tag) => `  - ${quote(tag)}`).join('\n')
  let result = frontmatter.replace(/tags:\r?\n(?:\s+-\s*[^\n]*\r?\n?)*/, `tags:\n${tagYaml}\n`)
  result = result.replace(/^summary:\s*.*$/m, `summary: ${quote(summary)}`)
  return patchTaskLedgerFrontmatter(result, tasks)
}

export type FormatDependencies = {
  draftPath: string
  finalPath?: string
  date: string
  updates?: TaskUpdatesFile
  contextEntries: string[]
  generate: (draftBody: string, contextEntries: string[]) => Promise<GeneratedJournal>
  beforePublish?: () => void
}

export const formatAndPublish = async ({
  draftPath,
  finalPath = draftPath.replace(/\.draft\.md$/, '.md'),
  date,
  updates,
  contextEntries,
  generate,
  beforePublish,
}: FormatDependencies): Promise<void> => {
  if (path.basename(draftPath) !== `${date}.draft.md`) throw new Error(`Draft filename must match ${date}.`)
  assertJournalBacklogTransactionClear(path.resolve(path.dirname(draftPath), '..', '..'))
  const original = fs.readFileSync(draftPath, 'utf8')
  const prepared = prepareJournal(original, date, updates)
  if (fs.existsSync(finalPath)) throw new Error(`Published journal already exists: ${finalPath}`)

  const generated = await generate(prepared.generationInput, contextEntries.map(redactSessionReferences))
  const output = renderJournalCandidate(prepared, generated)

  beforePublish?.()
  if (fs.readFileSync(draftPath, 'utf8') !== original) throw new Error('Draft changed while formatting; refusing to publish.')
  const tempPath = path.join(path.dirname(finalPath), `.${path.basename(finalPath)}.${randomUUID()}.tmp`)
  try {
    fs.writeFileSync(tempPath, output, { encoding: 'utf8', flag: 'wx' })
    fs.linkSync(tempPath, finalPath)
  } catch (error) {
    try { fs.unlinkSync(tempPath) } catch { /* no temporary file to clean up */ }
    throw error
  }
  try { fs.unlinkSync(tempPath) } catch { /* publication already succeeded */ }
  try {
    if (fs.readFileSync(draftPath, 'utf8') === original) fs.unlinkSync(draftPath)
  } catch { /* publication already succeeded; leave any changed draft intact */ }
}
