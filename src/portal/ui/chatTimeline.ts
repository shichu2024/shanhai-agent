// 第八阶段批次 8-2（设计 V0.3a §4.4.4 / §4.5；TASK-436；TASK-480 自 chatData.ts 拆出）：Trace 信封 → 时间线归并、
//   推流帧按 taskId 路由、子任务卡片视图合并（8B-1b，§12.4）、SSE data 解码。
//   第八阶段 8H（TASK-484）：失败标记与卡片共用失败说明；失败的调用条目以白话说明开头，不再露出子类名。
// 纪律：ui 树不得 import src/modules（tsconfig.portal-ui rootDir 约束）——TraceEnvelope 以本地形状承载。

import { SSE_EVENT_DONE, SSE_EVENT_ERROR, SSE_EVENT_TRACE, type SseEvent } from './sseParser.js';
import { clipChildReply } from '../childReply.js';
import { CHAT_COPY, asRecord, numOrNull, str, strOrNull, type ChatApproval, type ChatChild, type ChildLiveView } from './chatData.js';
import { failureExplanation } from './chatReplyText.js';
import { ownValue } from './lookup.js';

// ---------- Trace 信封 → 时间线 ----------

/** TraceEnvelope 本地形状（§4.4.4：event: trace 原样信封；载荷字段差异列按事件类型读取） */
export interface TraceEnvelopeLike {
  eventId: string;
  eventType: string;
  timestamp: string;
  callNo?: number;
  callKind?: string | null;
  [key: string]: unknown;
}

export interface ToolEntry {
  key: string;
  eventId: string;
  timestamp: string;
  kind: 'tool';
  callNo: number;
  toolId: string;
  riskLevel: string | null;
  status: 'requested' | 'ok' | 'denied' | 'failed';
  latencyMs: number | null;
  detail: string;
  /** 受限预览（8-3 落字段；本批恒 null → 视图显示「预览不可得」） */
  argsPreview: string | null;
  resultPreview: string | null;
}

export interface ModelEntry {
  key: string;
  eventId: string;
  timestamp: string;
  kind: 'model';
  callNo: number;
  modelId: string | null;
  latencyMs: number | null;
  usage: { inputTokens: number; outputTokens: number } | null;
  status: 'ok' | 'failed';
  detail: string;
}

export interface MarkerEntry {
  key: string;
  eventId: string;
  timestamp: string;
  kind: 'marker';
  text: string;
  childTaskId: string | null;
  /** approval_decided 的决议元数据（approvalOf 增量维护审批卡片状态用） */
  approval?: { requestId: string | null; decision: string };
}

/** approval_requested 的审批请求元数据（不进时间线展示；approvalOf 据此把卡片切到待审批） */
export interface ApprovalEntry {
  key: string;
  eventId: string;
  timestamp: string;
  kind: 'approval';
  requestId: string;
  toolId: string;
  timeoutAt: string | null;
  callRef: string | null;
}

export interface ReplyEntry {
  key: string;
  eventId: string;
  timestamp: string;
  kind: 'reply';
  text: string;
}

export type TimelineEntry = ToolEntry | ModelEntry | MarkerEntry | ApprovalEntry | ReplyEntry;

function isEnvelope(value: unknown): value is TraceEnvelopeLike {
  const row = asRecord(value);
  return row !== null && typeof row.eventId === 'string' && typeof row.eventType === 'string';
}

function callNoOf(env: TraceEnvelopeLike): number {
  return typeof env.callNo === 'number' ? env.callNo : 0;
}

/** 同 key（callKind:callNo）归并：首条条目的 eventId / timestamp 保留，其余字段由后续事件覆盖 */
function upsertEntry(entries: TimelineEntry[], key: string, make: () => TimelineEntry, merge: Record<string, unknown>): TimelineEntry[] {
  const at = entries.findIndex((e) => e.key === key);
  if (at < 0) return [...entries, make()];
  return [...entries.slice(0, at), { ...entries[at], ...merge } as TimelineEntry, ...entries.slice(at + 1)];
}

