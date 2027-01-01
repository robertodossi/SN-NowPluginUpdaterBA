import {
    attachWorker,
    failRow,
    getBatchStatus,
    getInstallActivity,
    requeueConflictRow,
    startInstall,
    type BatchRow,
} from './api'
import { AjaxError, TargetError, messageOf } from './ajax'
import { extractProgressId } from './progress-id'
import { isRemoteTarget, withTargetLock } from './target'
import {
    RemoteAuthError,
    RemoteUnreachableError,
    errorDetail,
    parseBody,
    viaProxy,
    type RestOutcome,
} from './rest-transport'

/** Errors that make every further row fail the same way: stop the whole launch. */
const isFatalLaunchError = (error: unknown) =>
    error instanceof SessionExpiredError || error instanceof RemoteAuthError || error instanceof TargetError

/**
 * Sequential install launcher.
 *
 * Default path: for every row produced by createBatch this module POSTs the
 * CICD app_repo install endpoint with the admin's own session token, reads the
 * tracker id out of the response and hands it back to the server with
 * attachWorker. When demo data is requested the row is instead started
 * server-side (startInstall -> sn_appclient.AppUpgrader.installAndUpdateApps),
 * which binds the tracker id itself. The platform install API is single-flight,
 * so rows are launched strictly one at a time and the next request is never
 * issued before the current one has resolved.
 */
const INSTALL_ATTEMPTS = 5
const BACKOFF_MS = [1_500, 3_000, 6_000, 12_000]
const POST_TIMEOUT = 120_000

/** "Queue busy"/mutex style failures are normal on a single-flight API. */
const TRANSIENT =
    /mutex|queue|busy|lock|concurren|already (?:in progress|running)|another (?:install|operation)|try again|temporar|timeout|timed out|unavailable|too many/i

export class SessionExpiredError extends Error {
    constructor() {
        super(
            'Your session expired, so the launch was stopped. Reload the page, sign in again and start a new batch — rows that were not launched are still queued.'
        )
        this.name = 'SessionExpiredError'
    }
}

class TransientInstallError extends Error {}

/** startInstall answered {busy:true}: another install is running, the row was left queued. */
class BusyError extends Error {}

/** A sequential row waited longer than ROW_WAIT_CAP_MS. */
class WaitCapError extends Error {}

class AbortedError extends Error {}

/** Sequential mode: poll interval and per-row wait cap (installs can be long). */
const POLL_MS = 10_000
const ROW_WAIT_CAP_MS = 90 * 60_000
/** Automatic re-queues for a demo-data row that lost the install mutex. */
const MUTEX_RETRIES = 1
const MUTEX = /another update operation is being performed/i
const TERMINAL = ['complete', 'failed', 'cancelled'] as const
type TerminalStatus = (typeof TERMINAL)[number]

export const WAIT_PREVIOUS = 'Waiting for the previous install to finish\u2026'
export const WAIT_IDLE = 'Waiting for the instance to be idle\u2026'

export type LaunchRowStatus = 'queued' | 'installing' | TerminalStatus

export interface LaunchHooks {
    /** Mirror a row state change into the UI. */
    onRowState(rowId: string, status: LaunchRowStatus, message: string): void
    /** Called once when the whole launch had to be abandoned. */
    onFatal(message: string): void
    /** Return true to stop launching further rows (component unmounted). */
    isAborted(): boolean
}

export interface LaunchOptions {
    /** Load demo data for apps that ship it (server-side AppUpgrader path). */
    loadDemoData?: boolean
    /** Batch session id — required to follow row states in sequential mode. */
    sessionId?: string
}

interface StartedInstall {
    progressId: string
    /** True when the server already bound the tracker id to the row. */
    attached: boolean
    /** Demo data was actually requested for this row (server confirmed). */
    demoData?: boolean
}

/** Demo data is requested per row: only when the switch is on AND the app ships it. */
export const wantsDemoData = (row: BatchRow, options: LaunchOptions) => Boolean(options.loadDemoData && row.hasDemoData)

/**
 * Sequential mode: when ANY row will use the demo-data (AppUpgrader) path the whole
 * batch runs one install at a time, because AppUpgrader takes the app-install mutex
 * and fails immediately if another install (e.g. a CICD operation) is running.
 */
export const isSequential = (rows: BatchRow[], options: LaunchOptions) =>
    Boolean(options.loadDemoData && rows.some((row) => wantsDemoData(row, options)))

const sleep = (ms: number) => new Promise<void>((resolve) => window.setTimeout(resolve, ms))

