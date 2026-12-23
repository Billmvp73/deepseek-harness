/** Task records, message delivery, refusals, and recovery of the superagent service. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { boundTail, unreportedOutcome } from '../src/messages.ts'
import * as SuperagentTools from '../src/tools.ts'
import { agentOf, boot, call, cleanup, deliveries, eventually, hostRoot, say, type ModelRequest, type Reply, type Run } from './helpers/harness.ts'

afterEach(cleanup)

const signal = (): AbortSignal => new AbortController().signal

/** Main conversations answer in text; workers follow `worker`. */
const workers = (worker: (request: ModelRequest) => Reply) => (request: ModelRequest): Reply => (request.main ? { text: 'Noted.' } : worker(request))

/** Create one task whose worker follows the script, and return it with its Agent. */
async function task(run: Run) {
  const record = await run.ctx.superagent.create(run.main, { title: 'Job', instructions: 'Do it.', files: 'read' }, signal())
  return { id: record.id, worker: await agentOf(run.ctx, record.sessionId) }
}

const stateOf = (run: Run) => run.ctx.superagent.list(run.main)[0]

function codeOf(result: Awaited<ReturnType<typeof call>>): string | undefined {
  return result.isError ? result.error.info?.code : undefined
}

describe('worker Turns that end without a report', () => {
  it('marks a failed Turn failed and quotes the failure', async () => {
    const run = await boot(workers(() => ({ error: 'no such model' })))
    await task(run)
    await eventually(() => { expect(deliveries(run.main)).toHaveLength(1) })
    expect(deliveries(run.main)[0]!.text).toContain('Its turn failed: no such model')
    expect(stateOf(run)).toMatchObject({ state: 'failed', summary: 'Its turn failed: no such model' })
  })

  it('reports a Turn the person cancelled in the worker conversation, and follows the next one', async () => {
    let answer: Reply = { hang: true }
    const run = await boot(workers(() => answer))
    const { worker } = await task(run)
    await eventually(() => { expect(run.requests).toHaveLength(1) })
    worker.cancel({ kind: 'user' })
    await eventually(() => { expect(stateOf(run)!.state).toBe('waiting') })
    await eventually(() => { expect(deliveries(run.main)[0]?.text).toContain('was cancelled before it finished') })
    answer = { hang: true }
    say(worker, 'Go on.')
    await eventually(() => { expect(stateOf(run)!.state).toBe('working') })
  })

  it('sends nothing when the main conversation cannot be reached, and logs it', async () => {
    const run = await boot(workers(() => ({ text: 'Finished.' })))
    const warn = vi.spyOn(run.ctx.logger, 'warn')
    await run.main.whenIdle()
    await run.ctx.workspaceRegistry.archiveSession(run.main.id)
    await task(run)
    await eventually(() => { expect(warn).toHaveBeenCalledWith(expect.stringContaining('was not told that task'), expect.any(Error)) })
    expect(deliveries(run.main)).toEqual([])
  })

  it('describes a Turn that wrote no text by how it ended', async () => {
    const run = await boot(workers(request => (request.texts.some(text => text.startsWith('{')) ? { text: '' } : { tool: 'task_report', args: { state: 'progress', summary: 'Started.' } })))
    const { id, worker } = await task(run)
    await eventually(() => { expect(deliveries(run.main)).toHaveLength(1) })
    expect(deliveries(run.main)[0]!.text).not.toContain('Its last message')
    expect(stateOf(run)).toMatchObject({ state: 'waiting', summary: expect.stringContaining('Its turn ended normally') as string })
    await worker.whenIdle()
    expect((await call(run.ctx, run.main, 'task_read', { task_id: id })).value).not.toHaveProperty('latest_reply')
  })

  it('keeps a task working when its Agent is only shut down', async () => {
    const run = await boot(workers(() => ({ hang: true })))
    const { worker } = await task(run)
    await eventually(() => { expect(run.requests).toHaveLength(1) })
    worker.cancel({ kind: 'disposed' })
    await worker.whenIdle()
    expect(stateOf(run)!.state).toBe('working')
    expect(deliveries(run.main)).toEqual([])
  })

  it('sends nothing after the service began to stop', async () => {
    const run = await boot(workers(() => ({ hang: true })))
    const { worker } = await task(run)
    await eventually(() => { expect(run.requests).toHaveLength(1) })
    const restored = Promise.withResolvers<{ agent: Agent }>()
    const resolving = vi.spyOn(run.ctx.sessionController, 'resolveAgent').mockImplementationOnce(() => restored.promise)
    worker.cancel({ kind: 'user' })
    await eventually(() => { expect(resolving).toHaveBeenCalledWith(run.main.id) })
    const service = run.ctx.superagent
    const stopping = service['owner'].fiber.dispose()
    await eventually(() => { expect(service['stopping']).toBe(true) })
    restored.resolve({ agent: run.main })
    await stopping
    expect(deliveries(run.main)).toEqual([])
  })

  it.each([
    [{ kind: 'aborted', reason: { kind: 'disposed' } }, undefined],
    [{ kind: 'max-tokens' }, 'reached the output limit'],
    [{ kind: 'interrupted' }, 'because the application stopped'],
    [{ kind: 'blocked' }, 'ended early (blocked)'],
  ] as const)('classifies %j', (reason, account) => {
    const outcome = unreportedOutcome(reason)
    if (account === undefined) expect(outcome).toBeUndefined()
    else expect(outcome).toMatchObject({ state: 'waiting', account: expect.stringContaining(account) as string })
  })

  it('bounds a quoted reply and keeps its end', () => {
    expect(boundTail('short', 5)).toBe('short')
    expect(boundTail('0123456789', 4)).toBe('6789')
    const bounded = boundTail(`${'x'.repeat(50)}END`, 40)
    expect(bounded).toHaveLength(40)
    expect(bounded).toMatch(/^\[earlier text omitted\]\nx+END$/)
  })
})

