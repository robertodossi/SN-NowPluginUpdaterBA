/**
 * Field helpers for records returned with `sysparm_display_value=all`.
 *
 * This console reads everything through GlideAjax (sys_store_app has
 * ws_access=false so the Table API is unavailable), so most values arrive as
 * plain strings already. These helpers keep the access pattern uniform and
 * tolerate either shape.
 */
type FieldLike = { display_value?: string; value?: string } | string | number | null | undefined

export const display = (field: FieldLike): string => {
    if (field === null || field === undefined) return ''
    if (typeof field === 'object') return field.display_value ?? field.value ?? ''
    return String(field)
}

export const value = (field: FieldLike): string => {
    if (field === null || field === undefined) return ''
    if (typeof field === 'object') return field.value ?? field.display_value ?? ''
    return String(field)
}
