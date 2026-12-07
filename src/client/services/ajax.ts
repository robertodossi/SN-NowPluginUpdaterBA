/**
 * GlideAjax transport with a timeout watchdog.
 *
 * GlideAjax can silently never invoke its callback (for example on a 5xx from
 * the AJAX processor), so every call is raced against a timer and surfaces a
 * readable, retryable error instead of hanging forever.
 *
 * When the platform AJAX client library is not present on the page (direct UI
 * Pages do not always load it) the same request is issued against the standard
 * `xmlhttp.do` processor endpoint, which is exactly what GlideAjax posts to.
 */
const PROCESSOR = 'x_snc_now_plugin_u.PluginUpdaterAjax'
const SCOPE = 'x_snc_now_plugin_u'

export const READ_TIMEOUT = 45_000
export const WRITE_TIMEOUT = 180_000

export class AjaxError extends Error {
    readonly retryable: boolean
    constructor(message: string, retryable = true) {
        super(message)
        this.name = 'AjaxError'
        this.retryable = retryable
    }
}

export type AjaxParams = Record<string, string>

export function messageOf(error: unknown): string {
    if (error instanceof Error && error.message) return error.message
    if (typeof error === 'string' && error) return error
    return 'Unexpected error.'
}

const timedOut = (method: string, timeoutMs: number) =>
    new AjaxError(
        `"${method}" did not respond within ${Math.round(timeoutMs / 1000)} seconds. The instance may be busy — try again.`,
    )

async function viaFetch(method: string, params: AjaxParams, timeoutMs: number): Promise<string> {
    const body = new URLSearchParams({
        sysparm_processor: PROCESSOR,
        sysparm_scope: SCOPE,
        sysparm_name: method,
    })
    Object.keys(params).forEach((key) => body.set(`sysparm_${key}`, params[key]))
    return postXmlHttp(method, body, timeoutMs)
}

/** POSTs a prepared body to /xmlhttp.do and returns the `answer` attribute. */
async function postXmlHttp(method: string, body: URLSearchParams, timeoutMs: number): Promise<string> {
    const controller = new AbortController()
    const timer = window.setTimeout(() => controller.abort(), timeoutMs)
    try {
        const token = window.g_ck ?? ''
        if (token) body.set('sysparm_ck', token)

        const response = await fetch('/xmlhttp.do', {
            method: 'POST',
            credentials: 'same-origin',
            signal: controller.signal,
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
                Accept: 'text/xml',
                'X-UserToken': token,
            },
            body: body.toString(),
        })
        if (response.status === 401) {
            throw new AjaxError('Your session has expired. Reload the page and sign in again.', false)
        }
        if (!response.ok) {
            throw new AjaxError(
                `The instance returned HTTP ${response.status} for "${method}".`,
                response.status >= 500,
            )
        }
        const document = new DOMParser().parseFromString(await response.text(), 'text/xml')
        return document.documentElement?.getAttribute('answer') ?? ''
    } catch (error) {
        if (error instanceof AjaxError) throw error
        if (controller.signal.aborted) throw timedOut(method, timeoutMs)
        throw new AjaxError(messageOf(error))
    } finally {
        window.clearTimeout(timer)
    }
}

/** Calls one PluginUpdaterAjax method and parses its JSON string answer. */
export async function callJson<T>(
    method: string,
    params: AjaxParams = {},
    timeoutMs: number = READ_TIMEOUT,
): Promise<T> {
    // Always use the direct xmlhttp.do transport: it sends sysparm_scope so the
    // package_private scoped script include resolves (GlideAjax on a direct UI
    // Page posts as the global scope and gets HTTP 404), and it surfaces HTTP
    // errors instead of silently never invoking a callback.
    const raw = await viaFetch(method, params, timeoutMs)

    if (!raw) throw new AjaxError(`"${method}" returned an empty response. Try again.`)

    let parsed: unknown
    try {
        parsed = JSON.parse(raw)
    } catch {
        throw new AjaxError(`"${method}" returned a response this page could not read.`)
    }
    const data = parsed as Record<string, unknown> | null
    if (data && typeof data.error === 'string' && data.error && Object.keys(data).length === 1) {
        // Covers the "Not authorized: the admin role is required." shape.
        throw new AjaxError(data.error, false)
    }
    return parsed as T
}
