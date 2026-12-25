import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { mountChatConversationPage } from '../src/portal/ui/chatConversationPage.js';
import type { PageCtx } from '../src/portal/ui/pageCtx.js';
import { frameTarget, mergeChildView, reduceTimeline, type TimelineEntry, type TraceEnvelopeLike } from '../src/portal/ui/chatTimeline.js';
import { CHAT_COPY, parseConversationDetail, type ChatChild } from '../src/portal/ui/chatData.js';
import { turnCardHtml } from '../src/portal/ui/chatView.js';
import { CHAT_CHILD_REPLY_MAX_CHARS } from '../src/portal/childReply.js';
import { jsonResponse, makeSessionStorageStub, stubDoc, stubViewEl, type StubEl } from './wp7-3-mount-stubs.js';

// 第八阶段批次 8B-1b（设计 V0.3 §12.4 / §12.6；TASK-454）：UI 面——
//   会话详情回合 delegation 解析（防御式）、推流帧按 taskId 路由（根帧进根时间线；子任务帧进子卡片，不改根状态 / 根时间线）、
//   委托交接事件入根时间线标记、子卡片（署名 / 状态 / 过程 / 回答 / 失败说明 / 只读审批 / 链接，动态文本全经 esc()）。
//   子级审批只读展示：页内不出批准 / 驳回 / 续跑按钮，处置走既有审批页与子任务详情页（续跑编排归 8B-2）。

const NOW = Date.parse('2026-12-19T10:00:00.000Z');
const RECENT = new Date(NOW - 60_000).toISOString();
const BOOTSTRAP = { ok: true, defaultAgentId: 'chat-a', agents: [{ agentId: 'chat-a', versionId: 'v1', version: 1, name: '主助手', chatCompatible: true }, { agentId: 'chat-b', versionId: 'v1', version: 1, name: '工作助手', chatCompatible: true }], provider: { name: 'demo', demo: true }, busy: false, hasPendingQueue: false };
const CONVERSATION = { conversationId: 'conv-1', agentId: 'chat-a', title: null, createdAt: RECENT, lastTurnAt: null };

let seq = 0;
function env(taskId: string, eventType: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  seq += 1;
  return { eventId: `e${seq}`, timestamp: RECENT, traceId: taskId, taskId, agentId: taskId === 'k-t1' ? 'chat-a' : 'chat-b', agentVersionId: 'v', specContentHash: 'h', eventType, callNo: 0, callKind: null, attemptNo: 0, ...extra };
}
const frame = (e: Record<string, unknown>): string => `event: trace\ndata: ${JSON.stringify(e)}\n\n`;
const done = (taskStatus: string): string => `event: done\ndata: ${JSON.stringify({ turnId: 't1', taskId: 'k-t1', taskStatus })}\n\n`;

function childJson(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { taskId: 'kc', agentId: 'chat-b', agentName: '工作助手', status: 'succeeded', terminalFailureClass: null, cancelReason: null, reply: '子任务回答', replyTruncated: false, approval: null, ...extra };
}
function turnJson(partial: Record<string, unknown> = {}): Record<string, unknown> {
  return { turnId: 't1', turnNo: 1, taskId: 'k-t1', agentId: 'chat-a', agentName: '主助手', userMessage: '请委托处理', taskStatus: 'succeeded', createdAt: RECENT, terminalFailureClass: null, cancelReason: null, approval: null, queued: false, ...partial };
}
const detailOf = (turns: Record<string, unknown>[]) => ({ ok: true, conversation: CONVERSATION, participants: [{ agentId: 'chat-a', role: 'primary', name: '主助手' }], turns });

