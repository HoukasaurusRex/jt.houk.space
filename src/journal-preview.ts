import * as path from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseStartArguments } from './journal-start.ts'
import { previewJournalStart, type JournalStartOptions } from './journal-start-core.ts'

export const runJournalPreview = (args: string[], projectRoot = process.cwd(), now = new Date()): void => {
  if (args.includes('--confirm')) throw new Error('journal:preview is preview-only and does not accept --confirm.')
  const parsed = parseStartArguments(args)
  if (parsed.at || parsed.approveHash) throw new Error('journal:preview does not accept apply or write flags.')
  if (parsed.help) {
    console.log(`Usage: journal:preview [--section HEADING] [--carry TASK_ID ...] [--backlog TASK_ID ...] [--carry-updates '<JSON array>'] [--follow-up TASK_ID] [--move-carries] [--task-metadata '<JSON array>'] [task description ...]

--task-metadata is an array aligned one-to-one with task descriptions; entries may
contain ticket, jira_url, pr_url, pr_author, repo, context, next_action, and follow_up_of.
--carry-updates edits text/context on selected carries only. --follow-up creates
the explicit next_action of a completed task in the latest published journal.`)
    return
  }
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
  const result = previewJournalStart({ projectRoot, options, now })
  console.log(result.preview)
  console.log(`Source fingerprints: ${JSON.stringify(result.sourceFingerprints)}`)
  console.log(`Apply flags (repeat the same --section, --carry, --carry-updates, --follow-up, --move-carries, task arguments, and --task-metadata; also repeat each --backlog ID): --at ${result.at} --approve-hash ${result.approveHash} --confirm`)
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try { runJournalPreview(process.argv.slice(2)) } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  }
}
