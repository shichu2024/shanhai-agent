import { describe, it, expect, afterEach, vi } from 'vitest';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import type Database from 'better-sqlite3';
import type { Runtime } from '../src/runtime.js';
import { startPortalServer, stopPortalServer, type PortalHandle } from '../src/portal/server.js';
import { ChatService, type ChatServiceDeps } from '../src/portal/chatService.js';
import type { SpawnRunOptions } from '../src/portal/resume.js';
import { makeHarness, makeTempDir, registerAndRelease, registerL3Tool, sampleSpec } from './helpers.js';

// 第八阶段批次 8B-2（设计 V0.3a §12.5；TASK-455）：对话内「先子后父」编排的端点与服务面——
//   续跑端点可选 body { target: 'child' | 'root' }：显式指定 / 缺省按状态自动 / 判不出唯一目标 → 409 resume_target_ambiguous（不猜）；
//   子回合续跑走 ChatService 同一槽位与队列（独立子进程 task run --resume <子任务>），未委托回合的无 body 行为不变；
//   并入 TASK-449 三项：① 续跑派发窗口的投影（槽位已占、任务行仍 Paused → resuming）② resume() 对已在槽位的同一 taskId 幂等 ③（测试注释，见 wp8-1b 文件）。

const TOKEN = 'test-token-0000000000000000000000000000';
const AUTH = { Authorization: `Bearer ${TOKEN}` };
const JSON_HEADERS = { ...AUTH, 'Content-Type': 'application/json' };
const CHAT_INPUT = {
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
const CHAT_OUTPUT = { type: 'object', properties: { reply: { type: 'string', minLength: 1, maxLength: 5000 } }, required: 'reply', additionalProperties: false };
const chatSpec = (agentId: string, extraTop: Record<string, unknown> = {}, tools?: { toolId: string; riskLevel: string; controlledFields?: unknown }[]) =>
  sampleSpec({ agentId, inputContract: CHAT_INPUT, outputContract: CHAT_OUTPUT, tools, extraTop });

interface FakeChild extends EventEmitter { pid: number }
interface Fixture {
  h: ReturnType<typeof makeHarness>;
  chat: ChatService;
  calls: { taskId: string; by: string; opts: SpawnRunOptions }[];
  children: FakeChild[];
  port: number;
}

const servers: PortalHandle[] = [];
const chats: ChatService[] = [];

afterEach(async () => {
  for (const s of servers.splice(0)) await stopPortalServer(s);
  for (const c of chats.splice(0)) c.close();
  vi.restoreAllMocks();
});

function dbOf(rt: Runtime): Database.Database {
  return (rt as unknown as { db: Database.Database }).db;
}

async function makePortal(): Promise<Fixture> {
  const h = makeHarness();
  // 路由 Agent：声明 task-delegate（L3 + 静态白名单）；工作 Agent：声明 l3-op（L3，审批级工具）
  registerAndRelease(h.rt, chatSpec('chat-main', { approvalPolicy: { mode: 'onHighRisk', timeoutMs: 86400000 } }, [{ toolId: 'task-delegate', riskLevel: 'L3', controlledFields: { targetWhitelist: ['chat-worker'] } }]));
  registerL3Tool(h);
  registerAndRelease(h.rt, chatSpec('chat-worker', { approvalPolicy: { mode: 'onHighRisk', timeoutMs: 86400000 } }, [{ toolId: 'l3-op', riskLevel: 'L3' }]));
  const calls: Fixture['calls'] = [];
  const children: FakeChild[] = [];
  const spawnRun: ChatServiceDeps['spawnRun'] = (taskId, by, opts) => {
    const child = Object.assign(new EventEmitter(), { pid: 4100 + calls.length }) as FakeChild;
    calls.push({ taskId, by, opts });
    children.push(child);
    return { pid: child.pid, logFile: `chat-${taskId}.log`, child: child as unknown as ChildProcess };
  };
  const chat = new ChatService({ rt: h.rt, by: 'portal', spawnRun, observeMs: 10 });
  chats.push(chat);
  const handle = await startPortalServer(h.rt, { dataDir: makeTempDir('srv'), repoRoot: process.cwd(), host: '127.0.0.1', port: 0, token: TOKEN, chat, chatDefaultAgentId: 'chat-main' });
  servers.push(handle);
  return { h, chat, calls, children, port: handle.port };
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
const get = (port: number, pathName: string) => request(port, 'GET', pathName);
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

/** 子任务：真实执行循环驱动到 L3 审批挂起（parentTaskId = 根）；decide='approve' 时批准（等待续跑），缺省保持 pending */
async function makePausedChild(f: Fixture, parentTaskId: string, decide: 'pending' | 'approve' = 'approve'): Promise<string> {
  const taskId = f.h.rt.tasks.createTask('chat-worker', { message: `子任务 ${parentTaskId}` }, 't');
  dbOf(f.h.rt).prepare('UPDATE task_record SET parentTaskId = ?, delegationDepth = 1 WHERE taskId = ?').run(parentTaskId, taskId);
  f.h.provider.enqueue({ kind: 'tool_use', calls: [{ id: `c-${taskId}`, toolId: 'l3-op', args: { target: 'prod' } }] });
  expect((await f.h.rt.tasks.runTask(taskId)).status).toBe('paused');
  if (decide === 'approve') f.h.rt.approvals.approve(f.h.rt.approvals.pendingForTask(taskId)!.requestId, 'human');
  return taskId;
}

/** 根回合：真实任务行（Paused）+ 回合行 + 根 Trace 手工落 task_delegated（模拟委托运行时写出的交接事件） */
async function makeDelegatingRoot(f: Fixture, children: { decide?: 'pending' | 'approve' }[], conversationId = 'c-orch'): Promise<{ conversationId: string; turnId: string; taskId: string; childIds: string[] }> {
  const cm = f.h.rt.conversations;
  cm.createConversation('chat-main', { conversationId });
  const taskId = f.h.rt.tasks.createTask('chat-main', { conversationId, turnNo: 1, historyBlock: '', message: '请委托处理' }, 't');
  dbOf(f.h.rt).prepare("UPDATE task_record SET status = 'paused' WHERE taskId = ?").run(taskId);
  const turn = cm.appendTurn(conversationId, 1, taskId, '请委托处理');
  const childIds: string[] = [];
  for (const c of children) {
    const childTaskId = await makePausedChild(f, taskId, c.decide ?? 'approve');
    childIds.push(childTaskId);
    f.h.rt.trace.recordTaskEvent({ taskId, agentId: 'chat-main', agentVersionId: 'v1', specContentHash: 'h' }, 'task_delegated', { childTaskId, agentId: 'chat-worker', agentVersionId: 'v1', inputDigest: 'd', delegationDepth: 1, note: 'demo' });
  }
  return { conversationId, turnId: turn.turnId, taskId, childIds };
}

const resumePath = (r: { conversationId: string; turnId: string }): string => `/api/chat/conversations/${r.conversationId}/turns/${r.turnId}/resume`;

/** 普通回合（非委托）：真实循环驱动到 L3 审批挂起并批准 → 可续跑 */
async function makePausedPlainTurn(f: Fixture, conversationId: string): Promise<{ taskId: string; turnId: string }> {
  const cm = f.h.rt.conversations;
  if (cm.getConversation(conversationId) === null) cm.createConversation('chat-worker', { conversationId });
  const taskId = f.h.rt.tasks.createTask('chat-worker', { conversationId, turnNo: 1, historyBlock: '', message: '第1轮' }, 't');
  const turn = cm.appendTurn(conversationId, 1, taskId, '第1轮');
  f.h.provider.enqueue({ kind: 'tool_use', calls: [{ id: `p-${taskId}`, toolId: 'l3-op', args: { target: 'prod' } }] });
  expect((await f.h.rt.tasks.runTask(taskId)).status).toBe('paused');
  f.h.rt.approvals.approve(f.h.rt.approvals.pendingForTask(taskId)!.requestId, 'human');
  return { taskId, turnId: turn.turnId };
}

describe('WP8B-2 续跑目标：显式 target / 缺省自动 / 判不出唯一目标', () => {
  it('显式 { target: "child" }：子任务 Paused 且审批已批准 → 202，拉起的是子任务的续跑子进程（槽位由子回合占用）', async () => {
    const f = await makePortal();
    const r = await makeDelegatingRoot(f, [{}]);
    const res = await post(f.port, resumePath(r), { target: 'child' });
    expect(res.status).toBe(202);
    expect(JSON.parse(res.body)).toEqual({ ok: true, taskId: r.childIds[0], pid: f.children[0].pid, logFile: `chat-${r.childIds[0]}.log` });
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]).toMatchObject({ taskId: r.childIds[0], by: 'portal', opts: { resume: true, resumedBy: 'manual-resume' } });
    expect(f.chat.slotState()).toMatchObject({ taskId: r.childIds[0], turnId: r.turnId });
    await sleep(30);
  });

  it('缺省自动（body {} 不带 target）：恰一个子任务等待续跑 → 选子；根任务不被拉起', async () => {
    const f = await makePortal();
    const r = await makeDelegatingRoot(f, [{}]);
    const empty = await post(f.port, resumePath(r), {});
    expect(empty.status).toBe(202);
    expect(JSON.parse(empty.body)).toMatchObject({ ok: true, taskId: r.childIds[0] });
    expect(f.calls.map((c) => c.taskId)).toEqual([r.childIds[0]]);
    await sleep(30);
  });

  it('显式 { target: "root" }：有子任务等待续跑时仍选根——按根任务既有的续跑前置校验处置，不拉起子任务', async () => {
    const f = await makePortal();
    const r = await makeDelegatingRoot(f, [{}]);
    const res = await post(f.port, resumePath(r), { target: 'root' });
    // 根任务行无 PauseSnapshot（本夹具未走 DelegationWaitSignal 挂起）→ 既有校验 turn_not_resumable
    expect(res.status).toBe(409);
    expect(JSON.parse(res.body).code).toBe('turn_not_resumable');
    expect(f.calls).toHaveLength(0);
  });

  it('判不出唯一目标 → 409 resume_target_ambiguous、零拉起：多个子任务同时等待续跑（缺省）；显式 child 但无子任务', async () => {
    const f = await makePortal();
    const two = await makeDelegatingRoot(f, [{}, {}]);
    const both = await post(f.port, resumePath(two));
    expect(both.status).toBe(409);
    const payload = JSON.parse(both.body);
    expect(payload.code).toBe('resume_target_ambiguous');
    expect(payload.message).toContain(two.childIds[0]);
    expect(payload.message).toContain(two.childIds[1]);

    // 显式 child 但该回合没有子任务（未委托）→ 同样判不出目标，不回落到根
    const plain = await makeDelegatingRoot(f, [], 'c-orch2');
    const none = await post(f.port, resumePath(plain), { target: 'child' });
    expect(none.status).toBe(409);
    expect(JSON.parse(none.body).code).toBe('resume_target_ambiguous');
    expect(f.calls).toHaveLength(0);
  });

  it('target 非法（非枚举值 / 非字符串）→ 400 bad_request，不静默回落自动选择', async () => {
    const f = await makePortal();
    const r = await makeDelegatingRoot(f, [{}]);
    for (const body of [{ target: 'grandchild' }, { target: 7 }, { target: null }]) {
      const res = await post(f.port, resumePath(r), body);
      expect(res.status).toBe(400);
      expect(JSON.parse(res.body).code).toBe('bad_request');
    }
    expect(f.calls).toHaveLength(0);
  });

  it('子任务仍有待审批请求 → 409 approval_pending（子回合续跑沿用既有审批前置校验）', async () => {
    const f = await makePortal();
    const r = await makeDelegatingRoot(f, [{ decide: 'pending' }]);
    const res = await post(f.port, resumePath(r), { target: 'child' });
    expect(res.status).toBe(409);
    expect(JSON.parse(res.body).code).toBe('approval_pending');
    expect(f.calls).toHaveLength(0);
  });

  it('未委托回合：不带 target 的续跑行为不变（拉起根任务；queued=false；响应形态同 8B-1b）', async () => {
    const f = await makePortal();
    const p = await makePausedPlainTurn(f, 'c-plain');
    const path = `/api/chat/conversations/c-plain/turns/${p.turnId}/resume`;
    const res = await post(f.port, path, {});
    expect(res.status).toBe(202);
    expect(JSON.parse(res.body)).toEqual({ ok: true, taskId: p.taskId, pid: f.children[0].pid, logFile: `chat-${p.taskId}.log` });
    expect(f.calls[0]).toMatchObject({ taskId: p.taskId, opts: { resume: true, resumedBy: 'manual-resume' } });
    // TASK-449 ②：同一回合仍在槽位（任务行尚未离开 Paused）→ 再次续跑幂等，不重复拉起、不报 portal_busy
    const again = await post(f.port, path, { target: 'root' });
    expect(again.status).toBe(202);
    expect(JSON.parse(again.body)).toEqual({ ok: true, taskId: p.taskId, queued: false });
    expect(f.calls).toHaveLength(1);
    await sleep(30);
  });

  it('TASK-455（走查 / 探针发现）：执行进程已落库挂起但尚未退出（仍占槽位）时到达的续跑不被吞——入队并回 queued:true，进程退出后自动拉起', async () => {
    const f = await makePortal();
    const created = JSON.parse((await post(f.port, '/api/chat/messages', { text: '第1轮', agentId: 'chat-worker' })).body);
    const taskId: string = created.taskId;
    expect(f.chat.slotState()).toMatchObject({ taskId });
    // 执行进程把任务驱动到 L3 审批挂起并获批（此时进程仍在槽位内、尚未发出 exit）
    f.h.provider.enqueue({ kind: 'tool_use', calls: [{ id: 'p-out', toolId: 'l3-op', args: { target: 'prod' } }] });
    expect((await f.h.rt.tasks.runTask(taskId)).status).toBe('paused');
    f.h.rt.approvals.approve(f.h.rt.approvals.pendingForTask(taskId)!.requestId, 'human');
    const res = await post(f.port, `/api/chat/conversations/${created.conversationId}/turns/${created.turnId}/resume`, {});
    expect(res.status).toBe(202);
    expect(JSON.parse(res.body)).toEqual({ ok: true, taskId, queued: true });
    expect(f.chat.queuedTaskIds()).toEqual([taskId]);
    expect(f.calls).toHaveLength(1);
    const detail = JSON.parse((await get(f.port, `/api/chat/conversations/${created.conversationId}`)).body);
    expect(detail.turns[0]).toMatchObject({ taskStatus: 'paused', queued: true, resuming: true });
    // 原进程退出 → 槽位释放 → 排队的续跑被拉起
    f.children[0].emit('exit');
    await waitUntil(() => f.calls.length === 2, '排队续跑拉起');
    expect(f.calls[1]).toMatchObject({ taskId, opts: { resume: true, resumedBy: 'manual-resume' } });
    expect(f.chat.queuedTaskIds()).toEqual([]);
    expect(f.chat.slotState()).toMatchObject({ taskId });
    await sleep(30);
  });

  it('TASK-455：续跑形态的进程 CAS 成功后再次挂起、尚未退出时到达的续跑同样入队（已离开过 Paused 的进程不是派发窗口）', async () => {
    const f = await makePortal();
    const p = await makePausedPlainTurn(f, 'c-repause');
    const path = `/api/chat/conversations/c-repause/turns/${p.turnId}/resume`;
    await post(f.port, path, {});
    expect(f.calls).toHaveLength(1);
    // 续跑进程取走任务（CAS 落库 + Trace(task_resumed) 留痕）后再次挂起
    dbOf(f.h.rt).prepare("UPDATE task_record SET status = 'running' WHERE taskId = ?").run(p.taskId);
    f.h.rt.trace.recordTaskEvent({ taskId: p.taskId, agentId: 'chat-worker', agentVersionId: 'v1', specContentHash: 'h' }, 'task_resumed', { requestId: 'r', resumedBy: 'manual-resume' });
    await sleep(120);
    dbOf(f.h.rt).prepare("UPDATE task_record SET status = 'paused' WHERE taskId = ?").run(p.taskId);
    const again = await post(f.port, path, {});
    expect(again.status).toBe(202);
    expect(JSON.parse(again.body)).toEqual({ ok: true, taskId: p.taskId, queued: true });
    expect(f.chat.queuedTaskIds()).toEqual([p.taskId]);
    f.children[0].emit('exit');
    await waitUntil(() => f.calls.length === 2, '再次挂起后的续跑拉起');
    expect(f.calls[1].taskId).toBe(p.taskId);
    await sleep(30);
  });

  it('TASK-449 ①：根回合的派发窗口——续跑已出队占槽、任务行仍 Paused → 详情 resuming=true、queued=false（不再呈现为「可续跑」）', async () => {
    const f = await makePortal();
    const p = await makePausedPlainTurn(f, 'c-window');
    await post(f.port, `/api/chat/conversations/c-window/turns/${p.turnId}/resume`, { target: 'root' });
    const detail = JSON.parse((await get(f.port, '/api/chat/conversations/c-window')).body);
    expect(detail.turns[0]).toMatchObject({ taskId: p.taskId, taskStatus: 'paused', queued: false, resuming: true });
    dbOf(f.h.rt).prepare("UPDATE task_record SET status = 'running' WHERE taskId = ?").run(p.taskId);
    const after = JSON.parse((await get(f.port, '/api/chat/conversations/c-window')).body);
    expect(after.turns[0]).toMatchObject({ taskStatus: 'running', queued: false, resuming: false });
    await sleep(30);
  });
});

