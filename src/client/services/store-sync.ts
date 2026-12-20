import { messageOf } from './ajax'
import { SessionExpiredError } from './installer'
import { isRemoteTarget, withTargetLock } from './target'
import {
    RemoteUnreachableError,
    errorDetail,
    parseBody,
    unwrapResult,
    viaProxy,
    type RestOutcome,
} from './rest-transport'

/**
 * Store sync, driven exactly like the native Application Manager "Sync" button:
 * the browser calls the platform's own App Manager REST endpoint under the
 * signed-in admin's session (same pattern as the CICD install call). The
 * platform runs the sync in its own background worker and returns a tracker
 * id, which is then polled until it completes. Nothing is written by this app.
 *
 * When a remote target instance is selected, the same calls go through the
 * server-side proxy (remoteRest ops sync_trigger / sync_status).
 */
const ENDPOINT = '/api/sn_appclient/v1/appmanager/sync_apps'
const REQUEST_TIMEOUT = 60_000
const POLL_MS = 3_000
/** A full sync measured ~2 min on ~1,300 apps; leave generous headroom. */
const SYNC_WAIT_CAP_MS = 30 * 60_000

export interface StoreSyncStatus {
    isComplete?: boolean
    /** 0-100 as reported by the platform (0 also means "not started yet"). */
    appsSyncProgress?: number | string
    errorMessage?: string
    appsLastSyncTime?: string
}

export interface StoreSyncHooks {
    onProgress(percent: number): void
    isAborted(): boolean
}

const sleep = (ms: number) => new Promise<void>((resolve) => window.setTimeout(resolve, ms))

/** Local path: unchanged direct fetch under the admin's session. */
async function fetchSync(params: Record<string, string>): Promise<RestOutcome> {
    const query = new URLSearchParams(params).toString()
    const controller = new AbortController()
    const timer = window.setTimeout(() => controller.abort(), REQUEST_TIMEOUT)
    let response: Response
    try {
        response = await fetch(`${ENDPOINT}?${query}`, {
            method: 'GET',
            credentials: 'same-origin',
            signal: controller.signal,
            headers: { 'X-UserToken': window.g_ck ?? '', Accept: 'application/json' },
        })
    } catch (error) {
        if (controller.signal.aborted) throw new Error('The Store sync request timed out before the instance replied.')
        throw new Error(`Could not reach the Store sync API: ${messageOf(error)}`)
    } finally {
        window.clearTimeout(timer)
    }

    if (response.status === 401) throw new SessionExpiredError()

    const text = await response.text()
    return { status: response.status, payload: parseBody(text), text }
}

/** Remote path: server-side proxy; 401 becomes RemoteAuthError inside viaProxy. */
async function proxySync(trackerId?: string): Promise<RestOutcome> {
    try {
        return trackerId ? await viaProxy('sync_status', { tracker_id: trackerId }) : await viaProxy('sync_trigger')
    } catch (error) {
        if (error instanceof RemoteUnreachableError) {
            throw new Error(`Could not reach the Store sync API on the remote instance: ${error.message}`)
        }
        throw error
    }
}

/** Shared downstream handling for both transports. */
async function callSync<T>(trackerId?: string): Promise<T> {
    const outcome = isRemoteTarget()
        ? await proxySync(trackerId)
        : await fetchSync(
              trackerId
                  ? { request_type: 'get_apps_sync_status', tracker_id: trackerId }
                  : { request_type: 'trigger_apps_sync' },
          )
    if (outcome.status < 200 || outcome.status >= 300) {
        const reason =
            outcome.status === 403
                ? 'You are not allowed to run a Store sync (the snc_internal and admin roles are required).'
                : errorDetail(outcome)
        throw new Error(`Store sync request failed (HTTP ${outcome.status}): ${reason}`)
    }
    return unwrapResult<T>(outcome.payload)
}

const percentOf = (value: unknown) => {
    const numeric = Number(value)
    return Number.isFinite(numeric) ? Math.min(100, Math.max(0, Math.round(numeric))) : 0
}

/** Starts a Store sync and resolves when the platform reports it complete. */
export function runStoreSync(hooks: StoreSyncHooks): Promise<StoreSyncStatus> {
    return withTargetLock('A Store sync is running.', () => runStoreSyncLocked(hooks))
}

async function runStoreSyncLocked(hooks: StoreSyncHooks): Promise<StoreSyncStatus> {
    const started = await callSync<{ trackerId?: string }>()
    const trackerId = String(started?.trackerId ?? '').trim()
    if (!trackerId) throw new Error('The platform did not return a tracker id for the Store sync.')

    const deadline = Date.now() + SYNC_WAIT_CAP_MS
    let highest = 0
    hooks.onProgress(0)
    for (;;) {
        await sleep(POLL_MS)
        if (hooks.isAborted()) return {}
        const status = await callSync<StoreSyncStatus>(trackerId)
        if (status?.isComplete) {
            hooks.onProgress(100)
            if (status.errorMessage) throw new Error(`The Store sync finished with an error: ${status.errorMessage}`)
            return status
        }
        highest = Math.max(highest, percentOf(status?.appsSyncProgress))
        hooks.onProgress(highest)
        if (Date.now() > deadline) {
            throw new Error(
                'The Store sync is still running after 30 minutes. It continues server-side — refresh this page later.',
            )
        }
    }
}
