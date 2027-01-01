import '@servicenow/sdk/global'
import {
    BooleanColumn,
    ChoiceColumn,
    DateTimeColumn,
    Form,
    List,
    Password2Column,
    StringColumn,
    Table,
    default_view,
} from '@servicenow/sdk/core'

/**
 * Plugin Updater Target Instance — other ServiceNow instances the admin can
 * pick as the install target. PluginUpdaterAjax reads them locally and talks
 * to the selected one over REST (basic auth, server-side). The password is a
 * password2 (encrypted) field and is never returned to the browser.
 */
export const x_snc_now_plugin_u_instance = Table({
    name: 'x_snc_now_plugin_u_instance',
    label: 'Plugin Updater Target Instance',
    extensible: false,
    accessibleFrom: 'package_private',
    allowWebServiceAccess: false,
    display: 'u_name',
    schema: {
        u_name: StringColumn({ label: 'Name', maxLength: 100, mandatory: true }),
        u_url: StringColumn({ label: 'URL', maxLength: 255, mandatory: true }),
        u_username: StringColumn({ label: 'Username', maxLength: 100, mandatory: true }),
        u_password: Password2Column({ label: 'Password', maxLength: 255 }),
        u_active: BooleanColumn({ label: 'Active', default: true, maxLength: 40 }),
        u_last_test_status: ChoiceColumn({
            label: 'Last Test Status',
            maxLength: 40,
            dropdown: 'dropdown_with_none',
            choices: {
                ok: { label: 'OK', sequence: 0 },
                failed: { label: 'Failed', sequence: 1 },
            },
        }),
        u_last_test_message: StringColumn({ label: 'Last Test Message', maxLength: 1000 }),
        u_last_tested_on: DateTimeColumn({ label: 'Last Tested On', maxLength: 40 }),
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
})

Form({
    table: 'x_snc_now_plugin_u_instance',
    view: default_view,
    sections: [
        {
            caption: 'Plugin Updater Target Instance',
            content: [
                {
                    layout: 'two-column',
                    leftElements: [
                        { field: 'u_name', type: 'table_field' },
                        { field: 'u_url', type: 'table_field' },
                        { field: 'u_active', type: 'table_field' },
                    ],
                    rightElements: [
                        { field: 'u_username', type: 'table_field' },
                        { field: 'u_password', type: 'table_field' },
                    ],
                },
                {
                    layout: 'two-column',
                    leftElements: [{ field: 'u_last_test_status', type: 'table_field' }],
                    rightElements: [{ field: 'u_last_tested_on', type: 'table_field' }],
                },
                {
                    layout: 'one-column',
                    elements: [{ field: 'u_last_test_message', type: 'table_field' }],
                },
            ],
        },
    ],
})

List({
    table: 'x_snc_now_plugin_u_instance',
    view: default_view,
    columns: ['u_name', 'u_url', 'u_username', 'u_active', 'u_last_test_status', 'u_last_tested_on'],
})
