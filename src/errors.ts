export type ErrorCode =
  | 'RUNTIME'
  | 'CHROME_NOT_FOUND'
  | 'CHROME_EXITED'
  | 'PROFILE_IN_USE'
  | 'PORT_IN_USE'
  | 'NOT_RUNNING'
  | 'NETWORK'
  | 'CDP_CLOSED'
  | 'TIMEOUT'
  | 'PAGE_UNRESPONSIVE'
  | 'NO_TARGET'
  | 'STALE'
  | 'AMBIGUOUS'
  | 'NOT_INTERACTABLE'
  | 'INPUT_MISMATCH'
  | 'DIALOG_PENDING'
  | 'EVAL_ERROR'
  | 'SCRIPT_ERROR'
  | 'INVALID_DECISION'
  | 'MODEL_ERROR'
  | 'NEEDS_TEXT'

export interface ErrorInfo {
  /** True when repeating the same call can work without changing the approach. */
  retryable: boolean
  /** What to do next, when the message itself does not already say. */
  hint?: string
}

/**
 * One place that answers "can this be retried?" for every code, so the agent
 * loop, `--json` output and the skills all agree. The message that reaches a
 * human stays the caller's, because it knows the element and the page.
 */
const INFO: Record<ErrorCode, ErrorInfo> = {
  RUNTIME: { retryable: false },
  CHROME_NOT_FOUND: { retryable: false, hint: 'pass --chrome <path>, or set CHROME_PATH' },
  CHROME_EXITED: { retryable: false },
  PROFILE_IN_USE: { retryable: false, hint: 'run chrome-use stop, or pass another --profile' },
  PORT_IN_USE: { retryable: false, hint: 'pass --port with a free port' },
  NOT_RUNNING: { retryable: false, hint: 'run chrome-use start' },
  NETWORK: { retryable: false, hint: 'restart Chrome with -x <proxy> when the network needs one' },
  CDP_CLOSED: { retryable: true, hint: 'run the command again; a closed connection is not a page state' },
  TIMEOUT: { retryable: true, hint: 'take a snapshot to see what the page shows now' },
  PAGE_UNRESPONSIVE: {
    retryable: false,
    hint: 'if a dialog is showing, answer it with chrome-use dialog accept|dismiss; otherwise take a snapshot',
  },
  NO_TARGET: { retryable: false, hint: 'run chrome-use status to list tabs' },
  STALE: { retryable: false, hint: 'take a new snapshot and act on a ref from it' },
  AMBIGUOUS: { retryable: false, hint: 'use a ref from snap, or a more specific target' },
  NOT_INTERACTABLE: { retryable: false, hint: 'close the overlay, or pick another target' },
  INPUT_MISMATCH: { retryable: false, hint: 'read the message and the page; do not retype the same value' },
  DIALOG_PENDING: { retryable: false, hint: 'answer it: chrome-use dialog accept | chrome-use dialog dismiss' },
  EVAL_ERROR: { retryable: false },
  SCRIPT_ERROR: { retryable: false },
  INVALID_DECISION: { retryable: true, hint: 'rerun; if it repeats, inspect the request with --dry-run' },
  MODEL_ERROR: { retryable: false },
  NEEDS_TEXT: { retryable: false, hint: 'rerun with --fill "Field=value"' },
}

export class ChromeUseError extends Error {
  code: ErrorCode
  retryable: boolean
  hint?: string

  constructor(code: ErrorCode, message: string) {
    super(message)
    this.name = 'ChromeUseError'
    this.code = code
    this.retryable = INFO[code].retryable
    this.hint = INFO[code].hint
  }
}

export function fail(code: ErrorCode, message: string): never {
  throw new ChromeUseError(code, message)
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
