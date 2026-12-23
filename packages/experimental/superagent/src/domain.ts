/** Durable task records of the superagent service. */

import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { defineDomain, type DomainTableSpec } from '@deepseek-ai/dsh-storage-domain'
import { z } from 'zod'
import type { TaskId, TaskRecord } from './types.ts'

const tasks: DomainTableSpec<TaskId, TaskRecord> = {
  valueSchema: z.object({
    id: z.string().transform(brandString<TaskId>),
    mainSessionId: z.string().transform(brandString<SessionId>),
    sessionId: z.string().transform(brandString<SessionId>),
    title: z.string(),
    state: z.enum(['working', 'waiting', 'ready', 'failed', 'stopped']),
    summary: z.string().exactOptional(),
    needs: z.string().exactOptional(),
    files: z.enum(['copy', 'direct', 'read']).exactOptional(),
    checkout: z.object({ path: z.string(), branch: z.string(), baseCommit: z.string() }).strict().exactOptional(),
    checkoutRefusal: z.string().exactOptional(),
    createdAt: z.number(),
    updatedAt: z.number(),
  }).strict(),
}

/** One record per task, kept after the task ends. */
export const superagentDomain = defineDomain({ name: 'superagent', version: 1, tables: { tasks } })
