import '@servicenow/sdk/global'
import { ScheduledScript } from '@servicenow/sdk/core'

/**
 * Port of the Global scheduled job "Plugin Updater - Monitor Batches".
 * Runs every 60 seconds as System Administrator and delegates to the
 * scoped PluginUpdaterAjax Script Include (created by a separate task).
 */
export const pluginUpdaterMonitorBatches = ScheduledScript({
    $id: Now.ID['plugin_updater_monitor_batches'],
    name: 'Plugin Updater - Monitor Batches',
    active: true,
    advanced: false,
    conditional: false,
    frequency: 'periodically',
    executionInterval: Duration({
        minutes: 1,
    }),
    runAs: '6816f79cc0a8016401c5a33be04be441',
    script: `// Now Plugin Updater — server-side batch monitor (credential-free). Polls sys_progress_worker, verifies versions, finalizes install-log rows.
try {
  new PluginUpdaterAjax().monitorBatches();
} catch (e) {
  gs.error('[PluginUpdater] monitor job error: ' + e);
}`,
    dayOfWeek: 'monday',
    dayOfMonth: 1,
})
