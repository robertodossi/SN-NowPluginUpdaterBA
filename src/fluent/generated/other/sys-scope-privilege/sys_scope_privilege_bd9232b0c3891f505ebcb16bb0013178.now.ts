import { CrossScopePrivilege } from '@servicenow/sdk/core'

CrossScopePrivilege({
    $id: Now.ID['bd9232b0c3891f505ebcb16bb0013178'],
    operation: 'read',
    status: 'allowed',
    targetName: 'sys_upgrade_history',
    targetScope: 'global',
    targetType: 'sys_db_object',
})
