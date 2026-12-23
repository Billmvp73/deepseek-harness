/**
 * Task records and message delivery between one main conversation and the independent Sessions that work for it.
 * The Host owns every record and tells the main conversation when a worker's Turn ends without a report.
 * @module @deepseek-ai/dsh-superagent
 */

import { randomUUID } from 'node:crypto'
import { Service, type Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-permission-presets'
import type { Session, SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-session-title'
import type { Domain } from '@deepseek-ai/dsh-storage-domain'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type {} from '@deepseek-ai/dsh-typert-registry'
import type { Workspace, WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { checkBranches, type BranchCheck, type BranchTask } from './branch-check.ts'
import { checkoutRefusal, checkoutSource, prepareCheckout, type CarryConfig, type CheckoutSource, type PreparedCheckout } from './checkout.ts'
import { superagentDomain } from './domain.ts'
import { SuperagentError } from './error.ts'
import { exchangeProjection, type ExchangeState } from './exchange.ts'
import { boundTail, dispatchText, followUpText, reportText, unreportedOutcome, unreportedText, workplaceText } from './messages.ts'
import { ProjectNotes } from './notes.ts'
import { projectContextProjection, type ProjectContextState } from './project-context.ts'
import type {
  DueProjectContext, ProjectNote, SuperagentView, TaskDetail, TaskId, TaskRecord, TaskReport, TaskReportState, TaskRequest,
  TaskScope, TaskState,
} from './types.ts'

export { SuperagentError, type SuperagentErrorCode } from './error.ts'
export type {
  DueProjectContext, NoteId, ProjectContext, ProjectNote, SuperagentView,
  TaskCheckout, TaskDetail, TaskFiles, TaskId, TaskPlacement, TaskRecord, TaskReport, TaskReportState, TaskRequest,
  TaskScope, TaskState,
} from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Tasks that main conversations delegate to independent Sessions. */
    superagent: Superagent
  }
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /** A message between a main conversation and one of its tasks. */
    superagent: {
      readonly kind: 'superagent'
      readonly taskId: string
      /** `assigned` and `message` go to the worker; `report` and `unreported-end` go to the main conversation. */
      readonly event: 'assigned' | 'message' | 'report' | 'unreported-end'
      readonly form: 'notice'
      readonly summary: string
    }
  }
}

/** Worker composition and text bounds. */
export interface Config extends CarryConfig {
  /** Agent preset of every worker Session. */
  workerPreset: string
  /** Most characters of a worker's reply quoted to the main conversation. */
  maxQuotedChars: number
  /** Most characters all notes of one project may have together. */
  maxNotesChars: number
  /** Most tasks of other conversations a new main conversation is told about. */
  maxEarlierTasks: number
}

/** Most characters of a task title in the one-line summary recorded with each message. */
const NOTICE_TITLE_MAX_CHARS = 100

type MessageEvent = 'assigned' | 'message' | 'report' | 'unreported-end'

const REPORTED_STATES: Readonly<Record<TaskReportState, TaskState>> = {
  progress: 'working',
  ready: 'ready',
  blocked: 'waiting',
  failed: 'failed',
}

/** Service behind `ctx.superagent` and the `superagent` Remote namespace. */
export default class Superagent extends TypertRemoteService {
  static inject = ['agents', 'sessionController', 'sessionProjections', 'storageDomain', 'typert', 'workspaceRegistry']
  static Config: Schema<Config> = Schema.object({
    workerPreset: Schema.string().default('superagent-worker')
      .description('Agent preset of every worker Session.'),
    maxQuotedChars: Schema.natural().min(1).default(4000)
      .description('Most characters of a worker\'s reply quoted to the main conversation.'),
    maxNotesChars: Schema.natural().min(1).default(12000)
      .description('Most characters all notes of one project may have together.'),
    maxEarlierTasks: Schema.natural().default(10)
      .description('Most tasks of other conversations a new main conversation is told about.'),
    carryIgnoredFiles: Schema.boolean().default(true)
      .description('Copy files that Git ignores, such as installed dependencies, into the checkout of a new task.'),
    maxCopiedFileBytes: Schema.natural().default(1048576)
      .description('Largest ignored file copied where the filesystem cannot share its blocks; directories are then left out.'),
  })

