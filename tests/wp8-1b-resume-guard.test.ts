import { describe, it, expect, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import type Database from 'better-sqlite3';
import { Runtime } from '../src/runtime.js';
import { ChatService, ChatError } from '../src/portal/chatService.js';
import type { ChatServiceDeps } from '../src/portal/chatService.js';
import type { SpawnRunOptions, ResumeService } from '../src/portal/resume.js';
import { ConversationManager, ConversationError } from '../src/modules/conversation.js';
import { makeHarness, makeTempDir, registerAndRelease, registerL3Tool, sampleSpec } from './helpers.js';

// 第八阶段批次 8-1b（设计 V0.3 §4.4.2 / §4.4.5 / §5.7；TASK-424 终审裁决增补；TASK-428）：
//   ChatService.resume 前置六项（回合存在 ∧ Paused ∧ 无 pending ∧ 快照存在 ∧ decision=approved ∧ 槽位空闲）、结构化返回与幂等；
//   续跑形态 spawn 失败（同步抛错 / error 事件）保持 Paused 不清理；attempts 表清理；受理落库失败的空会话清理；
//   ConversationManager.listConversations 分页 + deleteConversation；created 回合 boot 对账入队；cli.ts 接线源契约。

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

/** 对话 Agent 声明 L3 工具 + 审批策略（挂起序列留下 PauseSnapshot 与 ApprovalRequest） */
function l3ChatSpec(agentId: string): Record<string, unknown> {
  return sampleSpec({
    agentId,
    inputContract: CHAT_CONTRACT,
    outputContract: { type: 'object', properties: { reply: { type: 'string', minLength: 1, maxLength: 5000 } }, required: ['reply'], additionalProperties: false },
    tools: [{ toolId: 'l3-op', riskLevel: 'L3' }],
    extraTop: { approvalPolicy: { mode: 'onHighRisk', timeoutMs: 86400000 } },
  });
}

/** 仅注册对话 Agent 的裸 harness（会话管理器用例基座） */
function convHarness(): { h: ReturnType<typeof makeHarness>; cm: ConversationManager } {
  const h = makeHarness();
  registerAndRelease(h.rt, chatSpec('chat-a'));
  return { h, cm: h.rt.conversations };
}

function dbOf(rt: Runtime): Database.Database {
  return (rt as unknown as { db: Database.Database }).db;
}

function setStatus(rt: Runtime, taskId: string, status: string): void {
  dbOf(rt).prepare('UPDATE task_record SET status = ? WHERE taskId = ?').run(status, taskId);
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

const liveChats: ChatService[] = [];

function makeChat(): { h: ReturnType<typeof makeHarness>; chat: ChatService; fake: ReturnType<typeof makeFakeSpawn> } {
  const h = makeHarness();
  registerAndRelease(h.rt, chatSpec('chat-a'));
  registerL3Tool(h);
  registerAndRelease(h.rt, l3ChatSpec('chat-l3'));
  const fake = makeFakeSpawn();
  const chat = new ChatService({ rt: h.rt, by: 'portal', spawnRun: fake.spawnRun, observeMs: 10 });
  liveChats.push(chat);
  return { h, chat, fake };
}

/** 真实执行循环驱动到 L3 审批挂起：留下 PauseSnapshot + pending ApprovalRequest */
async function pauseTurn(f: ReturnType<typeof makeChat>, conversationId: string): Promise<{ taskId: string; turnId: string; requestId: string }> {
  const cm = f.h.rt.conversations;
  if (cm.getConversation(conversationId) === null) cm.createConversation('chat-l3', { conversationId });
  const turnNo = cm.turnsOf(conversationId).length + 1;
  const taskId = f.h.rt.tasks.createTask('chat-l3', { conversationId, turnNo, historyBlock: '', message: `第${turnNo}轮` }, 't');
  const turn = cm.appendTurn(conversationId, turnNo, taskId, `第${turnNo}轮`);
  f.h.provider.enqueue({ kind: 'tool_use', calls: [{ id: `call-${taskId}`, toolId: 'l3-op', args: { target: 'prod' } }] });
  expect((await f.h.rt.tasks.runTask(taskId)).status).toBe('paused');
  return { taskId, turnId: turn.turnId, requestId: f.h.rt.approvals.pendingForTask(taskId)!.requestId };
}

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(ChatError);
    return (err as ChatError).code;
  }
  throw new Error('未抛出 ChatError');
}

