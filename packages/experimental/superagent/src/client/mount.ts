/** Remote contribution mounting, the task stream, and the sidebar placement derived from it. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remote-access/client'
import type { RemoteStream } from '@deepseek-ai/dsh-api-gateway/client'
import type { SessionNesting } from '@deepseek-ai/dsh-client-ui-workspace/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type {} from '@deepseek-ai/dsh-superagent/remote'
import type { TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import type { SuperagentView } from '../types.ts'

/** Services the browser half reads. */
export const inject = ['remote', 'remoteAccess', 'uiWorkspace']

/** First delay before reopening a stream that failed terminally; each further failure doubles it. */
const RETRY_BASE_MS = 1_000
/** Longest delay between reopening attempts. */
const RETRY_MAX_MS = 30_000

/**
 * Follow the Host's tasks while the Peer may watch them. A terminal stream failure, such as a reloaded service, keeps
 * the last known placement and opens a new stream after a backoff.
 * @param ctx - Context injecting the mounted `superagent` Remote namespace.
 * @returns disposer stopping the stream and returning the task Sessions to rows of their own.
 */
function follow(ctx: Context): () => void {
  const nesting = createSnapshotStore<SessionNesting>(new Map())
  let stream: RemoteStream<SuperagentView> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let failures = 0
  let stopped = false
  const open = async (): Promise<void> => {
    const current = ctx.remote.$stream<SuperagentView>({
      name: 'Superagent tasks',
      open: signal => ctx.remote.superagent.watch(signal),
      ended: () => /* plain-error: internal stream end; follow() logs it and reopens the stream */ new Error('superagent task stream ended'),
    })
    stream = current
    try {
      for await (const frame of current) {
        failures = 0
        nesting.set(new Map(frame.value.tasks.map(task => [task.sessionId, { parentId: task.mainSessionId, state: task.state }])))
        frame.accept()
      }
    } catch (error) {
      if (!stopped) ctx.logger.info('superagent: task stream stopped; reopening it', error)
    }
    await current.dispose()
    if (stopped) return
    timer = setTimeout(() => { void open() }, Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** failures++))
  }
  void open()
  const withdraw = ctx.uiWorkspace.nestSessions(nesting)
  return () => {
    stopped = true
    clearTimeout(timer)
    withdraw()
    void stream?.dispose()
  }
}

/**
 * Mount the generated Remote contribution, then the placement that calls it.
 * @param ctx - browser plugin context.
 * @param contribution - generated `superagent` Remote definitions.
 * @returns disposer withdrawing the placement before the Remote namespace.
 */
export async function mountTaskPlacement(ctx: Context, contribution: TypertRemoteContribution): Promise<() => Promise<void>> {
  const unmountRemote = await ctx.remote.$mount(contribution)
  const placement = ctx.inject(['remote.superagent', ...inject.slice(1)], (scope) => {
    scope.remoteAccess.whenAccess('superagent/watch', () => follow(scope))
  })
  return async () => {
    await placement.dispose()
    await unmountRemote()
  }
}
