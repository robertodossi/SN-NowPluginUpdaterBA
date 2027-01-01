import '@servicenow/sdk/global'
import { Acl } from '@servicenow/sdk/core'

/**
 * UI Page ACL for the Plugin Updater console.
 *
 * Defence in depth: every public method of PluginUpdaterAjax already enforces
 * `gs.hasRole('admin')` server side. This ACL additionally gates opening the
 * page itself (/x_snc_now_plugin_u_plugin_updater.do).
 *
 * `name` must match the built sys_ui_page.name, which the SDK derives from the
 * UiPage `endpoint` by stripping the scope prefix and the `.do` suffix:
 * 'x_snc_now_plugin_u_plugin_updater.do' -> 'plugin_updater'.
 */
export const pluginUpdaterPageAcl = Acl({
    $id: Now.ID['plugin_updater_page_acl'],
    type: 'ui_page',
    name: 'plugin_updater',
    operation: 'read',
    decisionType: 'allow',
    active: true,
    adminOverrides: true,
    roles: ['admin'],
    description: 'Allow admin to open the Now Plugin Updater UI Page.',
    localOrExisting: 'Existing',
})