  private readonly owner: Context
  private readonly tasks = new Map<TaskId, TaskRecord>()
  private readonly byWorker = new Map<SessionId, TaskId>()
  /** Workers whose current Turn already sent a report that needs attention. */
  private readonly reported = new Set<SessionId>()
  /** Projects in which a task that will change the project directory is being created. */
  private readonly directoryClaims = new Set<string>()
  private readonly deliveries = new Set<Promise<void>>()
  private readonly listeners = new Set<() => void>()
  private view: SuperagentView = { tasks: [] }
  private writes: Promise<void> = Promise.resolve()
  private stopping = false
  /** Ends checks of finished work when the service stops. */
  private readonly lifetime = new AbortController()
  private domain!: Domain<typeof superagentDomain>
  private exchange!: ProjectionHandle<ExchangeState>
  private projectContext!: ProjectionHandle<ProjectContextState>
  private notes!: ProjectNotes

  /**
   * @param ctx - Host services owning Agents, Sessions, Workspaces, and storage.
   * @param config - validated configuration.
   */
  constructor(ctx: Context, private readonly config: Config) {
    super(ctx, 'superagent')
    this.owner = ctx
  }

  protected async [Service.init](): Promise<void> {
    const ctx = this.owner
    this.exchange = await ctx.sessionProjections.register(exchangeProjection)
    this.projectContext = await ctx.sessionProjections.register(projectContextProjection)
    this.notes = await ProjectNotes.open(ctx, this.config.maxNotesChars)
    const domain = await ctx.storageDomain.open(superagentDomain)
    this.domain = domain
    ctx.effect(() => async () => {
      this.stopping = true
      this.lifetime.abort(/* plain-error: abort reason of an internal check; no caller reads it. */ new Error('superagent stopped'))
      // Open streams end, so a browser reopens them on the next instance.
      for (const listener of [...this.listeners]) listener()
      await Promise.allSettled(this.deliveries)
      await this.writes
      await domain.close()
    }, 'superagent: storage')
    for (const [id, task] of domain.table('tasks').entries()) {
      this.tasks.set(id, task)
      this.byWorker.set(task.sessionId, id)
    }
    this.publish()
    ctx.on('session/event', (session, event) => { this.observe(session, event) })
  }

  /**
   * Stream which Session works for which main conversation: one view on open, then one after each coalesced change,
   * until the carrier closes the stream or the service stops.
   * @param signal - cancellation owned by the Remote stream carrier.
   * @returns whole-view frames.
   */
  @Remote({ mode: 'stream' })
  async *watch(signal: AbortSignal): AsyncIterable<SuperagentView> {
    let changed = Promise.withResolvers<void>()
    const notify = (): void => { changed.resolve() }
    this.listeners.add(notify)
    signal.addEventListener('abort', notify, { once: true })
    try {
      // Every publication replaces `view`, so comparing identity sends a burst as one frame.
      let sent: SuperagentView | undefined
      while (!signal.aborted && !this.stopping) {
        if (this.view === sent) {
          await changed.promise
          changed = Promise.withResolvers<void>()
        } else {
          sent = this.view
          yield sent
        }
      }
    } finally {
      this.listeners.delete(notify)
      signal.removeEventListener('abort', notify)
    }
  }

