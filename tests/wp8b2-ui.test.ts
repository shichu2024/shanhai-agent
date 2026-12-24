import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { mountChatConversationPage } from '../src/portal/ui/chatConversationPage.js';
import type { PageCtx } from '../src/portal/ui/pageCtx.js';
import { reduceTimeline, type TimelineEntry, type TraceEnvelopeLike } from '../src/portal/ui/chatTimeline.js';
import { CHAT_COPY, parseConversationDetail, type ChatChild } from '../src/portal/ui/chatData.js';
import { turnCardHtml } from '../src/portal/ui/chatView.js';
import { jsonResponse, makeSessionStorageStub, stubDoc, stubViewEl, fakeTimerHost, type StubEl, type FakeTimer } from './wp7-3-mount-stubs.js';

// 第八阶段批次 8B-2（设计 V0.3a §12.5 / §12.7 ③④；TASK-455）：UI 面——对话内「先子后父」编排。
//   子卡片：待审批 → 批准 / 驳回（走既有审批端点）；已批准且 Paused →「续跑子回合」（续跑端点 body { target: 'child' }）；
//   驳回 / 取消 → 子卡片如实呈现，根回合可续跑；子回合全部结束 → 根卡片「续跑主回合」（body { target: 'root' }）；
//   worker 二次委托被运行期拒绝 → 子卡片时间线如实给出拒绝原因；路由 Agent 的静态委托白名单在对话页明示。
//   TASK-449 ①：续跑派发窗口（槽位已占、任务行仍 Paused）页内不再短暂回显「可续跑」+「续跑」按钮。

const NOW = Date.parse('2026-12-19T10:00:00.000Z');
const RECENT = new Date(NOW - 60_000).toISOString();
const BOOTSTRAP = {
  ok: true, defaultAgentId: 'chat-a',
  agents: [
    { agentId: 'chat-a', versionId: 'v1', version: 1, name: '主助手', chatCompatible: true, delegateTargets: ['chat-b'] },
    { agentId: 'chat-b', versionId: 'v1', version: 1, name: '工作助手', chatCompatible: true, delegateTargets: [] },
  ],
  provider: { name: 'demo', demo: true }, busy: false, hasPendingQueue: false,
};
const CONVERSATION = { conversationId: 'conv-1', agentId: 'chat-a', title: null, createdAt: RECENT, lastTurnAt: null };
const PENDING = { requestId: 'apr-c', toolId: 'work-confirm', decision: 'pending', decidedAt: null, timeoutAt: RECENT, callRef: '2' };
const APPROVED = { ...PENDING, decision: 'approved', decidedAt: RECENT };
const DENIED = { ...PENDING, decision: 'denied', decidedAt: RECENT };

function childJson(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { taskId: 'kc', agentId: 'chat-b', agentName: '工作助手', status: 'paused', terminalFailureClass: null, cancelReason: null, reply: null, replyTruncated: false, approval: null, queued: false, resuming: false, ...extra };
}
function turnJson(partial: Record<string, unknown> = {}): Record<string, unknown> {
  return { turnId: 't1', turnNo: 1, taskId: 'k-t1', agentId: 'chat-a', agentName: '主助手', userMessage: '请委托处理', taskStatus: 'paused', createdAt: RECENT, terminalFailureClass: null, cancelReason: null, approval: null, queued: false, resuming: false, ...partial };
}
const delegating = (children: Record<string, unknown>[], root: Record<string, unknown> = {}): Record<string, unknown> => turnJson({ ...root, delegation: { childTaskIds: children.map((c) => c.taskId), children } });
const detailOf = (turns: Record<string, unknown>[]) => ({ ok: true, conversation: CONVERSATION, participants: [{ agentId: 'chat-a', role: 'primary', name: '主助手' }], turns });
/** 回合卡片顶部的成功回执文本（回合反馈区；子卡片自身的在途提示文案与之相同，须按位置区分） */
const receiptOf = (html: string): string | null => /<div class="feedback feedback--success" role="status"><p class="feedback__text">([^<]*)<\/p>/.exec(html)?.[1] ?? null;

let seq = 0;
function env(taskId: string, eventType: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  seq += 1;
  return { eventId: `e${seq}`, timestamp: RECENT, traceId: taskId, taskId, agentId: taskId === 'k-t1' ? 'chat-a' : 'chat-b', agentVersionId: 'v', specContentHash: 'h', eventType, callNo: 0, callKind: null, attemptNo: 0, ...extra };
}

describe('8B-2 数据面：resuming / delegateTargets 解析', () => {
  it('parseConversationDetail：回合与子任务的 resuming / queued 缺失 → false；bootstrap agents[].delegateTargets 缺失 → []、坏项丢弃', () => {
    const d = parseConversationDetail(detailOf([delegating([childJson({ resuming: true })], { resuming: true })]));
    expect(d.turns[0].resuming).toBe(true);
    expect(d.turns[0].delegation!.children[0]).toMatchObject({ queued: false, resuming: true });
    const missing = parseConversationDetail(detailOf([{ ...turnJson(), resuming: undefined, delegation: { childTaskIds: ['kc'], children: [{ taskId: 'kc' }] } }])).turns[0];
    expect(missing.resuming).toBe(false);
    expect(missing.delegation!.children[0]).toMatchObject({ queued: false, resuming: false });
  });
});

