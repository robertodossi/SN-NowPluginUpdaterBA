import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Input } from '@servicenow/react-components/Input'
import { Button } from '@servicenow/react-components/Button'
import { Checkbox } from '@servicenow/react-components/Checkbox'
import { Toggle } from '@servicenow/react-components/Toggle'
import { Alert } from '@servicenow/react-components/Alert'
import { Loader } from '@servicenow/react-components/Loader'
import { Modal } from '@servicenow/react-components/Modal'
import { ProgressBar } from '@servicenow/react-components/ProgressBar'
import { isInstanceActive, type RemoteInstance } from '../../services/api'
import { messageOf } from '../../services/ajax'
import { setTargetLock } from '../../services/target'
import {
    createPushRow,
    getPushStatus,
    getPushTargetState,
    newPushSessionId,
    retryPushRow,
    searchPushApps,
    type PushApp,
    type PushTargetState,
} from '../../services/mass-push'
import { SectionHeading, StatusPill, VersionDelta } from '../Bits'
import { EmptyState, ErrorNotice } from '../Feedback'
import { clampPercent } from '../../utils/format'

/**
 * Single Plugin Mass Push: find ONE Store application on the local instance,
 * then update it locally (when needed) and install / update it on every
 * selected remote instance at the same time. Each target gets its own
 * install-log row in one shared session; installs are started in parallel
 * (one per instance, so they never compete for the same install mutex).
 */

const LOCAL_ID = ''
const POLL_MS = 10_000
const TERMINAL = new Set(['complete', 'failed', 'cancelled', 'skipped'])

interface PushTarget {
    id: string
    name: string
    url: string
}

interface TargetCheck {
    loading: boolean
    state?: PushTargetState
    error?: string
}

type EntryStatus = 'starting' | 'queued' | 'installing' | 'in_progress' | 'complete' | 'failed' | 'cancelled' | 'skipped'

interface PushEntry {
    targetId: string
    rowId: string
    status: EntryStatus
    message: string
    percent: number
    current: string
    action: string
    /** Left queued because the instance was busy: the page retries the start. */
    waiting: boolean
}

const actionLabel = (state?: PushTargetState) => {
    switch (state?.action) {
        case 'install':
            return 'Not installed — will be installed'
        case 'update':
            return `Update ${state.current || '?'} available`
        case 'current':
            return 'Already on this version'
        case 'newer':
            return `Newer version installed (${state.current || '?'})`
        default:
            return 'Unknown'
    }
}

const isEligible = (check?: TargetCheck) =>
    Boolean(
        check &&
            !check.loading &&
            !check.error &&
            check.state &&
            (check.state.action === 'install' || check.state.action === 'update') &&
            !check.state.busy,
    )

