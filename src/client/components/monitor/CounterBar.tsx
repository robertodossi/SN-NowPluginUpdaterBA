import React from 'react'
import type { BatchCounts } from '../../services/api'

export type StatusFilter = 'all' | 'installing' | 'queued' | 'complete' | 'failed'

const COUNTERS: { key: StatusFilter; label: string }[] = [
    { key: 'all', label: 'Total' },
    { key: 'installing', label: 'Installing' },
    { key: 'queued', label: 'Queued' },
    { key: 'complete', label: 'Complete' },
    { key: 'failed', label: 'Failed' },
]

export function countFor(counts: BatchCounts, key: StatusFilter): number {
    if (key === 'all') return Number(counts.total ?? 0)
    if (key === 'installing') return Number(counts.installing ?? 0) + Number(counts.in_progress ?? 0)
    return Number(counts[key] ?? 0)
}

/** Five counters that double as status filters. */
export default function CounterBar({
    counts,
    active,
    onChange,
}: {
    counts: BatchCounts
    active: StatusFilter
    onChange: (filter: StatusFilter) => void
}) {
    return (
        <ul className="npu-counters">
            {COUNTERS.map((counter) => {
                const value = countFor(counts, counter.key)
                return (
                    <li key={counter.key}>
                        <button
                            type="button"
                            className="npu-counter"
                            aria-pressed={active === counter.key}
                            onClick={() => onChange(counter.key)}
                        >
                            <span className="npu-counter__value">{value}</span>
                            <span className="npu-counter__label">
                                {counter.key === 'all' ? counter.label : `${counter.label} \u2013 filter`}
                            </span>
                        </button>
                    </li>
                )
            })}
        </ul>
    )
}
