import React, { useMemo } from 'react'
import { Button } from '@servicenow/react-components/Button'
import { Alert } from '@servicenow/react-components/Alert'
import { ProgressBar } from '@servicenow/react-components/ProgressBar'
import type { LaunchController } from '../../hooks/useLaunchController'
import { StatusPill, VersionDelta } from '../Bits'
import { ErrorNotice, LoadingPanel } from '../Feedback'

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
        const totals = { queued: 0, installing: 0, failed: 0 }
        launch.rows.forEach((entry) => {
            totals[entry.status] += 1
        })
        return totals
    }, [launch.rows])

    const launched = launch.rows.length - counts.queued
    const percent = launch.rows.length ? Math.round((launched / launch.rows.length) * 100) : 0

    if (launch.preparing && !launch.rows.length) {
        return <LoadingPanel label={'Creating the install batch\u2026'} />
    }

    if (launch.error && !launch.rows.length) {
        return (
            <div className="npu-stack npu-stack--tight">
                <ErrorNotice message={launch.error} header="The batch could not be created" />
                <div className="npu-row">
                    <Button label="Back to selection" variant="secondary" onClicked={onStartOver} />
                </div>
            </div>
        )
    }

    if (!launch.rows.length) {
        return (
            <div className="npu-stack npu-stack--tight">
                <Alert
                    status="info"
                    header="Nothing to launch"
                    content="No installable rows came back from the server. Go back and pick at least one application."
                />
                <div className="npu-row">
                    <Button label="Back to selection" variant="secondary" onClicked={onStartOver} />
                </div>
            </div>
        )
    }

    return (
        <div className="npu-stack npu-stack--tight">
            <ProgressBar
                label={`Enqueued ${launched} of ${launch.rows.length} installs`}
                value={percent}
                max={100}
                pathType={counts.failed ? 'alert' : 'initial'}
            />
            <p className="npu-muted" aria-live="polite" aria-atomic="true">
                {launch.running
                    ? `Launching installs one at a time \u2014 ${counts.installing} in flight, ${counts.queued} still queued, ${counts.failed} failed.`
                    : `Launch finished. ${launched} install${launched === 1 ? '' : 's'} were enqueued, ${counts.failed} failed, ${counts.queued} never launched.`}
            </p>

            {launch.fatal ? (
                <ErrorNotice message={launch.fatal} header="The launch was stopped" />
            ) : null}
            {launch.error ? <ErrorNotice message={launch.error} header="Launch error" /> : null}

            {launch.skipped.length ? (
                <Alert
                    status="info"
                    header={`${launch.skipped.length} application${launch.skipped.length === 1 ? '' : 's'} skipped by the server`}
                    content={launch.skipped
                        .map((entry) => `${entry.name}: ${entry.reason}`)
                        .join(' \u00b7 ')}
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

            <p className="npu-muted">
                Installs continue server-side once enqueued. You can close this page — the scheduled monitor
                reconciles every row. Rows still marked queued were never enqueued.
            </p>

            <div className="npu-row">
                <Button
                    label="Open monitor"
                    variant="primary"
                    disabled={!launch.sessionId}
                    onClicked={() => onOpenMonitor(launch.sessionId)}
                />
                <Button
                    label="Start another batch"
                    variant="secondary"
                    disabled={launch.running || launch.preparing}
                    onClicked={onStartOver}
                />
            </div>
        </div>
    )
}
