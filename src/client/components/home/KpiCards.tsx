import React from 'react'
import { Card } from '@servicenow/react-components/Card'

interface Kpi {
    key: string
    label: string
    value: number
    hint: string
    onOpen?: () => void
    openLabel?: string
    busy?: boolean
}

/**
 * Four KPI cards. Cards that lead somewhere use the documented
 * `interaction="click"` affordance (which renders a real button and takes
 * keyboard focus); the rest stay static.
 */
export default function KpiCards({
    total,
    upToDate,
    updatable,
    installing,
    onOpenUpdatable,
    onOpenInstalling,
    installingBusy,
}: {
    total: number
    upToDate: number
    updatable: number
    installing: number
    onOpenUpdatable: () => void
    onOpenInstalling: () => void
    installingBusy: boolean
}) {
    const kpis: Kpi[] = [
        {
            key: 'apps',
            label: 'Apps',
            value: total,
            hint: `${upToDate} up to date + ${updatable} updatable`,
        },
        { key: 'uptodate', label: 'Up to date', value: upToDate, hint: 'Already on the latest version' },
        {
            key: 'updatable',
            label: 'Updates available',
            value: updatable,
            hint: updatable > 0 ? 'Open the wizard to select them' : 'Nothing to update',
            onOpen: updatable > 0 ? onOpenUpdatable : undefined,
            openLabel: `Open the update wizard for ${updatable} updatable applications`,
        },
        {
            key: 'installing',
            label: 'Installing',
            value: installing,
            hint: installing > 0 ? 'Open the running batch' : 'No installs running',
            onOpen: installing > 0 ? onOpenInstalling : undefined,
            openLabel: 'Open the running install batch',
            busy: installingBusy,
        },
    ]

    return (
        <ul className="npu-kpis">
            {kpis.map((kpi) => (
                <li key={kpi.key} className={`npu-kpi-card npu-kpi--${kpi.key}`}>
                    <Card
                        size="md"
                        interaction={kpi.onOpen ? 'click' : 'none'}
                        onClicked={kpi.onOpen}
                        configAria={kpi.onOpen ? { button: { 'aria-label': kpi.openLabel } } : undefined}
                    >
                        <div className="npu-kpi">
                            <span className="npu-kpi__value">{kpi.busy ? '\u2026' : kpi.value}</span>
                            <span className="npu-kpi__label">{kpi.label}</span>
                            <span className="npu-kpi__hint">{kpi.hint}</span>
                        </div>
                    </Card>
                </li>
            ))}
        </ul>
    )
}
