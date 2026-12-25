import { describe, expect, it } from 'vitest';
import { delegateTargetsOf, parseResumeTarget, resolveResumeTarget } from '../src/portal/chatOrchestration.js';

// 第八阶段批次 8B-2（设计 V0.3a §12.3 / §12.5；TASK-455）：对话内「先子后父」编排的纯函数面——
//   ① 续跑目标解析（显式 target / 缺省按状态自动 / 判不出唯一目标 → resume_target_ambiguous，不猜）；
//   ② 路由 Agent 静态白名单读取（已发布 Spec 快照 task-delegate 的 targetWhitelist；不随参与者变化）。

describe('8B-2 续跑目标解析 resolveResumeTarget', () => {
  const none = { rootStatus: 'paused', children: [] as { taskId: string; status: string }[] };
  const one = { rootStatus: 'paused', children: [{ taskId: 'k-c1', status: 'paused' }, { taskId: 'k-c0', status: 'succeeded' }] };
  const two = { rootStatus: 'paused', children: [{ taskId: 'k-a', status: 'paused' }, { taskId: 'k-b', status: 'paused' }] };
  const done = { rootStatus: 'paused', children: [{ taskId: 'k-c1', status: 'succeeded' }, { taskId: 'k-c2', status: 'cancelled' }] };

  it('未委托回合（无子任务）：缺省与显式 root 均为根任务——与 8B-1 之前的无 body 行为一致', () => {
    expect(resolveResumeTarget(none, null, 'k-root')).toEqual({ ok: true, target: 'root', taskId: 'k-root' });
    expect(resolveResumeTarget(none, 'root', 'k-root')).toEqual({ ok: true, target: 'root', taskId: 'k-root' });
    // 根回合不在 Paused 时同样回到根任务：由服务层按既有口径返回 turn_not_resumable，而非判不出目标
    const notPaused = { rootStatus: 'succeeded', children: [] as { taskId: string; status: string }[] };
    expect(resolveResumeTarget(notPaused, null, 'k-root')).toEqual({ ok: true, target: 'root', taskId: 'k-root' });
  });

  it('缺省自动：恰一个子任务 Paused（等待续跑）→ 子；无 Paused 子任务（子已终态 / 全部结束）→ 根', () => {
    expect(resolveResumeTarget(one, null, 'k-root')).toEqual({ ok: true, target: 'child', taskId: 'k-c1' });
    expect(resolveResumeTarget(done, null, 'k-root')).toEqual({ ok: true, target: 'root', taskId: 'k-root' });
  });

  it('缺省自动：多个子任务同时 Paused → 判不出唯一目标，返回 resume_target_ambiguous（不猜）', () => {
    const got = resolveResumeTarget(two, null, 'k-root');
    expect(got.ok).toBe(false);
    expect(got).toMatchObject({ ok: false, code: 'resume_target_ambiguous' });
    expect((got as { message: string }).message).toContain('k-a');
    expect((got as { message: string }).message).toContain('k-b');
  });

  it('显式 target=child：恰一个 Paused 子任务 → 该子任务；无 / 多个 Paused 子任务 → resume_target_ambiguous', () => {
    expect(resolveResumeTarget(one, 'child', 'k-root')).toEqual({ ok: true, target: 'child', taskId: 'k-c1' });
    expect(resolveResumeTarget(done, 'child', 'k-root')).toMatchObject({ ok: false, code: 'resume_target_ambiguous' });
    expect(resolveResumeTarget(none, 'child', 'k-root')).toMatchObject({ ok: false, code: 'resume_target_ambiguous' });
    expect(resolveResumeTarget(two, 'child', 'k-root')).toMatchObject({ ok: false, code: 'resume_target_ambiguous' });
  });

  it('显式 target=root：即使有 Paused 子任务也选根（操作者显式指定优先）', () => {
    expect(resolveResumeTarget(one, 'root', 'k-root')).toEqual({ ok: true, target: 'root', taskId: 'k-root' });
  });

  it('子任务为运行中 / 排队中（非 Paused 非终态）不算「等待续跑」候选', () => {
    const running = { rootStatus: 'paused', children: [{ taskId: 'k-r', status: 'running' }] };
    expect(resolveResumeTarget(running, null, 'k-root')).toEqual({ ok: true, target: 'root', taskId: 'k-root' });
    expect(resolveResumeTarget(running, 'child', 'k-root')).toMatchObject({ ok: false, code: 'resume_target_ambiguous' });
  });
});

