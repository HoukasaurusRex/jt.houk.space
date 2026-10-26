import * as path from 'path'
import { pathToFileURL } from 'url'
import { journalStageConfiguration, publishStagedJournal, type PublishResult } from './journal-stage-core.ts'

export type PublishCliArguments = { candidateId: string; approveHash: string }

export const parsePublishArguments = (args: string[]): PublishCliArguments => {
  let candidateId: string | undefined
  let approveHash: string | undefined
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index]
    const value = args[index + 1]
    if ((flag !== '--candidate' && flag !== '--approve-hash') || !value || value.startsWith('--')) {
      throw new Error('Usage: node --experimental-strip-types src/journal-publish.ts --candidate CANDIDATE_ID --approve-hash SHA256')
    }
    if (flag === '--candidate') {
      if (candidateId) throw new Error('Duplicate --candidate argument.')
      candidateId = value
    } else {
      if (approveHash) throw new Error('Duplicate --approve-hash argument.')
      approveHash = value
    }
    index += 1
  }
  if (!candidateId || !/^[a-f0-9]{64}$/.test(candidateId)) throw new Error('--candidate must be a 64-character lowercase SHA-256 ID.')
  if (!approveHash || !/^[a-f0-9]{64}$/.test(approveHash)) throw new Error('--approve-hash must be a 64-character lowercase SHA-256 hash.')
  return { candidateId, approveHash }
}

export const runJournalPublish = async (
  args = process.argv.slice(2),
  projectRoot = process.cwd(),
  loadConfiguration = journalStageConfiguration,
): Promise<PublishResult> => {
  const parsed = parsePublishArguments(args)
  const configuration = await loadConfiguration()
  return publishStagedJournal({ projectRoot, ...parsed, configuration })
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
if (isMain) {
  runJournalPublish().then((result) => {
    console.log(`Published: ${result.publishedPath}`)
    if (!result.draftRemoved) console.warn('The source draft was left in place because it changed or could not be removed.')
  }).catch((error) => {
    console.error(error instanceof Error ? error.message : 'Journal publication failed.')
    process.exitCode = 1
  })
}
