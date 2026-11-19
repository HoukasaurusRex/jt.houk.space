import * as fs from 'fs'
import * as path from 'path'
import { createHash, randomUUID } from 'crypto'
import { fileURLToPath } from 'url'
import { loadTemplate } from './templates/loader.ts'
import { JOURNAL_TAGS } from './tags.ts'
import { wrapMarkdownContent } from './wrap-markdown-lines.ts'
import {
  parseTaskUpdates,
  prepareJournal,
  renderJournalCandidate,
  splitJournal,
  validateTaskNarrative,
  type GeneratedJournal,
  type TaskUpdatesFile,
} from './format-journal-core.ts'
import type { TaskNextAction, TaskProgressUpdate } from './journal-tasks.ts'
import { assertJournalBacklogTransactionClear } from './journal-transaction-guard.ts'

export const JOURNAL_STAGE_VERSION = 1 as const
export const JOURNAL_STAGE_MODEL = 'claude-sonnet-5'
const MAX_TOKENS = 4096
const TIMEOUT_MS = 60_000
const PIPELINE_ID = 'journal-render-v1-wrap-150-v1'
const PIPELINE_SOURCE_FILES = [
  'format-journal-core.ts',
  'journal-tasks.ts',
  'wrap-markdown-lines.ts',
  'journal-stage-core.ts',
  'journal-stage.ts',
  'journal-revise.ts',
]

export type StageConfiguration = {
  systemPrompt: string
  fingerprint: string
}
export type GenerationUsage = { inputTokens?: number; outputTokens?: number }
export type StageManifest = {
  version: typeof JOURNAL_STAGE_VERSION
  candidateId: string
  date: string
  draftPath: string
  draftSha256: string
  updatesPath: string | null
  updatesBytesSha256: string | null
  normalizedUpdatesSha256: string
  promptConfigFingerprint: string
  destinationPath: string
  candidateSha256: string
  generation: {
    modelCalls: 1
    inputTokens?: number
    outputTokens?: number
    durationMs: number
  }
  revision?: {
    parentCandidateId: string
    parentCandidateSha256: string
    editsSha256: string
  }
  createdAt: string
}
export type StageResult = {
  manifest: StageManifest
  candidate: string
  preview: string
  cacheHit: boolean
  modelCallsThisRun: 0 | 1
  taskDecisionFacts?: TaskDecisionFact[]
}
export type TaskDecisionFact =
  | { kind: 'update'; id: string; completed: boolean; text?: string; updates?: TaskProgressUpdate[]; context?: string | null; next_action?: TaskNextAction | null; repo?: string | null }
  | { kind: 'addition'; id: string; section: string; completed: boolean; text: string; updates?: TaskProgressUpdate[]; context?: string; next_action?: TaskNextAction; follow_up_of?: string; repo?: string }
export type StageDependencies = {
  projectRoot: string
  date: string
  taskUpdatesPath?: string
  expectSourceHash?: string
  configuration: StageConfiguration
  generate: (input: { systemPrompt: string; draftBody: string }) => Promise<{
    journal: GeneratedJournal
    usage?: GenerationUsage
  }>
  now?: () => Date
}
export type PublishDependencies = {
  projectRoot: string
  candidateId: string
  approveHash: string
  configuration: StageConfiguration
  beforeCommit?: () => void
}
export type PublishResult = { publishedPath: string; draftRemoved: boolean }
export type RevisionResult = StageResult & {
  parentCandidateId: string
  previousSummary: string
  summary: string
}

type StageIdentity = Pick<StageManifest,
  'date' | 'draftPath' | 'draftSha256' | 'updatesPath' | 'updatesBytesSha256' |
  'normalizedUpdatesSha256' | 'promptConfigFingerprint' | 'destinationPath'
>

const sha256 = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex')
const stableJson = (value: unknown): string => JSON.stringify(value)
const isDate = (value: unknown): value is string => {
  if (typeof value !== 'string') return false
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const parsed = new Date(`${value}T00:00:00Z`)
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
}
const isHash = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const normalizeUpdates = (date: string, updates: TaskUpdatesFile | undefined): string => {
  const progress = (entries: TaskProgressUpdate[] | undefined) =>
    entries?.map((entry) => ({ text: entry.text, ...(entry.date === undefined ? {} : { date: entry.date }) }))
  const canonical = [...(updates?.updates ?? [])]
    .sort((left, right) => left.id.localeCompare(right.id))
    .map((update) => ({
      id: update.id,
      completed: update.completed,
      ...(update.text === undefined ? {} : { text: update.text }),
      ...(update.updates === undefined ? {} : { updates: progress(update.updates) }),
      ...(update.context === undefined ? {} : { context: update.context }),
      ...(update.next_action === undefined ? {} : { next_action: update.next_action }),
      ...(update.repo === undefined ? {} : { repo: update.repo }),
    }))
  const additions = updates?.additions?.map((addition) => ({
    id: addition.id,
    section: addition.section,
    text: addition.text,
    completed: addition.completed,
    ...(addition.updates === undefined ? {} : { updates: progress(addition.updates) }),
    ...(addition.context === undefined ? {} : { context: addition.context }),
    ...(addition.next_action === undefined ? {} : { next_action: addition.next_action }),
    ...(addition.follow_up_of === undefined ? {} : { follow_up_of: addition.follow_up_of }),
    ...(addition.ticket === undefined ? {} : { ticket: addition.ticket }),
    ...(addition.jira_url === undefined ? {} : { jira_url: addition.jira_url }),
    ...(addition.pr_url === undefined ? {} : { pr_url: addition.pr_url }),
    ...(addition.pr_author === undefined ? {} : { pr_author: addition.pr_author }),
    ...(addition.repo === undefined ? {} : { repo: addition.repo }),
  }))
  return sha256(stableJson({ date, updates: canonical, ...(updates?.additions === undefined ? {} : { additions }) }))
}

