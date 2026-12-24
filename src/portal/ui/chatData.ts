// 第八阶段批次 8-2（设计 V0.3a §4.1.2 / §4.4.1 / §4.4.4 / §4.5；TASK-436）：Chat 数据面纯函数——
//   bootstrap / 会话列表 / 会话详情的防御式解析（UI 侧不信任应答形状，TASK-375/397 同口径：坏形状降级不抛错）、
//   回合判定（在途 / 僵尸排队 / 失联）、重连退避、回复围栏切分、失败说明去技术化、Trace 信封 → 时间线归并、
//   SSE data 解码、「调度排队回合」按钮触发条件、界面文案单声明（含文案守卫：不得出现「正在输入 / 正在生成」「自动路由」）。
//   委托投影解析 / 推流帧按 taskId 路由 / 子任务卡片视图合并 / 委托交接标记（8B-1b，§12.4）。
// 纪律：ui 树不得 import src/modules（tsconfig.portal-ui rootDir 约束）——TraceEnvelope / TaskStatus 均以本地形状承载。

import { CANCELLABLE_STATUSES, RUNNING_STALE_MS } from './taskFilters.js';
import { SSE_EVENT_DONE, SSE_EVENT_ERROR, SSE_EVENT_TRACE, type SseEvent } from './sseParser.js';
import { clipChildReply } from '../childReply.js';
import { formatTimestamp } from './format.js';

// ---------- 终态集（同口径复刻锚点：src/types.ts TERMINAL_STATUSES；ui 树不越 rootDir，与 taskDetailPage.ts 同款） ----------

export const TERMINAL_STATUSES: ReadonlySet<string> = new Set(['succeeded', 'failed', 'cancelled']);

/** 在途回合（historyBlock 受理时刻快照口径）：= 可取消集 {queued, running, paused}（taskFilters 单声明源） */
export function isInFlight(status: string): boolean {
  return (CANCELLABLE_STATUSES as readonly string[]).includes(status);
}

/** 僵尸排队阈值：queued 超过 10 分钟且无子进程（与 RUNNING_STALE_MS 同值同口径） */
export const QUEUED_STALE_MS = RUNNING_STALE_MS;

// ---------- 界面文案（单声明源；tests/wp8-2-chat-data 文案守卫约束） ----------

