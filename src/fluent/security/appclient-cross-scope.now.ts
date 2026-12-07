import '@servicenow/sdk/global'
import { CrossScopePrivilege } from '@servicenow/sdk/core'

// PluginUpdaterAjax.startInstall calls sn_appclient.AppUpgrader().installAndUpdateApps
// when the user opts in to demo data. Declared explicitly so the access does not
// depend on runtime (permissive) cross-scope tracking.
CrossScopePrivilege({
    $id: Now.ID['xscope_execute_sn_appclient_appupgrader'],
    operation: 'execute',
    status: 'allowed',
    targetName: 'AppUpgrader',
    targetScope: 'sn_appclient',
    targetType: 'sys_script_include',
})