describe('8B-1b 数据面：delegation 解析 / 帧路由 / 交接标记', () => {
  it('parseConversationDetail 解析 delegation（子任务坏形状丢弃、名称回落 agentId）；缺失 / 形状不对 → null', () => {
    const d = parseConversationDetail(detailOf([turnJson({ delegation: { childTaskIds: ['kc'], children: [childJson(), { taskId: 'kc2', agentId: 7 }, null, 'x'] } })]));
    expect(d.turns[0].delegation).toEqual({
      childTaskIds: ['kc'],
      children: [childJson(), { taskId: 'kc2', agentId: '', agentName: 'kc2', status: '', terminalFailureClass: null, cancelReason: null, reply: null, replyTruncated: false, approval: null, queued: false, resuming: false }].map((c) => ({ ...c, queued: false, resuming: false })),
    });
    expect(parseConversationDetail(detailOf([turnJson()])).turns[0].delegation).toBeNull();
    expect(parseConversationDetail(detailOf([turnJson({ delegation: 'x' })])).turns[0].delegation).toBeNull();
    expect(parseConversationDetail(detailOf([turnJson({ delegation: { childTaskIds: 'kc' } })])).turns[0].delegation).toBeNull();
    const noChild = parseConversationDetail(detailOf([turnJson({ delegation: { childTaskIds: ['ghost'], children: [] } })])).turns[0].delegation;
    expect(noChild?.childTaskIds).toEqual(['ghost']); // 有声明无任务行：投影如实保留清单
    expect(noChild?.children).toEqual([]);
    expect(parseConversationDetail(detailOf([turnJson({ delegation: { childTaskIds: ['kc'] } })])).turns[0].delegation?.children).toEqual([]); // children 缺失 / 非数组 → 空
  });

  it('frameTarget：taskId 命中已知子任务 → child；根帧 / 不带 taskId 的旧帧 / 未知 taskId → root', () => {
    const known = new Set(['kc']);
    expect(frameTarget('k-t1', { eventId: 'e', eventType: 'task_started', timestamp: 't', taskId: 'kc' }, known)).toBe('child');
    expect(frameTarget('k-t1', { eventId: 'e', eventType: 'task_started', timestamp: 't', taskId: 'k-t1' }, known)).toBe('root');
    expect(frameTarget('k-t1', { eventId: 'e', eventType: 'task_started', timestamp: 't' }, known)).toBe('root');
    expect(frameTarget('k-t1', { eventId: 'e', eventType: 'task_started', timestamp: 't', taskId: 'other' }, known)).toBe('root');
  });

  it('mergeChildView：流内状态 / 审批 / 回答优先，缺项回落投影', () => {
    const base: ChatChild = childJson({ status: 'running', reply: null }) as unknown as ChatChild;
    expect(mergeChildView(base, { status: null, approval: null, reply: '' })).toEqual(base);
    const approval = { requestId: 'r1', toolId: 't', decision: 'pending', decidedAt: null, timeoutAt: null, callRef: '1' };
    expect(mergeChildView(base, { status: 'succeeded', approval, reply: '流内回答' })).toEqual({ ...base, status: 'succeeded', approval, reply: '流内回答', replyTruncated: false });
    expect(mergeChildView({ ...base, replyTruncated: true } as ChatChild, { status: null, approval: null, reply: '' }).replyTruncated).toBe(true);
  });

  it('mergeChildView：流内回答与投影同一上限（同一常量）——超过上限截断并保留截断提示；未超限不提示', () => {
    const base: ChatChild = childJson({ status: 'running', reply: null }) as unknown as ChatChild;
    const over = '囧'.repeat(CHAT_CHILD_REPLY_MAX_CHARS + 2000);
    const long = mergeChildView(base, { status: 'succeeded', approval: null, reply: over });
    expect(long.reply).toHaveLength(CHAT_CHILD_REPLY_MAX_CHARS); // 反例：原样超长
    expect(long.replyTruncated).toBe(true); // 反例：写死 false
    // 投影已截断（恰到上限 + 提示）被子事件重读覆盖：仍保持上限与提示
    const keep = mergeChildView({ ...base, reply: '短'.repeat(CHAT_CHILD_REPLY_MAX_CHARS), replyTruncated: true } as ChatChild, { status: null, approval: null, reply: '囧'.repeat(CHAT_CHILD_REPLY_MAX_CHARS) });
    expect(keep.replyTruncated).toBe(false); // 重读到的是另一条未超限的回答：以当前回答为准
    expect(mergeChildView(base, { status: 'succeeded', approval: null, reply: '短'.repeat(CHAT_CHILD_REPLY_MAX_CHARS) }).replyTruncated).toBe(false); // 恰到上限不算超限
  });

  it('reduceTimeline：task_delegated / task_delegation_completed → 带 childTaskId 的标记（既有 childLinkHtml 出子任务详情链接）', () => {
    let entries: TimelineEntry[] = [];
    entries = reduceTimeline(entries, env('k-t1', 'task_delegated', { childTaskId: 'kc' }) as TraceEnvelopeLike);
    entries = reduceTimeline(entries, env('k-t1', 'task_delegation_completed', { childTaskId: 'kc', status: 'succeeded' }) as TraceEnvelopeLike);
    expect(entries.map((e) => e.kind === 'marker' ? [e.text, e.childTaskId] : e.kind)).toEqual([[CHAT_COPY.markerDelegated, 'kc'], [CHAT_COPY.markerDelegationCompleted, 'kc']]);
  });
});

