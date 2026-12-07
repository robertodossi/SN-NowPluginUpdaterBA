import React, { useEffect, useState } from 'react'
import { Modal } from '@servicenow/react-components/Modal'
import { Alert } from '@servicenow/react-components/Alert'
import { Loader } from '@servicenow/react-components/Loader'
import { Button } from '@servicenow/react-components/Button'
import type { SuitePlan } from '../../services/api'
import { messageOf } from '../../services/ajax'
import { resolveSuiteDependencies, type SuiteDependency } from '../../services/suite-install'

/**
 * Suite update confirmation, same layout as the wizard's ConfirmLaunchModal:
 * actions at the top, an irreversible-change warning, the member apps that
 * will be updated and the extra dependencies reported by the platform's own
 * resolver (the same call the Upgrade Console makes before installing).
 */
export default function SuiteConfirmModal({
    opened,
    instanceName,
    plan,
    busy,
    onCancel,
    onConfirm,
}: {
    opened: boolean
    instanceName: string
    plan: SuitePlan
    busy: boolean
    onCancel: () => void
    onConfirm: (dependencies: SuiteDependency[]) => void
}) {
    const [deps, setDeps] = useState<SuiteDependency[]>([])
    const [depsError, setDepsError] = useState('')
    const [loading, setLoading] = useState(false)

    const members = plan.rows.filter((row) => row.state === 'update')
    const skipped = plan.rows.filter((row) => row.state === 'unavailable' || row.state === 'blocked')
    const downgrades = plan.counts.downgrade ?? 0
    const alignApp = plan.alignOnly ? (plan.alignApp ?? null) : null

    useEffect(() => {
        /* Align batches never ask the native dependency resolver. */
        if (!opened || alignApp) return undefined
        let cancelled = false
        setLoading(true)
        setDeps([])
        setDepsError('')
        resolveSuiteDependencies(plan)
            .then((result) => {
                if (!cancelled) setDeps(result)
            })
            .catch((caught: unknown) => {
                if (!cancelled) setDepsError(messageOf(caught))
            })
            .finally(() => {
                if (!cancelled) setLoading(false)
            })
        return () => {
            cancelled = true
        }
    }, [opened, plan.suite.sysId])

    const target = `${plan.suite.name} ${plan.suite.version}`

    if (alignApp) {
        return (
            <Modal
                opened={opened}
                size="md"
                headerLabel={`Align ${target} on ${instanceName || 'this instance'}?`}
                onOpenedSet={onCancel}
            >
                <div className="npu-stack npu-stack--tight">
                    <div className="npu-modal-actions" role="group" aria-label="Confirm or cancel the suite align">
                        <span className="npu-btn3d">
                            <Button label="Cancel" variant="secondary" onClicked={onCancel} />
                        </span>
                        <span className="npu-btn3d">
                            <Button
                                label={busy ? 'Starting\u2026' : 'Align suite'}
                                variant="primary"
                                disabled={busy}
                                onClicked={() => onConfirm([])}
                            />
                        </span>
                    </div>

                    <Alert
                        status="info"
                        header="Nothing will be upgraded"
                        content={`One batch install tagged with ${target} will request a single application at the version that is already installed, so the platform can register ${plan.suite.version} as installed (currently ${plan.installedVersion || 'an older version'}).`}
                    />

                    <h3 style={{ margin: 0, fontSize: '1rem' }}>Application in the batch (1)</h3>
                    <ul className="npu-deplist">
                        <li>
                            {alignApp.name} <code>{alignApp.scope}</code> {`${alignApp.version} (already installed)`}
                        </li>
                    </ul>

                    <Alert
                        status="warning"
                        header="Experimental"
                        content="The platform may reject a batch that requests an already-installed version, or finish it without registering the suite. Try it on a test instance first."
                    />
                    <p className="npu-muted">
                        The result is recorded in the Install Log and can be followed in the monitor. The row counts as
                        complete only when the platform marks the suite version as installed.
                    </p>
                </div>
            </Modal>
        )
    }

    return (
        <Modal
            opened={opened}
            size="md"
            headerLabel={`Update ${target} on ${instanceName || 'this instance'}?`}
            onOpenedSet={onCancel}
        >
            <div className="npu-stack npu-stack--tight">
                <div className="npu-modal-actions" role="group" aria-label="Confirm or cancel the suite update">
                    <span className="npu-btn3d">
                        <Button label="Cancel" variant="secondary" onClicked={onCancel} />
                    </span>
                    <span className="npu-btn3d">
                        <Button
                            label={busy ? 'Starting\u2026' : 'Update suite'}
                            variant="primary-negative"
                            disabled={busy || loading || !members.length}
                            onClicked={() => onConfirm(deps)}
                        />
                    </span>
                </div>

                <Alert
                    status="warning"
                    header="This cannot be undone"
                    content={`One batch install will upgrade ${members.length} installed application${members.length === 1 ? '' : 's'} of ${target} in place, exactly like the native Upgrade Console. There is no rollback from this console.`}
                />

                <h3 style={{ margin: 0, fontSize: '1rem' }}>{`Applications to update (${members.length})`}</h3>
                <ul className="npu-deplist" style={{ maxHeight: '12rem', overflowY: 'auto' }}>
                    {members.map((row) => (
                        <li key={row.appId}>
                            {row.name} <code>{row.scope}</code>{' '}
                            {`${row.current || '?'} to ${row.requestedVersion || row.target || '?'}`}
                        </li>
                    ))}
                </ul>

                <h3 style={{ margin: 0, fontSize: '1rem' }}>Additional dependencies</h3>
                {loading ? (
                    <Loader label={'Asking the platform for the suite dependencies\u2026'} size="md" announceLabel />
                ) : depsError ? (
                    <Alert
                        status="warning"
                        header="Dependencies could not be resolved"
                        content={`${depsError} The suite can still be launched with its member applications only; the platform may reject it if a dependency is missing.`}
                    />
                ) : (
                    <>
                        <p className="npu-muted">
                            {deps.length === 0
                                ? 'The platform reported no additional applications.'
                                : `${deps.length} dependenc${deps.length === 1 ? 'y was' : 'ies were'} reported; the server keeps only those not already satisfied on the instance.`}
                        </p>
                        {deps.length ? (
                            <ul className="npu-deplist" style={{ maxHeight: '9rem', overflowY: 'auto' }}>
                                {deps.map((dep) => (
                                    <li key={dep.id}>{`${dep.name} ${dep.version}`}</li>
                                ))}
                            </ul>
                        ) : null}
                    </>
                )}

                {skipped.length || downgrades ? (
                    <Alert
                        status="info"
                        header="Not part of this install"
                        content={[
                            skipped.length
                                ? `${skipped.length} application${skipped.length === 1 ? '' : 's'} cannot be updated (suite version not available or blocked).`
                                : '',
                            downgrades
                                ? `${downgrades} application${downgrades === 1 ? ' is' : 's are'} already newer than the suite and will not be downgraded.`
                                : '',
                        ]
                            .filter(Boolean)
                            .join(' ')}
                    />
                ) : null}
                <p className="npu-muted">
                    The install is recorded in the Install Log and can be followed in the monitor. An application
                    counts as updated only when it actually reaches its suite version.
                </p>
            </div>
        </Modal>
    )
}
