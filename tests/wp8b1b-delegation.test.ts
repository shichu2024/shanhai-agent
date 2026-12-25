import { describe, it, expect, afterEach, vi } from 'vitest';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { appendFileSync, writeFileSync } from 'node:fs';
import type Database from 'better-sqlite3';
import type { TraceEnvelope } from '../src/modules/traceRecorder.js';
import type { TraceEventType } from '../src/types.js';
import type { Runtime } from '../src/runtime.js';
import { CHAT_STREAM_READ_MAX_BYTES, readTraceTail } from '../src/portal/chatStream.js';
import { CHAT_CHILD_REPLY_MAX_CHARS } from '../src/portal/childReply.js';
import {
  childReplyOf,
  delegatedChildIds,
  delegationProjection,
  replyTextOf,
} from '../src/portal/chatDelegation.js';
import { startPortalServer, stopPortalServer, type PortalHandle } from '../src/portal/server.js';
import { ChatService, type ChatServiceDeps } from '../src/portal/chatService.js';
import { makeHarness, makeTempDir, registerAndRelease, sampleSpec } from './helpers.js';

// 第八阶段批次 8B-1b（设计 V0.3 §12.4；TASK-454）：委托投影（只读）+ 端点接线。
//   回合的 delegation 由根任务 Trace 的 task_delegated 事件派生：childTaskIds（出现顺序、去重）+ children[]
//   （taskId / agentId / agentName / status / terminalFailureClass / cancelReason / reply / replyTruncated / approval）；
//   子任务回答 = 子 Trace 最后一条 task_succeeded 的 output（与根回合同口径：字符串或 {reply}），
//   读取只看文件尾窗（单窗 = 推流单拍上限），不整读；回答超上限截断并标 replyTruncated。
//   推流端点接入多 Trace 尾读聚合：子任务帧（信封 taskId = 子任务）先于 done 发出。

// 尾读实现可注入失败（stat 成功后文件打不开的竞态——真实文件系统上无法稳定构造），其余用例走真实实现
vi.mock('../src/portal/chatStream.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/portal/chatStream.js')>();
  return { ...actual, readTraceTail: vi.fn(actual.readTraceTail) };
});

let seq = 0;
function ev(taskId: string, eventType: TraceEventType, extra: Record<string, unknown> = {}): TraceEnvelope {
  seq += 1;
  return {
    eventId: `e-${seq}`, timestamp: '2026-12-19T00:00:00.000000000Z', traceId: taskId, taskId,
    agentId: taskId === 'root-1' ? 'chat-main' : 'chat-worker', agentVersionId: 'v', specContentHash: 'h', eventType, callNo: 0, callKind: null, attemptNo: 0, ...extra,
  };
}
const line = (e: TraceEnvelope) => `${JSON.stringify(e)}\n`;

afterEach(() => {
  vi.restoreAllMocks();
});

// ---------- 纯函数 ----------

describe('WP8B-1B chatDelegation：task_delegated 派生子任务清单', () => {
  it('delegatedChildIds：按出现顺序、去重；载荷非法（缺 / 非字符串 / 含路径字符 / 超长）与其它事件不计', () => {
    const events = [
      ev('root-1', 'task_created'),
      ev('root-1', 'task_delegated', { childTaskId: 'k-2' }),
      ev('root-1', 'task_delegation_completed', { childTaskId: 'k-2', status: 'succeeded' }),
      ev('root-1', 'task_delegated', { childTaskId: 'k-1' }),
      ev('root-1', 'task_delegated', { childTaskId: 'k-2' }), // 重复声明
      ev('root-1', 'task_delegated', { note: '缺 childTaskId' }),
      ev('root-1', 'task_delegated', { childTaskId: 7 }),
      ev('root-1', 'task_delegated', { childTaskId: '../x' }),
      ev('root-1', 'task_delegated', { childTaskId: 'z'.repeat(100) }),
    ];
    expect(delegatedChildIds(events)).toEqual(['k-2', 'k-1']);
    expect(delegatedChildIds([])).toEqual([]);
    expect(delegatedChildIds([ev('root-1', 'task_succeeded', { output: { reply: 'x'.repeat(100) } })])).toEqual([]);
  });

  it('replyTextOf：与根回合同口径——字符串原样；{reply} 取 reply；其它值 JSON 序列化', () => {
    expect(replyTextOf('直接字符串')).toBe('直接字符串');
    expect(replyTextOf({ reply: '对象里的回答' })).toBe('对象里的回答');
    expect(replyTextOf({ reply: 42 })).toBe('{"reply":42}');
    expect(replyTextOf(undefined)).toBe('');
    expect(replyTextOf(null)).toBe('null');
  });
});

