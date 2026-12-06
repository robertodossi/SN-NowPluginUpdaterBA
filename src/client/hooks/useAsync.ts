import { useCallback, useEffect, useRef, useState } from 'react'
import { messageOf } from '../services/ajax'

export interface AsyncState<T> {
    data: T | null
    error: string
    loading: boolean
    reload: () => void
}

/**
 * Runs a loader on mount and on demand. Errors are kept as readable strings so
 * a failing call always renders a message instead of a blank screen.
 */
export function useAsync<T>(loader: () => Promise<T>, deps: unknown[] = []): AsyncState<T> {
    const [data, setData] = useState<T | null>(null)
    const [error, setError] = useState('')
    const [loading, setLoading] = useState(true)
    const [tick, setTick] = useState(0)
    const alive = useRef(true)

    useEffect(() => {
        alive.current = true
        return () => {
            alive.current = false
        }
    }, [])

    useEffect(() => {
        let cancelled = false
        setLoading(true)
        setError('')
        loader()
            .then((result) => {
                if (cancelled || !alive.current) return
                setData(result)
            })
            .catch((caught: unknown) => {
                if (cancelled || !alive.current) return
                setError(messageOf(caught))
            })
            .finally(() => {
                if (cancelled || !alive.current) return
                setLoading(false)
            })
        return () => {
            cancelled = true
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [tick, ...deps])

    const reload = useCallback(() => setTick((previous) => previous + 1), [])

    return { data, error, loading, reload }
}
