/**
 * Model tools and project context of the superagent roles, mounted inside an Agent preset. The `main` role delegates,
 * keeps the project notes, and refuses every tool outside its list; the `worker` role reports.
 * @module @deepseek-ai/dsh-superagent/tools
 */

import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { scopeOf } from '@deepseek-ai/dsh-scope'
import { defineTool, ToolArgsError, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'
import type {} from './index.ts'
import { provideProjectContext } from './project-context.ts'
import type { ProjectNote, TaskRecord } from './types.ts'

/** Cordis plugin name. */
export const name = 'tool-superagent'
/** Services the tools use. */
export const inject = ['tools', 'superagent']

/** Role of the Agents the enclosing preset composes. */
export interface Config {
  role: 'main' | 'worker'
  /** Tools a main conversation may use besides the task tools; a worker is not restricted. */
  allowedTools: string[]
}

/** Runtime schema for the role row. */
export const Config: Schema<Config> = Schema.object({
  role: Schema.union(['main', 'worker'] as const).required()
    .description('Role of the Agents the enclosing preset composes.'),
  allowedTools: Schema.array(Schema.string()).default([])
    .description('Tools a main conversation may use besides the task tools; a worker is not restricted.'),
})

const TASK_FIELDS = {
  task_id: { type: 'string', required: true },
  session_id: { type: 'string', required: true },
  title: { type: 'string', required: true },
  state: { type: 'string', required: true },
  summary: { type: 'string' },
  needs: { type: 'string' },
  files: { type: 'string' },
  branch: { type: 'string' },
  worktree: { type: 'string' },
  no_copy_reason: { type: 'string' },
  updated_at: { type: 'string', required: true },
} as const

const TASK_SCHEMA = { type: 'object', additionalProperties: false, properties: TASK_FIELDS } as const

const TASK_ID = { type: 'string', required: true, description: 'Task ID returned by task_create or task_list.' } as const

/** Fields of one task shown to a model. */
function view(task: TaskRecord) {
  return {
    task_id: task.id,
    session_id: task.sessionId,
    title: task.title,
    state: task.state,
    ...(task.summary === undefined ? {} : { summary: task.summary }),
    ...(task.needs === undefined ? {} : { needs: task.needs }),
    ...(task.files === undefined ? {} : { files: task.files }),
    ...(task.checkout === undefined ? {} : { branch: task.checkout.branch, worktree: task.checkout.path }),
    ...(task.checkoutRefusal === undefined ? {} : { no_copy_reason: task.checkoutRefusal }),
    updated_at: new Date(task.updatedAt).toISOString(),
  }
}

const NOTE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: { note_id: { type: 'string', required: true }, text: { type: 'string', required: true } },
} as const

const noteView = (note: ProjectNote) => ({ note_id: note.id, text: note.text })

const json = (value: unknown) => [{ type: 'text' as const, text: JSON.stringify(value) }]

const present = (title: string) => (rawInput: unknown) => ({ card: 'generic' as const, title, rawInput })

function caller(agent: Agent | undefined, tool: string): Agent {
  if (agent === undefined) throw new ToolContextUnavailableError(`${tool} requires a calling agent`)
  return agent
}

function nonBlank(field: string, value: string): string {
  if (value.trim() === '') throw new ToolArgsError([`${field} must contain non-whitespace text`])
  return value
}