describe('8B-2 视图：子卡片编排与根回合续跑入口', () => {
  const base = { turn: parseConversationDetail(detailOf([turnJson()])).turns[0], entries: [], approval: null, streamError: null, fallbackPolling: false, feedback: null, lastTraceAt: null, logFile: null, resuming: null, disconnected: false, zombie: false };
  const mkChild = (over: Record<string, unknown>): ChatChild => parseConversationDetail(detailOf([delegating([childJson(over)])])).turns[0].delegation!.children[0];
  const cardOf = (child: ChatChild, root: Record<string, unknown> = {}, entries: TimelineEntry[] = []): { root: string; child: string } => {
    const html = turnCardHtml({ ...base, turn: parseConversationDetail(detailOf([delegating([childJson()], root)])).turns[0], children: [{ child, entries }] }, { slotBusy: false });
    const at = html.indexOf('<section class="chat-child"');
    return { root: html.slice(0, at), child: html.slice(at) };
  };

  it('子任务待审批 → 子卡片内出批准 / 驳回按钮（既有审批端点；带 requestId、回合与子任务标识），不再只读', () => {
    const { child } = cardOf(mkChild({ approval: PENDING }));
    expect(child).toContain(CHAT_COPY.childApprovalPending);
    expect(child).not.toContain('chat-approval--readonly');
    expect(child).toContain(`data-action="approve" data-request-id="apr-c" data-turn-id="t1" data-child-task-id="kc"`);
    expect(child).toContain(`data-action="deny" data-request-id="apr-c" data-turn-id="t1" data-child-task-id="kc"`);
    expect(child).not.toContain('data-action="resume-child"');
  });

  it('子任务审批已批准且 Paused →「续跑子回合」按钮；续跑中 / 排队中 → 无按钮并如实说明；运行中 / 终态 → 无按钮', () => {
    const ready = cardOf(mkChild({ approval: APPROVED })).child;
    expect(ready).toContain(CHAT_COPY.childApprovalApproved);
    expect(ready).toContain(`data-action="resume-child" data-turn-id="t1" data-task-id="kc"`);
    for (const over of [{ resuming: true }, { queued: true }]) {
      const c = cardOf(mkChild({ approval: APPROVED, ...over })).child;
      expect(c).not.toContain('data-action="resume-child"');
      expect(c).toContain(over.resuming ? CHAT_COPY.childResuming : CHAT_COPY.childQueued);
    }
    expect(cardOf(mkChild({ approval: APPROVED, status: 'running' })).child).not.toContain('data-action=');
    expect(cardOf(mkChild({ status: 'succeeded', reply: '子任务回答' })).child).not.toContain('data-action=');
  });

  it('子任务被驳回 / 被取消 → 子卡片如实呈现（驳回说明、取消原因），无操作按钮', () => {
    const denied = cardOf(mkChild({ approval: DENIED, status: 'cancelled', cancelReason: 'approval_denied' })).child;
    expect(denied).toContain(CHAT_COPY.approvalDenied);
    expect(denied).toContain(CHAT_COPY.cancelApprovalDenied);
    expect(denied).not.toContain('data-action=');
    const cancelled = cardOf(mkChild({ status: 'cancelled', cancelReason: 'superseded' })).child;
    expect(cancelled).toContain(CHAT_COPY.cancelSuperseded);
    expect(cancelled).not.toContain('data-action=');
  });

  it('根回合：子回合等待处置 → 说明先处置子任务、根不出「续跑」；子回合全部结束且根审批已批准 →「子回合已结束，续跑主回合」+ 续跑按钮', () => {
    const waiting = cardOf(mkChild({ approval: PENDING }), { approval: APPROVED }).root;
    expect(waiting).toContain('子任务等待处置');
    expect(waiting).toContain(CHAT_COPY.rootWaitingChildren);
    expect(waiting).not.toContain('data-action="resume"');
    const done = cardOf(mkChild({ status: 'succeeded', reply: '子任务回答' }), { approval: APPROVED }).root;
    expect(done).toContain(CHAT_COPY.rootAfterChildren);
    expect(done).toContain('data-action="resume"');
    // 未委托回合的可续跑文案与按钮不变
    const plain = turnCardHtml({ ...base, turn: parseConversationDetail(detailOf([turnJson({ approval: APPROVED, delegation: null })])).turns[0] }, { slotBusy: false });
    expect(plain).toContain(CHAT_COPY.approvalApproved);
    expect(plain).toContain('data-action="resume"');
    expect(plain).not.toContain(CHAT_COPY.rootAfterChildren);
  });

  it('根回合「续跑主回合」：槽位占用且续跑已排队 → 无按钮并显示排队说明（沿 TASK-448 口径）', () => {
    const html = turnCardHtml({ ...base, turn: parseConversationDetail(detailOf([delegating([childJson({ status: 'succeeded' })], { approval: APPROVED, queued: true })])).turns[0], children: [] }, { slotBusy: true });
    expect(html).not.toContain('data-action="resume"');
    expect(html).toContain(CHAT_COPY.approvalApprovedQueued);
  });

  it('worker 二次委托被运行期拒绝 → 子卡片时间线如实给出拒绝原因（policy_denied 的 reasonCode 与说明，动态文本转义）', () => {
    const message = '委托被拒（reason=delegation_depth）：发起任务 delegationDepth=1，再委托将达 2 > 上限 1（二次委托风暴封闭，§4.4）<script>';
    let entries: TimelineEntry[] = reduceTimeline([], env('kc', 'tool_call_requested', { callNo: 1, callKind: 'tool', toolId: 'task-delegate' }) as TraceEnvelopeLike);
    entries = reduceTimeline(entries, env('kc', 'policy_denied', { callNo: 1, callKind: 'tool', toolId: 'task-delegate', reasonCode: 'risk_level_blocked', message }) as TraceEnvelopeLike);
    const { child, root } = cardOf(mkChild({ status: 'failed', terminalFailureClass: 'Tool(PolicyDenied)' }), {}, entries);
    expect(child).toContain('risk_level_blocked：委托被拒（reason=delegation_depth）');
    expect(child).toContain('&lt;script&gt;');
    expect(child).not.toContain('<script>');
    expect(root).not.toContain('delegation_depth'); // 只在子卡片，不进根时间线
  });

  it('路由 Agent 的静态委托白名单在参与者区明示（来自已发布 Spec；添加参与者不扩大）；未声明委托的 Agent 不出白名单行', async () => {
    const html = await conversationHtml({ '/api/chat/bootstrap': BOOTSTRAP, '/api/chat/conversations/conv-1': detailOf([turnJson({ taskStatus: 'succeeded' })]), '/api/tasks/k-t1/events': [] });
    const at = html.indexOf('chat-participants');
    const section = html.slice(at, html.indexOf('</section>', at));
    expect(section).toContain(CHAT_COPY.delegateTargetsHint);
    expect(section).toContain(`<span class="mono">chat-b</span>`);
    expect(section.split(CHAT_COPY.delegateTargetsLabel)).toHaveLength(2); // 仅主助手一行
    const none = await conversationHtml({ '/api/chat/bootstrap': { ...BOOTSTRAP, agents: BOOTSTRAP.agents.map((a) => ({ ...a, delegateTargets: [] })) }, '/api/chat/conversations/conv-1': detailOf([turnJson({ taskStatus: 'succeeded' })]), '/api/tasks/k-t1/events': [] });
    expect(none).not.toContain(CHAT_COPY.delegateTargetsLabel);
  });
});

