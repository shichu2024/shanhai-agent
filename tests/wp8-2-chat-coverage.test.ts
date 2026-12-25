import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { boot } from '../src/portal/ui/main.js';
import { createSseParser } from '../src/portal/ui/sseParser.js';
import { decodeSseData, reduceTimeline } from '../src/portal/ui/chatTimeline.js';
import { failureExplanation } from '../src/portal/ui/chatReplyText.js';
import { approvalOf } from '../src/portal/ui/chatTimeline.js';
import { CHAT_COPY } from '../src/portal/ui/chatData.js';
import { NETWORK_ERROR_TEXT, AUTH_EXPIRED_TEXT, UI_ERROR_TEXT as ERR } from '../src/portal/ui/errors.js';
import { chatConversationPageHtml, chatPageHtml, type ChatConversationModel, type ChatPageModel } from '../src/portal/ui/chatView.js';
import { mountChatPage } from '../src/portal/ui/chatPage.js';
import { mountChatConversationPage } from '../src/portal/ui/chatConversationPage.js';
import type { PageCtx } from '../src/portal/ui/pageCtx.js';
import { fakeTimerHost, jsonResponse, makeSessionStorageStub, stubDoc, stubViewEl, submitEvent, type StubEl } from './wp7-3-mount-stubs.js';

// 第八阶段批次 8-2（TASK-436）：新 UI 文件的边界路径补齐——早退 / 门禁 / 销毁竞态 / 应答形状异常 / 可见性 / 壳层挂载。
// 与 wp8-2-chat-page / wp8-2-chat-conversation-page 互补，共同把新文件推到覆盖率门之上（不新增 v8 ignore）。

const NOW = Date.parse('2026-12-17T10:00:00.000Z');
const RECENT = new Date(NOW - 60_000).toISOString();
const BOOTSTRAP = { ok: true, defaultAgentId: null, agents: [{ agentId: 'chat-a', versionId: 'v1', version: 1, name: 'chat-a', chatCompatible: true }], provider: { name: 'demo', demo: true }, busy: false, hasPendingQueue: false };
const AUTH_TEXT = AUTH_EXPIRED_TEXT;

interface Call { path: string; init: RequestInit }
type Route = unknown | ((init: RequestInit) => unknown);

interface Harness {
  ctx: PageCtx;
  view: StubEl;
  doc: ReturnType<typeof stubDoc>;
  timers: { fn: () => void; ms: number }[];
  calls: Call[];
  posted: Array<{ path: string; body: unknown }>;
}

function makeCtx(routes: Record<string, Route>, stream: (path: string) => StreamHandle = () => streamResponse([])): Harness {
  const view = stubViewEl();
  const doc = stubDoc();
  const { host, timers } = fakeTimerHost();
  const calls: Call[] = [];
  const posted: Array<{ path: string; body: unknown }> = [];
  const fetchImpl = vi.fn(async (path: string, init: RequestInit) => {
    calls.push({ path, init });
    if (init.method === 'POST') posted.push({ path, body: JSON.parse(String(init.body)) });
    if (path.endsWith('/stream')) return stream(path).response;
    const hit = routes[path];
    if (hit === undefined) return jsonResponse({ ok: false, code: 'not_found', message: 'no route' }, 404);
    const value = typeof hit === 'function' ? await (hit as (i: RequestInit) => unknown)(init) : hit;
    if (value instanceof Response || (typeof value === 'object' && value !== null && typeof (value as Response).json === 'function')) return value as Response;
    if (typeof value === 'number') return jsonResponse({ ok: false, code: 'internal_error', message: 'x' }, value);
    return jsonResponse(value);
  });
  const ctx: PageCtx = { doc: doc as unknown as Document, view: view as unknown as HTMLElement, fetchImpl: fetchImpl as unknown as typeof fetch, timerHost: host, confirmBox: () => true, now: () => NOW };
  return { ctx, view, doc, timers, calls, posted };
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
const clickMiss = (view: StubEl): void => fire(view, 'click', { target: { closest: () => null } });
const input = (view: StubEl, value?: string, field = 'draft'): void => fire(view, 'input', { target: { closest: (sel: string) => (sel === '[data-field]' && field !== '' ? { dataset: { field } } : null), value } });
const change = (view: StubEl, value?: string, field = 'agent'): void => fire(view, 'change', { target: { closest: (sel: string) => (sel === '[data-field]' && field !== '' ? { dataset: { field } } : null), value } });
const submit = (view: StubEl): void => fire(view, 'submit', submitEvent());
const timersOf = (h: Harness, ms: number) => h.timers.filter((t) => t.ms === ms);

function turnJson(partial: Record<string, unknown> & { turnId: string }): Record<string, unknown> {
  return { turnId: partial.turnId, turnNo: 1, taskId: `k-${partial.turnId}`, agentId: 'chat-a', userMessage: `消息-${partial.turnId}`, taskStatus: 'succeeded', createdAt: RECENT, terminalFailureClass: null, cancelReason: null, approval: null, delegation: null, ...partial };
}
function detailOf(turns: Array<Record<string, unknown>>): Record<string, unknown> {
  return { ok: true, conversation: { conversationId: 'conv-1', agentId: 'chat-a', title: null, createdAt: RECENT, lastTurnAt: null }, turns };
}

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
interface StreamHandle { response: Response; push: (s: string) => void; close: () => void }
function streamResponse(chunks: string[] = []): StreamHandle {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start: (c) => { controller = c; } });
  const handle: StreamHandle = {
    response: new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    push: (s: string) => controller.enqueue(enc(s)),
    close: () => controller.close(),
  };
  for (const c of chunks) handle.push(c);
  return handle;
}
const done = (taskStatus: string): string => `event: done\ndata: ${JSON.stringify({ turnId: 't', taskId: 'k', taskStatus })}\n\n`;

