import { pathToFileURL } from 'node:url'
import * as path from 'node:path'
import * as fs from 'node:fs'
import { isSafeTaskId, parseTaskContext, parseTaskNextAction, parseTaskRepo, type TaskNextAction } from './journal-tasks.ts'
import { runCapture, type CaptureOptions } from './journal-capture.ts'

export type JournalAddOptions = CaptureOptions & { operation: 'add' }

const usage = () => console.log(`Usage: journal:add [--date YYYY-MM-DD] [--task-id ID] [--section HEADING]
  [--context TEXT | --clear-context]
  [--next-action TEXT | --clear-next-action] [--next-section HEADING] [--next-context TEXT]
  [--repo NAME | --clear-repo] [--complete] [--task-metadata '<JSON object>']
  [--confirm --at ISO --approve-hash SHA256] [TEXT]

Without --task-id, TEXT creates a new open task (default section: Projects).
With --task-id, TEXT appends daily activity to that exact task; context,
next-action, and repo options update its snapshot metadata. --repo can also
set the repo for a new task; --clear-repo requires --task-id. Preview is default.`)

const oneLine = (flag: string, value: string | undefined): string => {
  const text = value?.trim()
  if (!text || text.startsWith('-') || /[\r\n]/.test(text)) throw new Error(`${flag} requires a non-empty single-line value.`)
  return text
}

const parseMetadata = (value: string): NonNullable<CaptureOptions['metadata']> => {
  let parsed: unknown
  try { parsed = JSON.parse(value) } catch { throw new Error('--task-metadata must be a JSON object.') }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('--task-metadata must be a JSON object.')
  const record = parsed as Record<string, unknown>
  const allowed = ['ticket', 'jira_url', 'pr_url', 'pr_author', 'repo']
  if (Object.keys(record).some((key) => !allowed.includes(key))) throw new Error('--task-metadata supports only ticket, jira_url, pr_url, pr_author, and repo.')
  const result: NonNullable<CaptureOptions['metadata']> = {}
  for (const key of allowed as Array<keyof typeof result>) {
    const item = record[key]
    if (item === undefined) continue
    if (typeof item !== 'string' || !item.trim() || /[\r\n]/.test(item)) throw new Error(`Task metadata ${key} must be a non-empty single-line string.`)
    result[key] = key === 'repo' ? parseTaskRepo(item) : item.trim()
  }
  return result
}

