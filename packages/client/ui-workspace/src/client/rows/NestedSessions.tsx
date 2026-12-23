/** Session rows with the rows nested under them: expansion, the visible part of a long list, and their shared row props. */
import { type ComponentProps, type CSSProperties, useCallback, useMemo, useState } from 'react'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { nestedActive, nestedNeedsAttention, type SessionNode } from '../tree.ts'
import { SessionNodeItem } from './Rows.tsx'
import css from './WorkspaceBrowser.module.css'

/** Nested rows shown before "Show more" while none beyond them is unfinished or current. */
const NESTED_ROWS_BASE = 5
/** Indentation of nested rows relative to their parent row, in pixels. */
const NESTED_INDENT = 16

/** Expansion the user chose, by parent row; it lasts as long as the browsing region is mounted. */
export interface NestedExpansion {
  /** Explicit choices; a row without one follows its default. */
  readonly expanded: Readonly<Record<string, boolean>>
  /** Rows whose nested list shows every entry. */
  readonly full: Readonly<Record<string, boolean>>
  /** Record the user's choice for one parent row; collapsing also shortens its list again. */
  readonly setExpanded: (parentId: SessionId, expanded: boolean) => void
  /** Show every nested row of one parent, or only the leading ones. */
  readonly setFull: (parentId: SessionId, full: boolean) => void
}

/**
 * Hold the expansion of nested rows.
 * @returns current choices and their setters; the setters keep their identity.
 */
export function useNestedExpansion(): NestedExpansion {
  const [expanded, setExpandedRows] = useState<Readonly<Record<string, boolean>>>({})
  const [full, setFullRows] = useState<Readonly<Record<string, boolean>>>({})
  const setFull = useCallback((parentId: SessionId, value: boolean): void => {
    setFullRows(rows => ({ ...rows, [parentId]: value }))
  }, [])
  const setExpanded = useCallback((parentId: SessionId, value: boolean): void => {
    setExpandedRows(rows => ({ ...rows, [parentId]: value }))
    if (!value) setFull(parentId, false)
  }, [setFull])
  return useMemo(() => ({ expanded, full, setExpanded, setFull }), [expanded, full, setExpanded, setFull])
}

/** What one parent row shows below itself. */
export interface NestedRows {
  /** Every row nested under the parent. */
  readonly all: readonly SessionNode[]
  readonly expanded: boolean
  readonly rows: readonly SessionNode[]
  /** Nested rows behind "Show more"; zero when every row fits or is shown. */
  readonly hiddenCount: number
  /** Whether "Show less" can shorten the list. */
  readonly shortenable: boolean
}

/**
 * Select the nested rows one parent shows. Without a user choice, the list is open while it holds unfinished work or
 * the viewed Session, or while its parent is viewed.
 * @param node - top-level row.
 * @param expansion - user choices.
 * @param currentId - viewed Session.
 * @returns the visible nested rows, or undefined for a row without any.
 */
export function nestedRowsOf(node: SessionNode, expansion: NestedExpansion, currentId: string | undefined): NestedRows | undefined {
  const { nested } = node
  if (nested === undefined) return undefined
  const required = nested.findLastIndex(child => nestedNeedsAttention(child) || nestedActive(child) || child.id === currentId) + 1
  const expanded = expansion.expanded[node.id] ?? (required > 0 || node.id === currentId)
  if (!expanded) return { all: nested, expanded, rows: [], hiddenCount: 0, shortenable: false }
  const limit = Math.max(NESTED_ROWS_BASE, required)
  const full = expansion.full[node.id] === true
  const rows = full ? nested : nested.slice(0, limit)
  return { all: nested, expanded, rows, hiddenCount: nested.length - rows.length, shortenable: full && nested.length > limit }
}

/**
 * List the animation keys of one row and everything it shows below itself, in DOM order.
 * @param node - top-level row.
 * @param expansion - user choices.
 * @param currentId - viewed Session.
 * @returns keys matching the rendered `data-row-key` attributes.
 */
export function sessionRowKeys(node: SessionNode, expansion: NestedExpansion, currentId: string | undefined): string[] {
  const nested = nestedRowsOf(node, expansion, currentId)
  return [
    `session:${node.id}`,
    ...(nested?.rows.map(child => `session:${child.id}`) ?? []),
    ...(nested !== undefined && (nested.hiddenCount > 0 || nested.shortenable) ? [`nested-overflow:${node.id}`] : []),
  ]
}

/**
 * One top-level Session row followed by the rows nested under it. Nested rows open, rename, and offer the row menu
 * like any other, but cannot be reordered.
 * @param props - props of the top-level row, the nested expansion, the row indentation in pixels, and the reveal target.
 * @param props.expansion - user choices of the browsing region.
 * @param props.indent - indentation of the top-level row in pixels.
 * @param props.revealSessionId - Session chosen from search, scrolled into view when it is one of these rows.
 * @returns the row and its nested group.
 */
export function SessionRows({ expansion, indent, revealSessionId, ...row }: ComponentProps<typeof SessionNodeItem> & {
  readonly expansion: NestedExpansion
  readonly indent: number
  readonly revealSessionId: SessionId | undefined
}) {
  const { node, currentId, onReveal, drag: _drag, ...shared } = row
  const nested = nestedRowsOf(node, expansion, currentId)
  const revealed = (candidate: SessionNode) => candidate.id === revealSessionId ? onReveal : undefined
  if (nested === undefined) return <SessionNodeItem {...row} onReveal={revealed(node)} />
  const { expanded, rows, hiddenCount, shortenable } = nested
  // A folded list hides the viewed row, so its parent carries the highlight.
  const holdsCurrent = !expanded && nested.all.some(child => child.id === currentId)
  return (
    <>
      <SessionNodeItem
        {...row}
        onReveal={revealed(node)}
        currentId={holdsCurrent ? node.id : currentId}
        nestedToggle={{ count: nested.all.length, expanded, onToggle: () => { expansion.setExpanded(node.id, !expanded) } }}
      />
      {expanded && (
        <div role="group" className={css.nestedRows} style={{ '--dsh-workspace-indent': `${indent + NESTED_INDENT}px` } as CSSProperties}>
          {rows.map(child => (
            <SessionNodeItem key={child.id} {...shared} node={child} currentId={currentId} onReveal={revealed(child)} />
          ))}
          {(hiddenCount > 0 || shortenable) && (
            <button
              type="button"
              className={css.sessionOverflowButton}
              data-row-key={`nested-overflow:${node.id}`}
              aria-expanded={shortenable}
              onClick={() => { expansion.setFull(node.id, !shortenable) }}
            >
              {shortenable ? shared.t('sessions.collapse') : shared.t('nested.more', { n: hiddenCount })}
            </button>
          )}
        </div>
      )}
    </>
  )
}
