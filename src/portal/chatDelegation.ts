import { statSync } from 'node:fs';
import type { TraceEnvelope } from '../modules/traceRecorder.js';
import { CHAT_STREAM_READ_MAX_BYTES, readTraceTail } from './chatStream.js';
import { clipChildReply } from './childReply.js';
import type { TaskStatus } from '../types.js';

// 第八阶段批次 8B-1b（设计 V0.3 §12.4；TASK-454）：委托投影（只读）。
//   回合的 delegation 由根任务 Trace 的 task_delegated 事件派生（不读 parentTaskId 反查——以 Trace 交接事件为唯一事实源，
//   与推流的尾读聚合同一判据）；子任务状态 / Agent / 失败类别取任务读接口，子任务审批取审批读接口，
//   子任务回答 = 子 Trace 最后一条 task_succeeded 的 output（与根回合历史块同口径：字符串或 {reply}）。
//   子 Trace 可能很大：回答只自文件尾窗读取（单窗 = 推流单拍上限），不整读；回答展示上限与截断见 childReply.ts。

const CHILD_TASK_ID: RegExp = /^[A-Za-z0-9_-]{1,64}$/; // 与推流尾读聚合同一判据

/** 审批请求投影（与回合 approval 同形） */
export interface ChatApprovalProjection {
  requestId: string;
  toolId: string;
  decision: string;
  decidedAt: string | null;
  timeoutAt: string;
  callRef: string;
}

export interface ChatChildProjection {
  taskId: string;
  agentId: string;
  agentName: string;
  status: TaskStatus;
  terminalFailureClass: string | null;
  cancelReason: string | null;
  /** 子任务回答（成功 = 最后一条 task_succeeded 的 output；其它状态 / 不可读 → null） */
  reply: string | null;
  replyTruncated: boolean;
  approval: ChatApprovalProjection | null;
  /** 8B-2 / TASK-449 ①：queued = 在 ChatService 内存队列中等待续跑；resuming = 续跑已出队占槽、任务行尚未离开 Paused（派发窗口） */
  queued: boolean;
  resuming: boolean;
}

export interface ChatDelegationProjection {
  /** 按根 Trace 中 task_delegated 出现顺序（去重） */
  childTaskIds: string[];
  /** 有任务行的子任务（Trace 有声明但任务行缺失的子任务不在其中） */
  children: ChatChildProjection[];
}

/** 投影依赖（生产接线见 api.ts；测试注入） */
export interface ChatDelegationDeps {
  getTask: (taskId: string) => { taskId: string; agentId: string; status: TaskStatus; terminalFailureClass: string | null; cancelReason: string | null };
  latestApproval: (taskId: string) => ChatApprovalProjection | null;
  childTraceFile: (childTaskId: string) => string;
  nameOf: (agentId: string) => string;
  /** 子任务的调度态（8B-2；未注入 → 均为 false，即只读投影） */
  scheduling?: (childTaskId: string) => { queued: boolean; resuming: boolean };
}

/** 根 Trace 中可入投影的子任务 ID：按出现顺序去重；载荷缺失 / 非法不计 */
export function delegatedChildIds(rootEvents: readonly TraceEnvelope[]): string[] {
  const ids: string[] = [];
  for (const envelope of rootEvents) {
    if (envelope.eventType !== 'task_delegated') continue;
    const raw = (envelope as Record<string, unknown>).childTaskId;
    if (typeof raw !== 'string' || !CHILD_TASK_ID.test(raw) || ids.includes(raw)) continue;
    ids.push(raw);
  }
  return ids;
}

/** 回答文本：字符串原样；{reply} 取 reply；其它值 JSON 序列化（与 ChatService 历史块同口径） */
export function replyTextOf(output: unknown): string {
  if (typeof output === 'string') return output;
  if (output !== null && typeof output === 'object') {
    const reply = (output as { reply?: unknown }).reply;
    if (typeof reply === 'string') return reply;
  }
  return JSON.stringify(output) ?? '';
}

/** 子 Trace 尾窗内最后一条 task_succeeded 的 output → 回答（截断至上限）。文件不存在 / 窗内无该事件 → reply=null */
export function childReplyOf(file: string): { reply: string | null; replyTruncated: boolean } {
  const none = { reply: null, replyTruncated: false };
  let size: number;
  try {
    size = statSync(file).size;
  } catch {
    return none;
  }
  if (size === 0) return none;
  // 只读尾窗：自 size - 窗长 起（落在行中间时首个残片解析失败、被跳过）；窗长内已含文件末行
  const tail = readTraceTail(file, Math.max(0, size - CHAT_STREAM_READ_MAX_BYTES));
  if (tail === null) return none;
  let output: unknown;
  let found = false;
  for (const line of tail.lines) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (parsed === null || typeof parsed !== 'object' || (parsed as { eventType?: unknown }).eventType !== 'task_succeeded') continue;
    output = (parsed as { output?: unknown }).output;
    found = true;
  }
  if (!found) return none; // 末行自身超过尾窗（回答极大）：不整读，前端提示到任务详情查看
  return clipChildReply(replyTextOf(output));
}

/** 回合委托投影：根 Trace 无 task_delegated → null；否则 childTaskIds + 有任务行的 children[] */
export function delegationProjection(deps: ChatDelegationDeps, rootEvents: readonly TraceEnvelope[]): ChatDelegationProjection | null {
  const childTaskIds = delegatedChildIds(rootEvents);
  if (childTaskIds.length === 0) return null;
  const children: ChatChildProjection[] = [];
  for (const childTaskId of childTaskIds) {
    let task: ReturnType<ChatDelegationDeps['getTask']>;
    try {
      task = deps.getTask(childTaskId);
      if (task === null || task === undefined) throw new Error('任务行不存在');
    } catch (err) {
      // Trace 有交接声明但任务行不可读：跳过并留痕（只读投影不修复数据；以任务读接口为准）
      console.warn(`[chat] 子任务 ${childTaskId} 读取失败，委托投影跳过该子任务：${(err as Error).message}`);
      continue;
    }
    let reply: string | null = null;
    let replyTruncated = false;
    if (task.status === 'succeeded') {
      const childReply = childReplyOf(deps.childTraceFile(childTaskId));
      reply = childReply.reply;
      replyTruncated = childReply.replyTruncated;
    }
    children.push({
      taskId: task.taskId,
      agentId: task.agentId,
      agentName: deps.nameOf(task.agentId),
      status: task.status,
      terminalFailureClass: task.terminalFailureClass,
      cancelReason: task.cancelReason,
      reply,
      replyTruncated,
      approval: deps.latestApproval(childTaskId),
      queued: deps.scheduling?.(childTaskId).queued ?? false,
      resuming: deps.scheduling?.(childTaskId).resuming ?? false,
    });
  }
  return { childTaskIds, children };
}
