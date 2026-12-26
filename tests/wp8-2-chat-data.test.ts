import { describe, expect, it } from 'vitest';
import { QUEUED_STALE_MS, TERMINAL_STATUSES, formatElapsed, isDisconnectedTurn, isInFlight, isZombieQueued, reconnectDelayMs, runningProgressText, scheduleButtonVisible } from '../src/portal/ui/chatTurnRules.js';
import { cancelText, failureExplanation, splitReplyBlocks } from '../src/portal/ui/chatReplyText.js';
import { approvalOf, decodeSseData, reduceTimeline, replyOf, statusOfEvent, type TraceEnvelopeLike } from '../src/portal/ui/chatTimeline.js';
import {
  CHAT_COPY,
  parseBootstrap,
  parseConversationDetail,
  parseConversationList,
  type ChatTurn,
} from '../src/portal/ui/chatData.js';
import { formatTimestamp } from '../src/portal/ui/format.js';
import { RUNNING_STALE_MS } from '../src/portal/ui/taskFilters.js';

// 第八阶段批次 8-2（设计 V0.3a §4.1.2 / §4.4.1 / §4.5；TASK-436）：Chat 数据面纯函数——
//   bootstrap / 会话列表 / 会话详情的防御式解析、在途回合判定、僵尸排队与失联判定、重连退避、
//   回复围栏代码块切分、失败说明去技术化、Trace 信封 → 时间线条目归并、SSE data 解码、调度按钮触发条件、文案守卫。

const NOW = Date.parse('2026-12-17T10:00:00.000Z');

function turn(partial: Partial<ChatTurn> & { turnId: string }): ChatTurn {
  return {
    turnNo: 1,
    taskId: `task-${partial.turnId}`,
    agentId: 'chat-a',
    userMessage: '你好',
    taskStatus: 'succeeded',
    createdAt: '2026-12-17T09:00:00.000Z',
    terminalFailureClass: null,
    cancelReason: null,
    approval: null,
    agentName: 'chat-a',
    startedAt: null,
    queued: false,
    resuming: false,
    delegation: null,
    ...partial,
  };
}

function env(eventType: string, extra: Record<string, unknown> = {}): TraceEnvelopeLike {
  return { eventId: `e-${eventType}-${Math.random().toString(36).slice(2, 8)}`, eventType, timestamp: '2026-12-17T09:00:01.000Z', callNo: 0, callKind: null, ...extra };
}

// ---------- 防御式解析 ----------

describe('8-2 chatData.parseBootstrap（§4.4.1 bootstrap 形状；异常形状按缺省降级）', () => {
  it('完整形状：缺省 Agent / 候选 / provider / 槽位与排队标志', () => {
    expect(parseBootstrap({ ok: true, defaultAgentId: 'chat-a', agents: [{ agentId: 'chat-a', versionId: 'v1', version: 1, name: '文档助手', chatCompatible: true, delegateTargets: [] }], provider: { name: 'demo', demo: true }, busy: true, hasPendingQueue: false })).toEqual({
      defaultAgentId: 'chat-a',
      agents: [{ agentId: 'chat-a', versionId: 'v1', version: 1, name: '文档助手', chatCompatible: true, delegateTargets: [] }], // 8B-2：delegateTargets 缺失 → []
      providerName: 'demo',
      demo: true,
      busy: true,
      hasPendingQueue: false,
    });
  });

  it('缺省：defaultAgentId 缺失 → null；provider 缺失 → unconfigured / 非演示；busy / hasPendingQueue 缺失 → false', () => {
    expect(parseBootstrap({ agents: [] })).toEqual({ defaultAgentId: null, agents: [], providerName: 'unconfigured', demo: false, busy: false, hasPendingQueue: false });
  });

  it('非对象 / null / 坏元素：整体与元素级降级，不抛错', () => {
    for (const bad of [null, undefined, 'x', [], 42]) {
      expect(parseBootstrap(bad).agents).toEqual([]);
    }
    const b = parseBootstrap({ defaultAgentId: 7, agents: [{ agentId: 'ok' }, { agentId: 1 }, null, 'x', { versionId: 'v' }], provider: { name: 3, demo: 'yes' }, busy: 'yes', hasPendingQueue: 1 });
    expect(b.agents).toEqual([{ agentId: 'ok', versionId: '', version: 0, name: 'ok', chatCompatible: false, delegateTargets: [] }]);
    expect(b.defaultAgentId).toBeNull();
    expect(b.providerName).toBe('unconfigured'); // provider.name 非字符串 → 缺省名
    expect(b.demo).toBe(true); // 非布尔真值按 Boolean 归一（demo 标识宁可多显）
    expect(b.busy).toBe(true);
    expect(b.hasPendingQueue).toBe(true);
  });
});

