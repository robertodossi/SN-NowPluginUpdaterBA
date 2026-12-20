import { messageOf } from './ajax'
import { SessionExpiredError } from './installer'
import { extractProgressId } from './progress-id'
import {
    attachSuiteTracker,
    createSuiteBatch,
    failRow,
    type CreateSuiteBatchResult,
    type SuiteBatchMode,
    type SuitePlan,
    type RemoteRestOp,
} from './api'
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
 * AI suite update, driven exactly like the native Upgrade Console
 * ("Batch update gc apps"): the browser calls the platform's own App Manager
 * REST API under the signed-in admin's session —
 *   1. POST /appmanager/batch/dependencies  (native dependency resolver)
 *   2. POST /appmanager/product/install     (ONE batch install plan)
 * The install-log rows and the install plan are built server-side by
 * PluginUpdaterAjax.createSuiteBatch (app ids / versions never come from the
 * browser), and the returned batch execution tracker is bound to every row so
 * the Monitor view and the reconciler follow the batch.
 */
const BASE = '/api/sn_appclient/v1/appmanager'
const REQUEST_TIMEOUT = 120_000
const SYS_ID = /^[0-9a-f]{32}$/i

export interface SuiteDependency {
    id: string
    version: string
    name: string
}

export interface SuiteLaunch {
    sessionId: string
    progressId: string
    batch: CreateSuiteBatchResult
}

/** Remote proxy op for each App Manager path this module posts to. */
const REMOTE_OPS: Record<string, RemoteRestOp> = {
    '/batch/dependencies?targetRelease=false': 'batch_dependencies',
    '/product/install': 'product_install',
}

async function appManagerPost<T>(path: string, body: unknown, label: string): Promise<T> {
    const outcome = isRemoteTarget() ? await proxyPost(path, body, label) : await fetchPost(path, body, label)
    if (outcome.status < 200 || outcome.status >= 300) {
        const reason =
            outcome.status === 403
                ? 'You are not allowed to use the App Manager API (the snc_internal and admin roles are required).'
                : errorDetail(outcome)
        throw new Error(`${label} request failed (HTTP ${outcome.status}): ${reason}`)
    }
    return unwrapResult<T>(outcome.payload)
}

/** Remote path: server-side proxy; 401 becomes RemoteAuthError inside viaProxy. */
async function proxyPost(path: string, body: unknown, label: string): Promise<RestOutcome> {
    const op = REMOTE_OPS[path]
    if (!op) throw new Error(`The ${label} call is not supported on a remote instance.`)
    try {
        return await viaProxy(op, { body })
    } catch (error) {
        if (error instanceof RemoteUnreachableError) {
            throw new Error(`Could not reach the ${label} API on the remote instance: ${error.message}`)
        }
        throw error
    }
}

/** Local path: unchanged direct fetch under the admin's session. */
async function fetchPost(path: string, body: unknown, label: string): Promise<RestOutcome> {
    const controller = new AbortController()
    const timer = window.setTimeout(() => controller.abort(), REQUEST_TIMEOUT)
    let response: Response
    try {
        response = await fetch(`${BASE}${path}`, {
            method: 'POST',
            credentials: 'same-origin',
            signal: controller.signal,
            headers: {
                'X-UserToken': window.g_ck ?? '',
                Accept: 'application/json',
                'Content-Type': 'application/json',
            },
            body: JSON.stringify(body),
        })
    } catch (error) {
        if (controller.signal.aborted) throw new Error(`The ${label} request timed out before the instance replied.`)
        throw new Error(`Could not reach the ${label} API: ${messageOf(error)}`)
    } finally {
        window.clearTimeout(timer)
    }

    if (response.status === 401) throw new SessionExpiredError()

    const text = await response.text()
    return { status: response.status, payload: parseBody(text), text }
}

/** Members that will be updated, in the shape the native resolver expects. */
const updatableMembers = (plan: SuitePlan) => plan.rows.filter((row) => row.state === 'update')

/**
 * Asks the platform which extra applications the suite members need (same
 * call and payload as the Upgrade Console). Plugins and entries without an
 * application id/version are dropped; the server re-validates the rest.
 *
 * Align mode (plan.alignOnly): the check runs for the ONE chosen
 * not-installed candidate (alignAppId) with its server-provided manifest.
 */
