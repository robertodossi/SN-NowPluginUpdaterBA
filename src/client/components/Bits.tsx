import React from 'react'
import { HighlightedValue } from '@servicenow/react-components/HighlightedValue'
import { ArrowRightIcon } from './Icon'
import { statusMeta } from '../utils/format'

/** `current → latest`, announced as words rather than a bare arrow glyph. */
export function VersionDelta({ current, target }: { current: string; target: string }) {
    return (
        <span className="npu-version">
            {current || '?'}
            <ArrowRightIcon className="npu-version__arrow" />
            <span className="npu-sr-only">to</span>
            <strong>{target || '?'}</strong>
        </span>
    )
}

export function StatusPill({ status }: { status: string }) {
    const meta = statusMeta(status)
    return <HighlightedValue label={meta.label} color={meta.color} variant="secondary" showIcon />
}

/** Definition list used by the instance banner. */
export function DefinitionGrid({ items }: { items: { term: string; value: string }[] }) {
    return (
        <dl className="npu-banner__grid">
            {items.map((item) => (
                <div key={item.term}>
                    <dt className="npu-banner__term">{item.term}</dt>
                    <dd className="npu-banner__def">{item.value}</dd>
                </div>
            ))}
        </dl>
    )
}

export function SectionHeading({
    label,
    description,
    actions,
}: {
    label: string
    description?: string
    actions?: React.ReactNode
}) {
    return (
        <div className="npu-row npu-row--between">
            <div className="npu-stack npu-stack--tight">
                <h2 style={{ margin: 0, fontSize: '1.25rem' }}>{label}</h2>
                {description ? <p className="npu-muted">{description}</p> : null}
            </div>
            {actions ? <div className="npu-row">{actions}</div> : null}
        </div>
    )
}
