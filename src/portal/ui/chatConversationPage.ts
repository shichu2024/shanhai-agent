// 第八阶段批次 8-2（设计 V0.3a §4.1.2 / §4.4.4 / §4.5；TASK-436）：会话页控制器。
//   数据面：GET /api/chat/bootstrap + GET /api/chat/conversations/:id；历史回合一次性渲染（GET /api/tasks/:id/events）；
//   在途回合打开 SSE（apiOpenStream：fetch + ReadableStream，Token 走请求头；sseParser 解帧、decodeSseData 解码）。
//   重连 = 自第一条起全量重放，前端按 eventId 去重；断流 → 退避重连（reconnectDelayMs）。
//   done 帧按 taskStatus 分支：终态 → 补读事件渲染回复并停流；paused → 渲染审批卡片；非终态（如 running）→ 回落 3s 轮询
//   GET /api/tasks/:id 直至离开 running（不得把「流结束」显示为「回合结束」）；event: error → 卡片内提示并回落轮询。
//   审批卡片：批准 / 驳回走既有审批端点；续跑走 …/turns/:turnId/resume（202 含 pid 或 queued:true 均按「已续跑」展示；
//   429 portal_busy / 409 按码面文案）。「调度排队回合」为手动兜底（N-P2-③）。发送门：在途回合时提示且发送框可用。
//   依赖全注入（PageCtx），node 环境可测；动态文本写 innerHTML 前经视图函数 esc()。
//   委托子任务（8B-1b，§12.4）：推流帧按 taskId 路由——子任务帧只进子卡片（不改根状态 / 根时间线）；子卡片过程来自子任务事件
//   （GET /api/tasks/:child/events，回合收尾 / 他处续跑后重读）；子级审批只读展示，页内不出批准 / 驳回 / 续跑（编排归 8B-2）。
//   互谈（8C-2，V0.4 §4.5 / §8 V-③）：会话详情 discussions[] → 互谈卡片 + 发起表单（议题 / 参与者 2–4 / 轮数 1–5，明示只读准入）；
//   插话 / 暂停 / 继续 / 停止走互谈端点（停止先确认）；发言任务仍按普通回合推流，当前发言切换时滚动到对应回合（不新增帧 / 事件）。

import { apiGet, apiOpenStream, apiPost, type ApiResult } from './client.js';
import { esc } from './components.js';
import { TERMINAL_STATUSES, isInFlight, isDisconnectedTurn, isZombieQueued, reconnectDelayMs, runningProgressText, scheduleButtonVisible } from './chatTurnRules.js';
import { approvalOf, decodeSseData, frameTarget, mergeChildView, reduceTimeline, replyOf, statusOfEvent, type TimelineEntry, type TraceEnvelopeLike } from './chatTimeline.js';
import {
  CHAT_COPY,
  chatCandidates,
  parseBootstrap,
  parseConversationDetail,
  type ChatApproval,
  type ChatBootstrap,
  type ChatChild,
  type ChatConversation,
  type ChatDiscussion,
  type ChatParticipant,
  type ChatTurn,
} from './chatData.js';
import { AUTH_EXPIRED_TEXT, NETWORK_ERROR_TEXT, UI_ERROR_TEXT, explainFailure, type ApiFailure } from './errors.js';
import type { PageCtx, PageHandle } from './pageCtx.js';
import { ds } from './pageCtx.js';
import { createPoller } from './poll.js';
import { createSseParser, type SseEvent } from './sseParser.js';
import type { PageFeedback } from './tasksView.js';
import { loadToken } from './token.js';
import { approveOp, cancelOp, createWriteGate, denyOp, runWrite, type WriteOp, type WriteOutcome } from './writeFlow.js';
import { chatConversationPageHtml, type ChatError, type DiscussionView, type TurnView } from './chatView.js';
import { DISCUSSION_DEFAULT_ROUNDS, DISCUSSION_MAX_PARTICIPANTS, discussionFollowTurnId, discussionStartError, toggleDiscussionParticipant } from './chatDiscussion.js';

const POLL_INTERVAL_MS = 15_000;
/** 非终态 done / event: error 后的任务状态轮询周期（§4.4.4 第 8 条：前端回落 3s 轮询） */
const FALLBACK_POLL_MS = 3_000;
/** 运行中回合进度行（8E）的刷新周期；与重连退避（1s 起）/ 回落轮询 3s / 会话轮询 15s 的定时器区分开 */
export const ELAPSED_TICK_MS = 500;

type TurnMode = 'idle' | 'stream' | 'reconnect' | 'fallback';

