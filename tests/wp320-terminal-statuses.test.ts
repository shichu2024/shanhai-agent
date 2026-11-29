import { describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { TERMINAL_STATUSES, type TaskStatus } from '../src/types.js';
import { DelegationWaitSignal } from '../src/modules/toolExecutor.js';
import { makeHarness } from './helpers.js';

// TASK-325 每日优化第七十批：TERMINAL_STATUSES 契约测试（覆盖率冲满：src/types.ts:13 模块级初始化）。
// 口径：只断言行为语义（集合内容 + has() 判定 + 运行时形态），不以 v8 ignore 绕过；types.ts 本体零改动。
//   ① 集合契约   → 终态集合精确等于 {succeeded, failed, cancelled}（A3 §1 七态中的终态三元；不含 created/queued/running/paused）
//   ② 消费点一致 → runtime/delegation.ts isTerminal（模块私有，经 Delegation.execute 锚定重入路径外部观测）
//                  对七态逐一判定与 TERMINAL_STATUSES.has() 逐项一致

/** A3 §1 状态全集（七态，与 TaskStatus 联合成员一一对应） */
const ALL_STATUSES: readonly TaskStatus[] = ['created', 'queued', 'running', 'paused', 'succeeded', 'failed', 'cancelled'];
const TERMINAL: readonly TaskStatus[] = ['succeeded', 'failed', 'cancelled'];

function dbOf(rt: unknown): Database.Database {
  return (rt as { db: Database.Database }).db;
}

function insertTask(rt: unknown, taskId: string, status: TaskStatus): void {
  dbOf(rt)
    .prepare(`INSERT INTO task_record (taskId, agentId, agentVersionId, specContentHash, input, status, createdAt, traceFile, delegationDepth, parentTaskId) VALUES (?,?,?,?,?,?,?,?,?,?)`)
    .run(taskId, 'wp320-agent', 'v1', 'h1', '{}', status, new Date().toISOString(), `traces/${taskId}.jsonl`, 0, null);
}

describe('TERMINAL_STATUSES 集合契约（src/types.ts:13）', () => {
  it('终态集合精确等于 {succeeded, failed, cancelled}', () => {
    expect([...TERMINAL_STATUSES].sort()).toEqual([...TERMINAL].sort());
    expect(TERMINAL_STATUSES.size).toBe(3);
  });

  it('运行时形态：Set 实例且遍历产出 TaskStatus 成员（ReadonlySet 口径，不做 mutation 断言）', () => {
    expect(TERMINAL_STATUSES).toBeInstanceOf(Set);
    for (const s of TERMINAL_STATUSES) expect(ALL_STATUSES).toContain(s);
  });

  it('has()：各终态 true，非终态（created/queued/running/paused）false', () => {
    for (const s of TERMINAL) expect(TERMINAL_STATUSES.has(s)).toBe(true);
    for (const s of ALL_STATUSES) {
      if (!TERMINAL.includes(s)) expect(TERMINAL_STATUSES.has(s)).toBe(false);
    }
  });
});

describe('消费点语义一致：runtime/delegation.ts isTerminal（锚定重入路径外部观测）', () => {
  it('七态逐一：终态 → 返回终态摘要（isTerminal=true）；非终态 → DelegationWaitSignal（isTerminal=false），与 has() 逐项一致', async () => {
    const h = makeHarness([]);
    const task = { parentTaskId: 'wp320-parent', delegationDepth: 0, isParentCancelRequested: () => false };
    insertTask(h.rt, 'wp320-parent', 'paused'); // 终态分支 summarize → baseOf 需父行存在
    for (const status of ALL_STATUSES) {
      const childId = `wp320-child-${status}`;
      insertTask(h.rt, childId, status);
      let terminalObserved = false;
      try {
        const summary = (await h.rt.delegation.execute({ agentId: 'x', input: null }, task, { callNo: 1, anchorChildTaskId: childId })) as { taskId: string; status: string };
        expect(summary.taskId).toBe(childId);
        expect(summary.status).toBe(status);
        terminalObserved = true;
      } catch (err) {
        expect(err).toBeInstanceOf(DelegationWaitSignal);
        expect((err as DelegationWaitSignal).childTaskId).toBe(childId);
      }
      expect(terminalObserved).toBe(TERMINAL_STATUSES.has(status));
    }
  });
});