describe('8-2 chatData.parseConversationList / parseConversationDetail', () => {
  it('会话列表：conversations + total；非数组 / 坏元素过滤；total 非数值回退条数', () => {
    const ok = parseConversationList({ ok: true, conversations: [{ conversationId: 'c1', agentId: 'a', title: null, createdAt: 't', lastTurnAt: null }, { agentId: 'no-id' }, null], total: 9 });
    expect(ok.conversations.map((c) => c.conversationId)).toEqual(['c1']);
    expect(ok.total).toBe(9);
    const degraded = parseConversationList({ conversations: 'x' });
    expect(degraded).toEqual({ conversations: [], total: 0 });
    expect(parseConversationList(null)).toEqual({ conversations: [], total: 0 });
    expect(parseConversationList({ conversations: [{ conversationId: 'c1', agentId: 'a', createdAt: 't' }] }).total).toBe(1);
  });

  it('会话详情：会话行 + 回合投影（含 approval 三态与 delegation 忽略）', () => {
    const d = parseConversationDetail({
      ok: true,
      conversation: { conversationId: 'c1', agentId: 'chat-a', title: '标题', createdAt: 't', lastTurnAt: 't2' },
      turns: [
        { turnId: 't1', turnNo: 1, taskId: 'k1', agentId: 'chat-a', userMessage: 'hi', taskStatus: 'paused', createdAt: 't', terminalFailureClass: null, cancelReason: null, approval: { requestId: 'r1', toolId: 'l3-op', decision: 'pending', decidedAt: null, timeoutAt: 'tt', callRef: '3' }, delegation: null },
        { turnId: 't2', turnNo: 2, taskId: 'k2', agentId: 'chat-a', userMessage: 'hi2', taskStatus: 'cancelled', createdAt: 't', terminalFailureClass: null, cancelReason: 'approval_denied', approval: { requestId: 'r1', toolId: 'l3-op', decision: 'denied', decidedAt: 'td', timeoutAt: 'tt', callRef: '3' }, delegation: null },
        { turnId: 't3', turnNo: 3, taskId: 'k3', agentId: 'chat-a', userMessage: 'hi3', taskStatus: 'failed', createdAt: 't', terminalFailureClass: 'Model(provider_error)', cancelReason: null, approval: null, delegation: null },
        { taskId: 'no-turn-id' },
      ],
    });
    expect(d.conversation?.conversationId).toBe('c1');
    expect(d.turns.map((t) => t.turnId)).toEqual(['t1', 't2', 't3']);
    expect(d.turns[0].approval?.decision).toBe('pending');
    expect(d.turns[1].cancelReason).toBe('approval_denied');
    expect(d.turns[2].terminalFailureClass).toBe('Model(provider_error)');
  });

  it('会话详情：会话行缺失 → null；turns 非数组 → []；坏 approval（非对象）→ null', () => {
    expect(parseConversationDetail({ turns: [] }).conversation).toBeNull();
    expect(parseConversationDetail({ conversation: { conversationId: 'c', agentId: 'a', createdAt: 't' }, turns: 'x' }).turns).toEqual([]);
    const d = parseConversationDetail({ conversation: { conversationId: 'c', agentId: 'a', createdAt: 't' }, turns: [{ turnId: 't', taskId: 'k', userMessage: 'm', createdAt: 't', approval: 'bad' }] });
    expect(d.turns[0].approval).toBeNull();
    // 8C-2（TASK-475）会话详情投影新增 discussions[]：空输入的四项皆空
    expect(parseConversationDetail(null)).toEqual({ conversation: null, turns: [], participants: [], discussions: [] });
  });
});

// ---------- 判定 ----------

