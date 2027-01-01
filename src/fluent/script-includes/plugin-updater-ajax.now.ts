import '@servicenow/sdk/global'
import { ScriptInclude } from '@servicenow/sdk/core'

/**
 * Scoped port of the Global "PluginUpdaterAjax" Script Include.
 *
 * The real implementation (~155K chars) lives in
 * src/server/script-includes/plugin-updater-ajax.js and is pulled in verbatim
 * via Now.include(). That file currently holds only the placeholder marker
 * line `//__NPU_SI_BODY__`, which a follow-up task replaces with the full
 * Class.create() / AbstractAjaxProcessor body.
 */
export const pluginUpdaterAjax = ScriptInclude({
    $id: Now.ID['plugin_updater_ajax'],
    name: 'PluginUpdaterAjax',
    description:
        'Now Plugin Updater v1.7.2 — client-callable GlideAjax facade. Admin-guarded, sanitises every client-supplied sys_id. Discovers updatable Store apps, computes dependency/suite impact, orchestrates batch installs through the install-log table and reconciles batch state from sys_progress_worker / sys_execution_tracker, with the installed version as the final arbiter of success.',
    script: Now.include('../../server/script-includes/plugin-updater-ajax.js'),
    active: true,
    clientCallable: true,
    mobileCallable: false,
    sandboxCallable: false,
    accessibleFrom: 'package_private',
    apiName: 'x_snc_now_plugin_u.PluginUpdaterAjax',
})