/** Remote path: CICD install through the server-side proxy (same downstream handling). */
async function proxyInstall(row: BatchRow): Promise<RestOutcome> {
    try {
        return await viaProxy('cicd_install', { sys_id: row.appId, version: row.target })
    } catch (error) {
        if (error instanceof RemoteUnreachableError) {
            const message = `Could not reach the install API on the remote instance: ${error.message}`
            if (error.retryable || TRANSIENT.test(error.message)) throw new TransientInstallError(message)
            throw new Error(message)
        }
        throw error
    }
}

/** Local path: unchanged direct fetch under the admin's session. */
async function fetchInstall(row: BatchRow): Promise<RestOutcome> {
    const token = window.g_ck ?? ''
    const url =
        `/api/sn_cicd/app_repo/install?sys_id=${encodeURIComponent(row.appId)}` +
        `&version=${encodeURIComponent(row.target)}`

    const controller = new AbortController()
    const timer = window.setTimeout(() => controller.abort(), POST_TIMEOUT)
    let response: Response
    try {
        response = await fetch(url, {
            method: 'POST',
            credentials: 'same-origin',
            signal: controller.signal,
            headers: { 'X-UserToken': token, Accept: 'application/json' },
        })
    } catch (error) {
        if (controller.signal.aborted) {
            throw new TransientInstallError('The install request timed out before the instance replied.')
        }
        throw new TransientInstallError(`Could not reach the install API: ${messageOf(error)}`)
    } finally {
        window.clearTimeout(timer)
    }

    if (response.status === 401) throw new SessionExpiredError()

    const text = await response.text()
    return { status: response.status, payload: parseBody(text), text }
}

async function postInstall(row: BatchRow): Promise<StartedInstall> {
    const outcome = isRemoteTarget() ? await proxyInstall(row) : await fetchInstall(row)
    const { status, payload } = outcome

    if (status < 200 || status >= 300) {
        const detailText = errorDetail(outcome)
        const message = `Install request failed (HTTP ${status}): ${
            status === 403 && isRemoteTarget()
                ? `${detailText} (the user needs the admin / sn_cicd.sys_ci_automation role on the target instance)`
                : detailText
        }`
        if (status >= 500 || status === 429 || TRANSIENT.test(detailText)) {
            throw new TransientInstallError(message)
        }
        throw new Error(message)
    }

    const progressId = extractProgressId(payload)
    if (!progressId) {
        throw new Error(
            'The install was accepted but no progress id could be read from the response, so it cannot be tracked. Check the native Application Manager.'
        )
    }
    return { progressId, attached: false }
}

/** Demo-data path: the server starts the install and binds the tracker itself. */
async function serverInstall(row: BatchRow): Promise<StartedInstall> {
    let result: Awaited<ReturnType<typeof startInstall>>
    try {
        result = await startInstall(row.rowId, true)
    } catch (error) {
        const message = messageOf(error)
        if (error instanceof AjaxError && error.retryable) throw new TransientInstallError(message)
        if (TRANSIENT.test(message)) throw new TransientInstallError(message)
        throw error
    }
    if (result?.busy) {
        // Server refused to call AppUpgrader because another install holds the mutex; row stays queued.
        throw new BusyError(result.error || 'Another application install is running on the instance.')
    }
    if (!result?.ok || !result.progressId) {
        const message = result?.error || 'The server could not start the install.'
        if (TRANSIENT.test(message)) throw new TransientInstallError(message)
        throw new Error(message)
    }
    return { progressId: result.progressId, attached: true, demoData: result.demoData !== false }
}

async function postInstallWithRetry(
    row: BatchRow,
    hooks: LaunchHooks,
    options: LaunchOptions
): Promise<StartedInstall> {
    let lastTransient = ''
    for (let attempt = 0; attempt < INSTALL_ATTEMPTS; attempt += 1) {
        if (hooks.isAborted()) throw new Error('Launch stopped.')
        try {
            return wantsDemoData(row, options) ? await serverInstall(row) : await postInstall(row)
        } catch (error) {
            if (error instanceof SessionExpiredError) throw error
            if (!(error instanceof TransientInstallError)) throw error
            lastTransient = messageOf(error)
            const wait = BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)]
            if (attempt === INSTALL_ATTEMPTS - 1) break
            hooks.onRowState(
                row.rowId,
                'installing',
                `Install queue busy — retrying in ${Math.round(wait / 1000)}s (attempt ${attempt + 2} of ${INSTALL_ATTEMPTS}).`
            )
            await sleep(wait)
        }
    }
    throw new Error(
        lastTransient
            ? `Gave up after ${INSTALL_ATTEMPTS} attempts. Last error: ${lastTransient}`
            : `Gave up after ${INSTALL_ATTEMPTS} attempts.`
    )
}

