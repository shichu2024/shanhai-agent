import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { ELAPSED_TICK_MS, mountChatConversationPage } from '../src/portal/ui/chatConversationPage.js';
import type { PageCtx } from '../src/portal/ui/pageCtx.js';
import { AUTH_EXPIRED_TEXT, NETWORK_ERROR_TEXT, UI_ERROR_TEXT } from '../src/portal/ui/errors.js';
import { CHAT_COPY } from '../src/portal/ui/chatData.js';
import { RUNNING_STALE_MS } from '../src/portal/ui/taskFilters.js';
import { formatTimestamp } from '../src/portal/ui/format.js';
import { fakeTimerHost, jsonResponse, makeSessionStorageStub, stubDoc, stubViewEl, submitEvent, type StubEl } from './wp7-3-mount-stubs.js';

// 第八阶段批次 8-2（设计 V0.3a §4.1.2 / §4.4.4 / §4.5；TASK-436）：会话页控制器——
//   历史回合一次性渲染（/events）、新回合 SSE 流式渲染（fetch + ReadableStream，Token 走请求头）、
//   全量重放 + eventId 去重、断流退避重连、done 三分支（终态 / paused / 非终态回落轮询）、event: error 提示并回落、
//   审批卡片三态（批准 / 驳回 / 续跑两形态与 429 / 409 码面）、调度按钮、发送门、僵尸排队取消、失联横幅、读面 401 / 404、销毁中止流。

const NOW = Date.parse('2026-12-17T10:00:00.000Z');
const RECENT = new Date(NOW - 60_000).toISOString();
const OLD = new Date(NOW - RUNNING_STALE_MS - 60_000).toISOString();

const BOOTSTRAP = { ok: true, defaultAgentId: 'chat-a', agents: [{ agentId: 'chat-a', versionId: 'v1', version: 1, name: 'chat-a', chatCompatible: true }], provider: { name: 'demo', demo: true }, busy: false, hasPendingQueue: false };

interface TurnJson { turnId: string; turnNo: number; taskId: string; agentId: string; userMessage: string; taskStatus: string; createdAt: string; startedAt?: string | null; terminalFailureClass: string | null; cancelReason: string | null; approval: Record<string, unknown> | null; delegation: null; queued?: boolean; resuming?: boolean }

function turnJson(partial: Partial<TurnJson> & { turnId: string }): TurnJson {
  return { turnNo: 1, taskId: `k-${partial.turnId}`, agentId: 'chat-a', userMessage: `消息-${partial.turnId}`, taskStatus: 'succeeded', createdAt: RECENT, terminalFailureClass: null, cancelReason: null, approval: null, delegation: null, ...partial };
}

interface Detail { ok: boolean; conversation: Record<string, unknown>; turns: TurnJson[] }

function detailOf(turns: TurnJson[]): Detail {
  return { ok: true, conversation: { conversationId: 'conv-1', agentId: 'chat-a', title: null, createdAt: RECENT, lastTurnAt: null }, turns };
}

let seq = 0;
function env(eventType: string, extra: Record<string, unknown> = {}): string {
  seq += 1;
  return JSON.stringify({ eventId: `e${seq}`, timestamp: RECENT, traceId: 'tr', taskId: 'k', agentId: 'chat-a', agentVersionId: 'v', specContentHash: 'h', eventType, callNo: 0, callKind: null, attemptNo: 0, ...extra });
}
const trace = (eventType: string, extra: Record<string, unknown> = {}): string => `event: trace\ndata: ${env(eventType, extra)}\n\n`;
const done = (taskStatus: string): string => `event: done\ndata: ${JSON.stringify({ turnId: 't', taskId: 'k', taskStatus })}\n\n`;
const errorFrame = (code: string, message: string): string => `event: error\ndata: ${JSON.stringify({ code, message })}\n\n`;

interface StreamHandle { response: Response; push: (s: string) => void; close: () => void }

function streamResponse(chunks: string[] = []): StreamHandle {
  const enc = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start: (c) => { controller = c; } });
  const handle: StreamHandle = {
    response: new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    push: (s: string) => controller.enqueue(enc.encode(s)),
    close: () => controller.close(),
  };
  for (const c of chunks) handle.push(c);
  return handle;
}

interface Call { path: string; init: RequestInit }
type Route = unknown | ((init: RequestInit) => unknown);

interface Harness {
  ctx: PageCtx;
  view: StubEl;
  timers: { fn: () => void; ms: number }[];
  calls: Call[];
  posted: Array<{ path: string; body: unknown }>;
  streams: StreamHandle[];
}

function makeCtx(routes: Record<string, Route>, stream: (path: string) => StreamHandle): Harness {
  const view = stubViewEl();
  const doc = stubDoc();
  const { host, timers } = fakeTimerHost();
  const calls: Call[] = [];
  const posted: Array<{ path: string; body: unknown }> = [];
  const streams: StreamHandle[] = [];
  const fetchImpl = vi.fn(async (path: string, init: RequestInit) => {
    calls.push({ path, init });
    if (init.method === 'POST') posted.push({ path, body: JSON.parse(String(init.body)) });
    if (path.endsWith('/stream')) {
      const s = stream(path);
      streams.push(s);
      return s.response;
    }
    const hit = routes[path];
    if (hit === undefined) return jsonResponse({ ok: false, code: 'not_found', message: 'no route' }, 404);
    const value = typeof hit === 'function' ? (hit as (i: RequestInit) => unknown)(init) : hit;
    if (value instanceof Response || (typeof value === 'object' && value !== null && typeof (value as Response).json === 'function')) return value as Response;
    if (typeof value === 'number') return jsonResponse({ ok: false, code: 'internal_error', message: 'x' }, value);
    return jsonResponse(value);
  });
  const ctx: PageCtx = { doc: doc as unknown as Document, view: view as unknown as HTMLElement, fetchImpl: fetchImpl as unknown as typeof fetch, timerHost: host, confirmBox: () => true, now: () => NOW };
  return { ctx, view, timers, calls, posted, streams };
}

async function flush(times = 8): Promise<void> {
  for (let round = 0; round < 4; round += 1) {
    for (let i = 0; i < times; i += 1) await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
  }
}

function fire(view: StubEl, type: string, ev: unknown): void {
  for (const fn of [...(view.listeners.get(type) ?? [])]) fn(ev);
}
const click = (view: StubEl, dataset: Record<string, string>): void => fire(view, 'click', { preventDefault: () => {}, target: { closest: (sel: string) => (sel === '[data-action]' ? { dataset } : null) } });
const input = (view: StubEl, value: string): void => fire(view, 'input', { target: { closest: (sel: string) => (sel === '[data-field]' ? { dataset: { field: 'draft' } } : null), value } });
const submit = (view: StubEl): void => fire(view, 'submit', submitEvent());
const count = (html: string, needle: string): number => html.split(needle).length - 1;
const timersOf = (h: Harness, ms: number) => h.timers.filter((t) => t.ms === ms);

beforeEach(() => { vi.stubGlobal('sessionStorage', makeSessionStorageStub({ 'shanhai-portal-token': 'tok' })); });
afterEach(() => { vi.unstubAllGlobals(); seq = 0; });