beforeEach(() => { vi.stubGlobal('sessionStorage', makeSessionStorageStub({ 'shanhai-portal-token': 'tok' })); });
afterEach(() => { vi.unstubAllGlobals(); });

describe('8-2 sseParser 边界：无冒号行 / 无空格值 / flush 残行（CRLF）', () => {
  it('字段无冒号按字段名、值无前导空格原样、未知字段忽略', () => {
    const p = createSseParser();
    const out = [...p.push(enc('event:x\ndata:y\r\nfoo\r\nid:7\r\n\r\n')), ...p.flush()];
    expect(out).toEqual([{ event: 'x', data: 'y', id: '7' }]);
  });

  it('flush 残行以 \\r 结尾：剥 \\r 后吞入并派发', () => {
    const p = createSseParser();
    p.push(enc('event: message\n'));
    const out = [...p.push(enc('data: q\r')), ...p.flush()];
    expect(out).toEqual([{ event: 'message', data: 'q', id: '' }]);
  });
});

describe('8-2 chatData 边界', () => {
  it('policy_denied 先到（无 requested 条目）→ 建 denied 卡片；callNo 缺失按 0；trace 帧缺 eventType → ignored', () => {
    const denied = reduceTimeline([], { eventId: 'e', eventType: 'policy_denied', timestamp: 't', toolId: 'rm', reasonCode: 'risk', message: 'no' });
    expect(denied[0]).toMatchObject({ kind: 'tool', callNo: 0, status: 'denied', detail: 'risk：no' });
    expect(decodeSseData({ event: 'trace', data: '{"eventId":"e"}', id: '' })).toEqual({ kind: 'ignored' });
    expect(failureExplanation('()', null)).toBe(CHAT_COPY.failureUnknown);
  });

  it('approvalOf：决议事件 requestId 与基线相同只改 decision（已覆盖）；基线 null 且事件无 requestId → null', () => {
    expect(approvalOf(reduceTimeline([], { eventId: 'e', eventType: 'approval_decided', timestamp: 't', decision: 'approved' }), null)).toBeNull();
  });
});

describe('8-2 chatView 边界', () => {
  const conversation = { conversationId: 'conv-1', agentId: 'chat-a', title: null, createdAt: RECENT, lastTurnAt: null };
  const bootstrap = { defaultAgentId: null, agents: [{ agentId: 'chat-a', versionId: 'v1', version: 1, name: 'chat-a', chatCompatible: true }], providerName: 'demo', demo: true, busy: false, hasPendingQueue: false };

  it('首页状态说明：槽位占用 / 排队标志后缀', () => {
    const html = chatPageHtml({ loading: false, bootstrap: { ...bootstrap, busy: true, hasPendingQueue: true }, conversations: [], total: 0, selectedAgentId: '', draft: '', feedback: null, error: null, now: NOW });
    expect(html).toContain('执行槽位占用中');
    expect(html).toContain('有排队回合');
  });

  it('会话页：会话无回合 → 空态；bootstrap 未知 → 无演示标识', () => {
    const base: ChatConversationModel = { conversation, turns: [], participants: [], addableAgents: [], bootstrap, draft: '', feedback: null, error: null, showSchedule: false, now: NOW };
    expect(chatConversationPageHtml(base)).toContain(CHAT_COPY.listEmpty);
    expect(chatConversationPageHtml({ ...base, bootstrap: null })).not.toContain(CHAT_COPY.demoBanner);
    expect(chatConversationPageHtml({ ...base, error: { message: 'x', retry: true } })).toContain('data-action="retry"');
  });
});

