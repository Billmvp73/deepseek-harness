/** Checks what the branches of finished tasks contain and whether they would merge. */

import { git, gitPaths, type CheckoutSource } from './checkout.ts'
import type { TaskCheckout, TaskRecord } from './types.ts'

/** A task with its own branch. */
export type BranchTask = TaskRecord & { readonly checkout: TaskCheckout }

/** Another open branch and the files in which it conflicts. */
export interface BranchConflict {
  readonly task: BranchTask
  readonly files: readonly string[]
}

/** What Git says about the work of one task. */
export interface BranchCheck {
  /** Branch checked out in the project directory, or `HEAD` without one. */
  readonly target: string
  /** The task's own branch; absent for a task that changed the project directory. */
  readonly own?: {
    readonly commits: number
    /** Paths of its worktree that no commit contains. */
    readonly uncommitted: number
    /** Files that would conflict with `target`; absent when Git could not tell. */
    readonly conflicts?: readonly string[]
  }
  /** Unmerged branches of other tasks that conflict with the task's branch, or with `target` when it has none. */
  readonly others: readonly BranchConflict[]
}

/** Merge two commits without touching a checkout. @returns the conflicting files, or undefined when Git cannot tell. */
async function conflictingFiles(source: CheckoutSource, ours: string, theirs: string, signal: AbortSignal): Promise<string[] | undefined> {
  const merge = await git(source, source.directory, ['merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', ours, theirs], signal)
  if (merge.ok) return []
  // A conflict fails with the written tree first and the conflicting paths after it; an older Git prints neither.
  const files = [...new Set(gitPaths(merge).slice(1))]
  return files.length === 0 ? undefined : files
}

/**
 * Check a task's work against the project directory's current commit and the open branches of other tasks.
 * @param source - project directory and services.
 * @param task - task to check.
 * @param others - other tasks with their own branches.
 * @param signal - cancellation.
 * @returns the findings, or undefined when the project directory has no commit to compare with.
 */
export async function checkBranches(
  source: CheckoutSource, task: TaskRecord, others: readonly BranchTask[], signal: AbortSignal,
): Promise<BranchCheck | undefined> {
  const { directory } = source
  const head = await git(source, directory, ['rev-parse', '--abbrev-ref', 'HEAD'], signal)
  if (!head.ok) return undefined
  const { checkout } = task
  const ours = checkout?.branch ?? 'HEAD'
  const found: BranchConflict[] = []
  for (const other of others) {
    const { branch } = other.checkout
    // A merged branch no longer competes, and neither does one without commits.
    if ((await git(source, directory, ['merge-base', '--is-ancestor', branch, 'HEAD'], signal)).ok) continue
    const files = await conflictingFiles(source, ours, branch, signal)
    if (files !== undefined && files.length > 0) found.push({ task: other, files })
  }
  const target = head.text.trim()
  if (checkout === undefined) return { target, others: found }
  const conflicts = await conflictingFiles(source, 'HEAD', checkout.branch, signal)
  return {
    target,
    own: {
      commits: Number((await git(source, directory, ['rev-list', '--count', `${checkout.baseCommit}..${checkout.branch}`], signal)).text),
      uncommitted: gitPaths(await git(source, checkout.path, ['status', '--porcelain=v1', '-z', '--no-renames'], signal)).length,
      ...(conflicts === undefined ? {} : { conflicts }),
    },
    others: found,
  }
}