describe('8-2 流式渲染与重连（全量重放 + eventId 去重 + 退避）', () => {
  it('在途回合打开流（Token 走请求头）；断流 → 退避重连；重放帧按 eventId 去重不重复渲染', async () => {
    const detail = detailOf([turnJson({ turnId: 't1', taskStatus: 'running' })]);
    const first = streamResponse([trace('tool_call_requested', { callNo: 1, callKind: 'tool', toolId: 'docs-list' }), trace('model_call_completed', { callNo: 1, callKind: 'model', modelId: 'glm', latencyMs: 5 })]);
    first.close();
    const second = streamResponse([trace('tool_call_requested', { callNo: 1, callKind: 'tool', toolId: 'docs-list' }), trace('model_call_completed', { callNo: 1, callKind: 'model', modelId: 'glm', latencyMs: 5 }), trace('tool_call_executed', { callNo: 1, callKind: 'tool', toolId: 'docs-list', latencyMs: 7, riskLevel: 'L1' })]);
    const third = streamResponse([]);
    let n = 0;
    const h = makeCtx({ '/api/chat/bootstrap': BOOTSTRAP, '/api/chat/conversations/conv-1': detail }, () => [first, second, third][n++] ?? streamResponse([]));
    const page = mountChatConversationPage(h.ctx, 'conv-1');
    await flush();
    const streamCalls = (): number => h.calls.filter((c) => c.path === '/api/chat/conversations/conv-1/turns/t1/stream').length;
    expect(streamCalls()).toBe(1);
    expect(h.calls.find((c) => c.path.endsWith('/stream'))!.init.headers).toMatchObject({ Authorization: 'Bearer tok' });
    expect(h.streams[0].response.headers.get('content-type')).toBe('text/event-stream');
    expect(count(h.view.innerHTML, 'docs-list')).toBeGreaterThanOrEqual(1); // 去重后仅一张工具卡片（见下一断言）
    expect(count(h.view.innerHTML, '<details class="tool-card">')).toBe(1);
    expect(timersOf(h, 1000)).toHaveLength(1); // 退避 1s 后重连
    h.timers.find((t) => t.ms === 1000)!.fn();
    await flush();
    expect(streamCalls()).toBe(2);
    expect(count(h.view.innerHTML, '<details class="tool-card">')).toBe(1); // 重放去重
    expect(h.view.innerHTML).toContain('badge--risk">L1');
    second.close();
    await flush();
    expect(timersOf(h, 1000)).toHaveLength(1); // 收到过帧 → 退避归零
    h.timers.find((t) => t.ms === 1000)!.fn();
    await flush();
    expect(streamCalls()).toBe(3);
    page.destroy(); // 流仍开着：中止 + 清定时器
    expect(h.timers.filter((t) => t.ms === 1000)).toHaveLength(0);
    expect(h.view.listeners.get('click')).toHaveLength(0);
    expect(h.streams[2].response.bodyUsed).toBe(true);
  });

  it('流 HTTP 非 2xx → 按断流处理退避重连', async () => {
    const detail = detailOf([turnJson({ turnId: 't1', taskStatus: 'running' })]);
    let n = 0;
    const h = makeCtx({ '/api/chat/bootstrap': BOOTSTRAP, '/api/chat/conversations/conv-1': detail }, () => {
      n += 1;
      if (n === 1) return { response: new Response('nope', { status: 500 }), push: () => {}, close: () => {} } as StreamHandle;
      return streamResponse([done('succeeded')]);
    });
    const page = mountChatConversationPage(h.ctx, 'conv-1');
    await flush();
    expect(timersOf(h, 1000)).toHaveLength(1);
    h.timers.find((t) => t.ms === 1000)!.fn();
    await flush();
    expect(h.calls.filter((c) => c.path.endsWith('/stream'))).toHaveLength(2);
    page.destroy();
  });
});