interface TurnState {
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

interface ChildState {
  child: ChatChild;
  entries: TimelineEntry[];
  seen: Set<string>;
  eventsLoaded: boolean;
  /** 本页刚发出的「续跑子回合」202（8B-2）尚未被子任务投影确认：子任务离开 paused 即解除 */
  resuming: 'pid' | 'queued' | null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function isEnvelope(value: unknown): value is TraceEnvelopeLike {
  const row = asRecord(value);
  return row !== null && typeof row.eventId === 'string' && typeof row.eventType === 'string' && typeof row.timestamp === 'string';
}

function isUnauthorized(...results: ReadonlyArray<ApiResult>): boolean {
  return results.some((r) => !r.ok && r.kind === 'http' && r.status === 401);
}

function newState(turn: ChatTurn): TurnState {
  return { turn, entries: [], seen: new Set(), approval: turn.approval, streamError: null, fallback: false, feedback: null, resumeReceiptTarget: null, lastTraceAt: null, logFile: null, eventsLoaded: false, mode: 'idle', reconnectAttempt: 0, timer: null, abort: null, doneTerminal: false, resuming: null, children: new Map() };
}

/** 写操作结果 → 反馈条（成功文案由调用方给；网络 / 码面按 errors.ts 分类） */
function outcomeFeedback(outcome: WriteOutcome, successText: string): PageFeedback | null {
  if (outcome.kind === 'cancelled-by-user') return null;
  if (outcome.ok) return { kind: 'success', text: successText };
  if (outcome.kind === 'network') return { kind: 'error', text: NETWORK_ERROR_TEXT };
  return { kind: 'error', text: explainFailure({ ok: false, kind: 'http', status: outcome.status, code: outcome.code, message: outcome.message }) };
}

/** 码面文案 + 服务端白话原因（8B-1a：@ 参与者 / 对话形态校验的拒绝原因由服务端按 Agent 给出，码面通用文案须带上原因才可理解）。
 *  仅在 withReason 为真（调用方指明该码的服务端消息面向用户）且消息非空时附加 */
function failureTextWithReason(failure: ApiFailure, withReason: boolean): string {
  const base = explainFailure(failure);
  const message = failure.kind === 'http' ? failure.message : '';
  return withReason && message.length > 0 ? `${base}（${message}）` : base;
}

export function mountChatConversationPage(ctx: PageCtx, conversationId: string): PageHandle {
  const base = `/api/chat/conversations/${encodeURIComponent(conversationId)}`;
  const deps = { fetchImpl: ctx.fetchImpl, token: loadToken };
  const gate = createWriteGate();

  let conversation: ChatConversation | null = null;
  let bootstrap: ChatBootstrap | null = null;
  const states = new Map<string, TurnState>();
  let order: string[] = [];
  let draft = '';
  /** 会话参与者（8B-1a）：详情 participants 为空（旧门户）时回落 [主 Agent] */
  let participants: ChatParticipant[] = [];
  let participantDraft = '';
  let feedback: PageFeedback | null = null;
  let error: ChatError | null = null;
  let authFailed = false;
  let stopped = false;
  /** 互谈（8C-2）：详情投影；发起表单草稿（成员在详情到达时取会话里的非主参与者，用户勾选过后不再重置）；流跟随已滚动到的回合 */
  let discussions: ChatDiscussion[] = [];
  let discussionTopic = '';
  let discussionMembers: string[] = [];
  let discussionMembersTouched = false;
  let discussionRounds = DISCUSSION_DEFAULT_ROUNDS;
  let discussionText = '';
  let followedTurnId: string | null = null;
  /** 进度行计时器（8E）：仅当存在 running 回合时在位，到点后自续；回合终态 / 认证失效 / 离开页面时清除 */
  let tickTimer: unknown = null;

  /** Agent 名称：参与者条 → bootstrap agents[] → agentId 回落 */
  function nameOf(agentId: string): string {
    const hit = participants.find((p) => p.agentId === agentId);
    if (hit !== undefined) return hit.name;
    return bootstrap?.agents.find((a) => a.agentId === agentId)?.name ?? agentId;
  }

  function render(): void {
    if (authFailed) {
      ctx.view.innerHTML = `<header class="page-header"><div class="beast-row"><span class="beast-row__icon" aria-hidden="true">麒</span><span class="beast-row__name">麒麟·对话</span><span class="beast-row__tagline">门户交互层：选 Agent、发消息、审批与续跑</span></div><h2 class="page-header__title">对话会话</h2></header>
      <div class="error-state" role="alert"><p class="error-state__message">${esc(AUTH_EXPIRED_TEXT)}</p></div>`;
      syncTick(false);
      return;
    }
    const now = ctx.now();
    const slotBusy = bootstrap === null ? true : bootstrap.busy; // 槽位未知时不误报失联
    const turns: TurnView[] = order.map((id) => states.get(id)).filter((s): s is TurnState => s !== undefined).map((s) => ({
      turn: s.turn,
      entries: s.entries,
      approval: s.approval,
      streamError: s.streamError,
      fallbackPolling: s.fallback,
      feedback: s.feedback,
      lastTraceAt: s.lastTraceAt,
      logFile: s.logFile,
      resuming: s.resuming,
      runningProgress: runningProgressText(s.turn, s.lastTraceAt, now),
      disconnected: isDisconnectedTurn(s.turn.taskStatus, slotBusy, s.lastTraceAt, s.turn.createdAt, now),
      zombie: isZombieQueued(s.turn, now),
      children: [...s.children.values()].map((cs) => ({ child: cs.child, entries: cs.entries, resuming: cs.resuming })),
    }));
    const turnsForSchedule = turns.map((t) => t.turn);
    const joined = new Set(participants.map((p) => p.agentId));
    const addableAgents = bootstrap === null ? [] : chatCandidates(bootstrap.agents).filter((a) => !joined.has(a.agentId));
    const discussionViews: DiscussionView[] = discussions.map((d) => ({ discussion: d, nameOf, turnOf: (taskId) => turns.find((t) => t.turn.taskId === taskId) ?? null }));
    const discussionActive = discussions.some((d) => d.status !== 'ended');
    ctx.view.innerHTML = chatConversationPageHtml({
      conversation,
      turns,
      participants,
      addableAgents,
      bootstrap,
      draft,
      feedback,
      error,
      showSchedule: scheduleButtonVisible(slotBusy, turnsForSchedule),
      now,
      discussions: discussionViews,
      discussionForm: discussionActive ? null : { topic: discussionTopic, participants: discussionMembers, maxRounds: discussionRounds },
      discussionText,
    });
    followDiscussion(turns);
    syncTick(anyRunning());
  }

  function anyRunning(): boolean {
    for (const s of states.values()) if (s.turn.taskStatus === 'running') return true;
    return false;
  }

  function syncTick(running: boolean): void {
    if (running && tickTimer === null) tickTimer = ctx.timerHost.set(() => { tickTimer = null; tickProgress(); }, ELAPSED_TICK_MS);
    else if (!running && tickTimer !== null) {
      ctx.timerHost.clear(tickTimer);
      tickTimer = null;
    }
  }

  /** 进度行刷新：只改进度行文本（不整页重渲染，避免打断输入与折叠状态）；视图不支持查询时跳过 */
  function tickProgress(): void {
    const now = ctx.now();
    const query = (ctx.view as unknown as { querySelectorAll?: (sel: string) => unknown[] }).querySelectorAll;
    const nodes = typeof query === 'function' ? query.call(ctx.view, '[data-progress-turn]') : [];
    for (const node of nodes) {
      const el = node as { dataset?: { progressTurn?: string }; textContent?: string };
      const st = states.get(el.dataset?.progressTurn ?? '');
      if (st === undefined) continue;
      const text = runningProgressText(st.turn, st.lastTraceAt, now);
      if (text !== null) el.textContent = text;
    }
    syncTick(anyRunning());
  }

  /** 流跟随（§8 V-③）：进行中互谈的当前发言所属回合变化时滚动到该回合；同一发言的重复刷新不重复滚动；视图不支持查询时跳过 */
  function followDiscussion(turns: TurnView[]): void {
    const turnId = discussionFollowTurnId(discussions, (taskId) => turns.find((t) => t.turn.taskId === taskId)?.turn.turnId ?? null);
    if (turnId === null || turnId === followedTurnId) return;
    followedTurnId = turnId;
    const query = (ctx.view as unknown as { querySelectorAll?: (sel: string) => unknown[] }).querySelectorAll;
    const nodes = typeof query === 'function' ? query.call(ctx.view, '[data-turn-id]') : [];
    for (const node of nodes) {
      const el = node as { dataset?: { turnId?: string }; scrollIntoView?: () => void };
      if (el.dataset?.turnId !== turnId) continue;
      el.scrollIntoView?.();
      break;
    }
  }

  function clearTimer(st: TurnState): void {
    if (st.timer !== null) {
      ctx.timerHost.clear(st.timer);
      st.timer = null;
    }
  }

  function applyEnvelope(st: TurnState, env: TraceEnvelopeLike): void {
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
  function knownChildIds(st: TurnState): Set<string> {
    const ids = new Set(st.turn.delegation?.childTaskIds ?? []);
    for (const e of st.entries) {
      if (e.kind === 'marker' && e.childTaskId !== null) ids.add(e.childTaskId);
    }
    for (const id of st.children.keys()) ids.add(id);
    return ids;
  }

  /** 子任务视图状态：优先取委托投影里的同名子任务；流内先到（投影尚未含它）→ 以信封 agentId 建空白视图 */
  function childStateOf(st: TurnState, taskId: string, agentId: string): ChildState {
    const hit = st.children.get(taskId);
    if (hit !== undefined) return hit;
    const projected = st.turn.delegation?.children.find((c) => c.taskId === taskId);
    const created: ChildState = { child: projected ?? { taskId, agentId, agentName: nameOf(agentId) || taskId, status: '', terminalFailureClass: null, cancelReason: null, reply: null, replyTruncated: false, approval: null, queued: false, resuming: false }, entries: [], seen: new Set(), eventsLoaded: false, resuming: null };
    st.children.set(taskId, created);
    return created;
  }

  /** 子任务帧 → 子卡片（不触碰根状态 / 根时间线）：状态由标记事件推进，审批 / 回答由子任务时间线派生 */
  function applyChildEnvelope(st: TurnState, env: TraceEnvelopeLike): void {
    const taskId = env.taskId;
    if (typeof taskId !== 'string') return;
    const cs = childStateOf(st, taskId, typeof env.agentId === 'string' ? env.agentId : '');
    if (cs.seen.has(env.eventId)) return;
    cs.seen.add(env.eventId);
    cs.entries = reduceTimeline(cs.entries, env);
    const status = statusOfEvent(env.eventType);
    cs.child = mergeChildView(cs.child, { status, approval: approvalOf(cs.entries, cs.child.approval), reply: status === 'succeeded' ? replyOf(cs.entries) : '' });
  }

  /** 委托投影 → 子任务视图同步：缺失的建状态；既有的以投影补齐署名 / 失败类别 / 取消原因 / 审批 / 回答（流内已推进的状态与已见回答优先） */
  function syncChildren(st: TurnState): void {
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
  function resumeSettled(status: string, projected: { resuming: boolean; queued: boolean }): boolean {
    return status !== 'paused' || (!projected.resuming && !projected.queued);
  }

  /** 写回合反馈：续跑成功回执记下它的续跑目标（主回合 = 回合任务 id，子回合 = 被续跑的子任务 taskId），其它反馈不带目标 */
  function setTurnFeedback(st: TurnState, fb: PageFeedback, resumeTarget: string | null): void {
    st.feedback = fb;
    st.resumeReceiptTarget = resumeTarget;
  }

  /** 清除续跑成功回执（「已续跑…」是在途期间的提示：续跑已被状态 / 投影确认后不再保留——
   *  否则回合或子任务再次挂起后，卡片顶部仍挂着「已续跑」）。调用方已确认当前回执的目标就是本轮解除的那个 */
  function clearResumeReceipt(st: TurnState): void {
    st.feedback = null;
    st.resumeReceiptTarget = null;
  }

  /** 回合过程须重读（收尾后新事件 / 他处续跑）：根与子任务的事件读取标记一并复位 */
  function markStale(st: TurnState): void {
    st.eventsLoaded = false;
    for (const cs of st.children.values()) cs.eventsLoaded = false;
  }

  async function fetchEvents(taskId: string, apply: (raw: unknown) => void): Promise<void> {
    const res = await apiGet(`/api/tasks/${encodeURIComponent(taskId)}/events`, deps);
    if (stopped || !res.ok || !Array.isArray(res.data)) return;
    for (const raw of res.data) apply(raw);
  }

  /** 历史回合一次性渲染（§4.5）：读失败不阻塞渲染、不重试风暴（标记已读）。是否重读由调用方的 eventsLoaded 标记决定。
   *  委托回合同时读各子任务事件（8B-1b）：子卡片的过程时间线来自子任务自己的 Trace；读失败的子任务只缺过程、不影响回合 */
  async function loadEvents(st: TurnState): Promise<void> {
    st.eventsLoaded = true;
    syncChildren(st);
    const pending = [...st.children.values()].filter((cs) => !cs.eventsLoaded);
    for (const cs of pending) cs.eventsLoaded = true;
    await Promise.all([
      fetchEvents(st.turn.taskId, (raw) => {
        if (isEnvelope(raw)) applyEnvelope(st, raw);
      }),
      ...pending.map((cs) => fetchEvents(cs.child.taskId, (raw) => {
        if (isEnvelope(raw)) applyChildEnvelope(st, raw);
      })),
    ]);
    if (!stopped) render();
  }

  /** 回合收尾（终态 / paused）：停流、补读事件、刷新回合投影（审批状态 / 回复） */
  async function finalize(st: TurnState): Promise<void> {
    st.mode = 'idle';
    st.fallback = false;
    st.streamError = null;
    await loadEvents(st);
    if (!stopped) await refresh();
  }

  function schedulePoll(st: TurnState): void {
    st.timer = ctx.timerHost.set(() => {
      st.timer = null;
      void pollTask(st);
    }, FALLBACK_POLL_MS);
  }

  /** 非终态 done / event: error 后的回落轮询：GET /api/tasks/:id 直至离开 running（进入 paused / 终态即收尾） */
  /** 调度只发生在 fallback 态（startFallback / schedulePoll），模式切换与页面销毁均清定时器，故无需前置守卫 */
  async function pollTask(st: TurnState): Promise<void> {
    const res = await apiGet(`/api/tasks/${encodeURIComponent(st.turn.taskId)}`, deps);
    const status = res.ok ? String(asRecord(res.data)?.status ?? '') : '';
    if (stopped || st.mode !== 'fallback') return;
    if (status === 'paused' || TERMINAL_STATUSES.has(status)) {
      st.turn = { ...st.turn, taskStatus: status };
      await finalize(st);
      return;
    }
    schedulePoll(st);
  }

  function startFallback(st: TurnState): void {
    st.mode = 'fallback';
    st.fallback = true;
    clearTimer(st);
    render();
    schedulePoll(st);
  }

  function scheduleReconnect(st: TurnState): void {
    st.mode = 'reconnect';
    const delay = reconnectDelayMs(st.reconnectAttempt); // 首次重连 1s，逐次翻倍至 15s 封顶
    st.reconnectAttempt += 1;
    st.timer = ctx.timerHost.set(() => {
      st.timer = null;
      st.mode = 'idle';
      void openStream(st);
    }, delay);
  }

  /** done 帧三分支（§4.4.4 第 8 条 + TASK-428 遗留项：done.taskStatus 可为非终态） */
  function onDone(st: TurnState, taskStatus: string): void {
    st.turn = { ...st.turn, taskStatus: taskStatus };
    st.doneTerminal = st.doneTerminal || TERMINAL_STATUSES.has(taskStatus);
    if (taskStatus === 'paused' || TERMINAL_STATUSES.has(taskStatus)) {
      void finalize(st);
      return;
    }
    startFallback(st); // 流结束 ≠ 回合结束：不显示收尾，回落轮询
  }

  /** 单帧处理；返回 true = 本连接到此为止（done / error 已处理） */
  function applyFrame(st: TurnState, frame: SseEvent): boolean {
    const decoded = decodeSseData(frame);
    if (decoded.kind === 'trace') {
      // 帧路由（8B-1b §12.4）：taskId 命中已知子任务 → 子卡片；其余（根帧 / 不带 taskId 的旧帧 / 未知 taskId）→ 根时间线
      if (frameTarget(st.turn.taskId, decoded.envelope, knownChildIds(st)) === 'child') applyChildEnvelope(st, decoded.envelope);
      else applyEnvelope(st, decoded.envelope);
      render();
      return false;
    }
    if (decoded.kind === 'error') {
      st.streamError = decoded.message;
      startFallback(st);
      return true;
    }
    if (decoded.kind === 'done') {
      onDone(st, decoded.taskStatus);
      return true;
    }
    return false;
  }

  /** 调度点（syncTurns / 重连定时器）均保证调用时为 idle 且页面未销毁（销毁清定时器 + 中止在途读循环） */
  async function openStream(st: TurnState): Promise<void> {
    st.mode = 'stream';
    const abort = new AbortController();
    st.abort = abort;
    try {
      const res = await apiOpenStream(`${base}/turns/${encodeURIComponent(st.turn.turnId)}/stream`, deps, abort.signal);
      if (!res.ok || res.body === null) throw new Error(`HTTP ${res.status}`);
      const reader = res.body.getReader();
      abort.signal.addEventListener('abort', () => {
        void reader.cancel().catch(() => {}); // 页面销毁 / 路由切换：中止读循环（读返回 done）；取消失败不影响销毁
      });
      const parser = createSseParser();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        const frames = parser.push(value);
        if (frames.length > 0) st.reconnectAttempt = 0; // 收到过帧 → 退避归零
        for (const frame of frames) {
          if (applyFrame(st, frame)) return;
        }
      }
      for (const frame of parser.flush()) {
        if (applyFrame(st, frame)) return;
      }
    } catch {
      /* 断流 / 网络失败 / 中止：统一按断流处理（下方决定是否重连） */
    }
    if (stopped || st.mode !== 'stream') return;
    scheduleReconnect(st); // 服务端关流而无 done（如 10 分钟静默收尾前的中断）→ 退避重连（全量重放 + 去重）
  }

  function syncTurns(): void {
    for (const st of states.values()) {
      const status = st.turn.taskStatus;
      if (status === 'running' || status === 'queued') {
        if (st.mode === 'idle') void openStream(st);
      } else if (st.mode === 'reconnect' || st.mode === 'fallback') {
        clearTimer(st); // 回合已被别处收尾（刷新看到 paused / 终态）→ 停重连 / 轮询，改走一次性渲染
        st.mode = 'idle';
        st.fallback = false;
        st.streamError = null;
        markStale(st); // 收尾后的新事件（标记事件 / 回复）须重读
        void loadEvents(st);
      } else if (st.mode === 'idle' && !st.eventsLoaded) {
        void loadEvents(st);
      }
    }
  }

  function syncPoller(): void {
    const active = [...states.values()].some((s) => isInFlight(s.turn.taskStatus));
    if (active) poller.start();
    else poller.stop();
  }

  function mergeTurns(turns: ReadonlyArray<ChatTurn>): void {
    const incoming = turns.map((t) => t.turnId);
    // 本页刚发送的回合可能尚未出现在会话详情里（202 受理与落库可见的窗口）：保留本地已知回合，排在详情回合之后
    order = [...incoming, ...order.filter((id) => !incoming.includes(id) && states.has(id))];
    for (const turn of turns) {
      const prev = states.get(turn.turnId);
      if (prev === undefined) {
        const created = newState(turn);
        syncChildren(created);
        states.set(turn.turnId, created);
        continue;
      }
      // 就地更新既有状态对象（不替换）：流读循环 / 重连定时器 / 轮询均持有该对象的引用，替换会让在途流写到孤儿对象上——
      // 回合收尾（finalize 置 idle）落在旧对象，新对象永久停留在 stream 态，续跑后的事件不再被跟随。
      // 回合状态变化（如续跑后收尾：paused → running / succeeded）：已一次性渲染过的过程须重读，否则回复 / 标记事件缺席
      const nextTurn = prev.doneTerminal && !TERMINAL_STATUSES.has(turn.taskStatus) ? { ...turn, taskStatus: prev.turn.taskStatus } : turn;
      const stale = prev.mode === 'idle' && prev.turn.taskStatus !== nextTurn.taskStatus;
      prev.turn = nextTurn;
      prev.approval = approvalOf(prev.entries, turn.approval);
      syncChildren(prev);
      if (stale) markStale(prev);
      // 续跑已被投影确认（离开 paused）→ 解除本地在途态；仍 paused 的投影里，派发窗口（resuming / queued）保持收口，
      // 投影明确不在途（子进程已退出——含两次刷新之间跑完并再次挂起、页面从未见到 Running）则解除，否则「续跑」按钮不再放出
      const settled = resumeSettled(turn.taskStatus, turn);
      if (prev.resuming !== null && settled) prev.resuming = null;
      // 主回合回执的目标只能是本回合的任务（一个回合只有一个主回合任务），不存在子任务那种「别的目标抢先清除」的问题；
      // 清除只看投影、不看本地在途态是否刚解除（操作者显式刷新会先解除它），但同样只清目标为本回合的续跑回执
      if (settled && prev.resumeReceiptTarget === prev.turn.taskId) clearResumeReceipt(prev);
    }
  }

  /** 刷新（详情 + bootstrap）。userInitiated：操作者显式点击「刷新 / 重试」——清除各回合本地续跑在途态（8-3 终审遗留 L-1）：
   *  续跑 202 后投影持续 paused（子进程未起 / 已退出）时，操作者可经显式刷新解除操作区收口后重试；
   *  轮询 / 写后刷新不带此标记（避免 202 → running 窗口内重新放出「续跑」按钮造成重复 POST）。 */
  async function refresh(userInitiated = false): Promise<void> {
    if (authFailed || stopped) return;
    if (userInitiated) for (const st of states.values()) st.resuming = null;
    const [bootRes, detailRes] = await Promise.all([apiGet('/api/chat/bootstrap', deps), apiGet(base, deps)]);
    if (stopped) return;
    if (isUnauthorized(bootRes, detailRes)) {
      authFailed = true;
      poller.stop();
      render();
      return;
    }
    if (bootRes.ok) bootstrap = parseBootstrap(bootRes.data);
    if (detailRes.ok) {
      const detail = parseConversationDetail(detailRes.data);
      conversation = detail.conversation;
      // 服务端未给 participants（旧门户）→ 以主 Agent 合成，署名与参与者条仍可用
      participants = detail.participants.length > 0
        ? detail.participants
        : detail.conversation === null ? [] : [{ agentId: detail.conversation.agentId, role: 'primary', name: nameOf(detail.conversation.agentId) }];
      discussions = detail.discussions;
      if (!discussionMembersTouched) discussionMembers = participants.filter((p) => p.role !== 'primary').map((p) => p.agentId).slice(0, DISCUSSION_MAX_PARTICIPANTS);
      mergeTurns(detail.turns);
      error = null;
    } else if (detailRes.kind === 'http' && detailRes.status === 404) {
      conversation = null;
      error = { message: explainFailure(detailRes), retry: false };
    } else if (conversation === null) {
      error = { message: `会话加载失败：${explainFailure(detailRes)}`, retry: true };
    }
    render();
    syncTurns();
    syncPoller();
  }

  const poller = createPoller({ intervalMs: POLL_INTERVAL_MS, fn: refresh, timerHost: ctx.timerHost });

  async function write(op: WriteOp, onDone: (outcome: WriteOutcome) => void): Promise<void> {
    if (!gate.acquire()) return; // FR-WR-2 乐观禁用：在途期间忽略重复点击
    try {
      onDone(await runWrite(op, { confirmBox: ctx.confirmBox, post: (path, body) => apiPost(path, body, deps) }));
      render();
      await refresh();
    } finally {
      gate.release();
    }
  }

  /** 发送（§5.1 步 2）：202 → 卡片立即出现「已受理」并切到新回合（本页即新回合所在会话） */
  async function send(): Promise<void> {
    const text = draft.trim();
    if (text.length === 0 || !gate.acquire()) return; // 空消息前端不发
    try {
      const res = await apiPost('/api/chat/messages', { text, conversationId }, deps);
      if (res.ok) {
        const d = asRecord(res.data);
        const turnId = typeof d?.turnId === 'string' ? d.turnId : '';
        const taskId = typeof d?.taskId === 'string' ? d.taskId : '';
        if (turnId.length > 0 && taskId.length > 0) {
          // conversation 非空：发送框仅在会话已加载时渲染；发送应答不带排队标记（受理态由 taskStatus = queued 表达）。
          // 署名 Agent = 应答 agentId（8B-1a：@ 参与者时为被点 Agent，否则为主 Agent）；缺字段回落主 Agent
          const agentId = typeof d?.agentId === 'string' && d.agentId.length > 0 ? d.agentId : conversation!.agentId;
          const turn: ChatTurn = { turnId, turnNo: order.length + 1, taskId, agentId, agentName: nameOf(agentId), userMessage: text, taskStatus: typeof d?.taskStatus === 'string' ? d.taskStatus : 'queued', createdAt: new Date(ctx.now()).toISOString(), startedAt: null, terminalFailureClass: null, cancelReason: null, approval: null, queued: false, resuming: false, delegation: null };
          states.set(turnId, newState(turn));
          order = [...order, turnId];
          draft = '';
          feedback = { kind: 'success', text: CHAT_COPY.accepted };
        } else {
          feedback = { kind: 'error', text: CHAT_COPY.sendNoConversationId };
        }
      } else {
        // invalid_message 带服务端白话原因（8B-1a：被点的 Agent 不在本会话 / 不支持对话 / @ 后无内容）时附加
        feedback = { kind: 'error', text: `${CHAT_COPY.sendFailed}：${failureTextWithReason(res, res.kind === 'http' && res.code === 'invalid_message')}` };
      }
      render();
      syncTurns();
      syncPoller();
      await refresh();
    } finally {
      gate.release();
    }
  }

  /** 续跑（§4.4.2 / 8B-2 §12.5）：202 含 pid 或 queued:true 均按「已续跑」展示并建立本地在途态（投影仍 paused 的窗口内操作区收口，不重复 POST）；
   *  429 / 409 按码面文案，失败路径按钮保留可重试。
   *  target（8B-2）：'child' = 续跑子回合（body { target: 'child' }，在途态与反馈落在子卡片）；
   *  缺省 = 续跑该回合的任务——委托回合显式 body { target: 'root' }（有子任务等待时不交给服务端自动选择），未委托回合 body {}（行为不变） */
  async function resume(st: TurnState, opts: { target: 'child'; childTaskId: string } | Record<never, never> = {}): Promise<void> {
    const cs = 'target' in opts ? st.children.get(opts.childTaskId) : undefined;
    // 在途态按目标判定：续跑子回合看子卡片的在途态，主回合看回合的——两者互不影响（并发由写闸门与槽位回答）
    const inFlight = 'target' in opts ? (cs?.resuming ?? null) : st.resuming;
    if (inFlight !== null || ('target' in opts && cs === undefined) || !gate.acquire()) return;
    const isChild = 'target' in opts;
    try {
      const body: Record<string, string> = isChild ? { target: 'child' } : st.turn.delegation !== null ? { target: 'root' } : {};
      const res = await apiPost(`${base}/turns/${encodeURIComponent(st.turn.turnId)}/resume`, body, deps);
      if (res.ok) {
        const d = asRecord(res.data);
        const queued = d?.queued === true;
        const mode = queued ? 'queued' : 'pid';
        const fb: PageFeedback = { kind: 'success', text: isChild ? (queued ? CHAT_COPY.childQueued : CHAT_COPY.childResumed) : (queued ? CHAT_COPY.resumedQueued : CHAT_COPY.resumed) };
        const target = isChild && cs !== undefined ? cs.child.taskId : st.turn.taskId;
        setTurnFeedback(st, fb, target); // 成功反馈落在所属回合（子回合的续跑反馈同样挂在根回合卡片），并记下续跑目标
        if (isChild && cs !== undefined) cs.resuming = mode;
        else {
          st.logFile = typeof d?.logFile === 'string' ? d.logFile : null;
          st.resuming = mode;
        }
        // 批准反馈挂在页级时（批准按钮不带 turn-id）不会被回合反馈覆盖：续跑已发出，「可续跑」已过时，清掉
        if (feedback !== null && feedback.text === CHAT_COPY.approved) feedback = null;
      } else {
        const busy = res.kind === 'http' && res.code === 'portal_busy';
        // resume_target_ambiguous 的服务端说明列出候选子任务，面向用户：带上原因
        const text = busy ? `${UI_ERROR_TEXT.portal_busy}${CHAT_COPY.portalBusyHint}` : failureTextWithReason(res, res.kind === 'http' && res.code === 'resume_target_ambiguous');
        setTurnFeedback(st, { kind: 'error', text }, null);
      }
      render();
      await refresh();
    } finally {
      gate.release();
    }
  }

  /** 添加参与者（8B-1a §12.2）：POST …/participants { agentId }（幂等；仅对话形态 Agent，服务面二次校验）；未选择不发请求 */
  async function addParticipant(): Promise<void> {
    const agentId = participantDraft.trim();
    if (agentId.length === 0 || !gate.acquire()) return;
    try {
      const res = await apiPost(`${base}/participants`, { agentId }, deps);
      if (res.ok) {
        const d = asRecord(res.data);
        const list = Array.isArray(d?.participants) ? parseConversationDetail({ participants: d.participants }).participants : [];
        if (list.length > 0) participants = list;
        participantDraft = '';
        feedback = { kind: 'success', text: CHAT_COPY.participantAdded };
      } else {
        feedback = { kind: 'error', text: failureTextWithReason(res, true) }; // 原因 = Agent 不存在 / 不支持对话（服务端按 AgentId 给出）
      }
      render();
      await refresh();
    } finally {
      gate.release();
    }
  }

  /** 互谈操作（8C-2）：暂停 / 继续 / 停止 → POST /api/chat/discussions/:id/{action}（幂等，均 202）；停止先确认 */
  async function discussionAction(discussionId: string, action: 'pause' | 'resume' | 'stop'): Promise<void> {
    if (discussionId.length === 0 || !gate.acquire()) return;
    try {
      if (action === 'stop' && !ctx.confirmBox(CHAT_COPY.discussionStopConfirm)) return;
      const res = await apiPost(`/api/chat/discussions/${encodeURIComponent(discussionId)}/${action}`, {}, deps);
      const doneText = action === 'stop' ? CHAT_COPY.discussionStopDone : action === 'pause' ? CHAT_COPY.discussionPauseDone : CHAT_COPY.discussionResumeDone;
      feedback = res.ok ? { kind: 'success', text: doneText } : { kind: 'error', text: failureTextWithReason(res, true) };
      render();
      await refresh();
    } finally {
      gate.release();
    }
  }

  /** 插话（§4.5）：空白不发请求；成功后清空输入框并提示将在下一位发言时带入 */
  async function interject(discussionId: string): Promise<void> {
    const text = discussionText.trim();
    if (discussionId.length === 0 || text.length === 0) {
      feedback = { kind: 'error', text: CHAT_COPY.discussionInterjectNeedText };
      render();
      return;
    }
    if (!gate.acquire()) return;
    try {
      const res = await apiPost(`/api/chat/discussions/${encodeURIComponent(discussionId)}/interjections`, { text }, deps);
      if (res.ok) {
        discussionText = '';
        feedback = { kind: 'success', text: CHAT_COPY.discussionInterjectQueued };
      } else {
        feedback = { kind: 'error', text: failureTextWithReason(res, true) };
      }
      render();
      await refresh();
    } finally {
      gate.release();
    }
  }

  /** 发起互谈（§4.3）：表单不合法不发请求；合法 → POST { topic, participants, maxRounds }（进行中再发起由服务端 409 拒绝） */
  async function startDiscussion(): Promise<void> {
    const members = discussionMembers;
    const invalid = discussionStartError(discussionTopic, members, discussionRounds);
    if (invalid !== null) {
      feedback = { kind: 'error', text: invalid };
      render();
      return;
    }
    if (!gate.acquire()) return;
    try {
      const res = await apiPost(`${base}/discussions`, { topic: discussionTopic.trim(), participants: members, maxRounds: discussionRounds }, deps);
      if (res.ok) {
        discussionTopic = '';
        feedback = { kind: 'success', text: CHAT_COPY.discussionStartDone };
      } else {
        feedback = { kind: 'error', text: failureTextWithReason(res, true) };
      }
      render();
      await refresh();
    } finally {
      gate.release();
    }
  }

  /** 「调度排队回合」（N-P2-③ 手动兜底）：POST …/schedule，scheduledTurnIds 如实回显 */
  async function schedule(): Promise<void> {
    if (!gate.acquire()) return;
    try {
      const res = await apiPost(`${base}/schedule`, {}, deps);
      if (res.ok) {
        const d = asRecord(res.data);
        const ids = d !== null && Array.isArray(d.scheduledTurnIds) ? d.scheduledTurnIds.length : 0;
        feedback = { kind: 'success', text: `${CHAT_COPY.scheduled}（本次 ${ids} 个）` };
      } else {
        feedback = { kind: 'error', text: explainFailure(res) };
      }
      render();
      await refresh();
    } finally {
      gate.release();
    }
  }

  function onClick(ev: Event): void {
    const target = ev.target as { closest?: (sel: string) => { dataset: Record<string, string> } | null } | null;
    const hit = target?.closest?.('[data-action]');
    if (!hit) return;
    const action = hit.dataset.action;
    if (action === 'refresh' || action === 'retry') {
      void refresh(true); // 操作者显式刷新：清除本地续跑在途态（L-1）
      return;
    }
    if (action === 'schedule') {
      void schedule();
      return;
    }
    if (action === 'approve' || action === 'deny') {
      const requestId = ds(hit.dataset, 'request-id');
      if (requestId.length === 0) return;
      void write(action === 'approve' ? approveOp(requestId) : denyOp(requestId), (outcome) => {
        const turnId = ds(hit.dataset, 'turn-id');
        const st = states.get(turnId);
        const fb = outcomeFeedback(outcome, action === 'approve' ? CHAT_COPY.approved : CHAT_COPY.denied);
        if (st !== undefined && fb !== null) setTurnFeedback(st, fb, null);
        else feedback = fb;
      });
      return;
    }
    if (action === 'resume') {
      const requestId = ds(hit.dataset, 'request-id');
      const st = [...states.values()].find((x) => x.approval !== null && x.approval.requestId === requestId);
      if (requestId.length === 0 || st === undefined) return;
      void resume(st);
      return;
    }
    if (action === 'resume-child') {
      // 续跑子回合（8B-2 §12.5）：按钮带所属回合与子任务标识；在途态挂在子卡片（与根回合的续跑在途态互不影响）
      const st = states.get(ds(hit.dataset, 'turn-id'));
      const childTaskId = ds(hit.dataset, 'task-id');
      if (st === undefined || childTaskId.length === 0 || !st.children.has(childTaskId)) return;
      void resume(st, { target: 'child', childTaskId });
      return;
    }
    if (action === 'discussion-pause' || action === 'discussion-resume' || action === 'discussion-stop') {
      void discussionAction(ds(hit.dataset, 'discussion-id'), action === 'discussion-pause' ? 'pause' : action === 'discussion-resume' ? 'resume' : 'stop');
      return;
    }
    if (action === 'cancel-turn') {
      const taskId = ds(hit.dataset, 'task-id');
      if (taskId.length === 0) return;
      void write(cancelOp(taskId, ds(hit.dataset, 'task-status')), (outcome) => {
        feedback = outcome.ok ? { kind: 'success', text: `取消成功（mode=${String(asRecord(outcome.data)?.mode ?? '—')}）` } : outcomeFeedback(outcome, CHAT_COPY.cancelDone);
      });
    }
  }

  function onInput(ev: Event): void {
    const target = ev.target as { closest?: (sel: string) => { dataset: Record<string, string> } | null; value?: string; checked?: boolean } | null;
    const hit = target?.closest?.('[data-field]');
    if (!hit) return;
    const field = ds(hit.dataset, 'field');
    if (field === 'participant') {
      participantDraft = target?.value ?? '';
      return;
    }
    if (field === 'draft') {
      draft = target?.value ?? '';
      return;
    }
    if (field === 'discussion-topic') {
      discussionTopic = target?.value ?? '';
      return;
    }
    if (field === 'discussion-text') {
      discussionText = target?.value ?? '';
      return;
    }
    // 以下两项即时重绘（最多发言数 / 人数提示随选择变化）
    if (field === 'discussion-participant') {
      discussionMembers = [...toggleDiscussionParticipant(discussionMembers, target?.value ?? '', target?.checked === true)];
      discussionMembersTouched = true;
    } else if (field === 'discussion-rounds') {
      discussionRounds = Number(target?.value);
    } else {
      return;
    }
    render();
  }

  /** 表单分派（8B-1a）：按提交表单的 data-chat-form 区分「发送」与「添加参与者」；无表单标识（既有桩 / 程序化提交）按发送处理 */
  function onSubmit(ev: Event): void {
    ev.preventDefault();
    const target = ev.target as { closest?: (sel: string) => { dataset: Record<string, string> } | null } | null;
    const formDataset = target?.closest?.('[data-chat-form]')?.dataset ?? {};
    const form = ds(formDataset, 'chatForm');
    if (form === 'discussion-interject') {
      void interject(ds(formDataset, 'discussion-id'));
      return;
    }
    if (form === 'start-discussion') {
      void startDiscussion();
      return;
    }
    if (form === 'add-participant') {
      void addParticipant();
      return;
    }
    void send();
  }

  function onVisibility(ev?: Event): void {
    const t = (ev as { target?: { hidden?: boolean } } | undefined)?.target;
    const hidden = typeof t?.hidden === 'boolean' ? t.hidden : ctx.doc.hidden;
    poller.onVisibility(!hidden);
  }

  ctx.view.addEventListener('click', onClick);
  ctx.view.addEventListener('input', onInput);
  ctx.view.addEventListener('submit', onSubmit);
  ctx.doc.addEventListener('visibilitychange', onVisibility);
  render();
  void refresh();

  return {
    destroy(): void {
      stopped = true;
      syncTick(false);
      ctx.view.removeEventListener('click', onClick);
      ctx.view.removeEventListener('input', onInput);
      ctx.view.removeEventListener('submit', onSubmit);
      ctx.doc.removeEventListener('visibilitychange', onVisibility);
      poller.stop();
      for (const st of states.values()) {
        clearTimer(st);
        st.abort?.abort();
      }
    },
  };
}