describe('WP8B-2 子回合续跑走同一槽位与队列；TASK-449 ① 派发窗口投影', () => {
  it('槽位被占 → 子回合续跑入队（服务面 onBusy=enqueue；HTTP 入口沿既有口径 429 portal_busy）→ 详情子任务 queued=true；槽位释放后按序拉起；派发窗口内（槽位已占、任务行仍 Paused）子任务 resuming=true', async () => {
    const f = await makePortal();
    const other = JSON.parse((await post(f.port, '/api/chat/messages', { text: '占位' })).body);
    expect(f.chat.slotState()).not.toBeNull();
    const r = await makeDelegatingRoot(f, [{}]);
    const busy = await post(f.port, resumePath(r), { target: 'child' });
    expect(busy.status).toBe(429);
    expect(JSON.parse(busy.body).code).toBe('portal_busy');
    expect(f.chat.resumeChild(r.childIds[0], { onBusy: 'enqueue' })).toEqual({ ok: true, taskId: r.childIds[0], queued: true });
    expect(f.calls).toHaveLength(1); // 仍只有占位回合的拉起

    let detail = JSON.parse((await get(f.port, `/api/chat/conversations/${r.conversationId}`)).body);
    expect(detail.turns[0].delegation.children[0]).toMatchObject({ taskId: r.childIds[0], status: 'paused', queued: true, resuming: false });
    expect(detail.turns[0]).toMatchObject({ taskId: r.taskId, taskStatus: 'paused', queued: false, resuming: false });

    dbOf(f.h.rt).prepare("UPDATE task_record SET status = 'succeeded' WHERE taskId = ?").run(other.taskId);
    f.children[0].emit('exit', 0, null);
    await waitUntil(() => f.calls.length === 2, '子回合出队拉起');
    expect(f.calls[1]).toMatchObject({ taskId: r.childIds[0], opts: { resume: true } });

    // 派发窗口：子回合已占槽位，但子任务行要等续跑子进程取走才离开 Paused
    detail = JSON.parse((await get(f.port, `/api/chat/conversations/${r.conversationId}`)).body);
    expect(detail.turns[0].delegation.children[0]).toMatchObject({ status: 'paused', queued: false, resuming: true });

    dbOf(f.h.rt).prepare("UPDATE task_record SET status = 'running' WHERE taskId = ?").run(r.childIds[0]);
    detail = JSON.parse((await get(f.port, `/api/chat/conversations/${r.conversationId}`)).body);
    expect(detail.turns[0].delegation.children[0]).toMatchObject({ status: 'running', queued: false, resuming: false });
    await sleep(30);
  });

  it('bootstrap：agents[] 带 delegateTargets（已发布 Spec 的 task-delegate 静态白名单；未声明 → 空数组）', async () => {
    const f = await makePortal();
    const bootstrap = JSON.parse((await get(f.port, '/api/chat/bootstrap')).body);
    const agents = Object.fromEntries((bootstrap.agents as { agentId: string; delegateTargets: string[] }[]).map((a) => [a.agentId, a.delegateTargets]));
    expect(agents['chat-main']).toEqual(['chat-worker']);
    expect(agents['chat-worker']).toEqual([]);
  });

  it('resumeChild 防御分支：目标任务不是对话回合的子任务（无父任务 / 父任务不是回合）→ turn_not_found，不派发', async () => {
    const f = await makePortal();
    const orphan = f.h.rt.tasks.createTask('chat-worker', { message: '无父任务' }, 't'); // parentTaskId = null
    const nonTurnParent = f.h.rt.tasks.createTask('chat-main', { message: '非回合父任务' }, 't');
    const childOfNonTurn = f.h.rt.tasks.createTask('chat-worker', { message: '子任务' }, 't');
    dbOf(f.h.rt).prepare('UPDATE task_record SET parentTaskId = ?, delegationDepth = 1 WHERE taskId = ?').run(nonTurnParent, childOfNonTurn);
    for (const taskId of [orphan, childOfNonTurn]) {
      expect(() => f.chat.resumeChild(taskId)).toThrowError(expect.objectContaining({ code: 'turn_not_found' }));
    }
    expect(f.calls).toEqual([]);
  });
});