describe('8-2 done 三分支（终态 / paused / 非终态）与 event: error', () => {
  it('终态：渲染回复并停流（一次性补读 /events），不再重连、不轮询任务', async () => {
    // 页面打开时回合仍在运行（走流）；流建立时回合已收尾（服务端重放 + done(succeeded)），会话详情随后反映终态
    let status = 'running';
    const detail = () => detailOf([turnJson({ turnId: 't1', taskStatus: status })]);
    const s = streamResponse([trace('task_succeeded', { output: { reply: '最终回复' } }), done('succeeded')]);
    s.close();
    const h = makeCtx({ '/api/chat/bootstrap': BOOTSTRAP, '/api/chat/conversations/conv-1': detail, '/api/tasks/k-t1/events': [] }, () => { status = 'succeeded'; return s; });
    const page = mountChatConversationPage(h.ctx, 'conv-1');
    await flush();
    expect(h.view.innerHTML).toContain('最终回复');
    expect(h.calls.some((c) => c.path === '/api/tasks/k-t1/events')).toBe(true);
    expect(h.calls.some((c) => c.path === '/api/tasks/k-t1')).toBe(false);
    expect(h.timers.filter((t) => t.ms === 1000 || t.ms === 3000)).toHaveLength(0);
    page.destroy();
  });

  it('paused：渲染审批卡片（批准 / 驳回按钮），停流不重连', async () => {
    let status = 'running';
    const detail = () => detailOf([turnJson({ turnId: 't1', taskStatus: status })]);
    const s = streamResponse([trace('task_paused', { reason: 'high_risk_tool' }), trace('approval_requested', { requestId: 'r1', toolId: 'l3-op', riskLevel: 'L3', timeoutAt: '2030-01-01T00:00:00.000Z', callRef: '3' }), done('paused')]);
    s.close();
    const h = makeCtx({ '/api/chat/bootstrap': BOOTSTRAP, '/api/chat/conversations/conv-1': detail, '/api/tasks/k-t1/events': [] }, () => { status = 'paused'; return s; });
    const page = mountChatConversationPage(h.ctx, 'conv-1');
    await flush();
    expect(h.view.innerHTML).toContain('data-action="approve"');
    expect(h.view.innerHTML).toContain('data-action="deny"');
    expect(h.view.innerHTML).toContain('l3-op');
    expect(h.timers.filter((t) => t.ms === 1000 || t.ms === 3000)).toHaveLength(0);
    page.destroy();
  });

  it('非终态 done（running）：回落 3s 轮询 GET /api/tasks/:id 直至离开 running；期间不显示「回合结束」；终态后补读事件渲染回复', async () => {
    const detail = detailOf([turnJson({ turnId: 't1', taskStatus: 'running' })]);
    let status = 'running';
    const events = [JSON.parse(env('task_succeeded', { output: { reply: '轮询后的回复' } }))];
    const s = streamResponse([trace('task_started'), done('running')]);
    s.close();
    const h = makeCtx({
      '/api/chat/bootstrap': BOOTSTRAP,
      '/api/chat/conversations/conv-1': detail,
      '/api/tasks/k-t1': () => ({ taskId: 'k-t1', status }),
      '/api/tasks/k-t1/events': events,
    }, () => s);
    const page = mountChatConversationPage(h.ctx, 'conv-1');
    await flush();
    expect(h.view.innerHTML).toContain(CHAT_COPY.fallbackPolling);
    expect(h.view.innerHTML).not.toContain('回合结束');
    expect(h.view.innerHTML).not.toContain('最终回复');
    expect(timersOf(h, 3000)).toHaveLength(1);
    h.timers.find((t) => t.ms === 3000)!.fn();
    await flush();
    expect(h.calls.filter((c) => c.path === '/api/tasks/k-t1')).toHaveLength(1);
    expect(timersOf(h, 3000)).toHaveLength(1); // 仍 running → 继续轮询
    status = 'succeeded';
    detail.turns[0].taskStatus = 'succeeded';
    h.timers.find((t) => t.ms === 3000)!.fn();
    await flush();
    expect(h.view.innerHTML).toContain('轮询后的回复');
    expect(h.calls.filter((c) => c.path === '/api/tasks/k-t1/events')).toHaveLength(1);
    expect(timersOf(h, 3000)).toHaveLength(0);
    page.destroy();
  });

  it('非终态 done 后轮询读到 paused：停止轮询并渲染（审批卡片由回合投影给出）', async () => {
    const detail = detailOf([turnJson({ turnId: 't1', taskStatus: 'running' })]);
    let status = 'running';
    const s = streamResponse([done('running')]);
    s.close();
    const h = makeCtx({ '/api/chat/bootstrap': BOOTSTRAP, '/api/chat/conversations/conv-1': detail, '/api/tasks/k-t1': () => ({ status }), '/api/tasks/k-t1/events': [] }, () => s);
    const page = mountChatConversationPage(h.ctx, 'conv-1');
    await flush();
    status = 'paused';
    detail.turns[0] = turnJson({ turnId: 't1', taskStatus: 'paused', approval: { requestId: 'r9', toolId: 'docs', decision: 'pending', decidedAt: null, timeoutAt: null, callRef: '1' } });
    h.timers.find((t) => t.ms === 3000)!.fn();
    await flush();
    expect(h.view.innerHTML).toContain('data-request-id="r9"');
    expect(timersOf(h, 3000)).toHaveLength(0);
    page.destroy();
  });

  it('挂起回合在别处续跑并收尾（刷新直接看到 succeeded）：重读事件渲染回复与时间线，不因已一次性渲染过而缺席', async () => {
    let detail = detailOf([turnJson({ turnId: 't1', taskStatus: 'paused', approval: { requestId: 'r1', toolId: 'l3-op', decision: 'approved', decidedAt: RECENT, timeoutAt: null, callRef: '1' } })]);
    let events: unknown[] = [];
    const h = makeCtx({
      '/api/chat/bootstrap': BOOTSTRAP,
      '/api/chat/conversations/conv-1': () => detail,
      '/api/tasks/k-t1/events': () => events,
    }, () => streamResponse([]));
    const page = mountChatConversationPage(h.ctx, 'conv-1');
    await flush();
    expect(h.view.innerHTML).toContain('data-action="resume"');
    expect(h.calls.filter((c) => c.path === '/api/tasks/k-t1/events')).toHaveLength(1);
    // 续跑在别处完成：刷新直接看到终态（未经流）
    events = [JSON.parse(env('task_resumed')), JSON.parse(env('task_succeeded', { output: { reply: '续跑后的回复' } }))];
    detail = detailOf([turnJson({ turnId: 't1', taskStatus: 'succeeded' })]);
    click(h.view, { action: 'refresh' });
    await flush();
    expect(h.calls.filter((c) => c.path === '/api/tasks/k-t1/events')).toHaveLength(2);
    expect(h.view.innerHTML).toContain('续跑后的回复');
    expect(h.view.innerHTML).toContain(CHAT_COPY.markerResumed);
    page.destroy();
  });

  /** 流式挂起 → 卡片内批准 → 续跑（pid 形态）的夹具：回合经流进入 paused（done 帧），随后在页面内续跑 */
  const approvalTurn = (status: string, decision: string): TurnJson => turnJson({ turnId: 't1', taskStatus: status, approval: { requestId: 'r1', toolId: 'l3-op', decision, decidedAt: decision === 'pending' ? null : RECENT, timeoutAt: null, callRef: '1' } });

  function resumeAfterStreamHarness(): Harness & { page: { destroy(): void }; setDetail: (d: Detail) => void; setEvents: (e: unknown[]) => void } {
    let detail = detailOf([turnJson({ turnId: 't1', taskStatus: 'running' })]);
    let events: unknown[] = [];
    const paused = streamResponse([trace('task_paused', { reason: 'high_risk_tool' }), trace('approval_requested', { requestId: 'r1', toolId: 'l3-op', riskLevel: 'L3', timeoutAt: '2030-01-01T00:00:00.000Z', callRef: '1' }), done('paused')]);
    paused.close();
    const resumed = streamResponse([trace('task_resumed'), trace('task_succeeded', { output: { reply: '续跑后的回复' } }), done('succeeded')]);
    resumed.close();
    let n = 0;
    const open = (): StreamHandle => {
      detail = detailOf([approvalTurn('paused', 'pending')]); // 流建立后会话详情反映挂起 + 待审批
      return [paused, resumed][n++] ?? streamResponse([]);
    };
    const h = makeCtx({
      '/api/chat/bootstrap': BOOTSTRAP,
      '/api/chat/conversations/conv-1': () => detail,
      '/api/approvals/r1/approve': { ok: true, requestId: 'r1', taskId: 'k-t1', decision: 'approved', taskStatus: 'paused' },
      '/api/chat/conversations/conv-1/turns/t1/resume': () => {
        // 受理后的派发窗口投影（TASK-449 ①：槽位已占、任务行仍 Paused）——在途期间「已续跑」回执保留（TASK-455 二次返修）
        detail = detailOf([{ ...approvalTurn('paused', 'approved'), resuming: true }]);
        return { ok: true, taskId: 'k-t1', pid: 4242, logFile: 'C:/data/logs/k-t1.resume.log' };
      },
      '/api/tasks/k-t1/events': () => events,
    }, open);
    const page = mountChatConversationPage(h.ctx, 'conv-1');
    return Object.assign(h, { page, setDetail: (d: Detail) => { detail = d; }, setEvents: (e: unknown[]) => { events = e; } });
  }

  it('流式挂起 → 批准 → 续跑（pid）：续跑子进程运行中（轮询看到 running）→ 重新推流，续跑后事件与终态回复经流渲染', async () => {
    const h = resumeAfterStreamHarness();
    await flush();
    expect(h.view.innerHTML).toContain('data-action="approve"');
    click(h.view, { action: 'approve', requestId: 'r1', turnId: 't1' });
    await flush();
    h.setDetail(detailOf([approvalTurn('paused', 'approved')]));
    click(h.view, { action: 'refresh' });
    await flush();
    expect(h.view.innerHTML).toContain('data-action="resume"');
    click(h.view, { action: 'resume', requestId: 'r1', turnId: 't1', taskId: 'k-t1' });
    await flush();
    expect(h.view.innerHTML).toContain(CHAT_COPY.resumed);
    // 续跑子进程已接管（task_resumed）：会话详情轮询（15s）看到 running → 本回合重新打开流（全量重放 + 去重）
    h.setDetail(detailOf([approvalTurn('running', 'approved')]));
    h.timers.find((t) => t.ms === 15_000)!.fn();
    await flush();
    expect(h.calls.filter((c) => c.path.endsWith('/stream'))).toHaveLength(2);
    expect(h.view.innerHTML).toContain('续跑后的回复');
    expect(h.view.innerHTML).toContain('badge--status-succeeded');
    expect(h.timers.filter((t) => t.ms === 15_000 || t.ms === 1000 || t.ms === 3000)).toHaveLength(0); // 终态：停轮询、不重连
    h.page.destroy();
  });

  it('流式挂起 → 批准 → 续跑（pid）：续跑在两次轮询之间已收尾（轮询直接看到 succeeded）→ 重读事件渲染回复', async () => {
    const h = resumeAfterStreamHarness();
    await flush();
    click(h.view, { action: 'approve', requestId: 'r1', turnId: 't1' });
    await flush();
    h.setDetail(detailOf([approvalTurn('paused', 'approved')]));
    click(h.view, { action: 'refresh' });
    await flush();
    expect(h.view.innerHTML).toContain('data-action="resume"');
    click(h.view, { action: 'resume', requestId: 'r1', turnId: 't1', taskId: 'k-t1' });
    await flush();
    h.setEvents([JSON.parse(env('task_resumed')), JSON.parse(env('task_succeeded', { output: { reply: '续跑后的回复' } }))]);
    const eventsBefore = h.calls.filter((c) => c.path === '/api/tasks/k-t1/events').length;
    h.setDetail(detailOf([approvalTurn('succeeded', 'approved')]));
    h.timers.find((t) => t.ms === 15_000)!.fn();
    await flush();
    expect(h.calls.filter((c) => c.path === '/api/tasks/k-t1/events').length).toBe(eventsBefore + 1);
    expect(h.view.innerHTML).toContain('续跑后的回复');
    expect(h.calls.filter((c) => c.path.endsWith('/stream'))).toHaveLength(1); // 未经流：一次性重读
    h.page.destroy();
  });

  it('event: error：卡片内提示并回落轮询', async () => {
    const detail = detailOf([turnJson({ turnId: 't1', taskStatus: 'running' })]);
    const s = streamResponse([errorFrame('internal_error', '读取出错')]);
    s.close();
    const h = makeCtx({ '/api/chat/bootstrap': BOOTSTRAP, '/api/chat/conversations/conv-1': detail, '/api/tasks/k-t1': () => ({ status: 'running' }) }, () => s);
    const page = mountChatConversationPage(h.ctx, 'conv-1');
    await flush();
    expect(h.view.innerHTML).toContain('读取出错');
    expect(h.view.innerHTML).toContain(CHAT_COPY.fallbackPolling);
    expect(timersOf(h, 3000)).toHaveLength(1);
    page.destroy();
  });

  it('历史回合：一次性渲染（/events），坏元素过滤、eventId 去重；事件读失败不阻塞渲染', async () => {
    const events = [JSON.parse(env('tool_call_executed', { callNo: 2, callKind: 'tool', toolId: 'docs-list', latencyMs: 3, riskLevel: 'L1' })), { eventType: 'no-id' }, 'junk', null];
    events.push({ ...JSON.parse(env('task_succeeded', { output: { reply: '历史回复' } })) });
    events.push(events[0]); // 重复 eventId
    const detail = detailOf([turnJson({ turnId: 't1' }), turnJson({ turnId: 't2', taskId: 'k-t2' })]);
    const h = makeCtx({ '/api/chat/bootstrap': BOOTSTRAP, '/api/chat/conversations/conv-1': detail, '/api/tasks/k-t1/events': events, '/api/tasks/k-t2/events': 500 }, () => streamResponse([]));
    const page = mountChatConversationPage(h.ctx, 'conv-1');
    await flush();
    expect(h.calls.filter((c) => c.path.endsWith('/stream'))).toHaveLength(0);
    expect(count(h.view.innerHTML, '<details class="tool-card">')).toBe(1);
    expect(h.view.innerHTML).toContain('历史回复');
    expect(h.view.innerHTML).toContain('消息-t2');
    expect(h.calls.filter((c) => c.path === '/api/tasks/k-t2/events')).toHaveLength(1);
    page.destroy();
  });
});

