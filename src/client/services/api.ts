import { callJson, READ_TIMEOUT, WRITE_TIMEOUT } from './ajax'

export type RowStatus = 'queued' | 'installing' | 'in_progress' | 'complete' | 'failed' | 'cancelled'

export interface InstanceInfo {
    instanceName?: string
    versionLabel?: string
    dataCenter?: string
    dbType?: string
    lastUpgraded?: string
    lastStoreSync?: string
    installsRunning?: number
    /** Which instance the data comes from (local = where the app is installed). */
    target?: TargetInfo
}

export interface TargetInfo {
    mode: 'local' | 'remote'
    instanceId: string
    name: string
    url: string
}

export interface UpdatableApp {
    sysId: string
    name: string
    scope: string
    current: string
    latest: string
    category?: string
    /** Target version (or installed record) ships demo data — computed server-side. */
    hasDemoData?: boolean
}

/** Live-worker entries arrive with `appId: ''` and only a name. */
export interface InFlightApp {
    appId: string
    name: string
}

export interface AppData {
    apps?: UpdatableApp[]
    inFlight?: InFlightApp[]
    appsUpToDate?: number
    error?: string
}

export interface HomeData {
    info?: InstanceInfo
    appData?: AppData
    infoError?: string
    appsError?: string
}

export interface Dependency {
    name: string
    scope: string
    current: string
    target: string
    hidden?: boolean
}

export interface UpdateImpact {
    dependencies?: Dependency[]
    dependenciesByRoot?: Record<string, Dependency[]>
    suite?: { name: string; version: string; apps?: string[] } | null
    partial?: boolean
    errors?: string[]
}

export interface BatchRow {
    rowId: string
    appId: string
    name: string
    scope: string
    current: string
    target: string
    /** Returned by createBatch: the app ships demo data for its target version. */
    hasDemoData?: boolean
}

export interface CreateBatchResult {
    sessionId: string
    rows?: BatchRow[]
    skipped?: { appId: string; name: string; reason: string }[]
}

export interface StatusRow extends BatchRow {
    status: RowStatus
    percent?: number
    message?: string
    progressId?: string
    startedAt?: string
    completedAt?: string
}

export interface BatchCounts {
    total?: number
    queued?: number
    installing?: number
    in_progress?: number
    complete?: number
    failed?: number
    cancelled?: number
}

export interface BatchStatus {
    rows?: StatusRow[]
    counts?: BatchCounts
    done?: boolean
    error?: string
}

export interface BatchSummary {
    sessionId: string
    label: string
    started: string
    total: number
    complete: number
    failed: number
}

export const getHomeData = () => callJson<HomeData>('getHomeData')

export const getUpdatableApps = () => callJson<AppData>('getUpdatableApps')

export const getUpdateImpact = (scopes: string[]) =>
    callJson<UpdateImpact>('getUpdateImpact', { scopes: scopes.join(',') })

export const createBatch = (appIds: string[]) =>
    callJson<CreateBatchResult>('createBatch', { appIds: appIds.join(',') }, WRITE_TIMEOUT)

export const getBatchStatus = (sessionId: string) => callJson<BatchStatus>('getBatchStatus', { sessionId })

export const listBatches = () => callJson<{ batches?: BatchSummary[] }>('listBatches')

export const getMyLatestBatch = () => callJson<{ sessionId?: string }>('getMyLatestBatch')

export const getActiveBatch = () => callJson<{ sessionId?: string }>('getActiveBatch')

export const attachWorker = (rowId: string, progressId: string) =>
    callJson<{ ok?: boolean; error?: string }>('attachWorker', { rowId, progressId }, READ_TIMEOUT)

/** Server-side install via sn_appclient.AppUpgrader (used when demo data is requested). */
export const startInstall = (rowId: string, loadDemoData: boolean) =>
    callJson<{
        ok?: boolean
        progressId?: string
        demoData?: boolean
        /** Another install holds the app-install mutex; the row was left queued. */
        busy?: boolean
        running?: number
        error?: string
    }>('startInstall', { rowId, loadDemoData: loadDemoData ? 'true' : 'false' }, WRITE_TIMEOUT)

export interface InstallActivity {
    /** Active install workers / trackers / our own launched rows. 0 = idle. */
    running: number
    idle?: boolean
    rows?: number
    summary?: string
    workers?: { id: string; name: string; source: string }[]
}

