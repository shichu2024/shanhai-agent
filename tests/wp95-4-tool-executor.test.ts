import { describe, expect, it } from 'vitest';
import type { DelegatePrimitive, DelegateTaskContext } from '../src/modules/toolExecutor.js';
import { sha256Hex } from '../src/hash.js';
import { makeHarness, sampleSpec, registerAndRelease, validInput, validOutput, type Harness } from './helpers.js';

// TASK-385 第九十五批：`modules/toolExecutor.ts` C 类 branches 加固。
// 基线（main @ fd4efc1）coverage-final.json 零计数路径 → 本文件用例映射：
//   :263 if        → #1  受控字段含 targetWhitelist，但 args 未带目标参数
//   :287 if        → #1  L2 工具 controlledFields 仅含 targetWhitelist（无 paramRanges → 跳过范围检查）
//   :290 if        → #2  range 参数出现在 args 但为非数值
//   :292 binary    → #3  单边 range（仅 max）：越界文案下界回退「-∞」
//   :292 binary    → #4  单边 range（仅 min）：越界文案上界回退「+∞」
//   :318 cond      → #5  工具返回值为字符串（resultDigest 走字符串直哈希臂）
//   :203 cond      → #6  常规工具 impl 抛 name=InvalidToolParams（attempt 归类 invalid_params，重试耗尽终局）
//   :175 cond ×2   → #7/#8 委托原语 execute 抛 ToolTimeoutError / InvalidToolParams（禁重试，attempt=1 终局）
// 说明：isInvalidParams 与 ToolTimeoutError 判定均为 name 鸭子类型（src 内无 InvalidToolParams 抛出来源），
// 以注入 impl / 注入委托原语（TaskManager.useDelegate 公开注入点）构造。
// TASK-400（安全修复批 C · F-04）订正：#1 / #2 原断言钉死了「目标缺省跳过白名单 / 非数值不做范围比较」
//   这一缺陷形态（类型混淆绕过），与裁定口径「目标白名单参数缺省即拒、范围值非 number 即拒」不可同时成立；
//   两例断言随口径翻转为结构化拒绝（未删用例、未降标准）。类型混淆全谱见 wp400-1-f04-controlled-fields.test.ts。

const validJson = JSON.stringify(validOutput());

function registerL2(h: Harness, toolId: string, impl: (args: Record<string, unknown>) => unknown): void {
  h.rt.registry.registerTool(
    { toolId, name: toolId, kind: 'builtin', riskLevel: 'L2', implVersion: '0.1.0', paramSchema: '{}', controlledFieldsSchema: null, status: 'active' },
    'lib',
  );
  h.rt.toolImpls.set(toolId, impl);
}

function eventsOf(h: Harness, taskId: string, type: string): Record<string, unknown>[] {
  return h.rt.trace.readEvents(taskId).filter((e) => e.eventType === type) as unknown as Record<string, unknown>[];
}

function namedError(name: string, message: string): Error {
  const err = new Error(message);
  err.name = name;
  return err;
}

