import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'

const packageJson = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as {
  scripts: Record<string, string>
}
const readme = await readFile(new URL('../README.md', import.meta.url), 'utf8')
const startCommand = await readFile(new URL('../.opencode/commands/journal/start.md', import.meta.url), 'utf8')

test('journal preview package entry is read-only and has no env-file loader', () => {
  assert.equal(packageJson.scripts['journal:preview'], 'node --experimental-strip-types src/journal-preview.ts')
  assert.doesNotMatch(packageJson.scripts['journal:preview'], /--env-file/)
})

test('morning workflow docs cover bounded packet and exact detail/ticket selectors', () => {
  assert.match(readme, /journal:prepare --morning/)
  assert.match(readme, /--limit 1\.\.25/)
  assert.match(readme, /--detail CANDIDATE_ID/)
  assert.match(readme, /pr~OWNER~REPO~NUMBER/)
  assert.match(readme, /--tickets-only --ticket KEY/)
  assert.match(readme, /candidate\s+summaries are bounded\/truncated/i)
})

test('journal start command is preview-gated and avoids automatic carry-forward', () => {
  assert.match(startCommand, /yarn --cwd \/Users\/jt\.houk\/code\/jt\.houk\.space journal:prepare --morning/)
  assert.match(startCommand, /Do not call `journal:brief`/)
  assert.doesNotMatch(startCommand, /`yarn[^`]*journal:brief/)
  assert.match(startCommand, /source\.taskId/)
  assert.match(startCommand, /metadata-only\s+reconciliation/i)
  assert.match(startCommand, /journal:preview --section/)
  assert.match(startCommand, /--confirm --at ISO --approve-hash HASH/)
  assert.match(startCommand, /separate explicit confirmation/)
  assert.match(startCommand, /never silently recompute\s+or apply stale/i)
  assert.doesNotMatch(startCommand, /automatically carries forward open tasks/i)
  assert.doesNotMatch(startCommand, /there is no selected-carry-only mode/i)
})