describe('8-2 壳层挂载：#/chat 与 #/chat/:id 经 boot 挂载对话页控制器', () => {
  function stubDocument() {
    interface StubEl2 { id: string, innerHTML: string, textContent: string, value: string, className: string, dataset: Record<string, string>, listeners: Map<string, Array<(ev?: unknown) => void>>, addEventListener(t: string, f: (ev?: unknown) => void): void, removeEventListener(t: string, f: (ev?: unknown) => void): void }
    const byId = new Map<string, StubEl2>();
    const el = (id: string) => {
      const e = { id, innerHTML: '', textContent: '', value: '', className: '', dataset: {}, listeners: new Map<string, Array<(ev?: unknown) => void>>(), addEventListener(t: string, f: (ev?: unknown) => void) { e.listeners.set(t, [...(e.listeners.get(t) ?? []), f]); }, removeEventListener(t: string, f: (ev?: unknown) => void) { e.listeners.set(t, (e.listeners.get(t) ?? []).filter((x) => x !== f)); } };
      byId.set(id, e);
      return e;
    };
    el('view'); el('token-form'); el('token-state'); el('connection-indicator');
    const docListeners = new Map<string, Array<() => void>>();
    return {
      hidden: false,
      getElementById: (id: string) => byId.get(id) ?? null,
      querySelectorAll: () => [],
      addEventListener: (t: string, f: () => void) => { docListeners.set(t, [...(docListeners.get(t) ?? []), f]); },
      removeEventListener: (t: string, f: () => void) => { docListeners.set(t, (docListeners.get(t) ?? []).filter((x) => x !== f)); },
    };
  }

  function fakeTimerHost() {
    const timers: Array<{ fn: () => void; ms: number; id: number }> = [];
    let seq = 0;
    return { timers, host: { set: (fn: () => void, ms: number) => { seq += 1; timers.push({ fn, ms, id: seq }); return seq; }, clear: (h: unknown) => { const i = timers.findIndex((t) => t.id === h); if (i >= 0) timers.splice(i, 1); } } };
  }

  it('缺省 hash → 麒麟·对话首页（控制器拉 bootstrap / 会话列表）；#/chat/:id → 会话页（拉会话详情）', async () => {
    const calls: string[] = [];
    const fetchImpl = (async (path: string) => { calls.push(path); return jsonResponse({ ok: true, agents: [], conversations: [], total: 0, turns: [], conversation: null }); }) as unknown as typeof fetch;
    const doc = stubDocument();
    vi.stubGlobal('location', { hash: '', pathname: '/', search: '', replace: vi.fn() });
    vi.stubGlobal('history', { replaceState: vi.fn() });
    const { host, timers } = fakeTimerHost();
    boot({ document: doc as unknown as Document, window: { addEventListener: () => {}, confirm: () => true } as unknown as Window, timerHost: host, fetchImpl });
    await flush(4);
    expect(doc.getElementById('view')!.innerHTML).toContain('麒麟');
    expect(calls.some((c) => c === '/api/chat/bootstrap')).toBe(true);
    for (const t of timers.splice(0)) t.fn();
    await flush(4);

    const doc2 = stubDocument();
    vi.stubGlobal('location', { hash: '#/chat/conv-1', pathname: '/', search: '', replace: vi.fn() });
    boot({ document: doc2 as unknown as Document, window: { addEventListener: () => {}, confirm: () => true } as unknown as Window, timerHost: fakeTimerHost().host, fetchImpl });
    await flush(4);
    expect(doc2.getElementById('view')!.innerHTML).toContain('对话会话');
    expect(calls.some((c) => c === '/api/chat/conversations/conv-1')).toBe(true);
  });
});

