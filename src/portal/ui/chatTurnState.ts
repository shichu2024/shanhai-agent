// 第八阶段批次 8-2（设计 V0.3a §4.4.4 / §4.5；8B-1b §12.4；8B-2 §12.5；TASK-436；TASK-480 自 chatConversationPage.ts 拆出）：
//   回合状态与子任务状态的类型及状态迁移纯函数——流内信封归并、子卡片视图同步、续跑在途态 / 回执解除、过程重读标记。
//   纯函数：不触碰 DOM、定时器与网络（仍由会话页控制器持有）；Agent 名称解析由控制器以 nameOf 注入。

import type { ChatApproval, ChatChild, ChatTurn } from './chatData.js';
import { approvalOf, mergeChildView, reduceTimeline, replyOf, statusOfEvent, type TimelineEntry, type TraceEnvelopeLike } from './chatTimeline.js';
import { TERMINAL_STATUSES } from './chatTurnRules.js';
import type { PageFeedback } from './tasksView.js';

export type TurnMode = 'idle' | 'stream' | 'reconnect' | 'fallback';

export interface TurnState {
  turn: ChatTurn;
  entries: TimelineEntry[];
  seen: Set<string>;
  approval: ChatApproval | null;
  streamError: string | null;
  fallback: boolean;
  feedback: PageFeedback | null;
  /** 回合上当前的续跑成功回执所对应的续跑目标：主回合 = 回合任务 id，子回合 = 被续跑的子任务 taskId；回执不是续跑回执时为 null。
   *  回执挂在回合上、由主回合与全部子任务共享，只有它对应的那个目标解除在途态时才能清除（三次返修 P2-①） */
  resumeReceiptTarget: string | null;
  lastTraceAt: string | null;
  logFile: string | null;
  eventsLoaded: boolean;
  mode: TurnMode;
  reconnectAttempt: number;
  timer: unknown;
  abort: AbortController | null;
  /** 已从流收到终态 done：终态不可逆，后续会话详情若仍显示在途（落库可见窗口 / 陈旧读）不回退 */
  doneTerminal: boolean;
  /** 本页刚发出的续跑 202 尚未被回合投影确认（返修 R1-P2-②）：投影离开 paused（running / queued / 终态）即解除 */
  resuming: 'pid' | 'queued' | null;
  /** 委托子任务（8B-1b）：按 taskId 路由的子任务帧 / 子任务事件的时间线与视图；键 = 子任务 taskId */
  children: Map<string, ChildState>;
}

export interface ChildState {
  child: ChatChild;
  entries: TimelineEntry[];
  seen: Set<string>;
  eventsLoaded: boolean;
  /** 本页刚发出的「续跑子回合」202（8B-2）尚未被子任务投影确认：子任务离开 paused 即解除 */
  resuming: 'pid' | 'queued' | null;
}

export function newState(turn: ChatTurn): TurnState {
  return { turn, entries: [], seen: new Set(), approval: turn.approval, streamError: null, fallback: false, feedback: null, resumeReceiptTarget: null, lastTraceAt: null, logFile: null, eventsLoaded: false, mode: 'idle', reconnectAttempt: 0, timer: null, abort: null, doneTerminal: false, resuming: null, children: new Map() };
}

export function applyEnvelope(st: TurnState, env: TraceEnvelopeLike): void {
  if (st.seen.has(env.eventId)) return; // 全量重放去重（§4.4.4 第 2 条）
  st.seen.add(env.eventId);
  st.entries = reduceTimeline(st.entries, env);
  st.lastTraceAt = env.timestamp;
  st.approval = approvalOf(st.entries, st.turn.approval);
  const status = statusOfEvent(env.eventType);
  if (status !== null) {
    st.turn = { ...st.turn, taskStatus: status }; // 标记事件推进状态徽章（流期间不刷新回合投影）
    st.doneTerminal = st.doneTerminal || TERMINAL_STATUSES.has(status);
  }
}

/** 已知子任务 ID = 委托投影清单 ∪ 根时间线里带 childTaskId 的标记（流内 task_delegated 先于子任务帧到达）∪ 已建的子任务状态 */
export function knownChildIds(st: TurnState): Set<string> {
  const ids = new Set(st.turn.delegation?.childTaskIds ?? []);
  for (const e of st.entries) {
    if (e.kind === 'marker' && e.childTaskId !== null) ids.add(e.childTaskId);
  }
  for (const id of st.children.keys()) ids.add(id);
  return ids;
}

