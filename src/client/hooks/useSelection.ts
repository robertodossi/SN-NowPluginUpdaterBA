import { useCallback, useMemo, useState } from 'react'

export interface Selection {
    ids: string[]
    size: number
    has: (id: string) => boolean
    toggle: (id: string) => void
    addMany: (ids: string[]) => void
    removeMany: (ids: string[]) => void
    clear: () => void
    /** Keeps only ids that still exist (apps can disappear between refreshes). */
    prune: (validIds: string[]) => void
}

/**
 * Selection is held as a Set of app sys_ids, independent of the current page,
 * sort order and filters, so it survives every one of those changes.
 */
export function useSelection(): Selection {
    const [selected, setSelected] = useState<Set<string>>(() => new Set())

    const has = useCallback((id: string) => selected.has(id), [selected])

    const toggle = useCallback((id: string) => {
        setSelected((previous) => {
            const next = new Set(previous)
            if (next.has(id)) next.delete(id)
            else next.add(id)
            return next
        })
    }, [])

    const addMany = useCallback((ids: string[]) => {
        setSelected((previous) => {
            const next = new Set(previous)
            ids.forEach((id) => next.add(id))
            return next
        })
    }, [])

    const removeMany = useCallback((ids: string[]) => {
        setSelected((previous) => {
            const next = new Set(previous)
            ids.forEach((id) => next.delete(id))
            return next
        })
    }, [])

    const clear = useCallback(() => setSelected(new Set()), [])

    const prune = useCallback((validIds: string[]) => {
        const valid = new Set(validIds)
        setSelected((previous) => {
            const next = new Set<string>()
            previous.forEach((id) => {
                if (valid.has(id)) next.add(id)
            })
            return next.size === previous.size ? previous : next
        })
    }, [])

    const ids = useMemo(() => Array.from(selected), [selected])

    return { ids, size: selected.size, has, toggle, addMany, removeMany, clear, prune }
}
