// 第八阶段批次 8-2（设计 V0.3a §4.1.2 / §4.5；TASK-436）：Chat 页 HTML 构建（字符串面纯函数，node 环境可测）。
//   首页：会话列表 + 输入区 + Agent 选择器 + 一句状态说明（无候选 Agent → 设置指引静态占位；demo / 生产分支归 8-3）；
//   会话页：消息流（用户消息 + 回合卡片）+ 输入框 + 发送门提示 + 「调度排队回合」按钮 + 失联横幅 / 僵尸排队提示；
//   回合卡片：状态徽章（statusBadgeHtml）/ 过程时间线（工具卡片默认折叠、模型条目）/ 审批卡片 / 最终回复 / 链接区 / 失败说明；
//   委托子任务卡片（8B-1b）：署名 / 状态 / 过程时间线 / 回答 / 失败说明 / 只读审批 / 链接，排在根时间线之后、根回复之前。
// 纪律：动态文本写 innerHTML 前一律经 esc()（TASK-398 R2，既有转义守卫自动约束本文件）——HTML 片段一律由 *Html 函数产出，
// 模板插值只允许 esc() / 编码函数 / *Html 调用 / 字面量；回复 = 纯文本 + 围栏代码块。

import { cardHtml, emptyStateHtml, esc, pageHeaderHtml, riskBadgeHtml, statusBadgeHtml } from './components.js';
import { formatThousands, formatTimestamp, relativeTime, shortId } from './format.js';
import { feedbackHtml, type PageFeedback } from './tasksView.js';
import {
  CHAT_COPY,
  avatarTextOf,
  chatCandidates,
  failureText,
  isInFlight,
  replyOf,
  splitReplyBlocks,
  type ChatApproval,
  type ChatAgentOption,
  type ChatBootstrap,
  type ChatChild,
  type ChatConversation,
  type ChatParticipant,
  type ChatTurn,
  type TimelineEntry,
  type ToolEntry,
  TERMINAL_STATUSES,
} from './chatData.js';

export interface ChatError {
  message: string;
  retry: boolean;
}

function retryButtonHtml(retry: boolean): string {
  return retry ? '<button type="button" class="btn btn--secondary error-state__retry" data-action="retry">重试</button>' : '';
}

function errorHtml(error: ChatError): string {
  return `<div class="error-state" role="alert"><p class="error-state__message">${esc(error.message)}</p>${retryButtonHtml(error.retry)}</div>`;
}

function loadingHtml(): string {
  return '<div class="loading-state" role="status">加载中……</div>';
}

function demoBannerHtml(demo: boolean): string {
  return demo ? `<div class="chat-demo-banner" role="status">${esc(CHAT_COPY.demoBanner)}</div>` : '';
}

// ---------- 首页 ----------

export interface ChatPageModel {
  /** 首拉未返回（既无数据也无错误） */
  loading: boolean;
  bootstrap: ChatBootstrap | null;
  conversations: ReadonlyArray<ChatConversation>;
  total: number;
  selectedAgentId: string;
  draft: string;
  feedback: PageFeedback | null;
  error: ChatError | null;
  now: number;
}

function conversationRowsHtml(conversations: ReadonlyArray<ChatConversation>, now: number): string {
  return conversations.map((c) => `<li class="chat-conv"><a class="chat-conv__link" href="#/chat/${encodeURIComponent(c.conversationId)}"><span class="chat-conv__title">${esc(c.title ?? c.conversationId)}</span><span class="chat-conv__meta">${esc(shortId(c.conversationId))} · ${esc(relativeTime(c.lastTurnAt ?? c.createdAt, now))}</span></a></li>`).join('');
}

function truncatedHintHtml(total: number, shown: number): string {
  return total > shown ? `<p class="hint">${esc(CHAT_COPY.listTruncated)}</p>` : '';
}

function conversationListHtml(conversations: ReadonlyArray<ChatConversation>, total: number, now: number): string {
  const body = conversations.length === 0
    ? emptyStateHtml({ title: CHAT_COPY.listEmpty })
    : `<ul class="chat-conv-list">${conversationRowsHtml(conversations, now)}</ul>${truncatedHintHtml(total, conversations.length)}`;
  return cardHtml({ title: CHAT_COPY.listTitle, body });
}

/** 选项标签：有名称 → 「名称（agentId · vN）」；名称回落为 agentId 时 → 「agentId（vN）」（与 8-2 既有形态一致） */
function agentLabel(a: ChatAgentOption): string {
  return a.name === a.agentId ? `${a.agentId}（v${a.version}）` : `${a.name}（${a.agentId} · v${a.version}）`;
}

