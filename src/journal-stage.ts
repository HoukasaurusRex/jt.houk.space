import { pathToFileURL } from 'url'
import * as path from 'path'
import {
  JOURNAL_STAGE_MODEL,
  journalStageConfiguration,
  stageJournal,
  type GenerationUsage,
  type StageResult,
} from './journal-stage-core.ts'
import type { GeneratedJournal } from './format-journal-core.ts'

type StageCliArguments = { date: string; taskUpdatesPath?: string }

const isValidCalendarDate = (value: string): boolean => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const parsed = new Date(`${value}T00:00:00.000Z`)
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
}

export const parseStageArguments = (args: string[]): StageCliArguments => {
  let date: string | undefined
  let taskUpdatesPath: string | undefined
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index]
    const value = args[index + 1]
    if ((flag !== '--date' && flag !== '--task-updates') || !value || value.startsWith('--')) {
      throw new Error('Usage: node --experimental-strip-types src/journal-stage.ts --date YYYY-MM-DD [--task-updates PATH]')
    }
    if (flag === '--date') {
      if (date) throw new Error('Duplicate --date argument.')
      if (!isValidCalendarDate(value)) throw new Error(`Invalid --date value: ${value}`)
      date = value
    } else {
      if (taskUpdatesPath) throw new Error('Duplicate --task-updates argument.')
      taskUpdatesPath = value
    }
    index += 1
  }
  if (!date) throw new Error('Stage requires --date YYYY-MM-DD.')
  return { date, ...(taskUpdatesPath ? { taskUpdatesPath } : {}) }
}

const parseGenerated = (response: string): GeneratedJournal => {
  const tags = response.match(/^TAGS:\s*(.*)$/m)?.[1]
  const summary = response.match(/^SUMMARY:\s*(.*)$/m)?.[1]
  const summaryPosition = response.indexOf('SUMMARY:')
  const bodyStart = summaryPosition < 0 ? -1 : response.indexOf('\n', summaryPosition)
  if (tags === undefined || summary === undefined || bodyStart < 0) {
    throw new Error('AI response did not contain TAGS, SUMMARY, and body sections.')
  }
  return {
    tags: tags.split(',').map((tag) => tag.trim()).filter(Boolean),
    summary: summary.trim(),
    body: response.slice(bodyStart + 1).trim(),
  }
}

const generateOnce = async (input: { systemPrompt: string; draftBody: string }): Promise<{
  journal: GeneratedJournal
  usage: GenerationUsage
}> => {
  // Deliberately do not use ai-provider: the journal stage must make no SDK retries.
  const { default: Anthropic } = await import('@anthropic-ai/sdk')
  const client = new Anthropic({ maxRetries: 0 })
  const response = await client.messages.create({
    model: JOURNAL_STAGE_MODEL,
    max_tokens: 2048,
    system: input.systemPrompt,
    messages: [{ role: 'user', content: `DRAFT TO FORMAT:\n\n${input.draftBody}` }],
  }, { timeout: 60_000 })
  const text = response.content.filter((block) => block.type === 'text').map((block) => block.text).join('')
  return {
    journal: parseGenerated(text),
    usage: { inputTokens: response.usage.input_tokens, outputTokens: response.usage.output_tokens },
  }
}

export const runJournalStage = async (
  args = process.argv.slice(2),
  projectRoot = process.cwd(),
  generate = generateOnce,
  loadConfiguration = journalStageConfiguration,
): Promise<StageResult> => {
  const parsed = parseStageArguments(args)
  const configuration = await loadConfiguration()
  const result = await stageJournal({
    projectRoot,
    date: parsed.date,
    taskUpdatesPath: parsed.taskUpdatesPath,
    configuration,
    generate,
  })
  return result
}

export const formatStagePreview = (result: StageResult): string => {
  const lines = [
    `Candidate ID: ${result.manifest.candidateId}`,
    `Candidate SHA-256 (approval hash): ${result.manifest.candidateSha256}`,
    `Source: ${result.manifest.draftPath}`,
    `Source SHA-256: ${result.manifest.draftSha256}`,
    `Destination: ${result.manifest.destinationPath}`,
    `Cache hit: ${result.cacheHit}`,
    `Model calls this run: ${result.modelCallsThisRun}`,
    `Recorded model calls: ${result.manifest.generation.modelCalls}`,
    `Recorded generation duration: ${result.manifest.generation.durationMs} ms`,
  ]
  if (result.manifest.updatesPath) {
    lines.push(
      `Task updates: ${result.manifest.updatesPath}`,
      `Task updates SHA-256: ${result.manifest.updatesBytesSha256}`,
      `Normalized task updates SHA-256: ${result.manifest.normalizedUpdatesSha256}`,
    )
  }
  const { inputTokens, outputTokens } = result.manifest.generation
  if (inputTokens !== undefined || outputTokens !== undefined) {
    lines.push(`Token usage: input=${inputTokens ?? 'unavailable'} output=${outputTokens ?? 'unavailable'}`)
  }
  lines.push(
    '',
    'Unified diff (full-file hunk; review these exact staged bytes):',
    result.preview.trimEnd(),
    '',
    `Publish command after explicit approval: yarn journal:publish --candidate ${result.manifest.candidateId} --approve-hash ${result.manifest.candidateSha256}`,
    '',
  )
  return lines.join('\n')
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
if (isMain) {
  runJournalStage().then((result) => {
    process.stdout.write(formatStagePreview(result))
  }).catch((error) => {
    console.error(error instanceof Error ? error.message : 'Journal staging failed.')
    process.exitCode = 1
  })
}
