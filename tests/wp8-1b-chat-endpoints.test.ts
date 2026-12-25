import { describe, it, expect, afterEach, vi } from 'vitest';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import type Database from 'better-sqlite3';
import { Runtime } from '../src/runtime.js';
import { startPortalServer, stopPortalServer, type PortalHandle } from '../src/portal/server.js';
import { ChatService, ChatError } from '../src/portal/chatService.js';
import type { ChatServiceDeps } from '../src/portal/chatService.js';
import type { ResumeService, SpawnRunOptions } from '../src/portal/resume.js';
import type { ChatProviderInfo } from '../src/portal/api.js';
import { apiErrorPayload, apiErrorStatus } from '../src/portal/errormap.js';
import { TaskCreationRejected } from '../src/modules/taskManager.js';
import { UI_ERROR_TEXT } from '../src/portal/ui/errors.js';
import type { TaskStatus } from '../src/types.js';
import { makeHarness, makeTempDir, registerAndRelease, registerL3Tool, sampleSpec } from './helpers.js';

// 第八阶段批次 8-1b（设计 V0.3 §4.4.1–§4.4.3 / §4.4.5；TASK-428）：/api/chat 七端点（真实 http 服务往返）——
//   成功面 + 失败面（401 / 403 / 404 / 400 / 409 / 429）、受理 202、Host 校验与纵深响应头、Agent 解析三级、
//   回合投影、旧续跑入口收口（POST /api/tasks/:id/resume 对回合任务转发 ChatService）、错误码面、关停 closeAllConnections。

const TOKEN = 'test-token-0000000000000000000000000000';
const AUTH = { Authorization: `Bearer ${TOKEN}` };
const JSON_HEADERS = { ...AUTH, 'Content-Type': 'application/json' };

function dbOf(rt: Runtime): Database.Database {
  return (rt as unknown as { db: Database.Database }).db;
}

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

function chatSpec(agentId: string, extraTop: Record<string, unknown> = {}, tools?: { toolId: string; riskLevel: string }[]): Record<string, unknown> {
  return sampleSpec({
    agentId,
    inputContract: CHAT_CONTRACT,
    outputContract: { type: 'object', properties: { reply: { type: 'string', minLength: 1, maxLength: 5000 } }, required: ['reply'], additionalProperties: false },
    tools,
    extraTop,
  });
}

interface FakeChild extends EventEmitter { pid: number }

function makeFakeSpawn(): { spawnRun: ChatServiceDeps['spawnRun']; calls: { taskId: string; opts: SpawnRunOptions }[]; children: FakeChild[] } {
  const calls: { taskId: string; opts: SpawnRunOptions }[] = [];
  const children: FakeChild[] = [];
  return {
    calls,
    children,
    spawnRun: (taskId, by, opts) => {
      const child = Object.assign(new EventEmitter(), { pid: 4100 + calls.length }) as FakeChild;
      calls.push({ taskId, opts });
      children.push(child);
      return { pid: child.pid, logFile: `chat-${taskId}.log`, child: child as unknown as ChildProcess };
    },
  };
}

interface Fixture {
  h: ReturnType<typeof makeHarness>;
  chat: ChatService;
  fake: ReturnType<typeof makeFakeSpawn>;
  handle: PortalHandle;
  port: number;
}

const servers: PortalHandle[] = [];
const chats: ChatService[] = [];

afterEach(async () => {
  for (const s of servers.splice(0)) await stopPortalServer(s);
  for (const c of chats.splice(0)) c.close();
  vi.restoreAllMocks();
});

async function makePortal(extra: { chat?: boolean; chatDefaultAgentId?: string; chatProvider?: ChatProviderInfo; resume?: ResumeService } = {}): Promise<Fixture> {
  const h = makeHarness();
  registerAndRelease(h.rt, chatSpec('chat-a'));
  registerAndRelease(h.rt, chatSpec('chat-b'));
  registerL3Tool(h);
  registerAndRelease(h.rt, chatSpec('chat-l3', { approvalPolicy: { mode: 'onHighRisk', timeoutMs: 86400000 } }, [{ toolId: 'l3-op', riskLevel: 'L3' }]));
  const fake = makeFakeSpawn();
  const chat = new ChatService({ rt: h.rt, by: 'portal', spawnRun: fake.spawnRun, observeMs: 10 });
  chats.push(chat);
  const handle = await startPortalServer(h.rt, {
    dataDir: makeTempDir('srv'),
    repoRoot: process.cwd(),
    host: '127.0.0.1',
    port: 0,
    token: TOKEN,
    ...(extra.chat === false ? {} : { chat }),
    ...(extra.chatDefaultAgentId !== undefined ? { chatDefaultAgentId: extra.chatDefaultAgentId } : {}),
    ...(extra.chatProvider !== undefined ? { chatProvider: extra.chatProvider } : {}),
    ...(extra.resume !== undefined ? { resume: extra.resume } : {}),
  });
  servers.push(handle);
  return { h, chat, fake, handle, port: handle.port };
}

function request(port: number, method: string, pathName: string, headers: Record<string, string> = {}, body = ''): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: pathName, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

const get = (port: number, pathName: string, headers: Record<string, string> = AUTH) => request(port, 'GET', pathName, headers);
const post = (port: number, pathName: string, body: unknown = {}, headers: Record<string, string> = JSON_HEADERS) =>
  request(port, 'POST', pathName, headers, typeof body === 'string' ? body : JSON.stringify(body));

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitUntil(probe: () => boolean, what: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!probe()) {
    if (Date.now() > deadline) throw new Error(`等待超时：${what}`);
    await sleep(10);
  }
}