describe('8-2 chatData 回合判定（在途 / 僵尸排队 / 失联 / 退避 / 调度按钮）', () => {
  it('TERMINAL_STATUSES = 三终态；isInFlight = 可取消集 {queued, running, paused}', () => {
    expect([...TERMINAL_STATUSES].sort()).toEqual(['cancelled', 'failed', 'succeeded']);
    expect(isInFlight('queued')).toBe(true);
    expect(isInFlight('running')).toBe(true);
    expect(isInFlight('paused')).toBe(true);
    expect(isInFlight('succeeded')).toBe(false);
    expect(isInFlight('created')).toBe(false);
  });

  it('僵尸排队：queued ∧ 落库超过 10 分钟（与 RUNNING_STALE_MS 同口径）；非 queued 不判', () => {
    expect(QUEUED_STALE_MS).toBe(RUNNING_STALE_MS);
    const old = new Date(NOW - QUEUED_STALE_MS - 1).toISOString();
    expect(isZombieQueued(turn({ turnId: 'a', taskStatus: 'queued', createdAt: old }), NOW)).toBe(true);
    expect(isZombieQueued(turn({ turnId: 'b', taskStatus: 'queued', createdAt: new Date(NOW - 1000).toISOString() }), NOW)).toBe(false);
    expect(isZombieQueued(turn({ turnId: 'c', taskStatus: 'running', createdAt: old }), NOW)).toBe(false);
    expect(isZombieQueued(turn({ turnId: 'd', taskStatus: 'queued', createdAt: 'bad-date' }), NOW)).toBe(false);
  });

  it('失联：running ∧ 槽位空闲 ∧ Trace 最近事件（缺则落库时刻）超过阈值', () => {
    const old = new Date(NOW - RUNNING_STALE_MS - 1).toISOString();
    expect(isDisconnectedTurn('running', false, old, old, NOW)).toBe(true);
    expect(isDisconnectedTurn('running', false, null, old, NOW)).toBe(true); // 无 Trace 时间 → 按落库时刻
    expect(isDisconnectedTurn('running', true, old, old, NOW)).toBe(false); // 槽位占用：子进程未退出
    expect(isDisconnectedTurn('running', false, new Date(NOW - 1000).toISOString(), old, NOW)).toBe(false);
    expect(isDisconnectedTurn('paused', false, old, old, NOW)).toBe(false);
    expect(isDisconnectedTurn('running', false, 'bad', 'bad', NOW)).toBe(false);
  });

  it('重连退避：1s → 2s → 4s → 8s → 15s 封顶', () => {
    expect([0, 1, 2, 3, 4, 9].map((n) => reconnectDelayMs(n))).toEqual([1000, 2000, 4000, 8000, 15000, 15000]);
  });

  it('「调度排队回合」按钮三例：有排队 ∧ 槽位占用 ∧ 本会话无运行中回合 → 显示；无排队 / 槽位空闲 → 不显示', () => {
    const queued = turn({ turnId: 'q', taskStatus: 'queued' });
    const running = turn({ turnId: 'r', taskStatus: 'running' });
    expect(scheduleButtonVisible(true, [queued])).toBe(true);
    expect(scheduleButtonVisible(true, [queued, turn({ turnId: 'p', taskStatus: 'paused' })])).toBe(true);
    expect(scheduleButtonVisible(false, [queued])).toBe(false); // 槽位空闲
    expect(scheduleButtonVisible(true, [running])).toBe(false); // 被占用回合仍运行中
    expect(scheduleButtonVisible(true, [])).toBe(false); // 无排队回合
    expect(scheduleButtonVisible(true, [turn({ turnId: 's', taskStatus: 'succeeded' })])).toBe(false);
  });

  // 8A 收尾（TASK-448 第 3 条）：经旧接口排队续跑的回合 taskStatus 仍为 paused（入队是 ChatService 内存态），
  // 只按 taskStatus==='queued' 判「有排队回合」会漏掉它——槽位被已停回合占住时，该会话的手动兜底按钮不出现。
  it('TASK-448：「调度排队回合」把投影 queued=true 的 paused 回合计为排队回合；queued=false 的 paused 回合不计', () => {
    const resumeQueued = turn({ turnId: 'p', taskStatus: 'paused', queued: true });
    expect(scheduleButtonVisible(true, [resumeQueued])).toBe(true);
    expect(scheduleButtonVisible(true, [resumeQueued, turn({ turnId: 'r', taskStatus: 'running' })])).toBe(false); // 本会话有运行中回合：占用者即它
    expect(scheduleButtonVisible(false, [resumeQueued])).toBe(false); // 槽位空闲
    expect(scheduleButtonVisible(true, [turn({ turnId: 'p', taskStatus: 'paused', queued: false })])).toBe(false);
  });

  it('TASK-448：回合投影 queued 解析——true / false 照收；缺失、非布尔值（字符串、数字、null）按 false', () => {
    const row = (queued: unknown) => ({ turnId: 't1', taskId: 'k1', taskStatus: 'paused', queued });
    expect(parseConversationDetail({ turns: [row(true)] }).turns[0].queued).toBe(true);
    expect(parseConversationDetail({ turns: [row(false)] }).turns[0].queued).toBe(false);
    for (const bad of [undefined, 'true', 'yes', 1, null, {}]) {
      expect(parseConversationDetail({ turns: [row(bad)] }).turns[0].queued).toBe(false);
    }
    expect(parseConversationDetail({ turns: [{ turnId: 't1', taskId: 'k1' }] }).turns[0].queued).toBe(false);
  });
});

