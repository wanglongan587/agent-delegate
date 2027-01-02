import type { DelegationLedger, DelegationStep } from '../../../ports/delegation.js';
import type { SqliteStoreLike } from '../row-normalizer.js';

export class SqliteDelegationLedger implements DelegationLedger {
  constructor(private readonly store: SqliteStoreLike) {}
  previous(channelId: string, slot: string, attempt: string): DelegationStep | undefined {
    const row = this.store.queryAll<{ payload: string }>(
      'SELECT payload FROM delegation_attempts WHERE channel_id=? AND slot=? AND attempt=?',
      channelId,
      slot,
      attempt,
    )[0];
    return row ? (JSON.parse(row.payload) as DelegationStep) : undefined;
  }
  list(channelId?: string): DelegationStep[] {
    return this.store
      .queryAll<{ payload: string }>(
        'SELECT payload FROM delegation_steps' + (channelId ? ' WHERE channel_id=?' : ''),
        ...(channelId ? [channelId] : []),
      )
      .map((r) => JSON.parse(r.payload) as DelegationStep);
  }
  start(step: DelegationStep) {
    return (
      Number(
        this.store.run(
          'INSERT INTO delegation_steps(slot,channel_id,attempt,revision,payload) VALUES(?,?,?,?,?) ON CONFLICT(slot) DO NOTHING',
          step.slot,
          step.channelId,
          step.attempt,
          step.revision,
          JSON.stringify(step),
        ).changes,
      ) === 1
    );
  }
  advance(step: DelegationStep, patch: Partial<DelegationStep>) {
    const next = {
      ...step,
      ...patch,
      slot: step.slot,
      attempt: step.attempt,
      channelId: step.channelId,
      revision: step.revision + 1,
    };
    const result = this.store.run(
      'UPDATE delegation_steps SET payload=?,revision=? WHERE slot=? AND attempt=? AND revision=?',
      JSON.stringify(next),
      next.revision,
      step.slot,
      step.attempt,
      step.revision,
    );
    if (Number(result.changes) !== 1) return false;
    Object.assign(step, next);
    return true;
  }
  finish(step: DelegationStep) {
    return (
      Number(
        this.store.run(
          'DELETE FROM delegation_steps WHERE slot=? AND attempt=? AND revision=?',
          step.slot,
          step.attempt,
          step.revision,
        ).changes,
      ) === 1
    );
  }
}
