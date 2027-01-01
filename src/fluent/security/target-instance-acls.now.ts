import '@servicenow/sdk/global'
import { Acl } from '@servicenow/sdk/core'

/**
 * Record ACLs for the Plugin Updater Target Instance table (saved remote
 * instances + encrypted credentials). Admin only, same pattern as the
 * install-log ACLs.
 */

export const targetInstanceReadAcl = Acl({
    $id: Now.ID['target_instance_read_acl'],
    type: 'record',
    table: 'x_snc_now_plugin_u_instance',
    operation: 'read',
    decisionType: 'allow',
    active: true,
    adminOverrides: true,
    roles: ['admin'],
    description: 'Allow admin to read Plugin Updater Target Instance records.',
    localOrExisting: 'Existing',
})

export const targetInstanceCreateAcl = Acl({
    $id: Now.ID['target_instance_create_acl'],
    type: 'record',
    table: 'x_snc_now_plugin_u_instance',
    operation: 'create',
    decisionType: 'allow',
    active: true,
    adminOverrides: true,
    roles: ['admin'],
    description: 'Allow admin to create Plugin Updater Target Instance records.',
    localOrExisting: 'Existing',
})

export const targetInstanceWriteAcl = Acl({
    $id: Now.ID['target_instance_write_acl'],
    type: 'record',
    table: 'x_snc_now_plugin_u_instance',
    operation: 'write',
    decisionType: 'allow',
    active: true,
    adminOverrides: true,
    roles: ['admin'],
    description: 'Allow admin to update Plugin Updater Target Instance records.',
    localOrExisting: 'Existing',
})

export const targetInstanceDeleteAcl = Acl({
    $id: Now.ID['target_instance_delete_acl'],
    type: 'record',
    table: 'x_snc_now_plugin_u_instance',
    operation: 'delete',
    decisionType: 'allow',
    active: true,
    adminOverrides: true,
    roles: ['admin'],
    description: 'Allow admin to delete Plugin Updater Target Instance records.',
    localOrExisting: 'Existing',
})