  /**
   * Create a Session for one task and send it the instructions together with the person's messages of the caller's
   * current Turn. The Session joins the caller's Workspace and starts with its model and permission preset.
   * A task that changes files gets its own Git branch and checkout. Where the project cannot provide one, the task works
   * in the project directory, and only one such task runs at a time.
   * A failure after the Session was created leaves that Session without instructions.
   * @param main - Agent of the main conversation.
   * @param request - task title and instructions.
   * @param signal - cancellation observed until the task is recorded.
   * @returns the recorded task.
   * @throws SuperagentError `SUPERAGENT_NESTED_TASK` when the caller is itself a worker, or `SUPERAGENT_DIRECTORY_BUSY`
   *   when the task would change the project directory while another task does.
   */
  async create(main: Agent, request: TaskRequest, signal: AbortSignal): Promise<TaskRecord> {
    if (this.byWorker.has(main.id)) {
      throw new SuperagentError('a worker cannot create tasks; report to the main conversation instead', 'SUPERAGENT_NESTED_TASK')
    }
    const quoted = this.exchange.stateOf(main.session).personMessages
    const source = this.sourceOf(main)
    let files = request.files ?? 'copy'
    let refusal: string | undefined
    if (files === 'copy') {
      refusal = source === undefined ? 'the Git worktree service is not available' : await checkoutRefusal(source, signal)
      if (refusal !== undefined) files = 'direct'
    }
    let claim: Disposable | undefined
    try {
      if (files === 'direct') claim = this.claimDirectory(main, refusal)
      const id = brandString<TaskId>(`task-${randomUUID().slice(0, 8)}`)
      const worker = await this.createWorker(main, request.title, signal)
      let prepared: PreparedCheckout | undefined
      if (files === 'copy' && source !== undefined) {
        const result = await prepareCheckout(source, worker, id, this.config, signal)
        if ('prepared' in result) prepared = result.prepared
        else {
          refusal = result.refused
          files = 'direct'
          claim = this.claimDirectory(main, refusal)
        }
      }
      const now = Date.now()
      const task: TaskRecord = {
        id,
        mainSessionId: main.id,
        sessionId: worker.id,
        title: request.title,
        state: 'working',
        files,
        ...(prepared === undefined ? {} : { checkout: prepared.checkout }),
        ...(refusal === undefined ? {} : { checkoutRefusal: refusal }),
        createdAt: now,
        updatedAt: now,
      }
      await this.domain.table('tasks').put(task.id, task)
      this.tasks.set(task.id, task)
      this.byWorker.set(worker.id, task.id)
      this.publish()
      this.post(worker, task, 'assigned', dispatchText(request.title, request.instructions, workplaceText(task, prepared), quoted))
      return task
    } finally {
      claim?.[Symbol.dispose]()
    }
  }

  /**
   * Send a worker a later message together with the person's messages of the caller's current Turn. A task of another
   * conversation in the same Workspace moves to the caller, which receives its later reports.
   * @param main - Agent of the main conversation.
   * @param taskId - task of its Workspace.
   * @param text - what to tell the worker.
   * @param signal - cancellation observed until the message is queued.
   * @returns the updated task.
   * @throws SuperagentError when the task is unknown to the caller, stopped, its Session is archived, or it changes the
   *   project directory while another task does.
   */
  async send(main: Agent, taskId: string, text: string, signal: AbortSignal): Promise<TaskRecord> {
    const active = (): TaskRecord => {
      const task = this.reachable(main, taskId)
      if (task.state !== 'stopped') return task
      throw new SuperagentError(`task "${taskId}" is stopped; create a new task`, 'SUPERAGENT_TASK_STOPPED')
    }
    const quoted = this.exchange.stateOf(main.session).personMessages
    const worker = await this.resolve(active().sessionId)
    signal.throwIfAborted()
    // Restoring the Session takes time in which the task can be stopped.
    const task = active()
    if (task.files === 'direct') this.claimDirectory(main, task.checkoutRefusal, task.id)[Symbol.dispose]()
    const updated = this.update(task, { state: 'working', mainSessionId: main.id })
    this.post(worker, updated, 'message', followUpText(text, quoted))
    return updated
  }

  /**
   * List tasks.
   * @param main - Agent of the main conversation.
   * @param scope - its own tasks, or every task of its Workspace.
   * @returns the tasks, oldest first.
   */
  list(main: Agent, scope: TaskScope = 'conversation'): TaskRecord[] {
    const members = scope === 'project' ? this.projectOf(main.id)?.sessionIds : undefined
    return [...this.tasks.values()]
      .filter(task => task.mainSessionId === main.id || members?.includes(task.sessionId) === true)
      .sort((a, b) => a.createdAt - b.createdAt)
  }

