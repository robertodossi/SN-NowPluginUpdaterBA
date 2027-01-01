import React, { useEffect, useRef, useState } from 'react'
import { Button } from '@servicenow/react-components/Button'
import { Alert } from '@servicenow/react-components/Alert'
import { Select } from '@servicenow/react-components/Select'
import { Loader } from '@servicenow/react-components/Loader'
import { ProgressBar } from '@servicenow/react-components/ProgressBar'
import { HighlightedValue } from '@servicenow/react-components/HighlightedValue'
import {
    getBatchStatus,
    getSuiteData,
    getSuitePlan,
    type BatchStatus,
    type SuiteBatchMode,
    type SuiteMemberState,
    type SuiteOverview,
    type SuitePlan,
} from '../../services/api'
import { messageOf } from '../../services/ajax'
import { launchSuiteInstall, type SuiteDependency } from '../../services/suite-install'
import { useAsync } from '../../hooks/useAsync'
import { EmptyState, ErrorNotice } from '../Feedback'
import { DefinitionGrid, SectionHeading, VersionDelta } from '../Bits'
import SuiteConfirmModal from './SuiteConfirmModal'

const POLL_MS = 10_000

type RunState = {
    phase: 'idle' | 'starting' | 'running' | 'done' | 'error'
    sessionId: string
    status: BatchStatus | null
    message: string
    /** 'align' = experimental Align suite batch. */
    mode: SuiteBatchMode
    /** Suite the run targets (used to verify an align run after it finished). */
    suiteName: string
    suiteVersion: string
    /** Align runs: did the platform register the target suite as installed? */
    registered: boolean | null
    /** Align runs: appId of the chosen not-installed member (the anchor row). */
    alignAppId: string
}

const IDLE: RunState = {
    phase: 'idle',
    sessionId: '',
    status: null,
    message: '',
    mode: 'update',
    suiteName: '',
    suiteVersion: '',
    registered: null,
    alignAppId: '',
}

const STATE_META: Record<SuiteMemberState, { label: string; color: 'info' | 'positive' | 'warning' | 'critical' | 'gray' }> = {
    update: { label: 'Needs update', color: 'info' },
    current: { label: 'Up to date', color: 'positive' },
    downgrade: { label: 'Newer installed - skipped', color: 'gray' },
    unavailable: { label: 'Version not available', color: 'warning' },
    blocked: { label: 'Blocked', color: 'critical' },
}