function toolEntry(env: TraceEnvelopeLike, key: string, status: ToolEntry['status'], extra: Partial<ToolEntry>): ToolEntry {
  return { key, eventId: env.eventId, timestamp: env.timestamp, kind: 'tool', callNo: callNoOf(env), toolId: str(env.toolId), riskLevel: null, status, latencyMs: null, detail: '', argsPreview: null, resultPreview: null, ...extra };
}

/**
 * 失败调用条目的开头（8H，TASK-484）：子类有白话说明 → 用说明代替子类名；
 * 说明登记为空串（= 与类别短语是同一件事）→ 用类别短语；子类未登记 → 保留子类名。
 */
function failureLead(subClass: string, failureClass: string): string {
  const text = ownValue(CHAT_COPY.failureSub, subClass);
  if (text === undefined) return subClass;
  if (text !== '') return text;
  return ownValue(CHAT_COPY.failureCardClass, failureClass) ?? subClass;
}

function failureDetail(env: TraceEnvelopeLike): string {
  const retry = env.willRetry === true ? '（将重试）' : '';
  return `${failureLead(str(env.subClass), str(env.failureClass))}：${str(env.message)}${retry}`;
}

function outputText(output: unknown): string {
  if (typeof output === 'string') return output;
  const rec = asRecord(output);
  if (rec === null) return '';
  return typeof rec.reply === 'string' ? rec.reply : JSON.stringify(rec);
}

function usageOf(usage: unknown): { inputTokens: number; outputTokens: number } | null {
  const rec = asRecord(usage);
  const inputTokens = numOrNull(rec?.inputTokens);
  const outputTokens = numOrNull(rec?.outputTokens);
  return inputTokens === null || outputTokens === null ? null : { inputTokens, outputTokens };
}

function pauseText(env: TraceEnvelopeLike): string {
  const reason = str(env.reason);
  if (reason === 'high_risk_tool') return CHAT_COPY.markerPausedApproval;
  if (reason === 'delegation_child_wait' && strOrNull(env.childTaskId) !== null) return CHAT_COPY.markerPausedDelegation;
  return `${CHAT_COPY.pausedPrefix}：${reason}`;
}

function decisionText(decision: string): string {
  if (decision === 'approved') return CHAT_COPY.markerApproved;
  if (decision === 'denied') return CHAT_COPY.markerDenied;
  if (decision === 'superseded') return CHAT_COPY.markerSuperseded;
  return `${CHAT_COPY.decisionPrefix}：${decision}`;
}

function marker(env: TraceEnvelopeLike, text: string, approval?: MarkerEntry['approval']): MarkerEntry {
  return { key: `marker:${env.eventId}`, eventId: env.eventId, timestamp: env.timestamp, kind: 'marker', text, childTaskId: strOrNull(env.childTaskId), ...(approval === undefined ? {} : { approval }) };
}

/**
 * Trace 信封 → 时间线条目归并（§4.5）：
 *   tool_call_requested → 工具卡片（requested）；tool_call_executed / policy_denied / attempt_failed(tool) 就地归并；
 *   model_call_completed / attempt_failed(model) → 模型条目；task_paused / approval_decided / task_resumed / task_failed / task_cancelled → 标记；
 *   approval_requested → 审批元数据条目（不展示，approvalOf 消费）；task_succeeded → 回复条目；其余事件不进时间线。
 */
