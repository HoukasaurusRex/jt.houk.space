import * as path from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  applyJournalStart,
  previewJournalStart,
  type JournalStartOptions,
} from './journal-start-core.ts'
import { parseTaskContext, parseTaskNextAction, parseTaskRepo, isSafeTaskId, type TaskNextAction } from './journal-tasks.ts'

const usage = () => console.log(`Usage: journal:start [--section HEADING] [--carry TASK_ID ...] [--backlog TASK_ID ...] [--carry-updates '<JSON array>'] [--follow-up TASK_ID] [--move-carries] [--task-metadata '<JSON array>'] [task description ...]

Preview by default. Carry only explicitly selected open tasks from the latest
completed journal. --move-carries explicitly allows selected carries to move
from their source section into --section. --follow-up creates the explicit next
action of a completed task in the latest published journal. --carry-updates is
an array of {id,text?,context?} edits for selected carries only. Apply an exact
preview with --confirm --at ISO --approve-hash SHA256 and the same options.
--backlog activates only explicitly selected on-hold tasks, preserving their
category and ID while moving them out of the backlog.
--task-metadata aligns with task descriptions and supports ticket, jira_url,
pr_url, pr_author, repo, context, next_action, and follow_up_of.`)

export interface StartArguments {
  confirm: boolean
  section?: string
  carryIds: string[]
  backlogIds: string[]
  carryUpdates?: Array<{ id: string; text?: string; context?: string | null }>
  followUpId?: string
  moveCarries: boolean
  descriptions: string[]
  taskMetadata?: Array<{ ticket?: string; jira_url?: string; pr_url?: string; pr_author?: string; repo?: string; context?: string; next_action?: TaskNextAction; follow_up_of?: string }>
  at?: string
  approveHash?: string
  help: boolean
}

