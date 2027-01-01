import { CrossScopePrivilege } from '@servicenow/sdk/core'

CrossScopePrivilege({
    $id: Now.ID['e35b7e70c3cd1f505ebcb16bb0013173'],
    operation: 'read',
    status: 'allowed',
    targetName: 'sys_execution_tracker',
    targetScope: 'global',
    targetType: 'sys_db_object',
})