/** 子任务视图状态：优先取委托投影里的同名子任务；流内先到（投影尚未含它）→ 以信封 agentId 建空白视图 */
export function childStateOf(st: TurnState, taskId: string, agentId: string, nameOf: (agentId: string) => string): ChildState {
  const hit = st.children.get(taskId);
  if (hit !== undefined) return hit;
  const projected = st.turn.delegation?.children.find((c) => c.taskId === taskId);
  const created: ChildState = { child: projected ?? { taskId, agentId, agentName: nameOf(agentId) || taskId, status: '', terminalFailureClass: null, cancelReason: null, reply: null, replyTruncated: false, approval: null, queued: false, resuming: false }, entries: [], seen: new Set(), eventsLoaded: false, resuming: null };
  st.children.set(taskId, created);
  return created;
}

/** 子任务帧 → 子卡片（不触碰根状态 / 根时间线）：状态由标记事件推进，审批 / 回答由子任务时间线派生 */
export function applyChildEnvelope(st: TurnState, env: TraceEnvelopeLike, nameOf: (agentId: string) => string): void {
  const taskId = env.taskId;
  if (typeof taskId !== 'string') return;
  const cs = childStateOf(st, taskId, typeof env.agentId === 'string' ? env.agentId : '', nameOf);
  if (cs.seen.has(env.eventId)) return;
  cs.seen.add(env.eventId);
  cs.entries = reduceTimeline(cs.entries, env);
  const status = statusOfEvent(env.eventType);
  cs.child = mergeChildView(cs.child, { status, approval: approvalOf(cs.entries, cs.child.approval), reply: status === 'succeeded' ? replyOf(cs.entries) : '' });
}

/** 委托投影 → 子任务视图同步：缺失的建状态；既有的以投影补齐署名 / 失败类别 / 取消原因 / 审批 / 回答（流内已推进的状态与已见回答优先） */
export function syncChildren(st: TurnState): void {
  for (const projected of st.turn.delegation?.children ?? []) {
    const cs = st.children.get(projected.taskId);
    if (cs === undefined) {
      st.children.set(projected.taskId, { child: projected, entries: [], seen: new Set(), eventsLoaded: false, resuming: null });
      continue;
    }
    const prior = cs.child;
    // 状态：流内已见的终态不可逆（后续较旧的投影快照不回退）；否则以投影为准——子任务可经本页批准 / 驳回或他处操作改变状态，
    // 变化先见于投影（如驳回 → 取消），流内并无对应标记可等
    const streamStatus = prior.status !== '' && TERMINAL_STATUSES.has(prior.status) && !TERMINAL_STATUSES.has(projected.status) ? prior.status : null;
    cs.child = mergeChildView(projected, { status: streamStatus, approval: approvalOf(cs.entries, projected.approval), reply: prior.reply ?? '' });
    if (prior.replyTruncated) cs.child = { ...cs.child, replyTruncated: true }; // 流内已按上限截断的回答：投影同步后保留截断提示
    // 续跑子回合的本地在途态：状态离开 paused（投影确认已取走），或投影明确不在途（paused ∧ 非 resuming ∧ 非 queued——
    // 子进程已退出；两次刷新之间跑完并再次挂起时页面见不到 Running，只能靠投影解除）
    const settled = resumeSettled(cs.child.status, projected);
    const released = cs.resuming !== null && settled;
    if (released) cs.resuming = null;
    // 回执只由它对应的续跑目标在本轮解除时清除：已终态的旧子任务、或同时在途的另一个子任务先解除，都不得清掉它
    if (released && st.resumeReceiptTarget === projected.taskId) clearResumeReceipt(st);
  }
}

/** 本地续跑在途态是否可以解除：状态已离开 Paused，或（仍 Paused 时）投影已不在派发窗口——resuming / queued 均为假 */
export function resumeSettled(status: string, projected: { resuming: boolean; queued: boolean }): boolean {
  return status !== 'paused' || (!projected.resuming && !projected.queued);
}

/** 写回合反馈：续跑成功回执记下它的续跑目标（主回合 = 回合任务 id，子回合 = 被续跑的子任务 taskId），其它反馈不带目标 */
export function setTurnFeedback(st: TurnState, fb: PageFeedback, resumeTarget: string | null): void {
  st.feedback = fb;
  st.resumeReceiptTarget = resumeTarget;
}

/** 清除续跑成功回执（「已续跑…」是在途期间的提示：续跑已被状态 / 投影确认后不再保留——
 *  否则回合或子任务再次挂起后，卡片顶部仍挂着「已续跑」）。调用方已确认当前回执的目标就是本轮解除的那个 */
export function clearResumeReceipt(st: TurnState): void {
  st.feedback = null;
  st.resumeReceiptTarget = null;
}

/** 回合过程须重读（收尾后新事件 / 他处续跑）：根与子任务的事件读取标记一并复位 */
export function markStale(st: TurnState): void {
  st.eventsLoaded = false;
  for (const cs of st.children.values()) cs.eventsLoaded = false;
}
