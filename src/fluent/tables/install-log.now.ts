import '@servicenow/sdk/global'
import {
    ChoiceColumn,
    DateTimeColumn,
    Form,
    IntegerColumn,
    List,
    ReferenceColumn,
    StringColumn,
    Table,
    default_view,
} from '@servicenow/sdk/core'

/**
 * Plugin Updater Install Log — batch state store for the Now Plugin Updater.
 * One row per app being installed/updated, grouped by u_session_id and tracked
 * through u_progress_id (sys_progress_worker / sys_execution_tracker) + u_status.
 *
 * Ported verbatim (column names included) from the Global table
 * `u_plugin_updater_install_log` so the ported Script Include and UI Page keep working.
 */
export const x_snc_now_plugin_u_install_log = Table({
    name: 'x_snc_now_plugin_u_install_log',
    label: 'Plugin Updater Install Log',
    extensible: false,
    accessibleFrom: 'package_private',
    allowWebServiceAccess: true,
    schema: {
        u_app_name: StringColumn({ label: 'App Name', maxLength: 255 }),
        u_app_scope: StringColumn({ label: 'App Scope', maxLength: 100 }),
        u_store_app_id: StringColumn({ label: 'Store App ID', maxLength: 32 }),
        u_product_category: StringColumn({ label: 'Product Category', maxLength: 100 }),
        u_previous_version: StringColumn({ label: 'Previous Version', maxLength: 40 }),
        u_target_version: StringColumn({ label: 'Target Version', maxLength: 40 }),
        u_status: ChoiceColumn({
            label: 'Status',
            maxLength: 40,
            dropdown: 'dropdown_with_none',
            choices: {
                queued: { label: 'Queued', sequence: 0 },
                installing: { label: 'Installing', sequence: 1 },
                in_progress: { label: 'In Progress', sequence: 2 },
                complete: { label: 'Complete', sequence: 3 },
                failed: { label: 'Failed', sequence: 4 },
                cancelled: { label: 'Cancelled', sequence: 5 },
            },
        }),
        u_percent_complete: IntegerColumn({ label: 'Percent Complete', maxLength: 40 }),
        u_session_id: StringColumn({ label: 'Session ID', maxLength: 32 }),
        u_progress_id: StringColumn({ label: 'Progress ID', maxLength: 32 }),
        u_triggered_by: ReferenceColumn({
            label: 'Triggered By',
            referenceTable: 'sys_user',
            cascadeRule: 'none',
            maxLength: 32,
        }),
        u_started_at: DateTimeColumn({ label: 'Started At', maxLength: 40 }),
        u_completed_at: DateTimeColumn({ label: 'Completed At', maxLength: 40 }),
        u_error_message: StringColumn({ label: 'Error Message', maxLength: 1000 }),
        u_dependency_snapshot: StringColumn({ label: 'Dependency Snapshot', maxLength: 4000 }),
        /* Empty = the local instance. 'none' keeps the id when the instance is deleted,
           so history rows of a deleted remote target never look like local rows. */
        u_target_instance: ReferenceColumn({
            label: 'Target Instance',
            referenceTable: 'x_snc_now_plugin_u_instance',
            cascadeRule: 'none',
            maxLength: 32,
        }),
    },
    actions: {
        read: false,
        update: false,
        delete: false,
        create: false,
    },
    allowClientScripts: false,
    allowConfiguration: false,
    allowNewFields: false,
    allowUiActions: false,
    index: [
        {
            name: 'index',
            unique: false,
            element: 'u_target_instance',
        },
        {
            name: 'index2',
            unique: false,
            element: 'u_triggered_by',
        },
    ],
})

Form({
    table: 'x_snc_now_plugin_u_install_log',
    view: default_view,
    sections: [
        {
            caption: 'Plugin Updater Install Log',
            content: [
                {
                    layout: 'one-column',
                    elements: [
                        { field: 'u_app_name', type: 'table_field' },
                        { field: 'u_target_instance', type: 'table_field' },
                    ],
                },
                {
                    layout: 'two-column',
                    leftElements: [
                        { field: 'u_app_scope', type: 'table_field' },
                        { field: 'u_product_category', type: 'table_field' },
                        { field: 'u_store_app_id', type: 'table_field' },
                        { field: 'u_status', type: 'table_field' },
                        { field: 'u_percent_complete', type: 'table_field' },
                        { field: 'u_previous_version', type: 'table_field' },
                    ],
                    rightElements: [
                        { field: 'u_target_version', type: 'table_field' },
                        { field: 'u_session_id', type: 'table_field' },
                        { field: 'u_progress_id', type: 'table_field' },
                        { field: 'u_triggered_by', type: 'table_field' },
                        { field: 'u_started_at', type: 'table_field' },
                        { field: 'u_completed_at', type: 'table_field' },
                    ],
                },
                {
                    layout: 'one-column',
                    elements: [
                        { field: 'u_error_message', type: 'table_field' },
                        { field: 'u_dependency_snapshot', type: 'table_field' },
                    ],
                },
            ],
        },
    ],
})

List({
    table: 'x_snc_now_plugin_u_install_log',
    view: default_view,
    columns: [
        'u_app_name',
        'u_target_instance',
        'u_status',
        'u_percent_complete',
        'u_previous_version',
        'u_target_version',
        'u_session_id',
        'u_started_at',
        'u_completed_at',
    ],
})