describe('messages between the main conversation and a worker', () => {
  it('delivers a blocked report with its need, then the answer with the person\'s words', async () => {
    const run = await boot(workers((request) => {
      if (request.texts.some(text => text.includes('Use port 80.'))) return request.texts.at(-1)!.startsWith('{') ? { text: 'Done.' } : { tool: 'task_report', args: { state: 'ready', summary: 'Runs on port 80.' } }
      return request.texts.at(-1)!.startsWith('{') ? { text: 'Waiting.' } : { tool: 'task_report', args: { state: 'blocked', summary: 'The port is unspecified.', needs: 'Which port?' } }
    }))
    const { id, worker } = await task(run)
    await eventually(() => { expect(stateOf(run)).toMatchObject({ state: 'waiting', needs: 'Which port?' }) })
    await eventually(() => { expect(deliveries(run.main)[0]?.text).toContain('Needed to continue: Which port?') })
    await worker.whenIdle()
    await run.main.whenIdle()

    run.main.followup(createUserMessage({
      content: [{ type: 'text', text: 'port 80 please' }, { type: 'file', name: 'a.txt' } as never],
      source: { kind: 'user' },
    }))
    await eventually(() => { expect(run.main.status).toBe('idle') })
    const sent = await call(run.ctx, run.main, 'task_send', { task_id: id, message: 'Use port 80.' })
    expect(sent.isError).not.toBe(true)
    expect(sent.value).toMatchObject({ task_id: id, state: 'working' })
    expect(sent.value).not.toHaveProperty('needs')
    await eventually(() => { expect(stateOf(run)).toMatchObject({ state: 'ready', summary: 'Runs on port 80.' }) })
    const message = deliveries(worker).find(delivery => delivery.event === 'message')
    expect(message?.text).toContain('Use port 80.')
    expect(message?.text).toContain('<person_message>\nport 80 please\n[file not forwarded]\n</person_message>')
  })

  it('records progress without telling the main conversation', async () => {
    const run = await boot(workers(() => ({ hang: true })))
    const { worker } = await task(run)
    const result = await call(run.ctx, worker, 'task_report', { state: 'progress', summary: 'Halfway.' })
    expect(result.value).toMatchObject({ state: 'working', summary: 'Halfway.' })
    expect(deliveries(run.main)).toEqual([])
  })

  it('reads the latest reply of a worker that is not running', async () => {
    const run = await boot(workers(() => ({ text: 'All tests pass.' })))
    const { id, worker } = await task(run)
    await worker.whenIdle()
    expect((await call(run.ctx, run.main, 'task_read', { task_id: id })).value)
      .toMatchObject({ task_id: id, running: false, latest_reply: 'All tests pass.' })
  })

  it('stops a task, cancels its Turn, and refuses later messages and reports', async () => {
    const run = await boot(workers(() => ({ hang: true })))
    const { id, worker } = await task(run)
    await eventually(() => { expect(run.requests).toHaveLength(1) })
    expect((await call(run.ctx, run.main, 'task_read', { task_id: id })).value).not.toHaveProperty('latest_reply')
    expect((await call(run.ctx, run.main, 'task_stop', { task_id: id })).value).toMatchObject({ state: 'stopped' })
    await worker.whenIdle()
    expect(deliveries(run.main)).toEqual([])
    expect(codeOf(await call(run.ctx, run.main, 'task_send', { task_id: id, message: 'More.' }))).toBe('SUPERAGENT_TASK_STOPPED')
    expect(codeOf(await call(run.ctx, worker, 'task_report', { state: 'ready', summary: 'Late.' }))).toBe('SUPERAGENT_TASK_STOPPED')
    expect((await call(run.ctx, run.main, 'task_list')).value).toMatchObject({ tasks: [{ task_id: id, state: 'stopped' }] })
  })

  it('keeps a task stopped when it is stopped while a Session is being restored', async () => {
    const run = await boot(workers(() => ({ hang: true })))
    const { id, worker } = await task(run)
    const sending = run.ctx.superagent.send(run.main, id, 'More.', signal())
    run.ctx.superagent.stop(run.main, id)
    await expect(sending).rejects.toMatchObject({ code: 'SUPERAGENT_TASK_STOPPED' })
    expect(stateOf(run)!.state).toBe('stopped')
    expect(deliveries(worker).filter(delivery => delivery.event === 'message')).toEqual([])
  })
})

