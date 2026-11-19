import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { test } from 'node:test'
import { runJournalPreview } from './journal-preview.ts'

const captureOutput = (run: () => void): string => {
  let output = ''
  const originalLog = console.log
  console.log = (...values: unknown[]) => { output += `${values.join(' ')}\n` }
  try { run() } finally { console.log = originalLog }
  return output
}

test('journal:preview forwards task metadata and documents it for exact apply repetition', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'journal-preview-'))
  try {
    fs.mkdirSync(path.join(root, 'content', 'journal'), { recursive: true })
    const output = captureOutput(() => runJournalPreview([
      '--section', 'Projects',
      '--task-metadata', '[{"ticket":"XEO-8","pr_author":"octocat"}]',
      'Ship XEO-8 [PR #8](https://github.com/acme/app/pull/8)',
    ], root, new Date('2026-10-22T15:04:05.000Z')))

    assert.match(output, /Ship XEO-8 PR #8/)
    assert.doesNotMatch(output.match(/^\+?- \[ \] Ship.*$/m)?.[0] ?? '', /https:\/\//)
    assert.match(output, /jira_url: "https:\/\/lightspeedhq\.atlassian\.net\/browse\/XEO-8"/)
    assert.match(output, /pr_url: "https:\/\/github\.com\/acme\/app\/pull\/8"/)
    assert.match(output, /pr_author: "octocat"/)
    assert.match(output, /repeat the same .*--task-metadata/)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('journal:preview help documents task metadata', () => {
  const output = captureOutput(() => runJournalPreview(['--help']))
  assert.match(output, /--task-metadata '<JSON array>'/)
  assert.match(output, /aligned one-to-one with task descriptions/)
})