describe('8B-1b 视图：子卡片', () => {
  const base = { turn: parseConversationDetail(detailOf([turnJson()])).turns[0], entries: [], approval: null, streamError: null, fallbackPolling: false, feedback: null, lastTraceAt: null, logFile: null, resuming: null, disconnected: false, zombie: false };

  it('无子任务 → 不渲染 .chat-children（未委托回合卡片不变）', () => {
    expect(turnCardHtml(base, { slotBusy: false })).not.toContain('chat-children');
    expect(turnCardHtml({ ...base, children: [] }, { slotBusy: false })).not.toContain('chat-children');
  });

  it('子卡片：署名（转义）+ 状态徽章 + 过程时间线 + 回答 + 截断提示 + 链接；排在根时间线之后、根回复之前', () => {
    const child = parseConversationDetail(detailOf([turnJson({ delegation: { childTaskIds: ['kc'], children: [childJson({ agentName: '工作<b>助手', reply: '子<b>回答' })] } })])).turns[0].delegation!.children[0];
    const entries = reduceTimeline([], env('kc', 'tool_call_requested', { callNo: 1, callKind: 'tool', toolId: 'docs-read' }) as TraceEnvelopeLike);
    const html = turnCardHtml({ ...base, entries: reduceTimeline([], env('k-t1', 'task_succeeded', { output: { reply: '根回答' } }) as TraceEnvelopeLike), children: [{ child, entries }] }, { slotBusy: false });
    const at = html.indexOf('class="chat-children"');
    expect(at).toBeGreaterThan(html.indexOf('class="chat-turn__timeline"'));
    expect(at).toBeLessThan(html.indexOf('chat-reply--final'));
    const card = html.slice(html.indexOf('<section class="chat-child"'));
    expect(card).toContain(`data-child-task-id="kc"`);
    expect(card).toContain('<span class="chat-avatar" aria-hidden="true">c</span><span class="chat-agent-name">工作&lt;b&gt;助手</span>');
    expect(card).not.toContain('工作<b>助手');
    expect(card).toContain('badge--status-succeeded');
    expect(card).toContain('docs-read');
    expect(card).toContain(CHAT_COPY.childReplyTitle);
    expect(card).toContain('子&lt;b&gt;回答');
    expect(card).toContain(`href="#/tasks/kc"`);
    expect(card).toContain(`href="#/approvals"`);
    expect(html).toContain('根回答');
  });

  it('子任务失败 / 取消 → 失败说明；回答截断 → 提示；投影无回答且流内无回复 → 不出回答区', () => {
    const mk = (over: Record<string, unknown>): ChatChild => parseConversationDetail(detailOf([turnJson({ delegation: { childTaskIds: ['kc'], children: [childJson(over)] } })])).turns[0].delegation!.children[0];
    const cardOf = (child: ChatChild): string => { const html = turnCardHtml({ ...base, children: [{ child, entries: [] }] }, { slotBusy: false }); return html.slice(html.indexOf('<section class="chat-child"')); };
    const failed = cardOf(mk({ status: 'failed', terminalFailureClass: 'Tool(ExecutionFailed)', reply: null }));
    expect(failed).toContain('badge--status-failed');
    expect(failed).toContain('<p class="chat-turn__failure">工具执行失败</p>');
    expect(failed).not.toContain(CHAT_COPY.childReplyTitle);
    const cancelled = cardOf(mk({ status: 'cancelled', cancelReason: 'user', reply: null })); // CancelReason 真实取值（types.ts）
    expect(cancelled).toContain('badge--status-cancelled');
    expect(cancelled).toContain(CHAT_COPY.cancelUser);
    const truncated = cardOf(mk({ replyTruncated: true }));
    expect(truncated).toContain(CHAT_COPY.childReplyTruncated);
    expect(cardOf(mk({ replyTruncated: false }))).not.toContain(CHAT_COPY.childReplyTruncated);
  });

  it('子任务审批待决议：展示请求信息与待审批说明；卡片内出批准 / 驳回（8B-2 TASK-455 起页内可操作，取代 8B-1b 的只读卡片）', () => {
    const approval = { requestId: 'apr-9', toolId: 'docs-read', decision: 'pending', decidedAt: null, timeoutAt: RECENT, callRef: '3' };
    const child = parseConversationDetail(detailOf([turnJson({ delegation: { childTaskIds: ['kc'], children: [childJson({ status: 'paused', reply: null, approval })] } })])).turns[0].delegation!.children[0];
    const html = turnCardHtml({ ...base, children: [{ child, entries: [] }] }, { slotBusy: false });
    const card = html.slice(html.indexOf('<section class="chat-child"'));
    expect(card).toContain('apr-9');
    expect(card).not.toContain('chat-approval--readonly');
    expect(card).toContain(CHAT_COPY.childApprovalPending);
    expect(card).toContain('data-action="approve"');
    expect(card).toContain('data-action="deny"');
    expect(card).not.toContain('data-action="resume-child"');
    const superseded = (() => {
      const child = parseConversationDetail(detailOf([turnJson({ delegation: { childTaskIds: ['kc'], children: [childJson({ status: 'paused', reply: null, approval: { ...approval, decision: 'superseded' } })] } })])).turns[0].delegation!.children[0];
      const html = turnCardHtml({ ...base, children: [{ child, entries: [] }] }, { slotBusy: false });
      return html.slice(html.indexOf('<section class="chat-child"'));
    })();
    expect(superseded).not.toContain('chat-approval'); // 已被取代的旧审批：不出只读卡片（与根审批卡片同规则）
  });
});

