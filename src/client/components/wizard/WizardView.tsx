import React, { useCallback, useEffect, useMemo, useState } from 'react'
import { Button } from '@servicenow/react-components/Button'
import { Alert } from '@servicenow/react-components/Alert'
import { Toggle } from '@servicenow/react-components/Toggle'
import {
    getHomeData,
    getUpdatableApps,
    getUpdateImpact,
    type Dependency,
    type UpdatableApp,
} from '../../services/api'
import { messageOf } from '../../services/ajax'
import { useAsync } from '../../hooks/useAsync'
import { useSelection } from '../../hooks/useSelection'
import type { LaunchController } from '../../hooks/useLaunchController'
import { ErrorNotice, LoadingPanel } from '../Feedback'
import { SectionHeading } from '../Bits'
import Stepper, { type StepKey } from './Stepper'
import DiscoverStep, { type SortKey, type SortState } from './DiscoverStep'
import SelectStep from './SelectStep'
import LaunchStep from './LaunchStep'
import ConfirmLaunchModal from './ConfirmLaunchModal'

export default function WizardView({
    launch,
    onOpenMonitor,
}: {
    launch: LaunchController
    onOpenMonitor: (sessionId: string) => void
}) {
    const [step, setStep] = useState<StepKey>('discover')
    const [sort, setSort] = useState<SortState>({ key: 'name', direction: 'asc' })
    const [confirmOpen, setConfirmOpen] = useState(false)
    /** One global demo-data switch for the whole batch; persists across wizard steps. */
    const [loadDemoData, setLoadDemoData] = useState(false)
    const [impact, setImpact] = useState<Record<string, Dependency[]>>({})
    const [impactNote, setImpactNote] = useState('Working out which other applications are affected\u2026')

    const appsState = useAsync(getUpdatableApps)
    const homeState = useAsync(getHomeData)
    const selection = useSelection()

    const apps = useMemo(() => appsState.data?.apps ?? [], [appsState.data])
    const inFlight = useMemo(() => appsState.data?.inFlight ?? [], [appsState.data])
    const instanceName = homeState.data?.info?.instanceName ?? ''
    const busy = launch.preparing || launch.running

    /** inFlight entries from live workers carry only a name. */
    const isInstalling = useCallback(
        (app: UpdatableApp) =>
            inFlight.some((entry) => (entry.appId ? entry.appId === app.sysId : entry.name === app.name)),
        [inFlight],
    )

    useEffect(() => {
        selection.prune(apps.filter((app) => !isInstalling(app)).map((app) => app.sysId))
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [apps, isInstalling])

    // Dependency impact for the discover table is fetched once, in the background.
    useEffect(() => {
        const scopes = apps.map((app) => app.scope).filter(Boolean)
        if (!scopes.length) {
            setImpactNote('')
            return undefined
        }
        let cancelled = false
        setImpactNote('Working out which other applications are affected\u2026')
        getUpdateImpact(scopes)
            .then((result) => {
                if (cancelled) return
                setImpact(result.dependenciesByRoot ?? {})
                setImpactNote(
                    result.partial || result.errors?.length
                        ? 'Dependency impact is incomplete, so the "also updated" counts are a lower bound.'
                        : 'Expand "N more" to see which other applications each update pulls in.',
                )
            })
            .catch((caught: unknown) => {
                if (cancelled) return
                setImpact({})
                setImpactNote(`Dependency impact is unavailable (${messageOf(caught)}).`)
            })
        return () => {
            cancelled = true
        }
    }, [apps])

    const onSort = useCallback((key: SortKey) => {
        setSort((previous) =>
            previous.key === key
                ? { key, direction: previous.direction === 'asc' ? 'desc' : 'asc' }
                : { key, direction: 'asc' },
        )
    }, [])

    const selectedApps = useMemo(
        () => apps.filter((app) => selection.has(app.sysId)),
        [apps, selection],
    )

    const demoCapable = useMemo(() => apps.filter((app) => app.hasDemoData).length, [apps])
    const selectedDemoCapable = useMemo(
        () => selectedApps.filter((app) => app.hasDemoData).length,
        [selectedApps],
    )

    const confirmLaunch = useCallback(() => {
        if (busy) return
        setConfirmOpen(false)
        setStep('launch')
        launch.start(
            selectedApps.map((app) => app.sysId),
            loadDemoData,
        )
    }, [busy, launch, selectedApps, loadDemoData])

    const startOver = useCallback(() => {
        launch.reset()
        setStep('select')
    }, [launch])

    if (appsState.loading && !appsState.data) {
        return <LoadingPanel label={'Looking for available updates\u2026'} />
    }
    if (appsState.error && !appsState.data) {
        return <ErrorNotice message={appsState.error} onRetry={appsState.reload} />
    }

    return (
        <div className="npu-stack">
            <SectionHeading
                label="Update wizard"
                description="Discover what can be updated, choose the applications, then launch the batch."
                actions={
                    <Button
                        label="Refresh list"
                        variant="secondary"
                        disabled={busy || appsState.loading}
                        onClicked={appsState.reload}
                    />
                }
            />
            {step !== 'launch' ? (
                <div className="npu-toolbar" role="toolbar" aria-label="Wizard actions">
                    <div className="npu-toolbar__group">
                        <span className="npu-btn3d">
                            <Button
                                label="Back"
                                variant="secondary"
                                disabled={step === 'discover'}
                                onClicked={() => setStep('discover')}
                            />
                        </span>
                        {step === 'discover' ? (
                            <span className="npu-btn3d">
                                <Button
                                    label="Choose applications"
                                    variant="primary"
                                    disabled={!apps.length || busy}
                                    onClicked={() => setStep('select')}
                                />
                            </span>
                        ) : (
                            <span className="npu-btn3d">
                                <Button
                                    label={
                                        selection.size
                                            ? `Review and install ${selection.size}`
                                            : 'Review and install'
                                    }
                                    variant="primary"
                                    disabled={busy || selection.size === 0}
                                    onClicked={() => setConfirmOpen(true)}
                                />
                            </span>
                        )}
                    </div>
                    <div className="npu-toolbar__group npu-toolbar__group--option">
                        <Toggle
                            label="Load demo data (where available)"
                            labelPosition="end"
                            checked={loadDemoData}
                            disabled={busy}
                            configAria={{ switch: { 'aria-describedby': 'npu-demo-data-help' } }}
                            onCheckedSet={(event) => setLoadDemoData(Boolean(event.detail?.payload?.value))}
                        />
                        <p id="npu-demo-data-help" className="npu-muted npu-toolbar__help">
                            {step === 'select'
                                ? `Applies to the whole batch. Only apps that ship demo data get it (${selectedDemoCapable} of ${selection.size} selected; ${demoCapable} available overall). Adds sample records.`
                                : `Applies to the whole batch. Only apps that ship demo data get it (${demoCapable} of ${apps.length} available). Adds sample records.`}
                        </p>
                    </div>
                </div>
            ) : null}

            <Stepper current={step} />

            {appsState.data?.error ? (
                <ErrorNotice
                    status="warning"
                    header="The application list may be incomplete"
                    message={appsState.data.error}
                    onRetry={appsState.reload}
                />
            ) : null}
            {busy && step !== 'launch' ? (
                <Alert
                    status="info"
                    header="A launch is running"
                    content="The wizard is read-only until the current batch has finished being enqueued."
                />
            ) : null}

            {step === 'discover' ? (
                <DiscoverStep
                    apps={apps}
                    dependenciesByRoot={impact}
                    impactNote={impactNote}
                    sort={sort}
                    onSort={onSort}
                />
            ) : null}
            {step === 'select' ? (
                <SelectStep
                    apps={apps}
                    isInstalling={isInstalling}
                    selection={selection}
                    sort={sort}
                    onSort={onSort}
                    disabled={busy}
                />
            ) : null}
            {step === 'launch' ? (
                <LaunchStep launch={launch} onOpenMonitor={onOpenMonitor} onStartOver={startOver} />
            ) : null}

            <ConfirmLaunchModal
                opened={confirmOpen}
                instanceName={instanceName}
                apps={selectedApps}
                busy={busy}
                loadDemoData={loadDemoData}
                onCancel={() => setConfirmOpen(false)}
                onConfirm={confirmLaunch}
            />
        </div>
    )
}
