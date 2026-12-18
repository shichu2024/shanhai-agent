import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { mountChatPage } from '../src/portal/ui/chatPage.js';
import type { PageCtx } from '../src/portal/ui/pageCtx.js';
import { AUTH_EXPIRED_TEXT, NETWORK_ERROR_TEXT, UI_ERROR_TEXT } from '../src/portal/ui/errors.js';
import { CHAT_COPY } from '../src/portal/ui/chatData.js';
import { fakeTimerHost, jsonResponse, makeSessionStorageStub, stubDoc, stubViewEl, submitEvent, type StubEl } from './wp7-3-mount-stubs.js';

// 第八阶段批次 8-2（设计 V0.3a §4.1.2 首页；TASK-436）：Chat 首页控制器——
//   bootstrap + 会话列表并发拉取、Agent 预选（defaultAgentId）、选择器变更、草稿、发送（202 → 切到会话页）、
//   发送失败分类文案、读面 401、首拉失败可重试、单面失败保留另一面、轮询与销毁。node 环境无 DOM：view/doc/timerHost/fetch 全注入桩。

const BOOTSTRAP = { ok: true, defaultAgentId: 'chat-a', agents: [{ agentId: 'chat-a', versionId: 'v1', version: 1, name: 'chat-a', chatCompatible: true }, { agentId: 'chat-b', versionId: 'v1', version: 1, name: 'chat-b', chatCompatible: true }], provider: { name: 'demo', demo: true }, busy: false, hasPendingQueue: false };
const LIST = { ok: true, conversations: [{ conversationId: 'conv-1', agentId: 'chat-a', title: 'T1', createdAt: '2026-12-17T09:00:00.000Z', lastTurnAt: null }], total: 1 };

interface Call { path: string; init: RequestInit }
type Route = unknown | ((init: RequestInit) => unknown);

interface Harness {
  ctx: PageCtx;
  view: StubEl;
  timers: { fn: () => void; ms: number }[];
  calls: Call[];
  posted: unknown[];
}

function makeCtx(routes: Record<string, Route>): Harness {
  const view = stubViewEl();
  const doc = stubDoc();
  const { host, timers } = fakeTimerHost();
  const calls: Call[] = [];
  const posted: unknown[] = [];
  const fetchImpl = vi.fn(async (path: string, init: RequestInit) => {
    calls.push({ path, init });
    if (init.method === 'POST') posted.push(JSON.parse(String(init.body)));
    const hit = routes[path];
    if (hit === undefined) return jsonResponse({ ok: false, code: 'not_found', message: 'no route' }, 404);
    const raw = typeof hit === 'function' ? (hit as (i: RequestInit) => unknown | Promise<unknown>)(init) : hit;
    const value = raw instanceof Promise ? await raw : raw; // 延迟应答夹具：路由返回 Promise（在途请求）
    if (value instanceof Response || (typeof value === 'object' && value !== null && typeof (value as Response).json === 'function')) return value as Response;
    if (typeof value === 'number') return jsonResponse({ ok: false, code: 'internal_error', message: 'x' }, value);
    return jsonResponse(value);
  });
  const ctx: PageCtx = { doc: doc as unknown as Document, view: view as unknown as HTMLElement, fetchImpl: fetchImpl as unknown as typeof fetch, timerHost: host, confirmBox: () => true, now: () => Date.parse('2026-12-17T10:00:00.000Z') };
  return { ctx, view, timers, calls, posted };
}

async function flush(times = 8): Promise<void> {
  for (let i = 0; i < times; i += 1) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
  for (let i = 0; i < times; i += 1) await Promise.resolve();
}

function fire(view: StubEl, type: string, ev: unknown): void {
  for (const fn of [...(view.listeners.get(type) ?? [])]) fn(ev);
}

const click = (view: StubEl, dataset: Record<string, string>): void => fire(view, 'click', { preventDefault: () => {}, target: { closest: (sel: string) => (sel === '[data-action]' ? { dataset } : null) } });
const input = (view: StubEl, value: string, field = 'draft'): void => fire(view, 'input', { target: { closest: (sel: string) => (sel === '[data-field]' && field !== '' ? { dataset: { field } } : null), value } });
const change = (view: StubEl, value: string): void => fire(view, 'change', { target: { closest: (sel: string) => (sel === '[data-field]' ? { dataset: { field: 'agent' } } : null), value } });
const submit = (view: StubEl): void => fire(view, 'submit', submitEvent());

function stubLocation(hash: string): ReturnType<typeof vi.fn> {
  const setter = vi.fn();
  vi.stubGlobal('location', Object.defineProperty({}, 'hash', { get: () => hash, set: setter }));
  return setter;
}

beforeEach(() => { vi.stubGlobal('sessionStorage', makeSessionStorageStub({ 'shanhai-portal-token': 'tok' })); });
afterEach(() => { vi.unstubAllGlobals(); });

