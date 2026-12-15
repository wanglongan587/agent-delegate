// Read-only check of the R3 mock data. Neither the file edit nor the proposed test command runs.
import assert from 'node:assert/strict';
import { evaluatePermissionPolicy } from '../../../../packages/daemon/dist/drivers/core/permission-policy.js';
import { computeSessionGrantKey } from '../../../../packages/daemon/dist/drivers/core/permission-broker.js';
import { parseCodexServerApprovalRequest as parse } from '../../../../packages/daemon/dist/drivers/codex/codex-notification-mapper.js';
const target = 'packages/core/tests/parser-boundary.test.ts';
const context = { cwd: process.cwd(), workspaceBound: true, interactiveApproval: true,
  allowPaths: ['packages/core/src/**', target] };
const common = { threadId: 'fixture', turnId: 'turn', itemId: 'item' };
const edit = path => parse('item/fileChange/requestApproval', { ...common, path });
const file = edit(target);
const test = parse('item/commandExecution/requestApproval', { ...common, command:'pnpm --filter @aurora/core test' });
assert.ok(file && test);
const policy = {};
for (const trustMode of ['strict','sandbox_smart','full_trust']) {
  const decide = req => evaluatePermissionPolicy({...req, context:{...context,trustMode}}).decision;
  policy[trustMode] = { edit:decide(file), test:decide(test) };
}
assert.deepEqual(policy.strict,{edit:'ask',test:'ask'});
assert.equal(policy.sandbox_smart.edit,'allow');
const key = computeSessionGrantKey(file);
const sameGrant = {
  repeat:key===computeSessionGrantKey(edit(target)),
  otherFile:key===computeSessionGrantKey(edit('packages/core/tests/other.test.ts')),
  testCommand:key===computeSessionGrantKey(test)
};
assert.deepEqual(sameGrant,{repeat:true,otherFile:false,testCommand:false});
console.log(JSON.stringify({target,allowPaths:context.allowPaths,policy,sameGrant},null,2));
