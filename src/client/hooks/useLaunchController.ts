import { useCallback, useEffect, useRef, useState } from 'react'
import { createBatch, type BatchRow, type CreateBatchResult } from '../services/api'
import { messageOf } from '../services/ajax'
import { isSequential, launchBatch, type LaunchRowStatus } from '../services/installer'

export type { LaunchRowStatus }

export interface LaunchRow {
    row: BatchRow
    status: LaunchRowStatus
    message: string
}

export interface LaunchController {
    /** createBatch in flight — used to guard double submits. */
    preparing: boolean
    /** The sequential install loop is running. */
    running: boolean
    sessionId: string
    rows: LaunchRow[]
    skipped: NonNullable<CreateBatchResult['skipped']>
    error: string
    fatal: string
    /** Demo data was requested for the current launch. */
    loadDemoData: boolean
    /** Demo data in the batch: rows run one at a time and the page must stay open. */
    sequential: boolean
    start: (appIds: string[], loadDemoData?: boolean) => void
    reset: () => void
}

/**
 * Owns the whole launch: createBatch, then the strictly sequential CICD install
 * loop. It lives at app level so switching tabs mid-launch does not abort the
 * loop, and warns on unload because rows not yet launched would stay queued.
 */
export function useLaunchController(): LaunchController {
    const [preparing, setPreparing] = useState(false)
    const [running, setRunning] = useState(false)
    const [sessionId, setSessionId] = useState('')
    const [rows, setRows] = useState<LaunchRow[]>([])
    const [skipped, setSkipped] = useState<NonNullable<CreateBatchResult['skipped']>>([])
    const [error, setError] = useState('')
    const [fatal, setFatal] = useState('')
    const [loadDemoData, setLoadDemoData] = useState(false)
    const [sequential, setSequential] = useState(false)

    const unmounted = useRef(false)
    const inFlight = useRef(false)

    useEffect(
        () => () => {
            unmounted.current = true
        },
        [],
    )

    useEffect(() => {
        if (!running && !preparing) return undefined
        const warn = (event: BeforeUnloadEvent) => {
            event.preventDefault()
            event.returnValue = ''
            return ''
        }
        window.addEventListener('beforeunload', warn)
        return () => window.removeEventListener('beforeunload', warn)
    }, [running, preparing])

    const patchRow = useCallback((rowId: string, status: LaunchRowStatus, message: string) => {
        setRows((previous) =>
            previous.map((entry) => (entry.row.rowId === rowId ? { ...entry, status, message } : entry)),
        )
    }, [])

    const start = useCallback(
        (appIds: string[], withDemoData = false) => {
            if (inFlight.current || !appIds.length) return
            inFlight.current = true
            setLoadDemoData(withDemoData)
            setSequential(false)
            setPreparing(true)
            setError('')
            setFatal('')
            setRows([])
            setSkipped([])
            setSessionId('')

            void (async () => {
                try {
                    const batch = await createBatch(appIds)
                    const batchRows = batch.rows ?? []
                    setSessionId(batch.sessionId ?? '')
                    setSkipped(batch.skipped ?? [])
                    const options = { loadDemoData: withDemoData, sessionId: batch.sessionId ?? '' }
                    const oneAtATime = isSequential(batchRows, options)
                    setSequential(oneAtATime)
                    setRows(
                        batchRows.map((row, index) => ({
                            row,
                            status: 'queued' as LaunchRowStatus,
                            message: oneAtATime
                                ? index === 0
                                    ? 'Waiting for the instance to be idle\u2026'
                                    : 'Waiting for the previous install to finish\u2026'
                                : 'Waiting for the installs ahead of it to be enqueued.',
                        })),
                    )
                    setPreparing(false)
                    if (!batchRows.length) return
                    setRunning(true)
                    await launchBatch(
                        batchRows,
                        {
                            onRowState: patchRow,
                            onFatal: (message) => setFatal(message),
                            isAborted: () => unmounted.current,
                        },
                        options,
                    )
                } catch (caught) {
                    setError(messageOf(caught))
                } finally {
                    inFlight.current = false
                    if (!unmounted.current) {
                        setPreparing(false)
                        setRunning(false)
                    }
                }
            })()
        },
        [patchRow],
    )

    const reset = useCallback(() => {
        if (inFlight.current) return
        setRows([])
        setSkipped([])
        setSessionId('')
        setError('')
        setFatal('')
        setLoadDemoData(false)
        setSequential(false)
    }, [])

    return { preparing, running, sessionId, rows, skipped, error, fatal, loadDemoData, sequential, start, reset }
}
