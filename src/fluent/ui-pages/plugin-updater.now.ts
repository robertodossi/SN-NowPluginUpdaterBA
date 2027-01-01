import '@servicenow/sdk/global'
import { UiPage } from '@servicenow/sdk/core'
import page from '../../client/index.html'

/**
 * Admin console for Store application updates.
 *
 * React 18 / Horizon (`@servicenow/react-components`) single page app. The
 * HTML entry point lives in src/client and is wired to the client build output
 * by the SDK; `direct: true` is required so the page is served without the
 * classic platform UI chrome.
 *
 * The sys_ui_page `name` is derived from `endpoint` minus the `.do` suffix, so
 * the endpoint below yields name `x_snc_now_plugin_u_plugin_updater`, opened at
 * /x_snc_now_plugin_u_plugin_updater.do
 *
 * All server reads/writes go through the PluginUpdaterAjax Script Include
 * (sys_store_app has ws_access=false, so the Table API is not an option). The
 * CICD app_repo install endpoint is called straight from the browser with the
 * admin's own session token — see src/client/services/installer.ts.
 */
export const pluginUpdaterPage = UiPage({
    $id: Now.ID['plugin_updater_page'],
    endpoint: 'x_snc_now_plugin_u_plugin_updater.do',
    category: 'general',
    direct: true,
    description:
        'Now Plugin Updater — admin console to discover available Store application updates, select them, install them in a batch, and monitor the batch.',
    html: page,
})