const taskDecisionFactsFor = (updates: TaskUpdatesFile | undefined): TaskDecisionFact[] => [
  ...(updates?.updates ?? []).map((update): TaskDecisionFact => ({
    kind: 'update', id: update.id, completed: update.completed,
    ...(update.text === undefined ? {} : { text: update.text }),
    ...(update.updates === undefined ? {} : { updates: update.updates }),
    ...(update.context === undefined ? {} : { context: update.context }),
    ...(update.next_action === undefined ? {} : { next_action: update.next_action }),
    ...(update.repo === undefined ? {} : { repo: update.repo }),
  })),
  ...(updates?.additions ?? []).map((addition): TaskDecisionFact => ({
    kind: 'addition', id: addition.id, section: addition.section, completed: addition.completed, text: addition.text,
    ...(addition.updates === undefined ? {} : { updates: addition.updates }),
    ...(addition.context === undefined ? {} : { context: addition.context }),
    ...(addition.next_action === undefined ? {} : { next_action: addition.next_action }),
    ...(addition.follow_up_of === undefined ? {} : { follow_up_of: addition.follow_up_of }),
    ...(addition.repo === undefined ? {} : { repo: addition.repo }),
  })),
]

export const journalStageConfiguration = async (): Promise<StageConfiguration> => {
  const systemPrompt = await loadTemplate('format-journal.system.md', { knownTags: JOURNAL_TAGS.join(', ') })
  return stageConfigurationForPrompt(systemPrompt)
}

export const stageConfigurationForPrompt = (systemPrompt: string): StageConfiguration => {
  const sourceDirectory = path.dirname(fileURLToPath(import.meta.url))
  const pipelineSources = PIPELINE_SOURCE_FILES
    .map((filename) => fs.readFileSync(path.join(sourceDirectory, filename)))
  const fingerprint = sha256(stableJson({
    systemPrompt,
    provider: 'anthropic',
    model: JOURNAL_STAGE_MODEL,
    maxTokens: MAX_TOKENS,
    timeoutMs: TIMEOUT_MS,
    maxRetries: 0,
    pipeline: PIPELINE_ID,
    pipelineSourceSha256: sha256(Buffer.concat(pipelineSources.flatMap((source) => [source, Buffer.from([0])]))),
  }))
  return { systemPrompt, fingerprint }
}

const identityFor = (identity: StageIdentity): string => sha256(stableJson({ version: JOURNAL_STAGE_VERSION, ...identity }))

const candidateIdForManifest = (manifest: StageManifest): string => {
  const identity: StageIdentity = {
    date: manifest.date,
    draftPath: manifest.draftPath,
    draftSha256: manifest.draftSha256,
    updatesPath: manifest.updatesPath,
    updatesBytesSha256: manifest.updatesBytesSha256,
    normalizedUpdatesSha256: manifest.normalizedUpdatesSha256,
    promptConfigFingerprint: manifest.promptConfigFingerprint,
    destinationPath: manifest.destinationPath,
  }
  return manifest.revision
    ? sha256(stableJson({
        version: JOURNAL_STAGE_VERSION,
        ...identity,
        revision: manifest.revision,
      }))
    : identityFor(identity)
}

const unifiedDiff = (sourcePath: string, destinationPath: string, source: string, destination: string): string => {
  const lines = (content: string): string[] => {
    if (!content) return []
    const result = content.split(/\r?\n/)
    if (result[result.length - 1] === '') result.pop()
    return result
  }
  const sourceLines = lines(source)
  const destinationLines = lines(destination)
  const range = (count: number): string => count ? `1,${count}` : '0,0'
  const output = [
    `--- a/${sourcePath}`,
    `+++ b/${destinationPath}`,
    `@@ -${range(sourceLines.length)} +${range(destinationLines.length)} @@`,
    ...sourceLines.map((line) => `-${line}`),
    ...destinationLines.map((line) => `+${line}`),
  ]
  if (sourceLines.length && !/(?:\r?\n)$/.test(source)) {
    output.splice(3 + sourceLines.length, 0, '\\ No newline at end of file')
  }
  if (destinationLines.length && !/(?:\r?\n)$/.test(destination)) {
    output.push('\\ No newline at end of file')
  }
  return `${output.join('\n')}\n`
}

const assertDirectoryNoSymlink = (directory: string): void => {
  const stat = fs.lstatSync(directory)
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`Refusing non-directory or symlink path: ${directory}`)
}