function agentOptionsHtml(agents: ReadonlyArray<ChatAgentOption>, selectedAgentId: string): string {
  const placeholder = `<option value="">${esc(CHAT_COPY.agentUnselected)}</option>`;
  const options = agents.map((a) => `<option value="${esc(a.agentId)}"${a.agentId === selectedAgentId ? ' selected' : ''}>${esc(agentLabel(a))}</option>`);
  return [placeholder, ...options].join('');
}

function agentPickerHtml(bootstrap: ChatBootstrap, selectedAgentId: string): string {
  return `<label class="filter">Agent<select data-field="agent">${agentOptionsHtml(chatCandidates(bootstrap.agents), selectedAgentId)}</select></label>`;
}

function statusHtml(bootstrap: ChatBootstrap): string {
  // 说明文案 = 固定文案 + provider 名 + 槽位 / 排队两个固定后缀（整体经 esc）
  const notes = `${bootstrap.busy ? ' · 执行槽位占用中' : ''}${bootstrap.hasPendingQueue ? ' · 有排队回合' : ''}`;
  return `<p class="chat-status">${esc(CHAT_COPY.agentExplicit)}<span class="mono">${esc(bootstrap.providerName)}</span>${esc(notes)}</p>`;
}

function draftHtml(draft: string): string {
  return `<textarea id="chat-draft" class="chat-composer__input" data-field="draft" rows="3" placeholder="${esc(CHAT_COPY.composerPlaceholder)}">${esc(draft)}</textarea>`;
}

function sendButtonHtml(): string {
  return `<button type="submit" class="btn btn--primary" data-action="send">${esc(CHAT_COPY.sendButton)}</button>`;
}

function composerHtml(bootstrap: ChatBootstrap, selectedAgentId: string, draft: string): string {
  return `<form class="chat-composer" data-chat-form="send">
    ${agentPickerHtml(bootstrap, selectedAgentId)}
    <label class="visually-hidden" for="chat-draft">${esc(CHAT_COPY.composerLabel)}</label>
    ${draftHtml(draft)}
    <div class="chat-composer__actions">${sendButtonHtml()}</div>
    ${statusHtml(bootstrap)}
  </form>`;
}

/** 设置指引（8-3 分支）：基础说明 + 按 provider 的样例 Spec 提示（demo → 两份演示 Spec；生产 → chat-assistant.json）；只提示、不自动注册 */
function setupGuideHtml(bootstrap: ChatBootstrap): string {
  const branch = bootstrap.demo ? CHAT_COPY.setupGuideDemo : CHAT_COPY.setupGuideProduction;
  return cardHtml({ title: '开始对话', body: `<p class="chat-setup">${esc(CHAT_COPY.setupGuide)}</p><p class="chat-setup">${esc(branch)}</p>` });
}

/** 输入区：无对话形态候选 Agent → 设置指引；否则 composer（8B-1a：候选 = chatCompatible） */
function composerAreaHtml(bootstrap: ChatBootstrap, m: ChatPageModel): string {
  return chatCandidates(bootstrap.agents).length > 0 ? composerHtml(bootstrap, m.selectedAgentId, m.draft) : setupGuideHtml(bootstrap);
}

function sideHtml(m: ChatPageModel): string {
  return `<aside class="chat-side">${conversationListHtml(m.conversations, m.total, m.now)}</aside>`;
}

function mainHtml(m: ChatPageModel): string {
  return `<section class="chat-main">${feedbackHtml(m.feedback)}${m.error === null ? '' : errorHtml({ ...m.error, retry: true })}${m.bootstrap === null ? '' : composerAreaHtml(m.bootstrap, m)}</section>`;
}

function chatHeaderHtml(): string {
  return pageHeaderHtml({ view: 'chat', title: '麒麟·对话' });
}

export function chatPageHtml(m: ChatPageModel): string {
  if (m.loading) return `${chatHeaderHtml()}${loadingHtml()}`;
  return `${chatHeaderHtml()}${m.bootstrap === null ? '' : demoBannerHtml(m.bootstrap.demo)}<div class="chat-layout">${sideHtml(m)}${mainHtml(m)}</div>`;
}

// ---------- 会话页 ----------

export interface TurnView {
  turn: ChatTurn;
  entries: ReadonlyArray<TimelineEntry>;
  approval: ChatApproval | null;
  streamError: string | null;
  /** 推流结束但回合未收尾：已回落 3s 轮询 */
  fallbackPolling: boolean;
  feedback: PageFeedback | null;
  lastTraceAt: string | null;
  /** 续跑响应给的日志位置（仅展示） */
  logFile: string | null;
  /** 本页刚发出的续跑 202 尚未被回合投影确认（pid = 子进程已拉起；queued = 已入队）；null = 无本地在途态 */
  resuming: 'pid' | 'queued' | null;
  disconnected: boolean;
  zombie: boolean;
  /** 委托子任务卡片（8B-1b）：未委托回合省略 / 空 → 不渲染子任务区 */
  children?: ReadonlyArray<ChildView>;
}