interface SseConn { status: number; headers: http.IncomingHttpHeaders; text: () => string; destroy: () => void }

function openSse(port: number, pathName: string): Promise<SseConn> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const req = http.request({ host: '127.0.0.1', port, method: 'GET', path: pathName, headers: AUTH }, (res) => {
      res.on('data', (c: Buffer) => chunks.push(c));
      resolve({ status: res.statusCode ?? 0, headers: res.headers, text: () => Buffer.concat(chunks).toString('utf8'), destroy: () => req.destroy() });
    });
    req.on('error', () => undefined); // 关停 / 主动断开时的 ECONNRESET 不计入断言
    req.end();
  });
}

const eventsOf = (text: string) => text.split('\n\n').filter((f) => f.length > 0).map((f) => f.split('\n')[0]);

/** 直接落一条回合及其任务状态（投影用例的输入形态） */
function seedTurn(f: Fixture, conversationId: string, turnNo: number, status: TaskStatus, fields: Record<string, unknown> = {}): { taskId: string; turnId: string } {
  const cm = f.h.rt.conversations;
  if (cm.getConversation(conversationId) === null) cm.createConversation('chat-a', { conversationId });
  const taskId = f.h.rt.tasks.createTask('chat-a', { conversationId, turnNo, historyBlock: '', message: `第${turnNo}轮` }, 't');
  const sets = ['status = ?'];
  const values: unknown[] = [status];
  for (const [k, v] of Object.entries(fields)) {
    sets.push(`${k} = ?`);
    values.push(v);
  }
  dbOf(f.h.rt).prepare(`UPDATE task_record SET ${sets.join(', ')} WHERE taskId = ?`).run(...values, taskId);
  const turn = cm.appendTurn(conversationId, turnNo, taskId, `第${turnNo}轮`);
  return { taskId, turnId: turn.turnId };
}

/** 真实执行循环驱动到 L3 审批挂起 */
async function pauseTurn(f: Fixture, conversationId: string): Promise<{ taskId: string; turnId: string; requestId: string }> {
  const cm = f.h.rt.conversations;
  if (cm.getConversation(conversationId) === null) cm.createConversation('chat-l3', { conversationId });
  const turnNo = cm.turnsOf(conversationId).length + 1;
  const taskId = f.h.rt.tasks.createTask('chat-l3', { conversationId, turnNo, historyBlock: '', message: `第${turnNo}轮` }, 't');
  const turn = cm.appendTurn(conversationId, turnNo, taskId, `第${turnNo}轮`);
  f.h.provider.enqueue({ kind: 'tool_use', calls: [{ id: `call-${taskId}`, toolId: 'l3-op', args: { target: 'prod' } }] });
  expect((await f.h.rt.tasks.runTask(taskId)).status).toBe('paused');
  return { taskId, turnId: turn.turnId, requestId: f.h.rt.approvals.pendingForTask(taskId)!.requestId };
}

const SEVEN: [string, string][] = [
  ['GET', '/api/chat/bootstrap'],
  ['POST', '/api/chat/messages'],
  ['GET', '/api/chat/conversations'],
  ['GET', '/api/chat/conversations/c-1'],
  ['POST', '/api/chat/conversations/c-1/turns/t-1/resume'],
  ['POST', '/api/chat/conversations/c-1/schedule'],
  ['GET', '/api/chat/conversations/c-1/turns/t-1/stream'],
];

// ---------- 鉴权 / Host / 纵深头 ----------

describe('WP8-1B 七端点鉴权、Host 校验与纵深响应头', () => {
  it('无 Token：七端点一律 401 unauthorized', async () => {
    const f = await makePortal();
    for (const [method, path] of SEVEN) {
      const res = await request(f.port, method, path, method === 'POST' ? { 'Content-Type': 'application/json' } : {}, '');
      expect(res.status, `${method} ${path}`).toBe(401);
      expect(JSON.parse(res.body).code).toBe('unauthorized');
    }
  });

  it('Host 头不被允许 → 403；纵深响应头（CSP / X-Frame-Options / Referrer-Policy）对 /api/chat/* 成功与错误响应同样生效', async () => {
    const f = await makePortal();
    const forbidden = await get(f.port, '/api/chat/bootstrap', { ...AUTH, Host: 'evil.example.com' });
    expect(forbidden.status).toBe(403);
    expect(JSON.parse(forbidden.body).code).toBe('host_forbidden');

    const ok = await get(f.port, '/api/chat/bootstrap');
    expect(ok.headers['content-security-policy']).toContain("script-src 'self'");
    expect(ok.headers['x-frame-options']).toBe('DENY');
    expect(ok.headers['referrer-policy']).toBe('no-referrer');

    const missing = await get(f.port, '/api/chat/conversations/no-such');
    expect(missing.status).toBe(404);
    expect(missing.headers['content-security-policy']).toContain("default-src 'self'");
    expect(missing.headers['x-content-type-options']).toBe('nosniff');
  });
});

// ---------- bootstrap ----------