/** Register the task and note tools. @returns their names. */
function registerMainTools(ctx: Context): string[] {
  const tools = [
    defineTool({
      name: 'task_create',
      host: 'independent',
      description: 'Start a new independent session that works on one task, and return at once. Create one task per separate piece of work; tasks run in parallel. The person\'s messages of this turn are attached unchanged. The worker sees nothing else of this conversation, so state the goal, the relevant facts and constraints, and what counts as done. You are told when the worker reports or stops; do not wait or poll.',
      parameters: {
        title: { type: 'string', required: true, description: 'Short name of the task in the person\'s language.' },
        instructions: { type: 'string', required: true, description: 'Self-contained instructions for the worker.' },
        files: { type: 'string', enum: ['copy', 'direct', 'read'], description: 'copy (default): the task changes files in its own copy, on its own Git branch, so tasks do not disturb each other; the project directory stays unchanged until the branch is merged. read: the task only looks things up and changes nothing. direct: the task changes the project directory itself, such as merging finished branches; only one such task runs at a time. When no copy is possible, copy becomes direct and no_copy_reason says why.' },
      },
      output: { schema: TASK_SCHEMA, render: (_args, value) => json(value) },
      presentCall: present('task_create'),
      async execute(args, exec) {
        const main = caller(exec.agent, 'task_create')
        const request = { title: nonBlank('title', args.title).trim(), instructions: nonBlank('instructions', args.instructions), ...(args.files === undefined ? {} : { files: args.files }) }
        return view(await ctx.superagent.create(main, request, exec.signal))
      },
    }),
    defineTool({
      name: 'task_send',
      host: 'independent',
      description: 'Send a message to the worker of an existing task, such as an answer, a correction, or a follow-up on the same work. A task of another conversation in this project then reports here. The person\'s messages of this turn are attached unchanged.',
      parameters: {
        task_id: TASK_ID,
        message: { type: 'string', required: true, description: 'What the worker needs to know or do.' },
      },
      output: { schema: TASK_SCHEMA, render: (_args, value) => json(value) },
      presentCall: present('task_send'),
      async execute(args, exec) {
        const main = caller(exec.agent, 'task_send')
        return view(await ctx.superagent.send(main, args.task_id, nonBlank('message', args.message), exec.signal))
      },
    }),
    defineTool({
      name: 'task_list',
      host: 'independent',
      description: 'List tasks with their state: working, waiting (needs you or the person), ready (has a result), failed, or stopped.',
      parameters: {
        scope: { type: 'string', enum: ['conversation', 'project'], description: 'conversation (default): tasks of this conversation. project: also tasks of other conversations in this project.' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: { tasks: { type: 'array', required: true, items: TASK_SCHEMA } },
        },
        render: (_args, value) => json(value),
      },
      presentCall: present('task_list'),
      execute(args, exec) {
        return Promise.resolve({ tasks: ctx.superagent.list(caller(exec.agent, 'task_list'), args.scope).map(view) })
      },
    }),
    defineTool({
      name: 'task_read',
      host: 'independent',
      description: 'Read one task with the worker\'s latest reply, for a question its report does not answer.',
      parameters: { task_id: TASK_ID },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: { ...TASK_FIELDS, running: { type: 'boolean', required: true }, latest_reply: { type: 'string' } },
        },
        render: (_args, value) => json(value),
      },
      presentCall: present('task_read'),
      async execute(args, exec) {
        const detail = await ctx.superagent.read(caller(exec.agent, 'task_read'), args.task_id)
        return {
          ...view(detail.task),
          running: detail.running,
          ...(detail.latestReply === undefined ? {} : { latest_reply: detail.latestReply }),
        }
      },
    }),
    defineTool({
      name: 'task_stop',
      host: 'independent',
      description: 'Stop a task that is no longer wanted. Its running work is cancelled; its session and files remain. A stopped task cannot be continued.',
      parameters: { task_id: TASK_ID },
      output: { schema: TASK_SCHEMA, render: (_args, value) => json(value) },
      presentCall: present('task_stop'),
      execute(args, exec) {
        const main = caller(exec.agent, 'task_stop')
        return Promise.resolve(view(ctx.superagent.stop(main, args.task_id)))
      },
    }),
    defineTool({
      name: 'note_save',
      host: 'independent',
      description: 'Keep a note for this project. Every later conversation and task of the project starts with all notes. Save one lasting decision, preference, constraint, or fact per note, with the reason or date when it matters. Pass note_id to replace a note that changed.',
      parameters: {
        text: { type: 'string', required: true, description: 'Complete text of the note, understandable without this conversation. Never a password, key, or other secret.' },
        note_id: { type: 'string', description: 'Note to replace. Omit to add a note.' },
      },
      output: { schema: NOTE_SCHEMA, render: (_args, value) => json(value) },
      presentCall: present('note_save'),
      async execute(args, exec) {
        return noteView(await ctx.superagent.saveNote(caller(exec.agent, 'note_save'), nonBlank('text', args.text).trim(), args.note_id))
      },
    }),
    defineTool({
      name: 'note_delete',
      host: 'independent',
      description: 'Delete a project note that no longer holds.',
      parameters: { note_id: { type: 'string', required: true, description: 'Note to delete.' } },
      output: { schema: NOTE_SCHEMA, render: (_args, value) => json(value) },
      presentCall: present('note_delete'),
      async execute(args, exec) {
        return noteView(await ctx.superagent.deleteNote(caller(exec.agent, 'note_delete'), args.note_id))
      },
    }),
  ]
  for (const tool of tools) ctx.tools.register(tool)
  return tools.map(tool => tool.name)
}