export interface ChildView {
  child: ChatChild;
  entries: ReadonlyArray<TimelineEntry>;
  /** 本页刚发出的子回合续跑 202 尚未被投影确认（8B-2）；缺省 / null = 无本地在途态 */
  resuming?: 'pid' | 'queued' | null;
}

export interface ChatConversationModel {
  conversation: ChatConversation | null;
  turns: ReadonlyArray<TurnView>;
  /** 会话参与者（8B-1a；详情 participants 为空时控制器回落 [主 Agent]） */
  participants: ReadonlyArray<ChatParticipant>;
  /** 可添加的对话 Agent = 对话候选 − 已有参与者（bootstrap 未知时为空，不渲染表单） */
  addableAgents: ReadonlyArray<ChatAgentOption>;
  bootstrap: ChatBootstrap | null;
  draft: string;
  feedback: PageFeedback | null;
  error: ChatError | null;
  showSchedule: boolean;
  now: number;
}

function replyBlockHtml(b: { kind: 'text' | 'code'; text: string; lang: string }): string {
  return b.kind === 'code'
    ? `<pre class="code-block chat-code"><code>${esc(b.text)}</code></pre>`
    : `<p class="chat-reply__text">${esc(b.text)}</p>`;
}

/** 回复渲染（§4.5）：纯文本 + 围栏代码块，内容一律 esc() */
export function replyHtml(text: string): string {
  return splitReplyBlocks(text).map(replyBlockHtml).join('');
}

const TOOL_STATUS_TEXT: Record<ToolEntry['status'], string> = {
  requested: CHAT_COPY.toolRequested,
  ok: CHAT_COPY.toolOk,
  denied: CHAT_COPY.toolDenied,
  failed: CHAT_COPY.toolFailed,
};

function previewValueHtml(value: string | null): string {
  return value === null ? esc(CHAT_COPY.previewUnavailable) : `<code>${esc(value)}</code>`;
}

function previewHtml(label: string, value: string | null): string {
  return `<div class="tool-card__preview"><dt>${esc(label)}</dt><dd>${previewValueHtml(value)}</dd></div>`;
}

function riskHtml(riskLevel: string | null): string {
  return riskLevel === null ? '' : riskBadgeHtml(riskLevel);
}

function toolEntryHtml(e: ToolEntry): string {
  const latency = ` · ${e.latencyMs === null ? '—' : e.latencyMs} ms`;
  const detail = e.detail === '' ? '' : ` · ${e.detail}`;
  return `<li class="timeline__item"><details class="tool-card"><summary>工具 <span class="mono">${esc(e.toolId)}</span>${riskHtml(e.riskLevel)} ${esc(TOOL_STATUS_TEXT[e.status])}${esc(latency)}${esc(detail)}</summary><dl class="tool-card__body">${previewHtml('参数预览', e.argsPreview)}${previewHtml('结果预览', e.resultPreview)}</dl></details></li>`;
}

function modelFailureHtml(e: Extract<TimelineEntry, { kind: 'model' }>): string {
  return e.status === 'failed' ? ` · <span class="text-danger">${esc(CHAT_COPY.toolFailed)}：${esc(e.detail)}</span>` : '';
}

function modelEntryHtml(e: Extract<TimelineEntry, { kind: 'model' }>): string {
  const usage = e.usage === null ? '—' : `${e.usage.inputTokens} / ${e.usage.outputTokens}`;
  const latency = e.latencyMs === null ? '—' : formatThousands(e.latencyMs);
  return `<li class="timeline__item model-entry"><span class="timeline__dot" aria-hidden="true"></span><span class="timeline__label">${esc(CHAT_COPY.modelEntry)} · <span class="mono">${esc(e.modelId ?? '—')}</span> · ${esc(latency)} ms · ${esc(CHAT_COPY.tokenUsage)} ${esc(usage)}${modelFailureHtml(e)}</span></li>`;
}

/** 委托等待死角的处置入口（8-3，§5.3 第 7 条）：子任务详情页 + 审批页链接——页内不做编排，处置在对应页面完成后回到本页续跑 */
function childLinkHtml(childTaskId: string | null): string {
  return childTaskId === null
    ? ''
    : ` <a class="mono" href="#/tasks/${encodeURIComponent(childTaskId)}">${esc(shortId(childTaskId))}</a> <a href="#/tasks/${encodeURIComponent(childTaskId)}">${esc(CHAT_COPY.childTaskLink)}</a> <a href="#/approvals">${esc(CHAT_COPY.approvalsLink)}</a>`;
}

