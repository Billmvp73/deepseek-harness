/** Browser half: places every task's Session under its main conversation in the sidebar. */
import type { Context } from '@deepseek-ai/cordis'
import remote from '@deepseek-ai/dsh-superagent/remote'
import { mountTaskPlacement } from './mount.ts'

export { inject } from './mount.ts'

/**
 * Follow the Host's tasks and place their Sessions.
 * @param ctx - browser plugin context.
 * @returns disposer joining placement and Remote withdrawal.
 */
export async function apply(ctx: Context): Promise<() => Promise<void>> {
  return await mountTaskPlacement(ctx, remote)
}