describe('WP8-1B GET /api/chat/bootstrap', () => {
  it('200 { ok, defaultAgentId, agents[], provider:{name,demo}, busy, hasPendingQueue }；provider 缺省 unconfigured、可注入；busy / hasPendingQueue 随槽位与队列变化', async () => {
    const f = await makePortal({ chatDefaultAgentId: 'chat-a', chatProvider: { name: 'mock', demo: true } });
    const idle = JSON.parse((await get(f.port, '/api/chat/bootstrap')).body);
    expect(idle).toEqual({ ok: true, defaultAgentId: 'chat-a', agents: [{ agentId: 'chat-a', versionId: expect.any(String), version: 1, name: '文档分析员', chatCompatible: true, delegateTargets: [] }, { agentId: 'chat-b', versionId: expect.any(String), version: 1, name: '文档分析员', chatCompatible: true, delegateTargets: [] }, { agentId: 'chat-l3', versionId: expect.any(String), version: 1, name: '文档分析员', chatCompatible: true, delegateTargets: [] }], provider: { name: 'mock', demo: true }, busy: false, hasPendingQueue: false }); // 8B-2：agents[] 增静态委托白名单 delegateTargets

    const first = JSON.parse((await post(f.port, '/api/chat/messages', { text: '一', agentId: 'chat-a' })).body);
    await post(f.port, '/api/chat/messages', { text: '二', conversationId: first.conversationId });
    const busy = JSON.parse((await get(f.port, '/api/chat/bootstrap')).body);
    expect(busy.busy).toBe(true);
    expect(busy.hasPendingQueue).toBe(true);
  });

  it('未注入 chatDefaultAgentId → defaultAgentId 为 null；未注入 provider → { name: unconfigured, demo: false }', async () => {
    const f = await makePortal();
    const body = JSON.parse((await get(f.port, '/api/chat/bootstrap')).body);
    expect(body.defaultAgentId).toBeNull();
    expect(body.provider).toEqual({ name: 'unconfigured', demo: false });
  });

  it('未装配 ChatService → 409 chat_not_configured', async () => {
    const f = await makePortal({ chat: false });
    const res = await get(f.port, '/api/chat/bootstrap');
    expect(res.status).toBe(409);
    expect(JSON.parse(res.body).code).toBe('chat_not_configured');
  });
});

// ---------- POST messages ----------

describe('WP8-1B POST /api/chat/messages', () => {
  it('受理 → 202 { ok, conversationId, turnId, taskId, taskStatus }（spawn 异步：taskStatus=queued）', async () => {
    const f = await makePortal();
    const res = await post(f.port, '/api/chat/messages', { text: '你好', agentId: 'chat-a' });
    expect(res.status).toBe(202);
    const body = JSON.parse(res.body);
    expect(body).toEqual({ ok: true, conversationId: expect.any(String), turnId: expect.any(String), taskId: expect.any(String), agentId: 'chat-a', taskStatus: 'queued' }); // 8B-1a：202 增 agentId
    expect(f.h.rt.tasks.getTask(body.taskId).agentId).toBe('chat-a');
    const second = JSON.parse((await post(f.port, '/api/chat/messages', { text: '继续', conversationId: body.conversationId })).body);
    expect(second.conversationId).toBe(body.conversationId);
    expect(second.taskStatus).toBe('queued');
  });

  it('Agent 解析三级：请求 agentId → 注入缺省 → 409 chat_not_configured；既有会话沿用会话级绑定', async () => {
    const f = await makePortal({ chatDefaultAgentId: 'chat-b' });
    const byRequest = JSON.parse((await post(f.port, '/api/chat/messages', { text: '一', agentId: 'chat-a' })).body);
    expect(f.h.rt.tasks.getTask(byRequest.taskId).agentId).toBe('chat-a');
    const byDefault = JSON.parse((await post(f.port, '/api/chat/messages', { text: '一' })).body);
    expect(f.h.rt.tasks.getTask(byDefault.taskId).agentId).toBe('chat-b');
    // 既有会话：请求 agentId 不生效
    const follow = JSON.parse((await post(f.port, '/api/chat/messages', { text: '二', agentId: 'chat-b', conversationId: byRequest.conversationId })).body);
    expect(f.h.rt.tasks.getTask(follow.taskId).agentId).toBe('chat-a');

    const g = await makePortal();
    const none = await post(g.port, '/api/chat/messages', { text: '一' });
    expect(none.status).toBe(409);
    expect(JSON.parse(none.body).code).toBe('chat_not_configured');
  });

  it('失败面：空消息 / 非字符串 → 400 invalid_message；契约不符（>8000）→ 400 invalid_message + detail.issues；未知会话 → 404 conversation_not_found；agentId / conversationId 非字符串 → 400 bad_request', async () => {
    const f = await makePortal({ chatDefaultAgentId: 'chat-a' });
    const empty = await post(f.port, '/api/chat/messages', { text: '   ' });
    expect(empty.status).toBe(400);
    expect(JSON.parse(empty.body).code).toBe('invalid_message');
    const nonString = await post(f.port, '/api/chat/messages', { text: 42 });
    expect(nonString.status).toBe(400);
    expect(JSON.parse(nonString.body).code).toBe('invalid_message');

    const tooLong = await post(f.port, '/api/chat/messages', { text: '长'.repeat(8001) });
    expect(tooLong.status).toBe(400);
    const rejected = JSON.parse(tooLong.body);
    expect(rejected.code).toBe('invalid_message');
    expect(Array.isArray(rejected.detail.issues)).toBe(true);
    expect(rejected.detail.issues[0].path).toBe('input.message'); // checkInputContract 的 path 口径

    const unknown = await post(f.port, '/api/chat/messages', { text: '一', conversationId: 'no-such' });
    expect(unknown.status).toBe(404);
    expect(JSON.parse(unknown.body).code).toBe('conversation_not_found');

    const badConversation = await post(f.port, '/api/chat/messages', { text: '一', conversationId: 42 });
    expect(badConversation.status).toBe(400);
    expect(JSON.parse(badConversation.body).code).toBe('bad_request');
    const badAgent = await post(f.port, '/api/chat/messages', { text: '一', agentId: 7 });
    expect(badAgent.status).toBe(400);
    expect(JSON.parse(badAgent.body).code).toBe('bad_request');
  });
});

// ---------- 会话列表 / 详情 ----------

