import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { EventBus } from '../../adapters/bus/event-bus.js';
import { SqliteStore } from '../../adapters/sqlite/index.js';
import { WorkspaceLessonsService } from './workspace-lessons-service.js';

describe('WorkspaceLessonsService (Seen 3x & Read telemetry)', () => {
  it('queries all 5 SQLite sources, promotes Seen 3x once, tracks Read hits, and auto-triggers', async () => {
    const store = new SqliteStore({ dbPath: ':memory:' });
    const eventBus = new EventBus({
      eventsLog: store.repos.eventsLog,
      isStoreOpen: () => store.isOpen,
    });
    let clockMs = 1_000_000;
    const svc = new WorkspaceLessonsService({
      workspacesRepo: store.repos.workspaces,
      workspaceLessonsRepo: store.repos.workspaceLessons,
      skillsIndexRepo: store.repos.skillsIndex,
      eventBus,
      isStoreOpen: () => store.isOpen,
      now: () => '2026-12-30T15:00:00.000Z',
      nowMs: () => clockMs,
      debounceMs: 15,
      cooldownMs: 30,
    });
    try {
      const [t1, t2, t3] = [
        '2026-12-28T10:00:00.000Z',
        '2026-12-29T11:00:00.000Z',
        '2026-12-30T16:00:00.000Z',
      ];
      for (const sql of [
        `INSERT INTO roster_agents (id,display_name,adapter_id,created_at,updated_at) VALUES ('ag_1','Dev','codex','${t1}','${t1}')`,
        `INSERT INTO workspaces (id,name,kind,created_at,updated_at) VALUES ('ws_les','L','virtual','${t1}','${t1}'),('ws_other','O','virtual','${t1}','${t1}')`,
        `INSERT INTO channels (id,workspace_id,type,title,planner_agent_id,created_at,updated_at) VALUES ('ch_1','ws_les','planner','p','ag_1','${t1}','${t1}')`,
        `INSERT INTO execution_plans (id,workspace_id,planner_channel_id,planner_agent_id,title,summary,status,created_at,updated_at) VALUES ('pl_1','ws_les','ch_1','ag_1','a','a','running','${t1}','${t1}')`,
        `INSERT INTO subtasks (id,plan_id,title,prompt,assignee_roster_id,allow_paths_json,status,created_at,updated_at) VALUES ('st_1','pl_1','a','a','ag_1','["src/a.ts"]','failed','${t1}','${t1}')`,
        `INSERT INTO subtask_runs (id,subtask_id,attempt_number,adapter_id,status,error_message,verify_exit_code,started_at,finished_at) VALUES ('sr_1','st_1',1,'codex','failed','GIT_INDEX_FILE',1,'${t1}','${t1}')`,
        `INSERT INTO diff_review_marks (id,workspace_id,diff_scope,file_path,hunk_key,decision,updated_at) VALUES ('d0','ws_les','last_turn','src/t.ts','t#0','reverted','${t1}'),('d1','ws_les','last_turn','src/t.ts','t#1','reverted','${t2}'),('d2','ws_les','last_turn','src/t.ts','t#2','reverted','${t3}'),('d9','ws_other','last_turn','src/o.ts','o#0','reverted','${t3}')`,
        `INSERT INTO plan_hunk_decisions (plan_id,hunk_key,decision,updated_at) VALUES ('pl_1','src/g.ts#h1','rejected','${t2}')`,
        `INSERT INTO turn_fs_snapshots (id,workspace_id,kind,changed_files_json,rolled_back_at,created_at) VALUES ('tfs_1','ws_les','folder_snapshot','["src/r.ts"]','${t3}','${t2}')`,
      ])
        store.run(sql);
      assert.equal(
        store.repos.workspaceLessons
          .listWorkspaceCorrectionSignals('ws_les')
          .map((s) => s.source)
          .join(','),
        'diff_revert_mark,diff_revert_mark,diff_revert_mark,plan_hunk_rejected,turn_rollback,subtask_failure',
      );

      const promos: Record<string, unknown>[] = [];
      eventBus.addListener((ev) => {
        if (ev.event_type === 'workspace.lesson_promotion_ready')
          promos.push(ev.payload as Record<string, unknown>);
      });
      const res1 = svc.analyzeWorkspaceCorrections('ws_les', {
        nowIso: '2026-12-30T15:00:00.000Z',
      });
      assert.equal(
        `${res1.analyzedSignalCount}|${res1.newlyPromotionReadyIds.length}|${promos.length}`,
        '6|1|1',
      );
      assert.ok(
        promos[0]?.['inboxCardDraft'] &&
          typeof promos[0]?.['suggestedCheckScript'] === 'string' &&
          typeof promos[0]?.['howToFix'] === 'string',
      );
      assert.equal(svc.analyzeWorkspaceCorrections('ws_les').newlyPromotionReadyIds.length, 0);

      const ptr = { filePath: '/tmp/a.jsonl', byteOffset: 0, byteLength: 10 };
      const tc = (type: string, toolCallId: string, extra: Record<string, unknown>) =>
        eventBus.publishCanonicalAgentEvent(
          {
            runId: 'run_1',
            sessionId: 'sess_1',
            timestamp: t3,
            type,
            toolCallId,
            category: 'read',
            rawPointer: ptr,
            ...extra,
          } as never,
          { workspace_id: 'ws_les' },
        );
      const sk = '/s/skills';
      eventBus.publish({
        event_type: 'workspace.prompt_budget_evaluated',
        workspace_id: 'ws_les',
        run_id: 'run_1',
        created_at: t3,
        payload: {
          workspaceId: 'ws_les',
          channelId: null,
          runId: 'run_1',
          sessionId: 'sess_1',
          adapterId: 'codex',
          systemPromptBytes: 2048,
          softBudgetBytes: 6144,
          overBudget: false,
          offloadedSections: [],
          mountedSkillNames: ['tdd', 'zombie-skill'],
          mountedSkillPaths: [`${sk}/tdd/SKILL.md`, `${sk}/zombie-skill/SKILL.md`],
          onDemandDocPaths: [],
        },
      });
      tc('tool_call_started', 'tc_1', {
        toolName: 'Read',
        input: { file_path: `${sk}/tdd/SKILL.md` },
      });
      tc('tool_call_finished', 'tc_1', { toolName: 'Read', isError: false });
      tc('tool_call_updated', 'tc_2', {
        toolName: 'Read',
        input: { path: `${sk}/zombie-skill/SKILL.md` },
      });
      tc('tool_call_finished', 'tc_2', { isError: true });
      assert.deepEqual(svc.getPromptTelemetry('ws_les').zombieSkillNames, ['zombie-skill']);

      store.repos.eventsLog.append({
        event_type: 'plan.adversarial_review_rejected',
        workspace_id: 'ws_les',
        created_at: t3,
        payload: {
          planId: 'pl_1',
          round: 1,
          blockers: [
            { category: 'runtime_timer', file: 'src/x.ts', line: 1, narrowFix: 'Remove .unref()' },
          ],
        },
      });
      clockMs += 100;
      eventBus.publish({
        event_type: 'plan.merged',
        workspace_id: 'ws_les',
        created_at: t3,
        payload: { planId: 'pl_1' },
      });
      await new Promise((res) => setTimeout(res, 60));
      assert.ok(svc.listLessons('ws_les').lessons.some((l) => l.patternKey === 'unref_timer'));
    } finally {
      svc.dispose();
      void eventBus.close();
      store.close();
    }
  });
});
