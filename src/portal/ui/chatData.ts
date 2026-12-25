// 第八阶段批次 8-2（设计 V0.3a §4.1.2 / §4.4.1 / §4.4.4 / §4.5；TASK-436）：Chat 数据面纯函数——
//   bootstrap / 会话列表 / 会话详情的防御式解析（UI 侧不信任应答形状，TASK-375/397 同口径：坏形状降级不抛错）、
//   回合判定 / 进度文案 / 退避见 chatTurnRules.ts；回复围栏切分与失败说明去技术化见 chatReplyText.ts；Trace 信封 → 时间线归并、
//   推流帧路由 / 子任务视图合并 / SSE data 解码见 chatTimeline.ts。
//   本文件保留：界面文案单声明（含文案守卫：不得出现「正在输入 / 正在生成」「自动路由」）、会话 / 回合 / 子任务类型与
//   委托交接标记解析（8B-1b，§12.4）。
// 纪律：ui 树不得 import src/modules（tsconfig.portal-ui rootDir 约束）——TraceEnvelope / TaskStatus 均以本地形状承载。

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
  /** 回合卡片右上角的状态说明：三个在途状态 + 三个终态（8I，TASK-487）；未登记的状态仍按原样显示键名 */
  turnStatusText: {
    queued: '已受理，排队等待执行',
    running: '回合执行中',
    paused: '回合已暂停',
    succeeded: '回合已完成',
    failed: '回合失败',
    cancelled: '回合已取消',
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
  /** 类别未知 / 写法畸形时的失败说明 */
  failureUnknown: '回合执行失败',
  /** 失败说明的类别短语（8G D-1，TASK-483 返修 R1；8H 起时间线的失败标记与卡片共用）：不预设具体原因、不含括号。
   *  Runtime 一类不写「执行进程意外退出」——那只是 CrashRecovery 一个子类的原因，不能套在预算用尽、任务超时等失败上 */
  failureCardClass: {
    Model: '模型调用失败',
    Tool: '工具执行失败',
    Policy: '被策略拦截',
    Runtime: '运行失败',
    Output: '输出未通过约定校验',
    Input: '输入未通过约定校验',
    Spec: '规格装载失败',
  } as Record<string, string>,
  /** 失败说明里的具体说明（8G D-1，TASK-483）：键 = terminalFailureClass 的子类（src/types.ts FailureSubClass），只做去技术化对照。
   *  空串 = 类别短语本身已说明这件事，卡片不再附加括号（返修 R1：同一件事只写一次）；说明按「类别短语 + 一层括号」的读法措辞。
   *  时间线里失败的调用条目也查这张表（8H，chatTimeline.ts failureLead）：说明非空 → 条目以它开头；说明为空 → 条目以类别短语开头 */
  failureSub: {
    provider_error: '模型服务返回错误',
    provider_infra: '模型服务暂时不可用',
    call_timeout: '模型响应超时',
    unparseable_output: '模型返回的内容无法解析',
    schema_violation: '输出与约定格式不符',
    enum_violation: '输出与约定格式不符',
    format_violation: '输出与约定格式不符',
    truncation: '输出被截断',
    provider_rejected_schema: '模型服务不支持要求的输出格式',
    execution_failed: '', // 与类别短语「工具执行失败」是同一件事
    timeout: '超时',
    invalid_params: '工具参数不合法',
    PolicyBlocked: '权限或风险等级限制',
    ApprovalTimeout: '等待审批超时',
    BudgetExceeded: '调用次数或预算用尽',
    TaskTimeout: '任务超过时限',
    CrashRecovery: '执行进程意外退出',
    internal_error: '内部错误',
    ContractViolation: '', // 与类别短语「输出未通过约定校验」是同一件事
    contract_mismatch: '', // 与类别短语「输入未通过约定校验」是同一件事
    defensive_revalidation_failed: '规格复核未通过',
  } as Record<string, string>,
  /** 互谈准入被拒清单（8G D-2，TASK-483）：前缀；其后为「参与者——工具、工具；参与者——工具」 */
  admissionRejected: '被拒绝的参与者与工具',
  admissionRejectedSeparator: '——',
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

export function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

export function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

export function strOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

export function numOrNull(value: unknown): number | null {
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