const minutes = (ms: number) => Math.round(ms / 60_000)

function checkAborted(hooks: LaunchHooks) {
    if (hooks.isAborted()) throw new AbortedError('Launch stopped.')
}

/** Polling errors are tolerated (instance busy during installs) unless the session is gone. */
function rethrowIfFatal(error: unknown) {
    if (error instanceof AjaxError && !error.retryable) {
        if (/session has expired/i.test(error.message)) throw new SessionExpiredError()
        throw error
    }
}

/** Waits until no app install (ours, another batch's, CICD, AppUpgrader…) is active on the instance. */
async function waitForIdle(row: BatchRow, hooks: LaunchHooks, deadline: number, excludeOwnRow = true): Promise<void> {
    for (;;) {
        checkAborted(hooks)
        let detail = ''
        try {
            const activity = await getInstallActivity(excludeOwnRow ? row.rowId : '')
            if (!activity || !(activity.running > 0)) return
            detail = activity.summary ? ` (${activity.summary})` : ` (${activity.running} active)`
        } catch (error) {
            rethrowIfFatal(error)
            detail = ` (could not check: ${messageOf(error)})`
        }
        if (Date.now() > deadline) {
            throw new WaitCapError(
                `The instance stayed busy for more than ${minutes(ROW_WAIT_CAP_MS)} minutes${detail}.`
            )
        }
        hooks.onRowState(row.rowId, 'queued', `${WAIT_IDLE}${detail}`)
        await sleep(POLL_MS)
    }
}

/** Polls getBatchStatus (which reconciles on read) until the row is complete / failed / cancelled. */
async function waitForTerminal(
    row: BatchRow,
    sessionId: string,
    hooks: LaunchHooks,
    deadline: number
): Promise<{ status: TerminalStatus; message: string }> {
    for (;;) {
        checkAborted(hooks)
        await sleep(POLL_MS)
        checkAborted(hooks)
        try {
            const status = await getBatchStatus(sessionId)
            const current = status.rows?.find((entry) => entry.rowId === row.rowId)
            if (current && (TERMINAL as readonly string[]).includes(current.status)) {
                return { status: current.status as TerminalStatus, message: current.message ?? '' }
            }
            if (current) {
                const pct = typeof current.percent === 'number' && current.percent > 0 ? ` ${current.percent}%` : ''
                hooks.onRowState(
                    row.rowId,
                    'installing',
                    `Installing${pct} — the next app starts when this one finishes.${current.message ? ` ${current.message}` : ''}`
                )
            }
        } catch (error) {
            rethrowIfFatal(error)
        }
        if (Date.now() > deadline) {
            throw new WaitCapError(
                `"${row.name}" has not finished after ${minutes(ROW_WAIT_CAP_MS)} minutes; it keeps running server-side.`
            )
        }
    }
}

function requestNoteOf(row: BatchRow, options: LaunchOptions) {
    return wantsDemoData(row, options)
        ? ' (with demo data)'
        : options.loadDemoData
          ? ' (no demo data shipped for this app)'
          : ''
}

/** One row in sequential mode: idle → launch → terminal, with one mutex-conflict re-queue. */
async function runSequentialRow(row: BatchRow, hooks: LaunchHooks, options: LaunchOptions): Promise<void> {
    const sessionId = options.sessionId ?? ''
    const deadline = Date.now() + ROW_WAIT_CAP_MS
    const requestNote = requestNoteOf(row, options)
    let requeues = 0

    for (;;) {
        await waitForIdle(row, hooks, deadline)
        checkAborted(hooks)
        hooks.onRowState(row.rowId, 'installing', `Requesting install${requestNote}\u2026`)

        let started: StartedInstall
        try {
            started = await postInstallWithRetry(row, hooks, options)
        } catch (error) {
            if (error instanceof BusyError) {
                // Server-side guard: another install grabbed the instance first. Row is still queued.
                if (Date.now() > deadline) throw new WaitCapError(error.message)
                hooks.onRowState(row.rowId, 'queued', `${WAIT_IDLE} (${error.message})`)
                await sleep(POLL_MS)
                continue
            }
            throw error
        }
        if (!started.attached) await attachWorker(row.rowId, started.progressId)
        const doneNote = wantsDemoData(row, options)
            ? started.demoData
                ? ' (demo data: yes)'
                : ' (demo data: not available for this app — installed without it)'
            : requestNote
        hooks.onRowState(
            row.rowId,
            'installing',
            `Install accepted — the next app starts when this one finishes.${doneNote}`
        )

        if (!sessionId) {
            // Cannot follow the row without its session: fall back to waiting for an idle instance.
            await sleep(POLL_MS)
            await waitForIdle(row, hooks, deadline, false)
            return
        }

        const final = await waitForTerminal(row, sessionId, hooks, deadline)
        if (
            final.status === 'failed' &&
            wantsDemoData(row, options) &&
            MUTEX.test(final.message) &&
            requeues < MUTEX_RETRIES
        ) {
            requeues += 1
            let requeued = false
            try {
                requeued = Boolean((await requeueConflictRow(row.rowId))?.ok)
            } catch (error) {
                rethrowIfFatal(error)
            }
            if (requeued) {
                hooks.onRowState(
                    row.rowId,
                    'queued',
                    `Install conflict ("Another update operation is being performed") — retrying once the instance is idle (retry ${requeues} of ${MUTEX_RETRIES}).`
                )
                continue
            }
        }
        hooks.onRowState(
            row.rowId,
            final.status,
            final.message || (final.status === 'complete' ? 'Installed.' : final.status)
        )
        return
    }
}

