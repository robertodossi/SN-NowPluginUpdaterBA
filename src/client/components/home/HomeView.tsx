import React, { useEffect, useRef, useState } from 'react'
import { Button } from '@servicenow/react-components/Button'
import { Alert } from '@servicenow/react-components/Alert'
import { TextLink } from '@servicenow/react-components/TextLink'
import { getActiveBatch, getHomeData } from '../../services/api'
import { messageOf } from '../../services/ajax'
import { useAsync } from '../../hooks/useAsync'
import { ErrorNotice, LoadingPanel } from '../Feedback'
import { DefinitionGrid, SectionHeading } from '../Bits'
import { formatUtc } from '../../utils/format'
import KpiCards from './KpiCards'
import { runStoreSync } from '../../services/store-sync'
import { setTargetLock } from '../../services/target'
import SuitePanel from './SuitePanel'
import ExportPanel from './ExportPanel'

type SyncState = { phase: 'idle' | 'running' | 'done' | 'error'; percent: number; message: string }

export default function HomeView({
    onStartWizard,
    onOpenMonitor,
}: {
    onStartWizard: () => void
    onOpenMonitor: (sessionId: string) => void
}) {
    const home = useAsync(getHomeData)
    const [jumpError, setJumpError] = useState('')
    const [jumping, setJumping] = useState(false)
    const [sync, setSync] = useState<SyncState>({ phase: 'idle', percent: 0, message: '' })
    const [suiteRunning, setSuiteRunning] = useState(false)
    const mounted = useRef(true)

    useEffect(() => {
        mounted.current = true
        return () => {
            mounted.current = false
        }
    }, [])

    // Keep the target fixed while a suite install is being prepared / started from this view.
    useEffect(() => {
        setTargetLock('home-suite', suiteRunning ? 'A suite install is starting.' : '')
        return () => setTargetLock('home-suite', '')
    }, [suiteRunning])

    const syncStore = async () => {
        if (sync.phase === 'running') return
        setSync({ phase: 'running', percent: 0, message: '' })
        try {
            await runStoreSync({
                onProgress: (percent) => {
                    if (mounted.current) setSync((previous) => ({ ...previous, percent }))
                },
                isAborted: () => !mounted.current,
            })
            if (!mounted.current) return
            setSync({
                phase: 'done',
                percent: 100,
                message: 'Store sync complete. The list of available updates has been refreshed.',
            })
            home.reload()
        } catch (caught) {
            if (!mounted.current) return
            setSync({ phase: 'error', percent: 0, message: messageOf(caught) })
            home.reload()
        }
    }

    const openRunningBatch = async () => {
        if (jumping) return
        setJumping(true)
        setJumpError('')
        try {
            const active = await getActiveBatch()
            if (active.sessionId) onOpenMonitor(active.sessionId)
            else setJumpError('No running batch was found. It may have just finished — open the monitor to check.')
        } catch (caught) {
            setJumpError(messageOf(caught))
        } finally {
            setJumping(false)
        }
    }

    if (home.loading && !home.data) {
        return <LoadingPanel label={'Loading instance and application data\u2026'} />
    }
    if (home.error && !home.data) return <ErrorNotice message={home.error} onRetry={home.reload} />

    const info = home.data?.info ?? {}
    const appData = home.data?.appData ?? {}
    const apps = appData.apps ?? []
    const inFlight = appData.inFlight ?? []
    const upToDate = Number(appData.appsUpToDate ?? 0)
    const installing = Number(info.installsRunning ?? inFlight.length ?? 0)
    const remote = info.target?.mode === 'remote'
    const remoteBase = remote && info.target?.url ? info.target.url.replace(/\/+$/, '') : ''

    return (
        <div className="npu-stack">
            <SectionHeading
                label="Overview"
                description={
                    remote
                        ? `Store application updates available on the remote instance ${info.target?.name || info.instanceName || ''}.`
                        : 'Store application updates available on this instance.'
                }
                actions={
                    <>
                        <Button label="Start wizard" variant="primary" onClicked={onStartWizard} />
                        <Button
                            label={sync.phase === 'running' ? 'Syncing Store\u2026' : 'Sync with Store'}
                            variant="secondary"
                            disabled={sync.phase === 'running' || installing > 0 || suiteRunning}
                            tooltipContent={
                                installing > 0 || suiteRunning
                                    ? 'Wait for the running installs to finish before syncing with the Store.'
                                    : 'Refresh available versions from the ServiceNow Store (same as Sync in Application Manager).'
                            }
                            onClicked={syncStore}
                        />
                        <Button
                            label="Refresh"
                            variant="secondary"
                            disabled={home.loading}
                            onClicked={home.reload}
                        />
                        <Button label="Open monitor" variant="tertiary" onClicked={() => onOpenMonitor('')} />
                    </>
                }
            />

            {home.error ? <ErrorNotice message={home.error} header="Refresh failed" onRetry={home.reload} /> : null}
            {home.data?.infoError ? (
                <ErrorNotice
                    status="warning"
                    header="Instance details are incomplete"
                    message={home.data.infoError}
                />
            ) : null}
            {home.data?.appsError || appData.error ? (
                <ErrorNotice
                    status="warning"
                    header="Application data is incomplete"
                    message={home.data?.appsError || appData.error || ''}
                    onRetry={home.reload}
                />
            ) : null}
            {jumpError ? <Alert status="warning" content={jumpError} /> : null}
            {sync.phase === 'running' ? (
                <Alert
                    status="info"
                    header="Syncing with the Store"
                    content={`Store sync in progress (${sync.percent}%). This usually takes a few minutes \u2014 keep this page open.`}
                />
            ) : null}
            {sync.phase === 'done' ? <Alert status="positive" content={sync.message} /> : null}
            {sync.phase === 'error' ? (
                <ErrorNotice header="Store sync failed" message={sync.message} onRetry={syncStore} />
            ) : null}

            <section className="npu-banner" aria-label="Instance details">
                <DefinitionGrid
                    items={[
                        { term: 'Instance', value: info.instanceName || 'Unknown' },
                        {
                            term: 'Target',
                            value: remote
                                ? `Remote: ${info.target?.name || 'saved instance'}${info.target?.url ? ` (${info.target.url})` : ''}`
                                : 'Local (this instance)',
                        },
                        { term: 'Release', value: info.versionLabel || 'Unknown' },
                        { term: 'Data centre', value: info.dataCenter || 'Unknown' },
                        { term: 'Database', value: info.dbType || 'Unknown' },
                        { term: 'Last upgrade', value: formatUtc(info.lastUpgraded) },
                        { term: 'Last Store sync', value: formatUtc(info.lastStoreSync) },
                    ]}
                />
            </section>

            <KpiCards
                total={upToDate + apps.length}
                upToDate={upToDate}
                updatable={apps.length}
                installing={installing}
                onOpenUpdatable={onStartWizard}
                onOpenInstalling={openRunningBatch}
                installingBusy={jumping}
            />

            <SuitePanel
                instanceName={info.instanceName || ''}
                installing={installing}
                syncRunning={sync.phase === 'running'}
                onOpenMonitor={onOpenMonitor}
                onFinished={home.reload}
                onRunningChange={setSuiteRunning}
            />

            <p className="npu-muted">
                Use Sync with Store to refresh what the instance knows about available versions. The same sync is
                also available in the native{' '}
                <TextLink
                    label="Application Manager"
                    href={`${remoteBase}/now/nav/ui/classic/params/target/%24addonstore.do`}
                    opensWindow
                    underlined
                />
                .
            </p>

            <ExportPanel />
        </div>
    )
}
