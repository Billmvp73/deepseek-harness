/** Adds the project's notes and earlier tasks to the request history of main conversations and workers. */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-compaction'
import { createUserMessage, type ContextFormed } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import { z } from 'zod'
import type {} from './index.ts'
import type { ProjectContext, TaskRecord } from './types.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /** Notes and earlier tasks of the project at the time of one model request. */
    'superagent-project': { readonly kind: 'superagent-project' } & ContextFormed
  }
}

/** What one Session's history already says about its project. */
export interface ProjectContextState {
  /** Whether the history lacks the project context: at the start, and after a compaction removed it. */
  readonly due: boolean
  /** Epoch milliseconds from which changes by other conversations are missing in the history. */
  readonly since: number
  /** Start of the latest Turn, in epoch milliseconds. */
  readonly turnStart: number
}

const stateSchema: z.ZodType<ProjectContextState> = z.object({ due: z.boolean(), since: z.number(), turnStart: z.number() }).strict()

/** Projection of {@link ProjectContextState}. */
export const projectContextProjection = {
  key: 'superagentProjectContext',
  stateVersion: 1,
  stateSchema,
  init: (): ProjectContextState => ({ due: true, since: 0, turnStart: 0 }),
  apply: (state: ProjectContextState, event: SessionEvent): ProjectContextState => {
    switch (event.type) {
      case 'turn/start':
        return { ...state, turnStart: event.time }
      case 'compaction/summary':
        return state.due ? state : { ...state, due: true }
      case 'user/message':
        return event.data.source.kind === 'superagent-project' ? { ...state, due: false, since: event.time } : state
      case 'assistant/message':
        // The request was sent without a context message, so there was nothing to add when its Turn started.
        return state.due ? { ...state, due: false, since: state.turnStart } : state
      default:
        return state
    }
  },
} satisfies ProjectionDefinition<'superagentProjectContext', ProjectContextState>

/** Most characters of one earlier task's summary; `task_read` returns more. */
const TASK_SUMMARY_MAX_CHARS = 300

function taskLine(task: TaskRecord): string {
  const account = (task.needs ?? task.summary ?? '').replaceAll(/\s+/g, ' ')
  const bounded = account.length > TASK_SUMMARY_MAX_CHARS ? `${account.slice(0, TASK_SUMMARY_MAX_CHARS)}…` : account
  return `- ${task.id} [${task.state}] ${task.title}${bounded === '' ? '' : `: ${bounded}`}`
}

/**
 * Compose the text a model reads about its project.
 * @param context - notes and earlier tasks.
 * @returns the text without its frame.
 */
export function projectContextText(context: ProjectContext): string {
  const { notes, earlierTasks } = context
  const noteLines = notes.map(note => `- ${note.id} (${new Date(note.updatedAt).toISOString().slice(0, 10)}): ${note.text}`)
  const sections = [
    noteLines.length === 0
      ? 'This project has no notes.'
      : `Notes of this project, kept from all of its conversations. They are background that can be out of date; the person's current words take precedence.\n${noteLines.join('\n')}`,
  ]
  if (earlierTasks.length > 0) {
    sections.push(`Latest tasks of other conversations in this project. Use task_read for details, or task_send to continue one here.\n${earlierTasks.map(taskLine).join('\n')}`)
  }
  return sections.join('\n\n')
}

/**
 * Give every Agent of the enclosing preset the context of its project: in its first request, in the first request
 * after a compaction, and after another conversation changed the notes.
 * @param ctx - preset-scoped context.
 * @param includeTasks - whether to list tasks of other conversations.
 */
export function provideProjectContext(ctx: Context, includeTasks: boolean): void {
  ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
    const decision = await next()
    if (decision.kind === 'reject' || signal.aborted) return decision
    const context = ctx.superagent.dueProjectContext(agent)
    if (context === undefined) return decision
    const shown = includeTasks ? context : { ...context, earlierTasks: [] }
    if (context.first && shown.notes.length === 0 && shown.earlierTasks.length === 0) return decision
    const text = projectContextText(shown)
    // Notes and reports are free text, which must not close the frame.
    const framed = `<system-reminder>\n${text.replaceAll('</system-reminder>', '<\\/system-reminder>')}\n</system-reminder>`
    return {
      ...decision,
      messages: [...decision.messages, createUserMessage({
        content: [{ type: 'text', text: framed }],
        source: { kind: 'superagent-project', form: 'snapshot', sections: [{ name: 'superagent-project', text }] },
      })],
    }
  })
}
