import React, { useEffect, useMemo, useState } from 'react'
import { Input } from '@servicenow/react-components/Input'
import { Select } from '@servicenow/react-components/Select'
import { Checkbox } from '@servicenow/react-components/Checkbox'
import { Button } from '@servicenow/react-components/Button'
import type { UpdatableApp } from '../../services/api'
import type { Selection } from '../../hooks/useSelection'
import { StatusPill, VersionDelta } from '../Bits'
import { EmptyState } from '../Feedback'
import { SortButton, ariaSortFor, sortApps, type SortKey, type SortState } from './DiscoverStep'

const PAGE_SIZES = [25, 50, 100, 150, 200]

const COLUMNS: { key: SortKey; label: string }[] = [
    { key: 'name', label: 'Application' },
    { key: 'scope', label: 'Scope' },
    { key: 'latest', label: 'Version' },
]

export default function SelectStep({
    apps,
    isInstalling,
    selection,
    sort,
    onSort,
    disabled,
}: {
    apps: UpdatableApp[]
    isInstalling: (app: UpdatableApp) => boolean
    selection: Selection
    sort: SortState
    onSort: (key: SortKey) => void
    disabled: boolean
}) {
    const [text, setText] = useState('')
    const [scope, setScope] = useState('__all__')
    const [pageSize, setPageSize] = useState(25)
    const [page, setPage] = useState(1)

    const scopes = useMemo(
        () => Array.from(new Set(apps.map((app) => app.scope).filter(Boolean))).sort(),
        [apps],
    )

    const filtered = useMemo(() => {
        const needle = text.trim().toLowerCase()
        const matching = apps.filter((app) => {
            if (scope !== '__all__' && app.scope !== scope) return false
            if (!needle) return true
            return `${app.name} ${app.scope} ${app.category ?? ''}`.toLowerCase().includes(needle)
        })
        return sortApps(matching, sort)
    }, [apps, text, scope, sort])

    const selectableIds = useMemo(
        () => filtered.filter((app) => !isInstalling(app)).map((app) => app.sysId),
        [filtered, isInstalling],
    )
    const selectedInFilter = selectableIds.filter((id) => selection.has(id)).length
    const headerChecked: boolean | 'indeterminate' =
        selectableIds.length > 0 && selectedInFilter === selectableIds.length
            ? true
            : selectedInFilter > 0
              ? 'indeterminate'
              : false

    const pageCount = Math.max(1, Math.ceil(filtered.length / pageSize))
    useEffect(() => {
        if (page > pageCount) setPage(1)
    }, [page, pageCount])
    const visible = filtered.slice((page - 1) * pageSize, page * pageSize)

    return (
        <div className="npu-stack npu-stack--tight">
            <div className="npu-row" role="group" aria-label="Filters">
                <Input
                    label="Filter by name or scope"
                    type="text"
                    size="sm"
                    value={text}
                    placeholder="Type to filter"
                    onInput={(event) => {
                        setText(event.detail?.payload?.fieldValue ?? '')
                        setPage(1)
                    }}
                />
                <Select
                    label="Scope"
                    size="sm"
                    selectedItem={scope}
                    search={scopes.length > 10 ? 'contains' : 'none'}
                    items={[
                        { id: '__all__', label: `All scopes (${scopes.length})` },
                        ...scopes.map((item) => ({ id: item, label: item })),
                    ]}
                    onSelectedItemSet={(event) => {
                        setScope(String(event.detail?.payload?.value ?? '__all__'))
                        setPage(1)
                    }}
                />
                <Select
                    label="Rows per page"
                    size="sm"
                    selectedItem={String(pageSize)}
                    items={PAGE_SIZES.map((size) => ({ id: String(size), label: String(size) }))}
                    onSelectedItemSet={(event) => {
                        setPageSize(Number(event.detail?.payload?.value ?? 25) || 25)
                        setPage(1)
                    }}
                />
            </div>

            <div className="npu-row npu-row--between">
                <p className="npu-muted" aria-live="polite">
                    {`${selection.size} selected \u00b7 ${filtered.length} of ${apps.length} shown`}
                </p>
                <Button
                    label="Clear selection"
                    variant="tertiary"
                    size="sm"
                    disabled={disabled || selection.size === 0}
                    onClicked={selection.clear}
                />
            </div>

            {filtered.length === 0 ? (
                <EmptyState
                    title="Nothing matches this filter"
                    description="Clear the text filter or pick a different scope."
                />
            ) : (
                <>
                    <div className="npu-table-wrap">
                        <table className="npu-table">
                            <caption className="npu-sr-only">
                                Select the applications to include in the install batch
                            </caption>
                            <thead>
                                <tr>
                                    <th scope="col" style={{ width: '3rem' }}>
                                        <Checkbox
                                            manageChecked
                                            checked={headerChecked}
                                            disabled={disabled || selectableIds.length === 0}
                                            configAria={{
                                                checkbox: {
                                                    'aria-label': `Select all ${selectableIds.length} filtered applications`,
                                                },
                                            }}
                                            onCheckedSet={() => {
                                                if (headerChecked === true) selection.removeMany(selectableIds)
                                                else selection.addMany(selectableIds)
                                            }}
                                        />
                                    </th>
                                    {COLUMNS.map((column) => (
                                        <th
                                            key={column.key}
                                            scope="col"
                                            aria-sort={ariaSortFor(sort.key === column.key, sort.direction)}
                                        >
                                            <SortButton column={column} sort={sort} onSort={onSort} />
                                        </th>
                                    ))}
                                    <th scope="col">State</th>
                                </tr>
                            </thead>
                            <tbody>
                                {visible.map((app) => {
                                    const installing = isInstalling(app)
                                    return (
                                        <tr key={app.sysId || app.scope}>
                                            <td>
                                                <Checkbox
                                                    manageChecked
                                                    checked={selection.has(app.sysId)}
                                                    disabled={disabled || installing}
                                                    configAria={{
                                                        checkbox: {
                                                            'aria-label': installing
                                                                ? `${app.name} is already installing and cannot be selected`
                                                                : `Select ${app.name}`,
                                                        },
                                                    }}
                                                    onCheckedSet={() => selection.toggle(app.sysId)}
                                                />
                                            </td>
                                            <th scope="row" style={{ fontWeight: 400 }}>
                                                {app.name}
                                                {app.hasDemoData ? (
                                                    <>
                                                        {' '}
                                                        <span
                                                            className="npu-badge npu-badge--demo"
                                                            title="This version ships demo data"
                                                        >
                                                            Demo data
                                                        </span>
                                                    </>
                                                ) : null}
                                            </th>
                                            <td>
                                                <code>{app.scope}</code>
                                            </td>
                                            <td>
                                                <VersionDelta current={app.current} target={app.latest} />
                                            </td>
                                            <td>
                                                {installing ? (
                                                    <StatusPill status="installing" />
                                                ) : (
                                                    <span className="npu-muted">Ready</span>
                                                )}
                                            </td>
                                        </tr>
                                    )
                                })}
                            </tbody>
                        </table>
                    </div>

                    <nav className="npu-pagination" aria-label="Pagination">
                        <p className="npu-muted">{`Page ${page} of ${pageCount}`}</p>
                        <div className="npu-pagination__pages">
                            <Button
                                label="Previous"
                                variant="secondary"
                                size="sm"
                                disabled={page <= 1}
                                onClicked={() => setPage((previous) => Math.max(1, previous - 1))}
                            />
                            <Button
                                label="Next"
                                variant="secondary"
                                size="sm"
                                disabled={page >= pageCount}
                                onClicked={() => setPage((previous) => Math.min(pageCount, previous + 1))}
                            />
                        </div>
                    </nav>
                </>
            )}
        </div>
    )
}
