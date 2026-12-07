import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { Runtime } from '../src/runtime.js';
import type { MockScript } from '../src/providers/mock.js';
import { EvolutionError } from '../src/modules/evolution.js';
import { cloneTaskForSeed } from '../src/modules/seedClone.js';
import {
  makeHarness, sampleSpec, registerAndRelease, validInput, validOutput,
  registerL3Tool, approvalSpec, type Harness,
} from './helpers.js';

// TASK-385 第九十五批：approval / capabilityRegistry / evolution / memory / seedClone / stateManager C 类加固。
// 基线（main @ fd4efc1）coverage-final.json 零计数路径 → 本文件用例映射：
//   approval.ts:120 if           → #1  已裁决（快照已删）审批请求的详情（无快照 → argsDigest=null）
//   approval.ts:133 cond         → #1  同上（snapshot=null 臂）
//   capabilityRegistry.ts:210 bin → #2  confirm 省略 by（UPDATE decidedBy 默认 cli）
//   capabilityRegistry.ts:211 bin → #2  同上（审计 who 默认 cli）
//   capabilityRegistry.ts:349 if  → #3  统计窗口内 callKind=tool 的 policy_denied 事件（非 executed / attempt_failed → 跳过）
//   evolution.ts:87 binary        → #4  evolutionPolicy 缺 failureThreshold（默认阈值 3）
//   evolution.ts:160 binary ×2    → #5  confirm 不传 proposedChange 且行值为 NULL（→ null）
//   evolution.ts:197 cond         → #6  已裁决候选再次裁决，decidedBy 为空串（who='' 退化输入，见用例注释）
//   memory.ts:64 binary           → #7  onSucceeded 的 output 为 undefined（原文按 null 序列化）
//   memory.ts:187 cond            → #8  list(agentId) 带 agentId 调用（按 agent 过滤）
//   seedClone.ts:88 cond          → #9  failure_record.traceRef 为 NULL 的克隆（typeof null !== 'string' → traceRef=null）
//   seedClone.ts:93 cond          → #9  同上（traceRef===null 臂 → 克隆行保持 NULL）
//   stateManager.ts:41 if         → #10 trace JSONL 缺失的任务触发索引重建（文件不存在 → fileCount=0）
// 未闭合（本文件不含用例）：无。
// 连带闭合（非目标）：seedClone.ts:93 binary 左臂（idMap.get 命中 → 重指克隆事件，#9 对照段）、
//   stateManager.ts:52 if 假臂（fileCount=0 的重建块）。

function dbOf(rt: Runtime): Database.Database {
  return (rt as unknown as { db: Database.Database }).db;
}

const validJson = JSON.stringify(validOutput());

async function driveToPaused(h: Harness, agentId: string): Promise<{ taskId: string; requestId: string }> {
  registerL3Tool(h);
  registerAndRelease(h.rt, approvalSpec(agentId));
  const taskId = h.rt.tasks.createTask(agentId, validInput, 't');
  const row = await h.rt.tasks.runTask(taskId);
  expect(row.status).toBe('paused');
  return { taskId, requestId: h.rt.approvals.pendingForTask(taskId)!.requestId };
}

describe('TASK-385 approval.show：快照已删的已裁决请求', () => {
  it('#1 deny 后查询详情 → snapshot=null、argsDigest=null，binding 仍给出', async () => {
    const h = makeHarness([{ kind: 'tool_use', calls: [{ id: 'a1', toolId: 'l3-op', args: { target: 'prod-db' } }] }]);
    const { taskId, requestId } = await driveToPaused(h, 'ap-show');
    const before = h.rt.approvals.show(requestId) as { argsDigest: string | null; snapshot: unknown; binding: unknown };
    expect(before.argsDigest).toMatch(/^[0-9a-f]{16}$/);
    expect(before.snapshot).toMatchObject({ contextBytes: expect.any(Number) });
    h.rt.approvals.deny(requestId, 'human', '不该动生产库');
    const after = h.rt.approvals.show(requestId) as { request: { decision: string }; argsDigest: string | null; snapshot: unknown; binding: { agentVersionId: string; contentHash: string; snapshotBytes: number } };
    expect(after.request.decision).toBe('denied');
    expect(after.argsDigest).toBeNull();
    expect(after.snapshot).toBeNull();
    expect(after.binding.agentVersionId).toBe(h.rt.tasks.getTask(taskId).agentVersionId);
    expect(after.binding.contentHash).toBe(h.rt.registry.getVersion(after.binding.agentVersionId)!.contentHash);
    expect(after.binding.snapshotBytes).toBe(h.rt.registry.getVersion(after.binding.agentVersionId)!.specSnapshot.length);
  });
});