function markerHtml(e: Extract<TimelineEntry, { kind: 'marker' }>): string {
  return `<li class="timeline__item timeline__item--marker"><span class="timeline__dot" aria-hidden="true"></span><span class="timeline__label">${esc(e.text)}${childLinkHtml(e.childTaskId)}</span><span class="timeline__time">${esc(formatTimestamp(e.timestamp))}</span></li>`;
}

/** 时间线单条：工具卡片（默认折叠）/ 模型条目 / 标记 / 回复；审批元数据条目不展示 */
export function toolCardHtml(e: TimelineEntry): string {
  if (e.kind === 'approval') return '';
  if (e.kind === 'reply') return ''; // 回复条目只在卡片「回复」区渲染（replyOf），不进时间线
  if (e.kind === 'marker') return markerHtml(e);
  if (e.kind === 'model') return modelEntryHtml(e);
  return toolEntryHtml(e);
}

function timelineItemsHtml(entries: ReadonlyArray<TimelineEntry>): string {
  return entries.map(toolCardHtml).join('');
}

function timelineHtml(entries: ReadonlyArray<TimelineEntry>): string {
  const items = timelineItemsHtml(entries);
  if (items === '') return '';
  return `<div class="chat-turn__timeline"><h4 class="chat-turn__subtitle">${esc(CHAT_COPY.timelineTitle)}</h4><ol class="timeline">${timelineItemsHtml(entries)}</ol></div>`;
}

function approvalHeadHtml(approval: ChatApproval): string {
  return `<div class="chat-approval__head"><span class="chat-approval__title">审批请求</span><span class="mono">${esc(approval.requestId)}</span><span class="mono">${esc(approval.toolId)}</span></div>`;
}

function approvalActionsHtml(approval: ChatApproval, resumable: boolean): string {
  if (approval.decision === 'pending') {
    return resumable ? `<div class="chat-approval__actions"><button type="button" class="btn btn--primary" data-action="approve" data-request-id="${esc(approval.requestId)}">批准</button><button type="button" class="btn btn--danger" data-action="deny" data-request-id="${esc(approval.requestId)}">驳回</button></div>` : '';
  }
  if (approval.decision === 'approved') {
    return resumable ? `<div class="chat-approval__actions"><button type="button" class="btn btn--primary" data-action="resume" data-request-id="${esc(approval.requestId)}">续跑</button></div>` : '';
  }
  return '';
}

/** 审批说明文案：待审批 / 已驳回按决议；已批准按回合状态 + 本地续跑在途态派生（终态 / 续跑中不得引导「续跑」）。
 *  queued = 服务面回合投影的排队标记（TASK-448 O-1）：经旧接口 / 他页排队续跑的回合任务行保持 paused、入队态只在内存——
 *  投影 paused ∧ queued ≡ 本地 resuming='queued'（仅在 paused 下采信：状态离开 paused 后以状态为准） */
export function approvalText(approval: ChatApproval, turnStatus: string, resuming: TurnView['resuming'], queued = false): string {
  if (approval.decision === 'pending') return CHAT_COPY.approvalPending;
  if (approval.decision !== 'approved') return CHAT_COPY.approvalDenied;
  if (TERMINAL_STATUSES.has(turnStatus)) return CHAT_COPY.approvalApprovedDone;
  const inQueue = turnStatus === 'queued' || resuming === 'queued' || (queued && turnStatus === 'paused');
  if (turnStatus === 'paused' && resuming === null && !inQueue) return CHAT_COPY.approvalApproved;
  return inQueue ? CHAT_COPY.approvalApprovedQueued : CHAT_COPY.approvalApprovedResuming;
}

/** 审批卡片三态（§4.5）：待审批 → 批准 / 驳回；已批准待续跑 → 续跑；已驳回 → 说明；superseded → 不渲染。
 *  resuming = 本页刚发出的续跑 202（pid / queued）尚未被回合投影确认：投影仍 paused 时操作区收口为「续跑中 / 排队中」（返修 R1-P2-②）。
 *  queued = 回合投影排队标记（TASK-448 O-1）：paused ∧ queued 时与 resuming='queued' 同形态（说明「排队中」、不出「续跑」）。
 *  orchestration（8B-2 §12.5「先子后父」）：childrenWaiting = 仍有子回合未结束 → 说明先处置子任务、不出「续跑」；
 *  afterChildren = 子回合全部结束 → 说明「子回合已结束，续跑主回合」（续跑入口与未委托回合同一按钮） */