// ---------- 控制器 ----------

interface StreamHandle { response: Response; push: (s: string) => void; close: () => void }

function streamResponse(chunks: string[] = []): StreamHandle {
  const enc = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start: (c) => { controller = c; } });
  const handle: StreamHandle = { response: new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }), push: (s: string) => controller.enqueue(enc.encode(s)), close: () => controller.close() };
  for (const c of chunks) handle.push(c);
  return handle;
}

interface Harness { ctx: PageCtx; view: StubEl; calls: string[]; doc: ReturnType<typeof stubDoc> }

function makeCtx(routes: Record<string, unknown>, stream: (path: string) => StreamHandle = () => streamResponse([])): Harness {
  const view = stubViewEl();
  const doc = stubDoc();
  const timers: unknown[] = [];
  const calls: string[] = [];
  const fetchImpl = vi.fn(async (path: string, init: RequestInit) => {
    calls.push(path);
    if (path.endsWith('/stream')) return stream(path).response;
    const hit = routes[path];
    if (hit === undefined) return jsonResponse({ ok: false, code: 'not_found', message: 'no route' }, 404);
    const value = typeof hit === 'function' ? (hit as () => unknown)() : hit;
    return value instanceof Response ? value : jsonResponse(value);
  });
  const ctx: PageCtx = { doc: doc as unknown as Document, view: view as unknown as HTMLElement, fetchImpl: fetchImpl as unknown as typeof fetch, timerHost: { set: (fn) => { timers.push(fn); return timers.length; }, clear: () => {} }, confirmBox: () => true, now: () => NOW };
  return { ctx, view, calls, doc };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    for (let j = 0; j < 8; j += 1) await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
  }
}

