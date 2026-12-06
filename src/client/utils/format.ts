import type { RowStatus } from '../services/api'

const DASH = '\u2014'

/** The server hands back raw UTC `YYYY-MM-DD HH:MM:SS` strings. */
export function formatUtc(raw?: string | null): string {
    if (!raw) return DASH
    const trimmed = String(raw).trim()
    if (!trimmed) return DASH
    const parsed = new Date(trimmed.replace(' ', 'T') + 'Z')
    if (Number.isNaN(parsed.getTime())) return trimmed
    return parsed.toLocaleString(undefined, {
        year: 'numeric',
        month: 'short',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
    })
}

export function formatUtcShort(raw?: string | null): string {
    if (!raw) return DASH
    const parsed = new Date(String(raw).trim().replace(' ', 'T') + 'Z')
    if (Number.isNaN(parsed.getTime())) return String(raw)
    return parsed.toLocaleDateString(undefined, { month: 'short', day: '2-digit' })
}

export type StatusColor =
    | 'critical'
    | 'warning'
    | 'positive'
    | 'info'
    | 'low'
    | 'gray'

const STATUS_META: Record<RowStatus, { label: string; color: StatusColor }> = {
    queued: { label: 'Queued', color: 'gray' },
    installing: { label: 'Installing', color: 'info' },
    in_progress: { label: 'In progress', color: 'info' },
    complete: { label: 'Complete', color: 'positive' },
    failed: { label: 'Failed', color: 'critical' },
    cancelled: { label: 'Cancelled', color: 'warning' },
}

export function statusMeta(status: string): { label: string; color: StatusColor } {
    return STATUS_META[status as RowStatus] ?? { label: status || 'Unknown', color: 'gray' }
}

export function clampPercent(percent: unknown): number {
    const numeric = Number(percent)
    if (!Number.isFinite(numeric)) return 0
    return Math.min(100, Math.max(0, Math.round(numeric)))
}

export const EM_DASH = DASH