export const parseStartArguments = (args: string[]): StartArguments => {
  let confirm = false
  let section: string | undefined
  let sectionSeen = false
  let moveCarries = false
  let at: string | undefined
  let approveHash: string | undefined
  let taskMetadataRaw: string | undefined
  let carryUpdatesRaw: string | undefined
  let followUpId: string | undefined
  let help = false
  const carryIds: string[] = []
  const backlogIds: string[] = []
  const descriptions: string[] = []

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (arg === '--confirm') {
      if (confirm) throw new Error('--confirm may only be specified once.')
      confirm = true
      continue
    }
    if (arg === '--move-carries') {
      if (moveCarries) throw new Error('--move-carries may only be specified once.')
      moveCarries = true
      continue
    }
    if (arg === '--section') {
      if (sectionSeen) throw new Error('--section may only be specified once.')
      sectionSeen = true
      const rawHeading = args[index + 1]
      const heading = rawHeading?.trim()
      if (!heading || heading.startsWith('-') || /[\r\n]/.test(rawHeading ?? '')) {
        throw new Error('--section requires a non-empty single-line heading value.')
      }
      section = heading
      index += 1
      continue
    }
    if (arg === '--carry') {
      const id = args[index + 1]?.trim()
      if (!id || id.startsWith('-') || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(id)) {
        throw new Error('--carry requires a valid task ID.')
      }
      if (carryIds.includes(id)) throw new Error(`Task ID ${id} was selected more than once.`)
      carryIds.push(id)
      index += 1
      continue
    }
    if (arg === '--backlog') {
      const id = args[index + 1]?.trim()
      if (!id || !isSafeTaskId(id)) throw new Error('--backlog requires a valid task ID.')
      if (backlogIds.includes(id)) throw new Error(`Backlog task ID ${id} was selected more than once.`)
      backlogIds.push(id)
      index += 1
      continue
    }
    if (arg === '--follow-up') {
      if (followUpId) throw new Error('--follow-up may only be specified once.')
      const id = args[index + 1]?.trim()
      if (!id || !isSafeTaskId(id)) throw new Error('--follow-up requires a valid task ID.')
      followUpId = id
      index += 1
      continue
    }
    if (arg === '--carry-updates') {
      if (carryUpdatesRaw !== undefined) throw new Error('--carry-updates may only be specified once.')
      const value = args[index + 1]
      if (!value || value.startsWith('--')) throw new Error('--carry-updates requires a JSON array value.')
      carryUpdatesRaw = value
      index += 1
      continue
    }
    if (arg === '--at' || arg === '--approve-hash') {
      const value = args[index + 1]?.trim()
      if (!value || value.startsWith('-')) throw new Error(`${arg} requires a value.`)
      if (arg === '--at') {
        if (at) throw new Error('--at may only be specified once.')
        at = value
      } else {
        if (approveHash) throw new Error('--approve-hash may only be specified once.')
        approveHash = value
      }
      index += 1
      continue
    }
    if (arg === '--task-metadata') {
      if (taskMetadataRaw !== undefined) throw new Error('--task-metadata may only be specified once.')
      const value = args[index + 1]
      if (!value || value.startsWith('--')) throw new Error('--task-metadata requires a JSON array value.')
      taskMetadataRaw = value
      index += 1
      continue
    }
    if (arg === '--help' || arg === '-h') {
      if (help) throw new Error('--help may only be specified once.')
      help = true
      continue
    }
    if (arg.startsWith('-')) throw new Error(`Unknown option: ${arg}. Use --help for usage.`)
    const description = arg.trim()
    if (!description || /[\r\n]/.test(arg)) {
      throw new Error('Task descriptions must be non-empty single-line values.')
    }
    descriptions.push(description)
  }

  if ((carryIds.length || descriptions.length) && !section) {
    throw new Error('--section is required when carrying or adding tasks.')
  }
  let carryUpdates: StartArguments['carryUpdates']
  if (carryUpdatesRaw !== undefined) {
    let parsed: unknown
    try { parsed = JSON.parse(carryUpdatesRaw) } catch { throw new Error('--carry-updates must be a valid JSON array.') }
    if (!Array.isArray(parsed)) throw new Error('--carry-updates must be a JSON array.')
    const seen = new Set<string>()
    carryUpdates = parsed.map((entry, index) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error(`--carry-updates entry ${index + 1} must be an object.`)
      const value = entry as Record<string, unknown>
      if (Object.keys(value).some((key) => !['id', 'text', 'context'].includes(key))) throw new Error('--carry-updates may only edit id, text, and context.')
      if (!isSafeTaskId(value.id)) throw new Error(`--carry-updates entry ${index + 1} requires a valid task ID.`)
      if (seen.has(value.id)) throw new Error(`Task ID ${value.id} was selected more than once in --carry-updates.`)
      seen.add(value.id)
      const update: NonNullable<StartArguments['carryUpdates']>[number] = { id: value.id }
      if (value.text !== undefined) {
        if (typeof value.text !== 'string') throw new Error('Carry update text must be a non-empty single-line string.')
        update.text = parseTaskContext(value.text)
      }
      if (value.context !== undefined) {
        if (value.context !== null && typeof value.context !== 'string') throw new Error('Carry update context must be a non-empty single-line string or null.')
        update.context = value.context === null ? null : parseTaskContext(value.context)
      }
      if (update.text === undefined && update.context === undefined) throw new Error('Each carry update must change text or context.')
      return update
    })
    for (const update of carryUpdates) if (!carryIds.includes(update.id)) throw new Error(`Carry update ${update.id} requires the same selected --carry ID.`)
  }
  let taskMetadata: StartArguments['taskMetadata']
  if (taskMetadataRaw !== undefined) {
    let parsed: unknown
    try { parsed = JSON.parse(taskMetadataRaw) } catch { throw new Error('--task-metadata must be a valid JSON array.') }
    if (!Array.isArray(parsed)) throw new Error('--task-metadata must be a JSON array.')
    if (parsed.length !== descriptions.length) throw new Error('--task-metadata must have one entry per task description.')
    const allowed = new Set(['ticket', 'jira_url', 'pr_url', 'pr_author', 'repo', 'context', 'next_action', 'follow_up_of'])
    taskMetadata = parsed.map((entry, index) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error(`--task-metadata entry ${index + 1} must be an object.`)
      for (const key of Object.keys(entry)) if (!allowed.has(key)) throw new Error(`Unknown task metadata field: ${key}.`)
      const metadata: NonNullable<StartArguments['taskMetadata']>[number] = {}
      for (const key of allowed) {
        const value = (entry as Record<string, unknown>)[key]
        if (value === undefined) continue
        if (key === 'next_action') {
          metadata.next_action = parseTaskNextAction(value)
          continue
        }
        if (key === 'follow_up_of') {
          if (!isSafeTaskId(value)) throw new Error('Task metadata follow_up_of must be a valid task ID.')
          metadata.follow_up_of = value
          continue
        }
        if (key === 'repo') {
          metadata.repo = parseTaskRepo(value)
          continue
        }
        if (typeof value !== 'string' || !value.trim() || /[\r\n]/.test(value)) {
          throw new Error(`Task metadata field ${key} must be a non-empty single-line string.`)
        }
        if (key === 'context') metadata.context = parseTaskContext(value)
        else metadata[key as 'ticket' | 'jira_url' | 'pr_url' | 'pr_author'] = value.trim()
      }
      return metadata
    })
  }
  if (moveCarries && carryIds.length === 0) {
    throw new Error('--move-carries requires at least one --carry task ID.')
  }
  if (confirm && (!at || !approveHash)) {
    throw new Error('--confirm requires both --at and --approve-hash from the exact preview.')
  }
  if (confirm && at) {
    const parsedAt = new Date(at)
    if (Number.isNaN(parsedAt.getTime()) || parsedAt.toISOString() !== at) {
      throw new Error('--at must be a canonical ISO timestamp.')
    }
  }
  if (confirm && approveHash && !/^[a-f0-9]{64}$/.test(approveHash)) {
    throw new Error('--approve-hash must be a 64-character lowercase SHA-256 hash.')
  }
  if (!confirm && (at || approveHash)) {
    throw new Error('--at and --approve-hash are only valid with --confirm.')
  }
  return {
    confirm,
    ...(section ? { section } : {}),
    carryIds,
    backlogIds,
    ...(carryUpdates ? { carryUpdates } : {}),
    ...(followUpId ? { followUpId } : {}),
    moveCarries,
    descriptions,
    ...(taskMetadata ? { taskMetadata } : {}),
    ...(at ? { at } : {}),
    ...(approveHash ? { approveHash } : {}),
    help,
  }
}