describe('task view for Clients', () => {
  it('streams the current tasks, then every change, and ends with the carrier or the service', async () => {
    const run = await boot(workers(() => ({ hang: true })))
    const carrier = new AbortController()
    const frames = run.ctx.superagent.watch(carrier.signal)[Symbol.asyncIterator]()
    expect((await frames.next()).value).toEqual({ tasks: [] })
    const changed = frames.next()
    const { id, worker } = await task(run)
    const placed = { mainSessionId: run.main.id, sessionId: worker.id }
    expect((await changed).value).toEqual({ tasks: [{ ...placed, state: 'working' }] })
    run.ctx.superagent.stop(run.main, id)
    expect((await frames.next()).value).toEqual({ tasks: [{ ...placed, state: 'stopped' }] })
    const aborted = frames.next()
    carrier.abort()
    expect((await aborted).done).toBe(true)

    const later = run.ctx.superagent.watch(signal())[Symbol.asyncIterator]()
    await later.next()
    const stopped = later.next()
    await run.stop()
    expect((await stopped).done).toBe(true)
  })
})

describe('refusals', () => {
  it('refuses unknown tasks, tasks of another conversation, nested tasks, and reports from other Sessions', async () => {
    const run = await boot(workers(() => ({ hang: true })))
    const { id, worker } = await task(run)
    const { sessionId } = await run.ctx.sessionController.create({ cwd: run.workspace, agentPreset: 'superagent' })
    const other = await agentOf(run.ctx, sessionId)
    expect(codeOf(await call(run.ctx, run.main, 'task_read', { task_id: 'task-none' }))).toBe('SUPERAGENT_TASK_NOT_FOUND')
    expect(codeOf(await call(run.ctx, other, 'task_stop', { task_id: id }))).toBe('SUPERAGENT_TASK_NOT_FOUND')
    expect(run.ctx.superagent.list(other)).toEqual([])
    await expect(run.ctx.superagent.create(worker, { title: 'x', instructions: 'y' }, signal())).rejects.toMatchObject({ code: 'SUPERAGENT_NESTED_TASK' })
    await expect(run.ctx.superagent.report(run.main, { state: 'ready', summary: 'x' })).rejects.toMatchObject({ code: 'SUPERAGENT_NOT_A_WORKER' })
    expect(run.ctx.tools.getAll(worker).map(tool => tool.name)).not.toContain('task_create')
  })

  it('validates arguments and requires a calling Agent', async () => {
    const run = await boot(workers(() => ({ hang: true })))
    const { worker } = await task(run)
    expect(codeOf(await call(run.ctx, run.main, 'task_create', { title: ' ', instructions: 'x' }))).toBe('INVALID_ARGS')
    expect(codeOf(await call(run.ctx, worker, 'task_report', { state: 'blocked', summary: 'x' }))).toBe('INVALID_ARGS')
    expect(codeOf(await call(run.ctx, worker, 'task_report', { state: 'blocked', summary: 'x', needs: ' ' }))).toBe('INVALID_ARGS')
    const tool = run.ctx.tools.get('task_list', run.main)
    await expect((async () => await tool!.execute({}, { signal: signal() } as never))()).rejects.toMatchObject({ code: 'TOOL_CONTEXT_UNAVAILABLE' })
  })

  it('passes on why a Session could not be restored', async () => {
    const run = await boot(workers(() => ({ hang: true })))
    const { id } = await task(run)
    vi.spyOn(run.ctx.sessionController, 'resolveAgent').mockResolvedValueOnce({ error: new RemoteError('session/not-found', 'gone', { sessionId: run.main.id }) })
    expect(codeOf(await call(run.ctx, run.main, 'task_read', { task_id: id }))).toBe('session/not-found')
  })

  it('shows each call by its tool name', async () => {
    const run = await boot(workers(() => ({ hang: true })))
    expect(run.ctx.tools.get('task_list', run.main)?.presentCall?.({})).toMatchObject({ card: 'generic', title: 'task_list' })
  })

  it('refuses to mount the tools outside a preset', () => {
    expect(() => { SuperagentTools.apply(new Context(), { role: 'main', allowedTools: [] }) }).toThrow('inside an agent preset')
  })

  it('hides and refuses a tool registered after the main conversation started', async () => {
    const run = await boot(workers(() => ({ hang: true })))
    const names = (agent: Agent): string[] => run.ctx.tools.getAll(agent).map(tool => tool.name)
    const definition = run.ctx.tools.get('bash')!
    const registration = run.ctx.plugin({ name: 'late', inject: ['tools'], apply(ctx: Context) { ctx.tools.register({ ...definition, name: 'late_tool' }) } })
    await registration
    expect(run.ctx.tools.getAll().map(tool => tool.name)).toContain('late_tool')
    expect(names(run.main)).not.toContain('late_tool')
    expect((await call(run.ctx, run.main, 'late_tool', { command: 'x' })).isError).toBe(true)
    expect(run.commands).toEqual([])
  })
})

