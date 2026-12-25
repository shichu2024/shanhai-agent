import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import http from 'node:http';
import type Database from 'better-sqlite3';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { Runtime } from '../src/runtime.js';
import { startPortalServer, stopPortalServer, type PortalHandle } from '../src/portal/server.js';
import { ChatService, type ChatServiceDeps } from '../src/portal/chatService.js';
import type { SpawnRunOptions } from '../src/portal/resume.js';
import { makeHarness, makeTempDir, registerAndRelease, sampleSpec } from './helpers.js';
import { tasksPageHtml } from '../src/portal/ui/tasksView.js';
import { mountTasksPage } from '../src/portal/ui/tasksPage.js';
import { mountTaskDetailPage } from '../src/portal/ui/taskDetailPage.js';
import { SOURCE_LABELS, sourceLabel } from '../src/portal/ui/tasksView.js';
import type { PageCtx } from '../src/portal/ui/pageCtx.js';
import { CHAT_COPY } from '../src/portal/ui/chatData.js';
import { fakeTimerHost, jsonResponse, makeSessionStorageStub, stubDoc, stubViewEl, type StubEl } from './wp7-3-mount-stubs.js';

// 第八阶段批次 8-2（设计 V0.3a §4.8；TASK-436）：任务列表「来源」列——
//   GET /api/tasks 响应增附加键 sources（计算在 API 层；ConversationManager 增只读 taskIdsOf），
//   TaskRow 与 GET /api/tasks/:id 返回体不变（A-37）；四态文案 对话 / 对话·演示 / 委托 / CLI；
//   任务详情页既有「续跑」消费面适配 8-1b 旧入口 202 新形态（回合任务 pid / queued 两形态；非回合任务行为不变）。

const TOKEN = 'test-token-0000000000000000000000000000';
const AUTH = { Authorization: `Bearer ${TOKEN}` };
const JSON_HEADERS = { ...AUTH, 'Content-Type': 'application/json' };

const CHAT_CONTRACT = {
  type: 'object',
  properties: {
    message: { type: 'string', minLength: 1, maxLength: 8000 },
    conversationId: { type: 'string', minLength: 1, maxLength: 200 },
    turnNo: { type: 'integer', minimum: 1, maximum: 1_000_000 },
    historyBlock: { type: 'string', minLength: 0, maxLength: 40000 },
  },
  required: ['message'],
  additionalProperties: false,
};

function chatSpec(agentId: string): Record<string, unknown> {
  return sampleSpec({
    agentId,
    inputContract: CHAT_CONTRACT,
    outputContract: { type: 'object', properties: { reply: { type: 'string', minLength: 1, maxLength: 5000 } }, required: ['reply'], additionalProperties: false },
  });
}

function dbOf(rt: Runtime): Database.Database {
  return (rt as unknown as { db: Database.Database }).db;
}

function request(port: number, method: string, pathName: string, headers: Record<string, string> = AUTH, body = ''): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: pathName, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

const servers: PortalHandle[] = [];
const chats: ChatService[] = [];