export const CHAT_COPY = {
  /** 输入框占位（§4.1.2：与运行态文案统一，不得出现「正在输入 / 正在生成」类暗示） */
  composerPlaceholder: '回复在处理完成后一次显示',
  composerRunning: '回复在处理完成后一次显示',
  composerLabel: '消息',
  sendButton: '发送',
  newConversation: '新对话',
  refresh: '刷新',
  accepted: '已受理',
  turnStatusText: {
    queued: '已受理，排队等待执行',
    running: '回合执行中',
    paused: '回合已暂停',
  } as Record<string, string>,
  /** 状态说明（§4.1.2）：Agent 由用户显式选择（路由目标集 = 已发布 Spec 静态白名单，N-P2-④）；provider 名随 bootstrap 显示 */
  agentExplicit: 'Agent 由用户显式选择，不做自动分配；对话模型：',
  agentUnselected: '— 请选择 Agent —',
  demoBanner: '演示模式（模型为演示提供方，回复为样例）',
  setupGuide: '尚无可用的对话 Agent——请先注册并发布对话 Agent，再刷新本页',
  /** 首次使用指引分支（8-3，§4.5）：按 bootstrap.provider.demo 二选一，文案只提示、不自动注册 */
  setupGuideDemo: '演示模式：请先手动注册并发布 specs/chat-worker-demo.json 与 specs/chat-assistant-demo.json（本页不会自动注册），再刷新本页',
  setupGuideProduction: '生产模式：请先手动注册并发布 specs/chat-assistant.json（本页不会自动注册），再刷新本页',
  childTaskLink: '子任务详情',
  approvalsLink: '审批页',
  listTitle: '会话',
  listEmpty: '尚无会话——在右侧输入第一条消息开始',
  listTruncated: '仅显示最近 50 个会话',
  untitled: '（无标题）',
  historyExcluded: '上一轮仍在处理中：本条不含上一轮上下文（发送后排队，待上一轮结束执行）',
  scheduleButton: '调度排队回合',
  scheduled: '已触发调度（排队回合将由门户按序拉起）',
  disconnectedBanner: '回合显示运行中但执行进程已退出且超过 10 分钟无进展（失联）——请到任务详情页核对，确认后可执行显式崩溃恢复',
  zombieQueued: '该回合排队超过 10 分钟仍未执行，可取消后重发',
  cancelDone: '已取消',
  fallbackPolling: '推流已结束但回合未收尾，已回落为定时刷新状态（回合未结束）',
  previewUnavailable: '预览不可得',
  toolRequested: '已请求',
  toolOk: '成功',
  toolDenied: '被策略拒绝',
  toolFailed: '失败',
  markerPausedApproval: '已挂起：等待审批',
  markerPausedDelegation: '子任务等待处置（请先在子任务详情页 / 审批页完成处置，再回到本页续跑）',
  markerApproved: '审批已批准',
  markerDenied: '审批已驳回',
  markerSuperseded: '审批请求已作废',
  markerResumed: '已续跑',
  approvalPending: '等待审批——批准后回合保持暂停，需点「续跑」',
  /** 已批准说明文案由回合状态派生（返修 R1-P2-①）：仅 paused 且无本地在途态时才引导「续跑」 */
  approvalApproved: '审批已批准——可续跑',
  approvalApprovedResuming: '审批已批准——回合续跑中',
  approvalApprovedQueued: '审批已批准——续跑已排队',
  approvalApprovedDone: '审批已批准',
  approvalDenied: '审批已驳回——回合已取消',
  approved: '审批已批准，可续跑',
  denied: '审批已驳回',
  resumed: '已续跑（门户已拉起续跑子进程）',
  resumedQueued: '已续跑（排队中）',
  portalBusyHint: '（槽位被占用，可稍后重试）',
  sendNoConversationId: '消息已受理，但应答未含会话 ID——请刷新会话列表查看',
  sendFailed: '发送失败',
  failureModel: '模型调用失败',
  failureTool: '工具执行失败',
  failurePolicy: '被策略拦截（审批超时或权限限制）',
  failureRuntime: '执行进程意外退出，已被恢复机制标记为失败',
  failureOutput: '输出未通过约定校验',
  failureInput: '输入未通过约定校验',
  failureSpec: '规格装载失败',
  failureUnknown: '回合执行失败',
  cancelUser: '用户取消',
  cancelApprovalDenied: '审批被驳回，回合已取消',
  cancelApprovalTimeout: '审批超时，回合已取消',
  cancelAbort: '被中止',
  cancelSuperseded: '被新的回合取代',
  cancelInternalCleanup: '回合未能启动，已被系统清理',
  streamErrorFallback: '推流错误',
  timelineTitle: '过程时间线',
  linksTitle: '链接',
  taskLink: '任务详情',
  evidenceLink: '证据链',
  logLabel: '续跑日志',
  modelEntry: '模型调用',
  tokenUsage: 'token',
  cancelledPrefix: '已取消',
  pausedPrefix: '已暂停',
  decisionPrefix: '审批已决议',
  /** 会话参与者 + @ 点对点（8B-1a，§12.1 / §12.2 / §12.6） */
  participantsTitle: '对话参与者',
  participantRole: { primary: '主 Agent', member: '参与者' } as Record<string, string>,
  participantUnselected: '— 选择对话 Agent —',
  addParticipant: '添加参与者',
  participantAdded: '已添加对话参与者',
  participantsNoCandidates: '没有其他可添加的对话 Agent',
  mentionHint: '想让指定的参与者回应，可在消息开头 @ 它，例如「@agent-id 你的问题」；不加 @ 时由主 Agent 回应',
  /** 委托子任务卡片（8B-1b，§12.4 / §12.6） */
  childrenTitle: '委托子任务',
  childReplyTitle: '子任务回答',
  childReplyTruncated: '子任务回答过长，已截断——完整内容见子任务详情',
  markerDelegated: '已委托子任务',
  markerDelegationCompleted: '子任务委托已结束',
  /** 对话内「先子后父」编排（8B-2，§12.5 / §12.7 ③④） */
  childApprovalPending: '子任务等待审批——批准后子任务保持暂停，可续跑子回合',
  childApprovalApproved: '子任务审批已批准——可续跑子回合',
  childResumeButton: '续跑子回合',
  childResuming: '子回合续跑中',
  childQueued: '子回合续跑已排队',
  childResumed: '子回合已续跑（门户已拉起续跑子进程）',
  childConfirmDeny: '驳回该子任务的审批请求？子任务将被取消，主回合可续跑',
  /** 根回合：仍有子回合未结束 → 先处置子任务，根不出「续跑」 */
  rootWaitingChildren: '子任务等待处置——请先在子任务卡片内批准 / 驳回或续跑子回合，全部结束后再续跑主回合',
  /** 根回合：子回合全部结束（终态）且根审批已批准 →「续跑主回合」 */
  rootAfterChildren: '子回合已结束，续跑主回合',
  /** 路由 Agent 的静态委托白名单说明（§12.3：来自已发布 Spec，添加参与者不扩大） */
  delegateTargetsLabel: '可委托给',
  delegateTargetsHint: '可委托范围来自 Agent 已发布规格里的静态白名单；添加对话参与者不会扩大它',
  /** Agent 互谈（8C-2，8C 设计 §4.5 / 附录 C）：卡片、发起表单、插话 / 停止 / 暂停 / 继续 */
  discussionTitle: '互谈',
  discussionStatusRunning: '进行中',
  discussionStatusPaused: '已暂停',
  discussionStatusEnded: '已结束',
  discussionEndRoundsExhausted: '轮次已用完',
  discussionEndUserStopped: '发起人已停止',
  discussionEndWallClockExceeded: '超出时间上限',
  discussionEndBudgetExhausted: '超出预算上限',
  discussionEndNoProgress: '本轮无人成功发言',
  discussionNextLabel: '下一位',
  discussionWaitingNext: '等待下一位发言',
  discussionInterjection: '用户插话',
  discussionPauseNote: '暂停在当前发言结束后生效；暂停期间不计时',
  discussionPausePending: '将在当前发言结束后暂停',
  discussionInterjectQueued: '将在下一位发言时带入',
  discussionPendingInterjections: '待带入的插话',
  discussionAdmission: '互谈参与者只可使用只读工具（风险等级 L0）；带逐次审批工具（L3）的 Agent 可以参加，审批仍逐次进行。发起时校验，出现带副作用工具的参与者会被拒绝。',
  discussionMaxTurnsLabel: '最多发言数',
  discussionNeedParticipants: '请至少选择 2 位参与者（最多 4 位）',
  discussionInvalidForm: '请填写议题并选择 2–4 位参与者',
  discussionInterjectNeedText: '请输入插话内容',
  discussionStartDone: '互谈已发起',
  discussionPauseDone: '已请求暂停',
  discussionResumeDone: '已继续互谈',
  discussionStopDone: '互谈已停止',
  discussionSummaryTitle: '回复（主持人总结）',
  discussionSummaryPending: '互谈结束后由主持人总结',
  discussionSummaryNone: '本次互谈没有主持人总结',
  discussionRoleOpening: '主持人开场',
  discussionRoleReply: '发言',
  discussionRoleSummary: '主持人总结',
  discussionProcess: '过程',
  discussionTaskLink: '发言任务',
  discussionTopicLabel: '议题',
  discussionTopicPlaceholder: '请参与者讨论的事项',
  discussionParticipantsLabel: '参与者',
  discussionRoundsLabel: '轮数',
  discussionStartButton: '发起互谈',
  discussionPauseButton: '暂停',
  discussionResumeButton: '继续',
  discussionStopButton: '停止',
  discussionStopConfirm: '停止这次互谈？当前发言结束后不再推进，也不会生成总结',
  discussionInterjectPlaceholder: '插话内容，将在下一位发言时带入',
  discussionInterjectButton: '插话',
  // 运行中回合进度行（8E / 8B-0 §5.3）：{elapsed} = 已运行时长；{time} = 最近事件时间
  turnElapsed: '已运行 {elapsed}',
  turnLastEvent: '最近事件 {time}',
  turnLastEventFallback: '尚无事件（显示回合创建时间）{time}',
} as const;