afterEach(() => {
  for (const chat of liveChats.splice(0)) chat.close();
  vi.restoreAllMocks();
});

// ---------- resume() 前置六项（§4.4.2） ----------

describe('WP8-1B resume() 前置校验六项', () => {
  it('回合不存在 / 非 Paused / 仍有 pending / 快照缺失 / 当前挂起点未 approved / 槽位占用 → 六个结构化码；拒绝路径零 spawn', async () => {
    const f = makeChat();
    expect(codeOf(() => f.chat.resume('no-such-task'))).toBe('turn_not_found');

    const p = await pauseTurn(f, 'c-p');
    setStatus(f.h.rt, p.taskId, 'running');
    expect(codeOf(() => f.chat.resume(p.taskId))).toBe('turn_not_resumable');

    const q = await pauseTurn(f, 'c-q');
    expect(codeOf(() => f.chat.resume(q.taskId))).toBe('approval_pending'); // 仍 pending

    f.h.rt.approvals.approve(q.requestId, 'human');
    f.h.rt.approvals.deleteSnapshot(q.taskId);
    expect(codeOf(() => f.chat.resume(q.taskId))).toBe('turn_not_resumable'); // 快照缺失

    const s = await pauseTurn(f, 'c-s');
    f.h.rt.approvals.supersedePending(s.taskId, 'human'); // 无 pending、快照在，但当前挂起点 decision=superseded
    expect(codeOf(() => f.chat.resume(s.taskId))).toBe('approval_pending');

    const r = await pauseTurn(f, 'c-r');
    f.h.rt.approvals.approve(r.requestId, 'human');
    f.chat.accept('另一回合', { agentId: 'chat-a' }); // 占槽位
    expect(codeOf(() => f.chat.resume(r.taskId))).toBe('portal_busy');
    expect(f.fake.calls).toHaveLength(1); // 仅占槽位的那一次 run 形态 spawn
  });

  it('前置全部成立 ∧ 槽位空闲 → 同步 resume 形态 spawn，返回 { ok, taskId, queued:false, pid, logFile } 并刷新 executor', async () => {
    const f = makeChat();
    const p = await pauseTurn(f, 'c-ok');
    f.h.rt.approvals.approve(p.requestId, 'human');

    const result = f.chat.resume(p.taskId);

    expect(result).toEqual({ ok: true, taskId: p.taskId, queued: false, pid: f.fake.children[0].pid, logFile: `chat-${p.taskId}.log` });
    expect(f.fake.calls[0]).toMatchObject({ taskId: p.taskId, opts: { resume: true, resumedBy: 'manual-resume' } });
    expect(f.chat.slotState()).toMatchObject({ taskId: p.taskId, turnId: p.turnId, mode: 'executing', hasChild: true });
    const exec = dbOf(f.h.rt).prepare('SELECT executorPid FROM conversation_turn WHERE turnId = ?').get(p.turnId) as { executorPid: number };
    expect(exec.executorPid).toBe(f.fake.children[0].pid);
  });

  it('槽位占用：缺省拒绝 portal_busy；onBusy: enqueue → 入队并返回 queued:true；槽位释放后以 resume 形态派发', async () => {
    const f = makeChat();
    const p = await pauseTurn(f, 'c-busy');
    f.h.rt.approvals.approve(p.requestId, 'human');
    const other = f.chat.accept('占位', { agentId: 'chat-a' });
    expect(codeOf(() => f.chat.resume(p.taskId))).toBe('portal_busy');

    const queued = f.chat.resume(p.taskId, { onBusy: 'enqueue' });
    expect(queued).toEqual({ ok: true, taskId: p.taskId, queued: true });
    expect(f.chat.queuedTaskIds()).toEqual([p.taskId]);

    setStatus(f.h.rt, other.taskId, 'succeeded');
    f.fake.children[0].emit('exit', 0, null);
    expect(f.fake.calls[1]).toMatchObject({ taskId: p.taskId, opts: { resume: true, resumedBy: 'manual-resume' } });
    expect(f.chat.slotState()).toMatchObject({ taskId: p.taskId, mode: 'executing' });
  });

  it('幂等：已在队列的回合再次 resume 不重复入队、返回 queued:true；已 Running 的回合 → turn_not_resumable', async () => {
    const f = makeChat();
    const p = await pauseTurn(f, 'c-idem');
    f.h.rt.approvals.approve(p.requestId, 'human');
    f.chat.accept('占位', { agentId: 'chat-a' });
    f.chat.resume(p.taskId, { onBusy: 'enqueue' });
    expect(f.chat.resume(p.taskId, { onBusy: 'enqueue' })).toEqual({ ok: true, taskId: p.taskId, queued: true });
    expect(f.chat.queuedTaskIds()).toEqual([p.taskId]); // 队列中仅一条

    setStatus(f.h.rt, p.taskId, 'running');
    expect(codeOf(() => f.chat.resume(p.taskId))).toBe('turn_not_resumable');
  });
});

