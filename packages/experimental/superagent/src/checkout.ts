/** Gives a worker its own Git worktree and brings over the ignored files a fresh checkout lacks. */

import { constants } from 'node:fs'
import { copyFile, cp, lstat, realpath, rm } from 'node:fs/promises'
import { dirname, join, relative, sep } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { HarnessError } from '@deepseek-ai/dsh-error'
import type WorktreeService from '@deepseek-ai/dsh-experimental-worktree'
import type { SubprocessCollectedOutputs, SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import type WorkingDirectoryService from '@deepseek-ai/dsh-working-directory'
import type { TaskCheckout } from './types.ts'

/** Bounds of the files carried into a checkout. */
export interface CarryConfig {
  /** Whether ignored files of the project directory are copied at all. */
  carryIgnoredFiles: boolean
  /** Largest ignored file copied in full where the filesystem cannot share its blocks. */
  maxCopiedFileBytes: number
}

/** A worker's checkout and how it differs from the project directory. */
export interface PreparedCheckout {
  readonly checkout: TaskCheckout
  /** Project directory the checkout corresponds to. */
  readonly directory: string
  /** Changed or untracked paths of the project directory that no commit contains. */
  readonly uncommitted: number
  /** Ignored paths copied into the checkout, relative to it. */
  readonly carried: readonly string[]
  /** Ignored paths the checkout lacks, relative to the project directory. */
  readonly omitted: readonly string[]
}

/** A project directory with the Host services that can create checkouts of it. */
export interface CheckoutSource {
  readonly directory: string
  readonly worktrees: WorktreeService
  readonly subprocess: SubprocessRuntime
  readonly workingDirectory: WorkingDirectoryService
}

/**
 * Find the optional services a checkout needs.
 * @param ctx - Host context.
 * @param directory - project directory, if the conversation has one.
 * @returns the source of checkouts, or undefined when the directory or a service is missing.
 */
export function checkoutSource(ctx: Context, directory: string | undefined): CheckoutSource | undefined {
  const worktrees = ctx.get('worktrees')
  const subprocess = ctx.get('subprocess')
  const workingDirectory = ctx.get('workingDirectory')
  if (directory === undefined || worktrees === undefined || subprocess === undefined || workingDirectory === undefined) return undefined
  return { directory, worktrees, subprocess, workingDirectory }
}

/** The checkout, or why the project cannot provide one. */
export type CheckoutResult =
  | { readonly prepared: PreparedCheckout }
  | { readonly refused: string }

/** Most bytes read from one command; of a longer list only the end is used. */
const OUTPUT_MAX_BYTES = 4 * 1024 * 1024

/** Repository selectors and command-line configuration of the Host's own environment must not reach these commands. */
const GIT_ENV: NodeJS.ProcessEnv = {
  GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_COMMON_DIR: undefined, GIT_INDEX_FILE: undefined, GIT_PREFIX: undefined,
  GIT_CONFIG_PARAMETERS: undefined, GIT_CONFIG_COUNT: undefined, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0',
}

/** Run one command. @returns whether it succeeded, which it cannot when the program is missing, and its output. */
async function run(
  { subprocess }: CheckoutSource, cwd: string, [program, ...args]: readonly [string, ...string[]], signal: AbortSignal,
): Promise<{ ok: boolean; text: string }> {
  let executable: string
  try {
    executable = await subprocess.resolveExecutable(program, undefined, signal)
  } catch {
    // The program is not installed; the caller works without its result.
    signal.throwIfAborted()
    return { ok: false, text: '' }
  }
  const child = subprocess.spawn({
    argv: [executable, ...args],
    cwd,
    env: GIT_ENV,
    signal,
    graceMs: 1000,
    stdio: { stdin: 'ignore', stdout: { maxBytes: OUTPUT_MAX_BYTES }, stderr: { maxBytes: 1024 } },
  })
  const { exitCode } = await child.done
  signal.throwIfAborted()
  // The spawn request above collects both streams.
  const { text, lossy } = (child.collected as Required<SubprocessCollectedOutputs>).stdout.readFrom(0)
  // An oversized list keeps its end, so its first path can be cut.
  return { ok: exitCode === 0, text: lossy ? text.slice(text.indexOf('\0') + 1) : text }
}

/**
 * Run one Git command that changes no branch, index, or file. A repository's own configuration can name a monitor
 * program, which these commands never start.
 * @param source - services that run it.
 * @param cwd - directory it runs in.
 * @param args - Git arguments.
 * @param signal - cancellation.
 * @returns whether it succeeded and its output, also after a failure.
 */
export function git(
  source: CheckoutSource, cwd: string, args: readonly string[], signal: AbortSignal,
): Promise<{ ok: boolean; text: string }> {
  return run(source, cwd, ['git', '-c', 'core.fsmonitor=false', ...args], signal)
}

/**
 * Split a list Git terminated with NUL characters.
 * @param output - command result.
 * @returns the complete paths, without the separator Git appends to a directory.
 */
export function gitPaths(output: { readonly text: string }): string[] {
  return output.text.split('\0').slice(0, -1).map(path => (path.endsWith('/') ? path.slice(0, -1) : path))
}

const contains = (parent: string, child: string): boolean => child === parent || child.startsWith(`${parent}/`)

/**
 * Report why a directory cannot have worktrees.
 * @param source - project directory and services.
 * @param signal - cancellation of the inspection.
 * @returns the reason, or undefined when its latest commit contains the directory.
 */
export async function checkoutRefusal(source: CheckoutSource, signal: AbortSignal): Promise<string | undefined> {
  if (!(await git(source, source.directory, ['rev-parse', '--is-inside-work-tree'], signal)).ok) return 'Git finds no repository in the project directory'
  // A directory nobody committed would be missing from the checkout.
  if (!(await git(source, source.directory, ['rev-parse', '--verify', '--quiet', 'HEAD:./'], signal)).ok) return 'no Git commit contains the project directory yet'
  return undefined
}

/**
 * Copy a directory whose files share their blocks with the original. The platform's own command does this many times
 * faster than one Node call per file.
 */
function cloneCommand(source: string, target: string): readonly [string, ...string[]] {
  /* v8 ignore next -- each platform's test run takes one side. */
  return process.platform === 'darwin' ? ['/bin/cp', '-cRp', source, target] : ['cp', '-a', '--reflink=always', '--', source, target]
}

/** Whether files of a new checkout can share blocks, tried with the link file Git puts into it. */
async function sharesBlocks(checkout: string): Promise<boolean> {
  const probe = `${checkout}.probe`
  try {
    await copyFile(join(checkout, '.git'), probe, constants.COPYFILE_FICLONE_FORCE)
    return true
  } catch {
    // The filesystem or platform has no such copy.
    return false
  } finally {
    await rm(probe, { force: true })
  }
}

/** Whether the checkout has the directory for a path but not the path itself. */
async function vacant(target: string): Promise<boolean> {
  const parent = dirname(target)
  // A link in the checkout could lead outside it.
  if (await realpath(parent).catch(() => undefined) !== parent) return false
  return await lstat(target).catch(() => undefined) === undefined
}

/** Copy one ignored path into the checkout. @returns whether the checkout now has it. */
async function carry(
  source: CheckoutSource, path: string, target: string, cloning: boolean, maxBytes: number, signal: AbortSignal,
): Promise<boolean> {
  if (!await vacant(target)) return false
  const original = join(source.directory, path)
  let copied = false
  try {
    const stat = await lstat(original)
    if (stat.isDirectory()) copied = cloning && (await run(source, source.directory, cloneCommand(original, target), signal)).ok
    else if (cloning || stat.size <= maxBytes) {
      await cp(original, target, { verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE })
      copied = true
    }
  } catch {
    // The path changed meanwhile or cannot be read; the worker is told that it is missing.
    signal.throwIfAborted()
  }
  if (!copied) await rm(target, { recursive: true, force: true })
  return copied
}

async function carryIgnored(
  source: CheckoutSource, checkout: string, cloning: boolean, config: CarryConfig, signal: AbortSignal,
): Promise<{ carried: string[]; omitted: string[] }> {
  const ignored = gitPaths(await git(source, source.directory, ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'], signal))
  // The checkouts themselves are ignored files of the project directory.
  const pool = relative(source.directory, dirname(checkout)).split(sep).join('/')
  const carried: string[] = []
  const omitted: string[] = []
  for (const path of ignored) {
    signal.throwIfAborted()
    if (contains(path, pool) || contains(pool, path)) continue
    const copied = config.carryIgnoredFiles && await carry(source, path, join(checkout, path), cloning, config.maxCopiedFileBytes, signal)
    if (copied) carried.push(path)
    else omitted.push(path)
  }
  if (carried.length === 0) return { carried, omitted }
  // An ignore rule that is not committed does not apply in the checkout, where the file could then be committed.
  const exposed = gitPaths(await git(source, checkout, ['ls-files', '--others', '--exclude-standard', '--directory', '-z'], signal))
  const kept: string[] = []
  for (const path of carried) {
    if (exposed.some(found => contains(path, found) || contains(found, path))) {
      await rm(join(checkout, path), { recursive: true, force: true })
      omitted.push(path)
    } else kept.push(path)
  }
  return { carried: kept, omitted }
}

/**
 * Create a branch and checkout for a worker, move its Session there, and carry the project's ignored files over.
 * @param source - project directory and services, already accepted by {@link checkoutRefusal}.
 * @param worker - Agent whose Session works in the project directory.
 * @param branch - new branch name.
 * @param config - bounds of the carried files.
 * @param signal - cancellation; a cancelled preparation can leave the branch and checkout behind.
 * @returns the checkout, or why it could not be created, in which case the Session stays where it is.
 */
export async function prepareCheckout(
  source: CheckoutSource, worker: Agent, branch: string, config: CarryConfig, signal: AbortSignal,
): Promise<CheckoutResult> {
  const prefix = (await git(source, source.directory, ['rev-parse', '--show-prefix'], signal)).text.trimEnd()
  let created
  try {
    created = await source.worktrees.create(worker, { name: branch }, signal)
  } catch (error) {
    signal.throwIfAborted()
    // Coded failures of Git, the sandbox, or the filesystem leave the project directory usable.
    if (error instanceof HarnessError) return { refused: error.message }
    throw error
  }
  // A project below the repository root keeps its place in the checkout.
  const path = prefix === '' ? created.path : await source.workingDirectory.set(worker, join(created.path, prefix), signal)
  const status = await git(source, source.directory, ['status', '--porcelain=v1', '-z', '--no-renames', '--', '.'], signal)
  return {
    prepared: {
      directory: source.directory,
      checkout: { path, branch: created.branch, baseCommit: created.baseCommit },
      uncommitted: gitPaths(status).length,
      ...await carryIgnored(source, path, await sharesBlocks(created.path), config, signal),
    },
  }
}