/** Read-only: is any application install (incl. CICD) active on the instance? */
export const getInstallActivity = (excludeRowId = '') =>
    callJson<InstallActivity>('getInstallActivity', excludeRowId ? { rowId: excludeRowId } : {})

/** Re-queue a row that failed only because of the install mutex ("Another update operation…"). */
export const requeueConflictRow = (rowId: string) =>
    callJson<{ ok?: boolean; error?: string }>('requeueConflictRow', { rowId }, READ_TIMEOUT)

export const failRow = (rowId: string, message: string) =>
    callJson<{ ok?: boolean; error?: string }>('failRow', { rowId, message }, READ_TIMEOUT)

/* ---------- AI Suites (sys_suite_config) ---------- */

export interface SuiteConfig {
    sysId: string
    name: string
    version: string
    platform: string
    installed: boolean
    compatible: boolean
}

export interface SuiteOverview {
    name: string
    installed: SuiteConfig
    /** Compatible, non-RC versions newer than the installed one, newest first. */
    updates: SuiteConfig[]
}

export type SuiteMemberState = 'update' | 'current' | 'downgrade' | 'unavailable' | 'blocked'

export interface SuiteMember {
    appId: string
    name: string
    scope: string
    current: string
    target: string
    /** sys_app_version version that will be requested (differs only for SNAPSHOT suite versions). */
    requestedVersion: string
    state: SuiteMemberState
    reason: string
    /** Target-version manifest dependencies ("scope:version,..."), for the native resolver. */
    dependencies: string
    /** The suite target version (or installed record) ships demo data — computed server-side. */
    hasDemoData?: boolean
}

export interface SuitePlan {
    suite: SuiteConfig
    rows: SuiteMember[]
    counts: Record<SuiteMemberState | 'members' | 'installed' | 'notInstalled', number>
    /** Non-empty when this suite version cannot be launched. */
    blockReason: string
    /**
     * Experimental: the suite is newer than the installed one but no member
     * needs an update. An align batch (ONE not-yet-installed member app chosen
     * from alignCandidates, tagged gc_id:<suite>) is offered so the platform
     * can register the suite.
     */
    alignOnly?: boolean
    /** Not-installed suite members whose suite version is installable (sorted by name, max 300). */
    alignCandidates?: SuiteAlignCandidate[]
    /** Highest installed version of this suite name ('' when none). */
    installedVersion?: string
}

export interface SuiteAlignCandidate {
    /** sys_app_version.source_app_id (package id for the install plan). */
    appId: string
    scope: string
    name: string
    /** Matched sys_app_version.version that will be requested. */
    version: string
    /** Target-version manifest dependencies ("scope:version,..."), for the native resolver. */
    dependencies?: string
    /** The suite version of this app ships demo data — computed server-side. */
    hasDemoData?: boolean
}

export type SuiteBatchMode = 'update' | 'align'

export interface SuiteInstallPayload {
    install_plan: {
        packages: {
            id: string
            type: 'application'
            requested_version: string
            load_demo_data: boolean
            notes: string
        }[]
        product_id: string
        name: string
        notes: string
    }
    type: 'application'
}

export interface CreateSuiteBatchResult {
    sessionId: string
    rows?: (BatchRow & {
        role?: 'member' | 'dependency' | 'align'
        /** Demo data was requested for this package (opt-in AND shipped by its target version). */
        demoData?: boolean
    })[]
    skipped?: { appId: string; name: string; reason: string }[]
    payload?: SuiteInstallPayload | null
    busy?: boolean
    error?: string | null
}

export const getSuiteData = () => callJson<{ suites?: SuiteOverview[]; error?: string | null }>('getSuiteData')

export const getSuitePlan = (suiteId: string) =>
    callJson<{ plan?: SuitePlan | null; error?: string | null }>('getSuitePlan', { suiteId })

export const createSuiteBatch = (
    suiteId: string,
    dependencies: { id: string; version: string }[],
    mode: SuiteBatchMode = 'update',
    /** Align mode only: appId of the chosen alignCandidate (sent as sysparm_align_app). */
    alignAppId = '',
    /** Opt-in: request demo data for every package whose target version ships it. */
    loadDemoData = false
) =>
    callJson<CreateSuiteBatchResult>(
        'createSuiteBatch',
        {
            suiteId,
            dependencies: JSON.stringify(dependencies),
            mode,
            loadDemoData: loadDemoData ? 'true' : 'false',
            ...(mode === 'align' ? { align_app: alignAppId } : {}),
        },
        WRITE_TIMEOUT
    )

