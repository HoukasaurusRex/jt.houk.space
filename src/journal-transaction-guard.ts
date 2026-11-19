import * as fs from 'node:fs'
import * as path from 'node:path'

export const journalBacklogTransactionMarkerPath = (root: string): string =>
  path.join(path.resolve(root), '.opencode', 'journal', 'backlog.json.transaction.json')

export const assertJournalBacklogTransactionClear = (projectRoot: string): void => {
  const root = path.resolve(projectRoot)
  const rootStat = fs.lstatSync(root)
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw new Error(`Refusing non-directory or symlink project root: ${root}`)
  const marker = journalBacklogTransactionMarkerPath(root)
  try {
    const stat = fs.lstatSync(marker)
    if (stat.isSymbolicLink() || !stat.isFile()) throw new Error(`Refusing non-file or symlink transaction marker: ${marker}`)
    throw new Error(`An interrupted journal backlog transaction requires recovery. Read ${path.relative(root, marker)} for exact source, destination, and rollback paths; do not retry or treat missing data as empty.`)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
}
