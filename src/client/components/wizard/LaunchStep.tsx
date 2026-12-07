import React, { useMemo } from 'react'
import { Button } from '@servicenow/react-components/Button'
import { Alert } from '@servicenow/react-components/Alert'
import { ProgressBar } from '@servicenow/react-components/ProgressBar'
import type { LaunchController } from '../../hooks/useLaunchController'
import { StatusPill, VersionDelta } from '../Bits'
import { ErrorNotice, LoadingPanel } from '../Feedback'

/** Sticky action bar rendered at the TOP of the launch step. */
function LaunchToolbar({
    children,
    label = 'Launch actions',
}: {
    children: React.ReactNode
    label?: string
}) {
    return (
        <div className="npu-toolbar" role="toolbar" aria-label={label}>
            <div className="npu-toolbar__group">{children}</div>
        </div>
    )
}

/** Live view of the strictly sequential install loop. */
export default function LaunchStep({
    launch,
    onOpenMonitor,
    onStartOver,
}: {
    launch: LaunchController
    onOpenMonitor: (sessionId: string) => void
    onStartOver: () => void
}) {
    const counts = useMemo(() => {
        const totals = { queued: 0, installing: 0, failed: 0, complete: 0, cancelled: 0 }
        launch.rows.forEach((entry) => {
            totals[entry.status] += 1
        })
        return totals
    }, [launch.rows])

    const demoRows = useMemo(() => launch.rows.filter((entry) => entry.row.hasDemoData).length, [launch.rows])
    const launched = launch.rows.length - counts.queued
    const percent = launch.rows.length ? Math.round((launched / launch.rows.length) * 100) : 0

    if (launch.preparing && !launch.rows.length) {
        return <LoadingPanel label={'Creating the install batch\u2026'} />
    }

    if (launch.error && !launch.rows.length) {
        return (
            <div className="npu-stack npu-stack--tight">
                <LaunchToolbar>
                    <span className="npu-btn3d">
                        <Button label="Back to selection" variant="secondary" onClicked={onStartOver} />
                    </span>
                </LaunchToolbar>
                <ErrorNotice message={launch.error} header="The batch could not be created" />
            </div>
        )
    }

    if (!launch.rows.length) {
        return (
            <div className="npu-stack npu-stack--tight">
                <LaunchToolbar>
                    <span className="npu-btn3d">
                        <Button label="Back to selection" variant="secondary" onClicked={onStartOver} />
                    </span>
                </LaunchToolbar>
                <Alert
                    status="info"
                    header="Nothing to launch"
                    content="No installable rows came back from the server. Go back and pick at least one application."
                />
            </div>
        )
    }

    return (
        <div className="npu-stack npu-stack--tight">
            <LaunchToolbar>
                <span className="npu-btn3d">
                    <Button
                        label="Open monitor"
                        variant="primary"
                        disabled={!launch.sessionId}
                        onClicked={() => onOpenMonitor(launch.sessionId)}
                    />
                </span>
                <span className="npu-btn3d">
                    <Button
                        label="Start another batch"
                        variant="secondary"
                        disabled={launch.running || launch.preparing}
                        onClicked={onStartOver}
                    />
                </span>
            </LaunchToolbar>

            <ProgressBar
                label={`Enqueued ${launched} of ${launch.rows.length} installs`}
                value={percent}
                max={100}
                pathType={counts.failed ? 'alert' : 'initial'}
            />
            <p className="npu-muted" aria-live="polite" aria-atomic="true">
                {launch.running && launch.sequential
                    ? `Installing one at a time \u2014 ${counts.complete} complete, ${counts.installing} in flight, ${counts.queued} queued, ${counts.failed} failed.`
                    : launch.running
                    ? `Launching installs one at a time \u2014 ${counts.installing} in flight, ${counts.queued} still queued, ${counts.failed} failed.`
                    : `Launch finished. ${launched} install${launched === 1 ? '' : 's'} were enqueued, ${counts.failed} failed, ${counts.queued} never launched.`}
            </p>
            <p className="npu-muted">
                {launch.loadDemoData
                    ? `Demo data requested for this batch: ${demoRows} of ${launch.rows.length} application${launch.rows.length === 1 ? '' : 's'} ship demo data and are installed through the Application Manager API with demo data. The others use the standard install without demo data.`
                    : 'Demo data was not requested — every application uses the standard install without demo data.'}
            </p>

            {launch.sequential ? (
                <Alert
                    status={launch.running ? 'warning' : 'info'}
                    header="Keep this page open until all installs finish"
                    content="Demo-data installs take the instance-wide application install lock, so this batch runs strictly one application at a time: each install waits for the instance to be idle and for the previous install to finish. The next row is launched from this page — closing it leaves the remaining rows queued."
                />
            ) : null}

            {launch.fatal ? <ErrorNotice message={launch.fatal} header="The launch was stopped" /> : null}
            {launch.error ? <ErrorNotice message={launch.error} header="Launch error" /> : null}

            {launch.skipped.length ? (
                <Alert
                    status="info"
                    header={`${launch.skipped.length} application${launch.skipped.length === 1 ? '' : 's'} skipped by the server`}
                    content={launch.skipped.map((entry) => `${entry.name}: ${entry.reason}`).join(' \u00b7 ')}
                />
            ) : null}

            <div className="npu-table-wrap">
                <table className="npu-table">
                    <caption className="npu-sr-only">Install launch progress per application</caption>
                    <thead>
                        <tr>
                            <th scope="col">Application</th>
                            <th scope="col">Version</th>
                            <th scope="col">State</th>
                            <th scope="col">Detail</th>
                        </tr>
                    </thead>
                    <tbody>
                        {launch.rows.map((entry) => (
                            <tr key={entry.row.rowId}>
                                <th scope="row" style={{ fontWeight: 400 }}>
                                    {entry.row.name}
                                    {entry.row.hasDemoData ? (
                                        <>
                                            {' '}
                                            <span className="npu-badge npu-badge--demo">Demo data</span>
                                        </>
                                    ) : null}
                                    <br />
                                    <code className="npu-muted">{entry.row.scope}</code>
                                </th>
                                <td>
                                    <VersionDelta current={entry.row.current} target={entry.row.target} />
                                </td>
                                <td>
                                    <StatusPill status={entry.status} />
                                </td>
                                <td>{entry.message}</td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            </div>

            {launch.sequential ? (
                <p className="npu-muted">
                    Keep this page open until all installs finish — rows are launched one at a time and remaining
                    rows only start while this page is open. Rows still marked queued were never enqueued.
                </p>
            ) : (
                <p className="npu-muted">
                    Installs continue server-side once enqueued. You can close this page — the scheduled monitor
                    reconciles every row. Rows still marked queued were never enqueued.
                </p>
            )}
        </div>
    )
}