const ensureCacheDirectory = (projectRoot: string, create = true): string => {
  for (const relative of ['.cache', path.join('.cache', 'journal')]) {
    const full = path.join(projectRoot, relative)
    if (fs.existsSync(full)) assertDirectoryNoSymlink(full)
    else if (create) fs.mkdirSync(full)
    else throw new Error('No staged journal cache exists for this project.')
  }
  return path.join(projectRoot, '.cache', 'journal')
}

const failedAttemptPath = (cacheDir: string, candidateId: string): string =>
  path.join(cacheDir, `failed-${candidateId}.json`)

const assertNoFailedAttempt = (cacheDir: string, candidateId: string): void => {
  const markerPath = failedAttemptPath(cacheDir, candidateId)
  if (!fs.existsSync(markerPath)) return
  assertRegularFileNoSymlink(markerPath)
  if (fs.statSync(markerPath).size > 512) {
    throw new Error('A failed-attempt marker is oversized; refusing another model call.')
  }
  let marker: unknown
  try {
    marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'))
  } catch {
    throw new Error('A failed-attempt marker is unreadable; refusing another model call.')
  }
  const record = marker as Record<string, unknown> | null
  if (!record || typeof record !== 'object' || Array.isArray(record) ||
    Object.keys(record).some((key) => !['version', 'candidateId', 'attemptedAt'].includes(key)) ||
    record.version !== JOURNAL_STAGE_VERSION ||
    record.candidateId !== candidateId ||
    typeof record.attemptedAt !== 'string' || Number.isNaN(Date.parse(record.attemptedAt))
  ) throw new Error('A failed-attempt marker is invalid; refusing another model call.')
  throw new Error('A generation attempt for these exact inputs already failed; remediate the inputs before trying again.')
}

const journalDirectory = (projectRoot: string): string => {
  const content = path.join(projectRoot, 'content')
  const journal = path.join(content, 'journal')
  assertDirectoryNoSymlink(content)
  assertDirectoryNoSymlink(journal)
  return journal
}

const assertRegularFileNoSymlink = (filePath: string): void => {
  const stat = fs.lstatSync(filePath)
  if (stat.isSymbolicLink() || !stat.isFile()) throw new Error(`Refusing non-file or symlink path: ${filePath}`)
}

const projectFilePathNoSymlinks = (projectRoot: string, requestedPath: string, label = 'Task update'): string => {
  const root = path.resolve(projectRoot)
  const resolved = path.resolve(root, requestedPath)
  const relative = path.relative(root, resolved)
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`${label} path must be inside the project root.`)
  }
  const parts = relative.split(path.sep)
  let current = root
  for (const [index, part] of parts.entries()) {
    current = path.join(current, part)
    const stat = fs.lstatSync(current)
    if (stat.isSymbolicLink()) throw new Error(`Refusing symlink in ${label.toLowerCase()} path: ${current}`)
    const final = index === parts.length - 1
    if (final ? !stat.isFile() : !stat.isDirectory()) {
      throw new Error(`${label} path contains a non-${final ? 'file' : 'directory'} component: ${current}`)
    }
  }
  return resolved
}

const readUpdates = (
  date: string,
  projectRoot: string,
  requestedPath?: string,
): { updates?: TaskUpdatesFile; path: string | null; bytesSha256: string | null; normalizedSha256: string } => {
  if (!requestedPath) return {
    path: null,
    bytesSha256: null,
    normalizedSha256: normalizeUpdates(date, undefined),
  }
  const resolved = projectFilePathNoSymlinks(projectRoot, requestedPath)
  const realPath = fs.realpathSync(resolved)
  if (realPath !== resolved) throw new Error('Task update path changed during resolution.')
  const bytes = fs.readFileSync(realPath)
  const updates = parseTaskUpdates(bytes.toString('utf8'), date)
  return {
    updates,
    path: realPath,
    bytesSha256: sha256(bytes),
    normalizedSha256: normalizeUpdates(date, updates),
  }
}

