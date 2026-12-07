import { CrossScopePrivilege } from '@servicenow/sdk/core'

CrossScopePrivilege({
    $id: Now.ID['799232b0c3891f505ebcb16bb0013170'],
    operation: 'read',
    status: 'allowed',
    targetName: 'sys_cluster_state',
    targetScope: 'global',
    targetType: 'sys_db_object',
})
