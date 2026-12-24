import type http from 'node:http';
import type Database from 'better-sqlite3';
import type { Runtime } from '../runtime.js';
import type { TaskStatus } from '../types.js';
import { apiErrorPayload, apiErrorStatus } from './errormap.js';
import { parseEvidenceRefs } from './view/evidenceRefs.js';
import { CAPABILITY_KINDS, type CapabilityRow } from '../modules/capabilityRegistry.js';
import { buildCapabilityTrend } from '../modules/trend.js';
import { buildAgentInsight } from '../modules/insight.js';
import { buildAgentReport } from '../modules/report.js';
import { queryT1 } from '../evidence.js';
import type { ResumeService } from './resume.js';
import { ChatError, type ChatService, type ResumeResult } from './chatService.js';
import { delegatedChildIds, delegationProjection, type ChatApprovalProjection } from './chatDelegation.js';
import { delegateTargetsOf, parseResumeTarget, resolveResumeTarget } from './chatOrchestration.js';
import { CHAT_STREAM_HEADERS, openChatStream, type ChatStreamIo } from './chatStream.js';
import type { ConversationRow, ConversationTurnRow } from '../modules/conversation.js';
// TASK-339：服务端状态集复用 ui/taskFilters 单声明源（纯逻辑模块，无 DOM 顶层副作用）——
// SERVER_STATUSES（筛选白名单）/ CANCELLABLE_STATUSES（cancel 前置），不再持有字面量副本。
import { CANCELLABLE_STATUSES, SERVER_STATUSES } from './ui/taskFilters.js';

// 第六阶段批次一（§4.2）+ 批次二（读面全景）+ 批次三（§4.3 写面）：API handler。
// 读面：参数解析 → 调用 Runtime 只读函数 → JSON 响应。纪律：门户层零正则二次处理（展示存储字节原样，§6-6）；
// A-37 读端点返回体与 CLI JSON 输出深度相等。零写入（D-48）：evolution 端点不执行 CLI 的惰性聚合
// （aggregateRepeatedFailures 是写路径）；capability/insight 的 derived 惰性重算为 §4.2 既有语义。
// 写面（A-33 基准=§4.3 旗标映射表）：全部经既有 Manager（零旁路）；by=portal.operatorId ?? 'portal'
// （事件 payload 不改，who 字段即来源标记）。

export function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
  res.end(JSON.stringify(body));
}

/** 结构化错误（TASK-398 / F-11）：路径参数畸形百分号编码 → errormap 400 `invalid_path_encoding`
 *  （此前 decodeURIComponent 的 URIError 落 errormap 末尾兜底 → 500 internal_error）。
 *  message 面向最终用户、不含技术概念（码表外的码前端按「如实展示 code 与 message」呈现；前端请求路径恒经
 *  encodeURIComponent，正常使用不触达本码）。 */
export class PathEncodingError extends Error {
  readonly code = 'invalid_path_encoding';

  constructor() {
    super('请求地址格式不正确，无法找到对应内容');
    this.name = 'PathEncodingError';
  }
}

/** 路径参数解码：全部带 :id 路由（GET + POST）统一经此入口——畸形编码抛 PathEncodingError，由 server 错误兜底经 errormap 转 HTTP 400 */
function decodePathId(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new PathEncodingError();
  }
}

function intQuery(query: URLSearchParams, key: string): number | undefined | 'invalid' {
  const raw = query.get(key);
  if (raw === null) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) return 'invalid';
  return n;
}

const TASK_STATUSES = new Set<string>(SERVER_STATUSES);
const CAPABILITY_STATUSES = new Set(['candidate', 'active', 'retired']);

/** capability 列表行投影——与 CLI `capability list` 输出形状逐键一致（A-37，cli.ts 同款投影） */
export function capabilityListRow(r: CapabilityRow): Record<string, unknown> {
  // TASK-157：防御解析——malformed 原直接抛（端点异常）；非数组形态 → []（evidencePending=true）
  const evidenceRefs = parseEvidenceRefs(r.evidenceRefs);
  return {
    capabilityId: r.capabilityId,
    agentId: r.agentId,
    kind: r.kind,
    origin: r.origin,
    statement: r.statement,
    statementDigest: r.statementDigest,
    status: r.status,
    evidenceRefs,
    evidencePending: evidenceRefs.length === 0,
    createdAt: r.createdAt,
    decidedAt: r.decidedAt,
    decidedBy: r.decidedBy,
  };
}

/** EvidenceStore 结果值错误（ok:false 值形态，非异常）→ HTTP：not_found→404 / not_implemented→501 */
function sendEvidenceResult(
  res: http.ServerResponse,
  result: { ok: false; code: string; ref: string; kind: string; message: string },
  status: (code: string) => number,
): void {
  sendJson(res, status(result.code), result);
}

