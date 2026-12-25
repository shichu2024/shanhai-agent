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

// 第八阶段批次 8B-2 返修（TASK-455 终审裁决 P1-① / P2-①）：
//   P1-①：重启对账把「父回合 Paused、委托子任务 Running」纳入接管范围（子任务没有回合行、也不登记到父回合的执行进程，
//         此前完全不在对账输入里 → 槽位为空，新回合可与仍存活的子进程并行）。
//   P2-①：续跑幂等的派发窗口判定改用落库事实（任务 Trace 的 task_resumed 事件数），不再依赖 50ms 轮询是否看见过一次 Running。
//   二次返修：事件数基线改为在 spawnRun 之前读取——子进程可能在 spawnRun 返回之前就已取走任务并写入本次 task_resumed。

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
const chatSpec = (agentId: string, tools?: { toolId: string; riskLevel: string; controlledFields?: unknown }[]) =>
  sampleSpec({ agentId, inputContract: CHAT_INPUT, outputContract: CHAT_OUTPUT, tools, extraTop: { approvalPolicy: { mode: 'onHighRisk', timeoutMs: 86400000 } } });

interface FakeChild extends EventEmitter { pid: number }
interface Fixture {
  h: ReturnType<typeof makeHarness>;
  chat: ChatService;
  calls: { taskId: string; by: string; opts: SpawnRunOptions }[];
  children: FakeChild[];
  port: number;
  /** 注入点：在 spawnRun 返回之前执行（模拟子进程与门户进程并行——spawnRun 返回前已取走任务并再次挂起） */
  onSpawn: ((taskId: string) => void) | null;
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
const post = (port: number, pathName: string, body: unknown = {}) => request(port, 'POST', pathName, JSON_HEADERS, JSON.stringify(body));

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

/** 子任务：真实执行循环驱动到 L3 审批挂起（parentTaskId = 根）并批准 → 可续跑 */
async function makePausedChild(f: Fixture, parentTaskId: string): Promise<string> {
  const taskId = f.h.rt.tasks.createTask('chat-worker', { message: `子任务 ${parentTaskId}` }, 't');
  dbOf(f.h.rt).prepare('UPDATE task_record SET parentTaskId = ?, delegationDepth = 1 WHERE taskId = ?').run(parentTaskId, taskId);
  f.h.provider.enqueue({ kind: 'tool_use', calls: [{ id: `c-${taskId}`, toolId: 'l3-op', args: { target: 'prod' } }] });
  expect((await f.h.rt.tasks.runTask(taskId)).status).toBe('paused');
  f.h.rt.approvals.approve(f.h.rt.approvals.pendingForTask(taskId)!.requestId, 'human');
  return taskId;
}

/** 根回合：任务行 Paused + 回合行 + 根 Trace 落 task_delegated；子任务已批准 */
async function makeDelegatingRoot(f: Fixture, conversationId: string): Promise<{ conversationId: string; turnId: string; taskId: string; childIds: string[] }> {
  const cm = f.h.rt.conversations;
  cm.createConversation('chat-main', { conversationId });
  const taskId = f.h.rt.tasks.createTask('chat-main', { conversationId, turnNo: 1, historyBlock: '', message: '请委托处理' }, 't');
  dbOf(f.h.rt).prepare("UPDATE task_record SET status = 'paused' WHERE taskId = ?").run(taskId);
  const turn = cm.appendTurn(conversationId, 1, taskId, '请委托处理');
  const childTaskId = await makePausedChild(f, taskId);
  f.h.rt.trace.recordTaskEvent({ taskId, agentId: 'chat-main', agentVersionId: 'v1', specContentHash: 'h' }, 'task_delegated', { childTaskId, agentId: 'chat-worker', agentVersionId: 'v1', inputDigest: 'd', delegationDepth: 1, note: 'demo' });
  return { conversationId, turnId: turn.turnId, taskId, childIds: [childTaskId] };
}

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

const setStatus = (f: Fixture, taskId: string, status: string, extra: Record<string, number | null> = {}): void => {
  const sets = ['status = ?', ...Object.keys(extra).map((k) => `${k} = ?`)];
  dbOf(f.h.rt).prepare(`UPDATE task_record SET ${sets.join(', ')} WHERE taskId = ?`).run(status, ...Object.values(extra), taskId);
};

/** 续跑进程取走任务时运行时的落库留痕（TaskManager.resumeTask：Paused→Running 迁移后即写 Trace(task_resumed)） */
function markResumed(f: Fixture, taskId: string): void {
  f.h.rt.trace.recordTaskEvent({ taskId, agentId: 'chat-worker', agentVersionId: 'v1', specContentHash: 'h' }, 'task_resumed', { requestId: 'r', resumedBy: 'manual-resume' });
}

async function makePortal(): Promise<Fixture> {
  const h = makeHarness();
  registerAndRelease(h.rt, chatSpec('chat-main', [{ toolId: 'task-delegate', riskLevel: 'L3', controlledFields: { targetWhitelist: ['chat-worker'] } }]));
  registerL3Tool(h);
  registerAndRelease(h.rt, chatSpec('chat-worker', [{ toolId: 'l3-op', riskLevel: 'L3' }]));
  const calls: Fixture['calls'] = [];
  const children: FakeChild[] = [];
  const spawnRun: ChatServiceDeps['spawnRun'] = (taskId, by, opts) => {
    const child = Object.assign(new EventEmitter(), { pid: 4100 + calls.length }) as FakeChild;
    calls.push({ taskId, by, opts });
    children.push(child);
    f.onSpawn?.(taskId);
    return { pid: child.pid, logFile: `chat-${taskId}.log`, child: child as unknown as ChildProcess };
  };
  const f: Fixture = { h, chat: null as unknown as ChatService, calls, children, port: 0, onSpawn: null };
  const boot = async (): Promise<void> => {
    const chat = new ChatService({ rt: h.rt, by: 'portal', spawnRun, observeMs: 10 });
    chats.push(chat);
    const handle = await startPortalServer(h.rt, { dataDir: makeTempDir('srv'), repoRoot: process.cwd(), host: '127.0.0.1', port: 0, token: TOKEN, chat, chatDefaultAgentId: 'chat-main' });
    servers.push(handle);
    f.chat = chat;
    f.port = handle.port;
  };
  await boot();
  (f as unknown as { reboot: () => Promise<void> }).reboot = async () => {
    const handle = servers[servers.length - 1];
    await stopPortalServer(handle);
    f.chat.close(); // 门户进程退出：旧服务实例的槽位 / 观察定时器随进程消失
    await boot();
  };
  return f;
}

const rebootOf = (f: Fixture): (() => Promise<void>) => (f as unknown as { reboot: () => Promise<void> }).reboot;
const resumePath = (r: { conversationId: string; turnId: string }): string => `/api/chat/conversations/${r.conversationId}/turns/${r.turnId}/resume`;

describe('WP8B-2 返修 P1-①：重启对账接管 Running 的委托子任务', () => {
  it('父回合 Paused、子任务 Running（owner 存活、心跳新鲜）→ 对账占住槽位并保留到父回合的映射；新消息只入队不另起进程；子任务结束后队列继续派发', async () => {
    const f = await makePortal();
    const r = await makeDelegatingRoot(f, 'c-adopt');
    // 子回合续跑：子进程取走子任务（Running），根回合保持 Paused
    await post(f.port, resumePath(r), { target: 'child' });
    expect(f.calls).toHaveLength(1);
    setStatus(f, r.childIds[0], 'running', { ownerPid: process.pid, ownerHeartbeatAt: Date.now() });

    await rebootOf(f)();
    expect(f.chat.reconcileOnBoot()).toEqual({ queuedTaskIds: [], slotTaskId: r.childIds[0], slotMode: 'adopted' });
    expect(f.chat.slotState()).toMatchObject({ taskId: r.childIds[0], turnId: r.turnId, mode: 'adopted', hasChild: false });

    // 对账之后的新消息：只入队，不另起进程（子任务仍占着槽位）
    const created = JSON.parse((await post(f.port, '/api/chat/messages', { text: '第2轮', conversationId: r.conversationId })).body);
    expect(created.conversationId).toBe(r.conversationId);
    expect(f.chat.queuedTaskIds()).toEqual([created.taskId]);
    await sleep(50); // 跨多个观察拍：子任务仍 Running → 槽位不放、新回合不派发
    expect(f.calls).toHaveLength(1);
    expect(f.chat.slotState()).toMatchObject({ taskId: r.childIds[0] });

    // 子任务结束 → 槽位释放 → 队列继续派发
    setStatus(f, r.childIds[0], 'succeeded');
    await waitUntil(() => f.calls.length === 2, '队列中的新回合派发');
    expect(f.calls[1]).toMatchObject({ taskId: created.taskId, opts: { resume: false } });
    expect(f.chat.queuedTaskIds()).toEqual([]);
    expect(f.chat.slotState()).toMatchObject({ taskId: created.taskId });
    await sleep(30);
  });

  it('重复对账幂等：子任务占位期间再次对账不重复占位、报告一致；子任务结束后的对账不再占位', async () => {
    const f = await makePortal();
    const r = await makeDelegatingRoot(f, 'c-idem');
    setStatus(f, r.childIds[0], 'running', { ownerPid: process.pid, ownerHeartbeatAt: Date.now() });
    const report = { queuedTaskIds: [], slotTaskId: r.childIds[0], slotMode: 'adopted' };
    expect(f.chat.reconcileOnBoot()).toEqual(report);
    expect(f.chat.reconcileOnBoot()).toEqual(report);
    expect(f.chat.slotState()).toMatchObject({ taskId: r.childIds[0], turnId: r.turnId });

    setStatus(f, r.childIds[0], 'paused');
    await waitUntil(() => f.chat.slotState() === null, '子任务挂起后释放槽位');
    expect(f.chat.reconcileOnBoot()).toEqual({ queuedTaskIds: [], slotTaskId: null, slotMode: null });
  });

  it('执行进程不可探测（ownerPid 为空）→ 按既有「待回收」语义占位；心跳已超时 → 观察拍触发一次非强制恢复终局化子任务后释放槽位', async () => {
    const f = await makePortal();
    const r = await makeDelegatingRoot(f, 'c-reclaim');
    setStatus(f, r.childIds[0], 'running', { ownerPid: null, ownerHeartbeatAt: Date.now() });
    const reclaim = { queuedTaskIds: [], slotTaskId: r.childIds[0], slotMode: 'pending-reclaim' };
    expect(f.chat.reconcileOnBoot()).toEqual(reclaim);
    await sleep(50);
    expect(f.chat.slotState()).toMatchObject({ taskId: r.childIds[0] }); // 心跳新鲜：不触发恢复，继续占位观察

    setStatus(f, r.childIds[0], 'running', { ownerHeartbeatAt: Date.now() - 10 * 60_000 });
    await waitUntil(() => f.chat.slotState() === null, '失活子任务回收');
    expect(f.h.rt.tasks.getTask(r.childIds[0]).status).not.toBe('running');
    expect(f.chat.reconcileOnBoot()).toEqual({ queuedTaskIds: [], slotTaskId: null, slotMode: null });
  });

  it('父回合 Paused 而子任务不在 Running（已挂起 / 已终态）→ 不占位（对账范围至少覆盖 Running 子任务）', async () => {
    const f = await makePortal();
    const r = await makeDelegatingRoot(f, 'c-skip');
    expect(f.chat.reconcileOnBoot()).toEqual({ queuedTaskIds: [], slotTaskId: null, slotMode: null });
    setStatus(f, r.childIds[0], 'cancelled', { ownerPid: process.pid, ownerHeartbeatAt: Date.now() });
    expect(f.chat.reconcileOnBoot()).toEqual({ queuedTaskIds: [], slotTaskId: null, slotMode: null });
  });
});

describe('WP8B-2 返修 P2-①：续跑幂等的派发窗口判定用落库事实（Trace 的 task_resumed）', () => {
  it('零等待：续跑进程取走任务（CAS 落库 + task_resumed 留痕）后立即再次挂起——两次轮询之间——再次续跑入队（queued:true），旧进程退出后自动拉起', async () => {
    const f = await makePortal();
    const p = await makePausedPlainTurn(f, 'c-zero-wait');
    const path = resumePath({ conversationId: 'c-zero-wait', turnId: p.turnId });
    await post(f.port, path, {});
    expect(f.calls).toHaveLength(1);
    // 续跑进程取走任务后再次挂起：不留任何等待（旧实现的 50ms 启动观察看不到这次 Running）
    setStatus(f, p.taskId, 'running');
    markResumed(f, p.taskId);
    setStatus(f, p.taskId, 'paused');
    const again = await post(f.port, path, {});
    expect(again.status).toBe(202);
    expect(JSON.parse(again.body)).toEqual({ ok: true, taskId: p.taskId, queued: true });
    expect(f.chat.queuedTaskIds()).toEqual([p.taskId]);
    expect(f.calls).toHaveLength(1);
    f.children[0].emit('exit');
    await waitUntil(() => f.calls.length === 2, '再次挂起后的续跑拉起');
    expect(f.calls[1]).toMatchObject({ taskId: p.taskId, opts: { resume: true, resumedBy: 'manual-resume' } });
    await sleep(30);
  });

  it('spawnRun 返回前的交错：子进程在 spawnRun 返回前已取走任务并再次挂起（Running → task_resumed → Paused）→ 基线在派发前读取，第二次续跑入队（队列恰含该任务），旧进程退出后只拉起一次', async () => {
    const f = await makePortal();
    const p = await makePausedPlainTurn(f, 'c-spawn-race');
    const path = resumePath({ conversationId: 'c-spawn-race', turnId: p.turnId });
    // 子进程与门户进程由操作系统并行调度：spawnRun 尚未返回时，子进程已取走任务并再次挂起
    f.onSpawn = (taskId) => {
      setStatus(f, taskId, 'running');
      markResumed(f, taskId);
      setStatus(f, taskId, 'paused');
    };
    const first = await post(f.port, path, {});
    expect(JSON.parse(first.body)).toMatchObject({ ok: true, taskId: p.taskId, pid: f.children[0].pid });
    expect(f.h.rt.tasks.getTask(p.taskId).status).toBe('paused');
    const again = await post(f.port, path, {});
    expect(again.status).toBe(202);
    expect(JSON.parse(again.body)).toEqual({ ok: true, taskId: p.taskId, queued: true });
    expect(f.chat.queuedTaskIds()).toEqual([p.taskId]);
    await sleep(50); // 旧进程尚未退出：不重复拉起
    expect(f.calls).toHaveLength(1);
    f.children[0].emit('exit');
    await waitUntil(() => f.calls.length === 2, '旧进程退出后拉起排队的续跑');
    expect(f.calls[1]).toMatchObject({ taskId: p.taskId, opts: { resume: true, resumedBy: 'manual-resume' } });
    expect(f.chat.queuedTaskIds()).toEqual([]);
    f.children[1].emit('exit');
    await sleep(50);
    expect(f.calls).toHaveLength(2); // 只拉起一次
    expect(f.chat.slotState()).toBeNull();
  });

  it('对照：首次派发窗口内（续跑已出队占槽、进程尚未取走任务 = 无 task_resumed 留痕）再次续跑 → 幂等，不重复入队 / 拉起', async () => {
    const f = await makePortal();
    const p = await makePausedPlainTurn(f, 'c-window');
    const path = resumePath({ conversationId: 'c-window', turnId: p.turnId });
    const first = await post(f.port, path, {});
    expect(JSON.parse(first.body)).toMatchObject({ ok: true, taskId: p.taskId, pid: f.children[0].pid });
    const again = await post(f.port, path, { target: 'root' });
    expect(JSON.parse(again.body)).toEqual({ ok: true, taskId: p.taskId, queued: false });
    expect(f.chat.queuedTaskIds()).toEqual([]);
    expect(f.calls).toHaveLength(1);
    await sleep(80); // 跨多个 50ms 节拍：窗口内不会被后续观察改判为「已挂起」
    expect(f.chat.queuedTaskIds()).toEqual([]);
    expect(f.calls).toHaveLength(1);
  });
});