const readManifest = (manifestPath: string): StageManifest => {
  assertRegularFileNoSymlink(manifestPath)
  let parsed: unknown
  try {
    parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  } catch {
    throw new Error('Staged manifest is unreadable or invalid JSON.')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Staged manifest is invalid.')
  const manifest = parsed as StageManifest
  const allowedManifestKeys = [
    'version', 'candidateId', 'date', 'draftPath', 'draftSha256', 'updatesPath',
    'updatesBytesSha256', 'normalizedUpdatesSha256', 'promptConfigFingerprint',
    'destinationPath', 'candidateSha256', 'generation', 'createdAt', 'revision',
  ]
  if (Object.keys(manifest).some((key) => !allowedManifestKeys.includes(key))) {
    throw new Error('Staged manifest contains unsupported fields.')
  }
  const generation = manifest.generation as StageManifest['generation'] & Record<string, unknown>
  if (!generation || typeof generation !== 'object' || Array.isArray(generation) ||
    Object.keys(generation).some((key) => !['modelCalls', 'inputTokens', 'outputTokens', 'durationMs'].includes(key))
  ) throw new Error('Staged generation metadata is invalid.')
  const revision = manifest.revision as StageManifest['revision'] & Record<string, unknown> | undefined
  if (revision !== undefined && (
    !revision || typeof revision !== 'object' || Array.isArray(revision) ||
    Object.keys(revision).some((key) => !['parentCandidateId', 'parentCandidateSha256', 'editsSha256'].includes(key)) ||
    !isHash(revision.parentCandidateId) || !isHash(revision.parentCandidateSha256) || !isHash(revision.editsSha256)
  )) throw new Error('Staged revision metadata is invalid.')
  if (
    manifest.version !== JOURNAL_STAGE_VERSION ||
    !isHash(manifest.candidateId) ||
    !isDate(manifest.date) ||
    !isHash(manifest.draftSha256) ||
    !isHash(manifest.normalizedUpdatesSha256) ||
    !isHash(manifest.promptConfigFingerprint) ||
    !isHash(manifest.candidateSha256) ||
    (manifest.updatesBytesSha256 !== null && !isHash(manifest.updatesBytesSha256)) ||
    (manifest.updatesPath !== null && (typeof manifest.updatesPath !== 'string' || !path.isAbsolute(manifest.updatesPath))) ||
    typeof manifest.draftPath !== 'string' ||
    typeof manifest.destinationPath !== 'string' ||
    manifest.generation?.modelCalls !== 1 ||
    typeof manifest.generation.durationMs !== 'number' || !Number.isFinite(manifest.generation.durationMs) || manifest.generation.durationMs < 0 ||
    (manifest.generation.inputTokens !== undefined && (typeof manifest.generation.inputTokens !== 'number' || !Number.isSafeInteger(manifest.generation.inputTokens) || manifest.generation.inputTokens < 0)) ||
    (manifest.generation.outputTokens !== undefined && (typeof manifest.generation.outputTokens !== 'number' || !Number.isSafeInteger(manifest.generation.outputTokens) || manifest.generation.outputTokens < 0)) ||
    typeof manifest.createdAt !== 'string' || Number.isNaN(Date.parse(manifest.createdAt))
  ) throw new Error('Staged manifest fields are invalid.')
  return manifest
}

const loadCachedCandidate = (
  cacheDir: string,
  candidateId: string,
  identity: StageIdentity,
  source: string,
): StageResult | null => {
  const manifestPath = path.join(cacheDir, `manifest-${candidateId}.json`)
  const candidatePath = path.join(cacheDir, `candidate-${candidateId}.md`)
  const hasManifest = fs.existsSync(manifestPath)
  const hasCandidate = fs.existsSync(candidatePath)
  if (!hasManifest && !hasCandidate) return null
  if (!hasManifest || !hasCandidate) throw new Error('Incomplete staged cache entry; refusing regeneration.')
  const manifest = readManifest(manifestPath)
  if (manifest.candidateId !== candidateId || identityFor(identity) !== candidateId) {
    throw new Error('Staged manifest does not match the current inputs.')
  }
  const manifestIdentity: StageIdentity = {
    date: manifest.date,
    draftPath: manifest.draftPath,
    draftSha256: manifest.draftSha256,
    updatesPath: manifest.updatesPath,
    updatesBytesSha256: manifest.updatesBytesSha256,
    normalizedUpdatesSha256: manifest.normalizedUpdatesSha256,
    promptConfigFingerprint: manifest.promptConfigFingerprint,
    destinationPath: manifest.destinationPath,
  }
  if (stableJson(identity) !== stableJson(manifestIdentity)) {
    throw new Error('Staged manifest identity fields do not match the current inputs.')
  }
  assertRegularFileNoSymlink(candidatePath)
  const candidate = fs.readFileSync(candidatePath, 'utf8')
  if (sha256(candidate) !== manifest.candidateSha256) throw new Error('Staged candidate content hash is invalid.')
  return {
    manifest,
    candidate,
    preview: unifiedDiff(identity.draftPath, identity.destinationPath, source, candidate),
    cacheHit: true,
    modelCallsThisRun: 0,
  }
}

const writeExclusive = (filePath: string, content: string): void => {
  const temporary = `${filePath}.${randomUUID()}.tmp`
  try {
    fs.writeFileSync(temporary, content, { encoding: 'utf8', flag: 'wx' })
    fs.linkSync(temporary, filePath)
  } finally {
    try { fs.unlinkSync(temporary) } catch { /* temporary file may not have been created */ }
  }
}

export const stageJournal = async (dependencies: StageDependencies): Promise<StageResult> => {
  assertJournalBacklogTransactionClear(dependencies.projectRoot)
  const { projectRoot: requestedRoot, date, configuration, generate, now = () => new Date() } = dependencies
  if (!isDate(date)) throw new Error(`Invalid journal date: ${date}`)
  if (stageConfigurationForPrompt(configuration.systemPrompt).fingerprint !== configuration.fingerprint) {
    throw new Error('Stage prompt/configuration fingerprint is invalid.')
  }
  const projectRoot = fs.realpathSync(path.resolve(requestedRoot))
  const journalDir = journalDirectory(projectRoot)
  const draftPath = path.join(journalDir, `${date}.draft.md`)
  const destinationPath = path.join(journalDir, `${date}.md`)
  assertRegularFileNoSymlink(draftPath)
  if (fs.existsSync(destinationPath)) throw new Error(`Published journal already exists: ${destinationPath}`)
  const draftBytes = fs.readFileSync(draftPath)
  const rawDraft = draftBytes.toString('utf8')
  const draftSha256 = sha256(draftBytes)
  if (dependencies.expectSourceHash !== undefined && !isHash(dependencies.expectSourceHash)) {
    throw new Error('--expect-source-hash must be a 64-character lowercase SHA-256 hash.')
  }
  if (dependencies.expectSourceHash !== undefined && dependencies.expectSourceHash !== draftSha256) {
    throw new Error('Source draft hash does not match --expect-source-hash; no candidate was reused or generated.')
  }
  const updateInput = readUpdates(date, projectRoot, dependencies.taskUpdatesPath)
  const prepared = prepareJournal(rawDraft, date, updateInput.updates)
  const identity: StageIdentity = {
    date,
    draftPath: path.relative(projectRoot, draftPath),
    draftSha256,
    updatesPath: updateInput.path,
    updatesBytesSha256: updateInput.bytesSha256,
    normalizedUpdatesSha256: updateInput.normalizedSha256,
    promptConfigFingerprint: configuration.fingerprint,
    destinationPath: path.relative(projectRoot, destinationPath),
  }
  const candidateId = identityFor(identity)
  const taskDecisionFacts = taskDecisionFactsFor(updateInput.updates)
  const cacheDir = ensureCacheDirectory(projectRoot)
  const cached = loadCachedCandidate(cacheDir, candidateId, identity, rawDraft)
  if (cached) return { ...cached, taskDecisionFacts }
  assertNoFailedAttempt(cacheDir, candidateId)

  const lockPath = path.join(cacheDir, `lock-${candidateId}`)
  let lockFd: number
  try {
    lockFd = fs.openSync(lockPath, 'wx', 0o600)
    fs.writeSync(lockFd, JSON.stringify({ pid: process.pid, startedAt: now().toISOString() }))
    fs.closeSync(lockFd)
  } catch {
    throw new Error('A stage operation for these exact inputs is already running or left a lock; refusing another model call.')
  }
  try {
    const racedCache = loadCachedCandidate(cacheDir, candidateId, identity, rawDraft)
    if (racedCache) return { ...racedCache, taskDecisionFacts }
    assertNoFailedAttempt(cacheDir, candidateId)
    const markerPath = failedAttemptPath(cacheDir, candidateId)
    writeExclusive(markerPath, `${JSON.stringify({
      version: JOURNAL_STAGE_VERSION,
      candidateId,
      attemptedAt: now().toISOString(),
    })}\n`)
    const startedAt = Date.now()
    const result = await generate({ systemPrompt: configuration.systemPrompt, draftBody: prepared.generationInput })
    const durationMs = Math.max(0, Date.now() - startedAt)
    const unwrapped = renderJournalCandidate(prepared, result.journal)
    const candidate = wrapMarkdownContent(unwrapped).content
    const candidateSha256 = sha256(candidate)
    const manifest: StageManifest = {
      version: JOURNAL_STAGE_VERSION,
      candidateId,
      ...identity,
      candidateSha256,
      generation: {
        modelCalls: 1,
        ...(result.usage?.inputTokens === undefined ? {} : { inputTokens: result.usage.inputTokens }),
        ...(result.usage?.outputTokens === undefined ? {} : { outputTokens: result.usage.outputTokens }),
        durationMs,
      },
      createdAt: now().toISOString(),
    }
    const candidatePath = path.join(cacheDir, `candidate-${candidateId}.md`)
    const manifestPath = path.join(cacheDir, `manifest-${candidateId}.json`)
    writeExclusive(candidatePath, candidate)
    try {
      writeExclusive(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
    } catch (error) {
      try { fs.unlinkSync(candidatePath) } catch { /* preserve the original staging failure */ }
      throw error
    }
    if (sha256(fs.readFileSync(draftPath)) !== draftSha256) throw new Error('Draft changed during staging; candidate is cached but stale.')
    try { fs.unlinkSync(markerPath) } catch { /* A cached candidate remains authoritative if cleanup fails. */ }
    return {
      manifest,
      candidate,
      preview: unifiedDiff(identity.draftPath, identity.destinationPath, rawDraft, candidate),
      cacheHit: false,
      modelCallsThisRun: 1,
      taskDecisionFacts,
    }
  } finally {
    try { fs.unlinkSync(lockPath) } catch { /* lock may already have been removed */ }
  }
}

const validateManifestIdentity = (manifest: StageManifest, candidateId: string): void => {
  const expectedDraftPath = `content/journal/${manifest.date}.draft.md`
  const expectedDestinationPath = `content/journal/${manifest.date}.md`
  if (manifest.draftPath !== expectedDraftPath || manifest.destinationPath !== expectedDestinationPath) {
    throw new Error('Manifest journal paths do not match the selected date.')
  }
  if (candidateIdForManifest(manifest) !== candidateId || manifest.candidateId !== candidateId) {
    throw new Error('Manifest identity or candidate ID is corrupt.')
  }
}

const publishUpdateInput = (manifest: StageManifest, projectRoot: string): { updates?: TaskUpdatesFile; path: string | null; bytesSha256: string | null; normalizedSha256: string } => {
  if (!manifest.updatesPath) {
    const normalizedSha256 = normalizeUpdates(manifest.date, undefined)
    if (manifest.updatesBytesSha256 !== null || manifest.normalizedUpdatesSha256 !== normalizedSha256) {
      throw new Error('Manifest task-update hashes are invalid.')
    }
    return { path: null, bytesSha256: null, normalizedSha256 }
  }
  const updatesPath = projectFilePathNoSymlinks(projectRoot, manifest.updatesPath)
  if (fs.realpathSync(updatesPath) !== manifest.updatesPath) throw new Error('Task update path changed since staging.')
  const bytes = fs.readFileSync(updatesPath)
  const bytesSha256 = sha256(bytes)
  if (bytesSha256 !== manifest.updatesBytesSha256) throw new Error('Task update file changed since staging.')
  const updates = parseTaskUpdates(bytes.toString('utf8'), manifest.date)
  const normalizedSha256 = normalizeUpdates(manifest.date, updates)
  if (normalizedSha256 !== manifest.normalizedUpdatesSha256) throw new Error('Normalized task updates changed since staging.')
  return { updates, path: manifest.updatesPath, bytesSha256, normalizedSha256 }
}

const stageIdentityFromManifest = (manifest: StageManifest): StageIdentity => ({
  date: manifest.date,
  draftPath: manifest.draftPath,
  draftSha256: manifest.draftSha256,
  updatesPath: manifest.updatesPath,
  updatesBytesSha256: manifest.updatesBytesSha256,
  normalizedUpdatesSha256: manifest.normalizedUpdatesSha256,
  promptConfigFingerprint: manifest.promptConfigFingerprint,
  destinationPath: manifest.destinationPath,
})

const sameStageIdentity = (left: StageManifest, right: StageManifest): boolean =>
  stableJson(stageIdentityFromManifest(left)) === stableJson(stageIdentityFromManifest(right))

const readCandidateArtifact = (cacheDir: string, candidateId: string): { manifest: StageManifest; candidate: string } => {
  const manifest = readManifest(path.join(cacheDir, `manifest-${candidateId}.json`))
  validateManifestIdentity(manifest, candidateId)
  assertRegularFileNoSymlink(path.join(cacheDir, `candidate-${candidateId}.md`))
  const candidate = fs.readFileSync(path.join(cacheDir, `candidate-${candidateId}.md`), 'utf8')
  if (sha256(candidate) !== manifest.candidateSha256) throw new Error('Staged candidate content hash is invalid.')
  return { manifest, candidate }
}

const assertRevisionParent = (cacheDir: string, manifest: StageManifest): void => {
  const seen = new Set([manifest.candidateId])
  let child = manifest
  while (child.revision) {
    const parentId = child.revision.parentCandidateId
    if (seen.has(parentId)) throw new Error('Revision parent linkage contains a cycle.')
    const parent = readCandidateArtifact(cacheDir, parentId)
    if (parent.manifest.candidateSha256 !== child.revision.parentCandidateSha256 ||
      !sameStageIdentity(parent.manifest, child)
    ) throw new Error('Revision parent linkage is invalid or no longer matches this candidate.')
    seen.add(parentId)
    child = parent.manifest
  }
}

const assertCurrentSourceIdentity = (
  manifest: StageManifest,
  projectRoot: string,
  promptConfigFingerprint: string,
): { rawDraft: string; updates?: TaskUpdatesFile } => {
  if (manifest.promptConfigFingerprint !== promptConfigFingerprint) {
    throw new Error('Journal prompt/template/provider configuration changed since staging.')
  }
  const { draftPath, finalPath } = ensureJournalFilePath(projectRoot, manifest.date)
  if (manifest.draftPath !== path.relative(projectRoot, draftPath) ||
    manifest.destinationPath !== path.relative(projectRoot, finalPath)) {
    throw new Error('Manifest journal paths do not match the selected date.')
  }
  if (fs.existsSync(finalPath)) throw new Error(`Published journal already exists: ${finalPath}`)
  assertRegularFileNoSymlink(draftPath)
  const draftBytes = fs.readFileSync(draftPath)
  if (sha256(draftBytes) !== manifest.draftSha256) throw new Error('Draft changed since staging.')
  const updates = publishUpdateInput(manifest, projectRoot)
  const rawDraft = draftBytes.toString('utf8')
  prepareJournal(rawDraft, manifest.date, updates.updates)
  return { rawDraft, updates: updates.updates }
}

const parseRevisionEdits = (bytes: Buffer): { summary: string } => {
  let value: unknown
  try { value = JSON.parse(bytes.toString('utf8')) } catch { throw new Error('Revision edits must be valid JSON.') }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Revision edits must be an object containing only summary.')
  }
  const edits = value as Record<string, unknown>
  if (Object.keys(edits).length !== 1 || Object.keys(edits)[0] !== 'summary' ||
    typeof edits.summary !== 'string' || !edits.summary.trim() || /[\r\n]/.test(edits.summary)
  ) throw new Error('Revision edits must contain only a non-empty, single-line summary string.')
  return { summary: edits.summary }
}

const summaryFromCandidate = (candidate: string): string => {
  const frontmatter = candidate.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)
  if (!frontmatter) throw new Error('Candidate has malformed journal frontmatter.')
  const lines = frontmatter[1].match(/^summary:\s*(.*)$/gm) ?? []
  if (lines.length !== 1) throw new Error('Candidate must contain exactly one summary field to revise.')
  try {
    const parsed: unknown = JSON.parse(lines[0].replace(/^summary:\s*/, ''))
    if (typeof parsed !== 'string') throw new Error()
    return parsed
  } catch {
    throw new Error('Candidate summary is not a supported quoted string.')
  }
}

