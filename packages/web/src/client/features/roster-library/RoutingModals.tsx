import type {
  RoutingCompilationPreview,
  TaskRoutingGroup,
  TaskRoutingGroupRevision,
  TaskRoutingReceipt,
} from '@agent-delegate/contracts';
import { Check, Play, RotateCcw, Sparkles } from 'lucide-react';
import type { ReactElement } from 'react';
import { formatRelativeTime } from '../../shared/lib/format-time.js';
import { Button, Modal } from '../../shared/ui/index.js';
import {
  DRY_RUN_SAMPLES,
  NL_EXAMPLE_PROMPTS,
  REVISION_SOURCE_LABELS,
} from './routing-group-helpers.js';
import { TaskRoutingReceiptBar } from './TaskRoutingReceipt.js';

interface RoutingModalsProps {
  readonly group: TaskRoutingGroup;
  readonly nlModalOpen: boolean;
  readonly onCloseNlModal: () => void;
  readonly nlInstruction: string;
  readonly onChangeNlInstruction: (text: string) => void;
  readonly nlCompiling: boolean;
  readonly nlApplying: boolean;
  readonly nlPreview: RoutingCompilationPreview | null;
  readonly onClearNlPreview: () => void;
  readonly nlError: string | null;
  readonly magpieGroups: readonly string[];
  readonly onCompileNl: (importMagpieGroupId?: string) => void;
  readonly onApplyNlPreview: () => void;

  readonly historyModalOpen: boolean;
  readonly onCloseHistoryModal: () => void;
  readonly historyLoading: boolean;
  readonly revisions: readonly TaskRoutingGroupRevision[];
  readonly currentRevision: number;
  readonly rollingBackRev: number | null;
  readonly onRollback: (rev: number) => void;

  readonly dryRunModalOpen: boolean;
  readonly onCloseDryRunModal: () => void;
  readonly dryRunPrompt: string;
  readonly onChangeDryRunPrompt: (text: string) => void;
  readonly dryRunning: boolean;
  readonly dryRunReceipt: TaskRoutingReceipt | null;
  readonly onDryRun: (promptToTest?: string) => void;
}

