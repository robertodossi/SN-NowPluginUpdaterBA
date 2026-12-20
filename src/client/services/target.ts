import { useSyncExternalStore } from 'react'

/**
 * Selected target instance for every server call.
 *
 * '' = the local instance where the app is installed (default). Any other value
 * is the sys_id of a saved remote instance record; ajax.callJson injects it as
 * sysparm_instance on every call. The choice is persisted in localStorage.
 *
 * Long-running operations (launch loop, Store sync, suite install) take a lock
 * so the target cannot be switched while they still issue calls.
 */
const STORAGE_KEY = 'npu.targetInstance'

export interface TargetSnapshot {
    /** '' = local instance. */
    instanceId: string
    /** Reasons currently preventing a switch (empty = switching allowed). */
    locks: string[]
}

const readStored = (): string => {
    try {
        return window.localStorage.getItem(STORAGE_KEY) ?? ''
    } catch {
        return ''
    }
}

const writeStored = (value: string) => {
    try {
        if (value) window.localStorage.setItem(STORAGE_KEY, value)
        else window.localStorage.removeItem(STORAGE_KEY)
    } catch {
        /* Storage can be unavailable (privacy mode); the choice then lasts for this page only. */
    }
}

const locks = new Map<string, string>()
const listeners = new Set<() => void>()
let snapshot: TargetSnapshot = { instanceId: readStored(), locks: [] }
let lockSeq = 0

const emit = () => {
    snapshot = { instanceId: snapshot.instanceId, locks: Array.from(locks.values()) }
    listeners.forEach((listener) => listener())
}

export const getTarget = (): string => snapshot.instanceId

export const isRemoteTarget = (): boolean => snapshot.instanceId !== ''

export const getTargetSnapshot = (): TargetSnapshot => snapshot

export function setTarget(instanceId: string): void {
    const next = instanceId || ''
    if (next === snapshot.instanceId) return
    writeStored(next)
    snapshot = { ...snapshot, instanceId: next }
    emit()
}

export function subscribeTarget(listener: () => void): () => void {
    listeners.add(listener)
    return () => {
        listeners.delete(listener)
    }
}

/** Sets (reason non-empty) or clears (reason '') a named lock. */
export function setTargetLock(key: string, reason: string): void {
    if (reason) {
        if (locks.get(key) === reason) return
        locks.set(key, reason)
    } else {
        if (!locks.has(key)) return
        locks.delete(key)
    }
    emit()
}

/** Runs an async operation while holding a target lock. */
export async function withTargetLock<T>(reason: string, run: () => Promise<T>): Promise<T> {
    lockSeq += 1
    const key = `op-${lockSeq}`
    setTargetLock(key, reason)
    try {
        return await run()
    } finally {
        setTargetLock(key, '')
    }
}

/** React hook: current target and active locks. */
export function useTarget(): TargetSnapshot {
    return useSyncExternalStore(subscribeTarget, getTargetSnapshot, getTargetSnapshot)
}
