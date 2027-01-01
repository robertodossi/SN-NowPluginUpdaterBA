import React, { useState } from 'react'
import { ProgressBar } from '@servicenow/react-components/ProgressBar'
import type { StatusRow } from '../../services/api'
import { CaretRightIcon } from '../Icon'
import { StatusPill, VersionDelta } from '../Bits'
import { clampPercent, formatUtc } from '../../utils/format'

export default function BatchRowsTable({ rows }: { rows: StatusRow[] }) {
    const [expanded, setExpanded] = useState<Record<string, boolean>>({})

    return (
        <div className="npu-table-wrap">
            <table className="npu-table">
                <caption className="npu-sr-only">Applications in this install batch</caption>
                <thead>
                    <tr>
                        <th scope="col">Application</th>
                        <th scope="col">Version</th>
                        <th scope="col">Status</th>
                        <th scope="col">Progress</th>
                        <th scope="col">Detail</th>
                    </tr>
                </thead>
                <tbody>
                    {rows.map((row) => {
                        const percent = clampPercent(row.percent)
                        const open = Boolean(expanded[row.rowId])
                        return (
                            <React.Fragment key={row.rowId}>
                                <tr>
                                    <th scope="row" style={{ fontWeight: 400 }}>
                                        {row.name}
                                        <br />
                                        <code className="npu-muted">{row.scope}</code>
                                    </th>
                                    <td>
                                        <VersionDelta current={row.current} target={row.target} />
                                    </td>
                                    <td>
                                        <StatusPill status={row.status} />
                                    </td>
                                    <td className="npu-progress-cell">
                                        <ProgressBar
                                            value={percent}
                                            max={100}
                                            size="sm"
                                            pathType={
                                                row.status === 'failed'
                                                    ? 'error'
                                                    : row.status === 'complete'
                                                      ? 'positive'
                                                      : row.status === 'cancelled'
                                                        ? 'inactive'
                                                        : 'initial'
                                            }
                                            configAria={{
                                                progressbar: {
                                                    'aria-label': `${row.name} is ${percent}% through its install`,
                                                },
                                            }}
                                        />
                                        <span className="npu-muted">{`${percent}%`}</span>
                                    </td>
                                    <td>
                                        {row.message ? (
                                            <button
                                                type="button"
                                                className="npu-expander"
                                                aria-expanded={open}
                                                onClick={() =>
                                                    setExpanded((previous) => ({
                                                        ...previous,
                                                        [row.rowId]: !previous[row.rowId],
                                                    }))
                                                }
                                            >
                                                <CaretRightIcon className="npu-expander__icon" />
                                                Details
                                                <span className="npu-sr-only">{` for ${row.name}`}</span>
                                            </button>
                                        ) : (
                                            <span className="npu-muted">None</span>
                                        )}
                                    </td>
                                </tr>
                                {open && row.message ? (
                                    <tr className="npu-table__detail">
                                        <td colSpan={5}>
                                            <div className="npu-stack npu-stack--tight">
                                                <p style={{ margin: 0 }}>{row.message}</p>
                                                <p className="npu-muted">
                                                    {`Started ${formatUtc(row.startedAt)} \u00b7 completed ${formatUtc(row.completedAt)}`}
                                                </p>
                                            </div>
                                        </td>
                                    </tr>
                                ) : null}
                            </React.Fragment>
                        )
                    })}
                </tbody>
            </table>
        </div>
    )
}
