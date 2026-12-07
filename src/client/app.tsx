import React, { useCallback, useEffect, useRef, useState } from 'react'
import { Heading } from '@servicenow/react-components/Heading'
import { Alert } from '@servicenow/react-components/Alert'
import HomeView from './components/home/HomeView'
import WizardView from './components/wizard/WizardView'
import MonitorView from './components/monitor/MonitorView'
import GuideView from './components/guide/GuideView'
import { useLaunchController } from './hooks/useLaunchController'

export type ViewKey = 'home' | 'wizard' | 'monitor' | 'guide'

const TABS: { key: ViewKey; label: string }[] = [
    { key: 'home', label: 'Home' },
    { key: 'wizard', label: 'Update wizard' },
    { key: 'monitor', label: 'Monitor' },
    { key: 'guide', label: 'Guide' },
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

    useEffect(() => {
        document.title = 'Now Plugin Updater — Store application updates'
    }, [])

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

    return (
        <div className="npu-page">
            <header className="npu-hero npu-stack npu-stack--tight">
                <Heading label="Now Plugin Updater" level={1} variant="header-primary" hasNoMargin />
                <p className="npu-muted">
                    Discover available Store application updates, select them, install them in one batch and
                    monitor progress. Requires the admin role.
                </p>
            </header>

            <nav>
                <div className="npu-tabs" role="tablist" aria-label="Console sections">
                    {TABS.map((tab, index) => (
                        <button
                            key={tab.key}
                            ref={(element) => {
                                tabRefs.current[index] = element
                            }}
                            type="button"
                            role="tab"
                            id={`npu-tab-${tab.key}`}
                            className="npu-tab"
                            aria-selected={view === tab.key}
                            aria-controls="npu-panel"
                            tabIndex={view === tab.key ? 0 : -1}
                            onClick={() => go(tab.key)}
                            onKeyDown={(event) => onTabKeyDown(event, index)}
                        >
                            {tab.label}
                        </button>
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

            <main id="npu-panel" role="tabpanel" aria-labelledby={`npu-tab-${view}`} tabIndex={-1}>
                {view === 'home' ? (
                    <HomeView onStartWizard={() => go('wizard')} onOpenMonitor={openMonitor} />
                ) : null}
                {view === 'wizard' ? <WizardView launch={launch} onOpenMonitor={openMonitor} /> : null}
                {view === 'monitor' ? (
                    <MonitorView initialSessionId={monitorSession || launch.sessionId} />
                ) : null}
                {view === 'guide' ? <GuideView /> : null}
            </main>
        </div>
    )
}