export function approvalCardHtml(approval: ChatApproval, turnStatus: string, resuming: TurnView['resuming'] = null, queued = false, orchestration: { childrenWaiting: boolean; afterChildren: boolean } = { childrenWaiting: false, afterChildren: false }): string {
  if (approval.decision === 'superseded') return '';
  const inQueue = queued && turnStatus === 'paused';
  const resumable = turnStatus === 'paused' && resuming === null && !inQueue;
  if (orchestration.childrenWaiting && !TERMINAL_STATUSES.has(turnStatus)) {
    return `<div class="chat-approval chat-approval--${esc(approval.decision)}">${approvalHeadHtml(approval)}<p class="chat-approval__text">${esc(CHAT_COPY.rootWaitingChildren)}</p></div>`;
  }
  const text = orchestration.afterChildren && approval.decision === 'approved' && resumable ? CHAT_COPY.rootAfterChildren : approvalText(approval, turnStatus, resuming, queued);
  return `<div class="chat-approval chat-approval--${esc(approval.decision)}">${approvalHeadHtml(approval)}<p class="chat-approval__text">${esc(text)}</p>${approvalActionsHtml(approval, resumable)}</div>`;
}

function logLineHtml(logFile: string | null): string {
  return logFile === null ? '' : `<li>${esc(CHAT_COPY.logLabel)}：<span class="mono">${esc(logFile)}</span></li>`;
}

function linksHtml(turn: ChatTurn, logFile: string | null): string {
  const taskRef = `task:${turn.taskId}`;
  return `<div class="chat-turn__links"><h4 class="chat-turn__subtitle">${esc(CHAT_COPY.linksTitle)}</h4><ul class="chat-links"><li><a href="#/tasks/${encodeURIComponent(turn.taskId)}">${esc(CHAT_COPY.taskLink)} <span class="mono">${esc(shortId(turn.taskId))}</span></a></li><li><a href="#/observe/evidence?ref=${encodeURIComponent(taskRef)}">${esc(CHAT_COPY.evidenceLink)}</a></li>${logLineHtml(logFile)}</ul></div>`;
}

/** Agent 署名（8B-1a §12.6）：头像 = agentId 首字 + 名称；两段动态文本均经 esc() */
export function agentSignatureHtml(agentId: string, name: string): string {
  const label = name === '' ? agentId : name;
  return `<span class="chat-agent"><span class="chat-avatar" aria-hidden="true">${esc(avatarTextOf(agentId))}</span><span class="chat-agent-name">${esc(label)}</span></span>`;
}

function turnHeadHtml(turn: ChatTurn): string {
  const statusText = CHAT_COPY.turnStatusText[turn.taskStatus] ?? turn.taskStatus;
  return `<div class="chat-turn__head">${agentSignatureHtml(turn.agentId, turn.agentName)}<div class="chat-turn__meta"><span class="mono">#${esc(turn.turnNo)}</span>${statusBadgeHtml(turn.taskStatus)}<span class="timeline__time">${esc(formatTimestamp(turn.createdAt))}</span></div><span class="chat-turn__status">${esc(statusText)}</span></div>`;
}

function disconnectedBannerHtml(turn: ChatTurn): string {
  return `<p class="chat-banner chat-banner--danger" role="alert">${esc(CHAT_COPY.disconnectedBanner)}（<a href="#/tasks/${encodeURIComponent(turn.taskId)}">${esc(CHAT_COPY.taskLink)}</a>）</p>`;
}

function zombieBannerHtml(turn: ChatTurn): string {
  return `<p class="chat-banner chat-banner--warning" role="alert">${esc(CHAT_COPY.zombieQueued)} <button type="button" class="btn btn--secondary btn--sm" data-action="cancel-turn" data-task-id="${esc(turn.taskId)}" data-task-status="${esc(turn.taskStatus)}">取消</button></p>`;
}

function streamErrorBannerHtml(message: string): string {
  return `<p class="chat-banner chat-banner--warning" role="alert">推流中断：${esc(message)}</p>`;
}

function fallbackHintHtml(): string {
  return `<p class="hint">${esc(CHAT_COPY.fallbackPolling)}</p>`;
}

function runningHintHtml(): string {
  return `<p class="hint chat-turn__running">${esc(CHAT_COPY.composerRunning)}</p>`;
}

function bannersHtml(v: TurnView): string {
  const { turn } = v;
  return `${v.disconnected ? disconnectedBannerHtml(turn) : ''}${v.zombie ? zombieBannerHtml(turn) : ''}${v.streamError === null ? '' : streamErrorBannerHtml(v.streamError)}${v.fallbackPolling ? fallbackHintHtml() : ''}${isInFlight(turn.taskStatus) ? runningHintHtml() : ''}`;
}

/** 子任务审批卡片（8B-2 §12.5「先子后父」）：待审批 → 批准 / 驳回（走既有审批端点，带回合与子任务标识）；
 *  已批准且子任务 Paused →「续跑子回合」（续跑端点 body { target: 'child' }）；续跑中 / 排队中 → 说明、无按钮；
 *  运行中 / 终态 / 已驳回 → 仅说明；superseded → 不渲染。动态文本全部经 esc() */