export const runJournalStart = async (
  args: string[],
  projectRoot = process.cwd(),
  now = new Date(),
): Promise<void> => {
  const parsed = parseStartArguments(args)
  if (parsed.help) { usage(); return }
  const options: JournalStartOptions = {
    ...(parsed.section ? { section: parsed.section } : {}),
    carryIds: parsed.carryIds,
    backlogIds: parsed.backlogIds,
    ...(parsed.carryUpdates ? { carryUpdates: parsed.carryUpdates } : {}),
    ...(parsed.followUpId ? { followUpId: parsed.followUpId } : {}),
    moveCarries: parsed.moveCarries,
    descriptions: parsed.descriptions,
    ...(parsed.taskMetadata ? { taskMetadata: parsed.taskMetadata } : {}),
  }
  if (parsed.confirm) {
    const result = applyJournalStart({
      projectRoot,
      at: parsed.at as string,
      approveHash: parsed.approveHash as string,
      options,
      now,
    })
    console.log(result.changed ? `Updated ${result.draftPath}` : 'No changes needed.')
    return
  }
  const result = previewJournalStart({ projectRoot, options, now })
  console.log(result.preview)
  console.log(`Source fingerprints: ${JSON.stringify(result.sourceFingerprints)}`)
  console.log(`Preview approval inputs (not proof of human consent): --at ${result.at} --approve-hash ${result.approveHash}`)
}

const main = async () => runJournalStart(process.argv.slice(2))

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main().catch((error) => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1 })
}
