import React from 'react'
import { CheckIcon } from '../Icon'

export type StepKey = 'discover' | 'select' | 'launch'

export const STEPS: { key: StepKey; label: string }[] = [
    { key: 'discover', label: 'Discover' },
    { key: 'select', label: 'Select' },
    { key: 'launch', label: 'Launch' },
]

export default function Stepper({ current }: { current: StepKey }) {
    const currentIndex = STEPS.findIndex((step) => step.key === current)

    return (
        <ol className="npu-steps" aria-label="Wizard progress">
            {STEPS.map((step, index) => {
                const done = index < currentIndex
                const active = index === currentIndex
                const className = `npu-step${active ? ' npu-step--active' : ''}${done ? ' npu-step--done' : ''}`
                return (
                    <li key={step.key} className={className} aria-current={active ? 'step' : undefined}>
                        <span className="npu-step__dot" aria-hidden="true">
                            {done ? <CheckIcon className="npu-step__icon" /> : index + 1}
                        </span>
                        <span>
                            <span className="npu-sr-only">{`Step ${index + 1} of ${STEPS.length}${done ? ', complete' : ''}: `}</span>
                            {step.label}
                        </span>
                    </li>
                )
            })}
        </ol>
    )
}