describe('8-2 审批卡片（批准 / 驳回 / 续跑两形态 / 码面）', () => {
  function approvalDetail(decision: string, status = 'paused'): Detail {
    return detailOf([turnJson({ turnId: 't1', taskStatus: status, approval: { requestId: 'r1', toolId: 'l3-op', decision, decidedAt: decision === 'pending' ? null : RECENT, timeoutAt: null, callRef: '3' } })]);
  }

  it('待审批 → 批准 → 已批准待续跑 → 续跑（pid 形态）→ 回合运行中重新推流；续跑日志 logFile 仅展示', async () => {
    let detail = approvalDetail('pending');
    const s = streamResponse([]);
    const h = makeCtx({
      '/api/chat/bootstrap': BOOTSTRAP,
      '/api/chat/conversations/conv-1': () => detail,
      '/api/approvals/r1/approve': { ok: true, requestId: 'r1', taskId: 'k-t1', decision: 'approved', taskStatus: 'paused' },
      '/api/chat/conversations/conv-1/turns/t1/resume': () => {
        detail = { ...approvalDetail('approved'), turns: [{ ...approvalDetail('approved').turns[0], resuming: true }] }; // 派发窗口投影（同上）
        return { ok: true, taskId: 'k-t1', pid: 4242, logFile: 'C:/data/logs/k-t1.resume.log' };
      },
      '/api/tasks/k-t1/events': [],
    }, () => s);
    const page = mountChatConversationPage(h.ctx, 'conv-1');
    await flush();
    expect(h.view.innerHTML).toContain('data-action="approve"');
    click(h.view, { action: 'approve', requestId: 'r1' }); // 真实批准按钮只带 request-id：反馈落页级
    await flush();
    expect(h.posted.map((p) => p.path)).toEqual(['/api/approvals/r1/approve']);
    expect(h.view.innerHTML).toContain(CHAT_COPY.approved);
    detail = approvalDetail('approved');
    click(h.view, { action: 'refresh' });
    await flush();
    expect(h.view.innerHTML).toContain('data-action="resume"');
    click(h.view, { action: 'resume', requestId: 'r1', turnId: 't1', taskId: 'k-t1' });
    await flush();
    expect(h.posted.at(-1)).toEqual({ path: '/api/chat/conversations/conv-1/turns/t1/resume', body: {} });
    expect(h.view.innerHTML).toContain(CHAT_COPY.resumed);
    expect(h.view.innerHTML).not.toContain(CHAT_COPY.approved); // 页级「审批已批准，可续跑」已过时
    expect(h.view.innerHTML).toContain('C:/data/logs/k-t1.resume.log');
    detail = detailOf([turnJson({ turnId: 't1', taskStatus: 'running', approval: { requestId: 'r1', toolId: 'l3-op', decision: 'approved', decidedAt: RECENT, timeoutAt: null, callRef: '3' } })]);
    click(h.view, { action: 'refresh' });
    await flush();
    expect(h.calls.filter((c) => c.path.endsWith('/stream'))).toHaveLength(1);
    page.destroy();
  });

  it('续跑 429 portal_busy / 409 approval_pending / 网络失败按码面文案，失败后「续跑」按钮保留（可重试）；queued:true → 「已续跑（排队中）」', async () => {
    let detail = approvalDetail('approved');
    let mode: 'busy' | 'pending' | 'net' | 'queued' = 'busy';
    const h = makeCtx({
      '/api/chat/bootstrap': BOOTSTRAP,
      '/api/chat/conversations/conv-1': () => detail,
      '/api/chat/messages': () => jsonResponse({ ok: false, code: 'invalid_message', message: 'bad' }, 400),
      '/api/chat/conversations/conv-1/turns/t1/resume': () => {
        if (mode === 'queued') {
          detail = { ...approvalDetail('approved'), turns: [{ ...approvalDetail('approved').turns[0], queued: true }] }; // 受理后投影：排队中（在途期间「已续跑（排队中）」回执保留）
          return { ok: true, taskId: 'k-t1', queued: true };
        }
        if (mode === 'busy') return jsonResponse({ ok: false, code: 'portal_busy', message: 'busy' }, 429);
        if (mode === 'net') throw new TypeError('Failed to fetch');
        return jsonResponse({ ok: false, code: 'approval_pending', message: 'pending' }, 409);
      },
    }, () => streamResponse([]));
    const page = mountChatConversationPage(h.ctx, 'conv-1');
    await flush();
    const resume = (): void => click(h.view, { action: 'resume', requestId: 'r1', turnId: 't1', taskId: 'k-t1' });
    const resumePosts = (): number => h.posted.filter((p) => p.path.endsWith('/resume')).length;
    resume();
    await flush();
    expect(h.view.innerHTML).toContain(UI_ERROR_TEXT.portal_busy);
    expect(h.view.innerHTML).toContain('data-action="resume"'); // 失败路径保持可重试
    mode = 'pending';
    resume();
    await flush();
    expect(h.view.innerHTML).toContain(UI_ERROR_TEXT.approval_pending);
    expect(h.view.innerHTML).toContain('data-action="resume"');
    mode = 'net';
    resume();
    await flush();
    expect(h.view.innerHTML).toContain(NETWORK_ERROR_TEXT);
    expect(h.view.innerHTML).toContain('data-action="resume"');
    expect(resumePosts()).toBe(3); // 每次失败点击均如实发出
    input(h.view, '另一条');
    submit(h.view); // 发送失败 → 页级错误反馈（非批准反馈）
    await flush();
    expect(h.view.innerHTML).toContain(CHAT_COPY.sendFailed);
    mode = 'queued';
    resume();
    await flush();
    expect(h.view.innerHTML).toContain(CHAT_COPY.resumedQueued);
    expect(h.view.innerHTML).toContain(CHAT_COPY.sendFailed); // 无关的页级反馈保留
    // 续跑入队后回合投影：queued，审批记录仍为 approved（决议持久化）
    detail = approvalDetail('approved', 'queued');
    click(h.view, { action: 'refresh' });
    await flush();
    expect(h.view.innerHTML).toContain(CHAT_COPY.approvalApprovedQueued);
    expect(h.view.innerHTML).not.toContain('data-action="resume"');
    page.destroy();
  });

  it('驳回 → 「审批已驳回」；批准网络失败 → 断网口径；点击缺 requestId 忽略', async () => {
    const detail = approvalDetail('pending');
    let fail = false;
    const h = makeCtx({
      '/api/chat/bootstrap': BOOTSTRAP,
      '/api/chat/conversations/conv-1': detail,
      '/api/approvals/r1/deny': { ok: true, requestId: 'r1', taskId: 'k-t1', decision: 'denied', taskStatus: 'cancelled' },
      '/api/approvals/r1/approve': () => { if (fail) throw new TypeError('x'); return { ok: true }; },
    }, () => streamResponse([]));
    const page = mountChatConversationPage(h.ctx, 'conv-1');
    await flush();
    click(h.view, { action: 'deny', requestId: 'r1' });
    await flush();
    expect(h.view.innerHTML).toContain(CHAT_COPY.denied);
    expect(h.posted[0]).toEqual({ path: '/api/approvals/r1/deny', body: {} });
    fail = true;
    click(h.view, { action: 'approve', requestId: 'r1' });
    await flush();
    expect(h.view.innerHTML).toContain(NETWORK_ERROR_TEXT);
    click(h.view, { action: 'approve' });
    click(h.view, { action: 'resume' });
    expect(h.posted).toHaveLength(2);
    page.destroy();
  });
});