describe('TASK-385 gate：白名单 / 参数范围检查的跳过臂与单边文案', () => {
  it('#1 L2 工具仅声明 targetWhitelist，args 不含 target → 白名单缺省即拒（结构化拒绝、工具不执行），无 paramRanges 不另报范围', async () => {
    const h = makeHarness([
      { kind: 'tool_use', calls: [{ id: 'c1', toolId: 'l2-wl', args: { note: '只读，不针对任何目标' } }] },
      { kind: 'text', text: validJson },
    ]);
    registerL2(h, 'l2-wl', (args) => ({ ok: true, echo: args }));
    registerAndRelease(h.rt, sampleSpec({ agentId: 'gate-wl', tools: [{ toolId: 'l2-wl', riskLevel: 'L2', controlledFields: { targetWhitelist: ['prod-db', 'stage-db'] } }] }));
    const taskId = h.rt.tasks.createTask('gate-wl', validInput, 't');
    const row = await h.rt.tasks.runTask(taskId);
    expect(row.status).toBe('succeeded'); // 单次 denied 是结构化反馈，非终局
    expect(eventsOf(h, taskId, 'policy_denied')).toMatchObject([{ toolId: 'l2-wl', reasonCode: 'target_not_whitelisted' }]);
    expect(eventsOf(h, taskId, 'tool_call_executed')).toEqual([]);
    // 对照：带 target 且不在白名单 → 拒绝（证明白名单本身仍生效）
    const h2 = makeHarness([
      { kind: 'tool_use', calls: [{ id: 'c1', toolId: 'l2-wl', args: { target: 'dev-db' } }] },
      { kind: 'text', text: validJson },
    ]);
    registerL2(h2, 'l2-wl', () => ({ ok: true }));
    registerAndRelease(h2.rt, sampleSpec({ agentId: 'gate-wl', tools: [{ toolId: 'l2-wl', riskLevel: 'L2', controlledFields: { targetWhitelist: ['prod-db'] } }] }));
    const t2 = h2.rt.tasks.createTask('gate-wl', validInput, 't');
    await h2.rt.tasks.runTask(t2);
    expect(eventsOf(h2, t2, 'policy_denied')[0]).toMatchObject({ reasonCode: 'target_not_whitelisted' });
  });

  it('#2 range 参数为非数值 → 不做隐式转换，结构化拒绝（param_out_of_range），impl 不被调用', async () => {
    const h = makeHarness([
      { kind: 'tool_use', calls: [{ id: 'c1', toolId: 'l2-nr', args: { n: 'not-a-number', target: 'stage-db' } }] },
      { kind: 'text', text: validJson },
    ]);
    let seen: Record<string, unknown> | undefined;
    registerL2(h, 'l2-nr', (args) => { seen = args; return { ok: true }; });
    registerAndRelease(h.rt, sampleSpec({ agentId: 'gate-nr', tools: [{ toolId: 'l2-nr', riskLevel: 'L2', controlledFields: { paramRanges: { n: { min: 0, max: 10 } }, targetWhitelist: ['stage-db'] } }] }));
    const taskId = h.rt.tasks.createTask('gate-nr', validInput, 't');
    expect((await h.rt.tasks.runTask(taskId)).status).toBe('succeeded');
    expect(eventsOf(h, taskId, 'policy_denied')).toMatchObject([{ toolId: 'l2-nr', reasonCode: 'param_out_of_range', message: '参数 n 须为数值（收到 string），范围 [0, 10]' }]);
    expect(seen).toBeUndefined();
    expect(eventsOf(h, taskId, 'tool_call_executed')).toEqual([]);
    // null 同为非数值
    const h2 = makeHarness([
      { kind: 'tool_use', calls: [{ id: 'c1', toolId: 'l2-nr', args: { n: null, target: 'stage-db' } }] },
      { kind: 'text', text: validJson },
    ]);
    registerL2(h2, 'l2-nr', () => ({ ok: true }));
    registerAndRelease(h2.rt, sampleSpec({ agentId: 'gate-nr', tools: [{ toolId: 'l2-nr', riskLevel: 'L2', controlledFields: { paramRanges: { n: { min: 0, max: 10 } }, targetWhitelist: ['stage-db'] } }] }));
    const t2 = h2.rt.tasks.createTask('gate-nr', validInput, 't');
    await h2.rt.tasks.runTask(t2);
    expect(eventsOf(h2, t2, 'policy_denied')).toMatchObject([{ reasonCode: 'param_out_of_range' }]);
    expect(eventsOf(h2, t2, 'tool_call_executed')).toEqual([]);
  });

  it('#3 单边 range（仅 max）越界 → 文案下界回退「-∞」', async () => {
    const h = makeHarness([
      { kind: 'tool_use', calls: [{ id: 'c1', toolId: 'l2-max', args: { n: 7 } }] },
      { kind: 'text', text: validJson },
    ]);
    registerL2(h, 'l2-max', () => ({ ok: true }));
    registerAndRelease(h.rt, sampleSpec({ agentId: 'gate-max', tools: [{ toolId: 'l2-max', riskLevel: 'L2', controlledFields: { paramRanges: { n: { max: 5 } } } }] }));
    const taskId = h.rt.tasks.createTask('gate-max', validInput, 't');
    expect((await h.rt.tasks.runTask(taskId)).status).toBe('succeeded');
    const [denied] = eventsOf(h, taskId, 'policy_denied');
    expect(denied).toMatchObject({ toolId: 'l2-max', reasonCode: 'param_out_of_range', message: '参数 n=7 越界（[-∞, 5]）', consecutiveDenialCount: 1 });
    expect(eventsOf(h, taskId, 'tool_call_executed')).toEqual([]);
  });

  it('#4 单边 range（仅 min）越界 → 文案上界回退「+∞」', async () => {
    const h = makeHarness([
      { kind: 'tool_use', calls: [{ id: 'c1', toolId: 'l2-min', args: { n: 1 } }] },
      { kind: 'text', text: validJson },
    ]);
    registerL2(h, 'l2-min', () => ({ ok: true }));
    registerAndRelease(h.rt, sampleSpec({ agentId: 'gate-min', tools: [{ toolId: 'l2-min', riskLevel: 'L2', controlledFields: { paramRanges: { n: { min: 5 } } } }] }));
    const taskId = h.rt.tasks.createTask('gate-min', validInput, 't');
    expect((await h.rt.tasks.runTask(taskId)).status).toBe('succeeded');
    expect(eventsOf(h, taskId, 'policy_denied')[0]).toMatchObject({ message: '参数 n=1 越界（[5, +∞]）' });
    // 单边 range 内取值放行（仅 min：n=5 边界含）
    const h2 = makeHarness([
      { kind: 'tool_use', calls: [{ id: 'c1', toolId: 'l2-min', args: { n: 5 } }] },
      { kind: 'text', text: validJson },
    ]);
    registerL2(h2, 'l2-min', () => ({ ok: true }));
    registerAndRelease(h2.rt, sampleSpec({ agentId: 'gate-min', tools: [{ toolId: 'l2-min', riskLevel: 'L2', controlledFields: { paramRanges: { n: { min: 5 } } } }] }));
    const t2 = h2.rt.tasks.createTask('gate-min', validInput, 't');
    await h2.rt.tasks.runTask(t2);
    expect(eventsOf(h2, t2, 'policy_denied')).toEqual([]);
    expect(eventsOf(h2, t2, 'tool_call_executed')).toHaveLength(1);
  });

  it('#5 工具返回字符串 → tool_call_executed.resultDigest = sha256(原文) 前 16 位', async () => {
    const h = makeHarness([
      { kind: 'tool_use', calls: [{ id: 'c1', toolId: 'l2-str', args: {} }] },
      { kind: 'text', text: validJson },
    ]);
    registerL2(h, 'l2-str', () => 'plain-text-result');
    // L2 须声明 controlledFields（注册校验）；paramRanges 空、args 无对应参数 → 直接放行
    registerAndRelease(h.rt, sampleSpec({ agentId: 'gate-str', tools: [{ toolId: 'l2-str', riskLevel: 'L2', controlledFields: { paramRanges: {} } }] }));
    const taskId = h.rt.tasks.createTask('gate-str', validInput, 't');
    expect((await h.rt.tasks.runTask(taskId)).status).toBe('succeeded');
    const [executed] = eventsOf(h, taskId, 'tool_call_executed');
    expect(executed!.resultDigest).toBe(sha256Hex('plain-text-result').slice(0, 16));
    expect(executed!.resultDigest).not.toBe(sha256Hex('"plain-text-result"').slice(0, 16)); // 非字符串走 JSON.stringify
  });
});

