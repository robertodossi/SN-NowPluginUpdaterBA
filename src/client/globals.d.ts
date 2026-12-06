/** Platform globals exposed on UI Pages. */
interface GlideAjaxInstance {
    addParam(name: string, value: string): void
    getXMLAnswer(callback: (answer: string | null) => void): void
}

interface Window {
    /** Session token required by every write back to the instance. */
    g_ck?: string
    /** Present when the platform AJAX client library is loaded on the page. */
    GlideAjax?: new (processor: string) => GlideAjaxInstance
}

declare module '*.html' {
    const content: string
    export default content
}