describe('8-2 mountChatPage（首页控制器）', () => {
  it('首拉 bootstrap + 会话列表（缺省分页）；预选 defaultAgentId；轮询周期 10s；销毁停轮询并解绑', async () => {
    const h = makeCtx({ '/api/chat/bootstrap': BOOTSTRAP, '/api/chat/conversations': LIST });
    const page = mountChatPage(h.ctx);
    expect(h.view.innerHTML).toContain('加载中');
    await flush();
    expect(h.calls.map((c) => c.path)).toEqual(['/api/chat/bootstrap', '/api/chat/conversations']);
    expect((h.calls[0].init.headers as Record<string, string>).Authorization).toBe('Bearer tok');
    expect(h.view.innerHTML).toContain('T1');
    expect(h.view.innerHTML).toMatch(/<option value="chat-a" selected>/);
    expect(h.view.innerHTML).toContain('演示模式');
    expect(h.timers).toHaveLength(1);
    expect(h.timers[0].ms).toBe(10_000);
    h.timers[0].fn(); // 轮询拍：重拉两面
    await flush();
    expect(h.calls).toHaveLength(4);
    page.destroy();
    expect(h.timers).toHaveLength(0);
    expect(h.view.listeners.get('click')).toHaveLength(0);
  });

  it('Agent 选择器变更与草稿输入；defaultAgentId 不在候选内 → 不预选', async () => {
    const h = makeCtx({ '/api/chat/bootstrap': { ...BOOTSTRAP, defaultAgentId: 'ghost' }, '/api/chat/conversations': LIST });
    const page = mountChatPage(h.ctx);
    await flush();
    expect(h.view.innerHTML).not.toMatch(/<option value="[^"]*" selected>/);
    change(h.view, 'chat-b');
    input(h.view, '你好');
    input(h.view, 'x', ''); // 非字段输入忽略
    change(h.view, 'chat-b'); // 重渲染：草稿与选择保持
    expect(h.view.innerHTML).toMatch(/<option value="chat-b" selected>/);
    expect(h.view.innerHTML).toContain('你好');
    click(h.view, { action: 'unknown' }); // 未知动作忽略
    page.destroy();
  });

  it('发送：空消息不发；202 后按应答 conversationId 切到会话页', async () => {
    const h = makeCtx({
      '/api/chat/bootstrap': BOOTSTRAP,
      '/api/chat/conversations': LIST,
      '/api/chat/messages': { ok: true, conversationId: 'conv/new', turnId: 't1', taskId: 'k1', taskStatus: 'queued' },
    });
    const setter = stubLocation('#/chat');
    const page = mountChatPage(h.ctx);
    await flush();
    submit(h.view);
    expect(h.posted).toHaveLength(0); // 空消息前端不发
    input(h.view, '  第一条  ');
    submit(h.view);
    await flush();
    expect(h.posted).toEqual([{ text: '第一条', agentId: 'chat-a' }]);
    expect(setter).toHaveBeenCalledWith('#/chat/conv%2Fnew');
    page.destroy();
  });

  it('发送失败：4xx 按码面文案；网络失败按断网口径；应答缺 conversationId → 如实提示；无候选 Agent 时不带 agentId', async () => {
    let mode: 'http' | 'network' | 'no-id' | 'ok' = 'http';
    const h = makeCtx({
      '/api/chat/bootstrap': { ...BOOTSTRAP, agents: [], defaultAgentId: null },
      '/api/chat/conversations': LIST,
      '/api/chat/messages': () => {
        if (mode === 'http') return jsonResponse({ ok: false, code: 'invalid_message', message: 'too long' }, 400);
        if (mode === 'network') throw new TypeError('Failed to fetch');
        if (mode === 'no-id') return { ok: true };
        return { ok: true, conversationId: 'c', turnId: 't', taskId: 'k', taskStatus: 'queued' };
      },
    });
    stubLocation('#/chat');
    const page = mountChatPage(h.ctx);
    await flush();
    expect(h.view.innerHTML).toContain(CHAT_COPY.setupGuide);
    input(h.view, 'x');
    submit(h.view);
    await flush();
    expect(h.view.innerHTML).toContain(UI_ERROR_TEXT.invalid_message);
    mode = 'network';
    submit(h.view);
    await flush();
    expect(h.view.innerHTML).toContain(NETWORK_ERROR_TEXT);
    mode = 'no-id';
    submit(h.view);
    await flush();
    expect(h.view.innerHTML).toContain(CHAT_COPY.sendNoConversationId);
    mode = 'ok';
    submit(h.view);
    await flush();
    expect(h.posted.at(-1)).toEqual({ text: 'x' });
    page.destroy();
  });

  it('首拉双面失败 → 错误态 + 重试后恢复；未知动作忽略', async () => {
    let fail = true;
    const h = makeCtx({
      '/api/chat/bootstrap': () => (fail ? jsonResponse({ ok: false, code: 'internal_error', message: 'boom' }, 500) : BOOTSTRAP),
      '/api/chat/conversations': () => (fail ? jsonResponse({ ok: false, code: 'internal_error', message: 'boom' }, 500) : LIST),
    });
    const page = mountChatPage(h.ctx);
    await flush();
    expect(h.view.innerHTML).toContain(UI_ERROR_TEXT.internal_error);
    expect(h.view.innerHTML).toContain('data-action="retry"');
    fail = false;
    click(h.view, { action: 'retry' });
    await flush();
    expect(h.view.innerHTML).toContain('T1');
    click(h.view, { action: 'unknown' });
    page.destroy();
  });

  it('单面失败保留另一面（bootstrap 失败 → 列表照常渲染）；读面 401 → 认证失效提示并停轮询', async () => {
    const h = makeCtx({ '/api/chat/bootstrap': 500, '/api/chat/conversations': LIST });
    const page = mountChatPage(h.ctx);
    await flush();
    expect(h.view.innerHTML).toContain('T1');
    expect(h.view.innerHTML).not.toContain('演示模式');
    page.destroy();

    const u = makeCtx({ '/api/chat/bootstrap': 401, '/api/chat/conversations': LIST });
    const page2 = mountChatPage(u.ctx);
    await flush();
    expect(u.view.innerHTML).toContain(AUTH_EXPIRED_TEXT);
    expect(u.timers).toHaveLength(0);
    page2.destroy();
  });
});