/** 写面上下文（server 装配）：操作者标识 + resume 执行面 */
export interface ApiWriteContext {
  operatorId?: string;
  resume: ResumeService;
  /** 第八阶段 8-1b：对话执行底座（cli.ts 注入同一实例；未装配时 /api/chat/* 回 409 chat_not_configured） */
  chat?: ChatService;
  /** 缺省对话 Agent（显式注入；chat.* 配置接线归 8-3，本层不读配置键） */
  chatDefaultAgentId?: string;
  /** Provider 描述（显式注入；缺省 unconfigured） */
  chatProvider?: ChatProviderInfo;
}

// ---------- 第八阶段 8-1b：/api/chat 七端点（设计 V0.3 §4.4.1–§4.4.4） ----------

export interface ChatProviderInfo {
  name: string;
  demo: boolean;
}

/** provider 缺省：本批无 chat.* 配置（归 8-3） */
const DEFAULT_CHAT_PROVIDER: ChatProviderInfo = { name: 'unconfigured', demo: false };
/** 会话列表分页：limit 缺省 50、上限 200 */
const CHAT_PAGE_DEFAULT_LIMIT = 50;
const CHAT_PAGE_MAX_LIMIT = 200;

/** 对话端点请求体参数校验（直发 400 bad_request） */
export class ChatRequestError extends Error {
  readonly code = 'bad_request';

  constructor(message: string) {
    super(message);
    this.name = 'ChatRequestError';
  }
}

/** 8C-1（§6.5）：插话请求体校验——text 须为字符串（空白 / 超长由 interject 以 invalid_message 拒绝） */
function interjectionResult(chat: ChatService, discussionId: string, body: Record<string, unknown>): Record<string, unknown> {
  const text = body.text;
  if (typeof text !== 'string') throw new ChatRequestError('text 须为字符串');
  return { ...chat.discussions.interject(discussionId, text) };
}

function requireChat(ctx: ApiWriteContext): ChatService {
  if (ctx.chat === undefined) throw new ChatError('对话执行底座未装配', 'chat_not_configured');
  return ctx.chat;
}

