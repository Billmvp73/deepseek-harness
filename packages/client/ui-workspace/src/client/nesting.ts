/** Session rows that other plugins place under another Session's row. */

import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/**
 * Standing of a nested Session's work, shown when the Session itself neither runs nor awaits the user. `waiting` needs
 * someone's input, `ready` has a result, `failed` and `stopped` ended without one; `working` adds no mark of its own.
 */
export type NestedSessionState = 'working' | 'waiting' | 'ready' | 'failed' | 'stopped'

/** Placement of one Session under another. */
export interface NestedSession {
  /** Session whose row leads the nested row. */
  readonly parentId: SessionId
  readonly state: NestedSessionState
}

/** Nested Sessions by their own id. */
export type SessionNesting = ReadonlyMap<SessionId, NestedSession>

/** Merges the contributed nestings; a Session named by several sources follows the earliest registration. */
export class SessionNestings {
  private readonly sources = new Set<ObservableSnapshot<SessionNesting>>()
  private readonly store = createSnapshotStore<SessionNesting>(new Map())
  /** Current merged nesting. */
  readonly merged: ObservableSnapshot<SessionNesting> = this.store

  /**
   * Follow one source until the disposer runs.
   * @param source - nesting owned by the contributing plugin.
   * @returns disposer withdrawing the source's nesting.
   */
  add(source: ObservableSnapshot<SessionNesting>): () => void {
    this.sources.add(source)
    const unsubscribe = source.subscribe(() => { this.publish() })
    this.publish()
    return () => {
      unsubscribe()
      this.sources.delete(source)
      this.publish()
    }
  }

  private publish(): void {
    const merged = new Map<SessionId, NestedSession>()
    for (const source of this.sources) {
      for (const [id, nested] of source.getSnapshot()) if (!merged.has(id)) merged.set(id, nested)
    }
    this.store.set(merged)
  }
}