describe('8-2 首页控制器边界', () => {
  it('点击无动作元素 / 非字段变更 / 无值输入与变更 / 可见性切换 均安全；重复提交被门禁忽略', async () => {
    let release!: (v: unknown) => void;
    const h = makeCtx({
      '/api/chat/bootstrap': BOOTSTRAP,
      '/api/chat/conversations': { conversations: [], total: 0 },
      '/api/chat/messages': () => new Promise((r) => { release = r; }),
    });
    vi.stubGlobal('location', Object.defineProperty({}, 'hash', { get: () => '#/chat', set: () => {} }));
    const page = mountChatPage(h.ctx);
    await flush();
    clickMiss(h.view);
    click(h.view, { action: 'unknown' });
    change(h.view, 'x', '');
    change(h.view);
    input(h.view, 'x', '');
    input(h.view);
    fire(h.view, 'submit', submitEvent());
    expect(h.posted).toHaveLength(0); // 空消息
    input(h.view, 'hi');
    submit(h.view);
    submit(h.view); // 在途期间重复提交 → 门禁忽略
    expect(h.posted).toHaveLength(1);
    for (const fn of [...(h.doc.listeners.get('visibilitychange') ?? [])]) fn({ target: { hidden: true } });
    for (const fn of [...(h.doc.listeners.get('visibilitychange') ?? [])]) fn();
    release({ ok: true, conversationId: 'c', turnId: 't', taskId: 'k', taskStatus: 'queued' });
    await flush();
    page.destroy();
  });

  it('认证失效后点「重试」不再发请求', async () => {
    const h = makeCtx({ '/api/chat/bootstrap': 401, '/api/chat/conversations': 401 });
    const page = mountChatPage(h.ctx);
    await flush();
    expect(h.view.innerHTML).toContain(AUTH_TEXT);
    const before = h.calls.length;
    click(h.view, { action: 'retry' });
    await flush();
    expect(h.calls.length).toBe(before);
    page.destroy();
  });
});

