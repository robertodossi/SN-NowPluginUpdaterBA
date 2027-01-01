import '@servicenow/sdk/global'
import { Record } from '@servicenow/sdk/core'

/**
 * Application navigator entry for the admin console.
 *
 * The console itself is a DIRECT module pointing at the UI Page endpoint; the
 * Install log list is exposed next to it so an admin can inspect batch
 * bookkeeping rows directly.
 */
export const pluginUpdaterMenu = Record({
    $id: Now.ID['plugin_updater_menu'],
    table: 'sys_app_application',
    data: {
        title: 'Now Plugin Updater',
        hint: 'Discover and batch-install available Store application updates',
        order: 100,
        active: true,
        roles: ['admin'],
        device_type: 'browser',
        sys_domain: 'global',
    },
})

export const pluginUpdaterConsoleModule = Record({
    $id: Now.ID['plugin_updater_console_module'],
    table: 'sys_app_module',
    data: {
        application: pluginUpdaterMenu,
        title: 'Update console',
        hint: 'Discover, select, install and monitor Store application updates',
        link_type: 'DIRECT',
        query: 'x_snc_now_plugin_u_plugin_updater.do',
        order: 100,
        active: true,
        roles: ['admin'],
        mobile_view_name: 'Mobile',
        override_menu_roles: false,
        require_confirmation: true,
        sys_domain: 'global',
        uncancelable: false,
    },
})

export const pluginUpdaterLogModule = Record({
    $id: Now.ID['plugin_updater_log_module'],
    table: 'sys_app_module',
    data: {
        application: pluginUpdaterMenu,
        title: 'Install log',
        hint: 'Per-application rows recorded for every install batch',
        link_type: 'LIST',
        name: 'x_snc_now_plugin_u_install_log',
        order: 200,
        active: true,
        roles: ['admin'],
        mobile_view_name: 'Mobile',
        override_menu_roles: false,
        require_confirmation: true,
        sys_domain: 'global',
        uncancelable: false,
    },
})