function decisionButtonsHtml(requestId: string, turnId: string, taskId: string): string {
  return `<div class="chat-approval__actions"><button type="button" class="btn btn--primary" data-action="approve" data-request-id="${esc(requestId)}" data-turn-id="${esc(turnId)}" data-child-task-id="${esc(taskId)}">批准</button><button type="button" class="btn btn--danger" data-action="deny" data-request-id="${esc(requestId)}" data-turn-id="${esc(turnId)}" data-child-task-id="${esc(taskId)}">驳回</button></div>`;
}

function resumeChildButtonHtml(turnId: string, taskId: string): string {
  return `<div class="chat-approval__actions"><button type="button" class="btn btn--primary" data-action="resume-child" data-turn-id="${esc(turnId)}" data-task-id="${esc(taskId)}" data-child-task-id="${esc(taskId)}">${esc(CHAT_COPY.childResumeButton)}</button></div>`;
}

function childApprovalHtml(child: ChatChild, turnId: string, resuming: ChildView['resuming'] = null): string {
  const approval = child.approval;
  if (approval === null || approval.decision === 'superseded') return '';
  const paused = child.status === 'paused';
  let text: string;
  if (approval.decision === 'pending') text = CHAT_COPY.childApprovalPending;
  else if (approval.decision === 'approved') {
    if (!paused) text = CHAT_COPY.approvalApprovedDone;
    else if (resuming !== null && resuming !== undefined) text = resuming === 'queued' ? CHAT_COPY.childQueued : CHAT_COPY.childResuming;
    else if (child.resuming) text = CHAT_COPY.childResuming;
    else if (child.queued) text = CHAT_COPY.childQueued;
    else text = CHAT_COPY.childApprovalApproved;
  } else text = CHAT_COPY.approvalDenied;
  return `<div class="chat-approval chat-approval--${esc(approval.decision)}">${approvalHeadHtml(approval)}<p class="chat-approval__text">${esc(text)}</p>${approval.decision === 'pending' && paused ? decisionButtonsHtml(approval.requestId, turnId, child.taskId) : approval.decision === 'approved' && paused && resuming === null && !child.resuming && !child.queued ? resumeChildButtonHtml(turnId, child.taskId) : ''}</div>`;
}

function childTruncatedHintHtml(child: ChatChild): string {
  return child.replyTruncated ? `<p class="hint">${esc(CHAT_COPY.childReplyTruncated)}</p>` : '';
}

function childReplyHtml(child: ChatChild, entries: ReadonlyArray<TimelineEntry>): string {
  const reply = child.reply ?? replyOf(entries);
  if (reply === '') return '';
  return `<div class="chat-reply chat-reply--child"><h4 class="chat-turn__subtitle">${esc(CHAT_COPY.childReplyTitle)}</h4>${replyHtml(reply)}${childTruncatedHintHtml(child)}</div>`;
}

function childFailureHtml(child: ChatChild): string {
  const failure = failureText(child.terminalFailureClass, child.cancelReason);
  return failure === '' ? '' : `<p class="chat-turn__failure">${esc(failure)}</p>`;
}

function childItemsHtml(entries: ReadonlyArray<TimelineEntry>): string {
  return timelineItemsHtml(entries);
}

function childTimelineHtml(entries: ReadonlyArray<TimelineEntry>): string {
  return timelineItemsHtml(entries) === '' ? '' : `<div class="chat-child__timeline"><ol class="timeline">${childItemsHtml(entries)}</ol></div>`;
}

function childLinksHtml(child: ChatChild): string {
  const taskHref = `#/tasks/${encodeURIComponent(child.taskId)}`;
  return `<ul class="chat-links chat-child__links"><li><a href="${esc(taskHref)}">${esc(CHAT_COPY.childTaskLink)} <span class="mono">${esc(shortId(child.taskId))}</span></a></li><li><a href="#/approvals">${esc(CHAT_COPY.approvalsLink)}</a></li></ul>`;
}

/** 子任务卡片：署名 + 状态徽章 + 过程时间线 + 回答 + 失败说明 + 审批卡片（批准 / 驳回 / 续跑子回合）+ 链接；动态文本全部经 esc() / *Html 函数 */
function childCardHtml(cv: ChildView, turnId: string): string {
  const { child } = cv;
  return `<section class="chat-child" data-child-task-id="${esc(child.taskId)}"><div class="chat-child__head">${agentSignatureHtml(child.agentId, child.agentName)}${child.status === '' ? '' : statusBadgeHtml(child.status)}</div>${childTimelineHtml(cv.entries)}${childReplyHtml(child, cv.entries)}${childFailureHtml(child)}${childApprovalHtml(child, turnId, cv.resuming)}${childLinksHtml(child)}</section>`;
}