export const parseJournalAddArgs = (args: string[]): JournalAddOptions => {
  let confirm = false
  let complete = false
  let taskId: string | undefined
  let section: string | undefined
  let at: string | undefined
  let targetDate: string | undefined
  let approveHash: string | undefined
  let context: string | null | undefined
  let nextActionText: string | undefined
  let nextSection: string | undefined
  let nextContext: string | undefined
  let metadata: NonNullable<CaptureOptions['metadata']> | undefined
  let repo: string | undefined
  let clearRepo = false
  let clearContext = false
  let clearNextAction = false
  const text: string[] = []
  const once = new Set<string>()
  const setOnce = (key: string) => {
    if (once.has(key)) throw new Error(`${key} may only be specified once.`)
    once.add(key)
  }

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (arg === '--confirm') { setOnce(arg); confirm = true }
    else if (arg === '--complete') { setOnce(arg); complete = true }
    else if (arg === '--clear-context') { setOnce('--context'); clearContext = true }
    else if (arg === '--clear-next-action') { setOnce('--next-action'); clearNextAction = true }
    else if (arg === '--clear-repo') { setOnce('--repo'); clearRepo = true }
    else if (['--task-id', '--section', '--context', '--next-action', '--next-section', '--next-context', '--task-metadata', '--repo', '--at', '--approve-hash', '--date'].includes(arg)) {
      const value = args[index + 1]
      if (arg === '--task-metadata') {
        setOnce(arg)
        if (!value || value.startsWith('--')) throw new Error(`${arg} requires a JSON object.`)
        metadata = parseMetadata(value)
      } else {
        const content = oneLine(arg, value)
        setOnce(arg)
        if (arg === '--task-id') taskId = content
        else if (arg === '--section') section = content
        else if (arg === '--context') context = parseTaskContext(content)
        else if (arg === '--next-action') nextActionText = content
        else if (arg === '--next-section') nextSection = content
        else if (arg === '--next-context') nextContext = content
        else if (arg === '--repo') repo = parseTaskRepo(value)
        else if (arg === '--at') at = content
        else if (arg === '--date') {
          if (!/^\d{4}-\d{2}-\d{2}$/.test(content)) throw new Error(`Invalid --date value: ${content}`)
          const parsed = new Date(`${content}T00:00:00.000Z`)
          if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== content) throw new Error(`Invalid --date value: ${content}`)
          targetDate = content
        }
        else approveHash = content
      }
      index += 1
    } else if (arg.startsWith('-')) throw new Error(`Unknown option: ${arg}. Use --help for usage.`)
    else text.push(arg)
  }

  if (context !== undefined && clearContext) throw new Error('--context and --clear-context are mutually exclusive.')
  if (nextActionText !== undefined && clearNextAction) throw new Error('--next-action and --clear-next-action are mutually exclusive.')
  if (repo !== undefined && clearRepo) throw new Error('--repo and --clear-repo are mutually exclusive.')
  if ((nextSection !== undefined || nextContext !== undefined) && nextActionText === undefined) throw new Error('--next-section and --next-context require --next-action.')
  if (complete && !taskId) throw new Error('--complete requires an explicit --task-id.')
  if (taskId && !isSafeTaskId(taskId)) throw new Error('--task-id must be a safe stable task ID.')
  if (metadata && taskId) throw new Error('--task-metadata is only valid when creating a new task.')
  if (clearRepo && !taskId) throw new Error('--clear-repo requires an explicit --task-id.')
  if ((clearContext || clearNextAction) && !taskId) throw new Error('Clear options require an explicit --task-id.')
  if (taskId && section) throw new Error('--section is only valid when creating a new task.')
  const summary = text.join(' ').trim()
  if (taskId) {
    if (!summary && !context && !clearContext && !nextActionText && !clearNextAction && repo === undefined && !clearRepo && !complete) {
      throw new Error('Provide activity text or a context/next-action change for --task-id.')
    }
  } else if (!summary) throw new Error('A task description is required when adding a new task.')
  if (!taskId && repo !== undefined) {
    if (metadata?.repo !== undefined && metadata.repo !== repo) throw new Error('--repo conflicts with repo in --task-metadata.')
    metadata = { ...metadata, repo }
  }
  if (confirm && (!at || !approveHash)) throw new Error('--confirm requires both --at and --approve-hash from the exact preview.')
  if (!confirm && (at || approveHash)) throw new Error('--at and --approve-hash are only valid with --confirm.')
  if (at) {
    const date = new Date(at)
    if (Number.isNaN(date.getTime()) || date.toISOString() !== at) throw new Error('--at must be a canonical ISO timestamp.')
  }
  if (approveHash && !/^[a-f0-9]{64}$/.test(approveHash)) throw new Error('--approve-hash must be a 64-character lowercase SHA-256 hash.')
  const nextAction: TaskNextAction | null | undefined = clearNextAction ? null : nextActionText
    ? parseTaskNextAction({ text: nextActionText, ...(nextSection ? { section: nextSection } : {}), ...(nextContext ? { context: nextContext } : {}) })
    : undefined
  if (!taskId && (clearContext || clearNextAction)) throw new Error('Clear options cannot be used for a new task.')
  return {
    summary, confirm, complete, operation: 'add',
    ...(targetDate ? { targetDate } : {}),
    ...(taskId ? { taskId } : {}), ...(section ? { section } : {}),
    ...(clearContext ? { context: null } : context !== undefined ? { context } : {}),
    ...(nextAction !== undefined ? { nextAction } : {}),
    ...(taskId && repo !== undefined ? { repo } : {}), ...(taskId && clearRepo ? { repo: null } : {}),
    ...(metadata ? { metadata } : {}), ...(at ? { at } : {}), ...(approveHash ? { approveHash } : {}),
  }
}

export const parseAddArguments = parseJournalAddArgs

export type JournalAddDependencies = {
  projectRoot?: string
  now?: Date
  logger?: Pick<Console, 'log'>
}

const assertDirectoryOrMissing = (directory: string): void => {
  try {
    const stat = fs.lstatSync(directory)
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`Refusing non-directory or symlink journal path: ${directory}`)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

/** Preview by default; confirmation requires the exact preview's --at and hash. */
export const runJournalAdd = (options: JournalAddOptions, dependencies: JournalAddDependencies = {}) => {
  const projectRoot = path.resolve(dependencies.projectRoot ?? process.cwd())
  const rootStat = fs.lstatSync(projectRoot)
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw new Error(`Refusing non-directory or symlink project root: ${projectRoot}`)
  const contentDirectory = path.join(projectRoot, 'content')
  const journalDirectory = path.join(contentDirectory, 'journal')
  assertDirectoryOrMissing(contentDirectory)
  assertDirectoryOrMissing(journalDirectory)
  return runCapture(options, {
    now: dependencies.now,
    logger: dependencies.logger,
    journalDir: journalDirectory,
  })
}

export const main = async () => {
  const args = process.argv.slice(2)
  if (args.includes('--help') || args.includes('-h')) { usage(); return }
  await runJournalAdd(parseJournalAddArgs(args))
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main().catch((error) => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1 })
}