// ---------- 返修轮 1 R1-P2-②：续跑 202 后本地在途态 ----------
// 续跑 202（pid / queued）后进入派发窗口：会话详情投影（TASK-449 ①）给出 paused ∧ resuming=true（槽位已占）或 queued=true（排队中），任务行转 Running 前
// 最长约一个轮询周期；该窗口内回合操作区须收口为「续跑中 / 排队中」，不得再出现「续跑」按钮、再次点击不得再发 POST。
// 在途态的解除以投影为准（TASK-455）：投影进入 running / queued 或终态后解除；子进程在两次轮询之间退出、回合再次挂起时投影为
// paused ∧ resuming=false ∧ queued=false（不在途），轮询即解除并恢复「续跑」按钮——不再依赖页面恰好见到 Running。
// 按钮断言基于真实渲染 HTML。

interface ResumeHarness extends Harness { page: { destroy(): void }; setDetail: (d: Detail) => void }

/** 202 应答体对应的派发窗口投影：queued → 排队中；带 pid（已入槽位）→ 续跑中 */
function windowTurn(body: unknown): TurnJson {
  return { ...approvedTurn('paused'), ...((body as { queued?: boolean } | null)?.queued ? { queued: true } : { resuming: true }) };
}

function resumeInFlightHarness(resumeRoute: Route): ResumeHarness {
  let detail = detailOf([turnJson({ turnId: 't1', taskStatus: 'paused', approval: { requestId: 'r1', toolId: 'l3-op', decision: 'approved', decidedAt: RECENT, timeoutAt: null, callRef: '1' } })]);
  const resumed = streamResponse([trace('task_resumed'), trace('task_succeeded', { output: { reply: '续跑后的回复' } }), done('succeeded')]);
  resumed.close();
  const h = makeCtx({
    '/api/chat/bootstrap': BOOTSTRAP,
    '/api/chat/conversations/conv-1': () => detail,
    '/api/chat/conversations/conv-1/turns/t1/resume': (init: RequestInit) => {
      const body = typeof resumeRoute === 'function' ? resumeRoute(init) : resumeRoute;
      detail = detailOf([windowTurn(body)]); // 受理后：投影进入派发窗口
      return body;
    },
  }, () => resumed);
  const page = mountChatConversationPage(h.ctx, 'conv-1');
  return Object.assign(h, { page, setDetail: (d: Detail) => { detail = d; } });
}

const approvedTurn = (status: string): TurnJson => turnJson({ turnId: 't1', taskStatus: status, approval: { requestId: 'r1', toolId: 'l3-op', decision: 'approved', decidedAt: RECENT, timeoutAt: null, callRef: '1' } });