export const attachSuiteTracker = (sessionId: string, progressId: string) =>
    callJson<{ ok?: boolean; attached?: number; error?: string | null }>(
        'attachSuiteTracker',
        { sessionId, progressId },
        READ_TIMEOUT
    )

/* ---------- Remote target instances ---------- */

export interface RemoteInstance {
    sysId: string
    name: string
    url: string
    username: string
    /** Boolean, or the 'true'/'false' string the platform stores. */
    active: boolean | string
    lastTestStatus?: string
    lastTestMessage?: string
    lastTestedOn?: string
    /** A password is stored (it is never returned). */
    hasPassword?: boolean
}

export const isInstanceActive = (instance: RemoteInstance) =>
    instance.active === true || String(instance.active) === 'true'

/** Instance management always runs on the local instance (instance: ''). */
const LOCAL = { instance: '' }

export const listInstances = () =>
    callJson<{ instances?: RemoteInstance[]; error?: string | null }>('listInstances', { ...LOCAL })

export interface SaveInstanceInput {
    /** Omit to create a new record. */
    instanceId?: string
    name: string
    url: string
    username: string
    /** On update, '' keeps the stored password. */
    password: string
    active?: boolean
}

export const saveInstance = (input: SaveInstanceInput) =>
    callJson<{ ok?: boolean; instance?: RemoteInstance | null; error?: string | null }>(
        'saveInstance',
        {
            ...LOCAL,
            ...(input.instanceId ? { instance_id: input.instanceId } : {}),
            instance_name: input.name,
            url: input.url,
            username: input.username,
            password: input.password,
            ...(input.active === undefined ? {} : { active: input.active ? 'true' : 'false' }),
        },
        WRITE_TIMEOUT
    )

export const deleteInstance = (instanceId: string) =>
    callJson<{ ok?: boolean; error?: string | null }>(
        'deleteInstance',
        { ...LOCAL, instance_id: instanceId },
        WRITE_TIMEOUT
    )

/** Explicit admin request to show the stored password of a saved instance. */
export const revealInstancePassword = (instanceId: string) =>
    callJson<{ ok?: boolean; password?: string; error?: string | null }>(
        'revealInstancePassword',
        { ...LOCAL, instance_id: instanceId },
        WRITE_TIMEOUT
    )

export interface TestInstanceInput {
    /** Saved record to test (or whose stored password is reused when password is empty). */
    instanceId?: string
    url?: string
    username?: string
    password?: string
}

export const testInstance = (input: TestInstanceInput) =>
    callJson<{
        ok?: boolean
        instanceName?: string
        message?: string
        error?: string | null
    }>(
        'testInstance',
        {
            ...LOCAL,
            ...(input.instanceId ? { instance_id: input.instanceId } : {}),
            ...(input.url !== undefined ? { url: input.url } : {}),
            ...(input.username !== undefined ? { username: input.username } : {}),
            ...(input.password !== undefined ? { password: input.password } : {}),
        },
        WRITE_TIMEOUT
    )

export type RemoteRestOp = 'sync_trigger' | 'sync_status' | 'cicd_install' | 'batch_dependencies' | 'product_install'

export interface RemoteRestResult {
    ok?: boolean
    /** HTTP status returned by the remote instance (0/absent = not reached). */
    status?: number
    /** Full remote JSON envelope, e.g. { result: {...} }. */
    body?: unknown
    error?: string | null
}

/** Server-side proxy for the platform REST calls when a remote target is selected (instance auto-added). */
export const remoteRest = (op: RemoteRestOp, args: Record<string, unknown> = {}) =>
    callJson<RemoteRestResult>('remoteRest', { op, args: JSON.stringify(args) }, WRITE_TIMEOUT)

/** Server-side queue: reconcile the batch and start its next queued row now if the instance is idle. */
export const resumeBatch = (sessionId: string) =>
    callJson<{ ok?: boolean; dispatched?: boolean; name?: string; reason?: string; error?: string | null }>(
        'resumeBatch',
        { sessionId },
        WRITE_TIMEOUT
    )

export const cancelRemaining = (sessionId: string) =>
    callJson<{ cancelled?: number; stillQueued?: number; error?: string }>(
        'cancelRemaining',
        { sessionId },
        WRITE_TIMEOUT
    )