describe('worker Sessions', () => {
  it('start in the directory, with the model, permission preset, and title of their task', async () => {
    const set = vi.fn()
    const rename = vi.fn()
    let permission = 'read-only'
    const run = await boot(workers(() => ({ hang: true })), {
      attach: false,
      before: (ctx) => {
        ctx.provide('permissionPresets', { current: () => permission, names: ['read-only'], set } as never)
        ctx.provide('sessionTitle', { rename } as never)
      },
    })
    run.main.model.select({ provider: 'mock', model: 'chosen-model' })
    const { worker } = await task(run)
    expect(worker.session.header.cwd).toBe(run.workspace)
    await eventually(() => { expect(run.requests[0]?.model).toBe('chosen-model') })
    expect(set).toHaveBeenCalledWith(worker.session, 'read-only')
    expect(rename).toHaveBeenCalledWith(worker.session, 'Job')
    permission = 'custom'
    await task(run)
    expect(set).toHaveBeenCalledTimes(1)
  })

  it('fall back to the deployment directory and model when the main conversation has none', async () => {
    const run = await boot(workers(() => ({ hang: true })), { attach: false })
    const { cwd: _cwd, ...header } = run.main.session.header
    vi.spyOn(run.main.session, 'header', 'get').mockReturnValue(header)
    vi.spyOn(run.main.model, 'current').mockReturnValue(undefined)
    const { worker } = await task(run)
    expect(worker.session.header.cwd).toBe(run.workspace)
    await eventually(() => { expect(run.requests[0]?.model).toBe('default-model') })
  })

  it('keep their tasks across a Host restart, and the main conversation can continue one', async () => {
    const root = await hostRoot()
    const first = await boot(workers(() => ({ text: 'Part one.' })), { root })
    const { id } = await task(first)
    await eventually(() => { expect(deliveries(first.main)).toHaveLength(1) })
    await first.main.whenIdle()
    await first.stop()

    const second = await boot(workers(() => ({ text: 'Part two.' })), { root })
    expect(second.ctx.superagent.list(second.main)).toMatchObject([{ id, state: 'waiting', summary: 'Part one.' }])
    await second.ctx.superagent.send(second.main, id, 'Continue.', signal())
    await eventually(() => { expect(stateOf(second)).toMatchObject({ state: 'waiting', summary: 'Part two.' }) })
  })

  it('logs a task change that storage refuses and keeps working', async () => {
    const run = await boot(workers(() => ({ hang: true })))
    const { id } = await task(run)
    const warn = vi.spyOn(run.ctx.logger, 'warn')
    const table = run.ctx.storageDomain.get('superagent')!.table('tasks')
    vi.spyOn(table, 'put').mockRejectedValueOnce(new Error('disk full'))
    run.ctx.superagent.stop(run.main, id)
    await eventually(() => { expect(warn).toHaveBeenCalledWith(`superagent: task "${id}" was not saved`, expect.any(Error)) })
    expect(stateOf(run)!.state).toBe('stopped')
  })
})