describe('8-2 返修 R1-P2-②：续跑 202 后本地在途态（paused 投影窗口内按钮收口，不重复 POST）', () => {
  const cases = [
    ['pid', { ok: true, taskId: 'k-t1', pid: 4242, logFile: 'C:/data/logs/k-t1.resume.log' }, CHAT_COPY.resumed, CHAT_COPY.approvalApprovedResuming],
    ['queued:true', { ok: true, taskId: 'k-t1', queued: true }, CHAT_COPY.resumedQueued, CHAT_COPY.approvalApprovedQueued],
  ] as const;

  for (const [label, body, feedback, text] of cases) {
    it(`续跑 202（${label}）：paused 窗口内无「续跑」按钮、说明为在途态，再次点击不发第二个 POST`, async () => {
      const h = resumeInFlightHarness(body);
      await flush();
      expect(h.view.innerHTML).toContain('data-action="resume"'); // 续跑前：按钮存在
      const resume = (): void => click(h.view, { action: 'resume', requestId: 'r1', turnId: 't1', taskId: 'k-t1' });
      const resumePosts = (): number => h.posted.filter((p) => p.path.endsWith('/resume')).length;
      resume();
      await flush();
      expect(resumePosts()).toBe(1);
      expect(h.view.innerHTML).not.toContain('data-action="resume"'); // 操作区已收口（真实渲染 HTML）
      expect(h.view.innerHTML).not.toContain('可续跑');
      expect(h.view.innerHTML).toContain(feedback);
      expect(h.view.innerHTML).toContain(text);
      // 窗口内再次点击（双击）：不再发 POST
      resume();
      await flush();
      expect(resumePosts()).toBe(1);
      // 窗口内操作者显式「刷新」（8-3 L-1 清除本地在途态）：投影仍在派发窗口 → 操作区照投影保持收口（TASK-449 ①），不凭本地态放行
      click(h.view, { action: 'refresh' });
      await flush();
      expect(h.view.innerHTML).not.toContain('data-action="resume"');
      expect(h.view.innerHTML).toContain(text);
      // 子进程在两次轮询之间退出、回合再次挂起（页面从未见到 Running）：投影明确不在途 → 轮询即解除在途态，「续跑」按钮恢复，由操作者决定是否重试
      h.setDetail(detailOf([approvedTurn('paused')]));
      h.timers.find((t) => t.ms === 15_000)!.fn();
      await flush();
      expect(h.view.innerHTML).toContain('data-action="resume"');
      expect(h.view.innerHTML).toContain(CHAT_COPY.approvalApproved);
      expect(h.view.innerHTML).not.toContain(text);
      // 操作者显式重试：发出第二个 POST（再次进入在途态）
      resume();
      await flush();
      expect(resumePosts()).toBe(2);
      // 投影进入 running：在途态解除，回合重新推流直至终态
      h.setDetail(detailOf([approvedTurn('running')]));
      h.timers.find((t) => t.ms === 15_000)!.fn();
      await flush();
      expect(h.calls.filter((c) => c.path.endsWith('/stream'))).toHaveLength(1);
      expect(h.view.innerHTML).toContain('续跑后的回复');
      expect(h.view.innerHTML).not.toContain('可续跑');
      expect(h.view.innerHTML).toContain(CHAT_COPY.approvalApprovedDone);
      expect(h.timers.filter((t) => t.ms === 15_000)).toHaveLength(0);
      h.page.destroy();
    });
  }

  it('续跑 202 后轮询直接看到终态（未经流）：在途态解除，说明为「审批已批准」，不再推流', async () => {
    const h = resumeInFlightHarness({ ok: true, taskId: 'k-t1', pid: 7 });
    await flush();
    click(h.view, { action: 'resume', requestId: 'r1', turnId: 't1', taskId: 'k-t1' });
    await flush();
    expect(h.view.innerHTML).not.toContain('data-action="resume"');
    h.setDetail(detailOf([approvedTurn('succeeded')]));
    h.timers.find((t) => t.ms === 15_000)!.fn();
    await flush();
    expect(h.view.innerHTML).not.toContain('可续跑');
    expect(h.view.innerHTML).toContain(CHAT_COPY.approvalApprovedDone);
    expect(h.calls.filter((c) => c.path.endsWith('/stream'))).toHaveLength(0);
    h.page.destroy();
  });
});

