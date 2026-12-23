/** Task records shared by the superagent service and its callers. */

import type { Branded } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/** Identity of one task a main conversation created. */
export type TaskId = Branded<'SuperagentTaskId'>

/**
 * Where one task stands. `working`: its Session runs or has unread instructions. `waiting`: the task needs the main
 * conversation or the person. `ready`: the worker reported a result to review. `failed`: the worker reported failure
 * or its Turn failed. `stopped`: the main conversation ended the task.
 */
export type TaskState = 'working' | 'waiting' | 'ready' | 'failed' | 'stopped'

/** What a worker may report about its own task. */
export type TaskReportState = 'progress' | 'ready' | 'blocked' | 'failed'

/**
 * How a task uses the project's files. `copy`: it changes files in its own checkout. `direct`: it changes the project
 * directory itself, one such task at a time. `read`: it changes nothing.
 */
export type TaskFiles = 'copy' | 'direct' | 'read'

/** Git checkout one task works in. */
export interface TaskCheckout {
  /** Directory that corresponds to the project directory. */
  readonly path: string
  readonly branch: string
  /** Commit the branch started from. */
  readonly baseCommit: string
}

/** One delegated task and the Session that works on it. */
export interface TaskRecord {
  readonly id: TaskId
  /** Session of the main conversation that owns the task. */
  readonly mainSessionId: SessionId
  /** Ordinary root Session that works on the task. */
  readonly sessionId: SessionId
  readonly title: string
  readonly state: TaskState
  /** Latest reported account of the task. */
  readonly summary?: string
  /** What the worker needs before it can continue. */
  readonly needs?: string
  /** Absent on tasks recorded before files were assigned. */
  readonly files?: TaskFiles
  /** Present when `files` is `copy`. */
  readonly checkout?: TaskCheckout
  /** Why a task that asked for its own checkout works in the project directory instead. */
  readonly checkoutRefusal?: string
  /** Epoch milliseconds. */
  readonly createdAt: number
  /** Epoch milliseconds of the latest change. */
  readonly updatedAt: number
}

/** One task as a Client places it. */
export interface TaskPlacement {
  readonly mainSessionId: SessionId
  readonly sessionId: SessionId
  readonly state: TaskState
}

/** Every recorded task, for the Client's Session list. */
export interface SuperagentView {
  readonly tasks: readonly TaskPlacement[]
}

/** A worker's account of its own task. */
export interface TaskReport {
  readonly state: TaskReportState
  readonly summary: string
  readonly needs?: string
}

/** Instructions for a new task. */
export interface TaskRequest {
  readonly title: string
  readonly instructions: string
  /** `copy` by default; becomes `direct` when the project cannot provide a checkout. */
  readonly files?: TaskFiles
}

/** Identity of one project note. */
export type NoteId = Branded<'SuperagentNoteId'>

/** One lasting fact, decision, or preference of a project. */
export interface ProjectNote {
  readonly id: NoteId
  readonly text: string
  /** Epoch milliseconds of the latest change. */
  readonly updatedAt: number
}

/** What a conversation should know about its project besides its own history. */
export interface ProjectContext {
  readonly notes: readonly ProjectNote[]
  /** Latest tasks of other main conversations that were not stopped, most recently changed first. */
  readonly earlierTasks: readonly TaskRecord[]
}

/** Project context that a Session's history lacks. */
export interface DueProjectContext extends ProjectContext {
  /** Whether the history holds no project context at all, so an empty one needs no mention. */
  readonly first: boolean
}

/** Tasks a list covers: those of the calling conversation, or those of every conversation in its Workspace. */
export type TaskScope = 'conversation' | 'project'

/** One task with the current activity of its Session. */
export interface TaskDetail {
  readonly task: TaskRecord
  /** Whether the worker's Turn is running. */
  readonly running: boolean
  /** Text of the worker's latest reply, bounded by `maxQuotedChars`; absent before its first reply. */
  readonly latestReply?: string
}
