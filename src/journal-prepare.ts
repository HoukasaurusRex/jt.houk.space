import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { prepareJournalEvidenceCli } from './journal-evidence.ts'
import { journalMorningCli } from './journal-morning.ts'

export { parsePrepareArguments, prepareJournalEvidence } from './journal-evidence.ts'

export const runJournalPrepare = async (args: string[] = process.argv.slice(2)): Promise<void> => {
  if (args.includes('--morning')) {
    await journalMorningCli(args)
    return
  }
  await prepareJournalEvidenceCli(args)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runJournalPrepare().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : 'Journal evidence preparation failed.')
    process.exitCode = 1
  })
}