// ---------- 文本 ----------

describe('8-2 chatData 回复切分 / 失败说明 / 文案守卫', () => {
  it('围栏代码块切分：纯文本 / ``` 围栏（含语言标注）交替；未闭合围栏按代码块收尾；空串无块', () => {
    expect(splitReplyBlocks('')).toEqual([]);
    expect(splitReplyBlocks('纯文本')).toEqual([{ kind: 'text', text: '纯文本', lang: '' }]);
    expect(splitReplyBlocks('前\n```ts\nconst a = 1;\n```\n后')).toEqual([
      { kind: 'text', text: '前', lang: '' },
      { kind: 'code', text: 'const a = 1;', lang: 'ts' },
      { kind: 'text', text: '后', lang: '' },
    ]);
    expect(splitReplyBlocks('说明\n```\n未闭合')).toEqual([{ kind: 'text', text: '说明', lang: '' }, { kind: 'code', text: '未闭合', lang: '' }]);
    expect(splitReplyBlocks('```js\nx\n```')).toEqual([{ kind: 'code', text: 'x', lang: 'js' }]);
  });

  it('失败说明：按 terminalFailureClass 去技术化（8H 起时间线的失败标记与卡片共用同一份说明）；未知类别通用文案；无失败 → 空串', () => {
    expect(failureExplanation('Model(provider_error)', null)).toBe('模型调用失败（模型服务返回错误）');
    expect(failureExplanation('Tool(timeout)', null)).toBe('工具执行失败（超时）');
    expect(failureExplanation('Policy(ApprovalTimeout)', null)).toBe('被策略拦截（等待审批超时）');
    expect(failureExplanation('Runtime(crash_recovery)', null)).toBe('运行失败');
    expect(failureExplanation('Output(contract_mismatch)', null)).toBe('输出未通过约定校验');
    expect(failureExplanation('Input(contract_mismatch)', null)).toBe('输入未通过约定校验');
    expect(failureExplanation('Spec(x)', null)).toBe('规格装载失败');
    expect(failureExplanation('Whatever(x)', null)).toBe(CHAT_COPY.failureUnknown);
    expect(failureExplanation(null, null)).toBe('');
    for (const cls of ['Model(provider_error)', 'Runtime(crash_recovery)', 'Whatever(x)']) expect(failureExplanation(cls, null)).not.toMatch(/[A-Za-z(_)]/);
  });

  it('取消原因文案：封闭集六值逐项 + 未知值回退原文', () => {
    expect(cancelText('user')).toBe(CHAT_COPY.cancelUser);
    expect(cancelText('approval_denied')).toBe(CHAT_COPY.cancelApprovalDenied);
    expect(cancelText('approval_timeout')).toBe(CHAT_COPY.cancelApprovalTimeout);
    expect(cancelText('abort')).toBe(CHAT_COPY.cancelAbort);
    expect(cancelText('superseded')).toBe(CHAT_COPY.cancelSuperseded);
    expect(cancelText('internal_cleanup')).toBe(CHAT_COPY.cancelInternalCleanup);
    expect(cancelText('mystery')).toBe('已取消（mystery）');
    expect(failureExplanation('Model(x)', 'user')).toBe(CHAT_COPY.cancelUser); // 取消原因优先于失败类别
  });

  it('文案守卫：全部界面文案不得出现「正在输入 / 正在生成」「自动路由 / 自动分派」；输入占位 = 回复在处理完成后一次显示', () => {
    const all = Object.values(CHAT_COPY).join('\n');
    expect(all).not.toMatch(/正在输入|正在生成|自动路由|自动分派/);
    expect(CHAT_COPY.composerPlaceholder).toBe('回复在处理完成后一次显示');
    expect(CHAT_COPY.composerRunning).toBe('回复在处理完成后一次显示');
    expect(CHAT_COPY.agentExplicit).toContain('显式选择');
  });
});