export async function resolveSuiteDependencies(plan: SuitePlan, alignAppId = ''): Promise<SuiteDependency[]> {
    let entries: { scope: string; version: string; dependencies: string }[] = []
    let selectedAppId = ''
    let excluded: Set<string>
    if (plan.alignOnly) {
        const candidate = (plan.alignCandidates ?? []).find((item) => item.appId === alignAppId)
        if (!candidate) return []
        entries = [{ scope: candidate.scope, version: candidate.version, dependencies: candidate.dependencies || '' }]
        selectedAppId = candidate.appId
        excluded = new Set([candidate.appId])
    } else {
        const members = updatableMembers(plan)
        if (!members.length) return []
        entries = members.map((row) => ({
            scope: row.scope,
            version: row.requestedVersion || row.target,
            dependencies: row.dependencies || '',
        }))
        selectedAppId = members[0].appId
        excluded = new Set(plan.rows.map((row) => row.appId))
    }
    const result = await appManagerPost<{ dependencies?: unknown }>(
        '/batch/dependencies?targetRelease=false',
        {
            dependencies: entries,
            suiteInfo: { selectedSuiteId: plan.suite.sysId, selectedAppId },
        },
        'Dependency check',
    )
    const raw = result?.dependencies
    const list: Record<string, unknown>[] = Array.isArray(raw)
        ? raw
        : raw && typeof raw === 'object'
          ? (Object.values(raw as Record<string, unknown>) as Record<string, unknown>[])
          : []

    const seen = new Set<string>()
    const out: SuiteDependency[] = []
    for (const dep of list) {
        if (!dep || typeof dep !== 'object') continue
        const id = String(dep.source_app_id ?? dep.id ?? '').trim()
        const version = String(dep.minVersion ?? dep.version ?? '').trim()
        if (!SYS_ID.test(id) || !version || version === 'sys' || excluded.has(id) || seen.has(id)) continue
        seen.add(id)
        out.push({ id, version, name: String(dep.Id ?? dep.name ?? dep.scope ?? id) })
    }
    return out
}

const trackerOf = (result: Record<string, any> | null): string => {
    const direct = String(
        result?.trackerId ?? result?.batchInfo?.execution_tracker_id ?? result?.execution_tracker_id ?? '',
    ).trim()
    if (SYS_ID.test(direct)) return direct
    const scanned = extractProgressId({ result })
    return SYS_ID.test(scanned) ? scanned : ''
}

/**
 * Creates the logged suite batch, launches ONE native batch install for it
 * and binds the returned execution tracker to every row. When the launch
 * fails the queued rows are marked failed so the log tells the truth.
 *
 * mode 'align' (experimental): alignAppId is the chosen not-installed suite
 * member; the server re-validates it and builds a batch tagged gc_id:<suite>
 * with the missing dependencies first and that app as the parent package.
 *
 * loadDemoData (opt-in, both modes): the server sets load_demo_data on each
 * package of the single batch plan only when that app's target version ships
 * demo data — no sequential install is needed.
 */
export function launchSuiteInstall(
    suiteId: string,
    dependencies: SuiteDependency[],
    mode: SuiteBatchMode = 'update',
    alignAppId = '',
    loadDemoData = false,
): Promise<SuiteLaunch> {
    // The batch rows and the native install must land on the same target.
    return withTargetLock('A suite install is starting.', () =>
        launchSuiteInstallLocked(suiteId, dependencies, mode, alignAppId, loadDemoData),
    )
}

async function launchSuiteInstallLocked(
    suiteId: string,
    dependencies: SuiteDependency[],
    mode: SuiteBatchMode,
    alignAppId: string,
    loadDemoData: boolean,
): Promise<SuiteLaunch> {
    if (mode === 'align' && !SYS_ID.test(alignAppId)) {
        throw new Error('Choose the suite member application to install for Align suite.')
    }
    const batch = await createSuiteBatch(
        suiteId,
        dependencies.map(({ id, version }) => ({ id, version })),
        mode,
        mode === 'align' ? alignAppId : '',
        loadDemoData,
    )
    if (!batch.sessionId || !batch.payload || !batch.rows?.length) {
        throw new Error(batch.error || 'The suite batch could not be created.')
    }

    const failAll = async (message: string) => {
        await Promise.all((batch.rows ?? []).map((row) => failRow(row.rowId, message).catch(() => undefined)))
    }

    let progressId = ''
    try {
        const result = await appManagerPost<Record<string, any>>(
            '/product/install',
            batch.payload,
            mode === 'align' ? 'Suite align' : 'Suite install',
        )
        progressId = trackerOf(result)
        if (!progressId) {
            const reason = String(result?.error ?? result?.message ?? result?.status_message ?? '').trim()
            throw new Error(
                `The platform did not return a batch install tracker id${reason ? `: ${reason}` : '.'}`,
            )
        }
    } catch (error) {
        await failAll(`The suite install could not be started: ${messageOf(error)}`)
        throw error
    }

    const attached = await attachSuiteTracker(batch.sessionId, progressId)
    if (!attached.ok) {
        throw new Error(
            `The suite install started (tracker ${progressId}) but could not be recorded: ${attached.error || 'unknown error'}.`,
        )
    }
    return { sessionId: batch.sessionId, progressId, batch }
}
