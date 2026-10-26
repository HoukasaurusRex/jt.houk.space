import { spawnSync } from 'child_process'
import { existsSync } from 'fs'
import { pathToFileURL } from 'url'
import { resolve } from 'path'
import { parseFormatArguments } from './format-journal-core.ts'

export const wrapperPlan = (args: string[]): { date: string | null; wrapArgs: string[] } => {
  const { date } = parseFormatArguments(args)
  return { date, wrapArgs: date ? [`journal/${date}.md`] : [] }
}

const run = (command: string, args: string[]): number => {
  const result = spawnSync(command, args, { stdio: 'inherit' })
  return result.status ?? 1
}

export const runFormatterAndWrap = (
  args = process.argv.slice(2),
  execute: (command: string, args: string[]) => number = run,
): number => {
  let plan: ReturnType<typeof wrapperPlan>
  try {
    plan = wrapperPlan(args)
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Invalid arguments.')
    return 1
  }
  const formatExitCode = execute(process.execPath, [
    '--experimental-strip-types',
    'src/format-journal.ts',
    ...args,
  ])
  if (formatExitCode !== 0) return formatExitCode
  if (plan.date && !existsSync(`content/${plan.wrapArgs[0]}`)) return 1
  return execute('yarn', ['wrap:md', ...plan.wrapArgs])
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href
if (isMain) process.exitCode = runFormatterAndWrap()
