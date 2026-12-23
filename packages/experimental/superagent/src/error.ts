/** Structured refusals of the superagent service. */

import { HarnessError } from '@deepseek-ai/dsh-error'

/** Failures callers distinguish without parsing a display message. */
export type SuperagentErrorCode =
  | 'SUPERAGENT_DIRECTORY_BUSY'
  | 'SUPERAGENT_NESTED_TASK'
  | 'SUPERAGENT_NO_PROJECT'
  | 'SUPERAGENT_NOT_A_WORKER'
  | 'SUPERAGENT_NOTE_NOT_FOUND'
  | 'SUPERAGENT_NOTES_FULL'
  | 'SUPERAGENT_SESSION_ARCHIVED'
  | 'SUPERAGENT_TASK_NOT_FOUND'
  | 'SUPERAGENT_TASK_STOPPED'

/** Rejection before any message was delivered. */
export class SuperagentError extends HarnessError {
  override readonly code: SuperagentErrorCode

  /**
   * @param message - actionable description of the refusal.
   * @param code - stable failure classification.
   */
  constructor(message: string, code: SuperagentErrorCode) {
    super(message, code)
    this.code = code
  }
}