describe('8-2 调度排队回合按钮 / 发送门 / 发送 / 僵尸排队 / 失联横幅 / 读面错误', () => {
  it('调度按钮：有排队 ∧ 槽位占用 ∧ 无运行中 → 渲染并调 schedule；无排队 → 不渲染；槽位空闲 → 不渲染；失败按码面', async () => {
    let bootstrap = { ...BOOTSTRAP, busy: true };
    let detail = detailOf([turnJson({ turnId: 't1', taskStatus: 'queued' })]);
    let fail = false;
    const h = makeCtx({
      '/api/chat/bootstrap': () => bootstrap,
      '/api/chat/conversations/conv-1': () => detail,
      '/api/chat/conversations/conv-1/schedule': () => (fail ? jsonResponse({ ok: false, code: 'internal_error', message: 'boom' }, 500) : { ok: true, scheduledTurnIds: ['t1'] }),
    }, () => streamResponse([]));
    const page = mountChatConversationPage(h.ctx, 'conv-1');
    await flush();
    expect(h.view.innerHTML).toContain('data-action="schedule"');
    click(h.view, { action: 'schedule' });
    await flush();
    expect(h.posted).toEqual([{ path: '/api/chat/conversations/conv-1/schedule', body: {} }]);
    expect(h.view.innerHTML).toContain(CHAT_COPY.scheduled);
    bootstrap = { ...BOOTSTRAP, busy: false };
    click(h.view, { action: 'refresh' });
    await flush();
    expect(h.view.innerHTML).not.toContain('data-action="schedule"'); // 槽位空闲
    bootstrap = { ...BOOTSTRAP, busy: true };
    detail = detailOf([turnJson({ turnId: 't1', taskStatus: 'succeeded' })]);
    click(h.view, { action: 'refresh' });
    await flush();
    expect(h.view.innerHTML).not.toContain('data-action="schedule"'); // 无排队回合
    detail = detailOf([turnJson({ turnId: 't1', taskStatus: 'queued' })]);
    fail = true;
    click(h.view, { action: 'refresh' });
    await flush();
    click(h.view, { action: 'schedule' });
    await flush();
    expect(h.view.innerHTML).toContain(UI_ERROR_TEXT.internal_error);
    page.destroy();
  });

  // 8A 收尾（TASK-448，8B-0 评估遗留项 O-1）：经旧接口排队续跑的回合——投影 paused + queued:true，而本页没有本地续跑在途态
  // （resuming=null；显式刷新还会清除它）。收口只能由投影字段承担：说明「排队中」、不出「续跑」按钮，并计为排队回合。
  it('TASK-448：投影 paused + queued:true → 说明「排队中」且无「续跑」按钮（显式刷新后不变）、「调度排队回合」按钮出现；队列不再含该回合 → 恢复「可续跑」', async () => {
    const approved = { requestId: 'r1', toolId: 'l3-op', decision: 'approved', decidedAt: RECENT, timeoutAt: null, callRef: '3' };
    let detail = detailOf([turnJson({ turnId: 't1', taskStatus: 'paused', approval: approved, queued: true })]);
    const h = makeCtx({ '/api/chat/bootstrap': { ...BOOTSTRAP, busy: true }, '/api/chat/conversations/conv-1': () => detail }, () => streamResponse([]));
    const page = mountChatConversationPage(h.ctx, 'conv-1');
    await flush();
    expect(h.view.innerHTML).toContain(CHAT_COPY.approvalApprovedQueued);
    expect(h.view.innerHTML).not.toContain('可续跑');
    expect(h.view.innerHTML).not.toContain('data-action="resume"');
    expect(h.view.innerHTML).toContain('data-action="schedule"'); // 槽位占用 ∧ 本会话无运行中回合 ∧ 该回合在队列

    click(h.view, { action: 'refresh' }); // 显式刷新：本地在途态被清除，收口仍由投影承担
    await flush();
    expect(h.view.innerHTML).toContain(CHAT_COPY.approvalApprovedQueued);
    expect(h.view.innerHTML).not.toContain('data-action="resume"');

    // 门户重启后内存队列丢失（启动对账跳过 paused 回合）：投影 queued=false → 「可续跑」重新准确
    detail = detailOf([turnJson({ turnId: 't1', taskStatus: 'paused', approval: approved })]);
    click(h.view, { action: 'refresh' });
    await flush();
    expect(h.view.innerHTML).toContain(CHAT_COPY.approvalApproved);
    expect(h.view.innerHTML).toContain('data-action="resume"');
    expect(h.view.innerHTML).not.toContain('data-action="schedule"');

    // 出队派发、子进程取走回合：投影 running + queued=false → 「续跑中」
    detail = detailOf([turnJson({ turnId: 't1', taskStatus: 'running', approval: approved })]);
    click(h.view, { action: 'refresh' });
    await flush();
    expect(h.view.innerHTML).toContain(CHAT_COPY.approvalApprovedResuming);
    expect(h.view.innerHTML).not.toContain('data-action="resume"');
    page.destroy();
  });

  it('发送：在途回合 → 发送门提示出现且发送框可用；202 后新回合立即「已受理」并推流；失败按码面；空消息不发', async () => {
    let detail = detailOf([turnJson({ turnId: 't1', taskStatus: 'paused', approval: { requestId: 'r1', toolId: 'l3-op', decision: 'approved', decidedAt: RECENT, timeoutAt: null, callRef: '3' } })]);
    let fail = false;
    const h = makeCtx({
      '/api/chat/bootstrap': BOOTSTRAP,
      '/api/chat/conversations/conv-1': () => detail,
      '/api/chat/messages': () => {
        if (fail) return jsonResponse({ ok: false, code: 'invalid_message', message: 'bad' }, 400);
        return { ok: true, conversationId: 'conv-1', turnId: 't2', taskId: 'k-t2', taskStatus: 'queued' };
      },
    }, () => streamResponse([]));
    const page = mountChatConversationPage(h.ctx, 'conv-1');
    await flush();
    expect(h.view.innerHTML).toContain(CHAT_COPY.historyExcluded);
    submit(h.view);
    expect(h.posted).toHaveLength(0);
    input(h.view, ' 第二条 ');
    submit(h.view);
    await flush();
    expect(h.posted).toEqual([{ path: '/api/chat/messages', body: { text: '第二条', conversationId: 'conv-1' } }]);
    expect(h.view.innerHTML).toContain('第二条');
    expect(h.view.innerHTML).toContain(CHAT_COPY.turnStatusText.queued);
    expect(h.calls.some((c) => c.path === '/api/chat/conversations/conv-1/turns/t2/stream')).toBe(true);
    fail = true;
    input(h.view, '第三条');
    submit(h.view);
    await flush();
    expect(h.view.innerHTML).toContain(UI_ERROR_TEXT.invalid_message);
    page.destroy();
  });

  it('僵尸排队：提示 + 可取消（既有取消入口，经确认门）；失联横幅（running ∧ 槽位空闲 ∧ 超时）；点击未知动作忽略', async () => {
    const detail = detailOf([turnJson({ turnId: 't1', taskStatus: 'queued', createdAt: OLD }), turnJson({ turnId: 't2', taskStatus: 'running', createdAt: OLD }), turnJson({ turnId: 't3' })]);
    const h = makeCtx({
      '/api/chat/bootstrap': BOOTSTRAP,
      '/api/chat/conversations/conv-1': detail,
      '/api/tasks/k-t1/cancel': { ok: true, mode: 'graceful', taskStatus: 'cancelled' },
      '/api/tasks/k-t2/events': [],
    }, (path) => (path.includes('/t2/') ? streamResponse([done('running')]) : streamResponse([])));
    const confirmBox = vi.fn(() => true);
    const page = mountChatConversationPage({ ...h.ctx, confirmBox }, 'conv-1');
    await flush();
    expect(h.view.innerHTML).toContain(CHAT_COPY.zombieQueued);
    expect(h.view.innerHTML).toContain('data-action="cancel-turn"');
    expect(h.view.innerHTML).toContain(CHAT_COPY.disconnectedBanner);
    expect(confirmBox).not.toHaveBeenCalled();
    click(h.view, { action: 'cancel-turn', taskId: 'k-t1', taskStatus: 'queued' });
    await flush();
    expect(h.posted).toEqual([{ path: '/api/tasks/k-t1/cancel', body: { mode: 'graceful' } }]);
    expect(h.view.innerHTML).toContain('取消成功');
    click(h.view, { action: 'whatever' });
    page.destroy();
  });

  it('读面：401 → 认证失效；404 → 会话不存在文案；会话页轮询 15s 仅在存在在途 / 挂起回合时运行', async () => {
    const u = makeCtx({ '/api/chat/bootstrap': 401 }, () => streamResponse([]));
    const pu = mountChatConversationPage(u.ctx, 'conv-1');
    await flush();
    expect(u.view.innerHTML).toContain(AUTH_EXPIRED_TEXT);
    pu.destroy();

    const nf = makeCtx({ '/api/chat/bootstrap': BOOTSTRAP, '/api/chat/conversations/conv-1': () => jsonResponse({ ok: false, code: 'conversation_not_found', message: '会话不存在' }, 404) }, () => streamResponse([]));
    const pn = mountChatConversationPage(nf.ctx, 'conv-1');
    await flush();
    expect(nf.view.innerHTML).toContain(UI_ERROR_TEXT.conversation_not_found);
    pn.destroy();

    let detail = detailOf([turnJson({ turnId: 't1' })]);
    const h = makeCtx({ '/api/chat/bootstrap': BOOTSTRAP, '/api/chat/conversations/conv-1': () => detail, '/api/tasks/k-t1/events': [] }, () => streamResponse([]));
    const page = mountChatConversationPage(h.ctx, 'conv-1');
    await flush();
    expect(h.timers.filter((t) => t.ms === 15_000)).toHaveLength(0); // 全终态：不轮询
    detail = detailOf([turnJson({ turnId: 't1', taskStatus: 'paused' })]);
    click(h.view, { action: 'refresh' });
    await flush();
    expect(h.timers.filter((t) => t.ms === 15_000)).toHaveLength(1); // 挂起回合：轮询会话详情
    detail = detailOf([turnJson({ turnId: 't1' })]);
    h.timers.find((t) => t.ms === 15_000)!.fn();
    await flush();
    expect(h.timers.filter((t) => t.ms === 15_000)).toHaveLength(0);
    page.destroy();
  });
});

