import {
  type PlanProposalRejectedMetadata,
  formatAllowPathOverlaps,
} from '@agent-delegate/contracts';
import { AlertTriangle, GitMerge, Link2, Minimize2 } from 'lucide-react';
import { type ReactElement, useRef, useState } from 'react';
import { Badge, Button } from '../../shared/ui/index.js';

/**
 * M5 ①「提案被拦」卡（07 §6 失败态：两个子任务改同一文件 → 计划期拦，不能不管）。
 *
 * 数据来源：持久化的 `senderType:'system'` 消息（`metadata.planProposalRejected`）——
 * 重载不丢；正文不渲染（07 P5：内部文本不上屏），冲突对文案与 daemon 同源
 * （`formatAllowPathOverlaps`）。
 *
 * 三个动作（07 §6：合并 / 串行化 / 缩小允许路径）**不直接改 DAG / allowPaths**，
 * 而是把一条指令发给规划者 agent，让它重新出计划——如实说明，不承诺「点一下就修好」。
 */
export interface PlanProposalRejectedCardProps {
  readonly rejected: PlanProposalRejectedMetadata;
  /** 这张卡之后已经有新的计划提案：降级为历史记录（不假装还需要你处理）。 */
  readonly superseded: boolean;
  readonly onSendInstruction: (instruction: string) => Promise<void>;
}

type ActionId = 'merge' | 'serialize' | 'narrow';

interface ActionSpec {
  readonly id: ActionId;
  readonly label: string;
  readonly hint: string;
  readonly instruction: (pairsText: string) => string;
  readonly Icon: typeof GitMerge;
}

const ACTIONS: readonly ActionSpec[] = [
  {
    id: 'merge',
    label: '合并',
    hint: '让它们合成一个子任务，由同一个执行者完成',
    instruction: (pairs) =>
      `把互相重叠的子任务合并成一个子任务（同一个执行者完成），重新出计划。冲突：${pairs}`,
    Icon: GitMerge,
  },
  {
    id: 'serialize',
    label: '串行化',
    hint: '让后者等前者完成后再开始',
    instruction: (pairs) =>
      `让互相重叠的子任务串行执行（后者等前者完成后再开始，前者没完成就不派工），重新出计划。冲突：${pairs}`,
    Icon: Link2,
  },
  {
    id: 'narrow',
    label: '缩小允许路径',
    hint: '各自只碰自己那份文件，不再交叠',
    instruction: (pairs) =>
      `把互相重叠的子任务的允许路径缩小到互不重叠（各自只碰自己那份文件），重新出计划。冲突：${pairs}`,
    Icon: Minimize2,
  },
];

export function PlanProposalRejectedCard({
  rejected,
  superseded,
  onSendInstruction,
}: PlanProposalRejectedCardProps): ReactElement {
  const pendingRef = useRef(false);
  const [pending, setPending] = useState<ActionId | null>(null);
  const [sentAction, setSentAction] = useState<ActionId | null>(null);
  const [error, setError] = useState<string | null>(null);

  const pairsText = formatAllowPathOverlaps(rejected.overlaps);

  const run = async (action: ActionSpec): Promise<void> => {
    if (pendingRef.current || pending !== null) {
      return;
    }
    pendingRef.current = true;
    setPending(action.id);
    setError(null);
    try {
      await onSendInstruction(action.instruction(pairsText));
      setSentAction(action.id);
    } catch (err) {
      // 回执只说真话：失败就写明失败，不假装已发出。
      setSentAction(null);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      pendingRef.current = false;
      setPending(null);
    }
  };

  return (
    <section className="flat-section proposal-rejected-card" aria-label="提案被拦">
      <div className="flat-section-head">
        <div className="row-sm">
          <AlertTriangle size={15} strokeWidth={1.5} aria-hidden="true" />
          <strong>提案被拦</strong>
          {superseded ? <Badge>历史记录</Badge> : <span className="chip chip--attend">需要你</span>}
        </div>
      </div>

      <div className="proposal-rejected-card__why why">
        <div>
          两个子任务可能同时改同一处，计划在计划期就被拦下，
          {rejected.planStillExists === true
            ? '计划没有改动。'
            : rejected.planStillExists === false
              ? '没有创建。'
              : '计划是否已创建，以线程里的实际状态为准。'}
        </div>
        <ul className="proposal-rejected-card__pairs">
          {rejected.overlaps.map((pair) => (
            <li key={`${pair.subtaskIds[0]}-${pair.subtaskIds[1]}`}>
              {formatAllowPathOverlaps([pair])}
            </li>
          ))}
        </ul>
      </div>

      {superseded ? (
        <div className="secondary text-base">
          已经有新的计划提案，这张卡是历史记录。
        </div>
      ) : (
        <>
          <div className="secondary text-base">
            选一个动作：把指令发给规划者，让它重新出计划。不会直接改计划。
          </div>
          <div className="proposal-rejected-card__actions">
            {ACTIONS.map((action) => {
              const Icon = action.Icon;
              const isPending = pending === action.id;
              const isSent = sentAction === action.id;
              return (
                <Button
                  key={action.id}
                  size="sm"
                  variant={action.id === 'merge' ? 'primary' : 'default'}
                  disabled={pending !== null}
                  onClick={() => {
                    void run(action);
                  }}
                >
                  <Icon size={14} strokeWidth={1.5} aria-hidden="true" />
                  {isPending ? '发送中…' : action.label}
                  <span className="proposal-rejected-card__hint">{action.hint}</span>
                  {isSent ? <span className="proposal-rejected-card__sent">已发送</span> : null}
                </Button>
              );
            })}
          </div>
          {sentAction !== null ? (
            <div className="secondary text-base">
              已把指令发给规划者，等它重新出计划；它仍可能再提一次重叠的提案。
            </div>
          ) : null}
          {error !== null ? (
            <div className="fail-line">指令没有发出去：{error}</div>
          ) : null}
        </>
      )}
    </section>
  );
}