export function reduceTimeline(entries: TimelineEntry[], env: TraceEnvelopeLike): TimelineEntry[] {
  const key = `${env.callKind === 'model' ? 'model' : 'tool'}:${callNoOf(env)}`;
  switch (env.eventType) {
    case 'tool_call_requested':
      return upsertEntry(entries, `tool:${callNoOf(env)}`, () => toolEntry(env, `tool:${callNoOf(env)}`, 'requested', { argsPreview: strOrNull(env.argsPreview) }), { status: 'requested', argsPreview: strOrNull(env.argsPreview) });
    case 'tool_call_executed':
      return upsertEntry(entries, `tool:${callNoOf(env)}`, () => toolEntry(env, `tool:${callNoOf(env)}`, 'ok', { riskLevel: strOrNull(env.riskLevel), latencyMs: numOrNull(env.latencyMs), resultPreview: strOrNull(env.resultPreview) }), { status: 'ok', riskLevel: strOrNull(env.riskLevel), latencyMs: numOrNull(env.latencyMs), resultPreview: strOrNull(env.resultPreview) });
    case 'policy_denied':
      return upsertEntry(entries, `tool:${callNoOf(env)}`, () => toolEntry(env, `tool:${callNoOf(env)}`, 'denied', { detail: `${str(env.reasonCode)}：${str(env.message)}` }), { status: 'denied', detail: `${str(env.reasonCode)}：${str(env.message)}` });
    case 'attempt_failed':
      if (env.callKind === 'model') {
        return upsertEntry(entries, key, () => ({ key, eventId: env.eventId, timestamp: env.timestamp, kind: 'model', callNo: callNoOf(env), modelId: null, latencyMs: null, usage: null, status: 'failed', detail: failureDetail(env) }), { status: 'failed', detail: failureDetail(env) });
      }
      return upsertEntry(entries, key, () => toolEntry(env, key, 'failed', { detail: failureDetail(env) }), { status: 'failed', detail: failureDetail(env) });
    case 'model_call_completed':
      return upsertEntry(entries, key, () => ({ key, eventId: env.eventId, timestamp: env.timestamp, kind: 'model', callNo: callNoOf(env), modelId: strOrNull(env.modelId), latencyMs: numOrNull(env.latencyMs), usage: usageOf(env.usage), status: 'ok', detail: '' }), { modelId: strOrNull(env.modelId), latencyMs: numOrNull(env.latencyMs), usage: usageOf(env.usage), status: 'ok' });
    case 'task_paused':
      return [...entries, marker(env, pauseText(env))];
    case 'task_delegated':
      return [...entries, marker(env, CHAT_COPY.markerDelegated)];
    case 'task_delegation_completed':
      return [...entries, marker(env, CHAT_COPY.markerDelegationCompleted)];
    case 'approval_requested':
      return [...entries, { key: `approval:${env.eventId}`, eventId: env.eventId, timestamp: env.timestamp, kind: 'approval', requestId: str(env.requestId), toolId: str(env.toolId), timeoutAt: strOrNull(env.timeoutAt), callRef: strOrNull(env.callRef) }];
    case 'approval_decided':
      return [...entries, marker(env, decisionText(str(env.decision)), { requestId: strOrNull(env.requestId), decision: str(env.decision) })];
    case 'task_resumed':
      return [...entries, marker(env, CHAT_COPY.markerResumed)];
    case 'task_failed':
      return [...entries, marker(env, failureExplanation(`${str(env.failureClass)}(${str(env.subClass)})`, null))];
    case 'task_cancelled':
      return [...entries, marker(env, failureExplanation(null, strOrNull(env.cancelReason)))];
    case 'task_succeeded':
      return [...entries, { key: `reply:${env.eventId}`, eventId: env.eventId, timestamp: env.timestamp, kind: 'reply', text: outputText(env.output) }];
    default:
      return entries;
  }
}

/**
 * 标记事件 → 回合状态（流期间回合投影不刷新，卡片状态徽章由标记事件推进；done 帧再以服务端状态收口）。
 * 非标记事件 → null（不改状态）。
 */
export function statusOfEvent(eventType: string): string | null {
  switch (eventType) {
    case 'task_started': return 'running';
    case 'task_resumed': return 'running';
    case 'task_paused': return 'paused';
    case 'task_succeeded': return 'succeeded';
    case 'task_failed': return 'failed';
    case 'task_cancelled': return 'cancelled';
    default: return null;
  }
}

/**
 * 推流帧路由（8B-1b §12.4）：信封 taskId 命中已知子任务 → child；根任务帧 / 不带 taskId 的旧帧 / 未知 taskId → root
 * （不新增帧类型，仅按 taskId 区分；未知 taskId 按根处理以免旧帧被误丢弃）。
 */