export default function MassPushView({ instances }: { instances: RemoteInstance[] }) {
    const [term, setTerm] = useState('')
    const [searching, setSearching] = useState(false)
    const [searchError, setSearchError] = useState('')
    const [results, setResults] = useState<PushApp[] | null>(null)
    const [app, setApp] = useState<PushApp | null>(null)

    const [checks, setChecks] = useState<Record<string, TargetCheck>>({})
    const [selected, setSelected] = useState<Set<string>>(new Set())
    const [loadDemoData, setLoadDemoData] = useState(false)
    const [confirmOpen, setConfirmOpen] = useState(false)

    const [sessionId, setSessionId] = useState('')
    const [entries, setEntries] = useState<Record<string, PushEntry>>({})
    const [pushing, setPushing] = useState(false)
    const [pushError, setPushError] = useState('')

    const aborted = useRef(false)
    const entriesRef = useRef(entries)
    entriesRef.current = entries

    useEffect(() => {
        aborted.current = false
        return () => {
            aborted.current = true
            setTargetLock('mass-push', '')
        }
    }, [])

    useEffect(() => {
        setTargetLock('mass-push', pushing ? 'A Single Plugin Mass Push is in progress.' : '')
    }, [pushing])

    const targets: PushTarget[] = useMemo(
        () => [
            { id: LOCAL_ID, name: 'This instance (local)', url: window.location.origin },
            ...instances
                .filter(isInstanceActive)
                .map((instance) => ({ id: instance.sysId, name: instance.name, url: instance.url })),
        ],
        [instances],
    )
    const targetById = useMemo(() => new Map(targets.map((target) => [target.id, target])), [targets])

    /* ---------- search ---------- */

    const runSearch = useCallback(async () => {
        const needle = term.trim()
        if (needle.length < 2) {
            setSearchError('Type at least 2 characters of the application name or scope.')
            return
        }
        setSearching(true)
        setSearchError('')
        try {
            const result = await searchPushApps(needle)
            setResults(result.apps ?? [])
            if (result.error) setSearchError(result.error)
        } catch (caught) {
            setSearchError(messageOf(caught))
            setResults(null)
        } finally {
            setSearching(false)
        }
    }, [term])

    /* ---------- target checks ---------- */

    const checkTarget = useCallback(async (target: PushTarget, chosen: PushApp) => {
        setChecks((previous) => ({ ...previous, [target.id]: { loading: true } }))
        try {
            const state = await getPushTargetState(target.id, chosen, chosen.latest)
            if (aborted.current) return
            setChecks((previous) => ({
                ...previous,
                [target.id]: state.ok ? { loading: false, state } : { loading: false, error: state.error || 'Check failed.' },
            }))
            return state
        } catch (caught) {
            if (aborted.current) return
            setChecks((previous) => ({ ...previous, [target.id]: { loading: false, error: messageOf(caught) } }))
        }
        return undefined
    }, [])

    const checkAll = useCallback(
        async (chosen: PushApp) => {
            setSelected(new Set())
            const outcomes = await Promise.all(targets.map((target) => checkTarget(target, chosen)))
            if (aborted.current) return
            // Pre-select every target that actually needs the push.
            const next = new Set<string>()
            outcomes.forEach((state, index) => {
                if (state?.ok && (state.action === 'install' || state.action === 'update') && !state.busy) {
                    next.add(targets[index].id)
                }
            })
            setSelected(next)
        },
        [targets, checkTarget],
    )

    const chooseApp = (chosen: PushApp) => {
        setApp(chosen)
        setChecks({})
        setEntries({})
        setSessionId('')
        setPushError('')
        void checkAll(chosen)
    }

    const toggleTarget = (id: string) =>
        setSelected((previous) => {
            const next = new Set(previous)
            if (next.has(id)) next.delete(id)
            else next.add(id)
            return next
        })

    const eligibleIds = targets.filter((target) => isEligible(checks[target.id])).map((target) => target.id)
    const chosenIds = eligibleIds.filter((id) => selected.has(id))
    const anyChecking = Object.values(checks).some((check) => check.loading)

    /* ---------- push ---------- */

    /** Keeps the ref in sync immediately so the polling loop never reads a stale snapshot. */
    const updateEntry = (targetId: string, patch: Partial<PushEntry>) => {
        const next = {
            ...entriesRef.current,
            [targetId]: { ...(entriesRef.current[targetId] as PushEntry), ...patch },
        }
        entriesRef.current = next
        setEntries(next)
    }

    const startPush = async () => {
        if (!app || !chosenIds.length) return
        setConfirmOpen(false)
        setPushError('')
        setPushing(true)
        const session = newPushSessionId()
        setSessionId(session)
        const initial: Record<string, PushEntry> = {}
        chosenIds.forEach((id) => {
            initial[id] = {
                targetId: id,
                rowId: '',
                status: 'starting',
                message: 'Requesting the install\u2026',
                percent: 0,
                current: checks[id]?.state?.current || '',
                action: checks[id]?.state?.action || '',
                waiting: false,
            }
        })
        entriesRef.current = initial
        setEntries(initial)

        // One call per target, all in parallel: every instance installs at the same time.
        await Promise.all(
            chosenIds.map(async (id) => {
                try {
                    const result = await createPushRow(id, app.sysId, app.latest, session, loadDemoData)
                    if (aborted.current) return
                    if (result.skipped) {
                        updateEntry(id, { status: 'skipped', message: result.skipped, percent: 100 })
                    } else if (!result.rowId) {
                        updateEntry(id, { status: 'failed', message: result.error || 'The install could not be queued.' })
                    } else if (result.started) {
                        updateEntry(id, {
                            rowId: result.rowId,
                            status: 'installing',
                            message: 'Install accepted — tracking progress.',
                        })
                    } else if (result.busy) {
                        updateEntry(id, {
                            rowId: result.rowId,
                            status: 'queued',
                            waiting: true,
                            message: `Waiting for the instance to be idle (${result.error || 'another install is running'}).`,
                        })
                    } else {
                        updateEntry(id, {
                            rowId: result.rowId,
                            status: 'failed',
                            message: result.error || 'The install could not be started.',
                        })
                    }
                } catch (caught) {
                    if (!aborted.current) updateEntry(id, { status: 'failed', message: messageOf(caught) })
                }
            }),
        )
        if (aborted.current) return
        await followPush(session)
    }

    const followPush = async (session: string) => {
        const sleep = (ms: number) => new Promise<void>((resolve) => window.setTimeout(resolve, ms))
        try {
            for (;;) {
                const open = Object.values(entriesRef.current).filter((entry) => !TERMINAL.has(entry.status))
                if (!open.length) break
                await sleep(POLL_MS)
                if (aborted.current) return

                // Retry rows that were left queued because their instance was busy.
                await Promise.all(
                    Object.values(entriesRef.current)
                        .filter((entry) => entry.waiting && entry.rowId && entry.status === 'queued')
                        .map(async (entry) => {
                            try {
                                const retry = await retryPushRow(entry.targetId, entry.rowId, loadDemoData)
                                if (retry.ok) {
                                    updateEntry(entry.targetId, {
                                        waiting: false,
                                        status: 'installing',
                                        message: 'Install accepted — tracking progress.',
                                    })
                                } else if (!retry.busy && retry.error && !/already/i.test(retry.error)) {
                                    updateEntry(entry.targetId, { message: retry.error })
                                }
                            } catch {
                                /* transient: try again on the next poll */
                            }
                        }),
                )
                if (aborted.current) return

                try {
                    const status = await getPushStatus(session)
                    if (aborted.current) return
                    const byRow = new Map((status.rows ?? []).map((row) => [row.rowId, row]))
                    const next = { ...entriesRef.current }
                    Object.values(entriesRef.current).forEach((entry) => {
                        const row = entry.rowId ? byRow.get(entry.rowId) : undefined
                        if (!row) return
                        next[entry.targetId] = {
                            ...entry,
                            status: row.status as EntryStatus,
                            percent: clampPercent(row.percent),
                            message: row.message || entry.message,
                            waiting: row.status === 'queued' ? entry.waiting : false,
                        }
                    })
                    entriesRef.current = next
                    setEntries(next)
                    setPushError('')
                } catch (caught) {
                    setPushError(`Progress could not be refreshed: ${messageOf(caught)} — retrying.`)
                }
            }
            setPushError('')
        } finally {
            if (!aborted.current) setPushing(false)
        }
    }

    const entryList = Object.values(entries)
    const done = entryList.filter((entry) => TERMINAL.has(entry.status)).length
    const failed = entryList.filter((entry) => entry.status === 'failed').length
    const complete = entryList.filter((entry) => entry.status === 'complete').length

    /* ---------- render ---------- */

    return (
        <div className="npu-stack">
            <section className="npu-panel npu-stack npu-stack--tight" aria-labelledby="npu-push-search">
                <SectionHeading
                    label="Single Plugin Mass Push"
                    description="Search one Store application on this instance, then update it here (if needed) and install or update it on the selected remote instances at the same time."
                />
                <h3 id="npu-push-search" style={{ margin: 0, fontSize: '1rem' }}>
                    1. Find the application on the local instance
                </h3>
                <div
                    className="npu-row"
                    role="search"
                    onKeyDown={(event) => {
                        if (event.key === 'Enter') {
                            event.preventDefault()
                            void runSearch()
                        }
                    }}
                >
                    <Input
                        label="Application name or scope"
                        type="text"
                        size="sm"
                        value={term}
                        placeholder="e.g. Vulnerability Response or sn_vul"
                        disabled={pushing}
                        onInput={(event) => setTerm(event.detail?.payload?.fieldValue ?? '')}
                    />
                    <Button
                        label={searching ? 'Searching\u2026' : 'Search'}
                        variant="primary"
                        size="sm"
                        icon="magnifying-glass-outline"
                        disabled={searching || pushing}
                        onClicked={() => void runSearch()}
                    />
                </div>

                {searchError ? <ErrorNotice status="warning" header="Search" message={searchError} /> : null}
                {searching ? <Loader label={'Searching installed applications\u2026'} size="md" announceLabel /> : null}

                {results && !searching ? (
                    results.length === 0 ? (
                        <EmptyState
                            title="No installed Store application matches"
                            description="Only Store applications installed on this instance can be pushed."
                        />
                    ) : (
                        <div className="npu-table-wrap" style={{ maxHeight: '18rem', overflowY: 'auto' }}>
                            <table className="npu-table">
                                <caption className="npu-sr-only">Matching applications on the local instance</caption>
                                <thead>
                                    <tr>
                                        <th scope="col">Application</th>
                                        <th scope="col">Scope</th>
                                        <th scope="col">Local version</th>
                                        <th scope="col">
                                            <span className="npu-sr-only">Action</span>
                                        </th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {results.map((item) => (
                                        <tr key={item.sysId} aria-selected={app?.sysId === item.sysId}>
                                            <th scope="row" style={{ fontWeight: app?.sysId === item.sysId ? 600 : 400 }}>
                                                {item.name}
                                            </th>
                                            <td>
                                                <code>{item.scope}</code>
                                            </td>
                                            <td>
                                                {item.updateAvailable ? (
                                                    <VersionDelta current={item.current} target={item.latest} />
                                                ) : (
                                                    <span>{`${item.current || '?'} (up to date)`}</span>
                                                )}
                                            </td>
                                            <td>
                                                <Button
                                                    label={app?.sysId === item.sysId ? 'Selected' : 'Select'}
                                                    variant={app?.sysId === item.sysId ? 'primary' : 'secondary'}
                                                    size="sm"
                                                    disabled={pushing}
                                                    configAria={{ 'aria-label': `Select ${item.name}` }}
                                                    onClicked={() => chooseApp(item)}
                                                />
                                            </td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        </div>
                    )
                ) : null}
            </section>

            {app ? (
                <section className="npu-panel npu-stack npu-stack--tight" aria-labelledby="npu-push-targets">
                    <div className="npu-row npu-row--between">
                        <h3 id="npu-push-targets" style={{ margin: 0, fontSize: '1rem' }}>
                            {`2. Choose the instances for ${app.name}`}
                        </h3>
                        <Button
                            label="Re-check instances"
                            variant="tertiary"
                            size="sm"
                            disabled={pushing || anyChecking}
                            onClicked={() => void checkAll(app)}
                        />
                    </div>
                    <p className="npu-muted">
                        {`Version to push: `}
                        <strong>{app.latest || '?'}</strong>
                        {app.updateAvailable
                            ? ` (the local instance is on ${app.current} and will be updated too when selected).`
                            : ' (the version installed on the local instance).'}
                    </p>

                    <div className="npu-table-wrap">
                        <table className="npu-table">
                            <caption className="npu-sr-only">Target instances for the push</caption>
                            <thead>
                                <tr>
                                    <th scope="col" style={{ width: '3rem' }}>
                                        <span className="npu-sr-only">Include</span>
                                    </th>
                                    <th scope="col">Instance</th>
                                    <th scope="col">Installed</th>
                                    <th scope="col">Action</th>
                                    <th scope="col">Push status</th>
                                </tr>
                            </thead>
                            <tbody>
                                {targets.map((target) => {
                                    const check = checks[target.id]
                                    const eligible = isEligible(check)
                                    const entry = entries[target.id]
                                    return (
                                        <tr key={target.id || 'local'}>
                                            <td>
                                                <Checkbox
                                                    manageChecked
                                                    checked={eligible && selected.has(target.id)}
                                                    disabled={pushing || !eligible}
                                                    configAria={{
                                                        checkbox: { 'aria-label': `Push to ${target.name}` },
                                                    }}
                                                    onCheckedSet={() => toggleTarget(target.id)}
                                                />
                                            </td>
                                            <th scope="row" style={{ fontWeight: 400 }}>
                                                {target.name}
                                                {target.id ? (
                                                    <>
                                                        {' '}
                                                        <span className="npu-badge npu-badge--remote">Remote</span>
                                                    </>
                                                ) : null}
                                                <br />
                                                <span className="npu-muted">{target.url}</span>
                                            </th>
                                            <td>
                                                {check?.loading ? (
                                                    <Loader label={`Checking ${target.name}`} size="md" />
                                                ) : check?.state ? (
                                                    check.state.installed ? (
                                                        <code>{check.state.current || '?'}</code>
                                                    ) : (
                                                        <span className="npu-muted">Not installed</span>
                                                    )
                                                ) : (
                                                    <span className="npu-muted">{'\u2014'}</span>
                                                )}
                                            </td>
                                            <td>
                                                {check?.error ? (
                                                    <span className="npu-badge npu-badge--fail" title={check.error}>
                                                        Check failed
                                                    </span>
                                                ) : check?.state ? (
                                                    <span className="npu-stack npu-stack--tight">
                                                        <span>{actionLabel(check.state)}</span>
                                                        {check.state.busy ? (
                                                            <span className="npu-muted">{check.state.reason}</span>
                                                        ) : null}
                                                        {check.state.running ? (
                                                            <span className="npu-muted">
                                                                {`Another install is running there (${check.state.activity || check.state.running}); this one will wait for it.`}
                                                            </span>
                                                        ) : null}
                                                    </span>
                                                ) : null}
                                                {check?.error ? <p className="npu-muted">{check.error}</p> : null}
                                            </td>
                                            <td className="npu-progress-cell">
                                                {entry ? (
                                                    <span className="npu-stack npu-stack--tight">
                                                        {entry.status === 'skipped' ? (
                                                            <span className="npu-badge npu-badge--neutral">Skipped</span>
                                                        ) : entry.status === 'starting' ? (
                                                            <Loader label="Starting" size="md" />
                                                        ) : (
                                                            <StatusPill status={entry.status} />
                                                        )}
                                                        {entry.status !== 'skipped' && entry.status !== 'starting' ? (
                                                            <ProgressBar
                                                                value={entry.percent}
                                                                max={100}
                                                                size="sm"
                                                                pathType={
                                                                    entry.status === 'failed'
                                                                        ? 'error'
                                                                        : entry.status === 'complete'
                                                                          ? 'positive'
                                                                          : 'initial'
                                                                }
                                                                configAria={{
                                                                    progressbar: {
                                                                        'aria-label': `${target.name}: ${entry.percent}%`,
                                                                    },
                                                                }}
                                                            />
                                                        ) : null}
                                                        <span className="npu-muted">{entry.message}</span>
                                                    </span>
                                                ) : (
                                                    <span className="npu-muted">{'\u2014'}</span>
                                                )}
                                            </td>
                                        </tr>
                                    )
                                })}
                            </tbody>
                        </table>
                    </div>

                    {targets.length === 1 ? (
                        <Alert
                            status="info"
                            header="No remote instance available"
                            content="Add and activate remote instances with Manage instances in the header to push this application to them."
                        />
                    ) : null}

                    <div className="npu-row npu-row--between">
                        <Toggle
                            label="Load demo data (where available)"
                            labelPosition="end"
                            checked={loadDemoData}
                            disabled={pushing}
                            onCheckedSet={(event) => setLoadDemoData(Boolean(event.detail?.payload?.value))}
                        />
                        <span className="npu-btn3d">
                            <Button
                                label={
                                    pushing
                                        ? 'Push in progress\u2026'
                                        : `Push to ${chosenIds.length} instance${chosenIds.length === 1 ? '' : 's'}`
                                }
                                variant="primary"
                                disabled={pushing || anyChecking || chosenIds.length === 0}
                                onClicked={() => setConfirmOpen(true)}
                            />
                        </span>
                    </div>

                    {pushError ? <Alert status="warning" header="Push" content={pushError} /> : null}
                    {entryList.length && !pushing ? (
                        <Alert
                            status={failed ? 'warning' : 'positive'}
                            header="Push finished"
                            content={`${complete} complete, ${failed} failed, ${entryList.length - complete - failed} skipped or cancelled. Session ${sessionId}.`}
                        />
                    ) : null}
                    {pushing ? (
                        <p className="npu-muted" aria-live="polite">
                            {`${done} of ${entryList.length} instance${entryList.length === 1 ? '' : 's'} finished. Installs keep running server-side if you leave this page; rows still waiting are started by the server queue.`}
                        </p>
                    ) : null}
                </section>
            ) : null}

            <Modal
                opened={confirmOpen}
                size="md"
                headerLabel={app ? `Push ${app.name} ${app.latest} to ${chosenIds.length} instance${chosenIds.length === 1 ? '' : 's'}?` : 'Push'}
                onOpenedSet={() => setConfirmOpen(false)}
            >
                <div className="npu-stack npu-stack--tight">
                    <div className="npu-modal-actions" role="group" aria-label="Confirm or cancel the push">
                        <span className="npu-btn3d">
                            <Button label="Cancel" variant="secondary" onClicked={() => setConfirmOpen(false)} />
                        </span>
                        <span className="npu-btn3d">
                            <Button
                                label={`Push to ${chosenIds.length}`}
                                variant="primary-negative"
                                onClicked={() => void startPush()}
                            />
                        </span>
                    </div>
                    <Alert
                        status="warning"
                        header="This cannot be undone"
                        content="The application is installed or upgraded in place on every selected instance at the same time. There is no rollback from this console."
                    />
                    <ul className="npu-deplist">
                        {chosenIds.map((id) => {
                            const target = targetById.get(id)
                            const state = checks[id]?.state
                            return (
                                <li key={id || 'local'}>
                                    {`${target?.name ?? id}: `}
                                    {state?.action === 'install'
                                        ? `install ${app?.latest}`
                                        : `update ${state?.current || '?'} to ${app?.latest}`}
                                </li>
                            )
                        })}
                    </ul>
                    <p className="npu-muted">
                        {loadDemoData
                            ? 'Demo data is requested where the target version ships it.'
                            : 'Demo data is not loaded.'}
                    </p>
                </div>
            </Modal>
        </div>
    )
}
