import { describe, it, expect, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import type Database from 'better-sqlite3';
import { Runtime } from '../src/runtime.js';
import { ChatService } from '../src/portal/chatService.js';
import type { ChatServiceDeps, SpawnRunFn } from '../src/portal/chatService.js';
import { makeHarness, registerAndRelease, sampleSpec } from './helpers.js';

// TASK-439（TASK-428 范围外发现 1）：created 回合对账后不派发。
// 可达性结论（探针实证，归档 wp8x-task-439/probe-reach.json）：「created 回合」（conversation_turn 行 ∧ 其任务状态 = created）
// 经生产写路径不可达——回合行只在 ChatService.accept 内、createTask 返回之后写入（appendTurn），而 createTask 返回前已完成
// Created→Queued 迁移；进程在「落库后、派发前」中断留下的是 Queued 回合，由 boot 对账重新入队并派发。
// 故本批按 issue「处置」第 1 条收口：保留纵深分支，不再静默——出队跳过时留痕；状态不改（created 不可取消，不走 internal_cleanup）。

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

interface FakeChild extends EventEmitter { pid: number }

function makeChat(): { rt: Runtime; chat: ChatService; spawnCalls: string[]; children: FakeChild[] } {
  const h = makeHarness();
  registerAndRelease(h.rt, sampleSpec({
    agentId: 'chat-a',
    inputContract: CHAT_CONTRACT,
    outputContract: { type: 'object', properties: { reply: { type: 'string', minLength: 1, maxLength: 5000 } }, required: ['reply'], additionalProperties: false },
  }));
  const spawnCalls: string[] = [];
  const children: FakeChild[] = [];
  const spawnRun: SpawnRunFn = (taskId) => {
    const child = Object.assign(new EventEmitter(), { pid: 4100 + spawnCalls.length }) as FakeChild;
    spawnCalls.push(taskId);
    children.push(child);
    return { pid: child.pid, logFile: `chat-${taskId}.log`, child: child as unknown as ChildProcess };
  };
  const chat = new ChatService({ rt: h.rt, by: 'portal', spawnRun, observeMs: 10 } satisfies ChatServiceDeps);
  return { rt: h.rt, chat, spawnCalls, children };
}

function dbOf(rt: Runtime): Database.Database {
  return (rt as unknown as { db: Database.Database }).db;
}

/** 直写库构造 created 回合——生产写路径不可达（见文件头），仅测试可达 */
function createdTurn(rt: Runtime, conversationId: string): string {
  const taskId = rt.tasks.createTask('chat-a', { conversationId, turnNo: 1, historyBlock: '', message: 'm' }, 't');
  dbOf(rt).prepare("UPDATE task_record SET status = 'created' WHERE taskId = ?").run(taskId);
  rt.conversations.createConversation('chat-a', { conversationId });
  rt.conversations.appendTurn(conversationId, 1, taskId, 'm');
  return taskId;
}

const liveChats: ChatService[] = [];
afterEach(() => {
  for (const chat of liveChats.splice(0)) chat.close();
  vi.restoreAllMocks();
});

describe('TASK-439 created 回合经 recover 与 boot 对账后的状态与日志', () => {
  it('StateManager.recover 不迁移 created（崩溃标记仅 Running）；boot 对账识别入队后出队跳过：不 spawn、状态保持 created、留痕日志含 taskId', () => {
    const f = makeChat();
    liveChats.push(f.chat);
    const taskId = createdTurn(f.rt, 'c-created');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const report = f.rt.startup('portal'); // = StateManager.recover（门户 boot 的自动恢复路径）

    expect(report.crashMarkedTasks).toEqual([]);
    expect(report.reconciledTasks).toEqual([]); // task_created / contract_checked 已入索引，水位一致
    expect(f.rt.tasks.getTask(taskId).status).toBe('created');

    const reconciled = f.chat.reconcileOnBoot();

    expect(reconciled.queuedTaskIds).toEqual([taskId]); // 对账识别到它（与 Queued 回合同列入队）
    expect(f.spawnCalls).toEqual([]); // 出队跳过：子 CLI 仅接受 Queued
    expect(f.chat.queuedTaskIds()).toEqual([]);
    expect(f.chat.slotState()).toBeNull();
    expect(f.rt.tasks.getTask(taskId).status).toBe('created'); // 状态不改、不终局化
    expect(f.rt.conversations.turnsOf('c-created').map((t) => t.executorPid)).toEqual([null]);
    expect(warn.mock.calls.some((c) => String(c[0]).includes(taskId) && String(c[0]).includes('created'))).toBe(true); // 不静默
    expect(f.rt.trace.readEvents(taskId).some((e) => e.eventType === 'task_cancelled')).toBe(false); // 不走 internal_cleanup
  });

  it('重复 boot 对账幂等：再次识别入队、再次跳过、仍不 spawn', () => {
    const f = makeChat();
    liveChats.push(f.chat);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const taskId = createdTurn(f.rt, 'c-created');

    f.chat.reconcileOnBoot();
    const again = f.chat.reconcileOnBoot();

    expect(again.queuedTaskIds).toEqual([taskId]);
    expect(f.spawnCalls).toEqual([]);
    expect(f.rt.tasks.getTask(taskId).status).toBe('created');
  });

  it('对照（可达形态）：「落库后、派发前中断」留下的 Queued 回合（executorPid 为空）经 recover 后由 boot 对账重新派发', () => {
    const f = makeChat();
    liveChats.push(f.chat);
    const taskId = f.rt.tasks.createTask('chat-a', { conversationId: 'c-q', turnNo: 1, historyBlock: '', message: 'm' }, 'portal');
    f.rt.conversations.createConversation('chat-a', { conversationId: 'c-q' });
    f.rt.conversations.appendTurn('c-q', 1, taskId, 'm'); // 中断点：appendTurn 已提交，尚未入队 / spawn

    f.rt.startup('portal');
    const reconciled = f.chat.reconcileOnBoot();

    expect(reconciled.queuedTaskIds).toEqual([taskId]);
    expect(f.spawnCalls).toEqual([taskId]);
    expect(f.chat.slotState()?.mode).toBe('executing');
  });

  it('其它出队跳过形态（排队中被取消）不留 created 留痕', () => {
    const f = makeChat();
    liveChats.push(f.chat);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const first = f.chat.accept('一', { agentId: 'chat-a' });
    const doomed = f.chat.accept('二', { conversationId: first.conversationId });
    f.rt.tasks.cancel(doomed.taskId, 'human');
    dbOf(f.rt).prepare("UPDATE task_record SET status = 'succeeded' WHERE taskId = ?").run(first.taskId);
    f.children[0].emit('exit', 0, null);

    expect(f.spawnCalls).toEqual([first.taskId]);
    expect(warn.mock.calls.some((c) => String(c[0]).includes('created'))).toBe(false);
  });
});

describe('TASK-439 可达性结论的源契约（结论随代码演进保持成立的前提）', () => {
  it('回合行的唯一写入点 appendTurn 在 accept 内位于 createTask 之后；createTask 返回前已完成 Created→Queued 迁移', () => {
    const service = readFileSync('src/portal/chatService.ts', 'utf8');
    const conversation = readFileSync('src/modules/conversation.ts', 'utf8');
    const manager = readFileSync('src/modules/taskManager.ts', 'utf8');

    expect(conversation.match(/INSERT INTO conversation_turn/g)).toHaveLength(1);
    expect(conversation.indexOf('INSERT INTO conversation_turn')).toBeGreaterThan(conversation.indexOf('appendTurn('));
    const acceptBody = service.slice(service.indexOf('  accept('), service.indexOf('  resume('));
    expect(acceptBody.match(/appendTurn\(/g)).toHaveLength(1);
    expect(acceptBody.indexOf('appendTurn(')).toBeGreaterThan(acceptBody.indexOf('createTask('));

    const createBody = manager.slice(manager.indexOf('  createTask('), manager.indexOf('  async runTask('));
    expect(createBody).toContain("'created'"); // 落库初态
    const migrate = createBody.indexOf("transition(taskId, 'queued')");
    expect(migrate).toBeGreaterThan(createBody.indexOf('INSERT INTO task_record'));
    expect(migrate).toBeLessThan(createBody.indexOf('return taskId;'));
  });

  it('任务状态无回写 created 的路径：task_record 的状态写入点中含 created 字面量的仅两处 INSERT 初态', () => {
    const files = ['src/modules/taskManager.ts', 'src/modules/stateManager.ts', 'src/runtime/delegation.ts', 'src/modules/approval.ts'] as const;
    const literals = files.flatMap((file) => readFileSync(file, 'utf8').split('\n').filter((line) => /'created'/.test(line)));
    expect(literals).toHaveLength(2);
    for (const line of literals) expect(line).toMatch(/VALUES \(\?,\?,\?,\?,\?,'created'/);
  });
});
