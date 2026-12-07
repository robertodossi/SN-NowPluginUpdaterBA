import React, { useEffect, useMemo, useState } from 'react'
import { Modal } from '@servicenow/react-components/Modal'
import { Alert } from '@servicenow/react-components/Alert'
import { Loader } from '@servicenow/react-components/Loader'
import { Button } from '@servicenow/react-components/Button'
import { Select } from '@servicenow/react-components/Select'
import type { SuitePlan } from '../../services/api'
import { messageOf } from '../../services/ajax'
import { resolveSuiteDependencies, type SuiteDependency } from '../../services/suite-install'

/**
 * Suite update confirmation, same layout as the wizard's ConfirmLaunchModal:
 * actions at the top, an irreversible-change warning, the member apps that
 * will be updated and the extra dependencies reported by the platform's own
 * resolver (the same call the Upgrade Console makes before installing).
 *
 * Align variant (plan.alignOnly): the admin picks ONE not-installed suite
 * member app; the dependency check runs for that app once it is chosen.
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
    onConfirm: (dependencies: SuiteDependency[], alignAppId: string) => void
}) {
    const [deps, setDeps] = useState<SuiteDependency[]>([])
    const [depsError, setDepsError] = useState('')
    const [loading, setLoading] = useState(false)
    const [alignAppId, setAlignAppId] = useState('')

    const members = plan.rows.filter((row) => row.state === 'update')
    const skipped = plan.rows.filter((row) => row.state === 'unavailable' || row.state === 'blocked')
    const downgrades = plan.counts.downgrade ?? 0
    const alignMode = Boolean(plan.alignOnly)
    const candidates = useMemo(() => (alignMode ? (plan.alignCandidates ?? []) : []), [alignMode, plan])
    const chosen = candidates.find((candidate) => candidate.appId === alignAppId) ?? null

    /* Reset the align choice whenever the modal opens or the plan changes. */
    useEffect(() => {
        if (opened) setAlignAppId('')
    }, [opened, plan.suite.sysId])

    useEffect(() => {
        if (!opened) return undefined
        /* Align: ask the native resolver only once an app has been chosen. */
        if (alignMode && !alignAppId) {
            setDeps([])
            setDepsError('')
            setLoading(false)
            return undefined
        }
        let cancelled = false
        setLoading(true)
        setDeps([])
        setDepsError('')
        resolveSuiteDependencies(plan, alignAppId)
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
    }, [opened, plan.suite.sysId, alignMode, alignAppId])

    const target = `${plan.suite.name} ${plan.suite.version}`

    const dependencySection = (
        <>
            <h3 style={{ margin: 0, fontSize: '1rem' }}>Additional dependencies</h3>
            {alignMode && !chosen ? (
                <p className="npu-muted">Choose an application to check its dependencies.</p>
            ) : loading ? (
                <Loader
                    label={
                        alignMode
                            ? 'Asking the platform for the application dependencies\u2026'
                            : 'Asking the platform for the suite dependencies\u2026'
                    }
                    size="md"
                    announceLabel
                />
            ) : depsError ? (
                <Alert
                    status="warning"
                    header="Dependencies could not be resolved"
                    content={
                        alignMode
                            ? `${depsError} The align batch can still be launched with the chosen application only; the platform may reject it if a dependency is missing.`
                            : `${depsError} The suite can still be launched with its member applications only; the platform may reject it if a dependency is missing.`
                    }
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
        </>
    )

    if (alignMode) {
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
                                disabled={busy || loading || !chosen}
                                tooltipContent={chosen ? undefined : 'Choose the application to install first.'}
                                onClicked={() => {
                                    if (chosen) onConfirm(deps, chosen.appId)
                                }}
                            />
                        </span>
                    </div>

                    <Alert
                        status="warning"
                        header="A new application will be installed"
                        content="This installs a new application on the instance (and any missing dependencies). Choose an app you are entitled to and are happy to keep."
                    />

                    <Select
                        label={`Application to install (${candidates.length} available)`}
                        size="md"
                        required
                        selectedItem={alignAppId}
                        disabled={busy}
                        search={candidates.length > 10 ? 'contains' : 'none'}
                        items={candidates.map((candidate) => ({
                            id: candidate.appId,
                            label: `${candidate.name} (${candidate.scope}) \u2014 ${candidate.version}`,
                        }))}
                        onSelectedItemSet={(event) => {
                            setAlignAppId(String(event.detail?.payload?.value ?? ''))
                        }}
                    />

                    {chosen ? (
                        <>
                            <h3 style={{ margin: 0, fontSize: '1rem' }}>Application in the batch</h3>
                            <ul className="npu-deplist">
                                <li>
                                    {chosen.name} <code>{chosen.scope}</code> {`${chosen.version} (new install)`}
                                </li>
                            </ul>
                        </>
                    ) : null}

                    {dependencySection}

                    <Alert
                        status="info"
                        header="Experimental"
                        content={`One batch install tagged with ${target} installs the chosen application so the platform can register ${plan.suite.version} as installed (currently ${plan.installedVersion || 'an older version'}). Try it on a test instance first.`}
                    />
                    <p className="npu-muted">
                        The result is recorded in the Install Log and can be followed in the monitor. The application
                        row counts as complete only when the app is installed at its suite version and the platform
                        marks the suite version as installed.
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
                            onClicked={() => onConfirm(deps, '')}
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

                {dependencySection}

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