describe('WP8-1B GET /api/chat/conversations 与 /api/chat/conversations/:id', () => {
  it('列表：缺省全量；limit / offset 分页；limit > 200 或非整数 / offset < 0 → 400 bad_request；total 为全库总数', async () => {
    const f = await makePortal();
    for (let i = 1; i <= 3; i++) seedTurn(f, `c-${i}`, 1, 'succeeded');
    const all = JSON.parse((await get(f.port, '/api/chat/conversations')).body);
    expect(all.total).toBe(3);
    expect(all.conversations).toHaveLength(3);
    expect(all.conversations[0]).toMatchObject({ conversationId: expect.any(String), agentId: 'chat-a', title: null, createdAt: expect.any(String), lastTurnAt: expect.any(String) });
    expect(all.ok).toBe(true);

    const page = JSON.parse((await get(f.port, '/api/chat/conversations?limit=2&offset=1')).body);
    expect(page.conversations).toHaveLength(2);
    expect(page.total).toBe(3);

    for (const query of ['limit=201', 'limit=abc', 'limit=-1', 'offset=-1', 'offset=1.5']) {
      const res = await get(f.port, `/api/chat/conversations?${query}`);
      expect(res.status, query).toBe(400);
      expect(JSON.parse(res.body).code).toBe('bad_request');
    }
  });

  it('详情：会话行 + 回合投影数组（approval 按裁决投影、delegation 恒 null、terminalFailureClass / cancelReason）；404；畸形编码 400 invalid_path_encoding', async () => {
    const f = await makePortal();
    const running = seedTurn(f, 'c-detail', 1, 'running', { startedAt: '2026-12-17T09:58:35.123456789Z' }); // 8E / TASK-479：运行中回合带进入 running 的时刻
    const paused = await pauseTurn(f, 'c-l3'); // pending
    const approved = await pauseTurn(f, 'c-l3b');
    f.h.rt.approvals.approve(approved.requestId, 'human');
    const superseded = await pauseTurn(f, 'c-l3c');
    f.h.rt.approvals.supersedePending(superseded.taskId, 'human');
    const failed = seedTurn(f, 'c-detail', 2, 'failed', { terminalFailureClass: 'Model(Timeout)' });
    const cancelled = seedTurn(f, 'c-detail', 3, 'cancelled', { cancelReason: 'internal_cleanup' });

    const detail = JSON.parse((await get(f.port, '/api/chat/conversations/c-detail')).body);
    expect(detail.conversation).toMatchObject({ conversationId: 'c-detail', agentId: 'chat-a' });
    expect(detail.turns).toHaveLength(3);
    expect(detail.turns[0]).toEqual({
      turnId: running.turnId, turnNo: 1, taskId: running.taskId, agentId: 'chat-a', agentName: '文档分析员', userMessage: '第1轮', taskStatus: 'running', // 8B-1a：回合署名取任务行 + 名称
      createdAt: expect.any(String), terminalFailureClass: null, cancelReason: null, approval: null, delegation: null, queued: false, resuming: false, discussion: null, startedAt: '2026-12-17T09:58:35.123456789Z', // 8B-2 / TASK-449 ①：增 resuming（槽位被本任务占用而任务行仍 paused）；8C-1 / TASK-473：回合增只读 discussion（非互谈回合恒 null）
    });
    expect(detail.turns[1]).toMatchObject({ turnNo: 2, taskStatus: 'failed', terminalFailureClass: 'Model(Timeout)', approval: null });expect(detail.turns[1].startedAt).toBeNull(); // 未进入 running 的回合 startedAt 为 null
    expect(detail.turns[2]).toMatchObject({ turnNo: 3, taskStatus: 'cancelled', cancelReason: 'internal_cleanup' });

    const pending = JSON.parse((await get(f.port, '/api/chat/conversations/c-l3')).body).turns[0];
    expect(pending.taskStatus).toBe('paused');
    expect(pending.approval).toEqual({ requestId: paused.requestId, toolId: 'l3-op', decision: 'pending', decidedAt: null, timeoutAt: expect.any(String), callRef: expect.any(String) });
    expect(JSON.parse((await get(f.port, '/api/chat/conversations/c-l3b')).body).turns[0].approval).toMatchObject({ requestId: approved.requestId, decision: 'approved', decidedAt: expect.any(String) });
    expect(JSON.parse((await get(f.port, '/api/chat/conversations/c-l3c')).body).turns[0].approval).toBeNull(); // superseded → null

    const missing = await get(f.port, '/api/chat/conversations/no-such');
    expect(missing.status).toBe(404);
    expect(JSON.parse(missing.body).code).toBe('conversation_not_found');
    const malformed = await get(f.port, '/api/chat/conversations/%E0%A4%A');
    expect(malformed.status).toBe(400);
    expect(JSON.parse(malformed.body).code).toBe('invalid_path_encoding');
  });
});

// ---------- resume / schedule ----------

