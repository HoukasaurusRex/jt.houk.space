import * as path from 'path'
import { pathToFileURL } from 'url'
import { journalStageConfiguration, reviseStagedJournal, type RevisionResult } from './journal-stage-core.ts'

export type ReviseCliArguments = { candidateId: string; editsPath: string }

export const parseReviseArguments = (args: string[]): ReviseCliArguments => {
  let candidateId: string | undefined
  let editsPath: string | undefined
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index]
    const value = args[index + 1]
    if ((flag !== '--candidate' && flag !== '--edits') || !value || value.startsWith('--')) {
      throw new Error('Usage: node --experimental-strip-types src/journal-revise.ts --candidate CANDIDATE_ID --edits PATH')
    }
    if (flag === '--candidate') {
      if (candidateId) throw new Error('Duplicate --candidate argument.')
      if (!/^[a-f0-9]{64}$/.test(value)) throw new Error('--candidate must be a 64-character lowercase SHA-256 ID.')
      candidateId = value
    } else {
      if (editsPath) throw new Error('Duplicate --edits argument.')
      editsPath = value
    }
    index += 1
  }
  if (!candidateId || !editsPath) throw new Error('Revision requires --candidate and --edits.')
  return { candidateId, editsPath }
}

export const runJournalRevise = async (
  args = process.argv.slice(2),
  projectRoot = process.cwd(),
  loadConfiguration = journalStageConfiguration,
): Promise<RevisionResult> => {
  const parsed = parseReviseArguments(args)
  const configuration = await loadConfiguration()
  return reviseStagedJournal({ projectRoot, ...parsed, configuration })
}

export const formatRevisionResult = (result: RevisionResult): string => [
  `Parent candidate ID: ${result.parentCandidateId}`,
  `Candidate ID: ${result.manifest.candidateId}`,
  `Candidate SHA-256 (approval hash): ${result.manifest.candidateSha256}`,
  `Destination: ${result.manifest.destinationPath}`,
  `Cache hit: ${result.cacheHit}`,
  `Model calls this run: ${result.modelCallsThisRun}`,
  `Recorded generation model calls (inherited): ${result.manifest.generation.modelCalls}`,
  '',
  'Summary revision:',
  `- ${result.previousSummary}`,
  `+ ${result.summary}`,
  '',
  `Publish only after explicit approval: yarn journal:publish --candidate ${result.manifest.candidateId} --approve-hash ${result.manifest.candidateSha256}`,
  '',
].join('\n')

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
if (isMain) {
  runJournalRevise().then((result) => {
    process.stdout.write(formatRevisionResult(result))
  }).catch((error) => {
    console.error(error instanceof Error ? error.message : 'Journal revision failed.')
    process.exitCode = 1
  })
}
