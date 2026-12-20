import { remoteRest, type RemoteRestOp } from './api'
import { AjaxError, TargetError, messageOf } from './ajax'

/**
 * Shared shape for the platform REST calls (Store sync, CICD install, App
 * Manager batch APIs). The local path (direct fetch under the admin's session)
 * and the remote path (server-side proxy `remoteRest`) both produce the same
 * { status, payload, text } tuple so the downstream parsing is identical.
 */
export interface RestOutcome {
    status: number
    /** Parsed JSON body (the full envelope, e.g. { result: {...} }), or null. */
    payload: unknown
    /** Raw body text, used for error details. */
    text: string
}

/** The remote instance rejected the stored credentials (HTTP 401 from the remote). */
export class RemoteAuthError extends Error {
    constructor() {
        super(
            'The remote instance rejected the stored credentials (HTTP 401). Check the user name and password in Manage instances, then try again.',
        )
        this.name = 'RemoteAuthError'
    }
}

/** The proxy could not reach the remote instance at all (or timed out). */
export class RemoteUnreachableError extends Error {
    readonly retryable: boolean
    constructor(message: string, retryable = true) {
        super(message)
        this.name = 'RemoteUnreachableError'
        this.retryable = retryable
    }
}

export const parseBody = (text: string): unknown => {
    try {
        return text ? JSON.parse(text) : null
    } catch {
        return null
    }
}

/** Calls the remote proxy and maps its answer to a RestOutcome (401 -> RemoteAuthError). */
export async function viaProxy(op: RemoteRestOp, args: Record<string, unknown> = {}): Promise<RestOutcome> {
    let result: Awaited<ReturnType<typeof remoteRest>>
    try {
        result = await remoteRest(op, args)
    } catch (error) {
        // Invalid / inactive target: keep the clear "Target instance unavailable" error as is.
        if (error instanceof TargetError) throw error
        const retryable = error instanceof AjaxError ? error.retryable : true
        throw new RemoteUnreachableError(messageOf(error), retryable)
    }
    const status = Number(result?.status ?? 0)
    if (!status) {
        throw new RemoteUnreachableError(
            `Could not reach the remote instance: ${result?.error || 'no response from the remote instance.'}`,
        )
    }
    if (status === 401) throw new RemoteAuthError()
    let payload: unknown = result.body ?? null
    if (typeof payload === 'string') payload = parseBody(payload) ?? payload
    const text =
        typeof result.body === 'string'
            ? result.body
            : result.body !== undefined && result.body !== null
              ? JSON.stringify(result.body)
              : result.error || ''
    return { status, payload, text }
}

/** Unwraps the `{ result: ... }` envelope exactly like the direct fetch path. */
export function unwrapResult<T>(payload: unknown): T {
    const envelope = payload as { result?: T } | null
    return ((envelope && typeof envelope === 'object' && 'result' in envelope ? envelope.result : payload) ?? {}) as T
}

/** Error detail as the platform REST APIs report it. */
export function errorDetail(outcome: RestOutcome): string {
    const detail = outcome.payload as { error?: { message?: string; detail?: string } } | null
    return (
        detail?.error?.message || detail?.error?.detail || outcome.text.slice(0, 300) || `HTTP ${outcome.status}`
    )
}
