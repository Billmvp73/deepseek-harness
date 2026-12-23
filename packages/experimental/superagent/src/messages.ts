/** Model-visible text exchanged between a main conversation and its workers. */

import type { TurnEndReason } from '@deepseek-ai/dsh-session'
import type { BranchCheck } from './branch-check.ts'
import type { PreparedCheckout } from './checkout.ts'
import type { TaskRecord, TaskReport, TaskState } from './types.ts'

/**
 * Bound quoted text, keeping its end, where a reply states its outcome.
 * @param text - complete text.
 * @param maxChars - greatest length of the result.
 * @returns the text, or its final part after a mark that names the omission.
 */
export function boundTail(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  const mark = '[earlier text omitted]\n'
  return maxChars <= mark.length ? text.slice(-maxChars) : mark + text.slice(mark.length - maxChars)
}

function quotePerson(messages: readonly string[]): string {
  if (messages.length === 0) return ''
  const quoted = messages.map(text => `<person_message>\n${text}\n</person_message>`).join('\n')
  return `\n\nThe person's own words from the main conversation, quoted exactly. They may also mention other work, which is not yours:\n${quoted}`
}

/** Most ignored paths named to a worker. */
const NAMED_PATHS_MAX = 10

function nameList(paths: readonly string[]): string {
  const named = paths.slice(0, NAMED_PATHS_MAX).join(', ')
  return paths.length > NAMED_PATHS_MAX ? `${named}, and ${String(paths.length - NAMED_PATHS_MAX)} more` : named
}

/**
 * Tell a worker where it works and what it may change there.
 * @param task - its task.
 * @param prepared - its checkout, for a task that has one.
 * @returns one paragraph.
 */
export function workplaceText(task: TaskRecord, prepared: PreparedCheckout | undefined): string {
  if (prepared !== undefined) {
    const { checkout, directory, uncommitted, carried, omitted } = prepared
    return [
      `You work in your own Git worktree ${checkout.path} on the new branch ${checkout.branch}, which starts at commit ${checkout.baseCommit}. Do not change the project directory ${directory} or other branches.`,
      ...(uncommitted === 0 ? [] : [`The project directory has ${String(uncommitted)} uncommitted changed or new path(s), which your worktree does not contain. If your task depends on them, report blocked instead of recreating them.`]),
      ...(carried.length === 0 ? [] : [`Copied from the project directory because Git ignores them: ${nameList(carried)}. Never commit them.`]),
      ...(omitted.length === 0 ? [] : [`Ignored by Git and not copied: ${nameList(omitted)}. Install or generate what you need.`]),
      'Commit your finished work on your branch before you report ready. Do not merge or push unless your instructions say so.',
    ].join(' ')
  }
  if (task.files === 'read') return 'You work in the project directory, which other tasks may change meanwhile. Your task is to read: do not change any file. If the work turns out to need changes, say so in your report.'
  const reason = task.checkoutRefusal === undefined ? '' : ` because you could not get a copy of your own: ${task.checkoutRefusal}`
  return `You work in the project directory itself${reason}. No other task may change it until you report. Keep changes that are not yours.`
}

/**
 * Compose the first message of a worker.
 * @param title - task title.
 * @param instructions - what the main conversation asks for.
 * @param workplace - where it works, from {@link workplaceText}.
 * @param messages - the person's messages to quote.
 * @returns the message text.
 */
export function dispatchText(title: string, instructions: string, workplace: string, messages: readonly string[]): string {
  return `The main conversation assigned you this task: ${title}\n\n${instructions}${quotePerson(messages)}\n\n${workplace}\n\nCall task_report when you have a result, need something, or cannot continue.`
}

/**
 * Compose a later message to a worker.
 * @param text - what the main conversation says.
 * @param messages - the person's messages to quote.
 * @returns the message text.
 */
export function followUpText(text: string, messages: readonly string[]): string {
  return `Message from the main conversation about your task:\n\n${text}${quotePerson(messages)}`
}

