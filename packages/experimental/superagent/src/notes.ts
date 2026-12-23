/** Durable notes of one project, shared by every main conversation and worker of its Workspace. */

import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { defineDomain, type Domain, type DomainTableSpec } from '@deepseek-ai/dsh-storage-domain'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { z } from 'zod'
import { SuperagentError } from './error.ts'
import type { NoteId, ProjectNote } from './types.ts'

/** Notes of one Workspace and when each conversation last changed them. */
interface ProjectNotesRecord {
  readonly notes: readonly ProjectNote[]
  /** Epoch milliseconds of the latest change by each Session. */
  readonly changedAt: Readonly<Record<string, number>>
}

const projects: DomainTableSpec<WorkspaceId, ProjectNotesRecord> = {
  valueSchema: z.object({
    notes: z.array(z.object({
      id: z.string().transform(brandString<NoteId>),
      text: z.string(),
      updatedAt: z.number(),
    }).strict()),
    changedAt: z.record(z.string(), z.number()),
  }).strict(),
}

/** One record per Workspace that has or had notes. */
export const notesDomain = defineDomain({ name: 'superagent_notes', version: 1, tables: { projects } })

const EMPTY: ProjectNotesRecord = { notes: [], changedAt: {} }

/** Notes of every Workspace. A change resolves after it is stored. */
export class ProjectNotes {
  private changes: Promise<unknown> = Promise.resolve()

  private constructor(private readonly domain: Domain<typeof notesDomain>, private readonly maxChars: number) {}

  /**
   * Open the stored notes for the lifetime of `ctx`.
   * @param ctx - owner of the storage domain.
   * @param maxChars - most characters all notes of one Workspace may have together.
   * @returns the notes.
   */
  static async open(ctx: Context, maxChars: number): Promise<ProjectNotes> {
    const domain = await ctx.storageDomain.open(notesDomain)
    const notes = new ProjectNotes(domain, maxChars)
    ctx.effect(() => async () => {
      await notes.changes
      await domain.close()
    }, 'superagent: notes storage')
    return notes
  }

  /**
   * Read the notes of a Workspace.
   * @param project - Workspace.
   * @returns its notes, oldest first.
   */
  list(project: WorkspaceId): readonly ProjectNote[] {
    return this.record(project).notes
  }

  /**
   * Whether a Session other than `reader` changed the notes.
   * @param project - Workspace.
   * @param reader - Session whose own changes do not count.
   * @param since - epoch milliseconds.
   * @returns true when another Session changed them at or after `since`.
   */
  changedByOthers(project: WorkspaceId, reader: SessionId, since: number): boolean {
    return Object.entries(this.record(project).changedAt).some(([writer, at]) => writer !== reader && at >= since)
  }

  /**
   * Add a note, or replace the text of an existing one.
   * @param project - Workspace.
   * @param writer - Session that makes the change.
   * @param text - complete text of the note.
   * @param replaces - note to replace.
   * @returns the stored note.
   * @throws SuperagentError when `replaces` is unknown or the notes would exceed their size limit.
   */
  save(project: WorkspaceId, writer: SessionId, text: string, replaces?: string): Promise<ProjectNote> {
    return this.change(project, writer, (notes, now) => {
      const id = replaces === undefined ? brandString<NoteId>(`note-${randomUUID().slice(0, 8)}`) : find(notes, replaces).id
      const note: ProjectNote = { id, text, updatedAt: now }
      const next = replaces === undefined ? [...notes, note] : notes.map(kept => (kept.id === id ? note : kept))
      const size = next.reduce((total, { text: { length } }) => total + length, 0)
      if (size > this.maxChars) {
        throw new SuperagentError(
          `the notes of this project would have ${String(size)} characters; the limit is ${String(this.maxChars)}. Shorten or delete notes first`,
          'SUPERAGENT_NOTES_FULL',
        )
      }
      return { notes: next, result: note }
    })
  }

  /**
   * Delete a note.
   * @param project - Workspace.
   * @param writer - Session that makes the change.
   * @param noteId - note to delete.
   * @returns the deleted note.
   * @throws SuperagentError when the note is unknown.
   */
  delete(project: WorkspaceId, writer: SessionId, noteId: string): Promise<ProjectNote> {
    return this.change(project, writer, (notes) => {
      const note = find(notes, noteId)
      return { notes: notes.filter(kept => kept !== note), result: note }
    })
  }

  private record(project: WorkspaceId): ProjectNotesRecord {
    return this.domain.table('projects').get(project) ?? EMPTY
  }

  /** Apply changes one at a time, so that two conversations never overwrite each other's note. */
  private change(
    project: WorkspaceId, writer: SessionId,
    apply: (notes: readonly ProjectNote[], now: number) => { notes: readonly ProjectNote[]; result: ProjectNote },
  ): Promise<ProjectNote> {
    const change = this.changes.then(async () => {
      const current = this.record(project)
      const now = Date.now()
      const { notes, result } = apply(current.notes, now)
      await this.domain.table('projects').put(project, { notes, changedAt: { ...current.changedAt, [writer]: now } })
      return result
    })
    // The caller receives a failure; later changes still run.
    this.changes = change.catch(() => undefined)
    return change
  }
}

function find(notes: readonly ProjectNote[], noteId: string): ProjectNote {
  const found = notes.find(note => note.id === noteId)
  if (found !== undefined) return found
  throw new SuperagentError(`this project has no note "${noteId}"`, 'SUPERAGENT_NOTE_NOT_FOUND')
}