describe('WP8B-1B chatDelegation：子任务回答自 Trace 尾窗读取（不整读）', () => {
  it('文件不存在 / 空 / 无 task_succeeded → reply=null；有 → 最后一条 task_succeeded 的 output', () => {
    const dir = makeTempDir('reply');
    expect(childReplyOf(`${dir}/none.jsonl`)).toEqual({ reply: null, replyTruncated: false });

    const file = `${dir}/k.jsonl`;
    writeFileSync(file, '');
    expect(childReplyOf(file)).toEqual({ reply: null, replyTruncated: false });
    writeFileSync(file, line(ev('k', 'task_created')) + line(ev('k', 'task_failed', { failureClass: 'Model(Timeout)' })));
    expect(childReplyOf(file)).toEqual({ reply: null, replyTruncated: false });

    appendFileSync(file, line(ev('k', 'task_succeeded', { output: { reply: '第一次' } })) + line(ev('k', 'task_succeeded', { output: { reply: '最后一次' } })));
    expect(childReplyOf(file)).toEqual({ reply: '最后一次', replyTruncated: false });
  });

  it('文件存在且非空，但尾读失败（stat 后被打不开）→ reply=null，不抛', () => {
    const file = `${makeTempDir('reply-race')}/k.jsonl`;
    writeFileSync(file, line(ev('k', 'task_succeeded', { output: { reply: '读到才算' } })));
    vi.mocked(readTraceTail).mockReturnValueOnce(null);
    expect(childReplyOf(file)).toEqual({ reply: null, replyTruncated: false });
    expect(childReplyOf(file)).toEqual({ reply: '读到才算', replyTruncated: false }); // 仅一次注入失败，其余读照常
  });

  it('大文件：只看尾窗——早于尾窗的 task_succeeded 不取；尾窗内首行残片不影响', () => {
    const dir = makeTempDir('reply-big');
    const file = `${dir}/big.jsonl`;
    // 一条超过单拍上限的早先行（把「第一次」推出尾窗），其后才是末尾的成功事件
    const head = line(ev('k', 'tool_call_executed', { resultPreview: 'x'.repeat(CHAT_STREAM_READ_MAX_BYTES + 4096) }))
      + line(ev('k', 'task_succeeded', { output: { reply: '早先的成功' } }));
    writeFileSync(file, head + line(ev('k', 'task_succeeded', { output: { reply: '尾窗的成功' } })));
    expect(childReplyOf(file)).toEqual({ reply: '尾窗的成功', replyTruncated: false });
  });

  it('末行本身超过尾窗（无法在尾窗内解析）→ reply=null（不整读、不抛）；回答超上限 → 截断并标 replyTruncated', () => {
    const dir = makeTempDir('reply-cap');
    const huge = `${dir}/huge.jsonl`;
    writeFileSync(huge, line(ev('k', 'task_succeeded', { output: { reply: 'y'.repeat(CHAT_STREAM_READ_MAX_BYTES * 2) } })));
    expect(childReplyOf(huge)).toEqual({ reply: null, replyTruncated: false });

    const long = `${dir}/long.jsonl`;
    const reply = '长'.repeat(CHAT_CHILD_REPLY_MAX_CHARS + 500);
    writeFileSync(long, line(ev('k', 'task_succeeded', { output: { reply } })));
    const got = childReplyOf(long);
    expect(got.replyTruncated).toBe(true);
    expect(got.reply).toHaveLength(CHAT_CHILD_REPLY_MAX_CHARS);
    expect(CHAT_CHILD_REPLY_MAX_CHARS).toBe(4000);
  });
});