export default function SuitePanel({
    instanceName,
    installing,
    syncRunning,
    onOpenMonitor,
    onFinished,
    onRunningChange,
}: {
    instanceName: string
    installing: number
    syncRunning: boolean
    onOpenMonitor: (sessionId: string) => void
    onFinished: () => void
    onRunningChange: (running: boolean) => void
}) {
    const suites = useAsync(getSuiteData)
    const [targetId, setTargetId] = useState('')
    const [plan, setPlan] = useState<SuitePlan | null>(null)
    const [planError, setPlanError] = useState('')
    const [planLoading, setPlanLoading] = useState(false)
    const [planTick, setPlanTick] = useState(0)
    const [confirmOpen, setConfirmOpen] = useState(false)
    const [run, setRun] = useState<RunState>(IDLE)
    const mounted = useRef(true)

    useEffect(() => {
        mounted.current = true
        return () => {
            mounted.current = false
        }
    }, [])

    const list: SuiteOverview[] = suites.data?.suites ?? []
    const candidates = list.flatMap((suite) => suite.updates)
    const active = run.phase === 'starting' || run.phase === 'running'

    useEffect(() => {
        onRunningChange(active)
    }, [active])

    /* Default target: the newest compatible version; keep a still-valid choice. */
    useEffect(() => {
        if (targetId && candidates.some((candidate) => candidate.sysId === targetId)) return
        setTargetId(candidates[0]?.sysId ?? '')
    }, [suites.data])

    useEffect(() => {
        if (!targetId) {
            setPlan(null)
            setPlanError('')
            return undefined
        }
        let cancelled = false
        setPlanLoading(true)
        setPlanError('')
        getSuitePlan(targetId)
            .then((result) => {
                if (cancelled) return
                setPlan(result.plan ?? null)
                setPlanError(result.error || '')
            })
            .catch((caught: unknown) => {
                if (!cancelled) setPlanError(messageOf(caught))
            })
            .finally(() => {
                if (!cancelled) setPlanLoading(false)
            })
        return () => {
            cancelled = true
        }
    }, [targetId, planTick])

    /* Follow the batch through the existing reconciler until every row is final. */
    useEffect(() => {
        if (run.phase !== 'running' || !run.sessionId) return undefined
        let stopped = false
        const poll = async () => {
            try {
                const status = await getBatchStatus(run.sessionId)
                if (stopped || !mounted.current) return
                if (status.done) {
                    const counts = status.counts ?? {}
                    if (run.mode === 'align') {
                        stopped = true
                        /* Success only when the suite now shows the target version as installed. */
                        let registered = false
                        let checkError = ''
                        try {
                            const data = await getSuiteData()
                            registered = (data.suites ?? []).some(
                                (suite) =>
                                    suite.name === run.suiteName && suite.installed?.version === run.suiteVersion,
                            )
                        } catch (caught) {
                            checkError = messageOf(caught)
                        }
                        if (!mounted.current) return
                        const anchorRow =
                            status.rows?.find((row) => row.appId === run.alignAppId) ?? status.rows?.[0]
                        const rowMessage = anchorRow?.message || ''
                        setRun((previous) => ({
                            ...previous,
                            phase: 'done',
                            status,
                            registered,
                            message: registered
                                ? `The platform now registers ${run.suiteName} ${run.suiteVersion} as installed.`
                                : `The platform did not register ${run.suiteName} ${run.suiteVersion} as installed.${rowMessage ? ` ${rowMessage}` : ''}${checkError ? ` (Suite check failed: ${checkError})` : ''}`,
                        }))
                    } else {
                        setRun((previous) => ({
                            ...previous,
                            phase: 'done',
                            sessionId: run.sessionId,
                            status,
                            message: `Suite install finished: ${counts.complete ?? 0} updated, ${counts.failed ?? 0} failed, ${counts.cancelled ?? 0} cancelled.`,
                        }))
                    }
                    suites.reload()
                    setPlanTick((tick) => tick + 1)
                    onFinished()
                } else {
                    setRun((previous) => ({ ...previous, status }))
                }
            } catch (caught) {
                if (!stopped && mounted.current) setRun((previous) => ({ ...previous, message: messageOf(caught) }))
            }
        }
        poll()
        const timer = window.setInterval(poll, POLL_MS)
        return () => {
            stopped = true
            window.clearInterval(timer)
        }
    }, [run.phase, run.sessionId])

    const startSuite = async (dependencies: SuiteDependency[], alignAppId: string, loadDemoData: boolean) => {
        if (!plan || active) return
        const mode: SuiteBatchMode = plan.alignOnly ? 'align' : 'update'
        const target = {
            mode,
            suiteName: plan.suite.name,
            suiteVersion: plan.suite.version,
            alignAppId: mode === 'align' ? alignAppId : '',
        }
        setRun({ ...IDLE, ...target, phase: 'starting' })
        try {
            const launch = await launchSuiteInstall(
                plan.suite.sysId,
                dependencies,
                mode,
                target.alignAppId,
                loadDemoData,
            )
            if (!mounted.current) return
            setConfirmOpen(false)
            const skipped = launch.batch.skipped?.length ?? 0
            setRun({
                ...IDLE,
                ...target,
                phase: 'running',
                sessionId: launch.sessionId,
                status: null,
                message: skipped
                    ? `${skipped} application${skipped === 1 ? ' was' : 's were'} left out of the batch (see the confirmation details).`
                    : '',
            })
        } catch (caught) {
            if (!mounted.current) return
            setConfirmOpen(false)
            setRun({ ...IDLE, ...target, phase: 'error', message: messageOf(caught) })
            setPlanTick((tick) => tick + 1)
            onFinished()
        }
    }

    const blockedBy =
        installing > 0
            ? 'Wait for the running installs to finish before updating the suite.'
            : syncRunning
              ? 'Wait for the Store sync to finish before updating the suite.'
              : active
                ? 'The suite update is already running.'
                : plan?.blockReason || ''
    const canUpdate = Boolean(plan) && !planLoading && !blockedBy

    const counts = run.status?.counts ?? {}
    const rows = run.status?.rows ?? []
    const percent = rows.length
        ? Math.round(rows.reduce((sum, row) => sum + Math.max(0, Math.min(100, Number(row.percent ?? 0))), 0) / rows.length)
        : 0

    const shownRows = (plan?.rows ?? []).filter((row) => row.state !== 'current')

    return (
        <section className="npu-stack" aria-label="AI Suites">
            <SectionHeading
                label="AI Suites"
                description="AI suites installed on this instance and the newer compatible suite versions."
                actions={
                    <Button
                        label="Refresh suites"
                        variant="secondary"
                        disabled={suites.loading || active}
                        onClicked={() => {
                            suites.reload()
                            setPlanTick((tick) => tick + 1)
                        }}
                    />
                }
            />

            {suites.loading && !suites.data ? (
                <div className="npu-panel">
                    <Loader label={'Loading AI suite information\u2026'} size="md" announceLabel />
                </div>
            ) : null}
            {suites.error ? (
                <ErrorNotice header="AI suites unavailable" message={suites.error} onRetry={suites.reload} />
            ) : null}
            {suites.data?.error ? (
                <ErrorNotice status="warning" header="AI suite data is incomplete" message={suites.data.error} />
            ) : null}
            {suites.data && !suites.data.error && !list.length ? (
                <EmptyState title="No AI suite installed" description="No installed suite configuration was found." />
            ) : null}

            {list.map((suite) => (
                <div key={suite.installed.sysId} className="npu-banner">
                    <DefinitionGrid
                        items={[
                            { term: 'Suite', value: suite.name || 'Unknown' },
                            { term: 'Installed version', value: suite.installed.version || 'Unknown' },
                            { term: 'Platform', value: suite.installed.platform || 'Unknown' },
                            {
                                term: 'Newer compatible versions',
                                value: suite.updates.length ? String(suite.updates.length) : 'None',
                            },
                        ]}
                    />
                </div>
            ))}

            {suites.data && list.length && !candidates.length ? (
                <Alert
                    status="positive"
                    header="AI suites are up to date"
                    content={list
                        .map((suite) => `${suite.name} ${suite.installed.version} is the newest compatible version.`)
                        .join(' ')}
                />
            ) : null}

            {candidates.length ? (
                <div className="npu-stack npu-stack--tight">
                    <div className="npu-row npu-row--between">
                        <Select
                            label="Target suite version"
                            size="sm"
                            selectedItem={targetId}
                            disabled={active}
                            items={candidates.map((candidate) => ({
                                id: candidate.sysId,
                                label: `${candidate.name} ${candidate.version}`,
                                sublabel: `Platform ${candidate.platform || 'unknown'}`,
                            }))}
                            onSelectedItemSet={(event) => {
                                const next = String(event.detail?.payload?.value ?? '')
                                if (next) setTargetId(next)
                            }}
                        />
                        <Button
                            label={
                                active
                                    ? run.mode === 'align'
                                        ? 'Suite align running\u2026'
                                        : 'Suite update running\u2026'
                                    : plan?.alignOnly
                                      ? 'Align suite'
                                      : 'Update suite'
                            }
                            variant="primary"
                            disabled={!canUpdate}
                            tooltipContent={
                                blockedBy ||
                                (plan?.alignOnly
                                    ? 'Experimental: install one not-yet-installed member app in a batch tagged with this suite so the platform can register it as installed.'
                                    : 'Update the installed member applications to this suite version.')
                            }
                            onClicked={() => setConfirmOpen(true)}
                        />
                    </div>

                    {planLoading ? <Loader label={'Comparing suite members\u2026'} size="md" announceLabel /> : null}
                    {planError ? (
                        <ErrorNotice
                            status="warning"
                            header="Suite members unavailable"
                            message={planError}
                            onRetry={() => setPlanTick((tick) => tick + 1)}
                        />
                    ) : null}
                    {plan && !planLoading ? (
                        <>
                            <p className="npu-muted">
                                {`${plan.counts.installed} of ${plan.counts.members} suite member apps are installed: ${plan.counts.update} need an update, ${plan.counts.current} already match, ${plan.counts.downgrade} are newer (not downgraded), ${plan.counts.unavailable + plan.counts.blocked} cannot be updated. Apps not installed on this instance are ignored.`}
                            </p>
                            {plan.blockReason && !blockedBy.startsWith('Wait') ? (
                                <Alert status="info" content={plan.blockReason} />
                            ) : null}
                            {plan.alignOnly && plan.alignCandidates?.length ? (
                                <Alert
                                    status="info"
                                    header="Suite version not registered"
                                    content={`All installed member apps already match or exceed ${plan.suite.version}. The suite still shows ${plan.installedVersion || 'an older version'} because the apps were updated individually. Align suite installs ONE member app of the suite that is not installed yet, tagged with suite ${plan.suite.version}, so the platform can register it. Experimental \u2014 try it on a test instance first.`}
                                />
                            ) : null}
                            {shownRows.length ? (
                                <div className="npu-table-wrap">
                                    <table className="npu-table">
                                        <caption className="npu-sr-only">
                                            {`Installed applications of ${plan.suite.name} ${plan.suite.version} that differ from the suite version`}
                                        </caption>
                                        <thead>
                                            <tr>
                                                <th scope="col">Application</th>
                                                <th scope="col">Installed to suite version</th>
                                                <th scope="col">Action</th>
                                            </tr>
                                        </thead>
                                        <tbody>
                                            {shownRows.map((row) => (
                                                <tr key={row.appId}>
                                                    <th scope="row" style={{ fontWeight: 400 }}>
                                                        {row.name}
                                                        <br />
                                                        <code className="npu-muted">{row.scope}</code>
                                                    </th>
                                                    <td>
                                                        <VersionDelta
                                                            current={row.current}
                                                            target={row.requestedVersion || row.target}
                                                        />
                                                    </td>
                                                    <td>
                                                        <HighlightedValue
                                                            label={STATE_META[row.state].label}
                                                            color={STATE_META[row.state].color}
                                                            variant="secondary"
                                                            showIcon
                                                        />
                                                        {row.reason ? <p className="npu-muted">{row.reason}</p> : null}
                                                    </td>
                                                </tr>
                                            ))}
                                        </tbody>
                                    </table>
                                </div>
                            ) : null}
                        </>
                    ) : null}
                </div>
            ) : null}

            {run.phase === 'running' || run.phase === 'starting' ? (
                <div className="npu-stack npu-stack--tight" aria-live="polite">
                    <Alert
                        status="info"
                        header={
                            run.mode === 'align'
                                ? run.phase === 'starting'
                                    ? 'Starting the suite align'
                                    : 'Suite align in progress'
                                : run.phase === 'starting'
                                  ? 'Starting the suite update'
                                  : 'Suite update in progress'
                        }
                        content={
                            run.phase === 'starting'
                                ? 'Creating the batch and launching the install\u2026'
                                : run.mode === 'align'
                                  ? `Waiting for the batch to finish and for the platform to register ${run.suiteName} ${run.suiteVersion}. ${run.message}`
                                  : `${counts.complete ?? 0} of ${counts.total ?? rows.length} applications updated. ${run.message}`
                        }
                    />
                    {run.phase === 'running' ? (
                        <>
                            <ProgressBar
                                value={percent}
                                max={100}
                                size="sm"
                                configAria={{ progressbar: { 'aria-label': `Suite update is ${percent}% complete` } }}
                            />
                            <div className="npu-row">
                                <Button
                                    label="Open in monitor"
                                    variant="secondary"
                                    onClicked={() => onOpenMonitor(run.sessionId)}
                                />
                            </div>
                        </>
                    ) : null}
                </div>
            ) : null}
            {run.phase === 'done' ? (
                <div className="npu-stack npu-stack--tight">
                    <Alert
                        status={
                            run.mode === 'align'
                                ? run.registered
                                    ? 'positive'
                                    : 'warning'
                                : (counts.failed ?? 0) > 0
                                  ? 'warning'
                                  : 'positive'
                        }
                        header={
                            run.mode === 'align'
                                ? run.registered
                                    ? 'Suite registered'
                                    : 'Platform did not register the suite'
                                : undefined
                        }
                        content={run.message}
                    />
                    <div className="npu-row">
                        <Button label="Open in monitor" variant="secondary" onClicked={() => onOpenMonitor(run.sessionId)} />
                    </div>
                </div>
            ) : null}
            {run.phase === 'error' ? (
                <ErrorNotice
                    header={run.mode === 'align' ? 'Suite align failed to start' : 'Suite update failed to start'}
                    message={run.message}
                />
            ) : null}

            {plan ? (
                <SuiteConfirmModal
                    opened={confirmOpen}
                    instanceName={instanceName}
                    plan={plan}
                    busy={run.phase === 'starting'}
                    onCancel={() => {
                        if (run.phase !== 'starting') setConfirmOpen(false)
                    }}
                    onConfirm={startSuite}
                />
            ) : null}
        </section>
    )
}