export function RoutingModals({
  group,
  nlModalOpen,
  onCloseNlModal,
  nlInstruction,
  onChangeNlInstruction,
  nlCompiling,
  nlApplying,
  nlPreview,
  onClearNlPreview,
  nlError,
  magpieGroups,
  onCompileNl,
  onApplyNlPreview,
  historyModalOpen,
  onCloseHistoryModal,
  historyLoading,
  revisions,
  currentRevision,
  rollingBackRev,
  onRollback,
  dryRunModalOpen,
  onCloseDryRunModal,
  dryRunPrompt,
  onChangeDryRunPrompt,
  dryRunning,
  dryRunReceipt,
  onDryRun,
}: RoutingModalsProps): ReactElement {
  return (
    <>
      <Modal
        open={nlModalOpen}
        onClose={onCloseNlModal}
        title="智能修改派工路由组"
        subtitle="用自然语言描述你的派工规则，系统会自动识别并补全缺失的专职角色与结构化规则，确认后一键生效。"
        maxWidth={680}
        footer={
          <div className="flex-row">
            <Button variant="ghost" onClick={onCloseNlModal}>
              取消
            </Button>
            {nlPreview === null ? (
              <Button
                variant="primary"
                loading={nlCompiling}
                disabled={nlCompiling || nlInstruction.trim().length === 0}
                data-act="routing-nl-compile"
                onClick={() => onCompileNl()}
              >
                <Sparkles size={14} strokeWidth={1.5} />
                <span>生成变更预览</span>
              </Button>
            ) : (
              <>
                <Button variant="ghost" onClick={onClearNlPreview} disabled={nlApplying}>
                  重新输入
                </Button>
                <Button
                  variant="primary"
                  loading={nlApplying}
                  data-act="routing-nl-apply"
                  onClick={onApplyNlPreview}
                >
                  <Check size={14} strokeWidth={1.6} />
                  <span>
                    应用修改（新建 {nlPreview.proposedRolesToCreate.length} 角色 ·{' '}
                    {nlPreview.proposedRules.length} 条规则）
                  </span>
                </Button>
              </>
            )}
          </div>
        }
      >
        <div className="quick-role-form">
          {nlError !== null ? (
            <div className="form-error" role="alert">
              {nlError}
            </div>
          ) : null}

          <div className="quick-role-field">
            <label htmlFor="routing-nl-input">自然语言派工需求</label>
            <textarea
              id="routing-nl-input"
              className="textarea"
              rows={4}
              placeholder="例如：方案设计、方案审核、代码审核等高难度任务交给 gpt 系列的模型执行，前端页面开发等交给 antigravity 执行，简单的任务开发可以交给 pi agent 中的普通大模型"
              value={nlInstruction}
              onChange={(e) => onChangeNlInstruction(e.target.value)}
            />
          </div>

          <div className="quick-role-field">
            <label>快捷示例句式（点击填入）</label>
            <div className="routing-chip-wrap">
              {NL_EXAMPLE_PROMPTS.map((sample, idx) => (
                <Button
                  key={idx}
                  size="sm"
                  variant="ghost"
                  onClick={() => onChangeNlInstruction(sample)}
                >
                  <span>
                    {idx === 0
                      ? '高难 GPT + 前端 Antigravity + 简单 Pi'
                      : idx === 1
                        ? 'GPT 审核 + Claude 后端 + Pi 快修'
                        : '关闭自动审核'}
                  </span>
                </Button>
              ))}
              {magpieGroups.map((gid) => (
                <Button key={gid} size="sm" variant="secondary" onClick={() => onCompileNl(gid)}>
                  <span>导入本机 Magpie ({gid})</span>
                </Button>
              ))}
            </div>
          </div>

          {nlPreview !== null ? (
            <div className="routing-nl-preview" data-testid="routing-nl-preview">
              <strong>即将应用的变更预览（共 {nlPreview.diffSummary.length} 项）</strong>
              <ul className="routing-nl-diff-list">
                {nlPreview.diffSummary.map((line, i) => (
                  <li key={i}>{line}</li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      </Modal>

      <Modal
        open={historyModalOpen}
        onClose={onCloseHistoryModal}
        title="路由组修订历史"
        subtitle="每次手动保存、智能修改或应用推荐团队都会记录快照，支持一键回滚到任意版本。"
        maxWidth={620}
      >
        {historyLoading ? (
          <div className="routing-hint-bar">正在读取修订历史…</div>
        ) : revisions.length === 0 ? (
          <div className="routing-hint-bar">
            这里会出现每次保存与智能修改的版本记录。先保存当前路由组配置后，即可随时对比和回滚历史版本。
          </div>
        ) : (
          <div className="routing-rev-list">
            {revisions.map((rev) => (
              <div key={rev.id} className="routing-rev-row">
                <div className="routing-pool-info">
                  <span className="routing-pool-name">
                    版本 #{rev.revision} · {REVISION_SOURCE_LABELS[rev.source] ?? rev.source}
                  </span>
                  <span className="routing-pool-meta">
                    {rev.summary || rev.snapshot.name} · {rev.snapshot.rules.length} 条规则 ·{' '}
                    {formatRelativeTime(rev.createdAt)}
                  </span>
                </div>
                <Button
                  size="sm"
                  variant="secondary"
                  loading={rollingBackRev === rev.revision}
                  disabled={rev.revision === currentRevision || rollingBackRev !== null}
                  onClick={() => onRollback(rev.revision)}
                >
                  <RotateCcw size={13} strokeWidth={1.5} />
                  <span>{rev.revision === currentRevision ? '当前版本' : '回滚至此版本'}</span>
                </Button>
              </div>
            ))}
          </div>
        )}
      </Modal>

      <Modal
        open={dryRunModalOpen}
        onClose={onCloseDryRunModal}
        title="试算任务派工路径"
        subtitle="输入任意真实任务指令，立即预览分诊结果、命中的规则行与最终执行角色模型。"
        maxWidth={640}
        footer={
          <div className="flex-row">
            <Button variant="ghost" onClick={onCloseDryRunModal}>
              关闭
            </Button>
            <Button
              variant="primary"
              loading={dryRunning}
              disabled={dryRunning || dryRunPrompt.trim().length === 0}
              data-act="routing-dry-run-submit"
              onClick={() => onDryRun()}
            >
              <Play size={14} strokeWidth={1.5} />
              <span>立即试算</span>
            </Button>
          </div>
        }
      >
        <div className="quick-role-form">
          <div className="routing-chip-wrap">
            {DRY_RUN_SAMPLES.map((s) => (
              <Button key={s.label} size="sm" variant="ghost" onClick={() => onDryRun(s.prompt)}>
                <span>{s.label}</span>
              </Button>
            ))}
          </div>
          <textarea
            id="routing-dry-run-input"
            className="textarea"
            rows={3}
            placeholder="输入一句任务需求（例如：把 README 里的端口号示例改成 4310）"
            value={dryRunPrompt}
            onChange={(e) => onChangeDryRunPrompt(e.target.value)}
          />
          {dryRunReceipt !== null ? (
            <TaskRoutingReceiptBar
              receipt={dryRunReceipt}
              group={group}
              turnStatus="dryrun"
              hidePinAction
              onEditRules={onCloseDryRunModal}
            />
          ) : null}
        </div>
      </Modal>
    </>
  );
}
