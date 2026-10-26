import * as fs from 'fs'
import * as path from 'path'
import { pathToFileURL } from 'url'
import { loadTemplate } from './templates/loader.ts'
import { JOURNAL_TAGS } from './tags.ts'
import {
  formatAndPublish,
  parseFormatArguments,
  parseTaskUpdates,
  type GeneratedJournal,
} from './format-journal-core.ts'

const JOURNAL_DIR = path.join(process.cwd(), 'content', 'journal')

const generate = async (draftBody: string, contextEntries: string[]): Promise<GeneratedJournal> => {
  const system = await loadTemplate('format-journal.system.md', { knownTags: JOURNAL_TAGS.join(', ') })
  // Keep the provider import lazy so importing this module in tests never initializes a client.
  const { complete } = await import('./ai-provider.ts')
  const context = contextEntries.length
    ? `PREVIOUS ENTRIES (style only; not current facts):\n\n${contextEntries.map((entry) => `---\n${entry}\n---`).join('\n\n')}\n\n`
    : ''
  const response = await complete({
    system,
    messages: [{ role: 'user', content: `${context}DRAFT TO FORMAT:\n\n${draftBody}` }],
    maxTokens: 2048,
    timeout: 60_000,
  })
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

export const runFormatter = async (
  args = process.argv.slice(2),
  journalDir = JOURNAL_DIR,
  generateEntry = generate,
): Promise<boolean> => {
  let parsed
  try {
    parsed = parseFormatArguments(args)
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Invalid arguments.')
    return false
  }

  let updates
  try {
    updates = parsed.taskUpdatesPath
      ? parseTaskUpdates(fs.readFileSync(path.resolve(parsed.taskUpdatesPath), 'utf8'), parsed.date!)
      : undefined
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Invalid task updates.')
    return false
  }

  let drafts: string[]
  try {
    drafts = parsed.date
      ? [findDraftIn(journalDir, parsed.date)]
      : findDraftsIn(journalDir)
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Unable to find draft.')
    return false
  }
  if (!drafts.length) {
    console.log('No draft journal entries found.')
    return true
  }
  if (!process.env.ANTHROPIC_API_KEY && generateEntry === generate) {
    console.error('ANTHROPIC_API_KEY is required. Set it in .env.defaults or environment.')
    return false
  }

  let succeeded = true
  for (const draftPath of drafts) {
    const date = path.basename(draftPath).replace('.draft.md', '')
    try {
      const contextEntries = loadContextIn(journalDir, date)
      await formatAndPublish({ draftPath, date, updates, contextEntries, generate: generateEntry })
      console.log(`  -> ${path.basename(draftPath).replace('.draft.md', '.md')}`)
    } catch (error) {
      console.error(`  Skipped (${error instanceof Error ? error.message : 'unknown error'})`)
      succeeded = false
    }
  }
  return succeeded
}

const findDraftsIn = (journalDir: string): string[] => fs.readdirSync(journalDir)
  .filter((file) => file.endsWith('.draft.md'))
  .sort()
  .map((file) => path.join(journalDir, file))

const findDraftIn = (journalDir: string, date: string): string => {
  const draftPath = path.join(journalDir, `${date}.draft.md`)
  if (!fs.existsSync(draftPath) || !fs.statSync(draftPath).isFile()) {
    throw new Error(`Draft not found: ${draftPath}`)
  }
  return draftPath
}

const loadContextIn = (journalDir: string, date: string): string[] => fs.readdirSync(journalDir)
  .filter((file) => file.endsWith('.md') && !file.endsWith('.draft.md'))
  .filter((file) => file.replace('.md', '') < date)
  .sort()
  .reverse()
  .slice(0, 2)
  .map((file) => fs.readFileSync(path.join(journalDir, file), 'utf8'))

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
if (isMain) {
  runFormatter().then((succeeded) => {
    if (!succeeded) process.exitCode = 1
  }).catch((error) => {
    console.error(error instanceof Error ? error.message : 'Formatter failed.')
    process.exitCode = 1
  })
}