describe('TASK-385 capabilityRegistry：confirm 缺省 by 与 R2 扫描的非终局事件', () => {
  it('#2 confirm 省略 by → decidedBy 落 cli，capability_decided 审计 who=cli', () => {
    const h = makeHarness([]);
    const versionId = registerAndRelease(h.rt, sampleSpec({ agentId: 'cap-by' }));
    const taskId = h.rt.tasks.createTask('cap-by', validInput, 't');
    const recordId = h.rt.failures.record({
      taskId, agentId: 'cap-by', agentVersionId: versionId, attemptNo: 1, failureClass: 'Model', subClass: 'schema_violation',
      message: '演示失败', expectedVsActual: { expected: 'ok', actual: 'x' },
    });
    const row = h.rt.capabilities.add({ agentId: 'cap-by', kind: 'limitation', statement: '输出常违反契约', evidence: [`failure:${recordId}`], by: 'tester' });
    const active = h.rt.capabilities.confirm(row.capabilityId);
    expect(active.status).toBe('active');
    expect(active.decidedBy).toBe('cli');
    const audits = dbOf(h.rt).prepare(`SELECT who, payload FROM audit_events WHERE eventType = 'capability_decided'`).all() as { who: string; payload: string }[];
    expect(audits).toHaveLength(1);
    expect(audits[0].who).toBe('cli');
    expect(JSON.parse(audits[0].payload)).toMatchObject({ decision: 'confirm', agentId: 'cap-by', kind: 'limitation', origin: 'manual' });
  });

  it('#3 窗口内含 policy_denied（callKind=tool）→ R2 扫描跳过该事件，不产生 limitation 候选', async () => {
    // 模型调用未在 Spec 声明的已登记工具 → 闸门 not_declared_in_spec（trace 记 policy_denied，callKind=tool）
    const h = makeHarness([
      { kind: 'tool_use', calls: [{ id: 'c1', toolId: 'note-append', args: { note: 'x' } }] },
      { kind: 'text', text: validJson },
    ]);
    registerAndRelease(h.rt, sampleSpec({ agentId: 'cap-r2' }));
    const taskId = h.rt.tasks.createTask('cap-r2', validInput, 't');
    expect((await h.rt.tasks.runTask(taskId)).status).toBe('succeeded');
    const toolEvents = h.rt.trace.readEvents(taskId).filter((e) => e.callKind === 'tool').map((e) => e.eventType);
    expect(toolEvents).toEqual(['tool_call_requested', 'policy_denied']); // 无 executed / attempt_failed
    expect(h.rt.capabilities.recomputeDerived()).toEqual([]);
    expect(dbOf(h.rt).prepare('SELECT COUNT(*) AS c FROM capability_registry').get()).toEqual({ c: 0 });
  });
});