  /**
   * Add a note to the caller's project, or replace one.
   * @param main - Agent of the main conversation.
   * @param text - complete text of the note.
   * @param replaces - note to replace.
   * @returns the stored note.
   * @throws SuperagentError when the caller belongs to no Workspace, the note is unknown, or the notes are full.
   */
  saveNote(main: Agent, text: string, replaces?: string): Promise<ProjectNote> {
    return this.notes.save(this.requireProject(main), main.id, text, replaces)
  }

  /**
   * Delete a note of the caller's project.
   * @param main - Agent of the main conversation.
   * @param noteId - note to delete.
   * @returns the deleted note.
   * @throws SuperagentError when the caller belongs to no Workspace or the note is unknown.
   */
  deleteNote(main: Agent, noteId: string): Promise<ProjectNote> {
    return this.notes.delete(this.requireProject(main), main.id, noteId)
  }

  /**
   * Read the project context that an Agent's history lacks.
   * @param agent - main conversation or worker.
   * @returns the current context, or undefined when the history is up to date or the Session belongs to no Workspace.
   */
  dueProjectContext(agent: Agent): DueProjectContext | undefined {
    const project = this.projectOf(agent.id)
    if (project === undefined) return undefined
    const { due, since } = this.projectContext.stateOf(agent.session)
    if (!due && !this.notes.changedByOthers(project.id, agent.id, since)) return undefined
    const earlierTasks = this.list(agent, 'project')
      .filter(task => task.mainSessionId !== agent.id && task.state !== 'stopped')
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, this.config.maxEarlierTasks)
    return { first: due, notes: this.notes.list(project.id), earlierTasks }
  }

  /**
   * Read one task and the latest reply of its worker.
   * @param main - Agent of the main conversation.
   * @param taskId - task of its Workspace.
   * @returns the task, whether its worker runs, and the worker's latest reply.
   * @throws SuperagentError when the task is unknown to the caller or its Session is archived.
   */
  async read(main: Agent, taskId: string): Promise<TaskDetail> {
    const task = this.reachable(main, taskId)
    const worker = await this.resolve(task.sessionId)
    const { latestReply } = this.exchange.stateOf(worker.session)
    return {
      task,
      running: worker.status === 'running',
      ...(latestReply === null ? {} : { latestReply: boundTail(latestReply, this.config.maxQuotedChars) }),
    }
  }

  /**
   * End a task and cancel its worker's running Turn. The Session and its files stay.
   * @param main - Agent of the main conversation.
   * @param taskId - task of its Workspace.
   * @returns the stopped task.
   * @throws SuperagentError when the task is unknown to the caller.
   */
  stop(main: Agent, taskId: string): TaskRecord {
    const task = this.reachable(main, taskId)
    // Recorded first, so the cancelled Turn's end sends no automatic report.
    const stopped = this.update(task, { state: 'stopped' })
    this.owner.agents.get(task.sessionId)?.cancel({ kind: 'user' })
    return stopped
  }

  /**
   * Record a worker's account of its own task. Every state except `progress` is also delivered to the main conversation.
   * @param worker - Agent whose Session works on the task.
   * @param report - its account.
   * @returns the updated task.
   * @throws SuperagentError when the caller works on no task, its task is stopped, or the main conversation is archived.
   */
  async report(worker: Agent, report: TaskReport): Promise<TaskRecord> {
    const active = (): TaskRecord => {
      const task = this.taskOf(worker.id)
      if (task === undefined) throw new SuperagentError('this session works on no task', 'SUPERAGENT_NOT_A_WORKER')
      if (task.state !== 'stopped') return task
      throw new SuperagentError('the main conversation stopped this task; end your turn', 'SUPERAGENT_TASK_STOPPED')
    }
    const task = active()
    if (report.state === 'progress') return this.update(task, { state: 'working', summary: report.summary })
    const main = await this.resolve(task.mainSessionId)
    const check = report.state === 'ready' ? await this.checkWork(main, task) : undefined
    const updated = this.update(active(), {
      state: REPORTED_STATES[report.state],
      summary: report.summary,
      ...(report.needs === undefined ? {} : { needs: report.needs }),
    })
    this.reported.add(worker.id)
    this.post(main, updated, 'report', reportText(updated, report, check))
    return updated
  }

  private publish(): void {
    this.view = { tasks: [...this.tasks.values()].map(({ mainSessionId, sessionId, state }) => ({ mainSessionId, sessionId, state })) }
    for (const listener of this.listeners) listener()
  }

  private taskOf(worker: SessionId): TaskRecord | undefined {
    const taskId = this.byWorker.get(worker)
    return taskId === undefined ? undefined : this.tasks.get(taskId)
  }

  /** Find a task the caller may read and change: its own, or one of its Workspace. */
  private reachable(main: Agent, taskId: string): TaskRecord {
    const task = this.tasks.get(brandString<TaskId>(taskId))
    if (task?.mainSessionId === main.id) return task
    if (task !== undefined && this.projectOf(main.id)?.sessionIds.includes(task.sessionId) === true) return task
    throw new SuperagentError(`this project has no task "${taskId}"`, 'SUPERAGENT_TASK_NOT_FOUND')
  }

  private projectOf(session: SessionId): Workspace | undefined {
    return this.owner.workspaceRegistry.list().find(workspace => workspace.sessionIds.includes(session))
  }

  private requireProject(main: Agent): WorkspaceId {
    const project = this.projectOf(main.id)
    if (project !== undefined) return project.id
    throw new SuperagentError('this conversation belongs to no Workspace, so it cannot keep project notes', 'SUPERAGENT_NO_PROJECT')
  }

  /**
   * Reserve the project directory for one task that changes it.
   * @returns the reservation, needed until the task is recorded.
   */
  private claimDirectory(main: Agent, refusal: string | undefined, except?: TaskId): Disposable {
    const project = this.projectOf(main.id)?.id ?? main.id
    const holder = this.list(main, 'project')
      .find(task => task.id !== except && task.files === 'direct' && (task.state === 'working' || task.state === 'waiting'))
    if (holder !== undefined || this.directoryClaims.has(project)) {
      const who = holder === undefined ? 'another new task' : `task "${holder.title}" (${holder.id}, ${holder.state})`
      const why = refusal === undefined ? '' : ` A separate copy is not possible: ${refusal}.`
      throw new SuperagentError(`${who} is changing the project directory, and only one task may do that at a time.${why} Try again after it reports ready, or stop it.`, 'SUPERAGENT_DIRECTORY_BUSY')
    }
    this.directoryClaims.add(project)
    return { [Symbol.dispose]: () => { this.directoryClaims.delete(project) } }
  }

  /** The caller's project directory with the services that create worktrees of it, where both exist. */
  private sourceOf(main: Agent): CheckoutSource | undefined {
    return checkoutSource(this.owner, this.projectOf(main.id)?.path ?? main.session.header.cwd)
  }

  /** Ask Git what a task that changed files left behind. */
  private checkWork(main: Agent, task: TaskRecord): Promise<BranchCheck | undefined> {
    const source = this.sourceOf(main)
    if (source === undefined || task.files === undefined || task.files === 'read') return Promise.resolve(undefined)
    const others = this.list(main, 'project')
      .filter((other): other is BranchTask => other.id !== task.id && other.checkout !== undefined && other.state !== 'stopped')
    return checkBranches(source, task, others, this.lifetime.signal)
  }

  /** The caller's Workspace, or its directory when it belongs to none. */
  private locationOf(main: Agent): { workspaceId?: WorkspaceId; cwd?: string } {
    const workspace = this.projectOf(main.id)
    if (workspace !== undefined) return { workspaceId: workspace.id }
    const { cwd } = main.session.header
    return cwd === undefined ? {} : { cwd }
  }

  private async createWorker(main: Agent, title: string, signal: AbortSignal): Promise<Agent> {
    const ctx = this.owner
    const location = this.locationOf(main)
    signal.throwIfAborted()
    // The worker outlives the calling Turn, so nothing it starts belongs to the caller.
    const { sessionId } = await ctx.agents.withoutInitiator(() => ctx.sessionController.create({
      ...location, agentPreset: this.config.workerPreset,
    }))
    const worker = await this.resolve(sessionId)
    const model = main.model.current()
    if (model !== undefined) worker.model.select(model)
    const permissions = ctx.get('permissionPresets')
    const permission = permissions?.current(main.session)
    // Settings outside every preset have no name to copy; such a worker starts with the deployment default.
    if (permission !== undefined && permissions?.names.includes(permission) === true) permissions.set(worker.session, permission)
    ctx.get('sessionTitle')?.rename(worker.session, title)
    signal.throwIfAborted()
    return worker
  }

  /** Restore the Agent of a Session that may receive messages. */
  private async resolve(sessionId: SessionId): Promise<Agent> {
    const ctx = this.owner
    const found = await ctx.agents.withoutInitiator(() => ctx.sessionController.resolveAgent(sessionId))
    if ('error' in found) throw found.error
    if (ctx.workspaceRegistry.archivedSessionIds.includes(sessionId)) {
      throw new SuperagentError(`session "${sessionId}" is archived; unarchive it first`, 'SUPERAGENT_SESSION_ARCHIVED')
    }
    return found.agent
  }

  /** Queue one message for the recipient's nearest step; an idle recipient starts a Turn. */
  private post(recipient: Agent, task: TaskRecord, event: MessageEvent, text: string): void {
    const title = Array.from(task.title).slice(0, NOTICE_TITLE_MAX_CHARS).join('')
    this.owner.agents.withoutInitiator(() => {
      recipient.steer(createUserMessage({
        content: [{ type: 'text', text }],
        source: { kind: 'superagent', taskId: task.id, event, form: 'notice', summary: `${title}: ${task.state}` },
      }))
    })
  }

  /** Replace a task's state and account; an update without `needs` clears it. */
  private update(current: TaskRecord, change: Pick<TaskRecord, 'state'> & Partial<Pick<TaskRecord, 'mainSessionId' | 'summary' | 'needs'>>): TaskRecord {
    const { needs: _needs, ...kept } = current
    const { id } = current
    const task: TaskRecord = { ...kept, ...change, updatedAt: Date.now() }
    this.tasks.set(id, task)
    this.publish()
    this.writes = this.writes.then(() => this.domain.table('tasks').put(id, task)).catch((error: unknown) => {
      this.owner.logger.warn(`superagent: task "${id}" was not saved`, error)
    })
    return task
  }

  /** Follow the Turns of worker Sessions, including those the person starts in the worker's own conversation. */
  private observe(session: Session, event: SessionEvent): void {
    if (this.stopping || (event.type !== 'turn/start' && event.type !== 'turn/end')) return
    const task = this.taskOf(session.id)
    if (task === undefined || task.state === 'stopped') return
    if (event.type === 'turn/start') {
      this.reported.delete(session.id)
      if (task.state !== 'working') this.update(task, { state: 'working' })
      return
    }
    if (this.reported.delete(session.id)) return
    const outcome = unreportedOutcome(event.data.reason)
    if (outcome === undefined) return
    const { latestReply, repliedInTurn } = this.exchange.stateOf(session)
    const quoted = latestReply === null || !repliedInTurn ? undefined : boundTail(latestReply, this.config.maxQuotedChars)
    const updated = this.update(task, { state: outcome.state, summary: quoted ?? outcome.account })
    const delivery = this.resolve(updated.mainSessionId).then(async (main) => {
      const check = await this.checkWork(main, updated)
      if (!this.stopping) this.post(main, updated, 'unreported-end', unreportedText(updated, outcome.account, quoted, check))
    }).catch((error: unknown) => {
      this.owner.logger.warn(`superagent: the main conversation was not told that task "${task.id}" stopped working`, error)
    }).finally(() => { this.deliveries.delete(delivery) })
    this.deliveries.add(delivery)
  }
}
