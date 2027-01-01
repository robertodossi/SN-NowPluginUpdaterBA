import React, { useMemo, useState } from 'react'
import type { Dependency, UpdatableApp } from '../../services/api'
import { CaretRightIcon, SortAscIcon, SortDescIcon, SortNoneIcon } from '../Icon'
import { VersionDelta } from '../Bits'
import { EmptyState } from '../Feedback'

export type SortKey = 'name' | 'scope' | 'current' | 'latest'
export interface SortState {
    key: SortKey
    direction: 'asc' | 'desc'
}

const COLUMNS: { key: SortKey; label: string }[] = [
    { key: 'name', label: 'Application' },
    { key: 'scope', label: 'Scope' },
    { key: 'current', label: 'Current' },
    { key: 'latest', label: 'Latest' },
]

export function sortApps(apps: UpdatableApp[], sort: SortState): UpdatableApp[] {
    const factor = sort.direction === 'asc' ? 1 : -1
    return [...apps].sort(
        (left, right) =>
            factor *
            String(left[sort.key] ?? '').localeCompare(String(right[sort.key] ?? ''), undefined, {
                numeric: true,
                sensitivity: 'base',
            }),
    )
}

export function SortButton({
    column,
    sort,
    onSort,
}: {
    column: { key: SortKey; label: string }
    sort: SortState
    onSort: (key: SortKey) => void
}) {
    const active = sort.key === column.key
    const Glyph = !active ? SortNoneIcon : sort.direction === 'asc' ? SortAscIcon : SortDescIcon
    return (
        <button type="button" className="npu-sort" onClick={() => onSort(column.key)}>
            {column.label}
            <Glyph className="npu-sort__icon" />
        </button>
    )
}

export const ariaSortFor = (active: boolean, direction: 'asc' | 'desc') =>
    active ? (direction === 'asc' ? 'ascending' : 'descending') : 'none'

export default function DiscoverStep({
    apps,
    dependenciesByRoot,
    impactNote,
    sort,
    onSort,
}: {
    apps: UpdatableApp[]
    dependenciesByRoot: Record<string, Dependency[]>
    impactNote: string
    sort: SortState
    onSort: (key: SortKey) => void
}) {
    const [expanded, setExpanded] = useState<Record<string, boolean>>({})
    const rows = useMemo(() => sortApps(apps, sort), [apps, sort])

    if (!apps.length) {
        return (
            <EmptyState
                title="No updates available"
                description="Every managed Store application on this instance is already on its latest available version."
            />
        )
    }

    return (
        <div className="npu-stack npu-stack--tight">
            <p className="npu-muted">
                {`${apps.length} application${apps.length === 1 ? '' : 's'} can be updated. `}
                {impactNote}
            </p>
            <div className="npu-table-wrap">
                <table className="npu-table">
                    <caption className="npu-sr-only">Store applications with an available update</caption>
                    <thead>
                        <tr>
                            {COLUMNS.map((column) => (
                                <th
                                    key={column.key}
                                    scope="col"
                                    aria-sort={ariaSortFor(sort.key === column.key, sort.direction)}
                                >
                                    <SortButton column={column} sort={sort} onSort={onSort} />
                                </th>
                            ))}
                            <th scope="col">Also updated</th>
                        </tr>
                    </thead>
                    <tbody>
                        {rows.map((app) => {
                            const dependencies = dependenciesByRoot[app.scope] ?? []
                            const open = Boolean(expanded[app.sysId])
                            return (
                                <React.Fragment key={app.sysId || app.scope}>
                                    <tr>
                                        <th scope="row" style={{ fontWeight: 400 }}>
                                            {app.name}
                                        </th>
                                        <td>
                                            <code>{app.scope}</code>
                                        </td>
                                        <td className="npu-version">{app.current || '?'}</td>
                                        <td>
                                            <VersionDelta current={app.current} target={app.latest} />
                                        </td>
                                        <td>
                                            {dependencies.length ? (
                                                <button
                                                    type="button"
                                                    className="npu-expander"
                                                    aria-expanded={open}
                                                    onClick={() =>
                                                        setExpanded((previous) => ({
                                                            ...previous,
                                                            [app.sysId]: !previous[app.sysId],
                                                        }))
                                                    }
                                                >
                                                    <CaretRightIcon className="npu-expander__icon" />
                                                    {`${dependencies.length} more`}
                                                    <span className="npu-sr-only">{` for ${app.name}`}</span>
                                                </button>
                                            ) : (
                                                <span className="npu-muted">None</span>
                                            )}
                                        </td>
                                    </tr>
                                    {open ? (
                                        <tr className="npu-table__detail">
                                            <td colSpan={5}>
                                                <ul className="npu-deplist">
                                                    {dependencies.map((dependency) => (
                                                        <li key={`${app.sysId}-${dependency.scope}`}>
                                                            {dependency.name}{' '}
                                                            <code>{dependency.scope}</code>{' '}
                                                            <VersionDelta
                                                                current={dependency.current}
                                                                target={dependency.target}
                                                            />
                                                            {dependency.hidden ? ' (hidden app)' : ''}
                                                        </li>
                                                    ))}
                                                </ul>
                                            </td>
                                        </tr>
                                    ) : null}
                                </React.Fragment>
                            )
                        })}
                    </tbody>
                </table>
            </div>
        </div>
    )
}