describe('TASK-385 evolution：默认阈值与 confirm 回填', () => {
  const failing = JSON.stringify({ broken: true });
  /** n 个契约失败任务的 Mock 脚本（每任务 3 attempts 均返回非契约输出） */
  function failingScript(tasks: number): MockScript {
    return Array.from({ length: tasks }, () => [
      { kind: 'text' as const, text: failing }, { kind: 'text' as const, text: failing }, { kind: 'text' as const, text: failing },
    ]).flat();
  }
  async function runFailingTask(h: Harness, agentId: string): Promise<void> {
    const taskId = h.rt.tasks.createTask(agentId, validInput, 't');
    expect((await h.rt.tasks.runTask(taskId)).status).toBe('failed');
  }

  it('#4 evolutionPolicy 缺 failureThreshold → 默认阈值 3（2 任务不触发，第 3 任务触发）', async () => {
    const h = makeHarness(failingScript(3));
    registerAndRelease(h.rt, sampleSpec({ agentId: 'ev-th', extraTop: { evolutionPolicy: { allowed: true } } }));
    const policies = (agentId: string) => h.rt.registry.evolutionPolicyOf(agentId);
    await runFailingTask(h, 'ev-th');
    await runFailingTask(h, 'ev-th');
    expect(h.rt.evolutions.aggregateRepeatedFailures(policies)).toEqual([]); // 2 < 默认 3
    await runFailingTask(h, 'ev-th');
    const created = h.rt.evolutions.aggregateRepeatedFailures(policies);
    expect(created).toHaveLength(1); // 第 3 个任务达默认阈值
    expect(h.rt.evolutions.get(created[0])).toMatchObject({ agentId: 'ev-th', trigger: 'repeated_failure', status: 'open', proposedChange: null });
  });

  it('#5 confirm 不传 proposedChange（行值 NULL）→ proposedChange 保持 NULL，status=confirmed', async () => {
    const h = makeHarness(failingScript(3));
    registerAndRelease(h.rt, sampleSpec({ agentId: 'ev-pc', extraTop: { evolutionPolicy: { allowed: true, failureThreshold: 3, guardrails: { requireReviewed: true } } } }));
    for (let i = 0; i < 3; i++) await runFailingTask(h, 'ev-pc');
    const [candidateId] = h.rt.evolutions.aggregateRepeatedFailures((id) => h.rt.registry.evolutionPolicyOf(id));
    const confirmed = h.rt.evolutions.confirm(candidateId, 'human');
    expect(confirmed.status).toBe('confirmed');
    expect(confirmed.proposedChange).toBeNull();
    expect(confirmed.decidedBy).toBe('human');
    expect(confirmed.decidedAt).not.toBeNull();
  });

  it('#6 已裁决候选再次裁决 → already_decided 文案省略 decidedBy（who 为空串的退化输入）', async () => {
    // 说明：confirm / dismiss 均把 who 原样落 decidedBy；类型上 who:string 不排斥空串，故 decidedBy 为假值
    // 经公开 API 可达的仅有空串一途（NULL 须直改库）。此为退化输入闭合，保护力有限——见交付评论标注。
    const h = makeHarness(failingScript(3));
    registerAndRelease(h.rt, sampleSpec({ agentId: 'ev-by', extraTop: { evolutionPolicy: { allowed: true, failureThreshold: 3 } } }));
    for (let i = 0; i < 3; i++) await runFailingTask(h, 'ev-by');
    const [candidateId] = h.rt.evolutions.aggregateRepeatedFailures((id) => h.rt.registry.evolutionPolicyOf(id));
    h.rt.evolutions.confirm(candidateId, '');
    expect(h.rt.evolutions.get(candidateId)!.decidedBy).toBe('');
    let caught: unknown;
    try {
      h.rt.evolutions.confirm(candidateId, 'human');
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(EvolutionError);
    expect((caught as Error).message).toBe('候选已裁决（status=confirmed）');
    // 对照：非空 decidedBy → 文案带「 by <who>」
    const h2 = makeHarness(failingScript(3));
    registerAndRelease(h2.rt, sampleSpec({ agentId: 'ev-by', extraTop: { evolutionPolicy: { allowed: true, failureThreshold: 3 } } }));
    for (let i = 0; i < 3; i++) await runFailingTask(h2, 'ev-by');
    const [c2] = h2.rt.evolutions.aggregateRepeatedFailures((id) => h2.rt.registry.evolutionPolicyOf(id));
    h2.rt.evolutions.dismiss(c2, 'human');
    expect(() => h2.rt.evolutions.dismiss(c2, 'human')).toThrowError(/^候选已裁决（status=dismissed by human）/);
  });
});

describe('TASK-385 memory：output=undefined 与按 agent 列表', () => {
  it('#7/#8 onSucceeded 的 output 为 undefined → 原文按 null 序列化入记忆；list(agentId) 仅返回该 agent', async () => {
    const h = makeHarness([]);
    const versionId = registerAndRelease(h.rt, sampleSpec({ agentId: 'mm-undef' }));
    const taskId = h.rt.tasks.createTask('mm-undef', validInput, 't');
    const specContentHash = h.rt.tasks.getTask(taskId).specContentHash;
    const ids = h.rt.memories.onSucceeded({ taskId, agentId: 'mm-undef', agentVersionId: versionId, specContentHash }, undefined, { type: 'persistent' });
    expect(ids).toHaveLength(1);
    const all = h.rt.memories.list();
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ memoryId: ids[0], agentId: 'mm-undef', taskId, kind: 'episodic', content: 'null' });
    expect(h.rt.memories.list('mm-undef').map((m) => m.memoryId)).toEqual(ids);
    expect(h.rt.memories.list('other-agent')).toEqual([]);
    // 对照：output=null 与 undefined 同一去重键（sha256("null")）→ 同 agent 不重复建条
    const t2 = h.rt.tasks.createTask('mm-undef', validInput, 't2');
    const base2 = { taskId: t2, agentId: 'mm-undef', agentVersionId: versionId, specContentHash: h.rt.tasks.getTask(t2).specContentHash };
    expect(h.rt.memories.onSucceeded(base2, null, { type: 'persistent' })).toEqual([ids[0]]); // 独立印证：evidenceCount+1
    expect(h.rt.memories.list('mm-undef')).toHaveLength(1);
    expect(h.rt.memories.get(ids[0])!.evidenceCount).toBe(2); // 首写计 1 + 独立印证 +1
  });
});