const replaceCandidateSummary = (candidate: string, summary: string): string => {
  const frontmatter = candidate.match(/^(---\r?\n)([\s\S]*?)(\r?\n---(?:\r?\n|$))/)
  if (!frontmatter) throw new Error('Candidate has malformed journal frontmatter.')
  const lines = frontmatter[2].match(/^summary:\s*.*$/gm) ?? []
  if (lines.length !== 1) throw new Error('Candidate must contain exactly one summary field to revise.')
  const updated = frontmatter[2].replace(/^summary:\s*.*$/m, `summary: ${JSON.stringify(summary)}`)
  return `${frontmatter[1]}${updated}${frontmatter[3]}${candidate.slice(frontmatter[0].length)}`
}

const summaryRevisionDiff = (sourcePath: string, destinationPath: string, source: string, destination: string): string => {
  const frontmatter = source.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)
  const summaryLine = frontmatter?.[1].split(/\r?\n/).findIndex((line) => /^summary:\s*/.test(line)) ?? -1
  if (summaryLine < 0) throw new Error('Candidate must contain a summary field to show a revision diff.')
  const lineNumber = summaryLine + 2
  return [
    `--- a/${sourcePath}`,
    `+++ b/${destinationPath}`,
    `@@ -${lineNumber} +${lineNumber} @@`,
    `-summary: ${JSON.stringify(summaryFromCandidate(source))}`,
    `+summary: ${JSON.stringify(summaryFromCandidate(destination))}`,
    '',
  ].join('\n')
}