describe('WP8-1B POST …/resume 与 …/schedule', () => {
  it('resume：槽位空闲 → 202 { ok, taskId, pid, logFile }（同步 spawn）；pending → 409 approval_pending；非 Paused → 409 turn_not_resumable；槽位占用 → 429 portal_busy', async () => {
    const f = await makePortal();
    const p = await pauseTurn(f, 'c-res');
    const path = `/api/chat/conversations/c-res/turns/${p.turnId}/resume`;

    const pending = await post(f.port, path);
    expect(pending.status).toBe(409);
    expect(JSON.parse(pending.body).code).toBe('approval_pending');

    f.h.rt.approvals.approve(p.requestId, 'human');
    const other = JSON.parse((await post(f.port, '/api/chat/messages', { text: '占位', agentId: 'chat-a' })).body);
    const busy = await post(f.port, path);
    expect(busy.status).toBe(429);
    expect(JSON.parse(busy.body).code).toBe('portal_busy');

    dbOf(f.h.rt).prepare("UPDATE task_record SET status = 'succeeded' WHERE taskId = ?").run(other.taskId);
    f.fake.children[0].emit('exit', 0, null);
    const ok = await post(f.port, path);
    expect(ok.status).toBe(202);
    expect(JSON.parse(ok.body)).toEqual({ ok: true, taskId: p.taskId, pid: f.fake.children[1].pid, logFile: `chat-${p.taskId}.log` });

    dbOf(f.h.rt).prepare("UPDATE task_record SET status = 'running' WHERE taskId = ?").run(p.taskId); // 续跑子进程已取走（Paused→Running）
    const again = await post(f.port, path);
    expect(again.status).toBe(409);
    expect(JSON.parse(again.body).code).toBe('turn_not_resumable');
  });

  it('resume 404：会话不存在 / 回合不属于该会话；schedule：202 { ok, scheduledTurnIds } 与 404', async () => {
    const f = await makePortal({ chatDefaultAgentId: 'chat-a' });
    const p = await pauseTurn(f, 'c-s1');
    const noConv = await post(f.port, `/api/chat/conversations/no-such/turns/${p.turnId}/resume`);
    expect(noConv.status).toBe(404);
    seedTurn(f, 'c-other', 1, 'succeeded'); // 另一会话存在，但回合不属于它
    const wrongConv = await post(f.port, `/api/chat/conversations/c-other/turns/${p.turnId}/resume`);
    expect(wrongConv.status).toBe(404);
    expect(JSON.parse(wrongConv.body).code).toBe('turn_not_found');

    const first = JSON.parse((await post(f.port, '/api/chat/messages', { text: '占位' })).body);
    const second = JSON.parse((await post(f.port, '/api/chat/messages', { text: '排队', conversationId: first.conversationId })).body);
    const scheduled = await post(f.port, `/api/chat/conversations/${first.conversationId}/schedule`);
    expect(scheduled.status).toBe(202);
    expect(JSON.parse(scheduled.body)).toEqual({ ok: true, scheduledTurnIds: [second.taskId] }); // 槽位仍占用：调度触发但队首等待

    dbOf(f.h.rt).prepare("UPDATE task_record SET status = 'succeeded' WHERE taskId = ?").run(first.taskId);
    f.fake.children[0].emit('exit', 0, null);
    const after = await post(f.port, `/api/chat/conversations/${first.conversationId}/schedule`);
    expect(JSON.parse(after.body)).toEqual({ ok: true, scheduledTurnIds: [] });

    const missing = await post(f.port, '/api/chat/conversations/no-such/schedule');
    expect(missing.status).toBe(404);
    expect(JSON.parse(missing.body).code).toBe('conversation_not_found');
  });
});

// ---------- SSE 端点（真实往返） ----------

describe('WP8-1B GET …/stream（真实 SSE）', () => {
  it('200 text/event-stream 四响应头；Trace 全量重放为 event: trace，读到标记 ∧ 状态 Paused → event: done 并关闭', async () => {
    const f = await makePortal();
    const p = await pauseTurn(f, 'c-sse');
    const conn = await openSse(f.port, `/api/chat/conversations/c-sse/turns/${p.turnId}/stream`);
    expect(conn.status).toBe(200);
    expect(conn.headers['content-type']).toBe('text/event-stream; charset=utf-8');
    expect(conn.headers['cache-control']).toBe('no-store');
    expect(conn.headers['x-accel-buffering']).toBe('no');
    expect(conn.headers['x-content-type-options']).toBe('nosniff');
    await waitUntil(() => conn.text().includes('event: done'), 'SSE done');
    const frames = conn.text().split('\n\n').filter((x) => x.length > 0);
    expect(frames[0]).toBe(': ping');
    const events = eventsOf(conn.text());
    expect(events[events.length - 1]).toBe('event: done');
    expect(events).toContain('event: trace');
    const traceFrames = frames.filter((x) => x.startsWith('event: trace'));
    const envelopes = traceFrames.map((x) => JSON.parse(x.split('\n')[1].slice('data: '.length)));
    expect(envelopes.map((e) => e.eventType)).toEqual(f.h.rt.trace.readEvents(p.taskId).map((e) => e.eventType)); // 原样全量
    expect(JSON.parse(frames[frames.length - 1].split('\n')[1].slice('data: '.length))).toEqual({ turnId: p.turnId, taskId: p.taskId, taskStatus: 'paused' });
  });

  it('回合 Running 且无标记事件 → 连接保持（首帧 : ping 即刻到达，多拍后仍无 done；心跳节奏见 chatStream 单测）；404：会话 / 回合不存在', { timeout: 20_000 }, async () => {
    const f = await makePortal();
    const running = seedTurn(f, 'c-live', 1, 'running');
    const conn = await openSse(f.port, `/api/chat/conversations/c-live/turns/${running.turnId}/stream`);
    await waitUntil(() => conn.text().length > 0, '首帧');
    expect(conn.text()).toBe(': ping\n\n');
    await sleep(500); // 多个尾读 tick：无新事件、状态 Running → 不发 done
    expect(conn.text()).not.toContain('event: done');
    conn.destroy();

    expect((await get(f.port, '/api/chat/conversations/no-such/turns/x/stream')).status).toBe(404);
    expect((await get(f.port, `/api/chat/conversations/c-live/turns/no-such/stream`)).status).toBe(404);
  });
});

// ---------- 旧入口收口 ----------

