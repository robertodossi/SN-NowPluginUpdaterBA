import { attachWorker, failRow, startInstall, type BatchRow } from './api'
import { AjaxError, messageOf } from './ajax'
import { extractProgressId } from './progress-id'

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
        super('Your session expired, so the launch was stopped. Reload the page, sign in again and start a new batch — rows that were not launched are still queued.')
        this.name = 'SessionExpiredError'
    }
}

class TransientInstallError extends Error {}

export interface LaunchHooks {
    /** Mirror a row state change into the UI. */
    onRowState(rowId: string, status: 'installing' | 'failed', message: string): void
    /** Called once when the whole launch had to be abandoned. */
    onFatal(message: string): void
    /** Return true to stop launching further rows (component unmounted). */
    isAborted(): boolean
}

export interface LaunchOptions {
    /** Load demo data for apps that ship it (server-side AppUpgrader path). */
    loadDemoData?: boolean
}

interface StartedInstall {
    progressId: string
    /** True when the server already bound the tracker id to the row. */
    attached: boolean
    /** Demo data was actually requested for this row (server confirmed). */
    demoData?: boolean
}

/** Demo data is requested per row: only when the switch is on AND the app ships it. */
export const wantsDemoData = (row: BatchRow, options: LaunchOptions) =>
    Boolean(options.loadDemoData && row.hasDemoData)

const sleep = (ms: number) => new Promise<void>((resolve) => window.setTimeout(resolve, ms))

async function postInstall(row: BatchRow): Promise<StartedInstall> {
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
    let payload: unknown = null
    try {
        payload = text ? JSON.parse(text) : null
    } catch {
        payload = null
    }

    if (!response.ok) {
        const detail = payload as { error?: { message?: string; detail?: string }; status?: string } | null
        const detailText =
            detail?.error?.message || detail?.error?.detail || text.slice(0, 300) || `HTTP ${response.status}`
        const message = `Install request failed (HTTP ${response.status}): ${detailText}`
        if (response.status >= 500 || response.status === 429 || TRANSIENT.test(detailText)) {
            throw new TransientInstallError(message)
        }
        throw new Error(message)
    }

    const progressId = extractProgressId(payload)
    if (!progressId) {
        throw new Error(
            'The install was accepted but no progress id could be read from the response, so it cannot be tracked. Check the native Application Manager.',
        )
    }
    return { progressId, attached: false }
}

/** Demo-data path: the server starts the install and binds the tracker itself. */
async function serverInstall(row: BatchRow): Promise<StartedInstall> {
    let result: { ok?: boolean; progressId?: string; demoData?: boolean; error?: string }
    try {
        result = await startInstall(row.rowId, true)
    } catch (error) {
        const message = messageOf(error)
        if (error instanceof AjaxError && error.retryable) throw new TransientInstallError(message)
        if (TRANSIENT.test(message)) throw new TransientInstallError(message)
        throw error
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
    options: LaunchOptions,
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
                `Install queue busy — retrying in ${Math.round(wait / 1000)}s (attempt ${attempt + 2} of ${INSTALL_ATTEMPTS}).`,
            )
            await sleep(wait)
        }
    }
    throw new Error(
        lastTransient
            ? `Gave up after ${INSTALL_ATTEMPTS} attempts. Last error: ${lastTransient}`
            : `Gave up after ${INSTALL_ATTEMPTS} attempts.`,
    )
}

/** Launches every row in order. Resolves once the loop has finished or stopped. */
export async function launchBatch(rows: BatchRow[], hooks: LaunchHooks, options: LaunchOptions = {}): Promise<void> {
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
            if (error instanceof SessionExpiredError) {
                hooks.onFatal(error.message)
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
