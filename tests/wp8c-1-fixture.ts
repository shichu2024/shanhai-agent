import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import type Database from 'better-sqlite3';
import { Runtime } from '../src/runtime.js';
import { ChatService, type ChatServiceDeps } from '../src/portal/chatService.js';
import { ProviderError } from '../src/providers/types.js';
import type { RiskLevel } from '../src/types.js';
import { expect } from 'vitest';
import { makeHarness, registerAndRelease, sampleSpec } from './helpers.js';

// 第八阶段批次 8C-1（设计 V0.4 §6 / §7；TASK-473）：互谈编排用例基座——主持人 chat-m、参与者 chat-a / chat-b，
// 会话 c1（主 Agent chat-m，参与者 chat-a、chat-b）。执行进程用假 spawnRun 代替；「进程退出」= 对对应假子进程 emit('exit')。

export const CHAT_INPUT = {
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
export const CHAT_OUTPUT = { type: 'object', properties: { reply: { type: 'string', minLength: 1, maxLength: 5000 } }, required: ['reply'], additionalProperties: false };

export const chatSpec = (
  agentId: string,
  tools: DiscTool[] = [{ toolId: 'docs-list', riskLevel: 'L0' }],
  extraTop: Record<string, unknown> = {},
): Record<string, unknown> => sampleSpec({ agentId, inputContract: CHAT_INPUT, outputContract: CHAT_OUTPUT, tools, extraTop });

/** 登记用工具声明（controlledFields 仅 L2 注册准入需要，如 { paramRanges: {} }） */
export interface DiscTool {
  toolId: string;
  riskLevel: RiskLevel;
  controlledFields?: Record<string, unknown>;
}

export interface FakeChild extends EventEmitter {
  pid: number;
  taskId: string;
}

export interface DiscFixture {
  h: ReturnType<typeof makeHarness>;
  chat: ChatService;
  deps: ChatServiceDeps;
  calls: { taskId: string; by: string; opts: unknown }[];
  children: FakeChild[];
  clock: { t: number };
}

export const DISCUSSION_AGENT_IDS = ['chat-m', 'chat-a', 'chat-b'] as const;

/** 登记 chat-m / chat-a / chat-b（默认只声明 L0 docs-list；toolsOf 里尚未登记的工具按给定等级先登记）并建会话 c1；
 *  extraTopOf 按 Agent 追加 Spec 顶层字段（如 approvalPolicy） */
export function makeDisc(
  toolsOf: Partial<Record<(typeof DISCUSSION_AGENT_IDS)[number], DiscTool[]>> = {},
  extraTopOf: Partial<Record<(typeof DISCUSSION_AGENT_IDS)[number], Record<string, unknown>>> = {},
): DiscFixture {
  const h = makeHarness();
  for (const agentId of DISCUSSION_AGENT_IDS) {
    const tools = toolsOf[agentId] ?? [{ toolId: 'docs-list', riskLevel: 'L0' }];
    for (const t of tools) {
      if (h.rt.registry.getTool(t.toolId) === null) {
        h.rt.registry.registerTool(
          { toolId: t.toolId, name: t.toolId, kind: 'builtin', riskLevel: t.riskLevel, implVersion: '0.1.0', paramSchema: '{}', controlledFieldsSchema: null, status: 'active' },
          'test',
        );
      }
    }
    registerAndRelease(h.rt, chatSpec(agentId, tools, extraTopOf[agentId]));
  }
  const cm = h.rt.conversations;
  cm.createConversation('chat-m', { conversationId: 'c1', title: '互谈' });
  cm.addParticipant('c1', 'chat-a');
  cm.addParticipant('c1', 'chat-b');
  const calls: DiscFixture['calls'] = [];
  const children: FakeChild[] = [];
  const clock = { t: Date.parse('2026-12-23T00:00:00Z') };
  const spawnRun = (taskId: string, by: string, opts: unknown): { pid: number; logFile: string; child: ChildProcess } => {
    const child = Object.assign(new EventEmitter(), { pid: 4100 + calls.length, taskId }) as FakeChild;
    calls.push({ taskId, by, opts });
    children.push(child);
    return { pid: child.pid, logFile: `chat-${taskId}.log`, child: child as unknown as ChildProcess };
  };
  const deps: ChatServiceDeps = { rt: h.rt, by: 'portal', spawnRun, now: () => clock.t, observeMs: 10 };
  const chat = new ChatService(deps);
  return { h, chat, deps, calls, children, clock };
}

/** 模拟门户重启：同一库、同一 spawnRun / 时钟上的全新 ChatService（原实例的内存槽位与队列丢弃） */
export function rebuild(f: DiscFixture): ChatService {
  f.chat.close();
  return new ChatService(f.deps);
}

/** 对话回合行 / 互谈发言行 / 任务行的计数（校验「零副作用」） */
export function countsOf(f: DiscFixture): { tasks: number; turns: number; discussions: number; discussionTurns: number } {
  const db = dbOf(f.h.rt);
  const n = (table: string): number => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
  return { tasks: n('task_record'), turns: n('conversation_turn'), discussions: n('discussion'), discussionTurns: n('discussion_turn') };
}

export function dbOf(rt: Runtime): Database.Database {
  return (rt as unknown as { db: Database.Database }).db;
}

export function discussionRow(f: DiscFixture, discussionId: string): Record<string, unknown> {
  return dbOf(f.h.rt).prepare('SELECT * FROM discussion WHERE discussionId = ?').get(discussionId) as Record<string, unknown>;
}

export function setStatus(rt: Runtime, taskId: string, status: string, extra: Record<string, unknown> = {}): void {
  const keys = Object.keys(extra);
  const sets = keys.map((k) => `${k} = ?`).join(', ');
  dbOf(rt)
    .prepare(`UPDATE task_record SET status = ?${sets ? `, ${sets}` : ''} WHERE taskId = ?`)
    .run(status, ...keys.map((k) => extra[k]), taskId);
}

export function inputOf(f: DiscFixture, taskId: string): { conversationId: string; turnNo: number; historyBlock: string; message: string } {
  // task_record.input 以 JSON 字符串落库（执行循环同为 JSON.parse 后使用）
  return JSON.parse(f.h.rt.tasks.getTask(taskId).input) as { conversationId: string; turnNo: number; historyBlock: string; message: string };
}

/** 真实执行循环把任务驱动到成功（输出 { reply }） */
export async function succeed(f: DiscFixture, taskId: string, reply: string): Promise<void> {
  f.h.provider.enqueue({ kind: 'text', text: JSON.stringify({ reply }) });
  expect((await f.h.rt.tasks.runTask(taskId)).status).toBe('succeeded');
}

/** 真实执行循环把任务驱动到失败（提供方错误 → Model/provider_error） */
export async function fail(f: DiscFixture, taskId: string): Promise<void> {
  f.h.provider.enqueue({ kind: 'error', error: new ProviderError('boom', 'http_500', false) });
  expect((await f.h.rt.tasks.runTask(taskId)).status).toBe('failed');
}

export function childOf(f: DiscFixture, taskId: string): FakeChild {
  // 续跑会为同一 taskId 再拉起一个假子进程 → 取最后一个（在槽位内的那个；旧子进程的监听器持有旧槽位，再 emit 不会生效）
  const child = f.children.findLast((c) => c.taskId === taskId);
  if (child === undefined) throw new Error(`未找到任务 ${taskId} 的假子进程`);
  return child;
}

/** 执行进程退出（触发槽位释放 → 终态钩子） */
export function exitChild(f: DiscFixture, taskId: string): void {
  childOf(f, taskId).emit('exit', 0, null);
}

export const startBody = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({ topic: '评审发布方案', participants: ['chat-a', 'chat-b'], ...extra });

/** 发起互谈并返回开场任务 */
export function startOpening(f: DiscFixture, body: Record<string, unknown> = startBody()): { discussionId: string; turnId: string; taskId: string } {
  return f.chat.discussions.start('c1', body);
}