// 第八阶段批次 8E（8B-0 §5.3；TASK-479）：运行中回合的「已运行时长 · 最近事件时间」——
//   页面控制器按 ELAPSED_TICK_MS 定时刷新进度行（只改 textContent，不重渲染整页）；仅存在 running 回合时计时，
//   回合到终态 / 认证失效 / 离开页面（destroy）时清除定时器。
describe('8E 运行中回合进度行与计时器', () => {
  const STARTED_AT = '2026-12-17T09:58:35.000Z'; // NOW − 85 s
  interface ProgressNode { dataset: { progressTurn: string }; textContent: string }

  function attachProgressQuery(view: StubEl, nodes: unknown[]): void {
    Object.assign(view, { querySelectorAll: (sel: string) => (sel === '[data-progress-turn]' ? nodes : []) });
  }

  it('running 回合渲染进度行（自 startedAt 计时）并启动一个计时器；计时刷新只改进度行文本；到终态后清除', async () => {
    const detail = detailOf([turnJson({ turnId: 't1', taskStatus: 'running', startedAt: STARTED_AT })]);
    const h = makeCtx({ '/api/chat/bootstrap': BOOTSTRAP, '/api/chat/conversations/conv-1': detail }, () => streamResponse([]));
    let now = NOW;
    h.ctx.now = () => now;
    const node: ProgressNode = { dataset: { progressTurn: 't1' }, textContent: '' };
    attachProgressQuery(h.view, [node]);
    const page = mountChatConversationPage(h.ctx, 'conv-1');
    await flush();
    expect(count(h.view.innerHTML, 'data-progress-turn="t1"')).toBe(1);
    expect(h.view.innerHTML).toContain('已运行 1 分 25 秒');
    expect(h.view.innerHTML).toContain('回合创建时间'); // 尚无事件 → 回落回合创建时间并明示
    expect(timersOf(h, ELAPSED_TICK_MS)).toHaveLength(1);

    now = NOW + 10_000;
    const before = h.view.innerHTML;
    h.timers.find((t) => t.ms === ELAPSED_TICK_MS)!.fn();
    expect(node.textContent).toContain('已运行 1 分 35 秒');
    expect(h.view.innerHTML).toBe(before); // 不整页重渲染
    expect(timersOf(h, ELAPSED_TICK_MS)).toHaveLength(1); // 仍 running → 继续计时

    detail.turns[0].taskStatus = 'succeeded';
    click(h.view, { action: 'refresh' });
    await flush();
    expect(count(h.view.innerHTML, 'data-progress-turn')).toBe(0);
    expect(timersOf(h, ELAPSED_TICK_MS)).toHaveLength(0);
    page.destroy();
  });

  it('最近事件时间：收到流帧后取 lastTraceAt', async () => {
    const detail = detailOf([turnJson({ turnId: 't1', taskStatus: 'running', startedAt: STARTED_AT })]);
    const s = streamResponse([trace('task_started')]);
    s.close();
    const h = makeCtx({ '/api/chat/bootstrap': BOOTSTRAP, '/api/chat/conversations/conv-1': detail }, () => s);
    const page = mountChatConversationPage(h.ctx, 'conv-1');
    await flush();
    expect(h.view.innerHTML).toContain(`最近事件 ${formatTimestamp(RECENT)}`);
    expect(h.view.innerHTML).not.toContain('回合创建时间');
    page.destroy();
  });

  it('无 running 回合（排队 / 挂起 / 终态）不渲染进度行、不计时', async () => {
    const detail = detailOf([turnJson({ turnId: 't1', taskStatus: 'queued', startedAt: STARTED_AT }), turnJson({ turnId: 't2', taskStatus: 'paused', startedAt: STARTED_AT }), turnJson({ turnId: 't3' })]);
    const h = makeCtx({ '/api/chat/bootstrap': BOOTSTRAP, '/api/chat/conversations/conv-1': detail }, () => streamResponse([]));
    const page = mountChatConversationPage(h.ctx, 'conv-1');
    await flush();
    expect(count(h.view.innerHTML, 'data-progress-turn')).toBe(0);
    expect(timersOf(h, ELAPSED_TICK_MS)).toHaveLength(0);
    page.destroy();
  });

  it('认证失效与离开页面都清除计时器；视图不支持查询时计时刷新不抛错', async () => {
    const detail = detailOf([turnJson({ turnId: 't1', taskStatus: 'running', startedAt: STARTED_AT })]);
    const routes: Record<string, Route> = { '/api/chat/bootstrap': BOOTSTRAP, '/api/chat/conversations/conv-1': detail };
    const h = makeCtx(routes, () => streamResponse([]));
    const page = mountChatConversationPage(h.ctx, 'conv-1');
    await flush();
    expect(() => h.timers.find((t) => t.ms === ELAPSED_TICK_MS)!.fn()).not.toThrow(); // 桩视图无 querySelectorAll
    expect(timersOf(h, ELAPSED_TICK_MS)).toHaveLength(1);
    routes['/api/chat/bootstrap'] = 401;
    click(h.view, { action: 'refresh' });
    await flush();
    expect(timersOf(h, ELAPSED_TICK_MS)).toHaveLength(0);
    page.destroy();

    const again = makeCtx({ '/api/chat/bootstrap': BOOTSTRAP, '/api/chat/conversations/conv-1': detail }, () => streamResponse([]));
    const second = mountChatConversationPage(again.ctx, 'conv-1');
    await flush();
    expect(timersOf(again, ELAPSED_TICK_MS)).toHaveLength(1);
    second.destroy();
    expect(timersOf(again, ELAPSED_TICK_MS)).toHaveLength(0);
  });

  it('计时刷新跳过未知回合与不可显示的进度行', async () => {
    const detail = detailOf([turnJson({ turnId: 't1', taskStatus: 'running', startedAt: STARTED_AT }), turnJson({ turnId: 't2', taskStatus: 'paused' })]);
    const h = makeCtx({ '/api/chat/bootstrap': BOOTSTRAP, '/api/chat/conversations/conv-1': detail }, () => streamResponse([]));
    const stale: ProgressNode = { dataset: { progressTurn: 'nope' }, textContent: 'keep' };
    const bare: { textContent: string } = { textContent: 'keep' };
    const paused: ProgressNode = { dataset: { progressTurn: 't2' }, textContent: 'keep' };
    attachProgressQuery(h.view, [stale, bare, paused]);
    const page = mountChatConversationPage(h.ctx, 'conv-1');
    await flush();
    h.timers.find((t) => t.ms === ELAPSED_TICK_MS)!.fn();
    expect([stale.textContent, bare.textContent, paused.textContent]).toEqual(['keep', 'keep', 'keep']);
    page.destroy();
  });
});
