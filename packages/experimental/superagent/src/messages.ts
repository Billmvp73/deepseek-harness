/** Model-visible text exchanged between a main conversation and its workers. */

import type { TurnEndReason } from '@deepseek-ai/dsh-session'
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

/**
 * Compose the first message of a worker.
 * @param title - task title.
 * @param instructions - what the main conversation asks for.
 * @param messages - the person's messages to quote.
 * @returns the message text.
 */
export function dispatchText(title: string, instructions: string, messages: readonly string[]): string {
  return `The main conversation assigned you this task: ${title}\n\n${instructions}${quotePerson(messages)}\n\nCall task_report when you have a result, need something, or cannot continue.`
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

/**
 * Compose the message that carries a worker's report to its main conversation.
 * @param task - task the worker reported on.
 * @param report - the worker's account.
 * @returns the message text.
 */
export function reportText(task: TaskRecord, report: TaskReport): string {
  const needs = report.needs === undefined ? '' : `\n\nNeeded to continue: ${report.needs}`
  return `Task "${task.title}" (${task.id}) reported ${report.state}.\n\n${report.summary}${needs}`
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
 * @returns the message text.
 */
export function unreportedText(task: TaskRecord, account: string, reply: string | undefined): string {
  const quoted = reply === undefined ? '' : `\n\nIts last message:\n${reply}`
  return `Task "${task.title}" (${task.id}) stopped working without calling task_report. ${account}${quoted}`
}
