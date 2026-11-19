import * as path from 'node:path'
import { pathToFileURL } from 'node:url'
import { applyJournalHold, previewJournalHold, readJournalBacklog, type BacklogRecord } from './journal-backlog.ts'
import { isSafeTaskId } from './journal-tasks.ts'

type Arguments = { date?: string; ids: string[]; confirm: boolean; at?: string; hash?: string; help: boolean }
export const parseBacklogArguments = (args: string[]): Arguments => {
  const parsed: Arguments = { ids: [], confirm: false, help: false }
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    const value = args[index + 1]
    if (arg === '--help' || arg === '-h') { parsed.help = true; continue }
    if (arg === '--confirm') { if (parsed.confirm) throw new Error('--confirm may only be specified once.'); parsed.confirm = true; continue }
    if (arg === '--date' || arg === '--hold' || arg === '--at' || arg === '--approve-hash') {
      if (!value || value.startsWith('--')) throw new Error(`${arg} requires a value.`)
      if (arg === '--date') { if (parsed.date) throw new Error('--date may only be specified once.'); parsed.date = value }
      if (arg === '--hold') { if (!isSafeTaskId(value)) throw new Error('--hold requires a safe task ID.'); parsed.ids.push(value) }
      if (arg === '--at') { if (parsed.at) throw new Error('--at may only be specified once.'); parsed.at = value }
      if (arg === '--approve-hash') { if (parsed.hash) throw new Error('--approve-hash may only be specified once.'); parsed.hash = value }
      index += 1
      continue
    }
    throw new Error(`Unknown option: ${arg}`)
  }
  if (new Set(parsed.ids).size !== parsed.ids.length) throw new Error('Task IDs may not be selected more than once.')
  if (parsed.ids.length && !parsed.date) throw new Error('--hold requires --date YYYY-MM-DD.')
  if (!parsed.ids.length && parsed.date) throw new Error('--date requires at least one --hold task ID.')
  if (parsed.confirm && (!parsed.at || !parsed.hash || !parsed.ids.length)) throw new Error('--confirm requires --hold, --date, --at, and --approve-hash from the exact preview.')
  if (!parsed.confirm && (parsed.at || parsed.hash)) throw new Error('--at and --approve-hash are only valid with --confirm.')
  if (parsed.confirm) {
    const at = new Date(parsed.at as string)
    if (Number.isNaN(at.getTime()) || at.toISOString() !== parsed.at) throw new Error('--at must be a canonical ISO timestamp.')
    if (!/^[a-f0-9]{64}$/.test(parsed.hash as string)) throw new Error('--approve-hash must be a 64-character lowercase SHA-256 hash.')
  }
  return parsed
}

export const runJournalBacklog = (args: string[], projectRoot = process.cwd(), now = new Date()): void => {
  const parsed = parseBacklogArguments(args)
  if (parsed.help) {
    console.log(`Usage: journal:backlog [--hold TASK_ID ... --date YYYY-MM-DD] [--confirm --at ISO --approve-hash SHA256]

With no --hold, list the local backlog read-only. Deferrals preview by default;
repeat all --hold IDs and --date when applying the exact approved preview.`)
    return
  }
  if (!parsed.ids.length) {
    const backlog = readJournalBacklog(projectRoot)
    console.log(`Backlog: ${backlog.tasks.length} on-hold task(s)`)
    const printRecord = (record: BacklogRecord, label: string) => {
      const { task, source } = record
      console.log(`${label}${task.id} [${task.status}; ${task.section}] ${task.text} (source ${source.date}: ${source.file})`)
      if (task.ticket) console.log(`  Ticket: ${task.ticket}`)
      if (task.jira_url) console.log(`  Jira: ${task.jira_url}`)
      if (task.pr_url) console.log(`  PR: ${task.pr_url}${task.pr_author ? ` (author ${task.pr_author})` : ''}`)
      if (task.repo) console.log(`  Repository: ${task.repo}`)
      if (task.context) console.log(`  Context: ${task.context}`)
      if (task.next_action) console.log(`  Next action: ${task.next_action.text}${task.next_action.section ? ` (section: ${task.next_action.section})` : ''}${task.next_action.context ? ` — ${task.next_action.context}` : ''}`)
      for (const update of task.updates ?? []) console.log(`  Historical note (${update.date ?? 'date not recorded'}): ${update.text}`)
    }
    for (const record of backlog.tasks) printRecord(record, '- Selectable: ')
    if (backlog.history.length) {
      console.log('Archived move history (not selectable):')
      for (const record of backlog.history) {
        printRecord(record, `- Archived ${record.archivedAt}: `)
      }
    }
    return
  }
  const at = parsed.at ?? now.toISOString()
  if (parsed.confirm) {
    applyJournalHold(projectRoot, parsed.date as string, parsed.ids, at, parsed.hash as string)
    console.log(`Moved ${parsed.ids.length} task(s) to the backlog.`)
    return
  }
  const preview = previewJournalHold(projectRoot, parsed.date as string, parsed.ids, at)
  console.log(preview.preview)
  console.log(`Source fingerprints: ${JSON.stringify(preview.fingerprints)}`)
  console.log(`Apply exact approved diff with --hold ${parsed.ids.join(' --hold ')} --date ${parsed.date} --confirm --at ${at} --approve-hash ${preview.approveHash}`)
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try { runJournalBacklog(process.argv.slice(2)) } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  }
}