function childCardsHtml(children: ReadonlyArray<ChildView>, turnId: string): string {
  return children.map((cv) => childCardHtml(cv, turnId)).join('');
}

/** 委托子任务区：排在根时间线之后、根回复之前（子任务过程是根回合的一部分，根回复仍由根 Agent 收尾） */
function childrenHtml(children: ReadonlyArray<ChildView>, turnId: string): string {
  if (children.length === 0) return '';
  return `<div class="chat-children"><h4 class="chat-turn__subtitle">${esc(CHAT_COPY.childrenTitle)}</h4>${childCardsHtml(children, turnId)}</div>`;
}

/** 根回合的编排态（8B-2 §12.5）：以流内子卡片状态优先、投影补齐——仍有子回合未结束 → childrenWaiting；有子回合且全部终态 → afterChildren */
function orchestrationOf(v: TurnView): { childrenWaiting: boolean; afterChildren: boolean } {
  const statuses = new Map<string, string>((v.turn.delegation?.children ?? []).map((c) => [c.taskId, c.status]));
  for (const cv of v.children ?? []) statuses.set(cv.child.taskId, cv.child.status);
  if (statuses.size === 0) return { childrenWaiting: false, afterChildren: false };
  const waiting = [...statuses.values()].some((status) => !TERMINAL_STATUSES.has(status));
  return { childrenWaiting: waiting, afterChildren: !waiting };
}

function finalReplyHtml(entries: ReadonlyArray<TimelineEntry>): string {
  const reply = replyOf(entries);
  return reply === '' ? '' : `<div class="chat-reply chat-reply--final"><h4 class="chat-turn__subtitle">回复</h4>${replyHtml(reply)}</div>`;
}

function failureHtml(turn: ChatTurn): string {
  const failure = failureText(turn.terminalFailureClass, turn.cancelReason);
  return failure === '' ? '' : `<p class="chat-turn__failure">${esc(failure)}</p>`;
}

/** 回合卡片（§4.5）；opts 保留给调用方上下文（失联判定已在控制器完成） */
export function turnCardHtml(v: TurnView, _opts: { slotBusy: boolean }): string {
  const { turn } = v;
  const approval = v.approval ?? turn.approval; // 页面状态以流内派生为准；直接按投影渲染（无流内状态）时取投影审批
  const resuming = v.resuming ?? (turn.resuming ? 'pid' : null); // TASK-449 ①：投影 resuming（槽位已占、任务行仍 Paused）与本地在途态同形态
  return `<article class="chat-turn" data-turn-id="${esc(turn.turnId)}">${feedbackHtml(v.feedback)}${turnHeadHtml(turn)}${bannersHtml(v)}${approval === null ? '' : approvalCardHtml(approval, turn.taskStatus, resuming, turn.queued, orchestrationOf(v))}${timelineHtml(v.entries)}${childrenHtml(v.children ?? [], turn.turnId)}${finalReplyHtml(v.entries)}${failureHtml(turn)}${linksHtml(turn, v.logFile)}</article>`;
}

function userMessageHtml(v: TurnView): string {
  return `<div class="chat-message chat-message--user"><p class="chat-message__text">${esc(v.turn.userMessage)}</p></div>`;
}

function messageStreamHtml(turns: ReadonlyArray<TurnView>): string {
  if (turns.length === 0) return emptyStateHtml({ title: CHAT_COPY.listEmpty });
  return turns.map((v) => `${userMessageHtml(v)}${turnCardHtml(v, { slotBusy: false })}`).join('');
}

function gateHtml(hasInFlight: boolean): string {
  return hasInFlight ? `<p class="chat-gate" role="status">${esc(CHAT_COPY.historyExcluded)}</p>` : '';
}

function composerActionsHtml(): string {
  return `<div class="chat-composer__actions">${sendButtonHtml()}</div>`;
}

function conversationComposerHtml(draft: string, hasInFlight: boolean): string {
  return `${gateHtml(hasInFlight)}<form class="chat-composer" data-chat-form="send"><label class="visually-hidden" for="chat-draft">${esc(CHAT_COPY.composerLabel)}</label>${draftHtml(draft)}${composerActionsHtml()}</form>`;
}

function headerActionsHtml(): string {
  return `<a class="btn btn--ghost btn--sm" href="#/chat">${esc(CHAT_COPY.newConversation)}</a><button type="button" class="btn btn--secondary btn--sm" data-action="refresh">${esc(CHAT_COPY.refresh)}</button>`;
}

function scheduleHtml(show: boolean): string {
  return show ? `<div class="chat-actions"><button type="button" class="btn btn--secondary" data-action="schedule">${esc(CHAT_COPY.scheduleButton)}</button></div>` : '';
}

