import '@servicenow/sdk/global'
import { Acl } from '@servicenow/sdk/core'

/**
 * Execute ACL for the client-callable PluginUpdaterAjax script include.
 *
 * Without a client_callable_script_include ACL the GlideAjax processor
 * (xmlhttp.do) refuses the call with HTTP 404, so the console UI Page cannot
 * load any data. Scoped ACLs use the full API name (scope.ClassName).
 * Every public method still enforces gs.hasRole('admin') server side.
 */
export const pluginUpdaterAjaxAcl = Acl({
    $id: Now.ID['plugin_updater_ajax_acl'],
    type: 'client_callable_script_include',
    name: 'x_snc_now_plugin_u.PluginUpdaterAjax',
    operation: 'execute',
    decisionType: 'allow',
    active: true,
    adminOverrides: true,
    roles: ['admin'],
    description: 'Allow admin to call PluginUpdaterAjax via GlideAjax from the Now Plugin Updater console.',
    localOrExisting: 'Existing',
})
