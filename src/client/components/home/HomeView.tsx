import React, { useState } from 'react'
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

    return (
        <div className="npu-stack">
            <SectionHeading
                label="Overview"
                description="Store application updates available on this instance."
                actions={
                    <>
                        <Button label="Start wizard" variant="primary" onClicked={onStartWizard} />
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

            <section className="npu-banner" aria-label="Instance details">
                <DefinitionGrid
                    items={[
                        { term: 'Instance', value: info.instanceName || 'Unknown' },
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

            <p className="npu-muted">
                This console does not sync with the Store. To refresh what the instance knows about available
                versions, use the native{' '}
                <TextLink
                    label="Application Manager"
                    href="/now/nav/ui/classic/params/target/%24addonstore.do"
                    opensWindow
                    underlined
                />
                .
            </p>
        </div>
    )
}