// ---------- 续跑形态 spawn 失败 ----------

describe('WP8-1B 续跑形态 spawn 失败：保持 Paused、不 internal_cleanup、结构化错误', () => {
  it('spawnRun 同步抛错 → resume() 抛 ChatError(internal_error) 且 message 注明回合保持待续跑；任务 Paused、无 task_cancelled、槽位与队列为空；恢复后可重试', async () => {
    const f = makeChat();
    const p = await pauseTurn(f, 'c-sync');
    f.h.rt.approvals.approve(p.requestId, 'human');
    const ok = f.fake.spawnRun;
    (f.chat as unknown as { deps: ChatServiceDeps }).deps.spawnRun = (taskId, by, opts) => {
      if (opts.resume) throw new Error('EACCES: open log');
      return ok(taskId, by, opts);
    };

    let caught: unknown;
    try {
      f.chat.resume(p.taskId);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ChatError);
    expect((caught as ChatError).code).toBe('internal_error');
    expect((caught as ChatError).message).toContain('续跑子进程未能启动，回合保持待续跑');
    expect(f.h.rt.tasks.getTask(p.taskId).status).toBe('paused');
    expect(f.h.rt.trace.readEvents(p.taskId).some((e) => e.eventType === 'task_cancelled')).toBe(false);
    expect(f.chat.slotState()).toBeNull();
    expect(f.chat.queuedTaskIds()).toEqual([]);

    (f.chat as unknown as { deps: ChatServiceDeps }).deps.spawnRun = ok;
    expect(f.chat.resume(p.taskId).queued).toBe(false); // 用户可重试
  });

  it('排队中的续跑回合轮到时 spawnRun 抛错（发生在 exit 回调内）：异常不逃出、保持 Paused、不入队、槽位释放、留痕同口径', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const f = makeChat();
    const p = await pauseTurn(f, 'c-cb');
    f.h.rt.approvals.approve(p.requestId, 'human');
    const other = f.chat.accept('占位', { agentId: 'chat-a' });
    f.chat.resume(p.taskId, { onBusy: 'enqueue' });
    const ok = f.fake.spawnRun;
    (f.chat as unknown as { deps: ChatServiceDeps }).deps.spawnRun = (taskId, by, opts) => {
      if (opts.resume) throw new Error('ENOSPC: no space left on device');
      return ok(taskId, by, opts);
    };
    setStatus(f.h.rt, other.taskId, 'succeeded');

    expect(() => f.fake.children[0].emit('exit', 0, null)).not.toThrow();

    expect(f.h.rt.tasks.getTask(p.taskId).status).toBe('paused');
    expect(f.h.rt.trace.readEvents(p.taskId).some((e) => e.eventType === 'task_cancelled')).toBe(false);
    expect(f.chat.queuedTaskIds()).toEqual([]);
    expect(f.chat.slotState()).toBeNull();
    expect(warn.mock.calls.some((c) => String(c[0]).includes(p.taskId) && String(c[0]).includes('续跑子进程未能启动，回合保持待续跑'))).toBe(true);
  });

  it('子进程 error 事件（续跑形态）→ 保持 Paused、清槽位、不入队、不 internal_cleanup，留痕同口径', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const f = makeChat();
    const p = await pauseTurn(f, 'c-err');
    f.h.rt.approvals.approve(p.requestId, 'human');
    f.chat.resume(p.taskId);

    f.fake.children[0].emit('error', new Error('spawn ENOENT'));

    expect(f.h.rt.tasks.getTask(p.taskId).status).toBe('paused');
    expect(f.h.rt.trace.readEvents(p.taskId).some((e) => e.eventType === 'task_cancelled')).toBe(false);
    expect(f.chat.slotState()).toBeNull();
    expect(f.chat.queuedTaskIds()).toEqual([]);
    expect(warn.mock.calls.some((c) => String(c[0]).includes('续跑子进程未能启动，回合保持待续跑'))).toBe(true);
  });
});