function conversationHeaderHtml(conversation: ChatConversation | null): string {
  const title = conversation === null ? '对话会话' : `${conversation.title ?? '对话会话'}（${shortId(conversation.conversationId)}）`;
  return pageHeaderHtml({ view: 'chat-conversation', title, actionsHtml: headerActionsHtml() });
}

function delegateTargetHtml(target: string): string {
  return `<span class="mono">${esc(target)}</span>`;
}

function delegateTargetsHtml(targets: ReadonlyArray<string>): string {
  return targets.map(delegateTargetHtml).join('、');
}

function participantTargetsHtml(p: ChatParticipant, agents: ReadonlyArray<ChatAgentOption>): string {
  for (const a of agents) {
    if (a.agentId === p.agentId) return delegateTargetsSpanHtml(a.delegateTargets);
  }
  return '';
}

function delegateTargetsSpanHtml(targets: ReadonlyArray<string>): string {
  return targets.length === 0 ? '' : `<span class="chat-participants__targets">${esc(CHAT_COPY.delegateTargetsLabel)}：${delegateTargetsHtml(targets)}</span>`;
}

/** 参与者条目（8B-1a §12.2）；路由 Agent（声明了 task-delegate 静态白名单）附一行「可委托给 …」（8B-2 §12.3） */
function participantItemHtml(p: ChatParticipant, agents: ReadonlyArray<ChatAgentOption>): string {
  return `<li class="chat-participants__item">${agentSignatureHtml(p.agentId, p.name)}<span class="chat-participants__role">${esc(CHAT_COPY.participantRole[p.role])}</span>${participantTargetsHtml(p, agents)}</li>`;
}

function participantItemsHtml(participants: ReadonlyArray<ChatParticipant>, agents: ReadonlyArray<ChatAgentOption>): string {
  return participants.map((p) => participantItemHtml(p, agents)).join('');
}

function delegateTargetsHintHtml(show: boolean): string {
  return show ? `<p class="hint chat-participants__hint">${esc(CHAT_COPY.delegateTargetsHint)}</p>` : '';
}

/** 添加参与者表单（8B-1a §12.2）：bootstrap 未知（首拉未返回）→ 候选集不可得，待刷新后再出；无可添加候选 → 提示文案；否则表单（提交走 POST …/participants，无 DELETE） */
function addParticipantAreaHtml(m: ChatConversationModel): string {
  if (m.bootstrap === null) return '';
  if (m.addableAgents.length === 0) return `<p class="hint">${esc(CHAT_COPY.participantsNoCandidates)}</p>`;
  return `<form class="chat-participants__form" data-chat-form="add-participant"><label class="visually-hidden" for="chat-participant">${esc(CHAT_COPY.addParticipant)}</label><select id="chat-participant" data-field="participant"><option value="">${esc(CHAT_COPY.participantUnselected)}</option>${agentOptionsHtml(m.addableAgents, '')}</select><button type="submit" class="btn btn--secondary btn--sm" data-action="add-participant">${esc(CHAT_COPY.addParticipant)}</button></form>`;
}

/** 参与者区（8B-1a §12.2 / 8B-2 §12.5）：署名 + 角色 + 可委托对象（取自已发布 Spec 的静态白名单；加参与者不扩大它） */
function participantsHtml(m: ChatConversationModel): string {
  const agents = m.bootstrap?.agents ?? [];
  const hasTargets = m.participants.some((p) => participantTargetsHtml(p, agents) !== '');
  return `<section class="chat-participants" aria-label="${esc(CHAT_COPY.participantsTitle)}"><h3 class="chat-participants__title">${esc(CHAT_COPY.participantsTitle)}</h3><ul class="chat-participants__list">${participantItemsHtml(m.participants, agents)}</ul>${addParticipantAreaHtml(m)}<p class="hint chat-participants__hint">${esc(CHAT_COPY.mentionHint)}</p>${delegateTargetsHintHtml(hasTargets)}</section>`;
}

export function chatConversationPageHtml(m: ChatConversationModel): string {
  if (m.conversation === null) {
    return `${conversationHeaderHtml(null)}${m.error === null ? loadingHtml() : errorHtml(m.error)}`;
  }
  const hasInFlight = m.turns.some((v) => isInFlight(v.turn.taskStatus));
  return `${conversationHeaderHtml(m.conversation)}${demoBannerHtml(m.bootstrap !== null && m.bootstrap.demo)}${participantsHtml(m)}${feedbackHtml(m.feedback)}${m.error === null ? '' : errorHtml({ ...m.error, retry: true })}${scheduleHtml(m.showSchedule)}<div class="chat-stream">${messageStreamHtml(m.turns)}</div>${conversationComposerHtml(m.draft, hasInFlight)}`;
}
