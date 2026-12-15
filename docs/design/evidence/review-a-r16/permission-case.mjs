// From repository root, run node docs/design/evidence/review-a-r16/permission-case.mjs
// Only evaluates policy and compares local grant keys. No permission is requested or granted.
import { evaluatePermissionPolicy } from '../../../../packages/daemon/dist/drivers/core/permission-policy.js';
import { computeSessionGrantKey } from '../../../../packages/daemon/dist/drivers/core/permission-broker.js';
import { parseCodexServerApprovalRequest } from '../../../../packages/daemon/dist/drivers/codex/codex-notification-mapper.js';
const request = path => parseCodexServerApprovalRequest('item/fileChange/requestApproval', {
  threadId: 'example', turnId: 'demo', itemId: 'file', path, reason: 'UI design review'
});
const sample = request('packages/core/tests/parser-boundary.test.ts');
const allowPaths = ['packages/core/src/**'];
const result = { target: sample.targetPaths, allowPaths, policy: {} };
for (const trustMode of ['strict', 'sandbox_smart', 'full_trust']) {
  const context = { cwd: process.cwd(), allowPaths, workspaceBound: true, trustMode, interactiveApproval: true };
  result.policy[trustMode] = evaluatePermissionPolicy({ ...sample, context }).decision;
}
result.sameSessionGrantKeyForOtherFile =
  computeSessionGrantKey(sample) === computeSessionGrantKey(request('packages/core/tests/other.test.ts'));
console.log(JSON.stringify(result, null, 2));
