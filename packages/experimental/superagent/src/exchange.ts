/** Host-only Session projection of the words a delegation or an automatic report quotes. */

import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import { z } from 'zod'

/** Current quotable words of one Session. */
export interface ExchangeState {
  /** Text of each message the person sent since the latest Turn started, in order. */
  readonly personMessages: readonly string[]
  /** Text of the latest assistant message that has any. */
  readonly latestReply: string | null
  /** Whether `latestReply` belongs to the latest Turn. */
  readonly repliedInTurn: boolean
}

const exchangeStateSchema: z.ZodType<ExchangeState> = z.object({
  personMessages: z.array(z.string()),
  latestReply: z.string().nullable(),
  repliedInTurn: z.boolean(),
}).strict()

/** Join the text blocks of one message; other blocks are named so their absence is visible. */
function textOf(content: readonly ContentBlock[]): string {
  return content.map(block => (block.type === 'text' ? block.text : `[${block.type} not forwarded]`)).join('\n')
}

/** Projection of {@link ExchangeState}; holds one Turn's messages from the person and one reply. */
export const exchangeProjection = {
  key: 'superagentExchange',
  stateVersion: 1,
  stateSchema: exchangeStateSchema,
  init: (): ExchangeState => ({ personMessages: [], latestReply: null, repliedInTurn: false }),
  apply: (state: ExchangeState, event: SessionEvent): ExchangeState => {
    if (event.type === 'turn/start') {
      return state.personMessages.length === 0 && !state.repliedInTurn ? state : { ...state, personMessages: [], repliedInTurn: false }
    }
    if (event.type === 'user/message' && event.data.source.kind === 'user') {
      return { ...state, personMessages: [...state.personMessages, textOf(event.data.content)] }
    }
    if (event.type !== 'assistant/message') return state
    const reply = event.data.message.content.flatMap(block => (block.type === 'text' ? [block.text] : [])).join('\n').trim()
    return reply === '' ? state : { ...state, latestReply: reply, repliedInTurn: true }
  },
} satisfies ProjectionDefinition<'superagentExchange', ExchangeState>