describe('8B-2 续跑请求体解析 parseResumeTarget', () => {
  it('无 body / 空对象 / target 缺省 → null（走自动选择）；"root" / "child" 原样返回', () => {
    // 这几处都不走调用 badRequest 的分支：替身一旦被调用就抛错
    const neverCalled = (): Error => { throw new Error('parseResumeTarget 在这些输入下不应调用 badRequest'); };
    expect(parseResumeTarget(undefined, neverCalled)).toBeNull();
    expect(parseResumeTarget({}, neverCalled)).toBeNull();
    expect(parseResumeTarget({ target: undefined }, neverCalled)).toBeNull(); // 键在、值缺省
    expect(parseResumeTarget({ target: 'root' }, neverCalled)).toBe('root');
    expect(parseResumeTarget({ target: 'child' }, neverCalled)).toBe('child');
  });

  it('target 非字符串 / 不在枚举内 / 为 null → 抛 ChatRequestError（400 bad_request），不静默回落自动选择', () => {
    const badRequest = (message: string): Error => Object.assign(new Error(message), { code: 'bad_request' });
    for (const body of [{ target: 7 }, { target: null }, { target: '' }, { target: 'ROOT' }, { target: 'grandchild' }]) {
      expect(() => parseResumeTarget(body, badRequest)).toThrowError(expect.objectContaining({ code: 'bad_request' }));
    }
  });
});

describe('8B-2 路由 Agent 静态白名单 delegateTargetsOf', () => {
  it('读取已发布 Spec 快照中 task-delegate 的 controlledFields.targetWhitelist（字符串数组、保持声明顺序）', () => {
    const snapshot = JSON.stringify({
      toolPolicy: { tools: [{ toolId: 'docs-list', riskLevel: 'L0' }, { toolId: 'task-delegate', riskLevel: 'L3', controlledFields: { targetWhitelist: ['chat-worker-demo', 'chat-analyst'] } }] },
    });
    expect(delegateTargetsOf(snapshot)).toEqual(['chat-worker-demo', 'chat-analyst']);
  });

  it('未声明 task-delegate / 无 controlledFields / 白名单缺失 → 空数组；坏形状（非 JSON / 非对象 / 非字符串项）→ 丢弃坏项不抛', () => {
    const tools = (list: unknown): string => JSON.stringify({ toolPolicy: { tools: list } });
    expect(delegateTargetsOf(tools([{ toolId: 'docs-list', riskLevel: 'L0' }]))).toEqual([]);
    expect(delegateTargetsOf(tools([{ toolId: 'task-delegate', riskLevel: 'L3' }]))).toEqual([]);
    expect(delegateTargetsOf(tools([{ toolId: 'task-delegate', riskLevel: 'L3', controlledFields: {} }]))).toEqual([]);
    expect(delegateTargetsOf(tools([{ toolId: 'task-delegate', riskLevel: 'L3', controlledFields: { targetWhitelist: ['ok', 7, null, 'ok2'] } }]))).toEqual(['ok', 'ok2']);
    expect(delegateTargetsOf('{坏')).toEqual([]);
    for (const raw of ['null', '7', '"s"', '[1]']) expect(delegateTargetsOf(raw), raw).toEqual([]); // 快照是合法 JSON 但不是对象
    expect(delegateTargetsOf('[]')).toEqual([]);
    expect(delegateTargetsOf(null)).toEqual([]);
  });
});