export function frameTarget(rootTaskId: string, envelope: TraceEnvelopeLike, knownChildIds: ReadonlySet<string>): 'root' | 'child' {
  const taskId = envelope.taskId;
  return typeof taskId === 'string' && taskId !== rootTaskId && knownChildIds.has(taskId) ? 'child' : 'root';
}

/** 子任务卡片视图合并：流内值优先（status / approval / reply），缺项回落投影。流内回答与服务端投影同一展示上限（childReply.ts） */
export function mergeChildView(base: ChatChild, live: ChildLiveView): ChatChild {
  const withStatus = live.status === null ? base : { ...base, status: live.status };
  const withApproval = live.approval === null ? withStatus : { ...withStatus, approval: live.approval };
  if (live.reply === '') return withApproval;
  return { ...withApproval, ...clipChildReply(live.reply) };
}

/** 最终回复 = task_succeeded.output（§4.5）；无该事件 → 空串 */
export function replyOf(entries: ReadonlyArray<TimelineEntry>): string {
  const hit = [...entries].reverse().find((e) => e.kind === 'reply');
  return hit === undefined ? '' : hit.text;
}

/**
 * 审批卡片状态（§4.5）：回合投影 approval 为基线，流期间由 approval_requested / approval_decided 增量更新——
 * approval_requested 切为新的待审批请求；approval_decided 同 requestId 只改 decision / decidedAt，不同 requestId 视为新请求。
 */
export function approvalOf(entries: ReadonlyArray<TimelineEntry>, fallback: ChatApproval | null): ChatApproval | null {
  let approval = fallback;
  for (const e of entries) {
    if (e.kind === 'approval') {
      approval = { requestId: e.requestId, toolId: e.toolId, decision: 'pending', decidedAt: null, timeoutAt: e.timeoutAt, callRef: e.callRef };
    } else if (e.kind === 'marker' && e.approval !== undefined) {
      const meta = e.approval;
      if (meta.requestId !== null && (approval === null || approval.requestId !== meta.requestId)) {
        approval = { requestId: meta.requestId, toolId: approval?.toolId ?? '', decision: meta.decision, decidedAt: e.timestamp, timeoutAt: approval?.timeoutAt ?? null, callRef: approval?.callRef ?? null };
      } else if (approval !== null) {
        approval = { ...approval, decision: meta.decision, decidedAt: e.timestamp };
      }
    }
  }
  // 同一审批请求：流内只见到 approval_requested（挂起后页面不再读流）而回合投影（服务端真源）已决议 → 以投影决议为准。
  // 仅当流内派生态仍为 pending 时采用投影：决议单向（pending → approved / denied / superseded，不回退），
  // 故流内已见的决议不会被较旧的投影快照（仍 pending）覆盖。
  if (approval !== null && fallback !== null && approval.requestId === fallback.requestId && approval.decision === 'pending' && fallback.decision !== 'pending') {
    approval = { ...approval, decision: fallback.decision, decidedAt: fallback.decidedAt };
  }
  return approval;
}

// ---------- SSE data 解码 ----------

export type DecodedFrame =
  | { kind: 'trace'; envelope: TraceEnvelopeLike }
  | { kind: 'done'; taskStatus: string }
  | { kind: 'error'; message: string }
  | { kind: 'ignored' };

/** 按帧类型解码 data（JSON）；坏 JSON / 非对象 / 其它 event → ignored（服务端对坏行同样跳过不关流，前端对等） */
export function decodeSseData(frame: SseEvent): DecodedFrame {
  let parsed: unknown;
  try {
    parsed = JSON.parse(frame.data);
  } catch {
    return { kind: 'ignored' };
  }
  const row = asRecord(parsed);
  if (row === null) return { kind: 'ignored' };
  if (frame.event === SSE_EVENT_TRACE) {
    return isEnvelope(row) ? { kind: 'trace', envelope: row } : { kind: 'ignored' };
  }
  if (frame.event === SSE_EVENT_DONE) return { kind: 'done', taskStatus: str(row.taskStatus) };
  if (frame.event === SSE_EVENT_ERROR) return { kind: 'error', message: str(row.message) || CHAT_COPY.streamErrorFallback };
  return { kind: 'ignored' };
}
