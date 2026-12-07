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

export const getBatchStatus = (sessionId: string) =>
    callJson<BatchStatus>('getBatchStatus', { sessionId })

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

export const cancelRemaining = (sessionId: string) =>
    callJson<{ cancelled?: number; stillQueued?: number; error?: string }>(
        'cancelRemaining',
        { sessionId },
        WRITE_TIMEOUT,
    )