// ---------- 返修轮 1 R1-P1：首页销毁后在途响应不得回写共享视图 ----------
// 各页共享同一个 view（main.ts：先销毁旧页、再挂载新页）：首拉 / 轮询 / 发送 在途时切走路由，迟到响应（200 或 401）不得改写新页面、不得导航。

interface Deferred<T> { promise: Promise<T>; resolve: (value: T) => void }

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

const NEW_PAGE = 'NEW_CONVERSATION_PAGE';
const unauthorized = (): Response => jsonResponse({ ok: false, code: 'unauthorized', message: 'x' }, 401);

describe('8-2 返修 R1-P1：首页销毁后迟到响应不回写共享视图', () => {
  it('首拉在途时销毁：迟到的 200 不覆盖新挂载的会话页', async () => {
    const boot = deferred<unknown>();
    const list = deferred<unknown>();
    const h = makeCtx({ '/api/chat/bootstrap': () => boot.promise, '/api/chat/conversations': () => list.promise });
    const page = mountChatPage(h.ctx);
    h.view.innerHTML = NEW_PAGE; // 路由切换：旧首页 destroy，新页挂载到同一 view
    page.destroy();
    boot.resolve(BOOTSTRAP);
    list.resolve(LIST);
    await flush();
    expect(h.view.innerHTML).toBe(NEW_PAGE);
  });

  it('首拉在途时销毁：迟到的 401 不把新页面替换成旧首页的认证失效态', async () => {
    const boot = deferred<unknown>();
    const list = deferred<unknown>();
    const h = makeCtx({ '/api/chat/bootstrap': () => boot.promise, '/api/chat/conversations': () => list.promise });
    const page = mountChatPage(h.ctx);
    h.view.innerHTML = NEW_PAGE;
    page.destroy();
    boot.resolve(unauthorized());
    list.resolve(LIST);
    await flush();
    expect(h.view.innerHTML).toBe(NEW_PAGE);
    expect(h.timers).toHaveLength(0);
  });

  it('轮询在途时销毁：迟到的 200 / 401 均不改写新页面', async () => {
    const late = deferred<unknown>();
    let polling = false;
    const h = makeCtx({
      '/api/chat/bootstrap': () => (polling ? late.promise : BOOTSTRAP),
      '/api/chat/conversations': LIST,
    });
    const page = mountChatPage(h.ctx);
    await flush();
    polling = true;
    h.timers[0].fn(); // 轮询拍：bootstrap 挂起（在途）
    await flush();
    expect(h.calls.length).toBeGreaterThan(2);
    h.view.innerHTML = NEW_PAGE;
    page.destroy();
    late.resolve(BOOTSTRAP);
    await flush();
    expect(h.view.innerHTML).toBe(NEW_PAGE);

    const late401 = deferred<unknown>();
    let polling401 = false;
    const u = makeCtx({ '/api/chat/bootstrap': () => (polling401 ? late401.promise : BOOTSTRAP), '/api/chat/conversations': LIST });
    const page2 = mountChatPage(u.ctx);
    await flush();
    polling401 = true;
    u.timers[0].fn();
    await flush();
    u.view.innerHTML = NEW_PAGE;
    page2.destroy();
    late401.resolve(unauthorized());
    await flush();
    expect(u.view.innerHTML).toBe(NEW_PAGE);
  });

  it('发送在途时销毁：迟到的 202 不导航到会话页、不回写', async () => {
    const sent = deferred<unknown>();
    const setter = stubLocation('#/chat');
    const h = makeCtx({ '/api/chat/bootstrap': BOOTSTRAP, '/api/chat/conversations': LIST, '/api/chat/messages': () => sent.promise });
    const page = mountChatPage(h.ctx);
    await flush();
    input(h.view, '在途消息');
    submit(h.view);
    await flush();
    expect(h.posted).toHaveLength(1);
    h.view.innerHTML = NEW_PAGE;
    page.destroy();
    sent.resolve({ ok: true, conversationId: 'conv/late', turnId: 't1', taskId: 'k1', taskStatus: 'queued' });
    await flush();
    expect(setter).not.toHaveBeenCalled();
    expect(h.view.innerHTML).toBe(NEW_PAGE);
  });
});
