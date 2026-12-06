import React from 'react'
import { Alert } from '@servicenow/react-components/Alert'
import { Button } from '@servicenow/react-components/Button'
import { Loader } from '@servicenow/react-components/Loader'

/** Readable error with an optional retry — never a blank screen. */
export function ErrorNotice({
    message,
    header = 'Something went wrong',
    onRetry,
    status = 'critical',
}: {
    message: string
    header?: string
    onRetry?: () => void
    status?: 'critical' | 'warning' | 'info'
}) {
    return (
        <div className="npu-stack npu-stack--tight" role="alert">
            <Alert status={status} header={header} content={message} />
            {onRetry ? (
                <div className="npu-row">
                    <Button label="Try again" variant="secondary" size="sm" onClicked={onRetry} />
                </div>
            ) : null}
        </div>
    )
}

export function LoadingPanel({ label }: { label: string }) {
    return (
        <div className="npu-panel">
            <Loader label={label} size="md" announceLabel />
        </div>
    )
}

export function EmptyState({
    title,
    description,
    children,
}: {
    title: string
    description?: string
    children?: React.ReactNode
}) {
    return (
        <div className="npu-empty">
            <strong>{title}</strong>
            {description ? <span>{description}</span> : null}
            {children}
        </div>
    )
}