describe('8-2 会话页控制器边界', () => {
  it('取消：确认框拒绝 → 无请求无反馈；取消 http 失败 / 应答缺 mode → 分类文案；取消缺 taskId 忽略；点击无动作 / 非字段输入忽略；可见性切换', async () => {
    let mode: 'ok' | 'fail' = 'ok';
    let confirm = false;
    const h = makeCtx({
      '/api/chat/bootstrap': BOOTSTRAP,
      '/api/chat/conversations/conv-1': detailOf([turnJson({ turnId: 't1', taskStatus: 'queued' })]),
      '/api/tasks/k-t1/cancel': () => (mode === 'ok' ? { ok: true } : jsonResponse({ ok: false, code: 'internal_error', message: 'boom' }, 500)),
    });
    const page = mountChatConversationPage({ ...h.ctx, confirmBox: () => confirm }, 'conv-1');
    await flush();
    click(h.view, { action: 'cancel-turn', taskId: 'k-t1', taskStatus: 'queued' });
    await flush();
    expect(h.posted).toHaveLength(0);
    expect(h.view.innerHTML).not.toContain('取消成功');
    confirm = true;
    click(h.view, { action: 'cancel-turn' });
    expect(h.posted).toHaveLength(0); // 缺 taskId
    click(h.view, { action: 'cancel-turn', taskId: 'k-t1', taskStatus: 'queued' });
    await flush();
    expect(h.view.innerHTML).toContain('取消成功（mode=—）');
    mode = 'fail';
    click(h.view, { action: 'cancel-turn', taskId: 'k-t1', taskStatus: 'queued' });
    await flush();
    expect(h.view.innerHTML).toContain(ERR.internal_error);
    clickMiss(h.view);
    input(h.view, 'x', '');
    input(h.view);
    for (const fn of [...(h.doc.listeners.get('visibilitychange') ?? [])]) fn({ target: { hidden: true } });
    for (const fn of [...(h.doc.listeners.get('visibilitychange') ?? [])]) fn();
    page.destroy();
  });

  it('审批 / 续跑 / 调度：在途期间重复点击被门禁忽略；审批 http 失败按码面；调度应答无 scheduledTurnIds', async () => {
    const approval = { requestId: 'r1', toolId: 'l3-op', decision: 'pending', decidedAt: null, timeoutAt: null, callRef: '1' };
    let release!: (v: unknown) => void;
    const h = makeCtx({
      '/api/chat/bootstrap': { ...BOOTSTRAP, busy: true },
      '/api/chat/conversations/conv-1': detailOf([turnJson({ turnId: 't1', taskStatus: 'paused', approval })]),
      '/api/approvals/r1/approve': () => new Promise((r) => { release = r; }),
      '/api/chat/conversations/conv-1/schedule': { ok: true },
    });
    const page = mountChatConversationPage(h.ctx, 'conv-1');
    await flush();
    click(h.view, { action: 'approve', requestId: 'r1' });
    click(h.view, { action: 'approve', requestId: 'r1' });
    expect(h.posted).toHaveLength(1);
    release(jsonResponse({ ok: false, code: 'already_decided', message: 'x' }, 409));
    await flush();
    expect(h.view.innerHTML).toContain(ERR.already_decided);
    click(h.view, { action: 'schedule' });
    click(h.view, { action: 'schedule' });
    await flush();
    expect(h.posted.filter((p) => p.path.endsWith('/schedule'))).toHaveLength(1);
    expect(h.view.innerHTML).toContain('本次 0 个');
    page.destroy();
  });

  it('续跑：在途期间重复点击被门禁忽略', async () => {
    let release!: (v: unknown) => void;
    const paused = { requestId: 'r1', toolId: 'l3-op', decision: 'approved', decidedAt: RECENT, timeoutAt: null, callRef: '1' };
    let detail = detailOf([turnJson({ turnId: 't1', taskStatus: 'paused', approval: paused })]);
    const h = makeCtx({
      '/api/chat/bootstrap': BOOTSTRAP,
      '/api/chat/conversations/conv-1': () => detail,
      '/api/chat/conversations/conv-1/turns/t1/resume': () => new Promise((r) => { release = r; }),
    });
    const page = mountChatConversationPage(h.ctx, 'conv-1');
    await flush();
    click(h.view, { action: 'resume', requestId: 'r1' });
    click(h.view, { action: 'resume', requestId: 'r1' });
    expect(h.posted).toHaveLength(1);
    // 受理后的派发窗口投影（续跑已出队占槽、任务行尚未离开 Paused）——在途期间「已续跑」回执保留（TASK-455 二次返修）
    detail = detailOf([turnJson({ turnId: 't1', taskStatus: 'paused', approval: paused, resuming: true })]);
    release({ ok: true, taskId: 'k-t1', pid: 1, logFile: 'x.log' });
    await flush();
    expect(h.view.innerHTML).toContain(CHAT_COPY.resumed);
    page.destroy();
  });

  it('发送：应答缺 turnId / taskId / taskStatus 的形状处理', async () => {
    let n = 0;
    const h = makeCtx({
      '/api/chat/bootstrap': BOOTSTRAP,
      '/api/chat/conversations/conv-1': detailOf([]),
      '/api/chat/messages': () => {
        n += 1;
        if (n === 1) return { ok: true, taskId: 'k' }; // 缺 turnId
        if (n === 2) return { ok: true, turnId: 't' }; // 缺 taskId
        return { ok: true, turnId: 't9', taskId: 'k9' }; // 缺 taskStatus → queued
      },
    });
    const page = mountChatConversationPage(h.ctx, 'conv-1');
    await flush();
    input(h.view, 'a');
    submit(h.view);
    await flush();
    expect(h.view.innerHTML).toContain(CHAT_COPY.sendNoConversationId);
    input(h.view, 'b');
    submit(h.view);
    await flush();
    expect(h.view.innerHTML).toContain(CHAT_COPY.sendNoConversationId);
    input(h.view, 'c');
    submit(h.view);
    await flush();
    expect(h.view.innerHTML).toContain('data-turn-id="t9"');
    expect(h.view.innerHTML).toContain(CHAT_COPY.turnStatusText.queued);
    page.destroy();
  });

  it('读面：bootstrap 失败但详情正常（槽位按未知处理）；详情 500（会话未加载）→ 可重试错误态，重试恢复；已加载后详情失败保留旧渲染', async () => {
    let bootFail = true;
    let detailFail = true;
    const h = makeCtx({
      '/api/chat/bootstrap': () => (bootFail ? jsonResponse({ ok: false, code: 'internal_error', message: 'b' }, 500) : BOOTSTRAP),
      '/api/chat/conversations/conv-1': () => (detailFail ? jsonResponse({ ok: false, code: 'internal_error', message: 'd' }, 500) : detailOf([turnJson({ turnId: 't1', taskStatus: 'running', createdAt: RECENT })])),
    });
    const page = mountChatConversationPage(h.ctx, 'conv-1');
    await flush();
    expect(h.view.innerHTML).toContain('会话加载失败');
    expect(h.view.innerHTML).toContain('data-action="retry"');
    detailFail = false;
    bootFail = false;
    click(h.view, { action: 'retry' });
    await flush();
    expect(h.view.innerHTML).toContain('消息-t1');
    bootFail = true;
    detailFail = true;
    click(h.view, { action: 'refresh' });
    await flush();
    expect(h.view.innerHTML).toContain('消息-t1'); // 保留旧渲染
    expect(h.view.innerHTML).not.toContain('会话加载失败');
    page.destroy();
  });

  it('销毁竞态：刷新 / 轮询 / 收尾补读在途时销毁 → 不再渲染；认证失效后点刷新不再发请求', async () => {
    let releaseBoot!: (v: unknown) => void;
    let releaseTask!: (v: unknown) => void;
    let releaseEvents!: (v: unknown) => void;
    const s1 = streamResponse([done('running')]);
    s1.close();
    const s2 = streamResponse([`event: trace\ndata: {"eventId":"e1","eventType":"task_started","timestamp":"t"}\n\nevent: done\ndata: {"taskStatus":"succeeded"}\n`]);
    s2.close();
    let bootCalls = 0;
    let streamCalls = 0;
    const h = makeCtx({
      '/api/chat/bootstrap': () => { bootCalls += 1; return bootCalls <= 2 ? BOOTSTRAP : new Promise((r) => { releaseBoot = r; }); },
      '/api/chat/conversations/conv-1': detailOf([turnJson({ turnId: 't1', taskStatus: 'running' })]),
      '/api/tasks/k-t1': () => new Promise((r) => { releaseTask = r; }),
      '/api/tasks/k-t1/events': () => new Promise((r) => { releaseEvents = r; }),
    }, () => { streamCalls += 1; return streamCalls === 1 ? s1 : s2; });
    const page = mountChatConversationPage(h.ctx, 'conv-1');
    await flush();
    // 轮询在途时销毁
    timersOf(h, 3000)[0].fn();
    page.destroy();
    releaseTask(jsonResponse({ status: 'running' }));
    await flush();
    expect(h.timers).toHaveLength(0);
    // 收尾补读在途时销毁
    const page2 = mountChatConversationPage(h.ctx, 'conv-1');
    await flush();
    expect(streamCalls).toBe(2);
    page2.destroy(); // 收尾补读（/events）在途时销毁
    releaseEvents(jsonResponse([]));
    await flush();
    expect(h.timers).toHaveLength(0);
    // 刷新在途（bootstrap 未返回）时销毁 → 返回后不再渲染
    const page2b = mountChatConversationPage(h.ctx, 'conv-1');
    const htmlBefore = h.view.innerHTML;
    page2b.destroy();
    releaseBoot(BOOTSTRAP);
    await flush();
    expect(h.view.innerHTML).toBe(htmlBefore);
    expect(h.timers).toHaveLength(0);

    // 认证失效后点刷新
    const u = makeCtx({ '/api/chat/bootstrap': 401, '/api/chat/conversations/conv-1': 401 });
    const page3 = mountChatConversationPage(u.ctx, 'conv-1');
    await flush();
    expect(u.view.innerHTML).toContain(AUTH_TEXT);
    const before = u.calls.length;
    click(u.view, { action: 'refresh' });
    await flush();
    expect(u.calls.length).toBe(before);
    page3.destroy();
  });

  it('流细节：半帧分块不提前派发；流尾残帧经 flush 派发 done；坏 JSON 帧忽略；回合由挂起→运行（重连中）→再挂起：清重连并按状态变化重读事件', async () => {
    const approval = { requestId: 'r2', toolId: 'docs', decision: 'pending', decidedAt: null, timeoutAt: null, callRef: '1' };
    let detail = detailOf([turnJson({ turnId: 't1', taskStatus: 'paused', approval })]);
    let streamCount = 0;
    const partial = streamResponse(['event: trace\ndata: {"eventId":"e1","eventTy']);
    const tail = streamResponse(['event: trace\ndata: {"eventId":"e2","eventType":"task_started","timestamp":"t"}\n\n', 'event: trace\ndata: {bad json}\n\n', 'event: done\ndata: {"taskStatus":"succeeded"}\n']);
    tail.close();
    const h = makeCtx({
      '/api/chat/bootstrap': BOOTSTRAP,
      '/api/chat/conversations/conv-1': () => detail,
      '/api/tasks/k-t1/events': [JSON.parse('{"eventId":"e0","eventType":"task_started","timestamp":"t"}')],
    }, () => { streamCount += 1; return streamCount === 1 ? partial : tail; });
    const page = mountChatConversationPage(h.ctx, 'conv-1');
    await flush();
    expect(h.calls.filter((c) => c.path.endsWith('/stream'))).toHaveLength(0); // 挂起回合：一次性渲染
    // 挂起 → 运行（别处续跑）：开流；半帧不派发
    detail = detailOf([turnJson({ turnId: 't1', taskStatus: 'running' })]);
    click(h.view, { action: 'refresh' });
    await flush();
    expect(h.calls.filter((c) => c.path.endsWith('/stream'))).toHaveLength(1);
    // 服务端关流而无 done → 重连态
    partial.close();
    await flush();
    expect(timersOf(h, 1000)).toHaveLength(1);
    // 刷新看到回合又挂起 → 清重连定时器，状态变化 → 重读事件（挂起后的新事件不缺席）
    detail = detailOf([turnJson({ turnId: 't1', taskStatus: 'paused', approval })]);
    click(h.view, { action: 'refresh' });
    await flush();
    expect(timersOf(h, 1000)).toHaveLength(0);
    expect(h.calls.filter((c) => c.path === '/api/tasks/k-t1/events')).toHaveLength(2);
    // 再运行 → 新流：坏 JSON 帧忽略 + 流尾残帧 flush 派发 done(succeeded)
    detail = detailOf([turnJson({ turnId: 't1', taskStatus: 'running' })]);
    click(h.view, { action: 'refresh' });
    await flush();
    expect(h.calls.filter((c) => c.path.endsWith('/stream'))).toHaveLength(2);
    expect(h.view.innerHTML).toContain('badge--status-succeeded');
    expect(timersOf(h, 1000)).toHaveLength(0);
    page.destroy();
  });

  it('轮询应答异常（网络失败 / null 体）→ 继续轮询；续跑缺 requestId 忽略', async () => {
    let n = 0;
    const s = streamResponse([done('running')]);
    s.close();
    const h = makeCtx({
      '/api/chat/bootstrap': BOOTSTRAP,
      '/api/chat/conversations/conv-1': detailOf([turnJson({ turnId: 't1', taskStatus: 'running', approval: { requestId: 'r1', toolId: 'l3-op', decision: 'approved', decidedAt: RECENT, timeoutAt: null, callRef: '1' } })]),
      '/api/tasks/k-t1': () => { n += 1; return n === 1 ? jsonResponse(null) : Promise.reject(new TypeError('net')); },
    }, () => s);
    const page = mountChatConversationPage(h.ctx, 'conv-1');
    await flush();
    timersOf(h, 3000)[0].fn();
    await flush();
    expect(timersOf(h, 3000)).toHaveLength(1);
    h.timers.find((t) => t.ms === 3000)!.fn();
    await flush();
    expect(timersOf(h, 3000)).toHaveLength(1);
    click(h.view, { action: 'resume' });
    expect(h.posted).toHaveLength(0);
    page.destroy();
  });

  it('网络失败分类：审批网络失败走断网口径', async () => {
    const h = makeCtx({
      '/api/chat/bootstrap': BOOTSTRAP,
      '/api/chat/conversations/conv-1': detailOf([turnJson({ turnId: 't1', taskStatus: 'paused', approval: { requestId: 'r1', toolId: 'l3-op', decision: 'pending', decidedAt: null, timeoutAt: null, callRef: '1' } })]),
      '/api/approvals/r1/deny': () => Promise.reject(new TypeError('net')),
    });
    const page = mountChatConversationPage(h.ctx, 'conv-1');
    await flush();
    click(h.view, { action: 'deny', requestId: 'r1' });
    await flush();
    expect(h.view.innerHTML).toContain(NETWORK_ERROR_TEXT);
    page.destroy();
  });
});