// ---------- Trace → 时间线 ----------

describe('8-2 chatData.reduceTimeline / replyOf / approvalOf（§4.5 工具卡片 / 模型条目 / 标记）', () => {
  it('工具卡片：requested → executed 按 callNo 归并；无预览字段 → null（视图显示「预览不可得」）', () => {
    let entries = reduceTimeline([], env('tool_call_requested', { callNo: 1, callKind: 'tool', toolId: 'docs-list' }));
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ kind: 'tool', callNo: 1, toolId: 'docs-list', status: 'requested', riskLevel: null, latencyMs: null, argsPreview: null, resultPreview: null });
    entries = reduceTimeline(entries, env('tool_call_executed', { callNo: 1, callKind: 'tool', toolId: 'docs-list', latencyMs: 42, riskLevel: 'L1', resultPreview: '{"ok":true}' }));
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ kind: 'tool', status: 'ok', riskLevel: 'L1', latencyMs: 42, resultPreview: '{"ok":true}' });
    // executed 先于 requested 到达（乱序）：仍建一条完整卡片
    const solo = reduceTimeline([], env('tool_call_executed', { callNo: 2, callKind: 'tool', toolId: 'x', latencyMs: 3, riskLevel: 'L2' }));
    expect(solo[0]).toMatchObject({ kind: 'tool', callNo: 2, toolId: 'x', status: 'ok' });
  });

  it('工具卡片：policy_denied → denied；attempt_failed(tool) → failed（含将重试标注）', () => {
    const denied = reduceTimeline(reduceTimeline([], env('tool_call_requested', { callNo: 1, callKind: 'tool', toolId: 'rm' })), env('policy_denied', { callNo: 1, callKind: 'tool', toolId: 'rm', reasonCode: 'risk_level', message: '不允许' }));
    expect(denied[0]).toMatchObject({ kind: 'tool', status: 'denied', detail: 'risk_level：不允许' });
    const failed = reduceTimeline([], env('attempt_failed', { callNo: 5, callKind: 'tool', failureClass: 'Tool', subClass: 'timeout', message: '超时', willRetry: true }));
    expect(failed[0]).toMatchObject({ kind: 'tool', callNo: 5, status: 'failed', detail: '超时：超时（将重试）' });
    const final = reduceTimeline([], env('attempt_failed', { callNo: 6, callKind: 'tool', subClass: 'invalid_params', message: '参数错', willRetry: false }));
    expect(final[0]).toMatchObject({ status: 'failed', detail: '工具参数不合法：参数错' });
  });

  it('模型条目：model_call_completed → 模型名 / 耗时 / token；attempt_failed(model) → failed', () => {
    const ok = reduceTimeline([], env('model_call_completed', { callNo: 1, callKind: 'model', modelId: 'glm-4.6', latencyMs: 1200, usage: { inputTokens: 10, outputTokens: 20 } }));
    expect(ok[0]).toMatchObject({ kind: 'model', callNo: 1, modelId: 'glm-4.6', latencyMs: 1200, status: 'ok', usage: { inputTokens: 10, outputTokens: 20 } });
    const bad = reduceTimeline([], env('attempt_failed', { callNo: 2, callKind: 'model', subClass: 'provider_error', message: '5xx', willRetry: false }));
    expect(bad[0]).toMatchObject({ kind: 'model', callNo: 2, status: 'failed', detail: '模型服务返回错误：5xx' });
    const noUsage = reduceTimeline([], env('model_call_completed', { callNo: 3, callKind: 'model' }));
    expect(noUsage[0]).toMatchObject({ kind: 'model', modelId: null, latencyMs: null, usage: null });
  });

  it('标记事件：挂起（审批 / 委托等待含子任务）/ 审批决议 / 续跑 / 失败 / 取消；其它事件忽略', () => {
    const paused = reduceTimeline([], env('task_paused', { reason: 'high_risk_tool' }));
    expect(paused[0]).toMatchObject({ kind: 'marker', text: CHAT_COPY.markerPausedApproval, childTaskId: null });
    const deleg = reduceTimeline([], env('task_paused', { reason: 'delegation_child_wait', childTaskId: 'task-child' }));
    expect(deleg[0]).toMatchObject({ kind: 'marker', text: CHAT_COPY.markerPausedDelegation, childTaskId: 'task-child' });
    expect(reduceTimeline([], env('task_paused', { reason: 'other_reason' }))[0]).toMatchObject({ kind: 'marker', text: '已暂停：other_reason' });
    expect(reduceTimeline([], env('approval_decided', { decision: 'approved' }))[0]).toMatchObject({ text: CHAT_COPY.markerApproved });
    expect(reduceTimeline([], env('approval_decided', { decision: 'denied' }))[0]).toMatchObject({ text: CHAT_COPY.markerDenied });
    expect(reduceTimeline([], env('approval_decided', { decision: 'superseded' }))[0]).toMatchObject({ text: CHAT_COPY.markerSuperseded });
    expect(reduceTimeline([], env('approval_decided', { decision: 'weird' }))[0]).toMatchObject({ text: '审批已决议：weird' });
    expect(reduceTimeline([], env('task_resumed'))[0]).toMatchObject({ text: CHAT_COPY.markerResumed });
    expect(reduceTimeline([], env('task_failed', { failureClass: 'Model', subClass: 'provider_error' }))[0]).toMatchObject({ text: '模型调用失败（模型服务返回错误）' });
    expect(reduceTimeline([], env('task_cancelled', { cancelReason: 'user' }))[0]).toMatchObject({ text: CHAT_COPY.cancelUser });
    expect(reduceTimeline([], env('task_created'))).toEqual([]);
    expect(reduceTimeline([], env('approval_requested', { requestId: 'r' }))).toMatchObject([{ kind: 'approval', requestId: 'r' }]); // 审批元数据条目（不展示，approvalOf 消费）
  });

  it('statusOfEvent：标记事件推进回合状态（started / resumed → running，paused，三终态）；非标记事件 → null', () => {
    expect(statusOfEvent('task_started')).toBe('running');
    expect(statusOfEvent('task_resumed')).toBe('running');
    expect(statusOfEvent('task_paused')).toBe('paused');
    expect(statusOfEvent('task_succeeded')).toBe('succeeded');
    expect(statusOfEvent('task_failed')).toBe('failed');
    expect(statusOfEvent('task_cancelled')).toBe('cancelled');
    expect(statusOfEvent('model_call_completed')).toBeNull();
  });

  it('reply：task_succeeded.output 的 reply 字符串 / 纯字符串 / 其它对象 JSON 化；无 output → 空', () => {
    expect(replyOf(reduceTimeline([], env('task_succeeded', { output: { reply: '你好' } })))).toBe('你好');
    expect(replyOf(reduceTimeline([], env('task_succeeded', { output: '直接文本' })))).toBe('直接文本');
    expect(replyOf(reduceTimeline([], env('task_succeeded', { output: { a: 1 } })))).toBe('{"a":1}');
    expect(replyOf(reduceTimeline([], env('task_succeeded', {})))).toBe('');
    expect(replyOf([])).toBe('');
  });

  it('approvalOf：approval_requested → 待审批；approval_decided 增量覆盖 decision；无事件沿用回合投影；两者皆无 → null', () => {
    const base = { requestId: 'r1', toolId: 'l3-op', decision: 'pending', decidedAt: null, timeoutAt: '2030-01-01T00:00:00.000Z', callRef: '3' };
    expect(approvalOf([], null)).toBeNull();
    expect(approvalOf([], base)).toBe(base);
    const requested = reduceTimeline([], env('approval_requested', { requestId: 'r9', toolId: 'docs', riskLevel: 'L3', timeoutAt: '2030-01-01T00:00:00.000Z', callRef: '7' }));
    expect(approvalOf(requested, base)).toEqual({ requestId: 'r9', toolId: 'docs', decision: 'pending', decidedAt: null, timeoutAt: '2030-01-01T00:00:00.000Z', callRef: '7' });
    const decided = reduceTimeline(requested, env('approval_decided', { requestId: 'r9', decision: 'approved' }));
    expect(approvalOf(decided, base)).toEqual({ requestId: 'r9', toolId: 'docs', decision: 'approved', decidedAt: decided[1].timestamp, timeoutAt: '2030-01-01T00:00:00.000Z', callRef: '7' });
    expect(approvalOf(reduceTimeline([], env('approval_decided', { requestId: 'r2', decision: 'denied' })), base)).toMatchObject({ requestId: 'r2', decision: 'denied', toolId: base.toolId });
    // 决议事件无 requestId：沿用当前请求只改 decision；无基线亦无请求 → null；有 requestId 但无基线 → 以事件为准（toolId 空）
    expect(approvalOf(reduceTimeline([], env('approval_decided', { decision: 'approved' })), base)).toEqual({ ...base, decision: 'approved', decidedAt: '2026-12-17T09:00:01.000Z' });
    expect(approvalOf(reduceTimeline([], env('approval_decided', { decision: 'approved' })), null)).toBeNull();
    expect(approvalOf(reduceTimeline([], env('approval_decided', { requestId: 'r7', decision: 'denied' })), null)).toEqual({ requestId: 'r7', toolId: '', decision: 'denied', decidedAt: '2026-12-17T09:00:01.000Z', timeoutAt: null, callRef: null });
  });

  it('approvalOf：流内只见 approval_requested（pending）而回合投影已决议 → 以投影决议为准（单向，不回退）', () => {
    const pending = reduceTimeline([], env('approval_requested', { requestId: 'r9', toolId: 'docs', riskLevel: 'L3', timeoutAt: '2030-01-01T00:00:00.000Z', callRef: '7' }));
    const projected = { requestId: 'r9', toolId: 'docs', decision: 'approved', decidedAt: '2026-12-17T09:00:02.000Z', timeoutAt: '2030-01-01T00:00:00.000Z', callRef: '7' };
    expect(approvalOf(pending, projected)).toMatchObject({ requestId: 'r9', decision: 'approved', decidedAt: '2026-12-17T09:00:02.000Z' });
    // 流内已见决议 → 较旧的 pending 投影不覆盖
    const decided = reduceTimeline(pending, env('approval_decided', { requestId: 'r9', decision: 'denied' }));
    expect(approvalOf(decided, { ...projected, decision: 'pending', decidedAt: null })).toMatchObject({ decision: 'denied' });
    // 请求号不同（新请求）→ 不混用
    expect(approvalOf(pending, { ...projected, requestId: 'r-other' })).toMatchObject({ requestId: 'r9', decision: 'pending' });
  });

  it('decodeSseData：trace / done / error 三帧 JSON 解码；坏 JSON 与其它 event → ignored', () => {
    const trace = decodeSseData({ event: 'trace', data: '{"eventId":"e1","eventType":"task_created"}', id: '' });
    expect(trace).toEqual({ kind: 'trace', envelope: { eventId: 'e1', eventType: 'task_created' } });
    expect(decodeSseData({ event: 'done', data: '{"turnId":"t","taskId":"k","taskStatus":"running"}', id: '' })).toEqual({ kind: 'done', taskStatus: 'running' });
    expect(decodeSseData({ event: 'error', data: '{"code":"internal_error","message":"boom"}', id: '' })).toEqual({ kind: 'error', message: 'boom' });
    expect(decodeSseData({ event: 'error', data: '{"code":"x"}', id: '' })).toEqual({ kind: 'error', message: CHAT_COPY.streamErrorFallback });
    expect(decodeSseData({ event: 'trace', data: '{bad', id: '' })).toEqual({ kind: 'ignored' });
    expect(decodeSseData({ event: 'trace', data: '7', id: '' })).toEqual({ kind: 'ignored' });
    expect(decodeSseData({ event: 'ping', data: '{}', id: '' })).toEqual({ kind: 'ignored' });
  });
});

