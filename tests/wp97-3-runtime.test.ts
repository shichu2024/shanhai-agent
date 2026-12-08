import { describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { makeHarness, sampleSpec, registerAndRelease, validInput, validOutput, type Harness } from './helpers.js';
import { RegistrationError } from '../src/modules/registry.js';
import { sha256Hex } from '../src/hash.js';

// TASK-390 第九十七批：`runtime/*` C 类 branches 加固。
// 基线（main @ 03a8306）coverage-final.json 零计数路径 → 本文件用例映射：
//   executor.ts:413 cond    → #2  模型 tool_call.args 为字符串 / 数组 / null → asArgs 回退空对象
//   delegation.ts:103 binary → #3 委托 args 缺 agentId（agentId 取空串 → 结构化拒绝，零子任务）
// 未闭合（建议 C → A 改类，由决策官裁定）：
//   executor.ts:230 cond / :464 if —— 「零工具 agent spec」两臂。底本建议用例为「零工具 agent spec」，但
//     specValidator 的 toolPolicy.tools 为 z.array(...).min(1)：空工具数组在注册准入即拒（A1 §4），执行器读取的
//     specSnapshot 恒含 ≥1 个工具声明，specTools.length > 0 恒成立——经公开 API 不可达，须直改库快照才可达。
//     #1 以注册拒绝事实固化该不变量（本条为改类依据的证据用例，不对应目标路径）。
//   delegation.ts:221 cond ×2 —— 「指针可解析但目标非 Released」两臂（不可解析=否 / ，状态=<status>）。
//     registry 公开 API 维持不变量「current 指针与 canary 目标恒为 Released」：release 仅移指针至刚置 Released
//     的版本、rollback / canarySet 要求目标 Released、deprecate 禁止指针/canary 目标版（P2-6）、review 仅 draft→。
//     经公开 API 构造不出「指针 → 非 Released 版本」，须直改库才可达。

const validJson = JSON.stringify(validOutput());

function dbOf(rt: Harness['rt']): Database.Database {
  return (rt as unknown as { db: Database.Database }).db;
}

describe('TASK-390 零工具 agent spec：注册准入不变量（executor.ts:230 / :464 改类依据）', () => {
  it('#1 spec 声明空工具数组 → 注册准入即拒（toolPolicy.tools 至少 1 项）——执行器零工具臂经公开 API 不可达', () => {
    const h = makeHarness([]);
    let caught: unknown;
    try {
      registerAndRelease(h.rt, sampleSpec({ agentId: 'zero-tools', tools: [] }));
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(RegistrationError);
    const issues = (caught as RegistrationError).issues;
    expect(issues.some((i) => i.path === 'toolPolicy.tools')).toBe(true);
    // 拒绝先于版本落库：无指针、无版本行
    expect(h.rt.registry.getPointer('zero-tools')).toBeNull();
  });
});

describe('TASK-390 模型 tool_call.args 非对象形态：asArgs 回退空对象', () => {
  it('#2 args 为字符串 / 数组 / null → 均按 {} 进入工具执行（请求事件 argsDigest = 摘要({})）', async () => {
    const h = makeHarness([
      { kind: 'tool_use', calls: [
        { id: 'c1', toolId: 'docs-list', args: 'not-an-object' },
        { id: 'c2', toolId: 'docs-list', args: [1, 2] },
        { id: 'c3', toolId: 'docs-list', args: null },
      ] },
      { kind: 'text', text: validJson },
    ]);
    registerAndRelease(h.rt, sampleSpec({ agentId: 'args-shape' }));
    const taskId = h.rt.tasks.createTask('args-shape', validInput, 't');
    const row = await h.rt.tasks.runTask(taskId);
    expect(row.status).toBe('succeeded'); // 非对象 args 不构成终局失败：按空参数执行 L0 只读工具

    const digestOfEmpty = sha256Hex(JSON.stringify({})).slice(0, 16);
    const requested = h.rt.trace.readEvents(taskId).filter((e) => e.eventType === 'tool_call_requested') as unknown as { callNo: number; argsDigest: string }[];
    expect(requested.map((e) => e.argsDigest)).toEqual([digestOfEmpty, digestOfEmpty, digestOfEmpty]); // 三种形态同归 {}（原文不透传）
    const executed = h.rt.trace.readEvents(taskId).filter((e) => e.eventType === 'tool_call_executed') as unknown as { callNo: number }[];
    expect(executed).toHaveLength(3);
  });
});

describe('TASK-390 委托原语：args 缺 agentId', () => {
  it('#3 execute 的 args 无 agentId → agentId 取空串 → 结构化拒绝（不可解析=是），零子任务创建', async () => {
    const h = makeHarness([]);
    const task = { parentTaskId: 'no-agent-parent', delegationDepth: 0, isParentCancelRequested: () => false };
    let caught: unknown;
    try {
      await h.rt.delegation.execute({ input: validInput, note: '缺 agentId' }, task, { callNo: 1 });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe('委托被拒：agentId  无 Released 指针（不可解析=是；F-12-①，零子任务创建）');
    const children = dbOf(h.rt).prepare('SELECT COUNT(*) AS c FROM task_record WHERE parentTaskId = ?').get(task.parentTaskId) as { c: number };
    expect(children.c).toBe(0); // 拒绝先于子任务 INSERT
  });
});
