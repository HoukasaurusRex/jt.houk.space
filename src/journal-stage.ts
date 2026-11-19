import { pathToFileURL } from 'url'
import * as path from 'path'
import {
  JOURNAL_STAGE_MODEL,
  journalStageConfiguration,
  stageJournal,
  type GenerationUsage,
  type StageResult,
} from './journal-stage-core.ts'
import { splitJournal, type GeneratedJournal } from './format-journal-core.ts'

type StageCliArguments = {
  date: string
  taskUpdatesPath?: string
  expectSourceHash?: string
  view?: 'full' | 'decision'
}

const isValidCalendarDate = (value: string): boolean => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const parsed = new Date(`${value}T00:00:00.000Z`)
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
}

export const parseStageArguments = (args: string[]): StageCliArguments => {
  let date: string | undefined
  let taskUpdatesPath: string | undefined
  let expectSourceHash: string | undefined
  let view: 'full' | 'decision' | undefined
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index]
    const value = args[index + 1]
    if ((flag !== '--date' && flag !== '--task-updates' && flag !== '--expect-source-hash' && flag !== '--view') || !value || value.startsWith('--')) {
      throw new Error('Usage: node --experimental-strip-types src/journal-stage.ts --date YYYY-MM-DD [--task-updates PATH] [--expect-source-hash SHA256] [--view full|decision]')
    }
    if (flag === '--date') {
      if (date) throw new Error('Duplicate --date argument.')
      if (!isValidCalendarDate(value)) throw new Error(`Invalid --date value: ${value}`)
      date = value
    } else if (flag === '--task-updates') {
      if (taskUpdatesPath) throw new Error('Duplicate --task-updates argument.')
      taskUpdatesPath = value
    } else if (flag === '--expect-source-hash') {
      if (expectSourceHash) throw new Error('Duplicate --expect-source-hash argument.')
      if (!/^[a-f0-9]{64}$/.test(value)) throw new Error('--expect-source-hash must be a 64-character lowercase SHA-256 hash.')
      expectSourceHash = value
    } else {
      if (view) throw new Error('Duplicate --view argument.')
      if (value !== 'full' && value !== 'decision') throw new Error('--view must be full or decision.')
      view = value
    }
    index += 1
  }
  if (!date) throw new Error('Stage requires --date YYYY-MM-DD.')
  return {
    date,
    ...(taskUpdatesPath ? { taskUpdatesPath } : {}),
    ...(expectSourceHash ? { expectSourceHash } : {}),
    ...(view ? { view } : {}),
  }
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

export type StageGenerationResponse = {
  stop_reason?: string | null
  content: Array<{ type: string; text?: string }>
  usage: { input_tokens: number; output_tokens: number }
}

export const parseCompletedStageResponse = (response: StageGenerationResponse): {
  journal: GeneratedJournal
  usage: GenerationUsage
} => {
  if (response.stop_reason !== 'end_turn') {
    const reason = response.stop_reason === null
      ? 'null'
      : typeof response.stop_reason === 'string'
        ? response.stop_reason
        : 'missing'
    throw new Error(`AI response did not complete normally (stop reason: ${reason}); no candidate was staged.`)
  }
  const text = response.content.filter((block) => block.type === 'text').map((block) => block.text ?? '').join('')
  return {
    journal: parseGenerated(text),
    usage: { inputTokens: response.usage.input_tokens, outputTokens: response.usage.output_tokens },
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
    max_tokens: 4096,
    system: input.systemPrompt,
    messages: [{ role: 'user', content: `DRAFT TO FORMAT:\n\n${input.draftBody}` }],
  }, { timeout: 60_000 })
  return parseCompletedStageResponse(response)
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
    expectSourceHash: parsed.expectSourceHash,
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

const candidateSummary = (candidate: string): string => {
  const { frontmatter } = splitJournal(candidate)
  const summaryLine = frontmatter.match(/^summary:\s*(.*)$/m)?.[1]
  if (!summaryLine) throw new Error('Staged candidate has no summary metadata.')
  try {
    const summary: unknown = JSON.parse(summaryLine)
    if (typeof summary !== 'string') throw new Error()
    return summary
  } catch {
    throw new Error('Staged candidate summary metadata is invalid.')
  }
}

export const formatStageDecision = (result: StageResult): string => {
  const { body } = splitJournal(result.candidate)
  const lines = [
    `Candidate ID: ${result.manifest.candidateId}`,
    `Candidate SHA-256 (approval hash): ${result.manifest.candidateSha256}`,
    `Destination: ${result.manifest.destinationPath}`,
    `Source: ${result.manifest.draftPath}`,
    `Source SHA-256: ${result.manifest.draftSha256}`,
    result.manifest.updatesPath
      ? `Task sidecar: ${result.manifest.updatesPath} (SHA-256: ${result.manifest.updatesBytesSha256}; normalized SHA-256: ${result.manifest.normalizedUpdatesSha256})`
      : 'Task sidecar: none',
    `Cache hit: ${result.cacheHit}`,
    `Model calls this run: ${result.modelCallsThisRun}`,
    `Recorded generation model calls: ${result.manifest.generation.modelCalls}`,
    '',
    `Summary: ${candidateSummary(result.candidate)}`,
    '',
    'Candidate prose:',
    body,
    '',
    'Task decisions (validated sidecar directives only):',
  ]
  const facts = result.taskDecisionFacts ?? []
  if (!facts.length) lines.push('- No task updates or additions supplied.')
  for (const fact of facts) {
    const state = fact.completed ? 'requested completed' : 'requested open'
    lines.push(fact.kind === 'update'
      ? `- Update ${fact.id}: ${state}${fact.text ? `; text=${JSON.stringify(fact.text)}` : ''}`
      : `- Addition ${fact.id} in ${fact.section}: ${state}; text=${JSON.stringify(fact.text)}`)
    for (const progress of fact.updates ?? []) {
      lines.push(`  - Progress${progress.date ? ` (${progress.date})` : ''}: ${progress.text}`)
    }
    if (fact.context !== undefined) lines.push(`  - Context: ${fact.context === null ? '[cleared]' : JSON.stringify(fact.context)}`)
    if (fact.next_action !== undefined) lines.push(`  - Next action: ${fact.next_action === null ? '[cleared]' : JSON.stringify(fact.next_action)}`)
    if (fact.repo !== undefined) lines.push(`  - Repository context: ${fact.repo === null ? '[cleared]' : JSON.stringify(fact.repo)}`)
    if (fact.kind === 'addition' && fact.follow_up_of) lines.push(`  - Follow-up of: ${fact.follow_up_of}`)
  }
  lines.push(
    '',
    'Limitations: task facts summarize validated sidecar fields only; prose and task semantics still require human review.',
    '',
    `Publish command after explicit approval: yarn journal:publish --candidate ${result.manifest.candidateId} --approve-hash ${result.manifest.candidateSha256}`,
    '',
  )
  return lines.join('\n')
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
if (isMain) {
  const args = process.argv.slice(2)
  runJournalStage().then((result) => {
    const view = parseStageArguments(args).view ?? 'full'
    process.stdout.write(view === 'decision' ? formatStageDecision(result) : formatStagePreview(result))
  }).catch((error) => {
    console.error(error instanceof Error ? error.message : 'Journal staging failed.')
    process.exitCode = 1
  })
}
