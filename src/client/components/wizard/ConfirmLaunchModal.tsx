import React, { useEffect, useState } from 'react'
import { Modal } from '@servicenow/react-components/Modal'
import { Alert } from '@servicenow/react-components/Alert'
import { Loader } from '@servicenow/react-components/Loader'
import { Button } from '@servicenow/react-components/Button'
import { getUpdateImpact, type UpdatableApp, type UpdateImpact } from '../../services/api'
import { messageOf } from '../../services/ajax'

/**
 * Pre-launch confirmation. States the instance, lists the selected apps and
 * separately reports the deduplicated count of extra apps that will be updated
 * as a consequence. If the impact computation is partial or errored, that is
 * said out loud rather than implying there are no extra apps.
 *
 * The demo-data choice is made once in the wizard toolbar; this modal only
 * displays it. Cancel / Install live at the TOP of the body (no footerActions).
 */
export default function ConfirmLaunchModal({
    opened,
    instanceName,
    apps,
    busy,
    loadDemoData,
    onCancel,
    onConfirm,
}: {
    opened: boolean
    instanceName: string
    apps: UpdatableApp[]
    busy: boolean
    loadDemoData: boolean
    onCancel: () => void
    onConfirm: () => void
}) {
    const [impact, setImpact] = useState<UpdateImpact | null>(null)
    const [impactError, setImpactError] = useState('')
    const [loading, setLoading] = useState(false)

    const scopeKey = apps.map((app) => app.scope).join(',')

    useEffect(() => {
        if (!opened || !apps.length) return undefined
        let cancelled = false
        setLoading(true)
        setImpact(null)
        setImpactError('')
        getUpdateImpact(apps.map((app) => app.scope))
            .then((result) => {
                if (!cancelled) setImpact(result)
            })
            .catch((caught: unknown) => {
                if (!cancelled) setImpactError(messageOf(caught))
            })
            .finally(() => {
                if (!cancelled) setLoading(false)
            })
        return () => {
            cancelled = true
        }
    }, [opened, scopeKey, apps.length])

    const selectedScopes = new Set(apps.map((app) => app.scope))
    const extras = Array.from(
        new Map(
            (impact?.dependencies ?? [])
                .filter((dependency) => dependency.scope && !selectedScopes.has(dependency.scope))
                .map((dependency) => [dependency.scope, dependency]),
        ).values(),
    )
    const unreliable = Boolean(impactError) || Boolean(impact?.partial) || Boolean(impact?.errors?.length)
    const withDemo = apps.filter((app) => app.hasDemoData).length
    const demoSummary = loadDemoData
        ? `Demo data: will be loaded for ${withDemo} of ${apps.length} selected app${apps.length === 1 ? '' : 's'} that ship demo data.`
        : 'Demo data: not loaded.'

    return (
        <Modal
            opened={opened}
            size="md"
            headerLabel={`Install ${apps.length} update${apps.length === 1 ? '' : 's'} on ${instanceName || 'this instance'}?`}
            onOpenedSet={onCancel}
        >
            <div className="npu-stack npu-stack--tight">
                <div className="npu-modal-actions" role="group" aria-label="Confirm or cancel the install">
                    <span className="npu-btn3d">
                        <Button label="Cancel" variant="secondary" onClicked={onCancel} />
                    </span>
                    <span className="npu-btn3d">
                        <Button
                            label={busy ? 'Starting\u2026' : `Install ${apps.length}`}
                            variant="primary-negative"
                            disabled={busy || loading}
                            onClicked={onConfirm}
                        />
                    </span>
                </div>

                <Alert
                    status="warning"
                    header="This cannot be undone"
                    content={`Applications on ${instanceName || 'this instance'} will be upgraded in place. There is no rollback from this console — restoring a previous version requires reinstalling it from the Application Manager.`}
                />

                <p className="npu-demo-summary">
                    <span className={`npu-badge ${loadDemoData ? 'npu-badge--demo' : 'npu-badge--neutral'}`}>
                        {loadDemoData ? 'Demo data on' : 'Demo data off'}
                    </span>{' '}
                    {demoSummary}
                </p>

                <h3 style={{ margin: 0, fontSize: '1rem' }}>{`Selected applications (${apps.length})`}</h3>
                <ul className="npu-deplist" style={{ maxHeight: '12rem', overflowY: 'auto' }}>
                    {apps.map((app) => (
                        <li key={app.sysId}>
                            {app.name} <code>{app.scope}</code> {`${app.current || '?'} to ${app.latest || '?'}`}
                            {app.hasDemoData ? (
                                <>
                                    {' '}
                                    <span className="npu-badge npu-badge--demo">Demo data</span>
                                </>
                            ) : null}
                        </li>
                    ))}
                </ul>

                <h3 style={{ margin: 0, fontSize: '1rem' }}>Additional applications affected</h3>
                {loading ? (
                    <Loader label={'Working out the dependency impact\u2026'} size="md" announceLabel />
                ) : impactError ? (
                    <Alert
                        status="warning"
                        header="Dependency impact could not be computed"
                        content={`${impactError} Extra applications may still be updated as a consequence — this list is not empty, it is unknown.`}
                    />
                ) : (
                    <>
                        <p className="npu-muted">
                            {extras.length === 0
                                ? 'No additional applications were identified.'
                                : `${extras.length} further application${extras.length === 1 ? '' : 's'} will be updated as a consequence (deduplicated across the selection).`}
                        </p>
                        {extras.length ? (
                            <ul className="npu-deplist" style={{ maxHeight: '9rem', overflowY: 'auto' }}>
                                {extras.map((dependency) => (
                                    <li key={dependency.scope}>
                                        {dependency.name} <code>{dependency.scope}</code>{' '}
                                        {`${dependency.current || '?'} to ${dependency.target || '?'}`}
                                        {dependency.hidden ? ' (hidden app)' : ''}
                                    </li>
                                ))}
                            </ul>
                        ) : null}
                        {impact?.suite ? (
                            <p className="npu-muted">
                                {`Part of the suite "${impact.suite.name}" (${impact.suite.version}).`}
                            </p>
                        ) : null}
                        {unreliable ? (
                            <Alert
                                status="warning"
                                header="Dependency impact is incomplete"
                                content={`The instance could not resolve every dependency${impact?.errors?.length ? `: ${impact.errors.join('; ')}` : ''}. Treat the count above as a lower bound.`}
                            />
                        ) : null}
                    </>
                )}
                <p className="npu-muted">
                    Dependency impact is informational. The server decides success only when an application
                    actually reaches its target version.
                </p>
            </div>
        </Modal>
    )
}