function registerWorkerTool(ctx: Context): void {
  ctx.tools.register(defineTool({
    name: 'task_report',
    host: 'independent',
    description: 'Tell the main conversation where your task stands. ready: you have a result. blocked: you need an answer, a decision, or access. failed: the task cannot be done. These three end your part for now, so end your turn after them. progress: only records a status note and notifies no one.',
    parameters: {
      state: { type: 'string', required: true, enum: ['progress', 'ready', 'blocked', 'failed'], description: 'Where the task stands.' },
      summary: { type: 'string', required: true, description: 'The outcome and the evidence for it: what changed, where, and which checks you ran with their results. The reader sees nothing else of your session.' },
      needs: { type: 'string', description: 'For blocked: the exact question or action you need.' },
    },
    output: { schema: TASK_SCHEMA, render: (_args, value) => json(value) },
    presentCall: present('task_report'),
    async execute(args, exec) {
      const worker = caller(exec.agent, 'task_report')
      const summary = nonBlank('summary', args.summary)
      if (args.state === 'blocked' && args.needs === undefined) throw new ToolArgsError(['needs is required when state is blocked'])
      return view(await ctx.superagent.report(worker, {
        state: args.state, summary, ...(args.needs === undefined ? {} : { needs: nonBlank('needs', args.needs) }),
      }))
    },
  }))
}

/**
 * Refuse every call outside `allowed` for the enclosing scope, and hide the refused tools from the model. The refusal
 * decides; hiding follows tools registered later, but an included registry can add one without a change event.
 */
function restrictTools(ctx: Context, allowed: ReadonlySet<string>): void {
  ctx.on('tools/pre-execute', (exec, next) => (allowed.has(exec.name)
    ? next()
    : Promise.resolve({ kind: 'deny', reason: `The main conversation cannot use ${exec.name}. Delegate the work with task_create or task_send.` })))
  const scope = scopeOf(ctx)
  const hidden = new Set<string>()
  const hide = (): void => {
    const names = ctx.tools.getAll(scope).map(tool => tool.name).filter(tool => !allowed.has(tool) && !hidden.has(tool))
    if (names.length === 0) return
    // Recorded before the restriction, whose own change event runs this function again.
    for (const tool of names) hidden.add(tool)
    ctx.tools.restrict({ deny: names })
  }
  ctx.on('tools/change', hide)
  hide()
}

/**
 * Register one role's tools for the Agents of the enclosing preset.
 * @param ctx - preset-scoped context.
 * @param config - role and tool list.
 * @throws Error when mounted outside a preset, where the restriction would reach every Agent.
 */
export function apply(ctx: Context, config: Config): void {
  if (scopeOf(ctx) === undefined) throw /* plain-error: plugin load-time placement check fails loud without a machine code. */ new Error('tool-superagent must be mounted inside an agent preset')
  provideProjectContext(ctx, config.role === 'main')
  if (config.role === 'worker') {
    registerWorkerTool(ctx)
    return
  }
  restrictTools(ctx, new Set([...registerMainTools(ctx), ...config.allowedTools]))
}
