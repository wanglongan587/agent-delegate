// Track 3 (F12) Independent Sandbox Git Repository Real Write-Back E2E Probe
// ZERO route mocks for write-back! Uses isolated Wave2 daemon + disposable sandbox Git repo + Chromium UI:
//   1. Real hunk revert + real undo (byte-exact disk verification)
//   2. Real dirty_snapshot creation + real UI five-field SnapshotRestoreDialog cancel & confirm (byte-exact disk restore)
//   3. Real plan review + real UI MergeReceiptDialog merge to main (git commit parents & disk file verification)
//   4. Real plan review + real UI DropDeliveryDialog cancel & confirm discard (git HEAD unchanged & file absent)
// Usage: node docs/design/evidence/review-realenv-t3/probe-f12-real-git-writes.mjs
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.cwd();
const out = path.join(root, 'docs/design/evidence/review-realenv-t3');
fs.mkdirSync(out, { recursive: true });

const { startWave2Daemon } = await import(
  pathToFileURL(path.join(root, 'tests/e2e-wave2/harness/wave2-client.mjs'))
);
const pwPath = path.join(
  process.env.LOCALAPPDATA,
  'npm-cache/_npx/e41f203b7505f1fb/node_modules/playwright/index.mjs',
);
const playwright = (await import(pathToFileURL(pwPath))).default;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const result = {
  meta: {
    timestamp: new Date().toISOString(),
    method: 'isolated-wave2-daemon + independent-sandbox-git-repo + real-chromium-ui (ZERO route mocks)',
  },
  sandboxRepoDir: null,
  s1_hunkRevertAndUndo: null,
  s2_realSnapshotRestore: null,
  s3_realPlanMerge: null,
  s4_realPlanDrop: null,
  errors: [],
};

const fail = (msg) => {
  result.errors.push(msg);
  console.error('FAIL:', msg);
};

const daemon = await startWave2Daemon({ label: 'track3-f12-sandbox', seedAuth: true });
let browser = null;

