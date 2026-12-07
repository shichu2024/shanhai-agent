import { describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { Runtime } from '../src/runtime.js';
import { TaskManager, TaskCreationRejected } from '../src/modules/taskManager.js';
import { defaultRedactionPolicy } from '../src/modules/redaction.js';
import { sha256Hex } from '../src/hash.js';
import {
  makeHarness, sampleSpec, registerAndRelease, validInput, validOutput,
  registerL3Tool, approvalSpec, type Harness,
} from './helpers.js';

// TASK-385 第九十五批：`modules/taskManager.ts` C 类 branches 加固。
// 基线（main @ fd4efc1）coverage-final.json 零计数路径 → 本文件用例映射：
//   :184 binary ×2 → #1/#2  allowReviewed 下 version 判定链（指针悬空 / 指针目标 Released）
//   :190 binary    → #3      指针不可解析拒绝 + input=null（RejectedRequest inputHash 右臂）
//   :204 binary    → #4      input=null 触发 Input Contract 拒绝（落库前，第二拒绝点）
//   :384 cond      → #5      未接线委托原语的 TaskManager（delegatePrimitive 缺席 → undefined）
//   :385 cond      → #5      同上（delegate && primitive → undefined）
//   :516 binary    → #6      approvalPolicy 缺 timeoutMs（persistPause 默认 24h）
// 未闭合（本文件不含用例）：
//   :218 / :220 / :221 binary —— input=null 须通过 Input Contract 才可落库，而契约顶层强制
//     type:"object"（specValidator 注册校验），null 恒被 :204 拒绝——三处 `input ?? null` 右臂经公开 API 不可达。
//   :286 / :579 binary —— 任务创建时防御性复验（工具悬空引用）保证 spec 工具已登记，且无删除
//     tool_registry 行的公开 API（retire 保留行）——`reg?.implVersion ?? 'unresolved'` 右臂须直改库。

const validJson = JSON.stringify(validOutput());

function dbOf(rt: Runtime): Database.Database {
  return (rt as unknown as { db: Database.Database }).db;
}

function rejectedTargets(h: Harness): { target: string; inputHash: string; rejectReason: string }[] {
  return dbOf(h.rt).prepare(`SELECT target, inputHash, rejectReason FROM audit_events WHERE eventType = 'rejected_request' AND kind = 'task_creation' ORDER BY rowid`)
    .all() as { target: string; inputHash: string; rejectReason: string }[];
}

describe('TASK-385 createTask：allowReviewed 判定链与 input=null 拒绝面', () => {
  it('#1 allowReviewed 且指针悬空 → reviewable 判定链走 version===null，拒绝文案「不可解析或指针悬空」', () => {
    const h = makeHarness([]);
    let caught: unknown;
    try {
      h.rt.tasks.createTask('no-such-agent', validInput, 't', { allowReviewed: true });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(TaskCreationRejected);
    expect((caught as Error).message).toBe('agentId 不可解析或指针悬空：no-such-agent');
    expect(dbOf(h.rt).prepare('SELECT COUNT(*) AS c FROM task_record').get()).toEqual({ c: 0 });
    const [reject] = rejectedTargets(h);
    expect(reject.target).toBe('no-such-agent');
    expect(reject.inputHash).toBe(sha256Hex(JSON.stringify(validInput)));
  });

  it('#2 allowReviewed 且指针目标为 Released → reviewable 判定链求值 status，正常建任务且 assignmentSource=explicit', async () => {
    const h = makeHarness([{ kind: 'text', text: validJson }]);
    registerAndRelease(h.rt, sampleSpec({ agentId: 'rv-ok' }));
    const taskId = h.rt.tasks.createTask('rv-ok', validInput, 't', { allowReviewed: true, allowDraft: false });
    const row = h.rt.tasks.getTask(taskId);
    expect(row.status).toBe('queued'); // Created → Queued（先持久化后继续）
    expect(row.assignmentSource).toBe('explicit'); // 显式测试运行不参与灰度分派
    expect(rejectedTargets(h)).toEqual([]);
    expect((await h.rt.tasks.runTask(taskId)).status).toBe('succeeded');
  });
});

describe('TASK-385 createTask：input=null 的两个落库前拒绝点', () => {
  it('#3 指针不可解析 + input=null → RejectedRequest inputHash = sha256("null")', () => {
    const h = makeHarness([]);
    expect(() => h.rt.tasks.createTask('ghost-agent', null, 't')).toThrow(TaskCreationRejected);
    const [reject] = rejectedTargets(h);
    expect(reject.inputHash).toBe(sha256Hex('null'));
    expect(JSON.parse(reject.rejectReason)).toEqual([{ path: '$', message: 'agentId 不可解析或指针悬空：ghost-agent' }]);
    expect(dbOf(h.rt).prepare('SELECT COUNT(*) AS c FROM task_record').get()).toEqual({ c: 0 });
  });

  it('#4 指针可解析 + input=null → Input Contract 拒绝（落库前，零 TaskRecord / 零 Trace）', () => {
    const h = makeHarness([]);
    registerAndRelease(h.rt, sampleSpec({ agentId: 'null-in' }));
    let caught: unknown;
    try {
      h.rt.tasks.createTask('null-in', null, 't');
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(TaskCreationRejected);
    expect((caught as Error).message).toBe('输入不符 Input Contract（落库前拒绝，A3 §3.1-①）');
    expect((caught as TaskCreationRejected).issues).toEqual([{ path: 'input', message: '期望 type=object，实际 null' }]);
    const [reject] = rejectedTargets(h);
    expect(reject.inputHash).toBe(sha256Hex('null'));
    expect(dbOf(h.rt).prepare('SELECT COUNT(*) AS c FROM task_record').get()).toEqual({ c: 0 });
    expect(h.rt.trace.readEvents('null-in')).toEqual([]);
  });
});

describe('TASK-385 TaskManager：未接线委托原语的组合根', () => {
  it('#5 独立构造 TaskManager（未调用 useDelegate）→ 执行循环以 delegate=undefined 运行至终态', async () => {
    const h = makeHarness([{ kind: 'text', text: validJson }]);
    registerAndRelease(h.rt, sampleSpec({ agentId: 'no-delegate' }));
    const taskId = h.rt.tasks.createTask('no-delegate', validInput, 't');
    // 以同一组运行时组件另建 TaskManager（公开构造函数；不注入委托原语——executor 注释：「缺省 undefined →
    // task-delegate 无实现挂载（PolicyBlocked 兜底）」的合法配置）
    const standalone = new TaskManager({
      db: dbOf(h.rt), registry: h.rt.registry, trace: h.rt.trace, failures: h.rt.failures, state: h.rt.state,
      gateway: h.rt.gateway, toolImpls: h.rt.toolImpls, audit: h.rt.audit, approvals: h.rt.approvals,
      memories: h.rt.memories, redaction: defaultRedactionPolicy(),
    });
    const row = await standalone.runTask(taskId);
    expect(row.status).toBe('succeeded');
    const types = h.rt.trace.readEvents(taskId).map((e) => e.eventType);
    expect(types).toContain('task_succeeded');
    expect(types).not.toContain('task_delegated');
    expect(row.delegationDepth).toBe(0);
  });
});

describe('TASK-385 persistPause：approvalPolicy 缺 timeoutMs', () => {
  it('#6 approvalPolicy 仅声明 mode（无 timeoutMs）→ 审批请求 timeoutAt = requestedAt + 24h（默认）', async () => {
    const h = makeHarness([{ kind: 'tool_use', calls: [{ id: 'a1', toolId: 'l3-op', args: { target: 'prod-db' } }] }]);
    registerL3Tool(h);
    // 直接组 Spec：helpers.approvalSpec 会固定带入 timeoutMs: 86400000，无法构造「缺省」形态
    registerAndRelease(h.rt, sampleSpec({
      agentId: 'ap-no-timeout', tools: [{ toolId: 'l3-op', riskLevel: 'L3' }],
      extraTop: { approvalPolicy: { mode: 'onHighRisk' } },
    }));
    expect(h.rt.registry.getVersion(h.rt.registry.getPointer('ap-no-timeout')!)!.specSnapshot).not.toContain('timeoutMs'); // 快照确无 timeoutMs
    const taskId = h.rt.tasks.createTask('ap-no-timeout', validInput, 't');
    const row = await h.rt.tasks.runTask(taskId);
    expect(row.status).toBe('paused');
    const request = h.rt.approvals.pendingForTask(taskId)!;
    expect(Date.parse(request.timeoutAt) - Date.parse(request.requestedAt)).toBe(24 * 3600 * 1000);
    const asked = h.rt.trace.readEvents(taskId).find((e) => e.eventType === 'approval_requested') as unknown as { timeoutAt: string };
    expect(asked.timeoutAt).toBe(request.timeoutAt);
    // 对照：显式 timeoutMs 以声明值为准
    const h2 = makeHarness([{ kind: 'tool_use', calls: [{ id: 'a1', toolId: 'l3-op', args: { target: 'prod-db' } }] }]);
    registerL3Tool(h2);
    registerAndRelease(h2.rt, approvalSpec('ap-with-timeout', { approvalPolicy: { mode: 'onHighRisk', timeoutMs: 3600_000 } }));
    const t2 = h2.rt.tasks.createTask('ap-with-timeout', validInput, 't');
    await h2.rt.tasks.runTask(t2);
    const r2 = h2.rt.approvals.pendingForTask(t2)!;
    expect(Date.parse(r2.timeoutAt) - Date.parse(r2.requestedAt)).toBe(3600_000);
  });
});
