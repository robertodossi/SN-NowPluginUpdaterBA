import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Button } from '@servicenow/react-components/Button'
import { Select } from '@servicenow/react-components/Select'
import { Alert } from '@servicenow/react-components/Alert'
import { Modal } from '@servicenow/react-components/Modal'
import {
    cancelRemaining,
    resumeBatch,
    getBatchStatus,
    getMyLatestBatch,
    listBatches,
    type BatchStatus,
} from '../../services/api'
import { messageOf } from '../../services/ajax'
import { useAsync } from '../../hooks/useAsync'
import { EmptyState, ErrorNotice, LoadingPanel } from '../Feedback'
import { SectionHeading } from '../Bits'
import { formatUtc } from '../../utils/format'
import CounterBar, { type StatusFilter } from './CounterBar'
import BatchRowsTable from './BatchRowsTable'

const POLL_MS = 15_000

export default function MonitorView({ initialSessionId }: { initialSessionId: string }) {
    const [sessionId, setSessionId] = useState(initialSessionId)
    const [status, setStatus] = useState<BatchStatus | null>(null)
    const [statusError, setStatusError] = useState('')
    const [loadingStatus, setLoadingStatus] = useState(false)
    const [filter, setFilter] = useState<StatusFilter>('all')
    const [confirmCancel, setConfirmCancel] = useState(false)
    const [cancelling, setCancelling] = useState(false)
    const [cancelNote, setCancelNote] = useState('')
    const [resuming, setResuming] = useState(false)
    const [announcement, setAnnouncement] = useState('')

    const batches = useAsync(listBatches)
    const alive = useRef(true)
    const lastSignature = useRef('')

    useEffect(() => {
        alive.current = true
        return () => {
            alive.current = false
        }
    }, [])

    // On open, load the caller's most recent batch unless one was handed in.
    useEffect(() => {
        if (sessionId) return
        let cancelled = false
        getMyLatestBatch()
            .then((result) => {
                if (!cancelled && result.sessionId) setSessionId(result.sessionId)
            })
            .catch(() => {
                /* An empty monitor is a valid state; listBatches surfaces errors. */
            })
        return () => {
            cancelled = true
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [])

    const refreshStatus = useCallback(async () => {
        if (!sessionId) return
        setLoadingStatus(true)
        try {
            const result = await getBatchStatus(sessionId)
            if (!alive.current) return
            setStatus(result)
            setStatusError(result.error ?? '')
            const counts = result.counts ?? {}
            const signature = `${counts.complete ?? 0}/${counts.failed ?? 0}/${counts.installing ?? 0}/${counts.queued ?? 0}/${result.done ? 1 : 0}`
            if (lastSignature.current && lastSignature.current !== signature) {
                setAnnouncement(
                    `${counts.complete ?? 0} complete, ${counts.failed ?? 0} failed, ${counts.installing ?? 0} installing, ${counts.queued ?? 0} queued.${result.done ? ' Batch finished.' : ''}`,
                )
            }
            lastSignature.current = signature
        } catch (caught) {
            if (alive.current) setStatusError(messageOf(caught))
        } finally {
            if (alive.current) setLoadingStatus(false)
        }
    }, [sessionId])

    useEffect(() => {
        lastSignature.current = ''
        setStatus(null)
        setStatusError('')
        setCancelNote('')
        void refreshStatus()
    }, [refreshStatus])

    // Poll every 15s, and stop as soon as the server reports the batch is done.
    useEffect(() => {
        if (!sessionId || status?.done) return undefined
        const timer = window.setInterval(() => void refreshStatus(), POLL_MS)
        return () => window.clearInterval(timer)
    }, [sessionId, status?.done, refreshStatus])

    const rows = status?.rows ?? []
    const counts = status?.counts ?? {}
    const visibleRows = useMemo(() => {
        if (filter === 'all') return rows
        if (filter === 'installing') {
            return rows.filter((row) => row.status === 'installing' || row.status === 'in_progress')
        }
        return rows.filter((row) => row.status === filter)
    }, [rows, filter])

    const runCancel = async () => {
        if (cancelling) return
        setCancelling(true)
        setConfirmCancel(false)
        try {
            const result = await cancelRemaining(sessionId)
            setCancelNote(
                result.error
                    ? result.error
                    : `Cancelled ${result.cancelled ?? 0} queued row${result.cancelled === 1 ? '' : 's'}. ${result.stillQueued ?? 0} could not be cancelled.`,
            )
            await refreshStatus()
        } catch (caught) {
            setCancelNote(messageOf(caught))
        } finally {
            if (alive.current) setCancelling(false)
        }
    }

    const runResume = async () => {
        if (resuming || !sessionId) return
        setResuming(true)
        try {
            const result = await resumeBatch(sessionId)
            setCancelNote(
                result.error
                    ? result.error
                    : result.dispatched
                      ? `Queue resumed: "${result.name}" is being installed. The next rows start automatically when the instance is idle.`
                      : `Nothing started yet${result.reason ? `: ${result.reason}` : '.'} The server retries every minute.`,
            )
            await refreshStatus()
        } catch (caught) {
            setCancelNote(messageOf(caught))
        } finally {
            if (alive.current) setResuming(false)
        }
    }

    const batchList = batches.data?.batches ?? []
    const queued = Number(counts.queued ?? 0)

    return (
        <div className="npu-stack">
            <SectionHeading
                label="Batch monitor"
                description="Progress of install batches recorded by this console."
                actions={
                    <div className="npu-toolbar__group npu-btn3d-group" role="toolbar" aria-label="Monitor actions">
                        <Button
                            label="Refresh"
                            variant="secondary"
                            disabled={loadingStatus || !sessionId}
                            onClicked={() => void refreshStatus()}
                        />
                        <Button
                            label="Resume queue"
                            variant="secondary"
                            disabled={resuming || !sessionId || queued === 0}
                            onClicked={() => void runResume()}
                        />
                        <Button
                            label="Cancel queued"
                            variant="secondary-negative"
                            disabled={cancelling || !sessionId || queued === 0}
                            onClicked={() => setConfirmCancel(true)}
                        />
                    </div>
                }
            />

            <Alert
                status="info"
                header="Installs continue server-side"
                content="You can close or refresh this page: a scheduled job runs every minute, starts the next queued application as soon as the instance is idle and reconciles every row. Queued rows are taken over by the server about 3 minutes after the page stops driving the batch (use Resume queue to start immediately). An application is only marked complete when it actually reaches its target version."
            />

            <p className="npu-sr-only" aria-live="polite" aria-atomic="true">
                {announcement}
            </p>

            {batches.error ? (
                <ErrorNotice
                    status="warning"
                    header="The batch list could not be loaded"
                    message={batches.error}
                    onRetry={batches.reload}
                />
            ) : null}

            {batchList.length ? (
                <Select
                    label="Batch"
                    selectedItem={sessionId}
                    search={batchList.length > 10 ? 'contains' : 'none'}
                    items={batchList.map((batch) => ({
                        id: batch.sessionId,
                        label: batch.label || batch.sessionId,
                        sublabel: `${formatUtc(batch.started)} \u00b7 ${batch.total} apps \u00b7 ${batch.complete} complete \u00b7 ${batch.failed} failed`,
                    }))}
                    onSelectedItemSet={(event) => {
                        const next = String(event.detail?.payload?.value ?? '')
                        if (next) setSessionId(next)
                    }}
                />
            ) : null}

            {!batches.loading && !batchList.length && !sessionId ? (
                <EmptyState
                    title="No batches yet"
                    description="Start the update wizard to create your first install batch."
                />
            ) : null}

            {statusError ? (
                <ErrorNotice
                    message={statusError}
                    header="The batch status could not be read"
                    onRetry={() => void refreshStatus()}
                />
            ) : null}
            {cancelNote ? <Alert status="info" content={cancelNote} /> : null}

            {sessionId ? (
                <>
                    <CounterBar counts={counts} active={filter} onChange={setFilter} />
                    {loadingStatus && !status ? (
                        <LoadingPanel label={'Loading batch status\u2026'} />
                    ) : visibleRows.length ? (
                        <BatchRowsTable rows={visibleRows} />
                    ) : rows.length ? (
                        <EmptyState
                            title="No rows in this status"
                            description="Pick a different counter to see the other rows."
                        />
                    ) : !statusError ? (
                        <EmptyState title="This batch has no rows" />
                    ) : null}
                    {status?.done ? (
                        <p className="npu-muted">This batch has finished, so polling has stopped.</p>
                    ) : (
                        <p className="npu-muted">Refreshing automatically every 15 seconds.</p>
                    )}
                </>
            ) : null}

            <Modal
                opened={confirmCancel}
                size="sm"
                headerLabel="Cancel the queued installs?"
                onOpenedSet={() => setConfirmCancel(false)}
            >
                <div className="npu-stack npu-stack--tight">
                    <div className="npu-modal-actions" role="group" aria-label="Confirm or keep the queued installs">
                        <span className="npu-btn3d">
                            <Button
                                label="Keep them queued"
                                variant="secondary"
                                onClicked={() => setConfirmCancel(false)}
                            />
                        </span>
                        <span className="npu-btn3d">
                            <Button
                                label="Cancel queued"
                                variant="primary-negative"
                                disabled={cancelling}
                                onClicked={() => void runCancel()}
                            />
                        </span>
                    </div>
                    <p style={{ margin: 0 }}>
                        {`${queued} row${queued === 1 ? '' : 's'} that have not started yet will be marked cancelled. Installs already running are not affected and cannot be stopped from here.`}
                    </p>
                </div>
            </Modal>
        </div>
    )
}