/**
 * Sequential launch (any row wants demo data): the first row waits for an idle instance,
 * every next row waits for the previous row's terminal state and for the instance to be idle.
 */
async function launchSequential(rows: BatchRow[], hooks: LaunchHooks, options: LaunchOptions): Promise<void> {
    rows.forEach((row, index) => hooks.onRowState(row.rowId, 'queued', index === 0 ? WAIT_IDLE : WAIT_PREVIOUS))
    for (let index = 0; index < rows.length; index += 1) {
        const row = rows[index]
        if (hooks.isAborted()) return
        try {
            await runSequentialRow(row, hooks, options)
        } catch (error) {
            if (error instanceof AbortedError) return
            if (isFatalLaunchError(error)) {
                hooks.onFatal(messageOf(error))
                return
            }
            if (error instanceof WaitCapError) {
                const remaining = rows.length - index - (/has not finished/.test(error.message) ? 1 : 0)
                hooks.onFatal(
                    `${error.message} Launch paused to avoid an install conflict — ${remaining} row(s) were left queued. ` +
                        'Start a new batch for them once the instance is idle, or cancel them from the monitor.'
                )
                if (!/has not finished/.test(error.message)) {
                    hooks.onRowState(row.rowId, 'queued', 'Not launched: the instance stayed busy too long.')
                }
                for (const rest of rows.slice(index + 1)) {
                    hooks.onRowState(rest.rowId, 'queued', 'Not launched: sequential launch paused.')
                }
                return
            }
            const message = messageOf(error)
            hooks.onRowState(row.rowId, 'failed', message)
            try {
                await failRow(row.rowId, message)
            } catch {
                // Bookkeeping is best effort; the scheduled job reconciles rows too.
            }
        }
    }
}

/** Launches every row in order. Resolves once the loop has finished or stopped. */
export function launchBatch(rows: BatchRow[], hooks: LaunchHooks, options: LaunchOptions = {}): Promise<void> {
    // Rows belong to the selected target: keep it fixed until the loop has finished.
    return withTargetLock('A batch launch is running.', () => launchBatchLocked(rows, hooks, options))
}

async function launchBatchLocked(rows: BatchRow[], hooks: LaunchHooks, options: LaunchOptions): Promise<void> {
    if (isSequential(rows, options)) return launchSequential(rows, hooks, options)
    for (const row of rows) {
        if (hooks.isAborted()) return
        const requested = wantsDemoData(row, options)
        const requestNote = requested
            ? ' (with demo data)'
            : options.loadDemoData
              ? ' (no demo data shipped for this app)'
              : ''
        hooks.onRowState(row.rowId, 'installing', `Requesting install${requestNote}\u2026`)
        try {
            const started = await postInstallWithRetry(row, hooks, options)
            if (!started.attached) await attachWorker(row.rowId, started.progressId)
            const doneNote = requested
                ? started.demoData
                    ? ' (demo data: yes)'
                    : ' (demo data: not available for this app — installed without it)'
                : requestNote
            hooks.onRowState(row.rowId, 'installing', `Install accepted — tracking progress server-side.${doneNote}`)
        } catch (error) {
            if (isFatalLaunchError(error)) {
                hooks.onFatal(messageOf(error))
                return
            }
            const message = messageOf(error)
            hooks.onRowState(row.rowId, 'failed', message)
            try {
                await failRow(row.rowId, message)
            } catch {
                // Bookkeeping is best effort; the scheduled job reconciles rows too.
            }
        }
    }
}