beforeEach(() => { vi.stubGlobal('sessionStorage', makeSessionStorageStub({ 'shanhai-portal-token': 'tok' })); });
afterEach(() => { vi.unstubAllGlobals(); seq = 0; });

describe('8B-1b 会话页控制器：帧路由 / 子卡片数据来源', () => {
  it('推流：根 task_delegated 之后，子任务帧（taskId = 子任务）进子卡片——根状态与根时间线不被子任务帧改写', async () => {
    const s = streamResponse([
      frame(env('k-t1', 'task_started')),
      frame(env('k-t1', 'task_delegated', { childTaskId: 'kc' })),
      frame(env('kc', 'task_started')),
      frame(env('kc', 'tool_call_requested', { callNo: 1, callKind: 'tool', toolId: 'docs-read' })),
      frame(env('kc', 'task_succeeded', { output: { reply: '子任务帧回答' } })),
    ]);
    const h = makeCtx({ '/api/chat/bootstrap': BOOTSTRAP, '/api/chat/conversations/conv-1': detailOf([turnJson({ taskStatus: 'running' })]), '/api/tasks/k-t1/events': [] }, () => s);
    const page = mountChatConversationPage(h.ctx, 'conv-1');
    await flush();
    const html = h.view.innerHTML;
    expect(html).toContain(CHAT_COPY.markerDelegated); // 根时间线：委托标记
    expect(html).toContain(`data-child-task-id="kc"`);
    expect(html).toContain('badge--status-running'); // 根仍在运行
    expect(html.split('badge--status-succeeded')).toHaveLength(2); // 恰一枚「已完成」徽章 = 子任务
    expect(html).toContain('子任务帧回答');
    expect(html).toContain('<span class="chat-agent-name">工作助手</span>'); // 署名回落 bootstrap 名称
    const rootTimeline = html.slice(html.indexOf('class="chat-turn__timeline"'), html.indexOf('class="chat-children"'));
    expect(rootTimeline).not.toContain('docs-read'); // 子任务工具卡片不进根时间线
    expect(h.calls.filter((p) => p === '/api/tasks/kc/events')).toHaveLength(0); // 流内已见的子任务不额外读事件
    s.push(done('succeeded'));
    await flush();
    expect(h.calls).toContain('/api/tasks/kc/events'); // 根收尾：子任务事件重读一次（补全流开始前的子事件）
    page.destroy();
  });

  it('历史回合：详情 delegation 的子任务 → 读 /api/tasks/:child/events 渲染过程；失败类别与名称来自投影', async () => {
    const h = makeCtx({
      '/api/chat/bootstrap': BOOTSTRAP,
      '/api/chat/conversations/conv-1': detailOf([turnJson({ delegation: { childTaskIds: ['kc'], children: [childJson({ status: 'failed', terminalFailureClass: 'Tool(ExecutionFailed)', reply: null })] } })]),
      '/api/tasks/k-t1/events': [],
      '/api/tasks/kc/events': [env('kc', 'task_started'), env('kc', 'task_failed', { failureClass: 'Tool', subClass: 'ExecutionFailed' })],
    });
    const page = mountChatConversationPage(h.ctx, 'conv-1');
    await flush();
    expect(h.calls).toContain('/api/tasks/kc/events');
    const html = h.view.innerHTML;
    expect(html).toContain(`data-child-task-id="kc"`);
    expect(html).toContain('badge--status-failed');
    expect(html).toContain('<p class="chat-turn__failure">工具执行失败</p>');
    page.destroy();
  });

  it('子任务审批请求（流内 approval_requested）→ 子卡片出批准 / 驳回（8B-2 起页内可操作），不改根审批卡片', async () => {
    const s = streamResponse([
      frame(env('k-t1', 'task_delegated', { childTaskId: 'kc' })),
      frame(env('kc', 'approval_requested', { requestId: 'apr-c', toolId: 'docs-read', timeoutAt: RECENT, callRef: '2' })),
      frame(env('kc', 'task_paused', { reason: 'high_risk_tool' })),
    ]);
    const h = makeCtx({ '/api/chat/bootstrap': BOOTSTRAP, '/api/chat/conversations/conv-1': detailOf([turnJson({ taskStatus: 'running' })]), '/api/tasks/k-t1/events': [] }, () => s);
    const page = mountChatConversationPage(h.ctx, 'conv-1');
    await flush();
    const html = h.view.innerHTML;
    const at = html.indexOf('<section class="chat-child"');
    const card = html.slice(at, html.indexOf('</section>', at)); // 仅子卡片本身（其后是根链接区与输入区）
    expect(card).toContain('apr-c');
    expect(card).toContain(CHAT_COPY.childApprovalPending);
    expect(card).toContain('data-action="approve" data-request-id="apr-c" data-turn-id="t1" data-child-task-id="kc"');
    expect(card).not.toContain('data-action="resume-child"');
    expect(html.split('class="chat-approval ')).toHaveLength(2); // 仅子任务的一张审批卡片；根无审批卡片
    page.destroy();
  });

  it('流内子帧先到且缺 agentId：署名回落子任务 ID；重复 eventId 去重；子事件端点的坏行（非对象 / 缺 taskId）跳过', async () => {
    const bare = env('kc', 'tool_call_requested', { callNo: 1, callKind: 'tool', toolId: 'docs-read' });
    delete bare.agentId;
    const noTask = env('kc', 'task_succeeded', { output: { reply: '不应入答' } });
    delete noTask.taskId;
    const s = streamResponse([frame(env('k-t1', 'task_delegated', { childTaskId: 'kc' })), frame(bare), frame(bare)]);
    const h = makeCtx({
      '/api/chat/bootstrap': BOOTSTRAP,
      '/api/chat/conversations/conv-1': detailOf([turnJson({ taskStatus: 'running' })]),
      '/api/tasks/k-t1/events': [],
      '/api/tasks/kc/events': [null, noTask, env('kc', 'task_started'), env('kc', 'task_succeeded', { output: { reply: '子事件回答' } })],
    }, () => s);
    const page = mountChatConversationPage(h.ctx, 'conv-1');
    await flush();
    let html = h.view.innerHTML;
    expect(html).toContain(`<span class="chat-agent-name">kc</span>`); // 无名称来源 → 子任务 ID
    expect(html.split('docs-read')).toHaveLength(2); // 同一 eventId 两帧 → 一张工具卡片
    s.push(done('succeeded'));
    await flush();
    html = h.view.innerHTML;
    expect(h.calls.filter((p) => p === '/api/tasks/kc/events')).toHaveLength(1);
    expect(html).toContain('子事件回答');
    expect(html).not.toContain('不应入答');
    page.destroy();
  });

  it('断流重连中回合被刷新收尾：根与子任务事件标记一并复位重读；流内未见状态标记的子任务以投影补齐', async () => {
    const s = streamResponse([frame(env('k-t1', 'task_delegated', { childTaskId: 'kc' })), frame(env('kc', 'tool_call_requested', { callNo: 1, callKind: 'tool', toolId: 'docs-read' }))]);
    let detailCalls = 0;
    // 首次详情：委托已声明两个子任务，但第二个的子任务行尚不可见（投影只含第一个）；断流后的刷新：两个子任务行均已入投影
    const children = (): ReturnType<typeof childJson>[] => (detailCalls < 2 ? [childJson({ taskId: 'kb' })] : [childJson({ taskId: 'kb' }), childJson({ status: 'running', reply: null })]);
    const h = makeCtx({
      '/api/chat/bootstrap': BOOTSTRAP,
      // 首次详情：回合运行中；断流后的刷新：回合已在他处收尾（续跑后完成）
      '/api/chat/conversations/conv-1': () => { detailCalls += 1; return detailOf([turnJson({ taskStatus: detailCalls < 2 ? 'running' : 'succeeded', delegation: { childTaskIds: ['kb', 'kc'], children: children() } })]); },
      '/api/tasks/k-t1/events': [],
      '/api/tasks/kb/events': [],
      '/api/tasks/kc/events': [env('kc', 'task_started')],
    }, () => s);
    const page = mountChatConversationPage(h.ctx, 'conv-1');
    await flush();
    s.close(); // 服务端关流而无 done → 退避重连（定时器由宿主桩持有，不触发）
    await flush();
    expect(h.calls.filter((p) => p === '/api/tasks/kc/events')).toHaveLength(0);
    for (const fn of h.doc.listeners.get('visibilitychange') ?? []) fn({ target: { hidden: false } }); // 恢复可见 → 立即刷新
    await flush();
    expect(h.calls.filter((p) => p === '/api/tasks/kc/events')).toHaveLength(1);
    const html = h.view.innerHTML;
    expect(html).toContain('badge--status-running'); // 子任务状态取投影（流内只见工具调用，无状态标记）
    page.destroy();
  });

  // ---- 返修（终审裁决 P2-①）：子任务回答在流内与收尾补读两条路径都受同一上限约束 ----

  const LONG_REPLY = `${'囧'.repeat(4000)}回答结尾标记`;

  it('流内路径：子任务 task_succeeded 帧带超长回答 → 子卡片按上限截断并显示「完整内容见子任务详情」提示', async () => {
    const s = streamResponse([
      frame(env('k-t1', 'task_delegated', { childTaskId: 'kc' })),
      frame(env('kc', 'task_succeeded', { output: { reply: LONG_REPLY } })),
    ]);
    const h = makeCtx({ '/api/chat/bootstrap': BOOTSTRAP, '/api/chat/conversations/conv-1': detailOf([turnJson({ taskStatus: 'running' })]), '/api/tasks/k-t1/events': [], '/api/tasks/kc/events': [env('kc', 'task_succeeded', { output: { reply: LONG_REPLY } })] }, () => s);
    const page = mountChatConversationPage(h.ctx, 'conv-1');
    await flush();
    let html = h.view.innerHTML;
    expect(html).toContain(CHAT_COPY.childReplyTruncated); // 反例：流内回答绕过上限且无提示
    expect(html).not.toContain('回答结尾标记');
    expect(html.split('囧').length - 1).toBe(4000);
    s.push(done('succeeded')); // 收尾补读同一事件：结果不变
    await flush();
    html = h.view.innerHTML;
    expect(html).toContain(CHAT_COPY.childReplyTruncated);
    expect(html.split('囧').length - 1).toBe(4000);
    for (const fn of h.doc.listeners.get('visibilitychange') ?? []) fn({ target: { hidden: false } }); // 收尾后再刷新：投影同步不丢截断提示
    await flush();
    html = h.view.innerHTML;
    expect(html.split(CHAT_COPY.childReplyTruncated)).toHaveLength(2);
    expect(html.split('囧').length - 1).toBe(4000);
    page.destroy();
  });

  it('收尾补读路径：历史回合的子任务事件端点返回超长回答 → 同样截断并提示；投影里的截断标记不丢', async () => {
    const h = makeCtx({
      '/api/chat/bootstrap': BOOTSTRAP,
      '/api/chat/conversations/conv-1': detailOf([turnJson({ delegation: { childTaskIds: ['kc'], children: [childJson({ reply: '囧'.repeat(4000), replyTruncated: true })] } })]),
      '/api/tasks/k-t1/events': [],
      '/api/tasks/kc/events': [env('kc', 'task_succeeded', { output: { reply: LONG_REPLY } })],
    });
    const page = mountChatConversationPage(h.ctx, 'conv-1');
    await flush();
    expect(h.calls).toContain('/api/tasks/kc/events');
    const html = h.view.innerHTML;
    expect(html.split(CHAT_COPY.childReplyTruncated)).toHaveLength(2); // 恰一处提示
    expect(html).not.toContain('回答结尾标记');
    expect(html.split('囧').length - 1).toBe(4000);
    page.destroy();
  });
});