beforeEach(() => { vi.stubGlobal('sessionStorage', makeSessionStorageStub({ 'shanhai-portal-token': 'tok' })); });
afterEach(async () => {
  for (const s of servers.splice(0)) await stopPortalServer(s);
  for (const c of chats.splice(0)) c.close();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('8-2 ConversationManager.taskIdsOf（只读反查）', () => {
  it('返回命中集合；空入参 → 空集；重复与未命中 id 不影响', () => {
    const h = makeHarness();
    const cm = h.rt.conversations;
    registerAndRelease(h.rt, chatSpec('src-chat'));
    const taskId = h.rt.tasks.createTask('src-chat', { message: 'hi', conversationId: 'c', turnNo: 1, historyBlock: '' }, 't');
    cm.createConversation('src-chat', { conversationId: 'c' });
    cm.appendTurn('c', 1, taskId, 'hi');
    const hit = cm.taskIdsOf([taskId, 'task-missing', taskId]);
    expect(hit instanceof Set).toBe(true);
    expect([...hit]).toEqual([taskId]);
    expect(cm.taskIdsOf([]).size).toBe(0);
    expect([...cm.taskIdsOf(['task-missing'])]).toEqual([]);
  });
});

describe('8-2 GET /api/tasks 附加键 sources（四态 + 混合列表；TaskRow 与 /api/tasks/:id 不变）', () => {
  it('对话 / 对话·演示 / 委托 / CLI 各一例；行内无 source 字段；详情返回体与 CLI 深度相等（无 sources 键）', async () => {
    const h = makeHarness();
    registerAndRelease(h.rt, chatSpec('chat-src'));
    registerAndRelease(h.rt, chatSpec('chat-src-demo'));
    registerAndRelease(h.rt, chatSpec('src-cli'));
    const spawnRun: ChatServiceDeps['spawnRun'] = (taskId) => ({ pid: 4100, logFile: `${taskId}.log`, child: Object.assign(new EventEmitter(), { pid: 4100 }) as unknown as ChildProcess });
    const chat = new ChatService({ rt: h.rt, by: 'portal', spawnRun });
    chats.push(chat);
    const chatTurn = chat.accept('你好', { agentId: 'chat-src' });
    const demoTurn = chat.accept('演示', { agentId: 'chat-src-demo' });
    const cliInput = { message: 'x', conversationId: 'not-a-turn', turnNo: 1, historyBlock: '' };
    const cliTask = h.rt.tasks.createTask('src-cli', cliInput, 't');
    const delegated = h.rt.tasks.createTask('src-cli', cliInput, 't');
    dbOf(h.rt).prepare('UPDATE task_record SET parentTaskId = ? WHERE taskId = ?').run(cliTask, delegated);

    const handle = await startPortalServer(h.rt, { dataDir: makeTempDir('src'), repoRoot: process.cwd(), host: '127.0.0.1', port: 0, token: TOKEN, chat });
    servers.push(handle);
    const list = JSON.parse((await request(handle.port, 'GET', '/api/tasks?limit=100')).body) as { tasks: Array<Record<string, unknown>>; total: number; sources: Record<string, string> };
    expect(list.sources).toEqual({
      [chatTurn.taskId]: 'chat',
      [demoTurn.taskId]: 'chat-demo',
      [delegated]: 'delegate',
      [cliTask]: 'cli',
    });
    for (const row of list.tasks) expect('source' in row).toBe(false);
    expect('sources' in list.tasks[0]).toBe(false);
    const detail = JSON.parse((await request(handle.port, 'GET', `/api/tasks/${chatTurn.taskId}`)).body) as Record<string, unknown>;
    expect(detail).toEqual(h.rt.tasks.getTask(chatTurn.taskId));
    expect('sources' in detail).toBe(false);
    const filtered = JSON.parse((await request(handle.port, 'GET', '/api/tasks?status=queued')).body) as { sources: Record<string, string> };
    expect(Object.keys(filtered.sources)).toEqual(expect.arrayContaining([chatTurn.taskId, demoTurn.taskId])); // 附加键随过滤后的行集
    expect(filtered.sources[cliTask]).toBe('cli');
    const empty = JSON.parse((await request(handle.port, 'GET', '/api/tasks?status=failed')).body) as { sources: Record<string, string> };
    expect(empty.sources).toEqual({});
  });
});

describe('8-2 任务页「来源」列（§4.8 四态文案）', () => {
  const row = (taskId: string, status = 'succeeded'): Record<string, unknown> => ({ taskId, agentId: 'ag', status, createdAt: '2026-12-17T09:00:00.000Z', endedAt: null, attemptCount: 0, modelCallCount: 0, tokensUsed: 0 });

  it('sourceLabel 四态 + 缺失 / 未知值回退「—」', () => {
    expect(sourceLabel('chat')).toBe(SOURCE_LABELS.chat);
    expect(sourceLabel('chat-demo')).toBe(SOURCE_LABELS['chat-demo']);
    expect(sourceLabel('delegate')).toBe(SOURCE_LABELS.delegate);
    expect(sourceLabel('cli')).toBe(SOURCE_LABELS.cli);
    expect([SOURCE_LABELS.chat, SOURCE_LABELS['chat-demo'], SOURCE_LABELS.delegate, SOURCE_LABELS.cli]).toEqual(['对话', '对话·演示', '委托', 'CLI']);
    expect(sourceLabel(undefined)).toBe('—');
    expect(sourceLabel('weird')).toBe('—');
  });

  it('列表渲染「来源」列（Agent 列之后）；无 sources（旧服务端）→ 列仍在、值为 —', () => {
    const html = tasksPageHtml({ stats: { created: 0, queued: 0, running: 0, paused: 0, succeeded: 4, failed: 0, cancelled: 0 }, total: 4, rows: [row('a'), row('b'), row('c'), row('d')] as never, runningStaleIds: [], page: 0, pageCount: 1, filters: { status: null, agent: null, range: '7d' }, agentOptions: ['ag'], search: '', feedback: null, now: 0, sources: { a: 'chat', b: 'chat-demo', c: 'delegate', d: 'cli' } });
    expect(html).toContain('<th scope="col">来源</th>');
    expect(html).toMatch(/<th scope="col">Agent<\/th><th scope="col">来源<\/th>/);
    for (const label of ['对话', '对话·演示', '委托', 'CLI']) expect(html).toContain(`<td class="source">${label}</td>`);
    const legacy = tasksPageHtml({ stats: { created: 0, queued: 0, running: 0, paused: 0, succeeded: 1, failed: 0, cancelled: 0 }, total: 1, rows: [row('a')] as never, runningStaleIds: [], page: 0, pageCount: 1, filters: { status: null, agent: null, range: '7d' }, agentOptions: ['ag'], search: '', feedback: null, now: 0 });
    expect(legacy).toContain('<td class="source">—</td>');
  });

  it('控制器：sources 取自列表应答并随行渲染；应答为旧形态（数组 / 无 sources）→ —', async () => {
    const view = stubViewEl();
    const doc = stubDoc();
    const { host } = fakeTimerHost();
    const fetchImpl = vi.fn(async (path: string) => {
      if (path.startsWith('/api/tasks?limit=100')) return jsonResponse([row('stat')]);
      return jsonResponse({ tasks: [row('a'), row('b')], total: 2, sources: { a: 'delegate', b: 'cli' } });
    });
    const ctx: PageCtx = { doc: doc as unknown as Document, view: view as unknown as HTMLElement, fetchImpl: fetchImpl as unknown as typeof fetch, timerHost: host, confirmBox: () => true, now: () => Date.parse('2026-12-17T10:00:00.000Z') };
    const page = mountTasksPage(ctx, {});
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    expect(view.innerHTML).toContain('<td class="source">委托</td>');
    expect(view.innerHTML).toContain('<td class="source">CLI</td>');
    page.destroy();
  });
});

describe('8-2 任务详情页「续跑」消费面适配（8-1b 旧入口 202 新形态）', () => {
  const TASK = { taskId: 'task-turn', agentId: 'chat-a', agentVersionId: 'v1', input: '{"message":"hi"}', status: 'paused', createdAt: '2026-12-17T09:00:00.000Z', endedAt: null, cancelReason: null, parentTaskId: null, attemptCount: 0, modelCallCount: 1, tokensUsed: 10 };

  async function mountWith(resumeBody: unknown, status = 200): Promise<{ view: StubEl; page: { destroy(): void }; confirmBox: ReturnType<typeof vi.fn> }> {
    const view = stubViewEl();
    const doc = stubDoc();
    const { host } = fakeTimerHost();
    vi.stubGlobal('sessionStorage', makeSessionStorageStub({ 'shanhai-portal-token': 'tok' }));
    const fetchImpl = vi.fn(async (path: string, init: RequestInit) => {
      if (init.method === 'POST') return jsonResponse(resumeBody, status);
      if (path.endsWith('/events') || path.endsWith('/evidence')) return jsonResponse([]);
      if (path.startsWith('/api/tasks?')) return jsonResponse({ tasks: [], total: 0 });
      return jsonResponse(TASK);
    });
    const confirmBox = vi.fn(() => true);
    const ctx: PageCtx = { doc: doc as unknown as Document, view: view as unknown as HTMLElement, fetchImpl: fetchImpl as unknown as typeof fetch, timerHost: host, confirmBox, now: () => 0 };
    const page = mountTaskDetailPage(ctx, 'task-turn');
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    return { view, page, confirmBox };
  }

  function clickResume(view: StubEl): void {
    for (const fn of view.listeners.get('click') ?? []) fn({ preventDefault: () => {}, target: { closest: (sel: string) => (sel === '[data-action]' ? { dataset: { action: 'resume', taskId: 'task-turn' } } : null) } });
  }

  it('202 pid 形态（回合任务）→ 「已续跑」+ 日志位置展示；不出现「续跑子进程未启动」误导文案', async () => {
    const { view, page } = await mountWith({ ok: true, taskId: 'task-turn', pid: 4242, logFile: 'C:/data/logs/r.log' }, 202);
    clickResume(view);
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    expect(view.innerHTML).toContain(CHAT_COPY.resumed);
    expect(view.innerHTML).toContain('r.log');
    expect(view.innerHTML).not.toContain('续跑子进程未启动');
    page.destroy();
  });

  it('202 queued 形态 → 「已续跑（排队中）」，不建续跑日志入口', async () => {
    const { view, page } = await mountWith({ ok: true, taskId: 'task-turn', queued: true }, 202);
    clickResume(view);
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    expect(view.innerHTML).toContain(CHAT_COPY.resumedQueued);
    expect(view.innerHTML).not.toContain('view-resume-log');
    page.destroy();
  });

  it('非回合任务（spawned:true）行为不变：既有 resumeNote 文案与日志入口', async () => {
    const { view, page } = await mountWith({ ok: true, taskId: 'task-turn', spawned: true, resumedBy: 'manual-resume', pid: 1, logFile: 'C:/data/logs/n.log' }, 200);
    clickResume(view);
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    expect(view.innerHTML).toContain('已 spawn 续跑子进程');
    expect(view.innerHTML).toContain('data-action="view-resume-log"');
    page.destroy();
  });
});