/** State what the Host found about a task's branch, which the worker's own account may omit. */
function branchText(task: TaskRecord, check: BranchCheck | undefined): string {
  if (check === undefined) return task.checkout === undefined ? '' : `\n\nIts changes are on branch ${task.checkout.branch}, not in the project directory.`
  const { target, own, others } = check
  const lines: string[] = []
  if (own !== undefined) {
    const branch = String(task.checkout?.branch)
    lines.push(own.commits === 0
      ? `Its branch ${branch} has no commits.`
      : `Its changes are on branch ${branch} (${String(own.commits)} commit(s)), not in the project directory.`)
    if (own.uncommitted > 0) lines.push(`Its worktree has ${String(own.uncommitted)} uncommitted path(s), which a merge would leave out.`)
    if (own.conflicts === undefined) lines.push(`Git could not tell whether it merges into ${target}.`)
    else if (own.conflicts.length > 0) lines.push(`Merging it into ${target} would conflict in: ${nameList(own.conflicts)}.`)
    else if (own.commits > 0) lines.push(`It would merge into ${target} without conflicts.`)
  }
  for (const { task: other, files } of others) {
    lines.push(`Branch ${other.checkout.branch} of task "${other.title}" (${other.state}) conflicts with ${own === undefined ? target : 'it'} in: ${nameList(files)}.`)
  }
  return lines.length === 0 ? '' : `\n\nChecked with Git: ${lines.join(' ')}`
}

/**
 * Compose the message that carries a worker's report to its main conversation.
 * @param task - task the worker reported on.
 * @param report - the worker's account.
 * @param check - what Git says about its work, when that was checked.
 * @returns the message text.
 */
export function reportText(task: TaskRecord, report: TaskReport, check?: BranchCheck): string {
  const needs = report.needs === undefined ? '' : `\n\nNeeded to continue: ${report.needs}`
  return `Task "${task.title}" (${task.id}) reported ${report.state}.\n\n${report.summary}${needs}${branchText(task, check)}`
}

/** Task state and account a Turn leaves when its worker reported nothing. */
export interface UnreportedOutcome {
  readonly state: TaskState
  /** One sentence on how the Turn ended. */
  readonly account: string
}

/**
 * Classify a worker's Turn that ended without a report.
 * @param reason - why the Turn ended.
 * @returns the task's next state and an account, or undefined when the Host is only shutting the Agent down.
 */
export function unreportedOutcome(reason: TurnEndReason): UnreportedOutcome | undefined {
  switch (reason.kind) {
    case 'completed':
      return { state: 'waiting', account: 'Its turn ended normally; the worker did not say whether the task is done.' }
    case 'aborted':
      if (reason.reason.kind === 'disposed') return undefined
      return { state: 'waiting', account: 'Its turn was cancelled before it finished.' }
    case 'error':
      return { state: 'failed', account: `Its turn failed: ${reason.error.message}` }
    case 'max-tokens':
      return { state: 'waiting', account: 'Its turn reached the output limit and may be incomplete.' }
    case 'interrupted':
      return { state: 'waiting', account: 'Its turn was interrupted because the application stopped.' }
    default:
      return { state: 'waiting', account: `Its turn ended early (${reason.kind}).` }
  }
}

/**
 * Compose the message the Host sends when a worker's Turn ended without a report.
 * @param task - task whose Turn ended.
 * @param account - one sentence on how the Turn ended.
 * @param reply - the worker's last text of that Turn, when it wrote any.
 * @param check - what Git says about its work, when that was checked.
 * @returns the message text.
 */
export function unreportedText(task: TaskRecord, account: string, reply: string | undefined, check?: BranchCheck): string {
  const quoted = reply === undefined ? '' : `\n\nIts last message:\n${reply}`
  return `Task "${task.title}" (${task.id}) stopped working without calling task_report. ${account}${quoted}${branchText(task, check)}`
}
