import React, { useEffect, useState } from 'react'
import { Modal } from '@servicenow/react-components/Modal'
import { Alert } from '@servicenow/react-components/Alert'
import { Loader } from '@servicenow/react-components/Loader'
import { getUpdateImpact, type UpdatableApp, type UpdateImpact } from '../../services/api'
import { messageOf } from '../../services/ajax'

/**
 * Pre-launch confirmation. States the instance, lists the selected apps and
 * separately reports the deduplicated count of extra apps that will be updated
 * as a consequence. If the impact computation is partial or errored, that is
 * said out loud rather than implying there are no extra apps.
 */
export default function ConfirmLaunchModal({
    opened,
    instanceName,
    apps,
    busy,
    onCancel,
    onConfirm,
}: {
    opened: boolean
    instanceName: string
    apps: UpdatableApp[]
    busy: boolean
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

    return (
        <Modal
            opened={opened}
            size="md"
            headerLabel={`Install ${apps.length} update${apps.length === 1 ? '' : 's'} on ${instanceName || 'this instance'}?`}
            footerActions={[
                // No clickActionType: now-modal dispatches a custom clickActionType
                // INSTEAD of NOW_MODAL#FOOTER_ACTION_CLICKED, so onFooterActionClicked
                // would never fire. Buttons are told apart by their variant.
                { label: 'Cancel', variant: 'secondary' },
                {
                    label: busy ? 'Starting\u2026' : `Install ${apps.length}`,
                    variant: 'primary-negative',
                    disabled: busy || loading,
                },
            ]}
            onFooterActionClicked={(event) => {
                if (event.detail?.payload?.action?.variant === 'primary-negative') onConfirm()
                else onCancel()
            }}
            onOpenedSet={onCancel}
        >
            <div className="npu-stack npu-stack--tight">
                <Alert
                    status="warning"
                    header="This cannot be undone"
                    content={`Applications on ${instanceName || 'this instance'} will be upgraded in place. There is no rollback from this console — restoring a previous version requires reinstalling it from the Application Manager.`}
                />

                <h3 style={{ margin: 0, fontSize: '1rem' }}>
                    {`Selected applications (${apps.length})`}
                </h3>
                <ul className="npu-deplist" style={{ maxHeight: '12rem', overflowY: 'auto' }}>
                    {apps.map((app) => (
                        <li key={app.sysId}>
                            {app.name} <code>{app.scope}</code> {`${app.current || '?'} to ${app.latest || '?'}`}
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
