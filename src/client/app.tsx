import React, { useCallback, useEffect, useRef, useState } from 'react'
import { Heading } from '@servicenow/react-components/Heading'
import { Alert } from '@servicenow/react-components/Alert'
import HomeView from './components/home/HomeView'
import WizardView from './components/wizard/WizardView'
import MonitorView from './components/monitor/MonitorView'
import GuideView from './components/guide/GuideView'
import MassPushView from './components/push/MassPushView'
import { LoadingPanel } from './components/Feedback'
import TargetBar from './components/target/TargetBar'
import ManageInstancesModal from './components/target/ManageInstancesModal'
import { useLaunchController } from './hooks/useLaunchController'
import { isInstanceActive, listInstances, type RemoteInstance } from './services/api'
import { messageOf } from './services/ajax'
import { getTarget, setTarget, setTargetLock, useTarget } from './services/target'

export type ViewKey = 'home' | 'wizard' | 'push' | 'monitor' | 'guide'

const TABS: { key: ViewKey; label: string; separated?: boolean }[] = [
    { key: 'home', label: 'Home' },
    { key: 'wizard', label: 'Update wizard' },
    { key: 'monitor', label: 'Monitor' },
    { key: 'guide', label: 'Guide' },
    /* Right-aligned, split off by a vertical rule, 3D bordered (see .npu-tab--separated). */
    { key: 'push', label: 'Single Plugin Mass Push', separated: true },
]

const readInitialView = (): ViewKey => {
    const requested = new URLSearchParams(window.location.search).get('npu_view')
    return TABS.some((tab) => tab.key === requested) ? (requested as ViewKey) : 'home'
}

