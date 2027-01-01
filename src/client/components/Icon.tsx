/**
 * Inline SVG glyphs. The Horizon guidance is explicit that expander,
 * sort, arrow and checkmark affordances use SVG (never unicode) and inherit
 * colour via `fill: currentColor`, which the `.npu-*__icon` classes set.
 */
interface GlyphProps {
    className?: string
}

export const CaretRightIcon = ({ className }: GlyphProps) => (
    <svg className={className} viewBox="0 0 16 16" aria-hidden="true" focusable="false">
        <path d="M6 3l5 5-5 5z" />
    </svg>
)

export const ArrowRightIcon = ({ className }: GlyphProps) => (
    <svg className={className} viewBox="0 0 16 16" aria-hidden="true" focusable="false">
        <path d="M8.3 3.3l-1 1L11 8l-3.7 3.7 1 1L13 8z" />
        <path d="M3 7.3h8v1.4H3z" />
    </svg>
)

export const CheckIcon = ({ className }: GlyphProps) => (
    <svg className={className} viewBox="0 0 16 16" aria-hidden="true" focusable="false">
        <path d="M6.2 12.3L2.4 8.5l1.1-1.1 2.7 2.7 6-6 1.1 1.1z" />
    </svg>
)

export const SortAscIcon = ({ className }: GlyphProps) => (
    <svg className={className} viewBox="0 0 16 16" aria-hidden="true" focusable="false">
        <path d="M8 4l4 5H4z" />
    </svg>
)

export const SortDescIcon = ({ className }: GlyphProps) => (
    <svg className={className} viewBox="0 0 16 16" aria-hidden="true" focusable="false">
        <path d="M8 12L4 7h8z" />
    </svg>
)

export const SortNoneIcon = ({ className }: GlyphProps) => (
    <svg className={className} viewBox="0 0 16 16" aria-hidden="true" focusable="false" opacity="0.45">
        <path d="M8 3l3 3.5H5zM8 13l-3-3.5h6z" />
    </svg>
)