describe('WP8-1B 旧续跑入口 POST /api/tasks/:id/resume 收口', () => {
  const spawnResume = vi.fn((taskId: string) => ({ pid: 777, logFile: `legacy-${taskId}.log` }));
  const stubResume = () => ({ spawnResume, readLog: () => null }) as unknown as ResumeService;

  it('回合任务 → 转发 ChatService.resume：槽位空闲 202 { ok, taskId, pid, logFile }；槽位占用 → 入队 202 queued；非回合任务行为不变（200 spawned）', async () => {
    const f = await makePortal({ resume: stubResume() });
    const p = await pauseTurn(f, 'c-legacy');
    f.h.rt.approvals.approve(p.requestId, 'human');
    const other = JSON.parse((await post(f.port, '/api/chat/messages', { text: '占位', agentId: 'chat-a' })).body);

    const queued = await post(f.port, `/api/tasks/${p.taskId}/resume`);
    expect(queued.status).toBe(202);
    expect(JSON.parse(queued.body)).toEqual({ ok: true, taskId: p.taskId, queued: true });
    expect(f.chat.queuedTaskIds()).toEqual([p.taskId]);

    dbOf(f.h.rt).prepare("UPDATE task_record SET status = 'succeeded' WHERE taskId = ?").run(other.taskId);
    f.fake.children[0].emit('exit', 0, null);
    dbOf(f.h.rt).prepare("UPDATE task_record SET status = 'paused' WHERE taskId = ?").run(p.taskId);
    f.fake.children[1].emit('exit', 3, null);
    const spawned = await post(f.port, `/api/tasks/${p.taskId}/resume`);
    expect(spawned.status).toBe(202);
    expect(JSON.parse(spawned.body)).toEqual({ ok: true, taskId: p.taskId, pid: f.fake.children[2].pid, logFile: `chat-${p.taskId}.log` });
    expect(spawnResume).not.toHaveBeenCalled(); // 回合任务不再经旧 spawnResume

    const cliTask = f.h.rt.tasks.createTask('chat-a', { message: '非回合' }, 't');
    const legacy = await post(f.port, `/api/tasks/${cliTask}/resume`);
    expect(legacy.status).toBe(200);
    expect(JSON.parse(legacy.body)).toEqual({ ok: true, taskId: cliTask, spawned: true, resumedBy: 'manual-resume', pid: 777, logFile: `legacy-${cliTask}.log` });
    expect(spawnResume).toHaveBeenCalledTimes(1);
    expect(spawnResume).toHaveBeenCalledWith(cliTask, 'portal');
  });

  // 8A 收尾（TASK-448，8B-0 评估遗留项 O-1）：经旧接口排队续跑后，回合任务行保持 paused、入队只在内存——
  // 会话详情的回合投影以只读字段 queued 表达「已在续跑队列」，对话页据此走「排队中」分支。
  it('TASK-448 O-1：经旧接口排队续跑 → 会话详情该回合 queued=true（taskStatus 仍 paused、approval 仍 approved）；出队 / 离开 paused 后 queued=false', async () => {
    const f = await makePortal({ resume: stubResume() });
    const p = await pauseTurn(f, 'c-legacy-q');
    f.h.rt.approvals.approve(p.requestId, 'human');
    const path = '/api/chat/conversations/c-legacy-q';
    expect(JSON.parse((await get(f.port, path)).body).turns[0]).toMatchObject({ taskId: p.taskId, taskStatus: 'paused', queued: false, approval: { decision: 'approved' } });

    const other = JSON.parse((await post(f.port, '/api/chat/messages', { text: '占位', agentId: 'chat-a' })).body);
    const queued = await post(f.port, `/api/tasks/${p.taskId}/resume`);
    expect(JSON.parse(queued.body)).toEqual({ ok: true, taskId: p.taskId, queued: true });

    const projected = JSON.parse((await get(f.port, path)).body).turns[0];
    expect(projected).toMatchObject({ taskId: p.taskId, taskStatus: 'paused', queued: true, approval: { decision: 'approved' } }); // 投影字段是唯一变化
    expect(projected.pid).toBeUndefined(); // 只增 queued；不泄露子进程信息

    // 同一队列里的新受理回合（taskStatus=queued，等待槽位）同为 true；占槽位的回合为 false
    // （本夹具的占位回合 taskStatus=queued——假子进程不推进状态；TASK-449 ③ 订正：原注释写作「运行中回合」与断言不符）
    const waiting = JSON.parse((await post(f.port, '/api/chat/messages', { text: '排队', conversationId: other.conversationId })).body);
    const otherTurns = JSON.parse((await get(f.port, `/api/chat/conversations/${other.conversationId}`)).body).turns;
    expect(otherTurns.find((t: { taskId: string }) => t.taskId === waiting.taskId)).toMatchObject({ taskStatus: 'queued', queued: true });
    expect(otherTurns.find((t: { taskId: string }) => t.taskId === other.taskId)).toMatchObject({ taskStatus: 'queued', queued: false });

    // 槽位释放 → 队首（排队续跑）出队派发：离开队列即 false；子进程取走回合（离开 paused）后仍为 false
    dbOf(f.h.rt).prepare("UPDATE task_record SET status = 'succeeded' WHERE taskId = ?").run(other.taskId);
    f.fake.children[0].emit('exit', 0, null);
    expect(f.chat.queuedTaskIds()).toEqual([waiting.taskId]);
    // TASK-449 ①：出队后槽位已被该回合占用、任务行仍 paused → 投影 resuming=true（对话页不再短暂回显「可续跑」）
    expect(JSON.parse((await get(f.port, path)).body).turns[0]).toMatchObject({ taskStatus: 'paused', queued: false, resuming: true });
    dbOf(f.h.rt).prepare("UPDATE task_record SET status = 'running' WHERE taskId = ?").run(p.taskId);
    expect(JSON.parse((await get(f.port, path)).body).turns[0]).toMatchObject({ taskStatus: 'running', queued: false, resuming: false });
  });

  it('R1 P3-⑤ 门户未装配 ChatService：回合任务经旧入口 → 409 chat_not_configured，不走 spawnResume 旁路；非回合任务仍走旧 spawnResume', async () => {
    const spawnResume = vi.fn((taskId: string) => ({ pid: 778, logFile: `legacy-${taskId}.log` }));
    const f = await makePortal({ chat: false, resume: { spawnResume, readLog: () => null } as unknown as ResumeService });
    const p = await pauseTurn(f, 'c-nofallback');
    f.h.rt.approvals.approve(p.requestId, 'human');
    const res = await post(f.port, `/api/tasks/${p.taskId}/resume`);
    expect(res.status).toBe(409);
    expect(JSON.parse(res.body).code).toBe('chat_not_configured');
    expect(spawnResume).not.toHaveBeenCalled();

    const cliTask = f.h.rt.tasks.createTask('chat-a', { message: '非回合' }, 't');
    const legacy = await post(f.port, `/api/tasks/${cliTask}/resume`);
    expect(legacy.status).toBe(200);
    expect(JSON.parse(legacy.body)).toMatchObject({ spawned: true, pid: 778 });
    expect(spawnResume).toHaveBeenCalledTimes(1);
    expect(spawnResume).toHaveBeenCalledWith(cliTask, 'portal');
  });
});