// ---------- 应答形状 ----------

export interface ChatAgentOption {
  agentId: string;
  versionId: string;
  version: number;
  /** Spec identity.name；缺失回落 agentId（8B-1a） */
  name: string;
  /** 对话形态：输入约定要求 message 字符串 ∧ 输出约定要求 reply 字符串（8B-1a，服务面同一判定） */
  chatCompatible: boolean;
  /** 已发布 Spec 中 task-delegate 的静态白名单（8B-2，§12.3）；未声明 → [] */
  delegateTargets: string[];
}

export interface ChatBootstrap {
  defaultAgentId: string | null;
  agents: ChatAgentOption[];
  providerName: string;
  demo: boolean;
  busy: boolean;
  hasPendingQueue: boolean;
}

export interface ChatConversation {
  conversationId: string;
  agentId: string;
  title: string | null;
  createdAt: string;
  lastTurnAt: string | null;
}

export interface ChatApproval {
  requestId: string;
  toolId: string;
  decision: string;
  decidedAt: string | null;
  timeoutAt: string | null;
  callRef: string | null;
}

export interface ChatTurn {
  turnId: string;
  turnNo: number;
  taskId: string;
  agentId: string;
  /** 回合执行 Agent 的名称（署名渲染；缺失回落 agentId） */
  agentName: string;
  userMessage: string;
  taskStatus: string;
  createdAt: string;
  /** 本段最近一次起跑的时刻（服务端投影：首次运行 = 任务行进入 running 的时刻；续跑后 = 最近一次续跑起跑）；未开始运行为 null */
  startedAt: string | null;
  terminalFailureClass: string | null;
  cancelReason: string | null;
  approval: ChatApproval | null;
  /** 该回合任务此刻在调度队列中（服务面投影；TASK-448 O-1）。排队续跑的回合 taskStatus 仍为 paused，须看本字段 */
  queued: boolean;
  /** 续跑派发窗口（TASK-449 ①）：续跑已出队占槽、任务行尚未离开 paused——此刻不可再次续跑 */
  resuming: boolean;
  /** 委托投影（8B-1b）：回合任务未委托（或服务端未给 / 形状不对）→ null */
  delegation: ChatDelegation | null;
}