// ---------- 控制器 ----------

interface StreamHandle { response: Response }

function emptyStream(): StreamHandle {
  return { response: new Response(new ReadableStream({ start: (c) => c.close() }), { status: 200, headers: { 'content-type': 'text/event-stream' } }) };
}

interface Harness { ctx: PageCtx; view: StubEl; calls: string[]; posted: Array<{ path: string; body: unknown }>; timers: FakeTimer[] }

function makeCtx(routes: Record<string, unknown>): Harness {
  const view = stubViewEl();
  const doc = stubDoc();
  const { host, timers } = fakeTimerHost();
  const calls: string[] = [];
  const posted: Array<{ path: string; body: unknown }> = [];
  const fetchImpl = vi.fn(async (path: string, init: RequestInit) => {
    calls.push(path);
    if (init.method === 'POST') posted.push({ path, body: JSON.parse(String(init.body)) });
    if (path.endsWith('/stream')) return emptyStream().response;
    const hit = routes[path];
    // jsonResponse 桩是鸭子类型（ok / status / json），非 Response 实例：按形态识别
    const value = typeof hit === 'function' ? (hit as () => unknown)() : hit;
    if (typeof value === 'object' && value !== null && typeof (value as { json?: unknown }).json === 'function') return value as Response;
    return jsonResponse(value ?? { ok: false, code: 'not_found', message: 'no route' }, value === undefined ? 404 : 200);
  });
  const ctx: PageCtx = { doc: doc as unknown as Document, view: view as unknown as HTMLElement, fetchImpl: fetchImpl as unknown as typeof fetch, timerHost: host, confirmBox: () => true, now: () => NOW };
  return { ctx, view, calls, posted, timers };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    for (let j = 0; j < 8; j += 1) await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
  }
}
function click(view: StubEl, dataset: Record<string, string>): void {
  for (const fn of [...(view.listeners.get('click') ?? [])]) fn({ preventDefault: () => {}, target: { closest: (sel: string) => (sel === '[data-action]' ? { dataset } : null) } });
}

/** 触发页面当前挂起的全部假定时器（受理后的补刷 / 在途轮询），并等异步落定 */
async function fireTimers(h: Harness): Promise<void> {
  for (const t of [...h.timers]) t.fn();
  await flush();
}

async function conversationHtml(routes: Record<string, unknown>): Promise<string> {
  const h = makeCtx(routes);
  const page = mountChatConversationPage(h.ctx, 'conv-1');
  await flush();
  const html = h.view.innerHTML;
  page.destroy();
  return html;
}

beforeEach(() => { vi.stubGlobal('sessionStorage', makeSessionStorageStub({ 'shanhai-portal-token': 'tok' })); });
afterEach(() => { vi.unstubAllGlobals(); seq = 0; });