// ---------- 错误码面 ----------

describe('WP8-1B 错误码面（§4.4.3）', () => {
  it('五码 HTTP 映射 + 服务面 404 两码；ChatError 经 apiErrorPayload 映射；UI 文案按设计表逐字', () => {
    expect(apiErrorStatus('invalid_message')).toBe(400);
    expect(apiErrorStatus('chat_not_configured')).toBe(409);
    expect(apiErrorStatus('turn_not_resumable')).toBe(409);
    expect(apiErrorStatus('approval_pending')).toBe(409);
    expect(apiErrorStatus('portal_busy')).toBe(429);
    expect(apiErrorStatus('conversation_not_found')).toBe(404);
    expect(apiErrorStatus('turn_not_found')).toBe(404);
    expect(apiErrorPayload(new ChatError('x', 'portal_busy'))).toEqual({ status: 429, body: { ok: false, code: 'portal_busy', message: 'x' } });
    expect(apiErrorPayload(new ChatError('续跑子进程未能启动', 'internal_error'))).toEqual({ status: 500, body: { ok: false, code: 'internal_error', message: '续跑子进程未能启动' } });

    expect(UI_ERROR_TEXT.invalid_message).toBe('这条消息无法发送：内容为空、过长，或当前对话助手无法处理');
    expect(UI_ERROR_TEXT.chat_not_configured).toBe('对话助手尚未就绪——请按设置指引完成安装');
    expect(UI_ERROR_TEXT.turn_not_resumable).toBe('该回合当前不可续跑（已续跑或已结束），刷新查看');
    expect(UI_ERROR_TEXT.approval_pending).toBe('请先处理该回合的审批请求');
    expect(UI_ERROR_TEXT.portal_busy).toBe('另一次对话仍在执行，稍后再续跑');
  });

  it('TaskCreationRejected（无 code）→ 400 invalid_message，detail.issues = rejected.issues', () => {
    const rejected = new TaskCreationRejected('输入不符 Input Contract', [{ path: '$.message', message: '期望 ≤8000，实际 8001' }]);
    expect(apiErrorPayload(rejected)).toEqual({
      status: 400,
      body: { ok: false, code: 'invalid_message', message: '输入不符 Input Contract', detail: { issues: [{ path: '$.message', message: '期望 ≤8000，实际 8001' }] } },
    });
  });
});

// ---------- 关停 ----------

describe('WP8-1B 关停：closeAllConnections', () => {
  it('有活跃 SSE 连接时 handle.close() 在 ≤6s 内 resolve（真实 http.createServer）；无连接时行为不变', async () => {
    const f = await makePortal();
    const running = seedTurn(f, 'c-close', 1, 'running');
    const conn = await openSse(f.port, `/api/chat/conversations/c-close/turns/${running.turnId}/stream`);
    await waitUntil(() => conn.text().length > 0, '首帧');

    const t0 = Date.now();
    await f.handle.close();
    const elapsed = Date.now() - t0;
    expect(elapsed).toBeLessThanOrEqual(6000);
    expect(elapsed).toBeLessThan(2000); // 实测口径：SSE 长连接随关停即刻断开

    const g = await makePortal();
    const t1 = Date.now();
    await g.handle.close();
    expect(Date.now() - t1).toBeLessThanOrEqual(6000);
  });
});

// ---------- 8E R1（TASK-479）：续跑后已运行时长的起点 ----------
// 裁决（01a2a613-c6aa）：已运行时长自「本段最近一次起跑」计——首次运行 = 任务行 startedAt；续跑后 = 根 Trace 最新一条
// task_resumed 的时间。运行时 startedAt 不刷新（任务级超时锚点），只改只读投影。

