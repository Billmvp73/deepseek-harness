// @vitest-environment jsdom
/** The browser half places task Sessions while the Peer may watch them, survives stream failures, and leaves with the plugin. */
import { Context, Service } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RemoteStreamOptions } from '@deepseek-ai/dsh-api-gateway/client'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import { StaticRemoteAccess } from '@deepseek-ai/dsh-client-test-runtime'
import type { SessionNesting } from '@deepseek-ai/dsh-client-ui-workspace/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import { inject, mountTaskPlacement } from '../src/client/mount.ts'
import type { SuperagentView, TaskState } from '../src/types.ts'

const contribution: TypertRemoteContribution = { package: '@deepseek-ai/dsh-superagent', descriptors: [] }
const contexts: Context[] = []

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  vi.useRealTimers()
  vi.doUnmock('@deepseek-ai/dsh-superagent/remote')
})

/** Single-consumer stream the spec drives frame by frame. */
function scriptedStream() {
  const pending: Array<{ value: SuperagentView } | { error: Error } | { end: true }> = []
  let wake: (() => void) | undefined
  const accept = vi.fn()
  const stream = {
    dispose: vi.fn(() => Promise.resolve()),
    async *[Symbol.asyncIterator]() {
      for (;;) {
        const next = pending.shift()
        if (next === undefined) {
          await new Promise<void>((resolve) => { wake = resolve })
          continue
        }
        if ('error' in next) throw next.error
        if ('end' in next) return
        yield { generation: 1, value: next.value, signal: new AbortController().signal, accept }
      }
    },
  }
  return {
    stream, accept,
    push(value: SuperagentView) { pending.push({ value }); wake?.() },
    fail(error: Error) { pending.push({ error }); wake?.() },
    end() { pending.push({ end: true }); wake?.() },
  }
}

const session = (id: string) => brandString<SessionId>(id)
const viewOf = (state: TaskState): SuperagentView => ({ tasks: [{ mainSessionId: session('main'), sessionId: session('worker'), state }] })

function fixture(allowed = true) {
  const ctx = new Context()
  contexts.push(ctx)
  const streams: Array<ReturnType<typeof scriptedStream>> = []
  const options: Array<RemoteStreamOptions<SuperagentView>> = []
  const unmount = vi.fn(() => Promise.resolve())
  class TestRemote extends Service {
    constructor() { super(ctx, 'remote') }
    $mount(value: TypertRemoteContribution) { expect(value).toBe(contribution); return Promise.resolve(unmount) }
    $stream(value: RemoteStreamOptions<SuperagentView>) {
      options.push(value)
      const script = scriptedStream()
      streams.push(script)
      return script.stream
    }
  }
  new TestRemote()
  const watch = vi.fn()
  ctx.provide('remote.superagent', { watch } as never)
  const sources = new Set<ObservableSnapshot<SessionNesting>>()
  ctx.provide('uiWorkspace', {
    nestSessions: (source: ObservableSnapshot<SessionNesting>) => { sources.add(source); return () => { sources.delete(source) } },
  } as never)
  new StaticRemoteAccess(ctx, () => allowed)
  const info = vi.spyOn(ctx.logger, 'info').mockImplementation(() => {})
  const placed = () => [...sources].map(source => Object.fromEntries(source.getSnapshot()))
  return { ctx, streams, options, unmount, watch, info, placed }
}

const placement = (state: TaskState) => [{ worker: { parentId: 'main', state } }]

describe('plugin body', () => {
  it('places task Sessions from the stream and withdraws everything on disposal', async () => {
    const run = fixture()
    const dispose = await mountTaskPlacement(run.ctx, contribution)
    await vi.waitFor(() => { expect(run.streams).toHaveLength(1) })
    expect(run.placed()).toEqual([{}])
    const signal = new AbortController().signal
    run.options[0]!.open(signal)
    expect(run.watch).toHaveBeenCalledWith(signal)
    expect(run.options[0]!.ended(true).message).toBe('superagent task stream ended')
    run.streams[0]!.push(viewOf('waiting'))
    await vi.waitFor(() => { expect(run.placed()).toEqual(placement('waiting')) })
    expect(run.streams[0]!.accept).toHaveBeenCalledOnce()
    await dispose()
    expect(run.placed()).toEqual([])
    expect(run.unmount).toHaveBeenCalledOnce()
    run.streams[0]!.fail(new Error('closed'))
    await vi.waitFor(() => { expect(run.streams[0]!.stream.dispose).toHaveBeenCalledTimes(2) })
    expect(run.info).not.toHaveBeenCalled()
    expect(run.streams).toHaveLength(1)
  })

  it('keeps the placement while a stopped stream is reopened with backoff', async () => {
    const run = fixture()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    await mountTaskPlacement(run.ctx, contribution)
    await vi.waitFor(() => { expect(run.streams).toHaveLength(1) })
    run.streams[0]!.push(viewOf('working'))
    await vi.waitFor(() => { expect(run.placed()).toEqual(placement('working')) })
    run.streams[0]!.fail(new Error('service unavailable'))
    await vi.waitFor(() => { expect(run.streams[0]!.stream.dispose).toHaveBeenCalled() })
    expect(run.info).toHaveBeenCalledWith('superagent: task stream stopped; reopening it', new Error('service unavailable'))
    expect(run.placed()).toEqual(placement('working'))
    await vi.advanceTimersByTimeAsync(1_000)
    expect(run.streams).toHaveLength(2)
    run.streams[1]!.end()
    await vi.waitFor(() => { expect(run.streams[1]!.stream.dispose).toHaveBeenCalled() })
    await vi.advanceTimersByTimeAsync(1_000)
    expect(run.streams).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(run.streams).toHaveLength(3)
  })

  it('places nothing for a Peer that may not watch', async () => {
    const run = fixture(false)
    await mountTaskPlacement(run.ctx, contribution)
    expect(run.streams).toEqual([])
    expect(run.placed()).toEqual([])
  })

  it('loads the browser entry through its generated Remote contribution', async () => {
    const run = fixture()
    vi.doMock('@deepseek-ai/dsh-superagent/remote', () => ({ default: contribution }))
    const browser = await import('../src/client/index.ts')
    expect(browser.inject).toEqual(inject)
    const fiber = run.ctx.plugin({ inject: [...browser.inject], apply: browser.apply })
    await fiber
    expect(run.placed()).toEqual([{}])
    await fiber.dispose()
    expect(run.placed()).toEqual([])
  })
})