// ---------- attempts 表清理 / created 回合 / 空会话清理 ----------

describe('WP8-1B attempts 表清理与 created 回合对账', () => {
  it('回合正常收尾（终态 / Paused 释放槽位）时删除 attempts 条目；早夭重试期间保留', () => {
    const f = makeChat();
    const attempts = () => (f.chat as unknown as { attempts: Map<string, number> }).attempts;
    const a = f.chat.accept('一', { agentId: 'chat-a' });
    expect(attempts().size).toBe(1);
    f.fake.children[0].emit('exit', 1, null); // 启动阶段早夭：条目保留供上限计数
    expect(attempts().size).toBe(1);
    setStatus(f.h.rt, a.taskId, 'succeeded');
    f.fake.children[1].emit('exit', 0, null);
    expect(attempts().size).toBe(0);

    const b = f.chat.accept('二', { conversationId: a.conversationId });
    setStatus(f.h.rt, b.taskId, 'paused');
    f.fake.children[2].emit('exit', 3, null);
    expect(attempts().size).toBe(0);
  });

  it('created 回合：boot 对账视同 Queued 入队（报告含之）；dispatch 仅派发 Queued / Paused，created 回合出队跳过（不 spawn）', () => {
    const f = makeChat();
    const taskId = f.h.rt.tasks.createTask('chat-a', { conversationId: 'c-created', turnNo: 1, historyBlock: '', message: 'm' }, 't');
    dbOf(f.h.rt).prepare("UPDATE task_record SET status = 'created' WHERE taskId = ?").run(taskId);
    f.h.rt.conversations.createConversation('chat-a', { conversationId: 'c-created' });
    f.h.rt.conversations.appendTurn('c-created', 1, taskId, 'm');

    const report = f.chat.reconcileOnBoot();

    expect(report.queuedTaskIds).toEqual([taskId]);
    expect(report.slotTaskId).toBeNull();
    expect(f.fake.calls).toHaveLength(0); // 出队跳过：子 CLI 仅接受 Queued；created 回合经生产写路径不可达，纵深分支留痕（TASK-439，见 wp8-task439-created-turn.test.ts）
    expect(f.chat.queuedTaskIds()).toEqual([]);
  });
});

