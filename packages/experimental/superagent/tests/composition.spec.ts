/** One main conversation delegates through the shipped bundle, receives every outcome, and cannot do the work itself. */
import { afterEach, describe, expect, it } from 'vitest'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { boot, call, cleanup, deliveries, agentOf, eventually, say, type ModelRequest, type Reply } from './helpers/harness.ts'

afterEach(cleanup)

const ASK = 'Fix the login bug, and also update the install guide.'

/** Create two tasks for the person's message, then answer whatever arrives. */
function delegating(request: ModelRequest): Reply {
  const created = request.texts.filter(text => text.startsWith('{"task_id"')).length
  if (created === 0) return { tool: 'task_create', args: { title: 'Fix login', instructions: 'Find and fix the login bug.' } }
  if (created === 1) return { tool: 'task_create', args: { title: 'Install guide', instructions: 'Update the install guide.' } }
  return { text: 'Noted.' }
}

describe('superagent bundle', () => {
  it('turns one message with two requests into two Sessions and brings both results back', async () => {
    const run = await boot((request) => {
      if (request.main) return delegating(request)
      const title = request.texts.some(text => text.includes('task: Fix login')) ? 'login' : 'guide'
      return request.texts.some(text => text.startsWith('{"task_id"'))
        ? { text: 'Done.' }
        : { tool: 'task_report', args: { state: 'ready', summary: `The ${title} work passed its tests.` } }
    })
    say(run.main, ASK)
    await eventually(() => { expect(run.ctx.superagent.list(run.main).map(task => task.state)).toEqual(['ready', 'ready']) })

    const tasks = run.ctx.superagent.list(run.main)
    expect(tasks.map(task => task.title)).toEqual(['Fix login', 'Install guide'])
    expect(new Set([run.main.id, ...tasks.map(task => task.sessionId)]).size).toBe(3)
    for (const task of tasks) {
      const worker = await agentOf(run.ctx, task.sessionId)
      expect(worker.session.header.cwd).toBe(run.workspace)
      expect(run.ctx.agentPresets.composedPreset(worker.ctx)).toBe('superagent-worker')
      const [assigned] = deliveries(worker)
      expect(assigned?.event).toBe('assigned')
      expect(assigned?.text).toContain(`<person_message>\n${ASK}\n</person_message>`)
    }
    // Both results reach the model of the main conversation.
    await eventually(() => {
      const last = run.requests.filter(request => request.main).at(-1)!.texts.join('\n')
      expect(last).toContain('The login work passed its tests.')
      expect(last).toContain('The guide work passed its tests.')
    })
    expect(deliveries(run.main).map(delivery => delivery.event)).toEqual(['report', 'report'])
  })

  it('tells the main conversation about a worker that ends its turn without a report', async () => {
    const run = await boot((request) => {
      if (!request.main) return { text: 'I changed the login handler.' }
      if (request.texts.some(text => text.startsWith('{"task_id"'))) return { text: 'Started.' }
      return { tool: 'task_create', args: { title: 'Fix login', instructions: 'Fix it.' } }
    })
    say(run.main, 'Fix the login bug.')
    await eventually(() => { expect(deliveries(run.main).map(delivery => delivery.event)).toEqual(['unreported-end']) })
    expect(deliveries(run.main)[0]!.text).toContain('stopped working without calling task_report. Its turn ended normally')
    expect(deliveries(run.main)[0]!.text).toContain('I changed the login handler.')
    expect(run.ctx.superagent.list(run.main)[0]).toMatchObject({ state: 'waiting', summary: 'I changed the login handler.' })
  })

  it('lets the main conversation look things up and refuses every change', async () => {
    const run = await boot(() => ({ text: 'Noted.' }))
    for (const name of ['read', 'read_image', 'grep', 'glob', 'web_search', 'web_fetch', 'write', 'edit', 'apply_patch']) {
      run.ctx.tools.register(defineTool({
        name, description: name, parameters: {}, output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
        execute: () => Promise.resolve('ran'),
      }))
    }
    say(run.main, 'What does the readme say?')
    await eventually(() => { expect(run.requests).toHaveLength(1) })
    const lookups = ['read', 'read_image', 'grep', 'glob', 'web_search', 'web_fetch']
    expect(run.requests[0]!.tools).toEqual(expect.arrayContaining(lookups))
    for (const name of lookups) expect((await call(run.ctx, run.main, name)).value).toBe('ran')
    for (const name of ['write', 'edit', 'apply_patch']) {
      expect(run.requests[0]!.tools).not.toContain(name)
      expect((await call(run.ctx, run.main, name)).isError).toBe(true)
    }
  })

  it('refuses a shell command from the main conversation and lets its worker run one', async () => {
    const run = await boot((request) => {
      if (request.main) return request.texts.length > 2 ? { text: 'I cannot.' } : { tool: 'bash', args: { command: 'from-main' } }
      return request.texts.at(-1) === 'ran' ? { text: 'Done.' } : { tool: 'bash', args: { command: 'from-worker' } }
    })
    say(run.main, 'Run the tests.')
    await eventually(() => { expect(run.requests.length).toBeGreaterThan(1) })
    await run.main.whenIdle()
    expect(run.requests[0]!.tools).not.toContain('bash')
    expect(run.requests[0]!.tools).toEqual(expect.arrayContaining(['task_create', 'task_send', 'task_list', 'task_read', 'task_stop']))
    expect(run.commands).toEqual([])
    expect((await call(run.ctx, run.main, 'bash', { command: 'direct' })).isError).toBe(true)
    expect(run.commands).toEqual([])

    await run.ctx.superagent.create(run.main, { title: 'Tests', instructions: 'Run them.' }, new AbortController().signal)
    await eventually(() => { expect(run.commands).toEqual(['from-worker']) })
  })
})
