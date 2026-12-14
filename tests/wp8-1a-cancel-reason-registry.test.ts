import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { makeHarness, registerAndRelease, sampleSpec, validInput, registerL3Tool, approvalSpec } from './helpers.js';

// 第八阶段批次 8-1a（设计 V0.3 N-P3-③ / §4.3.3 / 附录 C；TASK-424）：
//   ① CancelReason 增补 'internal_cleanup'（章程变更登记随 PR 正文）：回合落库失败 / spawn 失败时对刚建任务的内部清理，区别于用户 abort；
//   ② Registry.listReleasedAgents()（只读：agent JOIN agent_version WHERE status = 'released'）——8A 对话 Agent 选择器候选。

describe('WP8-1A CancelReason 增补 internal_cleanup 与 cancel(opts.reason)', () => {
  it('封闭集：CancelReason 含 internal_cleanup（src/types.ts 章程登记）', () => {
    const src = readFileSync(path.resolve(__dirname, '..', 'src', 'types.ts'), 'utf8');
    const line = src.split('\n').find((l) => l.startsWith('export type CancelReason'))!;
    expect(line).toContain("'internal_cleanup'");
    expect(line).toContain("'superseded'");
  });

  it('Queued 任务内部清理：cancel(id, who, { force: true, reason: internal_cleanup }) → 立即 Cancelled，库内原因与 Trace 载荷一致，mode = abort', async () => {
    const h = makeHarness();
    registerAndRelease(h.rt, sampleSpec({ agentId: 'ic-a' }));
    const taskId = h.rt.tasks.createTask('ic-a', validInput, 't');

    const result = h.rt.tasks.cancel(taskId, 'portal', { force: true, reason: 'internal_cleanup' });

    expect(result).toEqual({ taskId, mode: 'abort', note: 'Queued→Cancelled 立即生效' });
    const row = h.rt.tasks.getTask(taskId);
    expect(row.status).toBe('cancelled');
    expect(row.cancelReason).toBe('internal_cleanup');
    const events = h.rt.trace.readEvents(taskId);
    expect(events.at(-1)).toMatchObject({ eventType: 'task_cancelled', cancelReason: 'internal_cleanup', mode: 'abort' });
  });

  it('Paused 任务内部清理：pending 审批置 superseded + 删快照 + 原因 internal_cleanup', async () => {
    const h = makeHarness([{ kind: 'tool_use', calls: [{ id: 'c1', toolId: 'l3-op', args: { target: 'x' } }] }]);
    registerL3Tool(h);
    registerAndRelease(h.rt, approvalSpec('ic-p'));
    const taskId = h.rt.tasks.createTask('ic-p', validInput, 't');
    expect((await h.rt.tasks.runTask(taskId)).status).toBe('paused');
    const requestId = h.rt.approvals.pendingForTask(taskId)!.requestId;

    h.rt.tasks.cancel(taskId, 'portal', { force: true, reason: 'internal_cleanup' });

    expect(h.rt.tasks.getTask(taskId)).toMatchObject({ status: 'cancelled', cancelReason: 'internal_cleanup' });
    expect(h.rt.approvals.getRequest(requestId)!.decision).toBe('superseded');
    expect(h.rt.approvals.getSnapshot(taskId)).toBeNull();
  });

  it('reason 缺省行为不变：graceful → user；force → abort（Queued 两态逐一）', () => {
    const h = makeHarness();
    registerAndRelease(h.rt, sampleSpec({ agentId: 'ic-d' }));
    const graceful = h.rt.tasks.createTask('ic-d', validInput, 't');
    const forced = h.rt.tasks.createTask('ic-d', validInput, 't');
    expect(h.rt.tasks.cancel(graceful, 'human')).toMatchObject({ mode: 'graceful' });
    expect(h.rt.tasks.cancel(forced, 'human', { force: true })).toMatchObject({ mode: 'abort' });
    expect(h.rt.tasks.getTask(graceful).cancelReason).toBe('user');
    expect(h.rt.tasks.getTask(forced).cancelReason).toBe('abort');
  });
});

describe('WP8-1A Registry.listReleasedAgents()（只读）', () => {
  it('仅列「当前指针指向 Released 版本」的 Agent，每 Agent 一行（当前指针版本），按 agentId 升序；仅注册未发布 / 发布未移指针者不列；只读零写入', () => {
    const h = makeHarness();
    const deps = {
      getTool: (id: string) => {
        const t = h.rt.registry.getTool(id);
        return t ? { toolId: t.toolId, riskLevel: t.riskLevel, status: t.status, implVersion: t.implVersion, controlledFieldsSchema: t.controlledFieldsSchema } : null;
      },
      modelWhitelist: h.rt.gateway.modelWhitelist,
    };
    const reg = (agentId: string, extra: { modelPolicy?: Record<string, unknown> } = {}) => h.rt.registry.registerSpec(sampleSpec({ agentId, ...extra }), 't', deps);
    const zeta = reg('zeta'); // 首次发布移指针；二次发布（内容变化）移指针到 v2——旧 Released 版本不重复出行
    h.rt.registry.release('zeta', zeta, 't');
    const zetaV2 = reg('zeta', { modelPolicy: { maxModelCalls: 11 } });
    h.rt.registry.release('zeta', zetaV2, 't');
    const alpha = reg('alpha');
    h.rt.registry.release('alpha', alpha, 't');
    reg('draft-only'); // 仅注册未发布
    const noPointer = reg('no-pointer');
    h.rt.registry.release('no-pointer', noPointer, 't', { noPointer: true }); // 发布但从未移指针

    const auditBefore = dbCount(h, 'audit_events');
    const traceBefore = dbCount(h, 'trace_index');
    const agents = h.rt.registry.listReleasedAgents();
    expect(agents).toEqual([
      { agentId: 'alpha', versionId: alpha, version: 1 },
      { agentId: 'zeta', versionId: zetaV2, version: 2 },
    ]);
    expect(dbCount(h, 'audit_events')).toBe(auditBefore); // 只读：零审计 / Trace 写入
    expect(dbCount(h, 'trace_index')).toBe(traceBefore);
    expect(dbCount(h, 'task_record')).toBe(0);
  });

  it('空库 → []', () => {
    const h = makeHarness();
    expect(h.rt.registry.listReleasedAgents()).toEqual([]);
  });
});

function dbCount(h: ReturnType<typeof makeHarness>, table: string): number {
  return ((h.rt as unknown as { db: import('better-sqlite3').Database }).db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number }).c;
}
