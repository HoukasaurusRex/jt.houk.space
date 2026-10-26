import { pathToFileURL } from 'url'
import * as path from 'path'
import {
  appendToSection, mergeTaskProgressUpdates, normalizeTickets, parseTaskProgressUpdates, patchTaskLedger,
  readTaskMetadata, splitFrontmatter, taskProgressLines,
  todayDraft, writeOrPreview, type JournalTaskMetadata,
} from './journal-tasks.ts'
import { parseJournalTasks } from './format-journal-core.ts'
import { journalDate } from './journal-date.ts'

export interface CaptureOptions {
  summary: string
  confirm: boolean
  section?: string
  taskId?: string
  complete: boolean
}

export interface CaptureResult {
  raw: string
  message: string
}

const usage = () => console.log(`Usage: journal-capture [--confirm] [--section SECTION] [--task-id ID [--complete]] SUMMARY

Capture an outcome in today's draft. Without --task-id, an outcome bullet is
added and no task is changed. With --task-id, append the outcome to that exact
task; add --complete only when intentionally completing it.
Preview is the default; use --confirm to write.`)

export const parseCaptureArgs = (args: string[]): CaptureOptions => {
  let confirm = false
  let complete = false
  let section: string | undefined
  let taskId: string | undefined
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
  return { summary: normalizeTickets(text), confirm, complete, ...(section ? { section } : {}), ...(taskId ? { taskId } : {}) }
}

/** Purely transform a draft; targeting is always by exact stable task ID. */
export const captureOutcome = (
  raw: string,
  options: Pick<CaptureOptions, 'summary' | 'section' | 'taskId' | 'complete'>,
  date = journalDate(),
): CaptureResult => {
  const { frontmatter, body } = splitFrontmatter(raw)
  if (!frontmatter) throw new Error('Malformed journal frontmatter.')
  const summary = normalizeTickets(options.summary.trim())
  if (!summary || /[\r\n]/.test(summary) || /^\s*(?:[-*+]\s+\[[ xX]\]|#{1,6}\s+)/.test(summary)) {
    throw new Error('Summary must be a non-empty single-line value without task or heading syntax.')
  }
  if (/<!--|-->|\b(?:task[-_ ]?id|id)\s*[:=]/i.test(summary)) {
    throw new Error('Summary must not contain HTML comments or task identifier syntax.')
  }
  if (options.complete && !options.taskId) throw new Error('--complete requires an explicit --task-id.')

  if (options.taskId) {
    const lines = body.split(/\r?\n/)
    const parsed = parseJournalTasks(body, date)
    const matches = parsed.tasks.filter((task) => task.id === options.taskId)
    if (!matches.length) throw new Error(`No task found with task-id "${options.taskId}".`)
    if (matches.length > 1) throw new Error(`Multiple tasks have task-id "${options.taskId}"; refusing an ambiguous target.`)
    const match = matches[0]
    const datedSummary = summary.match(/^(\d{4}-\d{2}-\d{2}):\s+(.+)$/)
    const update = datedSummary
      ? parseTaskProgressUpdates([{ date: datedSummary[1], text: datedSummary[2] }])[0]
      : parseTaskProgressUpdates([{ text: summary }])[0]
    if (options.complete && !match.completed) {
      const lineIndex = match.sourceLineIndex as number
      lines[lineIndex] = lines[lineIndex].replace(/^([ \t]*[-*+]\s+\[) (\])/, '$1x$2')
    }
    let insertIndex = (match.sourceLineIndex as number) + 1
    while (insertIndex < lines.length && !/^\s+[-*+]\s+\[[ xX]\]/.test(lines[insertIndex]) &&
      lines[insertIndex].trim() && /^\s+\S/.test(lines[insertIndex])) insertIndex += 1
    const taskLine = lines[match.sourceLineIndex as number]
    const taskIndent = taskLine.match(/^[ \t]*/)?.[0] ?? ''
    lines.splice(insertIndex, 0, ...taskProgressLines([update], `${taskIndent}  `))
    const metadata = readTaskMetadata(frontmatter)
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
      }
      if (prior && prior.id !== task.id) ledger.delete(prior.id)
      ledger.set(task.id, taskMetadata)
    }
    const patchedFrontmatter = patchTaskLedger(frontmatter, [...ledger.values()])
    return {
      raw: `${patchedFrontmatter}${lines.join('\n')}`,
      message: options.complete && !match.completed
        ? `Completed task in ${match.section}: ${match.text}`
        : `Recorded progress in ${match.section}: ${match.text}`,
    }
  }

  const target = options.section ?? (summary.match(/\bLRX-\d+\b/i) ? 'External Requests' : 'Projects')
  return {
    raw: `${frontmatter}${appendToSection(body, target, [`- ${summary}`])}`,
    message: `Session outcome added to ${target}.`,
  }
}

export const runCapture = async (
  options: CaptureOptions,
  dependencies: {
    now?: Date
    journalDir?: string
    logger?: Pick<Console, 'log'>
  } = {},
): Promise<CaptureResult> => {
  const draft = await todayDraft(options.confirm, dependencies.now, dependencies.journalDir)
  const result = captureOutcome(draft.raw, options, journalDate(dependencies.now))
  ;(dependencies.logger ?? console).log(result.message)
  await writeOrPreview(draft.filePath, draft.raw, result.raw, options.confirm)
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