export default function App() {
    const [view, setView] = useState<ViewKey>(readInitialView)
    const [monitorSession, setMonitorSession] = useState('')
    const launch = useLaunchController()
    const tabRefs = useRef<(HTMLButtonElement | null)[]>([])
    const target = useTarget()

    const [instances, setInstances] = useState<RemoteInstance[]>([])
    const [instancesError, setInstancesError] = useState('')
    const [instancesLoading, setInstancesLoading] = useState(true)
    /** A saved remote target is validated against listInstances before the views load. */
    const [ready, setReady] = useState(() => getTarget() === '')
    const [manageOpen, setManageOpen] = useState(false)

    useEffect(() => {
        document.title = 'Now Plugin Updater — Store application updates'
    }, [])

    /** Loads saved instances and falls back to local when the selected one is gone or inactive. */
    const loadInstances = useCallback(async () => {
        setInstancesLoading(true)
        try {
            const result = await listInstances()
            const list = result.instances ?? []
            setInstances(list)
            setInstancesError(result.error || '')
            const current = getTarget()
            if (current && !list.some((instance) => instance.sysId === current && isInstanceActive(instance))) {
                setTarget('')
            }
        } catch (caught) {
            setInstancesError(messageOf(caught))
        } finally {
            setInstancesLoading(false)
            setReady(true)
        }
    }, [])

    useEffect(() => {
        void loadInstances()
    }, [loadInstances])

    // The launch loop (createBatch + installs) must finish on the target it started on.
    useEffect(() => {
        setTargetLock('launch', launch.preparing || launch.running ? 'A batch launch is in progress.' : '')
    }, [launch.preparing, launch.running])

    // Target switched: forget the previous instance's launch / monitor session. The
    // views remount (keyed by target below), which aborts their loops and refetches.
    const previousTarget = useRef(target.instanceId)
    const { reset: resetLaunch } = launch
    useEffect(() => {
        if (previousTarget.current === target.instanceId) return
        previousTarget.current = target.instanceId
        setMonitorSession('')
        resetLaunch()
    }, [target.instanceId, resetLaunch])

    const switchBlocked = target.locks[0] ?? ''

    const selectTarget = useCallback(
        (instanceId: string) => {
            if (switchBlocked || instanceId === getTarget()) return
            setTarget(instanceId)
        },
        [switchBlocked],
    )

    const go = useCallback((next: ViewKey) => {
        setView(next)
        const url = new URL(window.location.href)
        url.searchParams.set('npu_view', next)
        window.history.replaceState(null, '', url.toString())
    }, [])

    const openMonitor = useCallback(
        (sessionId: string) => {
            setMonitorSession(sessionId)
            go('monitor')
        },
        [go],
    )

    const onTabKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>, index: number) => {
        const delta = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0
        if (!delta) return
        event.preventDefault()
        const next = (index + delta + TABS.length) % TABS.length
        go(TABS[next].key)
        tabRefs.current[next]?.focus()
    }

    const remote = target.instanceId ? instances.find((instance) => instance.sysId === target.instanceId) : undefined

    return (
        <div className="npu-page">
            <header className="npu-hero npu-stack npu-stack--tight">
                <Heading label="Now Plugin Updater" level={1} variant="header-primary" hasNoMargin />
                <p className="npu-muted">
                    Discover available Store application updates, select them, install them in one batch and
                    monitor progress. Requires the admin role.
                </p>
                <TargetBar
                    instances={instances}
                    currentId={target.instanceId}
                    switchBlocked={switchBlocked}
                    loading={instancesLoading && !instances.length}
                    onSelect={selectTarget}
                    onManage={() => setManageOpen(true)}
                />
            </header>

            {instancesError ? (
                <Alert status="warning" header="Saved instances could not be loaded" content={instancesError} />
            ) : null}

            {target.instanceId ? (
                <Alert
                    status="warning"
                    icon="globe-outline"
                    header={`Operating on remote instance: ${remote?.name || 'saved instance'}${remote?.url ? ` (${remote.url})` : ''}`}
                    content="Store sync, update discovery and installs run there, not on this instance. Switch the target in the header to go back to the local instance."
                />
            ) : null}

            <nav>
                <div className="npu-tabs" role="tablist" aria-label="Console sections">
                    {TABS.map((tab, index) => (
                        <React.Fragment key={tab.key}>
                        {tab.separated ? <span className="npu-tabs__divider" aria-hidden="true" /> : null}
                        <button
                            ref={(element) => {
                                tabRefs.current[index] = element
                            }}
                            type="button"
                            role="tab"
                            id={`npu-tab-${tab.key}`}
                            className={tab.separated ? 'npu-tab npu-tab--separated' : 'npu-tab'}
                            aria-selected={view === tab.key}
                            aria-controls="npu-panel"
                            tabIndex={view === tab.key ? 0 : -1}
                            onClick={() => go(tab.key)}
                            onKeyDown={(event) => onTabKeyDown(event, index)}
                        >
                            {tab.label}
                        </button>
                        </React.Fragment>
                    ))}
                </div>
            </nav>

            {launch.running ? (
                <Alert
                    status="info"
                    icon="circle-info-outline"
                    header="A launch is in progress"
                    content="Installs are being enqueued one at a time. Keep this tab open until every row has been launched — rows that have not been launched would stay queued."
                />
            ) : null}

            <main
                key={target.instanceId || 'local'}
                id="npu-panel"
                role="tabpanel"
                aria-labelledby={`npu-tab-${view}`}
                tabIndex={-1}
            >
                {!ready ? (
                    <LoadingPanel label={'Checking the selected target instance\u2026'} />
                ) : (
                    <>
                        {view === 'home' ? (
                            <HomeView onStartWizard={() => go('wizard')} onOpenMonitor={openMonitor} />
                        ) : null}
                        {view === 'wizard' ? <WizardView launch={launch} onOpenMonitor={openMonitor} /> : null}
                        {view === 'push' ? <MassPushView instances={instances} /> : null}
                        {view === 'monitor' ? (
                            <MonitorView initialSessionId={monitorSession || launch.sessionId} />
                        ) : null}
                        {view === 'guide' ? <GuideView /> : null}
                    </>
                )}
            </main>

            <ManageInstancesModal
                opened={manageOpen}
                instances={instances}
                listError={instancesError}
                currentId={target.instanceId}
                switchBlocked={switchBlocked}
                onClose={() => setManageOpen(false)}
                onReload={loadInstances}
                onUse={selectTarget}
            />
        </div>
    )
}