function optionalString(body: Record<string, unknown>, key: string): string | undefined {
  const value = body[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new ChatRequestError(`${key} 须为字符串`);
  return value;
}

function chatConversation(rt: Runtime, rawId: string): ConversationRow {
  const conversationId = decodePathId(rawId);
  const row = rt.conversations.getConversation(conversationId);
  if (row === null) throw new ChatError(`会话不存在：${conversationId}`, 'conversation_not_found');
  return row;
}

function chatTurn(rt: Runtime, conversationId: string, rawTurnId: string): ConversationTurnRow {
  const turnId = decodePathId(rawTurnId);
  const turn = rt.conversations.turnsOf(conversationId).find((t) => t.turnId === turnId);
  if (turn === undefined) throw new ChatError(`回合不存在：${turnId}`, 'turn_not_found');
  return turn;
}

/** 8B-1a：Agent 名称索引（agentId → 已发布画像 name；未发布 / 未知回落 agentId）。回合署名与参与者投影共用 */
function agentNameOf(rt: Runtime): (agentId: string) => string {
  const names = new Map(rt.registry.listReleasedAgentProfiles().map((p) => [p.agentId, p.name]));
  return (agentId: string): string => names.get(agentId) ?? agentId;
}

/** 8B-1a：会话参与者投影 participants[]（agentId + role + name；主 Agent 在前） */
function participantsProjection(rt: Runtime, conversationId: string): { agentId: string; role: string; name: string }[] {
  const nameOf = agentNameOf(rt);
  return rt.conversations.participantsOf(conversationId).map((p) => ({ agentId: p.agentId, role: p.role, name: nameOf(p.agentId) }));
}

/** 审批请求投影（回合 approval 与子任务 approval 同形）：最近一条；decision=superseded → null */
function approvalProjectionOf(rt: Runtime, taskId: string): ChatApprovalProjection | null {
  const latest = rt.approvals.latestForTask(taskId);
  return latest !== null && latest.decision !== 'superseded'
    ? { requestId: latest.requestId, toolId: latest.toolId, decision: latest.decision, decidedAt: latest.decidedAt, timeoutAt: latest.timeoutAt, callRef: latest.callRef }
    : null;
}

/** 回合投影（§4.4.1）：approval = 该回合最近一条审批请求（decision=superseded → null）；
 *  delegation = 委托投影（8B-1b §12.4：根 Trace 无 task_delegated → null；否则 childTaskIds + children[]，见 chatDelegation.ts）；
 *  queued = 该回合任务此刻在 ChatService 的内存调度队列中（排队续跑的回合任务行保持 paused，入队状态只在内存——TASK-448 O-1）；
 *  agentId / agentName = 回合任务的 Agent 及其名称（8B-1a：@ 回合即被点 Agent，不再取会话主 Agent）；
 *  resuming = 续跑已出队占槽、任务行尚未离开 Paused 的派发窗口（TASK-449 ①：不再呈现为「可续跑」）；
 *  children[].queued / resuming = 子回合续跑的排队 / 派发窗口（8B-2 §12.5，与回合同口径） */
function turnProjection(rt: Runtime, turn: ConversationTurnRow, queuedTaskIds: ReadonlySet<string>, nameOf: (agentId: string) => string, slotTaskId: string | null): Record<string, unknown> {
  const task = rt.tasks.getTask(turn.taskId);
  // 8E / TASK-479 R1：已运行时长的起点 = 本段最近一次起跑。任务行 startedAt 只在首次 Queued→Running 写入（续跑不刷新，
  // 它还是任务级超时的锚点），所以续跑后取根 Trace 最新一条 task_resumed 的时间；没有该事件（首次运行）回落 startedAt。
  // 同一次 Trace 读取同时供委托投影使用，不重复读。
  const events = rt.trace.readEvents(turn.taskId);
  let resumedAt: string | null = null;
  for (const event of events) if (event.eventType === 'task_resumed') resumedAt = event.timestamp;
  const schedulingOf = (taskId: string): { queued: boolean; resuming: boolean } => ({ queued: queuedTaskIds.has(taskId), resuming: slotTaskId === taskId && rt.tasks.getTask(taskId).status === 'paused' });
  return {
    turnId: turn.turnId,
    turnNo: turn.turnNo,
    taskId: turn.taskId,
    agentId: task.agentId,
    agentName: nameOf(task.agentId),
    userMessage: turn.userMessage,
    taskStatus: task.status,
    createdAt: turn.createdAt,
    startedAt: resumedAt ?? task.startedAt, // 8E / TASK-479：本段最近一次起跑的时刻（只读；续跑后为最新 task_resumed 的时间，否则任务行 startedAt；未开始运行为 null）
    terminalFailureClass: task.terminalFailureClass,
    cancelReason: task.cancelReason,
    approval: approvalProjectionOf(rt, turn.taskId),
    delegation: delegationProjection({
      getTask: (childTaskId) => rt.tasks.getTask(childTaskId),
      latestApproval: (childTaskId) => approvalProjectionOf(rt, childTaskId),
      childTraceFile: (childTaskId) => rt.trace.traceFile(childTaskId),
      nameOf,
      scheduling: schedulingOf,
    }, events),
    queued: queuedTaskIds.has(turn.taskId),
    resuming: schedulingOf(turn.taskId).resuming,
  };
}

/** 续跑响应（§4.4.1）：同步 spawn → { ok, taskId, pid, logFile }；入队 → { ok, taskId, queued: true }；
 *  已在槽位的幂等重入（TASK-449 ②）→ { ok, taskId, queued: false } */
function resumeBody(result: ResumeResult): Record<string, unknown> {
  if (result.queued) return { ok: true, taskId: result.taskId, queued: true };
  return result.pid === undefined
    ? { ok: true, taskId: result.taskId, queued: false }
    : { ok: true, taskId: result.taskId, pid: result.pid, logFile: result.logFile };
}

/** SSE 响应适配：ServerResponse → 推流 I/O */
export function sseIoOf(res: http.ServerResponse): ChatStreamIo {
  return {
    write: (frame) => res.write(frame),
    onDrain: (fn) => res.on('drain', fn),
    onClose: (fn) => res.on('close', fn),
    end: () => res.end(),
    abort: () => res.destroy(), // 慢消费者：销毁连接并丢弃未写出的缓冲
  };
}

/** 任务来源四态（第八阶段 8-2，设计 V0.3a §4.8；仅 GET /api/tasks 附加键，不进 TaskRow） */
export type TaskSource = 'chat' | 'chat-demo' | 'delegate' | 'cli';

/**
 * 任务来源判定（§4.8）：parentTaskId 非空 → 委托；否则 conversation_turn 命中 → 对话（agentId 以 -demo 结尾 → 对话·演示）；否则 CLI。
 */
export function taskSourcesOf(rt: Runtime, rows: ReadonlyArray<{ taskId: string; agentId: string; parentTaskId: string | null }>): Record<string, TaskSource> {
  const chatIds = rt.conversations.taskIdsOf(rows.map((r) => r.taskId));
  const out: Record<string, TaskSource> = {};
  for (const row of rows) {
    if (row.parentTaskId) out[row.taskId] = 'delegate';
    else if (chatIds.has(row.taskId)) out[row.taskId] = row.agentId.endsWith('-demo') ? 'chat-demo' : 'chat';
    else out[row.taskId] = 'cli';
  }
  return out;
}

/** GET 读面路由（批次 6-1：tasks / approvals；批次 6-2：读面全景；批次 6-3：resume-log）。返回 false = 未命中路由。 */
export function handleApiGet(rt: Runtime, pathname: string, query: URLSearchParams, res: http.ServerResponse, ctx: ApiWriteContext): boolean {
  if (pathname === '/api/tasks') {
    const limit = intQuery(query, 'limit');
    const offset = intQuery(query, 'offset');
    if (limit === 'invalid' || offset === 'invalid') {
      sendJson(res, 400, { ok: false, code: 'bad_request', message: 'limit/offset 必须为非负整数' });
      return true;
    }
    const status = query.get('status');
    if (status !== null && !TASK_STATUSES.has(status)) {
      sendJson(res, 400, { ok: false, code: 'bad_request', message: `未知 status 过滤值：${status}` });
      return true;
    }
    const listed = rt.tasks.listTasks({
      ...(status !== null ? { status: status as TaskStatus } : {}),
      ...(query.get('agentId') !== null ? { agentId: query.get('agentId') ?? undefined } : {}),
      ...(limit !== undefined ? { limit } : {}),
      ...(offset !== undefined ? { offset } : {}),
    });
    // 第八阶段 8-2（设计 V0.3a §4.8）：附加键 sources（计算在 API 层，TaskRow 与 /api/tasks/:id 返回体不变——A-37 读端点与 CLI 深度相等）
    sendJson(res, 200, { ...listed, sources: taskSourcesOf(rt, listed.tasks) });
    return true;
  }
  const taskMatch = /^\/api\/tasks\/([^/]+)$/.exec(pathname);
  if (taskMatch) {
    sendJson(res, 200, rt.tasks.getTask(decodePathId(taskMatch[1])));
    return true;
  }
  if (pathname === '/api/approvals') {
    const pending = query.get('pending');
    sendJson(res, 200, rt.approvals.list(pending === 'true' ? { pendingOnly: true } : {}));
    return true;
  }
  const approvalMatch = /^\/api\/approvals\/([^/]+)$/.exec(pathname);
  if (approvalMatch) {
    sendJson(res, 200, rt.approvals.show(decodePathId(approvalMatch[1])));
    return true;
  }

  // ---------- 批次 6-2：读面全景（§4.2） ----------

  const taskEventsMatch = /^\/api\/tasks\/([^/]+)\/events$/.exec(pathname);
  if (taskEventsMatch) {
    const taskId = decodePathId(taskEventsMatch[1]);
    rt.tasks.getTask(taskId); // 不存在 → 抛「任务不存在」→ 404（与 /api/tasks/:id 同语义）
    sendJson(res, 200, rt.trace.readEvents(taskId)); // 时间线：事件原样
    return true;
  }

  const taskEvidenceMatch = /^\/api\/tasks\/([^/]+)\/evidence$/.exec(pathname);
  if (taskEvidenceMatch) {
    const result = rt.evidence.taskEvidence(decodePathId(taskEvidenceMatch[1]));
    if (!result.ok) {
      sendEvidenceResult(res, result, apiErrorStatus);
      return true;
    }
    sendJson(res, 200, result);
    return true;
  }

  const evidenceMatch = /^\/api\/evidence\/(.+)$/.exec(pathname);
  if (evidenceMatch) {
    // ref 语法非法时 show 内抛 EvidenceRefError(invalid_ref) → errormap → 400
    const result = rt.evidence.show(decodePathId(evidenceMatch[1]));
    if (!result.ok) {
      sendEvidenceResult(res, result, apiErrorStatus);
      return true;
    }
    sendJson(res, 200, result); // payload 逐字节原样（§9-1：不二次脱敏）
    return true;
  }

  if (pathname === '/api/capabilities') {
    const kind = query.get('kind');
    if (kind !== null && !(CAPABILITY_KINDS as readonly string[]).includes(kind)) {
      sendJson(res, 400, { ok: false, code: 'bad_request', message: `未知 kind 过滤值（封闭枚举 ${CAPABILITY_KINDS.join('/')}）：${kind}` });
      return true;
    }
    const status = query.get('status');
    if (status !== null && !CAPABILITY_STATUSES.has(status)) {
      sendJson(res, 400, { ok: false, code: 'bad_request', message: `未知 status 过滤值（candidate/active/retired）：${status}` });
      return true;
    }
    const rows = rt.capabilities.list({
      ...(query.get('agent') !== null ? { agent: query.get('agent') ?? undefined } : {}),
      ...(kind !== null ? { kind } : {}),
      ...(status !== null ? { status } : {}),
    });
    sendJson(res, 200, rows.map(capabilityListRow));
    return true;
  }

  const agentMatch = /^\/api\/agents\/([^/]+)\/(card|trend|insight|report)$/.exec(pathname);
  if (agentMatch) {
    const agentId = decodePathId(agentMatch[1]);
    const db = (rt as unknown as { db: Database.Database }).db;
    if (agentMatch[2] === 'card') {
      sendJson(res, 200, rt.registry.agentCard(agentId, query.get('versionId') ?? undefined));
      return true;
    }
    if (agentMatch[2] === 'trend') {
      const bucket = query.get('bucket');
      // bucket 原样透传：非法值由 buildCapabilityTrend 抛 TrendError(invalid_bucket) → 400（不静默回退缺省）
      const trend = buildCapabilityTrend(db, rt.trace, agentId, {
        ...(query.get('since') !== null ? { since: query.get('since') ?? undefined } : {}),
        ...(query.get('until') !== null ? { until: query.get('until') ?? undefined } : {}),
        ...(bucket !== null ? { bucket: bucket as 'day' | 'week' } : {}),
      });
      sendJson(res, 200, trend);
      return true;
    }
    if (agentMatch[2] === 'insight') {
      const insight = buildAgentInsight(
        { db, trace: rt.trace, registry: rt.registry, capabilities: rt.capabilities },
        agentId,
        {
          ...(query.get('versionId') !== null ? { versionId: query.get('versionId') ?? undefined } : {}),
          ...(query.get('since') !== null ? { since: query.get('since') ?? undefined } : {}),
        },
      );
      sendJson(res, 200, insight);
      return true;
    }
    // report：与 CLI `agent report` 同款 T1 采样注入（健康面板 P95 实测）
    const report = buildAgentReport(db, agentId, {
      ...(query.get('since') !== null ? { since: query.get('since') ?? undefined } : {}),
      t1: (taskId) => queryT1(rt, taskId),
    });
    sendJson(res, 200, report);
    return true;
  }

  if (pathname === '/api/evolution') {
    // 零写入（D-48）：不执行 CLI 的惰性聚合（aggregateRepeatedFailures 是写路径）——
    // 未 settle 库上门户读返回既有清单；聚合责任在 CLI / 显式操作（语义成文于批次 6-2 交付）。
    sendJson(res, 200, rt.evolutions.list());
    return true;
  }

  const evolutionMatch = /^\/api\/evolution\/([^/]+)$/.exec(pathname);
  if (evolutionMatch) {
    const row = rt.evolutions.get(decodePathId(evolutionMatch[1]));
    if (!row) {
      sendJson(res, 404, { ok: false, code: 'not_found', message: `演进候选不存在：${decodePathId(evolutionMatch[1])}` });
      return true;
    }
    sendJson(res, 200, row);
    return true;
  }

  // ---------- 批次 6-3：resume-log 读端点（§4.3） ----------

  const resumeLogMatch = /^\/api\/tasks\/([^/]+)\/resume-log$/.exec(pathname);
  if (resumeLogMatch) {
    const taskId = decodePathId(resumeLogMatch[1]);
    const found = ctx.resume.readLog(taskId); // taskId 非法 → ResumeError(invalid_task_id) → 400
    if (found === null) {
      sendJson(res, 404, { ok: false, code: 'not_found', message: `该任务无 resume 日志：${taskId}` });
      return true;
    }
    sendJson(res, 200, { ok: true, taskId, logFile: found.logFile, content: found.content, truncated: found.truncated });
    return true;
  }

  // ---------- 第八阶段 8-1b：/api/chat 读面（§4.4.1） ----------

  if (pathname === '/api/chat/bootstrap') {
    const chat = requireChat(ctx);
    sendJson(res, 200, {
      ok: true,
      defaultAgentId: ctx.chatDefaultAgentId ?? null,
      // 8B-1a：增 name / chatCompatible（候选筛选由前端按 chatCompatible 做）；8B-2：增 delegateTargets（已发布 Spec 的 task-delegate 静态白名单，§12.3）
      agents: rt.registry.listReleasedAgentProfiles().map((p) => ({ ...p, delegateTargets: delegateTargetsOf(rt.registry.getVersion(p.versionId)?.specSnapshot) })),
      provider: ctx.chatProvider ?? DEFAULT_CHAT_PROVIDER,
      busy: chat.slotState() !== null,
      hasPendingQueue: chat.queuedTaskIds().length > 0,
    });
    return true;
  }

  if (pathname === '/api/chat/conversations') {
    requireChat(ctx);
    const limit = intQuery(query, 'limit');
    const offset = intQuery(query, 'offset');
    if (limit === 'invalid' || offset === 'invalid' || (limit !== undefined && limit > CHAT_PAGE_MAX_LIMIT)) {
      sendJson(res, 400, { ok: false, code: 'bad_request', message: `limit/offset 须为整数（limit ≤ ${CHAT_PAGE_MAX_LIMIT}，offset ≥ 0）` });
      return true;
    }
    sendJson(res, 200, {
      ok: true,
      conversations: rt.conversations.listConversations({ limit: limit ?? CHAT_PAGE_DEFAULT_LIMIT, offset: offset ?? 0 }),
      total: rt.conversations.countConversations(),
    });
    return true;
  }

  const chatConversationMatch = /^\/api\/chat\/conversations\/([^/]+)$/.exec(pathname);
  if (chatConversationMatch) {
    const chat = requireChat(ctx);
    const conversation = chatConversation(rt, chatConversationMatch[1]);
    const queuedTaskIds = new Set(chat.queuedTaskIds());
    const slotTaskId = chat.slotState()?.taskId ?? null;
    const nameOf = agentNameOf(rt);
    // 8C-1（§6.1）：回合的互谈角色（普通回合 → null）；discussions[] = 会话互谈投影
    const discussionByTask = new Map(rt.conversations.discussionTurnsOf(conversation.conversationId).map((d) => [d.taskId, d]));
    const turns = rt.conversations.turnsOf(conversation.conversationId).map((turn) => {
      const d = discussionByTask.get(turn.taskId);
      const discussion = d === undefined ? null : { discussionId: d.discussionId, seqNo: d.seqNo, role: d.role, speakerAgentId: d.speakerAgentId, roundNo: d.roundNo };
      return { ...turnProjection(rt, turn, queuedTaskIds, nameOf, slotTaskId), discussion };
    });
    // 8B-1a：participants[]（§12.2；存量会话由迁移回填 / 读时合成给出主 Agent）
    sendJson(res, 200, {
      ok: true,
      conversation,
      participants: participantsProjection(rt, conversation.conversationId),
      turns,
      discussions: chat.discussions.discussionsOf(conversation.conversationId),
    });
    return true;
  }

  const chatStreamMatch = /^\/api\/chat\/conversations\/([^/]+)\/turns\/([^/]+)\/stream$/.exec(pathname);
  if (chatStreamMatch) {
    requireChat(ctx);
    const conversation = chatConversation(rt, chatStreamMatch[1]);
    const turn = chatTurn(rt, conversation.conversationId, chatStreamMatch[2]);
    const taskId = turn.taskId;
    // 404 判定先于 writeHead（错误经 errormap 出 JSON）；此后流内错误以 event: error 帧承载
    res.writeHead(200, CHAT_STREAM_HEADERS);
    openChatStream(
      {
        taskId, turnId: turn.turnId, traceFile: rt.trace.traceFile(taskId), readStatus: () => rt.tasks.getTask(taskId).status,
        childTraceFile: (childTaskId) => rt.trace.traceFile(childTaskId), // 8B-1b：多 Trace 尾读聚合
      },
      sseIoOf(res),
    );
    return true;
  }

  return false;
}

/** 统一 API 错误出口（errormap 映射；Manager 抛出的结构化错误在此转 HTTP） */
export function sendApiError(res: http.ServerResponse, err: unknown): void {
  const { status, body } = apiErrorPayload(err);
  sendJson(res, status, body);
}

// ---------- 批次 6-3：POST 写面路由（§4.3 旗标映射表；A-33 判定基准） ----------

/** POST 写面路由。返回 false = 未命中路由（→ 404）。Content-Type 强制已由 server 前置完成（415，P1-2-②）。 */
export function handleApiPost(rt: Runtime, pathname: string, body: Record<string, unknown>, res: http.ServerResponse, ctx: ApiWriteContext): boolean {
  const who = ctx.operatorId ?? 'portal'; // who 字段即来源标记（§4.3，事件 payload 不改）

  const approveMatch = /^\/api\/approvals\/([^/]+)\/approve$/.exec(pathname);
  if (approveMatch) {
    // ≡ `approval approve <id> --detach`：只写 decision（任务保持 Paused；迁移权归 resume 进程）
    const requestId = decodePathId(approveMatch[1]);
    const { taskId } = rt.approvals.approve(requestId, who);
    sendJson(res, 200, { ok: true, requestId, taskId, decision: 'approved', taskStatus: rt.tasks.getTask(taskId).status });
    return true;
  }

  const denyMatch = /^\/api\/approvals\/([^/]+)\/deny$/.exec(pathname);
  if (denyMatch) {
    // ≡ `approval deny <id> [--reason <t>]`：任务终态 cancelled(approval_denied)
    const requestId = decodePathId(denyMatch[1]);
    const reason = typeof body.reason === 'string' && body.reason.length > 0 ? body.reason : undefined;
    const { taskId } = rt.approvals.deny(requestId, who, reason);
    sendJson(res, 200, { ok: true, requestId, taskId, decision: 'denied', taskStatus: 'cancelled', cancelReason: 'approval_denied' });
    return true;
  }

  const cancelMatch = /^\/api\/tasks\/([^/]+)\/cancel$/.exec(pathname);
  if (cancelMatch) {
    // graceful≡`task cancel <id>`；force≡`task cancel <id> --force`（body.mode 显式二选一）
    const taskId = decodePathId(cancelMatch[1]);
    const mode = body.mode;
    if (mode !== 'graceful' && mode !== 'force') {
      sendJson(res, 400, { ok: false, code: 'bad_request', message: `mode 必须为 graceful 或 force（收到：${JSON.stringify(mode ?? null)}）` });
      return true;
    }
    const row = rt.tasks.getTask(taskId); // 不存在 → 抛「任务不存在」→ 404
    if (row.status === 'running' && mode === 'graceful') {
      // 前置校验（D-47/P3-1）：跨进程 graceful 在 Manager 内抛非结构化 Error——服务端直接 409，不进入 Manager
      sendJson(res, 409, {
        ok: false,
        code: 'cross_process_graceful_unsupported',
        message: `任务 ${taskId} 由独立进程执行中，仅支持强制中止（mode=force：下一个原子调用边界生效，模型调用不打断）`,
      });
      return true;
    }
    if (!(CANCELLABLE_STATUSES as readonly string[]).includes(row.status)) {
      // 前置校验（TASK-339，TASK-338 走查 P2-①）：终态 / created 在 Manager 内抛非结构化 Error——
      // 服务端直接 409 invalid_state（业务拒绝 ≠ 服务端故障），文案与 Manager cancel() 抛错逐字同源
      sendJson(res, 409, {
        ok: false,
        code: 'invalid_state',
        message: `任务 ${taskId} 状态为 ${row.status}，不可取消`,
      });
      return true;
    }
    const result = rt.tasks.cancel(taskId, who, { force: mode === 'force' });
    sendJson(res, 200, { ok: true, ...result });
    return true;
  }

  // ---------- 第八阶段 8-1b：/api/chat 写面（§4.4.1 / §4.4.2） ----------

  if (pathname === '/api/chat/messages') {
    const chat = requireChat(ctx);
    const text = body.text;
    if (typeof text !== 'string') throw new ChatError('消息须为非空字符串', 'invalid_message'); // 空串 / 超长由 accept 与契约校验拒绝
    // Agent 解析三级：请求 agentId → 门户缺省 → 两者皆无由 accept 抛 chat_not_configured（既有会话沿用会话级绑定）
    const requestAgentId = optionalString(body, 'agentId');
    const conversationId = optionalString(body, 'conversationId');
    const accepted = chat.accept(text, {
      ...(requestAgentId !== undefined
        ? { agentId: requestAgentId }
        : ctx.chatDefaultAgentId !== undefined ? { agentId: ctx.chatDefaultAgentId } : {}),
      ...(conversationId !== undefined ? { conversationId } : {}),
    });
    sendJson(res, 202, { ok: true, conversationId: accepted.conversationId, turnId: accepted.turnId, taskId: accepted.taskId, agentId: accepted.agentId, taskStatus: rt.tasks.getTask(accepted.taskId).status });
    return true;
  }

  // 8B-1a（§12.2 / §12.3）：加入会话参与者——仅对话形态的已发布 Agent；幂等（重复添加返回当前参与者列表）；无 DELETE 端点（→ 404 not_found）。
  const chatParticipantsMatch = /^\/api\/chat\/conversations\/([^/]+)\/participants$/.exec(pathname);
  if (chatParticipantsMatch) {
    requireChat(ctx);
    const conversation = chatConversation(rt, chatParticipantsMatch[1]);
    const agentId = body.agentId;
    if (typeof agentId !== 'string' || agentId.length === 0) {
      sendJson(res, 400, { ok: false, code: 'bad_request', message: 'agentId 须为非空字符串' });
      return true;
    }
    const profile = rt.registry.agentProfile(agentId);
    if (profile === null) {
      sendJson(res, 400, { ok: false, code: 'bad_request', message: `Agent「${agentId}」不存在或尚未发布，无法加入会话` });
      return true;
    }
    if (!profile.chatCompatible) {
      sendJson(res, 400, { ok: false, code: 'bad_request', message: `Agent「${agentId}」不支持对话，无法加入会话` });
      return true;
    }
    rt.conversations.addParticipant(conversation.conversationId, agentId);
    sendJson(res, 200, { ok: true, participants: participantsProjection(rt, conversation.conversationId) });
    return true;
  }

  const chatResumeMatch = /^\/api\/chat\/conversations\/([^/]+)\/turns\/([^/]+)\/resume$/.exec(pathname);
  if (chatResumeMatch) {
    const chat = requireChat(ctx);
    const conversation = chatConversation(rt, chatResumeMatch[1]);
    const turn = chatTurn(rt, conversation.conversationId, chatResumeMatch[2]);
    // 8B-2 §12.5：可选 body { target: 'root' | 'child' }——显式指定 / 缺省按状态自动（恰一个子任务等待续跑 → 子；否则根）；
    // 判不出唯一目标 → 409 resume_target_ambiguous（不猜）。子回合续跑以独立子进程续跑该子任务（同一槽位与队列）。
    const requested = parseResumeTarget(body, (message) => new ChatRequestError(message));
    const childIds = delegatedChildIds(rt.trace.readEvents(turn.taskId));
    const resolved = resolveResumeTarget({
      rootStatus: rt.tasks.getTask(turn.taskId).status,
      children: childIds.map((childTaskId) => ({ taskId: childTaskId, status: rt.tasks.getTask(childTaskId).status })),
    }, requested, turn.taskId);
    if (!resolved.ok) throw new ChatError(resolved.message, resolved.code);
    // 前置六项由服务面承担（§4.4.2），结构化错误经 errormap 出 404 / 409 / 429
    sendJson(res, 202, resumeBody(resolved.target === 'child' ? chat.resumeChild(resolved.taskId) : chat.resume(resolved.taskId)));
    return true;
  }

  const chatScheduleMatch = /^\/api\/chat\/conversations\/([^/]+)\/schedule$/.exec(pathname);
  if (chatScheduleMatch) {
    const chat = requireChat(ctx);
    const conversation = chatConversation(rt, chatScheduleMatch[1]);
    const taskIds = new Set(rt.conversations.turnsOf(conversation.conversationId).map((t) => t.taskId));
    const scheduledTurnIds = chat.queuedTaskIds().filter((id) => taskIds.has(id)); // 调度触发前该会话仍在队列的回合
    chat.schedule(); // 显式调度触发（手动兜底，§5.7）；推流 tick 不触发调度
    sendJson(res, 202, { ok: true, scheduledTurnIds });
    return true;
  }

  // ---------- 第八阶段 8C-1：互谈写面（设计 V0.4 §6 / §7） ----------

  // §6.1 发起互谈：校验 → 同事务落开场回合任务 + 互谈行 → 入队调度；参数 / 准入错误 → 400 invalid_discussion；同会话已有进行中互谈 → 409
  const discussionStartMatch = /^\/api\/chat\/conversations\/([^/]+)\/discussions$/.exec(pathname);
  if (discussionStartMatch) {
    const chat = requireChat(ctx);
    const conversation = chatConversation(rt, discussionStartMatch[1]);
    sendJson(res, 202, { ok: true, ...chat.discussions.start(conversation.conversationId, body) });
    return true;
  }

  // §7.2 / §7.3 / §6.5：停止（mode=graceful|abort）/ 暂停 / 继续 / 插话（body { text }）
  const discussionOpMatch = /^\/api\/chat\/discussions\/([^/]+)\/(stop|pause|resume|interjections)$/.exec(pathname);
  if (discussionOpMatch) {
    const chat = requireChat(ctx);
    const discussionId = decodePathId(discussionOpMatch[1]);
    const op = discussionOpMatch[2];
    const result =
      op === 'stop'
        ? chat.discussions.stop(discussionId, body)
        : op === 'pause'
          ? chat.discussions.pause(discussionId)
          : op === 'resume'
            ? chat.discussions.resume(discussionId)
            : interjectionResult(chat, discussionId, body);
    sendJson(res, 202, result);
    return true;
  }

  const resumeMatch = /^\/api\/tasks\/([^/]+)\/resume$/.exec(pathname);
  if (resumeMatch) {
    const taskId = decodePathId(resumeMatch[1]);
    const turn = rt.conversations.turnOfTask(taskId);
    if (turn !== null) {
      // 8-1b 旧入口收口（TASK-424 反方 P2-④）：回合任务转发 ChatService.resume——占槽位、刷 executor、经前置校验；
      // 槽位占用 → 入队 202 queued（沿「HTTP 立即返回不阻塞」语义），旁路并发度 1 随之消失。
      // R1 P3-⑤：执行底座未装配时对回合任务拒绝（409 chat_not_configured），不回落 spawnResume 旁路
      const chat = requireChat(ctx);
      sendJson(res, 202, resumeBody(chat.resume(taskId, { onBusy: 'enqueue' })));
      return true;
    }
    // 非回合任务（CLI / 委托）：行为不变 ≡ `task run --resume <id> --resumed-by manual-resume`（detached spawn，D-46）；HTTP 立即返回不阻塞
    rt.tasks.getTask(taskId); // 不存在 → 404；状态校验留给子进程（重复 resume 第二子进程 CAS 失败退出，A-36）
    const spawned = ctx.resume.spawnResume(taskId, who); // taskId 非法 → ResumeError(invalid_task_id) → 400
    sendJson(res, 200, { ok: true, taskId, spawned: true, resumedBy: 'manual-resume', pid: spawned.pid, logFile: spawned.logFile });
    return true;
  }

  if (pathname === '/api/portal/crash-recovery') {
    // 显式崩溃恢复（P1-1 逃生侧，A-35 口径 / 8-0 终审 R1 订正）：既有 rt.startup('portal') 全段 recover（零旁路）——
    // 索引对账、孤儿快照清理、pending superseded 与 CLI startup 全段相同；另加「操作者确认覆写活性判据」
    // （force）：本接口的含义就是操作者确认进程已不存在，故终局化全部 Running——含心跳新鲜者（与 8-0 之前一致）。
    // 自动路径在 owner 进程死后 60s 内不恢复（死区），该逃生侧是其即时出口。
    // 不新增请求体参数：本端点恒为强制语义。
    const report = rt.startup('portal', { force: true });
    sendJson(res, 200, { ok: true, report });
    return true;
  }

  return false;
}