describe('TASK-385 seedClone / stateManager：traceRef 为 NULL 的克隆与缺失 JSONL 的对账', () => {
  it('#9 源 failure_record.traceRef 为 NULL → 克隆行保持 NULL（不查映射）', async () => {
    const h = makeHarness([{ kind: 'text', text: validJson }]);
    const versionId = registerAndRelease(h.rt, sampleSpec({ agentId: 'seed-null' }));
    const taskId = h.rt.tasks.createTask('seed-null', validInput, 't');
    await h.rt.tasks.runTask(taskId);
    h.rt.failures.record({ taskId, agentId: 'seed-null', agentVersionId: versionId, attemptNo: 0, failureClass: 'Runtime', subClass: 'internal_error', message: '无 traceRef 的记录', expectedVsActual: {} });
    const src = dbOf(h.rt).prepare('SELECT traceRef FROM failure_record WHERE taskId = ?').all(taskId) as { traceRef: string | null }[];
    expect(src).toEqual([{ traceRef: null }]);
    const result = cloneTaskForSeed({ db: dbOf(h.rt), tracesDir: h.rt.tracesDir }, taskId);
    expect(result.failureCount).toBe(1);
    const cloned = dbOf(h.rt).prepare('SELECT traceRef FROM failure_record WHERE taskId = ?').all(result.taskId) as { traceRef: string | null }[];
    expect(cloned).toEqual([{ traceRef: null }]);
    // 对照：带 traceRef 的记录重指克隆事件
    const ev = h.rt.trace.readEvents(taskId)[0];
    h.rt.failures.record({ taskId, agentId: 'seed-null', agentVersionId: versionId, attemptNo: 0, failureClass: 'Runtime', subClass: 'internal_error', message: '有 traceRef', expectedVsActual: {}, traceRef: ev.eventId });
    const r2 = cloneTaskForSeed({ db: dbOf(h.rt), tracesDir: h.rt.tracesDir }, taskId);
    const cloned2 = dbOf(h.rt).prepare('SELECT traceRef FROM failure_record WHERE taskId = ? ORDER BY rowid').all(r2.taskId) as { traceRef: string | null }[];
    const newFirst = (JSON.parse(readFileSync(path.join(h.rt.tracesDir, `${r2.taskId}.jsonl`), 'utf8').split('\n')[0]) as { eventId: string }).eventId;
    expect(cloned2[1].traceRef).toBe(newFirst);
    expect(newFirst).not.toBe(ev.eventId);
  });

  it('#10 trace JSONL 缺失的任务 → recover 以 fileCount=0 对账，清空该任务索引行', async () => {
    const h = makeHarness([{ kind: 'text', text: validJson }]);
    registerAndRelease(h.rt, sampleSpec({ agentId: 'rec-nofile' }));
    const taskId = h.rt.tasks.createTask('rec-nofile', validInput, 't');
    expect((await h.rt.tasks.runTask(taskId)).status).toBe('succeeded');
    const file = h.rt.tracesDir + path.sep + `${taskId}.jsonl`;
    expect(existsSync(file)).toBe(true);
    const indexed = () => (dbOf(h.rt).prepare('SELECT COUNT(*) AS c FROM trace_index WHERE taskId = ?').get(taskId) as { c: number }).c;
    expect(indexed()).toBeGreaterThan(0);
    expect(h.rt.state.recover().reconciledTasks).toEqual([]); // 一致：不重建
    rmSync(file); // 环境故障：JSONL 丢失（文件系统层，非库层）
    const report = h.rt.state.recover();
    expect(report.reconciledTasks).toEqual([taskId]);
    expect(indexed()).toBe(0);
    expect(report.crashMarkedTasks).toEqual([]);
    // 幂等：再次 recover 时索引 0 行 = 文件 0 行 → 一致，不再列入重建
    expect(h.rt.state.recover().reconciledTasks).toEqual([]);
  });
});