/** 委托子任务投影（8B-1b）：状态 / 失败类别 / 取消原因来自任务读接口；reply = 子 Trace 最后一条 task_succeeded 的 output */
export interface ChatChild {
  taskId: string;
  agentId: string;
  agentName: string;
  status: string;
  terminalFailureClass: string | null;
  cancelReason: string | null;
  reply: string | null;
  replyTruncated: boolean;
  approval: ChatApproval | null;
  /** 子回合续跑的排队 / 派发窗口（8B-2，口径同回合） */
  queued: boolean;
  resuming: boolean;
}

export interface ChatDelegation {
  /** 按根 Trace 中 task_delegated 出现顺序（去重）；有声明无任务行的子任务只在清单、不在 children */
  childTaskIds: string[];
  children: ChatChild[];
}

/** 流内子任务卡片视图更新（缺项 = null / 空串 → 保留投影值） */
export interface ChildLiveView {
  status: string | null;
  approval: ChatApproval | null;
  reply: string;
}

/** 会话参与者（8B-1a）：role = primary（主 Agent，即 conversation.agentId）| member */
export type ChatParticipantRole = 'primary' | 'member';

export interface ChatParticipant {
  agentId: string;
  role: ChatParticipantRole;
  name: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function strOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function numOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function parseBootstrap(data: unknown): ChatBootstrap {
  const row = asRecord(data);
  const agents = Array.isArray(row?.agents) ? row.agents : [];
  return {
    defaultAgentId: strOrNull(row?.defaultAgentId),
    agents: agents.map(asRecord).filter((a): a is Record<string, unknown> => a !== null && typeof a.agentId === 'string').map((a) => ({ agentId: str(a.agentId), versionId: str(a.versionId), version: numOrNull(a.version) ?? 0, name: str(a.name) || str(a.agentId), chatCompatible: a.chatCompatible === true, delegateTargets: Array.isArray(a.delegateTargets) ? a.delegateTargets.filter((t): t is string => typeof t === 'string') : [] })),
    providerName: str(asRecord(row?.provider)?.name) || 'unconfigured',
    demo: Boolean(asRecord(row?.provider)?.demo),
    busy: Boolean(row?.busy),
    hasPendingQueue: Boolean(row?.hasPendingQueue),
  };
}

function asConversation(value: unknown): ChatConversation | null {
  const row = asRecord(value);
  if (row === null || typeof row.conversationId !== 'string' || typeof row.agentId !== 'string') return null;
  return { conversationId: row.conversationId, agentId: row.agentId, title: strOrNull(row.title), createdAt: str(row.createdAt), lastTurnAt: strOrNull(row.lastTurnAt) };
}

export function parseConversationList(data: unknown): { conversations: ChatConversation[]; total: number } {
  const row = asRecord(data);
  const conversations = Array.isArray(row?.conversations) ? row.conversations.map(asConversation).filter((c): c is ChatConversation => c !== null) : [];
  return { conversations, total: numOrNull(row?.total) ?? conversations.length };
}

function asApproval(value: unknown): ChatApproval | null {
  const row = asRecord(value);
  if (row === null || typeof row.requestId !== 'string') return null;
  return { requestId: row.requestId, toolId: str(row.toolId), decision: str(row.decision), decidedAt: strOrNull(row.decidedAt), timeoutAt: strOrNull(row.timeoutAt), callRef: strOrNull(row.callRef) };
}

function asTurn(value: unknown): ChatTurn | null {
  const row = asRecord(value);
  if (row === null || typeof row.turnId !== 'string' || typeof row.taskId !== 'string') return null;
  return {
    turnId: row.turnId,
    turnNo: numOrNull(row.turnNo) ?? 0,
    taskId: row.taskId,
    agentId: str(row.agentId),
    agentName: str(row.agentName) || str(row.agentId),
    userMessage: str(row.userMessage),
    taskStatus: str(row.taskStatus),
    createdAt: str(row.createdAt),
    startedAt: strOrNull(row.startedAt),
    terminalFailureClass: strOrNull(row.terminalFailureClass),
    cancelReason: strOrNull(row.cancelReason),
    approval: asApproval(row.approval),
    queued: row.queued === true, // 缺失 / 非布尔值一律按 false
    resuming: row.resuming === true,
    delegation: asDelegation(row.delegation),
  };
}

function asChild(value: unknown): ChatChild | null {
  const row = asRecord(value);
  if (row === null || typeof row.taskId !== 'string') return null;
  const agentId = str(row.agentId);
  return {
    taskId: row.taskId,
    agentId,
    agentName: str(row.agentName) || agentId || row.taskId,
    status: str(row.status),
    terminalFailureClass: strOrNull(row.terminalFailureClass),
    cancelReason: strOrNull(row.cancelReason),
    reply: strOrNull(row.reply),
    replyTruncated: row.replyTruncated === true,
    approval: asApproval(row.approval),
    queued: row.queued === true,
    resuming: row.resuming === true,
  };
}

/** 委托投影（8B-1b）：须为对象且 childTaskIds 为字符串数组，否则 → null；children 坏形状条目丢弃 */
function asDelegation(value: unknown): ChatDelegation | null {
  const row = asRecord(value);
  if (row === null || !Array.isArray(row.childTaskIds)) return null;
  const childTaskIds = row.childTaskIds.filter((id): id is string => typeof id === 'string');
  const children = Array.isArray(row.children) ? row.children.map(asChild).filter((c): c is ChatChild => c !== null) : [];
  return { childTaskIds, children };
}

function asParticipant(value: unknown): ChatParticipant | null {
  const row = asRecord(value);
  if (row === null || typeof row.agentId !== 'string') return null;
  return { agentId: row.agentId, role: row.role === 'primary' ? 'primary' : 'member', name: str(row.name) || row.agentId };
}

/** 一条互谈发言（会话详情投影 discussions[].speeches[]；8C-2 只读） */
export interface ChatDiscussionSpeech {
  seqNo: number;
  role: 'opening' | 'reply' | 'summary';
  speakerAgentId: string;
  /** 总结位不属于任何一轮，服务端固定给 0 */
  roundNo: number;
  turnId: string;
  taskId: string;
  taskStatus: string;
  interjections: string[];
  /** 仅任务成功时有值 */
  reply: string | null;
}

export interface ChatDiscussion {
  discussionId: string;
  status: 'running' | 'paused' | 'ended';
  roundNo: number;
  maxRounds: number;
  moderatorAgentId: string;
  participants: string[];
  endReason: string | null;
  summaryTurnId: string | null;
  pendingInterjections: number;
  topic: string;
  maxTurns: number;
  currentTurnId: string;
  pauseRequested: boolean;
  pendingInterjectionTexts: string[];
  speeches: ChatDiscussionSpeech[];
}

function discussionRoleOf(value: unknown): ChatDiscussionSpeech['role'] {
  if (value === 'opening') return 'opening';
  if (value === 'summary') return 'summary';
  return 'reply';
}

function discussionStatusOf(value: unknown): ChatDiscussion['status'] {
  if (value === 'running') return 'running';
  if (value === 'paused') return 'paused';
  return 'ended';
}

function strArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

function asSpeech(value: unknown): ChatDiscussionSpeech | null {
  const row = asRecord(value);
  if (row === null || typeof row.speakerAgentId !== 'string' || typeof row.taskId !== 'string') return null;
  return {
    seqNo: numOrNull(row.seqNo) ?? 0,
    role: discussionRoleOf(row.role),
    speakerAgentId: row.speakerAgentId,
    roundNo: numOrNull(row.roundNo) ?? 0,
    turnId: str(row.turnId),
    taskId: row.taskId,
    taskStatus: str(row.taskStatus),
    interjections: strArray(row.interjections),
    reply: strOrNull(row.reply),
  };
}

function asDiscussion(value: unknown): ChatDiscussion | null {
  const row = asRecord(value);
  if (row === null || typeof row.discussionId !== 'string') return null;
  return {
    discussionId: row.discussionId,
    status: discussionStatusOf(row.status),
    roundNo: numOrNull(row.roundNo) ?? 0,
    maxRounds: numOrNull(row.maxRounds) ?? 0,
    moderatorAgentId: str(row.moderatorAgentId),
    participants: strArray(row.participants),
    endReason: strOrNull(row.endReason),
    summaryTurnId: strOrNull(row.summaryTurnId),
    pendingInterjections: numOrNull(row.pendingInterjections) ?? 0,
    topic: str(row.topic),
    maxTurns: numOrNull(row.maxTurns) ?? 0,
    currentTurnId: str(row.currentTurnId),
    pauseRequested: row.pauseRequested === true,
    pendingInterjectionTexts: strArray(row.pendingInterjectionTexts),
    speeches: Array.isArray(row.speeches) ? row.speeches.map(asSpeech).filter((s): s is ChatDiscussionSpeech => s !== null) : [],
  };
}

export interface ChatConversationDetail {
  conversation: ChatConversation | null;
  turns: ChatTurn[];
  /** 服务端未给（旧门户）或形状不对 → []（控制器回落 [主 Agent]） */
  participants: ChatParticipant[];
  /** 会话里的互谈（8C-2 只读投影）；形状不对 → [] */
  discussions: ChatDiscussion[];
}

export function parseConversationDetail(data: unknown): ChatConversationDetail {
  const row = asRecord(data);
  const turns = Array.isArray(row?.turns) ? row.turns.map(asTurn).filter((t): t is ChatTurn => t !== null) : [];
  const participants = Array.isArray(row?.participants) ? row.participants.map(asParticipant).filter((p): p is ChatParticipant => p !== null) : [];
  const discussions = Array.isArray(row?.discussions) ? row.discussions.map(asDiscussion).filter((d): d is ChatDiscussion => d !== null) : [];
  return { conversation: asConversation(row?.conversation), turns, participants, discussions };
}

/** 对话候选 = chatCompatible 的已发布 Agent（8B-1a：非对话形态不进任何对话 Agent 选择器） */
export function chatCandidates(agents: ReadonlyArray<ChatAgentOption>): ChatAgentOption[] {
  return agents.filter((a) => a.chatCompatible);
}

/** 头像字 = agentId 首字（8B-1a §12.6） */
export function avatarTextOf(agentId: string): string {
  return agentId.slice(0, 1);
}

// ---------- 回合判定 ----------

/** 僵尸排队（§4.4.5）：queued 超过 10 分钟（无子进程由服务面保证——UI 以槽位 / 时间近似，提示 + 可取消） */
export function isZombieQueued(turn: Pick<ChatTurn, 'taskStatus' | 'createdAt'>, now: number): boolean {
  if (turn.taskStatus !== 'queued') return false;
  const t = Date.parse(turn.createdAt);
  return !Number.isNaN(t) && now - t > QUEUED_STALE_MS;
}

/**
 * 失联横幅（§4.4.5 判定 = 子进程已 exit ∧ 任务仍 running ∧ Trace 超过 RUNNING_STALE_MS）的 UI 侧接入：
 * 回合投影不暴露子进程句柄，以「槽位空闲（bootstrap.busy === false）」近似「子进程已退出」——门户 spawn 的回合运行期间恒占槽位；
 * Trace 新鲜度以流内最近事件时刻近似，无事件时回落回合落库时刻。
 */
export function isDisconnectedTurn(status: string, slotBusy: boolean, lastTraceAt: string | null, createdAt: string, now: number): boolean {
  if (status !== 'running' || slotBusy) return false;
  const t = Date.parse(lastTraceAt ?? createdAt);
  return !Number.isNaN(t) && now - t > RUNNING_STALE_MS;
}

/** 断流重连退避：1s · 2s · 4s · 8s · 15s 封顶 */
/** 已运行时长文案：秒 → 分秒 → 小时分 → 天小时；负数与非法值按 0 */
export function formatElapsed(ms: number): string {
  const total = Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : 0;
  if (total < 60) return `${total} 秒`;
  if (total < 3600) return `${Math.floor(total / 60)} 分 ${String(total % 60).padStart(2, '0')} 秒`;
  if (total < 86_400) return `${Math.floor(total / 3600)} 小时 ${String(Math.floor((total % 3600) / 60)).padStart(2, '0')} 分`;
  return `${Math.floor(total / 86_400)} 天 ${String(Math.floor((total % 86_400) / 3600)).padStart(2, '0')} 小时`;
}

/** 运行中回合的进度行文案（8E / 8B-0 §5.3）：已运行时长（自 startedAt，缺失时回落回合创建时刻）+ 最近事件时间（lastTraceAt，
 *  尚无事件时回落回合创建时刻并明示）。非 running 回合返回 null（排队 / 挂起 / 终态不显示）。 */
export function runningProgressText(turn: Pick<ChatTurn, 'taskStatus' | 'startedAt' | 'createdAt'>, lastTraceAt: string | null, now: number): string | null {
  if (turn.taskStatus !== 'running') return null;
  const started = Date.parse(turn.startedAt ?? '');
  const start = Number.isNaN(started) ? Date.parse(turn.createdAt) : started;
  if (Number.isNaN(start)) return null;
  const elapsed = `${CHAT_COPY.turnElapsed.replace('{elapsed}', formatElapsed(now - start))}`;
  if (lastTraceAt !== null) return `${elapsed} · ${CHAT_COPY.turnLastEvent.replace('{time}', formatTimestamp(lastTraceAt))}`;
  return `${elapsed} · ${CHAT_COPY.turnLastEventFallback.replace('{time}', formatTimestamp(turn.createdAt))}`;
}

export function reconnectDelayMs(attempt: number): number {
  return Math.min(15_000, 1000 * 2 ** Math.min(Math.max(attempt, 0), 4));
}

/**
 * 「调度排队回合」按钮触发条件（N-P2-③ 手动兜底；§4.1.2）：
 *   存在排队回合 ∧ 槽位显示占用 ∧ 被占用回合已非运行中。
 * 执行官择一（跨会话占用）：bootstrap 不暴露被占用回合，故「被占用回合已非运行中」取
 *   **本会话无运行中回合**（占用者在别的会话、或本会话占用者已停）——两种情形下按钮均可安全点击：
 *   schedule 为幂等写路径且尊重槽位（dispatch 在槽位占用时不 spawn），不会重复拉起。
 *   本会话有运行中回合 → 占用者即它、运行正常 → 不渲染。
 * 排队回合 = taskStatus 为 queued，或投影 queued=true 的回合（经旧接口 / 他页排队续跑的回合任务行保持 paused，TASK-448 O-1）。
 */
export function scheduleButtonVisible(slotBusy: boolean, turns: ReadonlyArray<Pick<ChatTurn, 'taskStatus' | 'queued'>>): boolean {
  if (!slotBusy) return false;
  const hasQueued = turns.some((t) => t.taskStatus === 'queued' || t.queued);
  const hasRunning = turns.some((t) => t.taskStatus === 'running');
  return hasQueued && !hasRunning;
}

// ---------- 文本 ----------

export interface ReplyBlock {
  kind: 'text' | 'code';
  text: string;
  lang: string;
}

/** 回复切分（§4.5）：纯文本 + 围栏代码块（按 ``` 行切块；围栏行可带语言标注；未闭合围栏按代码块收尾） */
export function splitReplyBlocks(text: string): ReplyBlock[] {
  if (text === '') return [];
  const blocks: ReplyBlock[] = [];
  let lang: string | null = null;
  let buf: string[] = [];
  for (const line of text.split('\n')) {
    if (line.startsWith('```')) {
      if (lang === null) {
        lang = line.slice(3).trim();
        buf = [];
      } else {
        blocks.push({ kind: 'code', text: buf.join('\n'), lang });
        lang = null;
        buf = [];
      }
      continue;
    }
    buf.push(line);
    if (lang === null) {
      blocks.push({ kind: 'text', text: buf.join('\n'), lang: '' });
      buf = [];
    }
  }
  if (lang !== null) blocks.push({ kind: 'code', text: buf.join('\n'), lang });
  return blocks;
}

const FAILURE_TEXT_BY_CLASS: ReadonlyArray<[string, string]> = [
  ['Model', CHAT_COPY.failureModel],
  ['Tool', CHAT_COPY.failureTool],
  ['Policy', CHAT_COPY.failurePolicy],
  ['Runtime', CHAT_COPY.failureRuntime],
  ['Output', CHAT_COPY.failureOutput],
  ['Input', CHAT_COPY.failureInput],
  ['Spec', CHAT_COPY.failureSpec],
];

const CANCEL_TEXT: Readonly<Record<string, string>> = {
  user: CHAT_COPY.cancelUser,
  approval_denied: CHAT_COPY.cancelApprovalDenied,
  approval_timeout: CHAT_COPY.cancelApprovalTimeout,
  abort: CHAT_COPY.cancelAbort,
  superseded: CHAT_COPY.cancelSuperseded,
  internal_cleanup: CHAT_COPY.cancelInternalCleanup,
};

/** 失败说明（§4.5）：按 terminalFailureClass 去技术化；取消原因优先（已取消回合不谈失败类别）；无失败 → 空串 */
export function failureText(terminalFailureClass: string | null, cancelReason: string | null): string {
  if (cancelReason !== null) return CANCEL_TEXT[cancelReason] ?? `${CHAT_COPY.cancelledPrefix}（${cancelReason}）`;
  if (terminalFailureClass === null) return '';
  const cls = terminalFailureClass.split('(')[0] as string; // split 至少返回一段
  const hit = FAILURE_TEXT_BY_CLASS.find(([prefix]) => cls === prefix);
  return hit === undefined ? CHAT_COPY.failureUnknown : hit[1];
}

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

function failureDetail(env: TraceEnvelopeLike): string {
  const retry = env.willRetry === true ? '（将重试）' : '';
  return `${str(env.subClass)}：${str(env.message)}${retry}`;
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
      return [...entries, marker(env, failureText(`${str(env.failureClass)}(${str(env.subClass)})`, null))];
    case 'task_cancelled':
      return [...entries, marker(env, failureText(null, strOrNull(env.cancelReason)))];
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
