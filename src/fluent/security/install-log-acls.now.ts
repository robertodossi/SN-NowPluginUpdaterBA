import '@servicenow/sdk/global'
import { Acl } from '@servicenow/sdk/core'

/**
 * Record ACLs for the Plugin Updater Install Log table.
 * Port of the four table-level ACLs from the Global "Now Plugin Updater" update set,
 * with a single `admin` role row each (the source set duplicated the role rows).
 */

export const installLogReadAcl = Acl({
    $id: Now.ID['install_log_read_acl'],
    type: 'record',
    table: 'x_snc_now_plugin_u_install_log',
    operation: 'read',
    decisionType: 'allow',
    active: true,
    adminOverrides: true,
    roles: ['admin'],
    description: 'Allow admin to read Plugin Updater Install Log records.',
    localOrExisting: 'Existing',
})

export const installLogCreateAcl = Acl({
    $id: Now.ID['install_log_create_acl'],
    type: 'record',
    table: 'x_snc_now_plugin_u_install_log',
    operation: 'create',
    decisionType: 'allow',
    active: true,
    adminOverrides: true,
    roles: ['admin'],
    description: 'Allow admin to create Plugin Updater Install Log records.',
    localOrExisting: 'Existing',
})

export const installLogWriteAcl = Acl({
    $id: Now.ID['install_log_write_acl'],
    type: 'record',
    table: 'x_snc_now_plugin_u_install_log',
    operation: 'write',
    decisionType: 'allow',
    active: true,
    adminOverrides: true,
    roles: ['admin'],
    description: 'Allow admin to update Plugin Updater Install Log records.',
    localOrExisting: 'Existing',
})

export const installLogDeleteAcl = Acl({
    $id: Now.ID['install_log_delete_acl'],
    type: 'record',
    table: 'x_snc_now_plugin_u_install_log',
    operation: 'delete',
    decisionType: 'allow',
    active: true,
    adminOverrides: true,
    roles: ['admin'],
    description: 'Allow admin to delete Plugin Updater Install Log records.',
    localOrExisting: 'Existing',
})