describe('WP8-1B 8E R1：续跑后已运行时长的起点（只读投影）', () => {
  interface Projected { taskStatus: string; startedAt: string | null }
  const projectionOf = async (f: Fixture, conversationId: string, turnId: string): Promise<Projected> => {
    const detail = JSON.parse((await get(f.port, `/api/chat/conversations/${conversationId}`)).body);
    return detail.turns.find((t: { turnId: string }) => t.turnId === turnId) as Projected;
  };
  const resumedCount = (f: Fixture, taskId: string): number =>
    f.h.rt.trace.readEvents(taskId).filter((e) => e.eventType === 'task_resumed').length;

  /** 批准后在本进程内真实续跑；用一段延迟把回合保持在 running，便于读取投影 */
  const resumeIntoRunning = async (f: Fixture, taskId: string): Promise<{ resumeAt: number; done: Promise<{ status: string }> }> => {
    f.h.rt.approvals.approve(f.h.rt.approvals.pendingForTask(taskId)!.requestId, 'human');
    f.h.provider.enqueue({ kind: 'delay', ms: 500 }, { kind: 'text', text: JSON.stringify({ reply: '续跑完成' }) }); // 对话 Spec 的输出契约要求 { reply }
    const before = resumedCount(f, taskId);
    const resumeAt = Date.now();
    const done = f.h.rt.tasks.runTask(taskId, null, { resume: true, resumedBy: 'manual-resume' }).then(
      (row) => ({ status: row.status }),
      (err: unknown) => ({ status: 'rejected', message: String(err) }),
    );
    await waitUntil(() => f.h.rt.tasks.getTask(taskId).status === 'running' && resumedCount(f, taskId) === before + 1, '续跑进入 running 并写入 task_resumed');
    return { resumeAt, done };
  };

  it('没有 task_resumed 的首次运行：起点仍等于任务行的 startedAt', async () => {
    const f = await makePortal();
    const p = await pauseTurn(f, 'c-8e-first');
    const taskStartedAt = f.h.rt.tasks.getTask(p.taskId).startedAt;
    expect(taskStartedAt).not.toBeNull();
    expect(resumedCount(f, p.taskId)).toBe(0);
    expect(await projectionOf(f, 'c-8e-first', p.turnId)).toMatchObject({ taskStatus: 'paused', startedAt: taskStartedAt });
  });

  it('暂停约 2 秒后续跑：起点晚于暂停结束时刻，暂停时长不计入', async () => {
    const f = await makePortal();
    const p = await pauseTurn(f, 'c-8e-resume');
    const firstStartedAt = f.h.rt.tasks.getTask(p.taskId).startedAt;
    await sleep(2000);
    const { resumeAt, done } = await resumeIntoRunning(f, p.taskId);

    const projected = await projectionOf(f, 'c-8e-resume', p.turnId);
    expect(projected.taskStatus).toBe('running');
    expect(projected.startedAt).not.toBe(firstStartedAt);
    expect(Date.parse(projected.startedAt!)).toBeGreaterThanOrEqual(resumeAt - 50);
    // 暂停的约 2 秒不在本段之内：起点比首次起跑至少晚 2 秒
    expect(Date.parse(projected.startedAt!) - Date.parse(firstStartedAt!)).toBeGreaterThanOrEqual(2000);
    // 续跑刚开始：自起点起的时长远小于 1 秒
    expect(Date.now() - Date.parse(projected.startedAt!)).toBeLessThan(1000);
    expect((await done).status).toBe('succeeded');
  });

  it('长时间暂停的对照：暂停 3 秒以上同样不计入', async () => {
    const f = await makePortal();
    const p = await pauseTurn(f, 'c-8e-long');
    const firstStartedAt = f.h.rt.tasks.getTask(p.taskId).startedAt;
    await sleep(3000);
    const { resumeAt, done } = await resumeIntoRunning(f, p.taskId);

    const projected = await projectionOf(f, 'c-8e-long', p.turnId);
    expect(projected.taskStatus).toBe('running');
    expect(Date.parse(projected.startedAt!)).toBeGreaterThanOrEqual(resumeAt - 50);
    expect(Date.parse(projected.startedAt!) - Date.parse(firstStartedAt!)).toBeGreaterThanOrEqual(3000);
    expect(Date.now() - Date.parse(projected.startedAt!)).toBeLessThan(1000);
    expect((await done).status).toBe('succeeded');
  });

  it('续跑后再次挂起再续跑：起点取最新一条 task_resumed', async () => {
    const f = await makePortal();
    const p = await pauseTurn(f, 'c-8e-twice');
    const firstStartedAt = f.h.rt.tasks.getTask(p.taskId).startedAt;
    // 第一次续跑：再次请求 L3 工具 → 第二次挂起（每次 L3 调用独立审批）
    f.h.rt.approvals.approve(f.h.rt.approvals.pendingForTask(p.taskId)!.requestId, 'human');
    f.h.provider.enqueue({ kind: 'tool_use', calls: [{ id: `call-2-${p.taskId}`, toolId: 'l3-op', args: { target: 'prod' } }] });
    expect((await f.h.rt.tasks.runTask(p.taskId, null, { resume: true, resumedBy: 'manual-resume' })).status).toBe('paused');
    const firstResumeAt = Date.parse((await projectionOf(f, 'c-8e-twice', p.turnId)).startedAt!);
    expect(firstResumeAt).toBeGreaterThan(Date.parse(firstStartedAt!));

    await sleep(300);
    const second = await resumeIntoRunning(f, p.taskId);
    expect(resumedCount(f, p.taskId)).toBe(2);
    const projected = await projectionOf(f, 'c-8e-twice', p.turnId);
    expect(projected.taskStatus).toBe('running');
    expect(Date.parse(projected.startedAt!)).toBeGreaterThanOrEqual(second.resumeAt - 50);
    expect(Date.parse(projected.startedAt!)).toBeGreaterThan(firstResumeAt);
    expect((await second.done).status).toBe('succeeded');
  });
});