describe('WP8B-1B chatDelegation：delegationProjection', () => {
  interface Deps { getTask: (id: string) => Record<string, unknown> | null; latestApproval: (id: string) => unknown; childTraceFile: (id: string) => string; nameOf: (agentId: string) => string }
  function depsOf(over: Partial<Deps> & { dir?: string } = {}): Parameters<typeof delegationProjection>[0] {
    const dir = over.dir ?? makeTempDir('proj');
    const base: Deps = {
      getTask: () => null,
      latestApproval: () => null,
      childTraceFile: (id) => `${dir}/${id}.jsonl`,
      nameOf: (agentId) => `${agentId}·名`,
    };
    return { ...base, ...over } as unknown as Parameters<typeof delegationProjection>[0];
  }
  const row = (taskId: string, extra: Record<string, unknown> = {}) => ({ taskId, agentId: 'chat-worker', status: 'succeeded', terminalFailureClass: null, cancelReason: null, ...extra });

  it('根 Trace 无 task_delegated → null（未委托的回合投影不变）', () => {
    expect(delegationProjection(depsOf(), [ev('root-1', 'task_succeeded', { output: { reply: 'ok' } })])).toBeNull();
    expect(delegationProjection(depsOf(), [])).toBeNull();
  });

  it('有委托 → childTaskIds（去重保序）+ children[]：状态 / 失败类别 / 取消原因 / 署名 / 审批 / 回答', () => {
    const dir = makeTempDir('proj-full');
    writeFileSync(`${dir}/k-ok.jsonl`, line(ev('k-ok', 'task_succeeded', { output: { reply: '子任务回答' } })));
    writeFileSync(`${dir}/k-str.jsonl`, line(ev('k-str', 'task_succeeded', { output: '纯字符串回答' })));
    const approval = { requestId: 'apr-1', toolId: 'docs-read', decision: 'pending', decidedAt: null, timeoutAt: 't', callRef: 'c' };
    const got = delegationProjection(depsOf({
      dir,
      getTask: (id) => ({
        'k-ok': row('k-ok'), 'k-run': row('k-run', { status: 'paused' }),
        'k-fail': row('k-fail', { status: 'failed', terminalFailureClass: 'Tool(ExecutionFailed)' }),
        'k-cancel': row('k-cancel', { status: 'cancelled', cancelReason: 'user_cancel' }),
        'k-str': row('k-str'),
      })[id] ?? null,
      latestApproval: (id) => (id === 'k-run' ? approval : null),
    }), [
      ev('root-1', 'task_delegated', { childTaskId: 'k-ok' }), ev('root-1', 'task_delegated', { childTaskId: 'k-run' }), ev('root-1', 'task_delegated', { childTaskId: 'k-fail' }),
      ev('root-1', 'task_delegated', { childTaskId: 'k-cancel' }), ev('root-1', 'task_delegated', { childTaskId: 'k-str' }), ev('root-1', 'task_delegated', { childTaskId: 'k-ok' }),
    ]);
    const childBase = (taskId: string) => ({ taskId, agentId: 'chat-worker', agentName: 'chat-worker·名' });
    expect(got).toEqual({
      childTaskIds: ['k-ok', 'k-run', 'k-fail', 'k-cancel', 'k-str'],
      children: [
        { ...childBase('k-ok'), status: 'succeeded', terminalFailureClass: null, cancelReason: null, reply: '子任务回答', replyTruncated: false, approval: null, queued: false, resuming: false }, // 8B-2：子任务增 queued / resuming
        { ...childBase('k-run'), status: 'paused', terminalFailureClass: null, cancelReason: null, reply: null, replyTruncated: false, approval, queued: false, resuming: false },
        { ...childBase('k-fail'), status: 'failed', terminalFailureClass: 'Tool(ExecutionFailed)', cancelReason: null, reply: null, replyTruncated: false, approval: null, queued: false, resuming: false },
        { ...childBase('k-cancel'), status: 'cancelled', terminalFailureClass: null, cancelReason: 'user_cancel', reply: null, replyTruncated: false, approval: null, queued: false, resuming: false },
        { ...childBase('k-str'), status: 'succeeded', terminalFailureClass: null, cancelReason: null, reply: '纯字符串回答', replyTruncated: false, approval: null, queued: false, resuming: false },
      ],
    });
  });

  it('子任务行不存在（Trace 有声明但任务行缺失）→ 该子任务跳过并留痕，其余照常；子 Trace 读取异常 → 回答置空不抛', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const dir = makeTempDir('proj-edge');
    writeFileSync(`${dir}/k-a.jsonl`, '{坏行\n');
    const got = delegationProjection(depsOf({
      dir,
      getTask: (id) => (id === 'k-a' ? row('k-a') : null),
    }), [ev('root-1', 'task_delegated', { childTaskId: 'k-a' }), ev('root-1', 'task_delegated', { childTaskId: 'k-ghost' })]);
    expect(got?.childTaskIds).toEqual(['k-a', 'k-ghost']);
    expect(got?.children.map((c) => c.taskId)).toEqual(['k-a']);
    expect(got?.children[0].reply).toBeNull();
    expect(warn).toHaveBeenCalled();
  });
});