export const reviseStagedJournal = (dependencies: {
  projectRoot: string
  candidateId: string
  editsPath: string
  configuration: StageConfiguration
  now?: () => Date
}): RevisionResult => {
  const { projectRoot: requestedRoot, candidateId, editsPath, configuration, now = () => new Date() } = dependencies
  if (!isHash(candidateId)) throw new Error('Candidate ID must be a 64-character lowercase SHA-256 hash.')
  if (stageConfigurationForPrompt(configuration.systemPrompt).fingerprint !== configuration.fingerprint) {
    throw new Error('Revision prompt/configuration fingerprint is invalid.')
  }
  const projectRoot = fs.realpathSync(path.resolve(requestedRoot))
  const cacheDir = ensureCacheDirectory(projectRoot, false)
  const parent = readCandidateArtifact(cacheDir, candidateId)
  assertRevisionParent(cacheDir, parent.manifest)
  const source = assertCurrentSourceIdentity(parent.manifest, projectRoot, configuration.fingerprint)
  const editsResolved = projectFilePathNoSymlinks(projectRoot, editsPath, 'Revision edits')
  const editsPathReal = fs.realpathSync(editsResolved)
  if (editsPathReal !== editsResolved) throw new Error('Revision edits path changed during resolution.')
  const editsBytes = fs.readFileSync(editsPathReal)
  const edits = parseRevisionEdits(editsBytes)
  const previousSummary = summaryFromCandidate(parent.candidate)
  if (edits.summary === previousSummary) throw new Error('Revision summary is unchanged; no new candidate was created.')
  const { body } = splitJournal(parent.candidate)
  const prepared = prepareJournal(source.rawDraft, parent.manifest.date, source.updates)
  validateTaskNarrative(edits.summary, body, prepared.tasks)
  const candidate = replaceCandidateSummary(parent.candidate, edits.summary)
  const revision = {
    parentCandidateId: parent.manifest.candidateId,
    parentCandidateSha256: parent.manifest.candidateSha256,
    editsSha256: sha256(editsBytes),
  }
  const manifestBase = {
    ...stageIdentityFromManifest(parent.manifest),
    candidateSha256: sha256(candidate),
    generation: parent.manifest.generation,
    createdAt: now().toISOString(),
    revision,
  }
  const candidateIdForRevision = sha256(stableJson({ version: JOURNAL_STAGE_VERSION, ...stageIdentityFromManifest(parent.manifest), revision }))
  const manifest: StageManifest = {
    version: JOURNAL_STAGE_VERSION,
    candidateId: candidateIdForRevision,
    ...manifestBase,
  }
  const manifestPath = path.join(cacheDir, `manifest-${candidateIdForRevision}.json`)
  const candidatePath = path.join(cacheDir, `candidate-${candidateIdForRevision}.md`)
  assertCurrentSourceIdentity(parent.manifest, projectRoot, configuration.fingerprint)
  if (fs.existsSync(manifestPath) || fs.existsSync(candidatePath)) {
    if (!fs.existsSync(manifestPath) || !fs.existsSync(candidatePath)) throw new Error('Incomplete staged revision cache entry.')
    const cached = readCandidateArtifact(cacheDir, candidateIdForRevision)
    if (stableJson(cached.manifest.revision) !== stableJson(revision) || cached.candidate !== candidate) {
      throw new Error('Staged revision cache entry does not match the requested edits.')
    }
    return {
      manifest: cached.manifest,
      candidate: cached.candidate,
      preview: summaryRevisionDiff(`.cache/journal/candidate-${candidateId}.md`, `.cache/journal/candidate-${candidateIdForRevision}.md`, parent.candidate, cached.candidate),
      cacheHit: true,
      modelCallsThisRun: 0,
      parentCandidateId: candidateId,
      previousSummary,
      summary: edits.summary,
    }
  }
  writeExclusive(candidatePath, candidate)
  try {
    writeExclusive(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
  } catch (error) {
    try { fs.unlinkSync(candidatePath) } catch { /* preserve the original revision failure */ }
    throw error
  }
  return {
    manifest,
    candidate,
    preview: summaryRevisionDiff(`.cache/journal/candidate-${candidateId}.md`, `.cache/journal/candidate-${candidateIdForRevision}.md`, parent.candidate, candidate),
    cacheHit: false,
    modelCallsThisRun: 0,
    parentCandidateId: candidateId,
    previousSummary,
    summary: edits.summary,
  }
}

const ensureJournalFilePath = (projectRoot: string, date: string): { journalDir: string; draftPath: string; finalPath: string } => {
  const journalDir = journalDirectory(projectRoot)
  const draftPath = path.join(journalDir, `${date}.draft.md`)
  const finalPath = path.join(journalDir, `${date}.md`)
  if (path.relative(projectRoot, finalPath).startsWith('..')) throw new Error('Destination is outside the project root.')
  return { journalDir, draftPath, finalPath }
}

export const publishStagedJournal = (dependencies: PublishDependencies): PublishResult => {
  const { projectRoot: requestedRoot, candidateId, approveHash, configuration, beforeCommit } = dependencies
  if (!/^[a-f0-9]{64}$/.test(candidateId)) throw new Error('Candidate ID must be a 64-character lowercase SHA-256 hash.')
  if (!isHash(approveHash)) throw new Error('Approval hash must be a 64-character lowercase SHA-256 hash.')
  if (stageConfigurationForPrompt(configuration.systemPrompt).fingerprint !== configuration.fingerprint) {
    throw new Error('Publish prompt/configuration fingerprint is invalid.')
  }
  const projectRoot = fs.realpathSync(path.resolve(requestedRoot))
  const cacheDir = ensureCacheDirectory(projectRoot, false)
  const manifestPath = path.join(cacheDir, `manifest-${candidateId}.json`)
  const candidatePath = path.join(cacheDir, `candidate-${candidateId}.md`)
  const manifest = readManifest(manifestPath)
  validateManifestIdentity(manifest, candidateId)
  assertRevisionParent(cacheDir, manifest)
  if (manifest.promptConfigFingerprint !== configuration.fingerprint) {
    throw new Error('Journal prompt/template/provider configuration changed since staging.')
  }
  assertRegularFileNoSymlink(candidatePath)
  const candidate = fs.readFileSync(candidatePath, 'utf8')
  const candidateSha256 = sha256(candidate)
  if (candidateSha256 !== manifest.candidateSha256) throw new Error('Candidate artifact hash does not match its manifest.')
  if (candidateSha256 !== approveHash) throw new Error('Approval hash does not match the staged candidate bytes.')

  const { journalDir, draftPath, finalPath } = ensureJournalFilePath(projectRoot, manifest.date)
  if (fs.existsSync(finalPath)) throw new Error(`Published journal already exists: ${finalPath}`)
  assertRegularFileNoSymlink(draftPath)
  const updateInput = publishUpdateInput(manifest, projectRoot)
  const originalDraftBytes = fs.readFileSync(draftPath)
  const originalDraft = originalDraftBytes.toString('utf8')
  if (sha256(originalDraftBytes) !== manifest.draftSha256) throw new Error('Draft changed since staging.')
  prepareJournal(originalDraft, manifest.date, updateInput.updates)

  const temporaryPath = path.join(journalDir, `.${manifest.date}.${randomUUID()}.publish.tmp`)
  try {
    fs.writeFileSync(temporaryPath, candidate, { encoding: 'utf8', flag: 'wx' })
    beforeCommit?.()
    publishUpdateInput(manifest, projectRoot)
    assertRegularFileNoSymlink(draftPath)
    if (sha256(fs.readFileSync(draftPath)) !== manifest.draftSha256) throw new Error('Draft changed during publication.')
    fs.linkSync(temporaryPath, finalPath)
  } catch (error) {
    try { fs.unlinkSync(temporaryPath) } catch { /* temporary file may not exist */ }
    throw error
  }
  try { fs.unlinkSync(temporaryPath) } catch { /* publication already succeeded */ }
  let draftRemoved = false
  try {
    if (sha256(fs.readFileSync(draftPath)) === manifest.draftSha256) {
      fs.unlinkSync(draftPath)
      draftRemoved = true
    }
  } catch { /* publication succeeded; leave an unavailable or changed source draft intact */ }
  return { publishedPath: finalPath, draftRemoved }
}

export const journalStageInternals = { sha256, normalizeUpdates, identityFor, readUpdates, pipelineSourceFiles: PIPELINE_SOURCE_FILES }