describe('TASK-385 attempt 失败归类：invalid_params 与委托原语路径', () => {
  it('#6 常规工具 impl 抛 InvalidToolParams → 每次 attempt 归类 invalid_params，耗尽后 Tool(invalid_params) 终局', async () => {
    let attempts = 0;
    const h = makeHarness([{ kind: 'tool_use', calls: [{ id: 'c1', toolId: 'l2-ip', args: { n: 1 } }] }]);
    registerL2(h, 'l2-ip', () => { attempts += 1; throw namedError('InvalidToolParams', '参数 n 缺失'); });
    registerAndRelease(h.rt, sampleSpec({ agentId: 'ip-tool', tools: [{ toolId: 'l2-ip', riskLevel: 'L2', controlledFields: { paramRanges: {} } }] }));
    const taskId = h.rt.tasks.createTask('ip-tool', validInput, 't');
    const row = await h.rt.tasks.runTask(taskId);
    expect(row.status).toBe('failed');
    expect(row.terminalFailureClass).toBe('Tool(invalid_params)');
    expect(attempts).toBe(3); // maxAttempts 缺省 3
    const failed = eventsOf(h, taskId, 'attempt_failed');
    expect(failed.map((e) => [e.subClass, e.willRetry])).toEqual([['invalid_params', true], ['invalid_params', true], ['invalid_params', false]]);
    expect(eventsOf(h, taskId, 'tool_call_executed')).toEqual([]);
  });

  /** 委托父 Spec：task-delegate 为 startup 登记的内置 L3 工具（onHighRisk 审批路径）；
   *  以公开注入点 TaskManager.useDelegate 替换委托原语，经「挂起 → approve → resume 放行」到达 execute */
  async function runWithPrimitive(primitive: DelegatePrimitive, agentId: string): Promise<{ h: Harness; taskId: string }> {
    const h = makeHarness([
      { kind: 'tool_use', calls: [{ id: 'd1', toolId: 'task-delegate', args: { agentId: 'child-x', input: validInput } }] },
      { kind: 'text', text: validJson },
    ]);
    registerAndRelease(h.rt, sampleSpec({
      agentId,
      tools: [{ toolId: 'task-delegate', riskLevel: 'L3', controlledFields: { targetWhitelist: ['child-x'] } }],
      extraTop: { approvalPolicy: { mode: 'onHighRisk', timeoutMs: 86400000 } },
    }));
    h.rt.tasks.useDelegate(primitive);
    const taskId = h.rt.tasks.createTask(agentId, validInput, 't');
    const paused = await h.rt.tasks.runTask(taskId);
    expect(paused.status).toBe('paused'); // 首次运行在调用点挂起（等待人工审批）
    h.rt.approvals.approve(h.rt.approvals.pendingForTask(taskId)!.requestId, 'human');
    await h.rt.tasks.runTask(taskId, null, { resume: true, resumedBy: 'manual-resume' });
    return { h, taskId };
  }

  it('#7 委托原语 execute 抛 ToolTimeoutError → attempt=1 归类 timeout，禁重试，Tool(timeout) 终局', async () => {
    let executes = 0;
    const { h, taskId } = await runWithPrimitive({
      govern: () => null,
      execute: async (_args: Record<string, unknown>, _task: DelegateTaskContext) => { executes += 1; throw namedError('ToolTimeoutError', '委托执行超时'); },
    }, 'dl-timeout');
    expect(executes).toBe(1);
    expect(h.rt.tasks.getTask(taskId)).toMatchObject({ status: 'failed', terminalFailureClass: 'Tool(timeout)' });
    expect(eventsOf(h, taskId, 'attempt_failed')).toHaveLength(1);
    expect(eventsOf(h, taskId, 'attempt_failed')[0]).toMatchObject({ failureClass: 'Tool', subClass: 'timeout', willRetry: false, message: '委托执行超时' });
    expect(eventsOf(h, taskId, 'attempt_started').filter((e) => e.callKind === 'tool')).toHaveLength(1); // 禁重试：工具侧仅 1 次 attempt
    expect(h.rt.tasks.getTask(taskId)!.status).toBe('failed');
  });

  it('#8 委托原语 execute 抛 InvalidToolParams → attempt=1 归类 invalid_params，禁重试', async () => {
    let executes = 0;
    const { h, taskId } = await runWithPrimitive({
      govern: () => null,
      execute: async (_args: Record<string, unknown>, _task: DelegateTaskContext) => { executes += 1; throw namedError('InvalidToolParams', '委托参数非法'); },
    }, 'dl-ip');
    expect(executes).toBe(1);
    expect(h.rt.tasks.getTask(taskId)).toMatchObject({ status: 'failed', terminalFailureClass: 'Tool(invalid_params)' });
    expect(eventsOf(h, taskId, 'attempt_failed')[0]).toMatchObject({ subClass: 'invalid_params', willRetry: false });
    // 对照：治理预检拒绝不进入 execute（审批挂起之前拦截，任务不 Paused）
    const h2 = makeHarness([
      { kind: 'tool_use', calls: [{ id: 'd1', toolId: 'task-delegate', args: { agentId: 'c', input: validInput } }] },
      { kind: 'text', text: validJson },
    ]);
    registerAndRelease(h2.rt, sampleSpec({
      agentId: 'dl-govern',
      tools: [{ toolId: 'task-delegate', riskLevel: 'L3', controlledFields: { targetWhitelist: ['c'] } }],
      extraTop: { approvalPolicy: { mode: 'onHighRisk', timeoutMs: 86400000 } },
    }));
    let governed = 0;
    h2.rt.tasks.useDelegate({
      govern: () => { governed += 1; return { result: 'policy_denied', toolId: 'task-delegate', reasonCode: 'risk_level_blocked', message: '演示治理拒绝' }; },
      execute: async () => { throw new Error('不应到达'); },
    });
    const t2 = h2.rt.tasks.createTask('dl-govern', validInput, 't');
    const row2 = await h2.rt.tasks.runTask(t2);
    expect(governed).toBe(1);
    expect(row2.status).toBe('succeeded'); // 拒绝作为工具结果回给模型，继续至终答
    expect(eventsOf(h2, t2, 'attempt_failed')).toEqual([]);
    expect(eventsOf(h2, t2, 'policy_denied')[0]).toMatchObject({ reasonCode: 'risk_level_blocked', message: '演示治理拒绝' });
  });
});