// ---------- 端点接线（真实 HTTP） ----------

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
const CHAT_OUTPUT = { type: 'object', properties: { reply: { type: 'string', minLength: 1, maxLength: 5000 } }, required: ['reply'], additionalProperties: false };
const chatSpec = (agentId: string, name: string) => sampleSpec({
  agentId, inputContract: CHAT_INPUT, outputContract: CHAT_OUTPUT, extraTop: { identity: { agentId, name, description: '对话演示', author: 'WP-8B' } },
});

function dbOf(rt: Runtime): Database.Database {
  return (rt as unknown as { db: Database.Database }).db;
}

const servers: PortalHandle[] = [];
const chats: ChatService[] = [];

afterEach(async () => {
  for (const s of servers.splice(0)) await stopPortalServer(s);
  for (const c of chats.splice(0)) c.close();
});

interface Fixture { h: ReturnType<typeof makeHarness>; port: number }

async function makePortal(): Promise<Fixture> {
  const h = makeHarness();
  registerAndRelease(h.rt, chatSpec('chat-main', '主助手'));
  registerAndRelease(h.rt, chatSpec('chat-worker', '工作助手'));
  let n = 0;
  const spawnRun: ChatServiceDeps['spawnRun'] = (taskId) => {
    const child = Object.assign(new EventEmitter(), { pid: 4100 + n++ });
    return { pid: child.pid, logFile: `chat-${taskId}.log`, child: child as unknown as ChildProcess };
  };
  const chat = new ChatService({ rt: h.rt, by: 'portal', spawnRun, observeMs: 10 });
  chats.push(chat);
  const handle = await startPortalServer(h.rt, { dataDir: makeTempDir('srv'), repoRoot: process.cwd(), host: '127.0.0.1', port: 0, token: TOKEN, chat });
  servers.push(handle);
  return { h, port: handle.port };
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

function openSse(port: number, pathName: string): { text: () => string; destroy: () => void } {
  const chunks: Buffer[] = [];
  const req = http.request({ host: '127.0.0.1', port, method: 'GET', path: pathName, headers: AUTH }, (res) => {
    res.on('data', (c: Buffer) => chunks.push(c));
  });
  req.on('error', () => undefined);
  req.end();
  return { text: () => Buffer.concat(chunks).toString('utf8'), destroy: () => req.destroy() };
}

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

/** 建一个子任务并置状态（投影输入形态）；succeeded 的由 mock 提供方真实跑出 Trace */
async function makeChild(f: Fixture, agentId: string, status: 'succeeded' | 'failed' | 'cancelled' | 'running', reply = '子任务回答'): Promise<string> {
  const taskId = f.h.rt.tasks.createTask(agentId, { message: `委托给 ${agentId}` }, 't');
  if (status === 'succeeded') {
    f.h.provider.enqueue({ kind: 'text', text: JSON.stringify({ reply }) });
    expect((await f.h.rt.tasks.runTask(taskId)).status).toBe('succeeded');
    return taskId;
  }
  const sets = ['status = ?'];
  const values: unknown[] = [status];
  if (status === 'failed') { sets.push('terminalFailureClass = ?'); values.push('Tool(ExecutionFailed)'); }
  if (status === 'cancelled') { sets.push('cancelReason = ?'); values.push('user_cancel'); }
  dbOf(f.h.rt).prepare(`UPDATE task_record SET ${sets.join(', ')} WHERE taskId = ?`).run(...values, taskId);
  return taskId;
}

/** 根回合：真实任务行 + 回合行；Trace 仅手工落 task_delegated（模拟委托运行时写出的父 Trace 交接事件） */
function makeRoot(f: Fixture, childIds: string[]): { conversationId: string; turnId: string; taskId: string } {
  const cm = f.h.rt.conversations;
  cm.createConversation('chat-main', { conversationId: 'c-deleg' });
  const taskId = f.h.rt.tasks.createTask('chat-main', { conversationId: 'c-deleg', turnNo: 1, historyBlock: '', message: '请委托工作助手处理' }, 't');
  const turn = cm.appendTurn('c-deleg', 1, taskId, '请委托工作助手处理');
  const base = { agentId: 'chat-main', agentVersionId: 'v1', specContentHash: 'h' };
  for (const childTaskId of childIds) {
    f.h.rt.trace.recordTaskEvent({ ...base, taskId }, 'task_delegated', { childTaskId, agentId: 'chat-worker', agentVersionId: 'v1', inputDigest: 'd', delegationDepth: 1, note: 'demo' });
  }
  return { conversationId: 'c-deleg', turnId: turn.turnId, taskId };
}

describe('WP8B-1B 端点接线：会话详情 delegation 与推流多 Trace', () => {
  it('详情：未委托回合 delegation=null；委托回合给出 childTaskIds + children[]（状态 / 失败类别 / 取消原因 / 署名 / 回答）', async () => {
    const f = await makePortal();
    const okChild = await makeChild(f, 'chat-worker', 'succeeded', '工作助手已完成');
    const failedChild = await makeChild(f, 'chat-worker', 'failed');
    const cancelledChild = await makeChild(f, 'chat-worker', 'cancelled');
    const root = makeRoot(f, [okChild, failedChild, cancelledChild]);

    const plain = f.h.rt.tasks.createTask('chat-main', { message: '普通回合' }, 't');
    f.h.rt.conversations.createConversation('chat-main', { conversationId: 'c-plain' });
    f.h.rt.conversations.appendTurn('c-plain', 1, plain, '普通回合');
    const plainTurn = JSON.parse((await get(f.port, '/api/chat/conversations/c-plain')).body).turns[0];
    expect(plainTurn.delegation).toBeNull();

    const turn = JSON.parse((await get(f.port, `/api/chat/conversations/${root.conversationId}`)).body).turns[0];
    expect(turn.delegation).toEqual({
      childTaskIds: [okChild, failedChild, cancelledChild],
      children: [
        { taskId: okChild, agentId: 'chat-worker', agentName: '工作助手', status: 'succeeded', terminalFailureClass: null, cancelReason: null, reply: '工作助手已完成', replyTruncated: false, approval: null, queued: false, resuming: false },
        { taskId: failedChild, agentId: 'chat-worker', agentName: '工作助手', status: 'failed', terminalFailureClass: 'Tool(ExecutionFailed)', cancelReason: null, reply: null, replyTruncated: false, approval: null, queued: false, resuming: false },
        { taskId: cancelledChild, agentId: 'chat-worker', agentName: '工作助手', status: 'cancelled', terminalFailureClass: null, cancelReason: 'user_cancel', reply: null, replyTruncated: false, approval: null, queued: false, resuming: false },
      ],
    });
    // 只读：投影不改变任务行
    expect(f.h.rt.tasks.getTask(failedChild).status).toBe('failed');
  });

  it('推流：根 Trace 的 task_delegated 之后，子任务帧（taskId = 子任务）先于 done 发出', async () => {
    const f = await makePortal();
    const okChild = await makeChild(f, 'chat-worker', 'succeeded', '子任务帧');
    const root = makeRoot(f, [okChild]);
    dbOf(f.h.rt).prepare("UPDATE task_record SET status = 'succeeded' WHERE taskId = ?").run(root.taskId);
    f.h.rt.trace.recordTaskEvent({ taskId: root.taskId, agentId: 'chat-main', agentVersionId: 'v1', specContentHash: 'h' }, 'task_succeeded', { output: { reply: '根回答' }, outputDigest: 'd' });
    const sse = openSse(f.port, `/api/chat/conversations/${root.conversationId}/turns/${root.turnId}/stream`);
    await waitUntil(() => sse.text().includes('event: done'), 'done');
    sse.destroy();
    const frames = sse.text().split('\n\n').filter((x) => x.startsWith('event: trace'));
    const parsed = frames.map((x) => JSON.parse(x.split('\n')[1].replace(/^data: /, '')) as { taskId: string; eventType: string });
    // 根帧在前（createTask 自带 task_created / contract_checked / task_queued → 手工 task_delegated → task_succeeded），其后全部为子任务帧，taskId = 子任务
    const rootTypes = parsed.filter((p) => p.taskId === root.taskId).map((p) => p.eventType);
    expect(rootTypes).toEqual(['task_created', 'contract_checked', 'task_queued', 'task_delegated', 'task_succeeded']);
    const childFrames = parsed.slice(rootTypes.length);
    expect(childFrames.length).toBeGreaterThan(2);
    expect(childFrames.every((p) => p.taskId === okChild)).toBe(true);
    expect(childFrames.map((p) => p.eventType)).toEqual(['task_created', 'contract_checked', 'task_queued', 'task_started', 'attempt_started', 'model_call_completed', 'contract_checked', 'task_succeeded']); // 子 Trace 自 0 全量读出（mock 提供方真实跑出的完整事件序）
  });

  it('未委托回合的推流帧序列不变（只有根任务帧）', async () => {
    const f = await makePortal();
    const root = makeRoot(f, []);
    dbOf(f.h.rt).prepare("UPDATE task_record SET status = 'succeeded' WHERE taskId = ?").run(root.taskId);
    f.h.rt.trace.recordTaskEvent({ taskId: root.taskId, agentId: 'chat-main', agentVersionId: 'v1', specContentHash: 'h' }, 'task_succeeded', { output: { reply: 'ok' }, outputDigest: 'd' });
    const sse = openSse(f.port, `/api/chat/conversations/${root.conversationId}/turns/${root.turnId}/stream`);
    await waitUntil(() => sse.text().includes('event: done'), 'done');
    sse.destroy();
    const taskIds = sse.text().split('\n\n').filter((x) => x.startsWith('event: trace')).map((x) => (JSON.parse(x.split('\n')[1].replace(/^data: /, '')) as { taskId: string }).taskId);
    expect(taskIds.length).toBeGreaterThan(0);
    expect(new Set(taskIds)).toEqual(new Set([root.taskId]));
    await sleep(50);
  });
});
