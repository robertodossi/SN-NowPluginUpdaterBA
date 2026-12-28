import { callJson, READ_TIMEOUT, WRITE_TIMEOUT } from './ajax'
import type { BatchStatus } from './api'

/**
 * Single Plugin Mass Push transport.
 *
 * Every call pins its target explicitly (instance: '' = local, else the saved
 * remote instance sys_id), so one push can drive several instances at the same
 * time without touching the header target selection.
 */

export interface PushApp {
    sysId: string
    name: string
    scope: string
    current: string
    latest: string
    updateAvailable: boolean
    category?: string
}

export type PushAction = 'install' | 'update' | 'current' | 'newer'

export interface PushTargetState {
    ok?: boolean
    installed?: boolean
    current?: string
    latest?: string
    action?: PushAction | ''
    reason?: string
    busy?: boolean
    running?: number
    activity?: string
    error?: string | null
}

export interface PushRowResult {
    ok?: boolean
    rowId?: string
    sessionId?: string
    action?: PushAction | ''
    current?: string
    target?: string
    started?: boolean
    busy?: boolean
    progressId?: string
    skipped?: string
    error?: string | null
}

/** Search is always local. */
export const searchPushApps = (term: string) =>
    callJson<{ apps?: PushApp[]; error?: string | null }>('searchPushApps', { term, instance: '' })

export const getPushTargetState = (instanceId: string, app: PushApp, version: string) =>
    callJson<PushTargetState>(
        'getPushTargetState',
        { instance: instanceId, appId: app.sysId, appScope: app.scope, version },
        WRITE_TIMEOUT
    )

export const createPushRow = (
    instanceId: string,
    appId: string,
    version: string,
    sessionId: string,
    loadDemoData: boolean
) =>
    callJson<PushRowResult>(
        'createPushRow',
        {
            instance: instanceId,
            appId,
            version,
            sessionId,
            loadDemoData: loadDemoData ? 'true' : 'false',
        },
        WRITE_TIMEOUT
    )

/** Retry a row that was left queued because its instance was busy. */
export const retryPushRow = (instanceId: string, rowId: string, loadDemoData: boolean) =>
    callJson<{ ok?: boolean; progressId?: string; busy?: boolean; error?: string }>(
        'startInstall',
        { instance: instanceId, rowId, loadDemoData: loadDemoData ? 'true' : 'false' },
        WRITE_TIMEOUT
    )

/** Rows of a push span several targets; the server reconciles each row on its own target. */
export const getPushStatus = (sessionId: string) =>
    callJson<BatchStatus>('getBatchStatus', { sessionId, instance: '' }, READ_TIMEOUT)

/** 32-hex session id shared by every row of one push. */
export function newPushSessionId(): string {
    const bytes = new Uint8Array(16)
    window.crypto.getRandomValues(bytes)
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}