// 第八阶段批次 8E（8B-0 §5.3；TASK-479）：运行中回合的「已运行时长 / 最近事件时间」文案。
//   时长起点 = 任务行进入 running 的时刻 startedAt（缺省才回落回合创建时刻）；最近事件 = lastTraceAt，尚无事件时回落回合创建时刻并明示。
describe('8E runningProgressText / formatElapsed（运行中回合进度文案）', () => {
  const base = turn({ turnId: 'r', taskStatus: 'running', createdAt: '2026-12-17T09:00:00.000Z', startedAt: '2026-12-17T09:58:35.000Z' });

  it('formatElapsed：秒 / 分秒 / 小时分 / 天小时；负数与非法值按 0', () => {
    expect(formatElapsed(0)).toBe('0 秒');
    expect(formatElapsed(5_999)).toBe('5 秒');
    expect(formatElapsed(65_000)).toBe('1 分 05 秒');
    expect(formatElapsed(7_383_000)).toBe('2 小时 03 分');
    expect(formatElapsed(93_600_000)).toBe('1 天 02 小时');
    expect(formatElapsed(-5)).toBe('0 秒');
    expect(formatElapsed(Number.NaN)).toBe('0 秒');
  });

  it('运行中：已运行时长（自 startedAt）+ 最近事件时间', () => {
    expect(runningProgressText(base, '2026-12-17T09:59:30.000Z', NOW)).toBe(`已运行 1 分 25 秒 · 最近事件 ${formatTimestamp('2026-12-17T09:59:30.000Z')}`);
  });

  it('尚无事件 → 回落回合创建时间并明示；startedAt 缺失 → 时长自回合创建时刻起算', () => {
    const fallback = runningProgressText(base, null, NOW);
    expect(fallback).toContain('回合创建时间');
    expect(fallback).toContain(formatTimestamp('2026-12-17T09:00:00.000Z'));
    expect(fallback).not.toContain('最近事件');
    expect(runningProgressText({ ...base, startedAt: null }, null, NOW)).toContain('已运行 1 小时 00 分');
    expect(runningProgressText({ ...base, startedAt: 'not-a-time' }, null, NOW)).toContain('已运行 1 小时 00 分');
    // 起跑时刻与创建时刻都无法解析 → 不显示进度行（不渲染 NaN）
    expect(runningProgressText({ ...base, startedAt: null, createdAt: 'not-a-time' }, null, NOW)).toBeNull();
  });

  it('非 running（排队 / 暂停 / 终态）→ null', () => {
    for (const taskStatus of ['queued', 'paused', 'succeeded', 'failed', 'cancelled']) {
      expect(runningProgressText({ ...base, taskStatus }, null, NOW)).toBeNull();
    }
  });

  it('asTurn：startedAt 解析（字符串保留 / 缺失与非字符串 → null）', () => {
    const detail = parseConversationDetail({ ok: true, conversation: { conversationId: 'c', agentId: 'chat-a', title: null, createdAt: 't', lastTurnAt: null }, turns: [{ turnId: 'a', taskId: 'k', taskStatus: 'running', createdAt: 't', startedAt: '2026-12-17T09:58:35.123456789Z' }, { turnId: 'b', taskId: 'k', taskStatus: 'queued', createdAt: 't' }, { turnId: 'c', taskId: 'k', taskStatus: 'queued', createdAt: 't', startedAt: 7 }] });
    expect(detail.turns.map((t) => t.startedAt)).toEqual(['2026-12-17T09:58:35.123456789Z', null, null]);
  });

  it('文案守卫：新增文案经 CHAT_COPY 单声明，不含禁用措辞', () => {
    const all = `${CHAT_COPY.turnElapsed}\n${CHAT_COPY.turnLastEvent}\n${CHAT_COPY.turnLastEventFallback}`;
    expect(CHAT_COPY.turnElapsed).toContain('{elapsed}');
    expect(all).not.toMatch(/正在输入|正在生成|自动路由|自动分派/);
  });
});

describe('8E R1（TASK-479）：续跑后的已运行时长', () => {
  it('续跑后：起点为续跑时刻，已运行时长为 0 秒附近；沿用首次起跑时刻会把暂停时长算进去（对照）', () => {
    const base = turn({ turnId: 'r1', taskStatus: 'running', createdAt: '2026-12-17T09:00:00.000Z', startedAt: '2026-12-17T09:58:35.000Z' });
    const resumedAt = '2026-12-17T10:05:00.000Z';
    const now = Date.parse(resumedAt) + 50;
    expect(runningProgressText({ ...base, startedAt: resumedAt }, resumedAt, now)).toContain('已运行 0 秒');
    expect(runningProgressText({ ...base, startedAt: resumedAt }, resumedAt, now)).not.toContain('暂停');
    // 对照：服务端若仍给出首次起跑时刻，同一时刻会显示 6 分 25 秒——这正是 R1 要修的口径
    expect(runningProgressText({ ...base, startedAt: base.startedAt }, resumedAt, now)).toContain('已运行 6 分 25 秒');
  });
});
