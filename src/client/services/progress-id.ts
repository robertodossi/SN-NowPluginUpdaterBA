/**
 * The CICD app_repo install response nests the tracker id, and the exact shape
 * has varied across releases. Read it defensively: try the documented path
 * first, then the known variants, then fall back to scanning for any `progress`
 * object with an id, and finally to a sys_id-shaped token in a progress URL.
 */
const SYS_ID = /[0-9a-f]{32}/i

const firstString = (candidates: unknown[]): string => {
    for (const candidate of candidates) {
        if (typeof candidate === 'string' && candidate.trim()) return candidate.trim()
    }
    return ''
}

function scanForProgress(node: unknown, depth = 0): string {
    if (!node || typeof node !== 'object' || depth > 6) return ''
    const record = node as Record<string, unknown>

    const progress = record.progress as Record<string, unknown> | undefined
    if (progress && typeof progress === 'object') {
        const direct = firstString([progress.id, progress.sys_id, progress.sysId, progress.value])
        if (direct) return direct
        const url = firstString([progress.url, progress.href, progress.link])
        const match = url.match(SYS_ID)
        if (match) return match[0]
    }

    for (const key of Object.keys(record)) {
        const found = scanForProgress(record[key], depth + 1)
        if (found) return found
    }
    return ''
}

/** Returns the progress/tracker id, or '' when the response carries none. */
export function extractProgressId(payload: unknown): string {
    if (!payload || typeof payload !== 'object') return ''
    const body = payload as Record<string, any>
    const result = (body.result ?? {}) as Record<string, any>

    const known = firstString([
        result?.links?.progress?.id,
        result?.links?.progress?.sys_id,
        body?.links?.progress?.id,
        result?.progress_id,
        result?.progressId,
        result?.tracker_id,
        result?.trackerId,
        body?.progress_id,
        body?.progressId,
    ])
    if (known) return known

    const urls = firstString([result?.links?.progress?.url, body?.links?.progress?.url])
    const fromUrl = urls.match(SYS_ID)
    if (fromUrl) return fromUrl[0]

    const scanned = scanForProgress(payload)
    if (scanned) return scanned

    // Last resort: some releases return only the tracker record itself.
    return firstString([result?.sys_id, result?.id])
}
