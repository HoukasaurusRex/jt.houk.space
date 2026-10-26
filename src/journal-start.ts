import * as path from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  applyJournalStart,
  previewJournalStart,
  type JournalStartOptions,
} from './journal-start-core.ts'

const usage = () => console.log(`Usage: journal:start --section HEADING [--carry TASK_ID ...] [task description ...]

Preview by default. Carry only explicitly selected open tasks from the latest
completed journal. To apply an exact preview, pass --confirm --at ISO
--approve-hash SHA256 with the same section, carries, and descriptions.`)

export interface StartArguments {
  confirm: boolean
  section?: string
  carryIds: string[]
  descriptions: string[]
  at?: string
  approveHash?: string
  help: boolean
}

export const parseStartArguments = (args: string[]): StartArguments => {
  let confirm = false
  let section: string | undefined
  let sectionSeen = false
  let at: string | undefined
  let approveHash: string | undefined
  let help = false
  const carryIds: string[] = []
  const descriptions: string[] = []

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (arg === '--confirm') {
      if (confirm) throw new Error('--confirm may only be specified once.')
      confirm = true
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
    descriptions,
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
    descriptions: parsed.descriptions,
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