describe('WP8-1B 受理落库失败的空会话清理 + ConversationManager 分页 / 删除', () => {
  it('本次新建的会话在 appendTurn 失败后一并删除（任务内部清理 + 会话行无残留）；既有会话（有回合）不删', () => {
    const f = makeChat();
    vi.spyOn(f.h.rt.conversations, 'appendTurn').mockImplementation(() => { throw new Error('disk full'); });
    expect(() => f.chat.accept('一', { agentId: 'chat-a' })).toThrow('disk full');
    expect(dbOf(f.h.rt).prepare('SELECT COUNT(*) AS c FROM conversation').get()).toEqual({ c: 0 });

    const g = makeChat();
    const first = g.chat.accept('一', { agentId: 'chat-a' });
    vi.spyOn(g.h.rt.conversations, 'appendTurn').mockImplementation(() => { throw new Error('disk full'); });
    expect(() => g.chat.accept('二', { conversationId: first.conversationId })).toThrow('disk full');
    expect(g.h.rt.conversations.getConversation(first.conversationId)).not.toBeNull();
  });

  it('空会话清理自身失败（deleteConversation 抛）：留痕后仍向上抛原始错误', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const f = makeChat();
    vi.spyOn(f.h.rt.conversations, 'appendTurn').mockImplementation(() => { throw new Error('disk full'); });
    vi.spyOn(f.h.rt.conversations, 'deleteConversation').mockImplementation(() => { throw new Error('db closed'); });
    expect(() => f.chat.accept('一', { agentId: 'chat-a' })).toThrow('disk full');
    expect(warn.mock.calls.some((c) => String(c[0]).includes('db closed'))).toBe(true);
  });

  it('listConversations：缺省行为不变（全量、最近活跃在前）；{ limit, offset } 分页；countConversations 全库总数', () => {
    const { h, cm } = convHarness();
    for (let i = 1; i <= 5; i++) cm.createConversation('chat-a', { conversationId: `c-${i}` });
    const taskId = h.rt.tasks.createTask('chat-a', { message: 'm' }, 't');
    cm.appendTurn('c-3', 1, taskId, '有回合者最近活跃');

    expect(cm.listConversations().map((c) => c.conversationId)).toEqual(['c-3', 'c-5', 'c-4', 'c-2', 'c-1']);
    expect(cm.listConversations({ limit: 2 }).map((c) => c.conversationId)).toEqual(['c-3', 'c-5']);
    expect(cm.listConversations({ limit: 2, offset: 2 }).map((c) => c.conversationId)).toEqual(['c-4', 'c-2']);
    expect(cm.listConversations({ offset: 4 }).map((c) => c.conversationId)).toEqual(['c-1']);
    expect(cm.listConversations({ limit: 50, offset: 50 })).toEqual([]);
    expect(cm.countConversations()).toBe(5);
  });

  it('deleteConversation：仅限尚无回合的会话——空会话删除返回 true 且行消失；有回合返回 false 不删；不存在返回 false', () => {
    const { h, cm } = convHarness();
    cm.createConversation('chat-a', { conversationId: 'c-empty' });
    cm.createConversation('chat-a', { conversationId: 'c-full' });
    const taskId = h.rt.tasks.createTask('chat-a', { message: 'm' }, 't');
    cm.appendTurn('c-full', 1, taskId, 'm');

    expect(cm.deleteConversation('c-empty')).toBe(true);
    expect(cm.getConversation('c-empty')).toBeNull();
    expect(cm.deleteConversation('c-full')).toBe(false);
    expect(cm.getConversation('c-full')).not.toBeNull();
    expect(cm.deleteConversation('no-such')).toBe(false);
    expect(() => cm.appendTurn('c-empty', 1, taskId, 'x')).toThrow(ConversationError);
  });
});

// ---------- cli.ts 接线源契约（cli.ts 不在覆盖率口径内，沿 8-1a 源契约先例） ----------

describe('WP8-1B cli.ts 接线源契约', () => {
  const src = readFileSync('src/cli.ts', 'utf8');

  it('门户把同一 ChatService 实例注入 startPortalServer（HTTP / SSE 薄层接入同一实例）', () => {
    const listen = src.indexOf('startPortalServer(rt, {');
    const inject = src.indexOf('chat,', listen);
    expect(inject).toBeGreaterThan(listen);
    expect(inject).toBeLessThan(src.indexOf('});', listen));
  });

  it('approval approve 默认（前台 spawn）形态对回合任务拒绝并提示；--detach 不受影响', () => {
    const detach = src.indexOf("rest.includes('--detach')");
    const guard = src.indexOf('turnOfTask(taskId)');
    const hint = src.indexOf('回合任务请在门户对话页续跑');
    expect(guard).toBeGreaterThan(detach); // 守卫位于 --detach 分支之后（detach 不受影响）
    expect(hint).toBeGreaterThan(guard);
    expect(hint).toBeLessThan(src.indexOf('buildResumeSpawnArgs(taskId, \'approve-spawn\'', detach)); // 先拒绝再 spawn
    expect(src.slice(hint, hint + 200)).toMatch(/process\.exitCode = 2/); // exit ≠ 0
  });
});