describe('8B-2 会话页控制器：页内批准 / 驳回 / 续跑子回合 / 续跑主回合', () => {
  it('子卡片批准 → POST /api/approvals/:id/approve；随后「续跑子回合」→ POST 续跑端点 body { target: "child" }，成功反馈落在所属回合', async () => {
    let detail = detailOf([delegating([childJson({ approval: PENDING })])]);
    const h = makeCtx({
      '/api/chat/bootstrap': BOOTSTRAP,
      '/api/chat/conversations/conv-1': () => detail,
      '/api/tasks/k-t1/events': [],
      '/api/tasks/kc/events': [],
      '/api/approvals/apr-c/approve': { ok: true, requestId: 'apr-c', taskId: 'kc', decision: 'approved', taskStatus: 'paused' },
      '/api/chat/conversations/conv-1/turns/t1/resume': { ok: true, taskId: 'kc', pid: 4100, logFile: 'chat-kc.log' },
    });
    const page = mountChatConversationPage(h.ctx, 'conv-1');
    await flush();
    expect(h.view.innerHTML).toContain('data-action="approve" data-request-id="apr-c"');

    click(h.view, { action: 'approve', requestId: 'apr-c', turnId: 't1', childTaskId: 'kc' });
    await flush();
    expect(h.posted).toEqual([{ path: '/api/approvals/apr-c/approve', body: {} }]);
    expect(h.view.innerHTML).toContain(CHAT_COPY.approved);

    detail = detailOf([delegating([childJson({ approval: APPROVED })])]); // 审批决议已落库
    click(h.view, { action: 'refresh' }); // 决议可见后的下一次刷新（轮询 / 操作者刷新同路径）
    await flush();
    // 详情在批准后刷新：子卡片转为「可续跑子回合」
    expect(h.view.innerHTML).toContain('data-action="resume-child"');

    // 续跑子回合受理后的派发窗口（TASK-449 ① 投影：子任务行仍 Paused、槽位已占）
    detail = detailOf([delegating([childJson({ approval: APPROVED, resuming: true })])]);
    click(h.view, { action: 'resume-child', turnId: 't1', taskId: 'kc', childTaskId: 'kc' });
    await flush();
    expect(h.posted[1]).toEqual({ path: '/api/chat/conversations/conv-1/turns/t1/resume', body: { target: 'child' } });
    expect(h.view.innerHTML).toContain(CHAT_COPY.childResumed);
    // 续跑子回合在途（本地 resuming + 投影 resuming）→ 子卡片显示启动中、不出按钮；子任务离开 paused 后的下一次刷新清除在途态
    expect(h.view.innerHTML).toContain(CHAT_COPY.childResuming);
    expect(h.view.innerHTML).not.toContain('data-action="resume-child"');
    detail = detailOf([delegating([childJson({ approval: APPROVED, status: 'succeeded', reply: '子任务回答' })], { approval: APPROVED })]);
    click(h.view, { action: 'refresh' });
    await flush();
    expect(h.view.innerHTML).not.toContain(CHAT_COPY.childResuming);
    expect(h.view.innerHTML).toContain(CHAT_COPY.rootAfterChildren);
    page.destroy();
  });

  it('「续跑子回合」按钮带的子任务标识不在页面状态内（陈旧节点 / 未知标识）→ 不发请求', async () => {
    const h = makeCtx({
      '/api/chat/bootstrap': BOOTSTRAP,
      '/api/chat/conversations/conv-1': detailOf([delegating([childJson({ approval: APPROVED })])]),
      '/api/tasks/k-t1/events': [],
      '/api/tasks/kc/events': [],
    });
    const page = mountChatConversationPage(h.ctx, 'conv-1');
    await flush();
    click(h.view, { action: 'resume-child', turnId: 't1', taskId: 'kc-stale', childTaskId: 'kc-stale' });
    await flush();
    expect(h.posted).toEqual([]);
    page.destroy();
  });

  it('续跑子回合受理为排队（202 queued:true）→ 反馈与子卡片均显示「排队中」，不出按钮', async () => {
    let detail = detailOf([delegating([childJson({ approval: APPROVED })])]);
    const h = makeCtx({
      '/api/chat/bootstrap': BOOTSTRAP,
      '/api/chat/conversations/conv-1': () => detail,
      '/api/tasks/k-t1/events': [],
      '/api/tasks/kc/events': [],
      '/api/chat/conversations/conv-1/turns/t1/resume': { ok: true, queued: true },
    });
    const page = mountChatConversationPage(h.ctx, 'conv-1');
    await flush();
    detail = detailOf([delegating([childJson({ approval: APPROVED, queued: true })])]); // 受理后：投影为排队中
    click(h.view, { action: 'resume-child', turnId: 't1', taskId: 'kc', childTaskId: 'kc' });
    await flush();
    expect(h.posted).toEqual([{ path: '/api/chat/conversations/conv-1/turns/t1/resume', body: { target: 'child' } }]);
    expect(h.view.innerHTML).toContain(CHAT_COPY.childQueued);
    expect(h.view.innerHTML).not.toContain(CHAT_COPY.childResumed);
    expect(h.view.innerHTML).not.toContain('data-action="resume-child"');
    page.destroy();
  });

  // TASK-455 二次返修：续跑成功回执是回合上的本地状态，在途态解除（续跑已被状态 / 投影确认）后清除——否则回合或子任务再次挂起后仍挂着「已续跑」
  it('「子回合已续跑」回执随在途态解除而清除：子任务在两次刷新之间再次挂起（等待新的审批，页面从未见到 Running）→ 刷新后不再显示', async () => {
    let detail = detailOf([delegating([childJson({ approval: APPROVED })])]);
    const h = makeCtx({
      '/api/chat/bootstrap': BOOTSTRAP,
      '/api/chat/conversations/conv-1': () => detail,
      '/api/tasks/k-t1/events': [],
      '/api/tasks/kc/events': [],
      '/api/chat/conversations/conv-1/turns/t1/resume': () => {
        detail = detailOf([delegating([childJson({ approval: APPROVED, resuming: true })])]); // 受理后的派发窗口投影
        return { ok: true, taskId: 'kc', pid: 4100, logFile: 'chat-kc.log' };
      },
    });
    const page = mountChatConversationPage(h.ctx, 'conv-1');
    await flush();
    expect(h.view.innerHTML).toContain('data-action="resume-child"');
    click(h.view, { action: 'resume-child', turnId: 't1', taskId: 'kc', childTaskId: 'kc' });
    await flush();
    expect(h.view.innerHTML).toContain(CHAT_COPY.childResumed); // 在途期间保留

    detail = detailOf([delegating([childJson({ approval: PENDING })], { approval: APPROVED })]);
    click(h.view, { action: 'refresh' });
    await flush();
    expect(h.view.innerHTML).not.toContain(CHAT_COPY.childResumed);
    expect(h.view.innerHTML).toContain('data-action="approve" data-request-id="apr-c"'); // 子任务的新审批照常可操作
    page.destroy();
  });

  it('「已续跑」回执随在途态解除而清除：续跑主回合后主回合再次挂起（委托了新的子任务）→ 刷新后不再显示', async () => {
    let detail = detailOf([delegating([childJson({ status: 'succeeded', reply: '子任务回答' })], { approval: APPROVED })]);
    const h = makeCtx({
      '/api/chat/bootstrap': BOOTSTRAP,
      '/api/chat/conversations/conv-1': () => detail,
      '/api/tasks/k-t1/events': [],
      '/api/tasks/kc/events': [],
      '/api/chat/conversations/conv-1/turns/t1/resume': () => {
        detail = detailOf([delegating([childJson({ status: 'succeeded', reply: '子任务回答' })], { approval: APPROVED, resuming: true })]); // 受理后的派发窗口投影
        return { ok: true, taskId: 'k-t1', pid: 4200, logFile: 'chat-k-t1.log' };
      },
    });
    const page = mountChatConversationPage(h.ctx, 'conv-1');
    await flush();
    expect(h.view.innerHTML).toContain('data-action="resume"');
    click(h.view, { action: 'resume', requestId: 'apr-c', turnId: 't1', taskId: 'k-t1' });
    await flush();
    expect(h.posted.at(-1)).toEqual({ path: '/api/chat/conversations/conv-1/turns/t1/resume', body: { target: 'root' } });
    expect(h.view.innerHTML).toContain(CHAT_COPY.resumed); // 在途期间保留

    // 主回合再次挂起：它委托了新的子任务 kc2（等待新的审批 apr-c2）；旧子任务 kc 已终态，不可逆
    detail = detailOf([delegating([childJson({ status: 'succeeded', reply: '子任务回答' }), childJson({ taskId: 'kc2', approval: { ...PENDING, requestId: 'apr-c2', callRef: '4' } })], { approval: APPROVED })]);
    click(h.view, { action: 'refresh' });
    await flush();
    expect(h.view.innerHTML).not.toContain(CHAT_COPY.resumed);
    expect(h.view.innerHTML).toContain('data-action="approve" data-request-id="apr-c2"'); // 主回合的新审批照常可操作
    page.destroy();
  });

  // TASK-455 三次返修（裁决 P2-①）：续跑成功回执挂在回合上、由主回合与所有子任务共享，只能由它对应的那个续跑目标清除
  it('「子回合已续跑」回执只由对应的续跑目标清除：同一回合另有已终态的旧子任务时，新子任务的回执在其在途期间保留，自身解除后才清除', async () => {
    const oldChild = childJson({ taskId: 'kc-old', status: 'succeeded', reply: '旧子任务回答' });
    const newChild = (extra: Record<string, unknown> = {}): Record<string, unknown> => childJson({ taskId: 'kc-new', approval: APPROVED, ...extra });
    let detail = detailOf([delegating([oldChild, newChild()], { approval: APPROVED })]);
    const h = makeCtx({
      '/api/chat/bootstrap': BOOTSTRAP,
      '/api/chat/conversations/conv-1': () => detail,
      '/api/tasks/k-t1/events': [],
      '/api/tasks/kc-old/events': [],
      '/api/tasks/kc-new/events': [],
      '/api/chat/conversations/conv-1/turns/t1/resume': () => {
        detail = detailOf([delegating([oldChild, newChild({ resuming: true })], { approval: APPROVED })]); // 受理后的派发窗口投影
        return { ok: true, taskId: 'kc-new', pid: 4300, logFile: 'chat-kc-new.log' };
      },
    });
    const page = mountChatConversationPage(h.ctx, 'conv-1');
    await flush();
    click(h.view, { action: 'resume-child', turnId: 't1', taskId: 'kc-new', childTaskId: 'kc-new' });
    await flush();
    expect(receiptOf(h.view.innerHTML)).toBe(CHAT_COPY.childResumed); // 旧子任务 kc-old 已终态，不得清掉 kc-new 仍在途的回执

    detail = detailOf([delegating([oldChild, newChild({ status: 'succeeded', reply: '新子任务回答' })], { approval: APPROVED })]);
    click(h.view, { action: 'refresh' });
    await flush();
    expect(receiptOf(h.view.innerHTML)).toBeNull(); // 目标自身解除后清除
    page.destroy();
  });

  it('两个子任务同时在途（先发起者已拉起、后发起者排队，页面显示后发起者的回执）：先发起者解除后，后发起者的回执仍保留', async () => {
    const first = (extra: Record<string, unknown> = {}): Record<string, unknown> => childJson({ approval: APPROVED, ...extra });
    const second = (extra: Record<string, unknown> = {}): Record<string, unknown> => childJson({ taskId: 'kb', approval: APPROVED, ...extra });
    let detail = detailOf([delegating([first(), second()])]);
    let calls = 0;
    const h = makeCtx({
      '/api/chat/bootstrap': BOOTSTRAP,
      '/api/chat/conversations/conv-1': () => detail,
      '/api/tasks/k-t1/events': [],
      '/api/tasks/kc/events': [],
      '/api/tasks/kb/events': [],
      '/api/chat/conversations/conv-1/turns/t1/resume': () => {
        calls += 1;
        if (calls === 1) {
          detail = detailOf([delegating([first({ resuming: true }), second()])]);
          return { ok: true, taskId: 'kc', pid: 4100, logFile: 'chat-kc.log' };
        }
        detail = detailOf([delegating([first({ resuming: true }), second({ queued: true })])]);
        return { ok: true, taskId: 'kb', queued: true };
      },
    });
    const page = mountChatConversationPage(h.ctx, 'conv-1');
    await flush();
    click(h.view, { action: 'resume-child', turnId: 't1', taskId: 'kc', childTaskId: 'kc' });
    await flush();
    click(h.view, { action: 'resume-child', turnId: 't1', taskId: 'kb', childTaskId: 'kb' });
    await flush();
    expect(receiptOf(h.view.innerHTML)).toBe(CHAT_COPY.childQueued); // 回合顶部的回执 = 后发起者（排队）

    // 先发起的 kc 解除（跑到终态）；kb 仍在排队
    detail = detailOf([delegating([first({ status: 'succeeded', reply: 'kc 回答' }), second({ queued: true })])]);
    click(h.view, { action: 'refresh' });
    await flush();
    expect(receiptOf(h.view.innerHTML)).toBe(CHAT_COPY.childQueued); // 先发起者解除不得清掉后发起者的回执
    page.destroy();
  });

  it('续跑子回合后页面自行跟随子任务（根回合始终 Paused、无流可跟）：受理后补刷 + 子任务在途期间轮询 → 子回合结束即出「续跑主回合」并重读子卡片过程，无需手动刷新', async () => {
    let detail = detailOf([delegating([childJson({ approval: APPROVED })])]);
    const childEvents: Record<string, unknown>[] = [];
    const h = makeCtx({
      '/api/chat/bootstrap': BOOTSTRAP,
      '/api/chat/conversations/conv-1': () => detail,
      '/api/tasks/k-t1/events': [],
      '/api/tasks/kc/events': () => [...childEvents],
      '/api/chat/conversations/conv-1/turns/t1/resume': { ok: true, taskId: 'kc', pid: 4100, logFile: 'chat-kc.log' },
    });
    const page = mountChatConversationPage(h.ctx, 'conv-1');
    await flush();
    detail = detailOf([delegating([childJson({ approval: APPROVED, resuming: true })])]); // 受理后：派发窗口（槽位已占、子任务行仍 Paused）
    click(h.view, { action: 'resume-child', turnId: 't1', taskId: 'kc', childTaskId: 'kc' });
    await flush();
    expect(h.view.innerHTML).toContain(CHAT_COPY.childResuming);
    expect(h.timers.map((t) => t.ms)).toEqual([15_000]); // 根回合 Paused → 页面轮询在跑（子任务的变化只能靠它得知）

    // 子进程已取走任务（投影 running）：受理后的补刷清除本地在途态；根回合仍 Paused、无「续跑」
    detail = detailOf([delegating([childJson({ approval: APPROVED, status: 'running' })], { approval: APPROVED })]);
    await fireTimers(h);
    expect(h.view.innerHTML).not.toContain(CHAT_COPY.childResuming);
    expect(h.view.innerHTML).not.toContain('data-action="resume-child"');
    expect(h.view.innerHTML).not.toContain('data-action="resume"');

    // 子回合结束（根回合的 taskStatus 始终是 paused——页面只能靠轮询得知）：出「续跑主回合」，子卡片过程重读
    detail = detailOf([delegating([childJson({ approval: APPROVED, status: 'succeeded', reply: '子任务回答' })], { approval: APPROVED })]);
    childEvents.push(env('kc', 'task_succeeded', { output: { reply: '子任务回答' } }));
    await fireTimers(h);
    expect(h.view.innerHTML).toContain(CHAT_COPY.rootAfterChildren);
    expect(h.view.innerHTML).toContain('data-action="resume"');
    expect(h.view.innerHTML).toContain('子任务回答');
    page.destroy();
  });

  it('流内已见子任务终态后，较旧的投影快照（仍 paused）不回退子卡片状态：不出「续跑子回合」', async () => {
    const h = makeCtx({
      '/api/chat/bootstrap': BOOTSTRAP,
      '/api/chat/conversations/conv-1': () => detailOf([delegating([childJson({ approval: APPROVED })])]),
      '/api/tasks/k-t1/events': [],
      '/api/tasks/kc/events': [env('kc', 'task_started'), env('kc', 'task_succeeded', { output: { reply: '子任务回答' } })],
    });
    const page = mountChatConversationPage(h.ctx, 'conv-1');
    await flush();
    click(h.view, { action: 'refresh' }); // 投影仍是 paused（较旧的快照）
    await flush();
    expect(h.view.innerHTML).toContain('子任务回答');
    expect(h.view.innerHTML).not.toContain('data-action="resume-child"');
    page.destroy();
  });

  it('子卡片驳回 → POST /api/approvals/:id/deny；子回合取消后子卡片如实呈现，根回合出「续跑主回合」', async () => {
    let detail = detailOf([delegating([childJson({ approval: PENDING })])]);
    const h = makeCtx({
      '/api/chat/bootstrap': BOOTSTRAP,
      '/api/chat/conversations/conv-1': () => detail,
      '/api/tasks/k-t1/events': [],
      '/api/tasks/kc/events': [],
      '/api/approvals/apr-c/deny': { ok: true, requestId: 'apr-c', taskId: 'kc', decision: 'denied', taskStatus: 'cancelled', cancelReason: 'approval_denied' },
    });
    const page = mountChatConversationPage(h.ctx, 'conv-1');
    await flush();
    click(h.view, { action: 'deny', requestId: 'apr-c', turnId: 't1', childTaskId: 'kc' });
    await flush();
    expect(h.posted).toEqual([{ path: '/api/approvals/apr-c/deny', body: {} }]);
    expect(h.view.innerHTML).toContain(CHAT_COPY.denied);
    detail = detailOf([delegating([childJson({ approval: DENIED, status: 'cancelled', cancelReason: 'approval_denied' })], { approval: APPROVED })]);
    click(h.view, { action: 'refresh' });
    await flush();
    expect(h.view.innerHTML).toContain(CHAT_COPY.cancelApprovalDenied);
    expect(h.view.innerHTML).toContain(CHAT_COPY.rootAfterChildren);
    expect(h.view.innerHTML).not.toContain('data-action="resume-child"');
    page.destroy();
  });

  it('根回合「续跑」（有子任务）→ body { target: "root" }；未委托回合的续跑 body 仍为 {}（行为不变）', async () => {
    const routes: Record<string, unknown> = {
      '/api/chat/bootstrap': BOOTSTRAP,
      '/api/tasks/k-t1/events': [],
      '/api/chat/conversations/conv-1/turns/t1/resume': { ok: true, taskId: 'k-t1', pid: 4101, logFile: 'chat-k-t1.log' },
    };
    let h = makeCtx({ ...routes, '/api/chat/conversations/conv-1': detailOf([delegating([childJson({ status: 'succeeded', reply: '子任务回答' })], { approval: APPROVED })]) });
    let page = mountChatConversationPage(h.ctx, 'conv-1');
    await flush();
    click(h.view, { action: 'resume', requestId: 'apr-c', turnId: 't1', taskId: 'k-t1' });
    await flush();
    expect(h.posted).toEqual([{ path: '/api/chat/conversations/conv-1/turns/t1/resume', body: { target: 'root' } }]);
    page.destroy();

    h = makeCtx({ ...routes, '/api/chat/conversations/conv-1': detailOf([turnJson({ approval: APPROVED })]) });
    page = mountChatConversationPage(h.ctx, 'conv-1');
    await flush();
    click(h.view, { action: 'resume', requestId: 'apr-c', turnId: 't1', taskId: 'k-t1' });
    await flush();
    expect(h.posted).toEqual([{ path: '/api/chat/conversations/conv-1/turns/t1/resume', body: {} }]);
    page.destroy();
  });

  it('续跑目标判不出唯一（409 resume_target_ambiguous）→ 错误反馈如实显示服务端说明，按钮保留可重试', async () => {
    const h = makeCtx({
      '/api/chat/bootstrap': BOOTSTRAP,
      '/api/chat/conversations/conv-1': detailOf([delegating([childJson({ taskId: 'ka', approval: APPROVED }), childJson({ taskId: 'kb', approval: APPROVED })])]),
      '/api/tasks/k-t1/events': [],
      '/api/tasks/ka/events': [],
      '/api/tasks/kb/events': [],
      '/api/chat/conversations/conv-1/turns/t1/resume': jsonResponse({ ok: false, code: 'resume_target_ambiguous', message: '判不出唯一续跑目标：ka、kb' }, 409),
    });
    const page = mountChatConversationPage(h.ctx, 'conv-1');
    await flush();
    click(h.view, { action: 'resume-child', turnId: 't1', taskId: 'ka', childTaskId: 'ka' });
    await flush();
    expect(h.view.innerHTML).toContain('判不出唯一续跑目标：ka、kb');
    expect(h.view.innerHTML).toContain('data-action="resume-child"');
    page.destroy();
  });

  it('TASK-449 ①（页级）：续跑派发窗口——详情返回 paused ∧ resuming=true ∧ queued=false → 不出「续跑」按钮，显示「续跑中」', async () => {
    const html = await conversationHtml({
      '/api/chat/bootstrap': BOOTSTRAP,
      '/api/chat/conversations/conv-1': detailOf([turnJson({ approval: APPROVED, resuming: true })]),
      '/api/tasks/k-t1/events': [],
    });
    expect(html).toContain(CHAT_COPY.approvalApprovedResuming);
    expect(html).not.toContain('data-action="resume"');
    // 派发前（可续跑）对照：按钮存在
    const ready = await conversationHtml({ '/api/chat/bootstrap': BOOTSTRAP, '/api/chat/conversations/conv-1': detailOf([turnJson({ approval: APPROVED })]), '/api/tasks/k-t1/events': [] });
    expect(ready).toContain('data-action="resume"');
  });

  it('主回合续跑后子进程在两次轮询之间退出、回合因委托再次挂起（页面从未见到 Running）：投影 paused ∧ resuming=false ∧ queued=false → 解除本地在途态，不拦「续跑子回合」；子回合结束后出「续跑主回合」', async () => {
    let detail = detailOf([turnJson({ approval: APPROVED })]); // 委托审批已批准、尚未续跑
    let resumes = 0;
    const h = makeCtx({
      '/api/chat/bootstrap': BOOTSTRAP,
      '/api/chat/conversations/conv-1': () => detail,
      '/api/tasks/k-t1/events': [],
      '/api/tasks/kc/events': [],
      '/api/chat/conversations/conv-1/turns/t1/resume': () => {
        resumes += 1;
        if (resumes === 2) return { ok: true, taskId: 'kc', pid: 4300, logFile: 'chat-kc.log' }; // 续跑子回合
        detail = detailOf([{ ...detail.turns[0], resuming: true }]); // 受理后：派发窗口（委托投影保持）
        return { ok: true, taskId: 'k-t1', pid: 4200, logFile: 'chat-t1.log' };
      },
    });
    const page = mountChatConversationPage(h.ctx, 'conv-1');
    await flush();
    expect(h.view.innerHTML).toContain('data-action="resume"');
    click(h.view, { action: 'resume', requestId: 'apr-c' });
    await flush();
    // 202 后的首次刷新：派发窗口（槽位已占、任务行仍 Paused）→ 本地在途态保持收口
    expect(h.posted).toEqual([{ path: '/api/chat/conversations/conv-1/turns/t1/resume', body: {} }]);
    expect(h.view.innerHTML).not.toContain('data-action="resume"');
    expect(h.view.innerHTML).toContain(CHAT_COPY.approvalApprovedResuming);

    // 子进程委托后再次挂起并退出——两次轮询之间发生，页面从未见到 Running；投影已明确不在途 → 在途态解除
    detail = detailOf([delegating([childJson({ approval: APPROVED })], { approval: APPROVED })]);
    await fireTimers(h);
    expect(h.view.innerHTML).not.toContain(CHAT_COPY.approvalApprovedResuming);
    expect(h.view.innerHTML).toContain('data-action="resume-child"'); // 不再被主回合遗留的在途态拦下
    click(h.view, { action: 'resume-child', turnId: 't1', taskId: 'kc', childTaskId: 'kc' });
    await flush();
    expect(h.posted[1]).toEqual({ path: '/api/chat/conversations/conv-1/turns/t1/resume', body: { target: 'child' } });

    // 子回合结束 → 出「续跑主回合」，点击发出续跑主回合请求
    detail = detailOf([delegating([childJson({ approval: APPROVED, status: 'succeeded', reply: '子任务回答' })], { approval: APPROVED })]);
    await fireTimers(h);
    expect(h.view.innerHTML).toContain(CHAT_COPY.rootAfterChildren);
    expect(h.view.innerHTML).toContain('data-action="resume"');
    click(h.view, { action: 'resume', requestId: 'apr-c' });
    await flush();
    expect(h.posted[2]).toEqual({ path: '/api/chat/conversations/conv-1/turns/t1/resume', body: { target: 'root' } });
    expect(h.view.innerHTML).not.toContain('data-action="resume"'); // 再次进入派发窗口
    page.destroy();
  });

  it('续跑子回合的在途态同理：投影 resuming=true 保持收口；子回合再次挂起（投影 paused ∧ resuming=false ∧ queued=false）→ 解除在途态，新审批的批准 / 驳回按钮可见', async () => {
    let detail = detailOf([delegating([childJson({ approval: APPROVED })])]);
    const h = makeCtx({
      '/api/chat/bootstrap': BOOTSTRAP,
      '/api/chat/conversations/conv-1': () => detail,
      '/api/tasks/k-t1/events': [],
      '/api/tasks/kc/events': [],
      '/api/chat/conversations/conv-1/turns/t1/resume': () => {
        detail = detailOf([delegating([childJson({ approval: APPROVED, resuming: true })])]); // 受理后：派发窗口
        return { ok: true, taskId: 'kc', pid: 4300, logFile: 'chat-kc.log' };
      },
    });
    const page = mountChatConversationPage(h.ctx, 'conv-1');
    await flush();
    click(h.view, { action: 'resume-child', turnId: 't1', taskId: 'kc', childTaskId: 'kc' });
    await flush();
    expect(h.view.innerHTML).toContain(CHAT_COPY.childResuming);
    expect(h.view.innerHTML).not.toContain('data-action="resume-child"');

    detail = detailOf([delegating([childJson({ approval: { ...PENDING, requestId: 'apr-c2', callRef: '4' } })])]);
    await fireTimers(h);
    expect(h.view.innerHTML).not.toContain(CHAT_COPY.childResuming);
    expect(h.view.innerHTML).toContain('data-action="approve" data-request-id="apr-c2"');
    page.destroy();
  });

  it('主回合本地在途（派发窗口）不拦「续跑子回合」：点击照常发出 { target: "child" }，槽位占用由服务端回答（429 portal_busy → 页面给出提示）', async () => {
    let resumeCalls = 0;
    let detail = detailOf([delegating([childJson({ approval: PENDING })], { approval: APPROVED, resuming: true })]);
    const h = makeCtx({
      '/api/chat/bootstrap': BOOTSTRAP,
      '/api/chat/conversations/conv-1': () => detail,
      '/api/tasks/k-t1/events': [],
      '/api/tasks/kc/events': [],
      '/api/chat/conversations/conv-1/turns/t1/resume': () => {
        resumeCalls += 1;
        return resumeCalls === 1 ? { ok: true, taskId: 'k-t1', pid: 4200, logFile: 'chat-t1.log' } : jsonResponse({ ok: false, code: 'portal_busy', message: '另一回合正在执行' }, 429);
      },
    });
    const page = mountChatConversationPage(h.ctx, 'conv-1');
    await flush();
    click(h.view, { action: 'resume', requestId: 'apr-c' });
    await flush();
    expect(h.posted).toEqual([{ path: '/api/chat/conversations/conv-1/turns/t1/resume', body: { target: 'root' } }]);
    expect(h.view.innerHTML).not.toContain('data-action="resume"'); // 主回合本地在途：操作区收口

    // 主回合子进程仍在槽位（投影 resuming=true）；子任务审批已批准、等待续跑
    detail = detailOf([delegating([childJson({ approval: APPROVED })], { approval: APPROVED, resuming: true })]);
    await fireTimers(h);
    expect(h.view.innerHTML).toContain('data-action="resume-child"');
    click(h.view, { action: 'resume-child', turnId: 't1', taskId: 'kc', childTaskId: 'kc' });
    await flush();
    expect(h.posted).toEqual([
      { path: '/api/chat/conversations/conv-1/turns/t1/resume', body: { target: 'root' } },
      { path: '/api/chat/conversations/conv-1/turns/t1/resume', body: { target: 'child' } },
    ]);
    expect(h.view.innerHTML).toContain(CHAT_COPY.portalBusyHint);
    page.destroy();
  });
});