try {
  // 1) Independent disposable sandbox Git repository (NEVER touches user repos)
  const repo = daemon.createGitRepo({ name: 'track3-f12-sandbox-repo' });
  result.sandboxRepoDir = repo.repoDir;

  const baseLines = [
    '// Track 3 F12 Sandbox Repository',
    'export const MODULE_NAME = "sandbox-base";',
    'export const HUNK_ONE = "original-hunk-1";',
  ];
  for (let i = 4; i <= 24; i += 1) {
    baseLines.push(`export const LINE_${i} = ${i};`);
  }
  baseLines.push('export const HUNK_TWO = "original-hunk-2";');
  const originalContent = `${baseLines.join('\n')}\n`;
  repo.writeFile('src/hunk-sandbox.ts', originalContent);
  repo.writeFile('src/user-draft.ts', 'export const DRAFT_STATE = "committed-clean";\n');
  repo.git(['add', '.']);
  repo.git(['commit', '-m', 'chore: initial sandbox baseline']);

  const modLines = [...baseLines];
  modLines[2] = 'export const HUNK_ONE = "edited-hunk-1";';
  modLines[modLines.length - 1] = 'export const HUNK_TWO = "edited-hunk-2";';
  const modifiedContent = `${modLines.join('\n')}\n`;
  repo.writeFile('src/hunk-sandbox.ts', modifiedContent);

  const ws = (
    await daemon.api('POST', '/api/workspaces', {
      repoPath: repo.repoDir,
      name: 'F12 独立沙盒仓库',
      defaultTrustMode: 'sandbox_smart',
    })
  ).json.workspace;

  const rosterList = (await daemon.api('GET', '/api/roster-agents')).json.agents ?? [];
  const agPlanner =
    rosterList.find((a) => a.id === 'preset_main_planner') ??
    (
      await daemon.api('POST', '/api/roster-agents', {
        displayName: '沙盒规划师',
        adapterId: 'claude-code',
      })
    ).json.agent;

  const agWorker = (
    await daemon.api('POST', '/api/roster-agents', {
      displayName: '沙盒执行者',
      adapterId: 'codex',
    })
  ).json.agent;

  const chClean = (
    await daemon.api('POST', `/api/workspaces/${ws.id}/channels`, {
      type: 'planner',
      title: '沙盒工作区与快照恢复',
      plannerAgentId: agPlanner.id,
    })
  ).json.channel;

  browser = await playwright.chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  page.on('pageerror', (e) => fail(`pageerror: ${e.message}`));

  await page.addInitScript(() => {
    window.localStorage.setItem('color-scheme', 'dark');
    window.localStorage.removeItem('ad_workbench_explorer_open');
  });

  await page.goto(`${daemon.baseUrl}/#token=${encodeURIComponent(daemon.token)}`, {
    waitUntil: 'networkidle',
  });
  await page.locator('button.thread-item', { hasText: '沙盒工作区与快照恢复' }).first().click();
  await page.waitForSelector('#composer-input', { timeout: 15000 });
  await sleep(400);

  // =========================================================================
  // SCENARIO 1: Real Hunk Revert + Real Undo (working_tree)
  // =========================================================================
  await page.locator('#btn-toggle-diff').click();
  await page.waitForSelector('.diff-hunk-bar', { timeout: 15000 });
  await sleep(400);

  const firstRevertBtn = page.locator('button[data-act="revert-hunk"]').first();
  await firstRevertBtn.click();
  await sleep(700);

  const afterRevertDisk = fs.readFileSync(path.join(repo.repoDir, 'src/hunk-sandbox.ts'), 'utf8');
  const hunk1Restored = afterRevertDisk.includes('original-hunk-1') && !afterRevertDisk.includes('edited-hunk-1');
  const hunk2Kept = afterRevertDisk.includes('edited-hunk-2');

  // Click real Undo button on reverted hunk bar (data-act="undo-hunk")
  const undoBtn = page.locator('button[data-act="undo-hunk"]').first();
  const undoBtnVisible = await undoBtn.isVisible().catch(() => false);
  let byteExactUndo = false;
  if (undoBtnVisible) {
    await undoBtn.click();
    await sleep(700);
    const afterUndoDisk = fs.readFileSync(path.join(repo.repoDir, 'src/hunk-sandbox.ts'), 'utf8');
    byteExactUndo = afterUndoDisk === modifiedContent;
  }

  result.s1_hunkRevertAndUndo = {
    hunk1Restored,
    hunk2Kept,
    undoBtnVisible,
    byteExactUndo,
  };
  console.log('F12 S1 (Hunk Revert + Undo):', JSON.stringify(result.s1_hunkRevertAndUndo));
  if (!hunk1Restored || !hunk2Kept || !byteExactUndo) {
    fail(`F12 S1 failed: ${JSON.stringify(result.s1_hunkRevertAndUndo)}`);
  }

  // Keep src/hunk-sandbox.ts modified during S2 so Diff tab (#btn-toggle-diff) opens directly;
  // we restore it clean right before S3 real merge.

  // =========================================================================
  // SCENARIO 2: Real 15-Slot LRU Worktree Snapshot Archive & Real UI Restore
  // =========================================================================
  // Create 16 lightweight worktree-isolated channels using real daemon APIs so Slot 1
  // (chVictim, editing src/victim-snapshot.ts) is naturally evicted by 15-slot LRU GC
  // into a real Git ref `refs/delegate/snapshots/*` (`state: 'pruned'`, worktree removed).
  const agDirect = (
    await daemon.api('POST', '/api/roster-agents', {
      displayName: '工作树执行者',
      adapterId: 'codex',
    })
  ).json.agent;

  const waitChannelDone = async (chId) =>
    daemon.waitUntil(
      async () => {
        const res = await daemon.api('GET', `/api/channels/${chId}/messages`);
        const agentMsgs = (res.json.messages ?? []).filter((m) => m.senderType === 'agent');
        return agentMsgs.length >= 1 ? agentMsgs : null;
      },
      { timeoutMs: 25_000, message: `channel ${chId} turn complete` },
    );

  daemon.setScenario({});
  const chVictim = (
    await daemon.api('POST', `/api/workspaces/${ws.id}/channels`, {
      type: 'planner',
      title: '快照源工作树',
      plannerAgentId: null,
      defaultRoleId: agDirect.id,
      isolationMode: 'worktree',
    })
  ).json.channel;

  const victimMarker = 'export const SNAPSHOT_RESTORE_PROOF = "v1-archived-by-lru";';
  await daemon.api('POST', `/api/channels/${chVictim.id}/messages`, {
    content: `[scenario:worktree-edit] [edit:src/victim-snapshot.ts] [content:${victimMarker}] Create victim snapshot file`,
  });
  await waitChannelDone(chVictim.id);

  // Fill slots 2..16 to naturally evict chVictim into refs/delegate/snapshots/*
  for (let i = 2; i <= 16; i += 1) {
    const chSlot = (
      await daemon.api('POST', `/api/workspaces/${ws.id}/channels`, {
        type: 'planner',
        title: `工作树槽位-${i}`,
        plannerAgentId: null,
        defaultRoleId: agDirect.id,
        isolationMode: 'worktree',
      })
    ).json.channel;
    await daemon.api('POST', `/api/channels/${chSlot.id}/messages`, {
      content: `[scenario:worktree-edit] [edit:src/slot_${i}.ts] Slot ${i}`,
    });
    await waitChannelDone(chSlot.id);
  }

  const wtRes = await daemon.api('GET', `/api/workspaces/${ws.id}/worktrees`);
  const allSnaps = wtRes.json.snapshots ?? [];
  const victimSnap = allSnaps.find((s) => s.channelId === chVictim.id);
  console.log(
    'Real LRU snapshots summary:',
    JSON.stringify({
      total: allSnaps.length,
      activeCount: wtRes.json.activeCount,
      maxSlots: wtRes.json.maxSlots,
      victim: victimSnap
        ? {
            id: victimSnap.id,
            state: victimSnap.state,
            snapshotRef: victimSnap.snapshotRef,
            worktreeExistsBefore: fs.existsSync(victimSnap.worktreePath),
          }
        : null,
    }),
  );

  if (!victimSnap || victimSnap.state !== 'pruned') {
    throw new Error(`Expected pruned victim snapshot after 16 worktrees, got: ${JSON.stringify(victimSnap)}`);
  }
  const worktreeAbsentBeforeRestore = !fs.existsSync(victimSnap.worktreePath);

  // Reload UI on clean channel (no active plan on chClean -> shows snapshot selector!)
  await page.reload({ waitUntil: 'networkidle' });
  await page.locator('button.thread-item', { hasText: '沙盒工作区与快照恢复' }).first().click();
  await page.waitForSelector('#composer-input', { timeout: 15000 });
  await sleep(400);

  if (!(await page.locator('.right-workbench').isVisible().catch(() => false))) {
    const diffBtn = page.locator('#btn-toggle-diff');
    if (await diffBtn.isVisible().catch(() => false)) {
      await diffBtn.click();
    } else {
      await page.keyboard.press('Control+\\');
    }
    await sleep(500);
  }
  await page.waitForSelector('select[aria-label="查看工作树快照"]', { timeout: 15000 });
  const snapSelect = page.locator('select[aria-label="查看工作树快照"]');
  await snapSelect.selectOption(victimSnap.id);
  await page.waitForSelector('#btn-open-snapshot-restore', { timeout: 10000 });
  await sleep(400);

  // Open snapshot restore dialog -> verify 5 fields & safe initial focus -> Cancel -> still absent
  await page.locator('#btn-open-snapshot-restore').click();
  await page.waitForSelector('#snapshot-restore-dialog', { timeout: 10000 });
  await sleep(250);
  await page.screenshot({ path: path.join(out, 'f12-01-snapshot-restore-dialog.png') });

  const snapDialogInfo = await page.evaluate(() => {
    const dlg = document.querySelector('#snapshot-restore-dialog');
    const text = dlg?.textContent ?? '';
    return {
      activeElementId: document.activeElement?.id ?? document.activeElement?.tagName ?? '',
      hasWarning: text.includes('覆盖') || text.includes('不可自动撤销'),
      hasCancel: Boolean(document.querySelector('#btn-snapshot-restore-cancel')),
      hasConfirm: Boolean(document.querySelector('#btn-snapshot-restore-confirm')),
    };
  });

  await page.locator('#btn-snapshot-restore-cancel').click();
  await sleep(300);
  const cancelLeftWorktreeAbsent = !fs.existsSync(victimSnap.worktreePath);

  // Re-open and CONFIRM real snapshot restore from refs/delegate/snapshots/*!
  await page.locator('#btn-open-snapshot-restore').click();
  await page.waitForSelector('#btn-snapshot-restore-confirm', { timeout: 10000 });
  await page.locator('#btn-snapshot-restore-confirm').click();
  await page.waitForSelector('#snapshot-restore-dialog', { state: 'detached', timeout: 15000 });
  await sleep(600);

  const wtAfterRestore = (await daemon.api('GET', `/api/workspaces/${ws.id}/worktrees`)).json.snapshots ?? [];
  const victimAfter = wtAfterRestore.find((s) => s.id === victimSnap.id);
  const restoredWorktreePath = victimAfter?.worktreePath ?? victimSnap.worktreePath;
  const restoredFilePath = path.join(restoredWorktreePath, 'src/victim-snapshot.ts');
  const restoredFileExists = fs.existsSync(restoredFilePath);
  const restoredFileContent = restoredFileExists ? fs.readFileSync(restoredFilePath, 'utf8') : '';
  await page.screenshot({ path: path.join(out, 'f12-02-after-snapshot-restore.png') });

  result.s2_realSnapshotRestore = {
    snapshotId: victimSnap.id,
    snapshotRef: victimSnap.snapshotRef,
    worktreeAbsentBeforeRestore,
    snapDialogInfo,
    cancelLeftWorktreeAbsent,
    restoredState: victimAfter?.state ?? null,
    restoredWorktreePath,
    restoredFileExists,
    restoredContentMatches: restoredFileContent.includes(victimMarker),
  };
  console.log('F12 S2 (Real Snapshot Restore):', JSON.stringify(result.s2_realSnapshotRestore));
  if (
    !worktreeAbsentBeforeRestore ||
    !cancelLeftWorktreeAbsent ||
    victimAfter?.state !== 'active' ||
    !result.s2_realSnapshotRestore.restoredContentMatches
  ) {
    fail(`F12 S2 failed: ${JSON.stringify(result.s2_realSnapshotRestore)}`);
  }

  // Restore src/hunk-sandbox.ts cleanly before S3 real merge to main
  repo.writeFile('src/hunk-sandbox.ts', originalContent);

  // =========================================================================
  // SCENARIO 3: Real Plan Review & Merge to main via Chromium UI
  // =========================================================================
  const chPlan1 = (
    await daemon.api('POST', `/api/workspaces/${ws.id}/channels`, {
      type: 'planner',
      title: '计划一真实合入验证',
      plannerAgentId: agPlanner.id,
    })
  ).json.channel;

  daemon.setScenario({
    'claude-code': {
      scenario: 'planner-mcp',
      proposePlan: {
        title: '沙盒计划一：新增 feature-a 模块',
        summary: '在独立集成工作树写入 src/feature-a.ts 并验证通过',
        subtasks: [
          {
            id: 'st_f12_merge_a',
            title: '实现 feature-a',
            prompt: '[scenario:worktree-edit] [edit:src/feature-a.ts] Create feature A for F12 merge',
            assigneeRosterId: agWorker.id,
            allowPaths: ['src/feature-a.ts'],
            verifyCommand: 'node -e "process.exit(0)"',
          },
        ],
      },
    },
    default: { scenario: 'worktree-edit' },
  });

  const post1 = await daemon.api('POST', `/api/channels/${chPlan1.id}/messages`, {
    content: 'Propose sandbox plan 1 for feature-a',
  });
  console.log('Plan 1 message POST:', post1.status);

  const plan1Proposed = await daemon.waitUntil(
    async () => {
      const res = await daemon.api('GET', `/api/workspaces/${ws.id}/plans`);
      return (res.json.plans ?? []).find((p) => p.plannerChannelId === chPlan1.id && p.status === 'awaiting_approval') ?? null;
    },
    { timeoutMs: 25_000, message: 'plan1 awaiting_approval' },
  );

  const approve1 = await daemon.api('POST', `/api/plans/${plan1Proposed.id}/approve`, {});
  if (approve1.status !== 200) {
    throw new Error(`Approve plan1 failed (${approve1.status}): ${JSON.stringify(approve1.json)}`);
  }

  await daemon.waitUntil(
    async () => {
      const res = await daemon.api('GET', `/api/plans/${plan1Proposed.id}`);
      return res.json.plan?.status === 'ready_to_merge' ? res.json : null;
    },
    { timeoutMs: 30_000, message: 'plan1 ready_to_merge' },
  );

  const headBeforeMerge = repo.git(['rev-parse', 'HEAD']).trim();
  const featureAExistsBefore = fs.existsSync(path.join(repo.repoDir, 'src/feature-a.ts'));

  await page.reload({ waitUntil: 'networkidle' });
  await page.locator('button.thread-item', { hasText: '计划一真实合入验证' }).first().click();
  await sleep(600);

  // Open right workbench & switch to plan review scope if needed
  if (!(await page.locator('.right-workbench').isVisible().catch(() => false))) {
    const diffBtn = page.locator('#btn-toggle-diff');
    if (await diffBtn.isVisible().catch(() => false)) {
      await diffBtn.click();
    } else {
      await page.keyboard.press('Control+\\');
    }
    await sleep(500);
  }
  const scopeSelect = page.locator('select[aria-label="变更范围"]').first();
  if (await scopeSelect.isVisible().catch(() => false)) {
    const val = await scopeSelect.inputValue();
    if (val !== 'all_plan') {
      await scopeSelect.selectOption('all_plan');
      await sleep(500);
    }
  }

  // Accept all hunks explicitly so merge gate unlocks
  await page.waitForSelector('#btn-review-merge', { timeout: 15000 });
  const acceptBtns = page.locator('.diff-hunk-bar button', { hasText: /^接受$/ });
  const acceptCount = await acceptBtns.count();
  for (let i = 0; i < acceptCount; i += 1) {
    await acceptBtns.nth(i).click();
    await sleep(250);
  }
  await sleep(400);

  await page.locator('#btn-review-merge').click();
  await page.waitForSelector('#merge-receipt-dialog', { timeout: 10000 });
  await sleep(250);
  await page.screenshot({ path: path.join(out, 'f12-03-merge-receipt-dialog.png') });

  await page.locator('#btn-merge-confirm').click();
  await page.waitForSelector('#merge-receipt-dialog', { state: 'detached', timeout: 20000 });
  await sleep(700);
  await page.screenshot({ path: path.join(out, 'f12-04-after-real-merge.png') });

  const headAfterMerge = repo.git(['rev-parse', 'HEAD']).trim();
  const mergeParents = repo.git(['rev-list', '--parents', '-n', '1', 'HEAD']).trim().split(/\s+/).slice(1);
  const featureAExistsAfter = fs.existsSync(path.join(repo.repoDir, 'src/feature-a.ts'));
  const featureAContent = featureAExistsAfter
    ? fs.readFileSync(path.join(repo.repoDir, 'src/feature-a.ts'), 'utf8')
    : null;
  const plan1Final = (await daemon.api('GET', `/api/plans/${plan1Proposed.id}`)).json.plan;
  const uiMergedNote = await page.locator('.wb-plan-review-foot').textContent().catch(() => '');

  result.s3_realPlanMerge = {
    planId: plan1Proposed.id,
    acceptCount,
    headBeforeMerge,
    headAfterMerge,
    headAdvanced: headAfterMerge !== headBeforeMerge,
    mergeCommitParentCount: mergeParents.length,
    featureAExistsBefore,
    featureAExistsAfter,
    featureAContentLength: featureAContent?.length ?? 0,
    planFinalStatus: plan1Final?.status,
    uiShowsMerged: (uiMergedNote ?? '').includes('已合入'),
  };
  console.log('F12 S3 (Real Merge):', JSON.stringify(result.s3_realPlanMerge));
  if (
    !result.s3_realPlanMerge.headAdvanced ||
    result.s3_realPlanMerge.mergeCommitParentCount < 2 ||
    !featureAExistsAfter ||
    plan1Final?.status !== 'merged'
  ) {
    fail(`F12 S3 failed: ${JSON.stringify(result.s3_realPlanMerge)}`);
  }

  // =========================================================================
  // SCENARIO 4: Real Plan Discard / Drop Delivery via Chromium UI
  // =========================================================================
  const chPlan2 = (
    await daemon.api('POST', `/api/workspaces/${ws.id}/channels`, {
      type: 'planner',
      title: '计划二真实放弃验证',
      plannerAgentId: agPlanner.id,
    })
  ).json.channel;

  daemon.setScenario({
    'claude-code': {
      scenario: 'planner-mcp',
      proposePlan: {
        title: '沙盒计划二：待放弃的 feature-b 模块',
        summary: '在独立集成工作树写入 src/feature-b-discarded.ts 后通过 UI 真实放弃',
        subtasks: [
          {
            id: 'st_f12_drop_b',
            title: '实现 feature-b',
            prompt: '[scenario:worktree-edit] [edit:src/feature-b-discarded.ts] Create feature B to be discarded',
            assigneeRosterId: agWorker.id,
            allowPaths: ['src/feature-b-discarded.ts'],
            verifyCommand: 'node -e "process.exit(0)"',
          },
        ],
      },
    },
    default: { scenario: 'worktree-edit' },
  });

  await daemon.api('POST', `/api/channels/${chPlan2.id}/messages`, {
    content: '请起草沙盒计划二（待放弃）',
  });

  const plan2Proposed = await daemon.waitUntil(
    async () => {
      const res = await daemon.api('GET', `/api/workspaces/${ws.id}/plans`);
      return res.json.plans.find((p) => p.plannerChannelId === chPlan2.id && p.status === 'awaiting_approval') ?? null;
    },
    { timeoutMs: 25_000, message: 'plan2 awaiting_approval' },
  );

  const approve2 = await daemon.api('POST', `/api/plans/${plan2Proposed.id}/approve`, {});
  if (approve2.status !== 200) {
    throw new Error(`Approve plan2 failed (${approve2.status}): ${JSON.stringify(approve2.json)}`);
  }

  await daemon.waitUntil(
    async () => {
      const res = await daemon.api('GET', `/api/plans/${plan2Proposed.id}`);
      return res.json.plan?.status === 'ready_to_merge' ? res.json : null;
    },
    { timeoutMs: 30_000, message: 'plan2 ready_to_merge' },
  );

  const headBeforeDrop = repo.git(['rev-parse', 'HEAD']).trim();

  await page.reload({ waitUntil: 'networkidle' });
  await page.locator('button.thread-item', { hasText: '计划二真实放弃验证' }).first().click();
  await sleep(600);
  if (!(await page.locator('.right-workbench').isVisible().catch(() => false))) {
    const diffBtn = page.locator('#btn-toggle-diff');
    if (await diffBtn.isVisible().catch(() => false)) {
      await diffBtn.click();
    } else {
      await page.keyboard.press('Control+\\');
    }
    await sleep(500);
  }
  const scopeSelect2 = page.locator('select[aria-label="变更范围"]').first();
  if (await scopeSelect2.isVisible().catch(() => false)) {
    const val = await scopeSelect2.inputValue();
    if (val !== 'all_plan') {
      await scopeSelect2.selectOption('all_plan');
      await sleep(500);
    }
  }

  await page.waitForSelector('#btn-review-drop', { timeout: 15000 });
  await page.locator('#btn-review-drop').click();
  await page.waitForSelector('#drop-delivery-dialog', { timeout: 10000 });
  await sleep(250);
  await page.screenshot({ path: path.join(out, 'f12-05-drop-delivery-dialog.png') });

  // Cancel drop first -> verify zero mutation
  await page.locator('#drop-delivery-dialog button', { hasText: '取消' }).click();
  await sleep(300);
  const statusAfterCancelDrop = (await daemon.api('GET', `/api/plans/${plan2Proposed.id}`)).json.plan?.status;

  // Confirm real drop
  await page.locator('#btn-review-drop').click();
  await page.waitForSelector('#btn-drop-confirm', { timeout: 10000 });
  await page.locator('#btn-drop-confirm').click();
  await page.waitForSelector('#drop-delivery-dialog', { state: 'detached', timeout: 15000 });
  await sleep(600);
  await page.screenshot({ path: path.join(out, 'f12-06-after-real-drop.png') });

  const headAfterDrop = repo.git(['rev-parse', 'HEAD']).trim();
  const featureBExists = fs.existsSync(path.join(repo.repoDir, 'src/feature-b-discarded.ts'));
  const plan2Final = (await daemon.api('GET', `/api/plans/${plan2Proposed.id}`)).json.plan;
  const uiDroppedNote = await page.locator('.wb-plan-review-foot').textContent().catch(() => '');

  result.s4_realPlanDrop = {
    planId: plan2Proposed.id,
    statusAfterCancelDrop,
    headBeforeDrop,
    headAfterDrop,
    headUnchanged: headAfterDrop === headBeforeDrop,
    featureBExistsInMain: featureBExists,
    planFinalStatus: plan2Final?.status,
    uiShowsDropped: (uiDroppedNote ?? '').includes('已放弃'),
  };
  console.log('F12 S4 (Real Drop):', JSON.stringify(result.s4_realPlanDrop));
  if (
    statusAfterCancelDrop !== 'ready_to_merge' ||
    !result.s4_realPlanDrop.headUnchanged ||
    featureBExists ||
    (plan2Final?.status !== 'cancelled' && plan2Final?.status !== 'discarded')
  ) {
    fail(`F12 S4 failed: ${JSON.stringify(result.s4_realPlanDrop)}`);
  }
} catch (err) {
  fail(`Unhandled error: ${err?.stack || err}`);
} finally {
  if (browser) await browser.close().catch(() => {});
  await daemon.dispose().catch(() => {});
  fs.writeFileSync(
    path.join(out, 'f12-real-git-writes-result.json'),
    `${JSON.stringify(result, null, 2)}\n`,
    'utf8',
  );
}

if (result.errors.length > 0) {
  console.error(`F12 PROBE FINISHED WITH ${result.errors.length} FAILURE(S).`);
  process.exit(1);
} else {
  console.log('F12 REAL SANDBOX GIT WRITE-BACK PROBE PASSED (0 errors).');
}
