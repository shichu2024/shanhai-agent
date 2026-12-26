import { describe, expect, it } from 'vitest';
import type { ChatApproval, ChatConversation, ChatTurn } from '../src/portal/ui/chatData.js';
import type { TimelineEntry } from '../src/portal/ui/chatTimeline.js';
import { reduceTimeline } from '../src/portal/ui/chatTimeline.js';
import { CHAT_COPY } from '../src/portal/ui/chatData.js';
import {
  approvalCardHtml,
  approvalText,
  chatConversationPageHtml,
  chatPageHtml,
  replyHtml,
  toolCardHtml,
  turnCardHtml,
  type ChatConversationModel,
  type ChatPageModel,
  type TurnView,
} from '../src/portal/ui/chatView.js';
import { esc } from '../src/portal/ui/components.js';

// 第八阶段批次 8-2（设计 V0.3a §4.1.2 / §4.5；TASK-436）：Chat 页 HTML 构建（字符串面纯函数）——
//   首页（会话列表 + Agent 选择器 + 状态说明 / 设置指引 / 演示标识）、会话页（消息流 + 回合卡片 + 审批卡片 + 输入框）、
//   发送门提示、调度按钮、失联横幅 / 僵尸排队、工具卡片折叠与「预览不可得」、回复围栏代码块、转义守卫（模型输出 / 用户消息 / 工具字段）。

const NOW = Date.parse('2026-12-17T10:00:00.000Z');
const REMAINING_PLACEHOLDER_BEASTS = /朱雀|九尾狐|饕餮/;
const HOSTILE = '<script>alert("x")</script>`';

function turn(partial: Partial<ChatTurn> & { turnId: string }): ChatTurn {
  return {
    turnNo: 1,
    taskId: `task-${partial.turnId}`,
    agentId: 'chat-a',
    userMessage: '你好',
    taskStatus: 'succeeded',
    createdAt: '2026-12-17T09:00:00.000Z',
    terminalFailureClass: null,
    cancelReason: null,
    approval: null,
    agentName: 'chat-a',
    startedAt: null,
    queued: false,
    resuming: false,
    delegation: null,
    ...partial,
  };
}

function view(t: ChatTurn, partial: Partial<TurnView> = {}): TurnView {
  return { turn: t, entries: [], approval: t.approval, streamError: null, fallbackPolling: false, feedback: null, lastTraceAt: null, resuming: null, logFile: null, disconnected: false, zombie: false, ...partial };
}

const conversation: ChatConversation = { conversationId: 'conv-1', agentId: 'chat-a', title: null, createdAt: '2026-12-17T09:00:00.000Z', lastTurnAt: null };

function entry(partial: Partial<TimelineEntry> & { kind: TimelineEntry['kind']; eventId: string }): TimelineEntry {
  return { key: `k-${partial.eventId}`, timestamp: '2026-12-17T09:00:01.000Z', ...partial } as TimelineEntry;
}

/** 回合卡片右上角的状态说明（chat-turn__status）的完整文字 */
function turnStatusText(html: string): string {
  return new RegExp('<span class="chat-turn__status">([^<]*)</span>').exec(html)?.[1] ?? '';
}
/** 卡片的可见文字 = 去掉全部标签；徽章的样式类名（badge--status-…）在标签里，不算可见文字 */
function visibleText(html: string): string {
  return html.replace(/<[^>]*>/g, '');
}

const bootstrap = { defaultAgentId: 'chat-a', agents: [{ agentId: 'chat-a', versionId: 'v1', version: 1, name: 'chat-a', chatCompatible: true, delegateTargets: [] }, { agentId: 'chat-b', versionId: 'v1', version: 1, name: 'chat-b', chatCompatible: true, delegateTargets: [] }], providerName: 'demo', demo: true, busy: false, hasPendingQueue: false };

// ---------- 首页 ----------

describe('8-2 chatPageHtml（§4.1.2 首页：会话列表 + 输入区 + Agent 选择器 + 状态说明）', () => {
  const base: ChatPageModel = { loading: false, bootstrap, conversations: [conversation, { ...conversation, conversationId: 'conv-2', title: '标题<b>' }], total: 2, selectedAgentId: 'chat-a', draft: '', feedback: null, error: null, now: NOW };

  it('麒麟页头 + 会话列表（标题 / 短码 / 相对时间）+ Agent 选择器（预选 defaultAgentId）+ provider 名', () => {
    const html = chatPageHtml(base);
    expect(html).toContain('麒麟');
    expect(html).toContain('href="#/chat/conv-1"');
    expect(html).toContain('chat-a');
    expect(html).toContain('chat-b');
    expect(html).toMatch(/<option value="chat-a" selected>/);
    expect(html).toContain('demo');
    expect(html).toContain(CHAT_COPY.agentExplicit);
    expect(html).toContain(CHAT_COPY.composerPlaceholder);
  });

  it('会话标题与草稿经 esc()；空会话列表出空态', () => {
    const html = chatPageHtml({ ...base, draft: HOSTILE });
    expect(html).toContain(esc(HOSTILE));
    expect(html).not.toContain('<script>');
    expect(html).toContain('标题&lt;b&gt;');
    const empty = chatPageHtml({ ...base, conversations: [], total: 0 });
    expect(empty).toContain('尚无会话');
    expect(empty).not.toContain('href="#/chat/');
  });

  it('无候选 Agent → 输入区替换为设置指引（静态占位：需注册并发布对话 Agent），无输入框', () => {
    const html = chatPageHtml({ ...base, bootstrap: { ...bootstrap, agents: [], defaultAgentId: null } });
    expect(html).toContain(CHAT_COPY.setupGuide);
    expect(html).not.toContain('data-action="send"');
    expect(html).not.toContain('<textarea');
  });

  it('演示标识：provider.demo true → 常驻「演示模式」；false → 不出现', () => {
    expect(chatPageHtml(base)).toContain(CHAT_COPY.demoBanner);
    expect(chatPageHtml({ ...base, bootstrap: { ...bootstrap, demo: false } })).not.toContain(CHAT_COPY.demoBanner);
  });

  it('加载态 / 错误态（可重试）/ 反馈条 / 全部已加载提示', () => {
    expect(chatPageHtml({ ...base, loading: true })).toContain('加载中');
    // 单面失败（bootstrap 缺席但列表已到）：列表照常、无输入区
    expect(chatPageHtml({ ...base, bootstrap: null })).toContain('href="#/chat/conv-1"');
    const err = chatPageHtml({ ...base, error: { message: HOSTILE, retry: true } });
    expect(err).toContain(esc(HOSTILE));
    expect(err).toContain('data-action="retry"');
    const fb = chatPageHtml({ ...base, feedback: { kind: 'error', text: '发送失败' } });
    expect(fb).toContain('发送失败');
    expect(fb).toContain('feedback--error');
    expect(chatPageHtml({ ...base, total: 50 })).toContain(CHAT_COPY.listTruncated);
  });

  it('零占位神兽（朱雀 / 九尾狐 / 饕餮）', () => {
    expect(REMAINING_PLACEHOLDER_BEASTS.test(chatPageHtml({ ...base, bootstrap: null, error: { message: 'x', retry: false } }))).toBe(false);
  });
});

// ---------- 会话页 ----------

describe('8-2 chatConversationPageHtml（§4.1.2 会话页：消息流 + 回合卡片 + 输入框 + 发送门）', () => {
  const base: ChatConversationModel = { conversation, turns: [view(turn({ turnId: 'a' }))], participants: [], addableAgents: [], bootstrap, draft: '', feedback: null, error: null, showSchedule: false, now: NOW };

  it('页头 + 用户消息 + 回合卡片（状态徽章）+ 输入框占位「回复在处理完成后一次显示」+ 新会话入口', () => {
    const html = chatConversationPageHtml(base);
    expect(html).toContain('麒麟');
    expect(html).toContain('你好');
    expect(html).toContain('badge--status-succeeded');
    expect(html).toContain(CHAT_COPY.composerPlaceholder);
    expect(html).toContain('href="#/chat"');
    expect(html).toContain('conv-1');
  });

  it('发送门：同会话在途回合 → 提示「本条不含上一轮上下文」且发送框可用；无在途回合 → 不出现', () => {
    for (const status of ['queued', 'running', 'paused'] as const) {
      const html = chatConversationPageHtml({ ...base, turns: [view(turn({ turnId: 'a', taskStatus: status }))] });
      expect(html).toContain(CHAT_COPY.historyExcluded);
      expect(html).not.toMatch(/<textarea[^>]*disabled/);
      expect(html).not.toMatch(/<button[^>]*data-action="send"[^>]*disabled/);
    }
    expect(chatConversationPageHtml(base)).not.toContain(CHAT_COPY.historyExcluded);
  });

  it('「调度排队回合」按钮：模型给 showSchedule → 渲染；否则不渲染', () => {
    expect(chatConversationPageHtml({ ...base, showSchedule: true })).toContain('data-action="schedule"');
    expect(chatConversationPageHtml({ ...base, showSchedule: true })).toContain(CHAT_COPY.scheduleButton);
    expect(chatConversationPageHtml(base)).not.toContain('data-action="schedule"');
  });

  it('失联横幅 / 僵尸排队提示 + 可取消', () => {
    const html = chatConversationPageHtml({ ...base, turns: [view(turn({ turnId: 'a', taskStatus: 'running' }), { disconnected: true }), view(turn({ turnId: 'b', taskStatus: 'queued' }), { zombie: true })] });
    expect(html).toContain(CHAT_COPY.disconnectedBanner);
    expect(html).toContain('href="#/tasks/task-a"');
    expect(html).toContain(CHAT_COPY.zombieQueued);
    expect(html).toContain('data-action="cancel-turn"');
  });

  it('加载态 / 会话不存在错误态 / 反馈条', () => {
    expect(chatConversationPageHtml({ ...base, conversation: null, turns: [] })).toContain('加载中');
    const err = chatConversationPageHtml({ ...base, conversation: null, turns: [], error: { message: '会话不存在', retry: false } });
    expect(err).toContain('会话不存在');
    expect(err).not.toContain('data-action="retry"');
    expect(chatConversationPageHtml({ ...base, feedback: { kind: 'success', text: '已续跑' } })).toContain('已续跑');
  });

  it('零占位神兽（朱雀 / 九尾狐 / 饕餮）', () => {
    expect(REMAINING_PLACEHOLDER_BEASTS.test(chatConversationPageHtml({ ...base, showSchedule: true }))).toBe(false);
  });
});

// ---------- 回合卡片 ----------

describe('8-2 turnCardHtml（§4.5 回合卡片：徽章 / 时间线 / 审批卡片 / 回复 / 链接 / 失败说明）', () => {
  it('终态回复渲染：纯文本 + 围栏代码块（内容一律 esc）', () => {
    const entries = reduceTimeline([], { eventId: 's', eventType: 'task_succeeded', timestamp: 't', callNo: 0, callKind: null, output: { reply: `说明\n\`\`\`ts\nconst x = "<b>";\n\`\`\`` } });
    const html = turnCardHtml(view(turn({ turnId: 'a' }), { entries }), { slotBusy: false });
    expect(html).toContain('说明');
    expect(html).toContain('<pre class="code-block chat-code"><code>const x = &quot;&lt;b&gt;&quot;;</code></pre>');
    expect(html).not.toContain('<b>');
    expect(html).toContain('href="#/tasks/task-a"');
    expect(html).toContain('证据链');
  });

  it('replyHtml：空串不渲染', () => {
    expect(replyHtml('')).toBe('');
    expect(replyHtml('<img src=x onerror=1>')).not.toContain('<img');
  });

  it('链接区：续跑日志 logFile 仅展示（无链接）', () => {
    const html = turnCardHtml(view(turn({ turnId: 'a' }), { logFile: 'C:/data/logs/x.log' }), { slotBusy: false });
    expect(html).toContain('C:/data/logs/x.log');
    expect(html).not.toContain('resume-log');
  });

  it('失败说明：terminalFailureClass 去技术化；cancelReason 展示；回合级反馈条', () => {
    const failed = turnCardHtml(view(turn({ turnId: 'f', taskStatus: 'failed', terminalFailureClass: 'Model(provider_error)' })), { slotBusy: false });
    expect(failed).toContain('<p class="chat-turn__failure">模型调用失败（模型服务返回错误）</p>');
    expect(failed).not.toContain('provider_error');
    const cancelled = turnCardHtml(view(turn({ turnId: 'c', taskStatus: 'cancelled', cancelReason: 'approval_denied' })), { slotBusy: false });
    expect(cancelled).toContain(CHAT_COPY.cancelApprovalDenied);
    const fb = turnCardHtml(view(turn({ turnId: 'c' }), { feedback: { kind: 'success', text: '已续跑（排队中）' } }), { slotBusy: false });
    expect(fb).toContain('已续跑（排队中）');
  });

  it('流内错误：卡片内提示并标注已回落轮询；非终态 done 后不显示「回合结束」', () => {
    const html = turnCardHtml(view(turn({ turnId: 'r', taskStatus: 'running' }), { streamError: '推流中断', fallbackPolling: true }), { slotBusy: false });
    expect(html).toContain('推流中断');
    expect(html).toContain(CHAT_COPY.fallbackPolling);
    expect(html).not.toContain('回合结束');
  });

  it('在途状态文案：queued / running / paused 的回合说明不含「正在生成」', () => {
    for (const status of ['queued', 'running', 'paused'] as const) {
      const html = turnCardHtml(view(turn({ turnId: 'a', taskStatus: status })), { slotBusy: false });
      expect(html).toContain(CHAT_COPY.turnStatusText[status]);
      expect(html).not.toMatch(/正在生成|正在输入/);
    }
  });

  it('8I 终态状态文案（TASK-487）：succeeded / failed / cancelled 的回合卡片右上角显示中文说明，可见文字里没有英文状态名', () => {
    const cases: ReadonlyArray<[string, string, Partial<ChatTurn>]> = [
      ['succeeded', '回合已完成', {}],
      ['failed', '回合失败', { terminalFailureClass: 'Model(provider_error)' }],
      ['cancelled', '回合已取消', { cancelReason: 'approval_denied' }],
    ];
    for (const [status, text, extra] of cases) {
      const html = turnCardHtml(view(turn({ turnId: 't', taskStatus: status, ...extra })), { slotBusy: false });
      expect(turnStatusText(html), status).toBe(text);
      expect(visibleText(html), status).not.toMatch(/succeeded|failed|cancelled/);
    }
  });

  it('8I 在途状态文案不变（TASK-487 回归守卫）：queued / running / paused 的回合说明逐字如下', () => {
    const expected: ReadonlyArray<[string, string]> = [['queued', '已受理，排队等待执行'], ['running', '回合执行中'], ['paused', '回合已暂停']];
    for (const [status, text] of expected) {
      expect(turnStatusText(turnCardHtml(view(turn({ turnId: 'a', taskStatus: status })), { slotBusy: false })), status).toBe(text);
    }
  });

  it('8I 状态说明表只登记六个回合状态；未登记的状态仍显示原始键名（退回规则不变）', () => {
    expect(Object.keys(CHAT_COPY.turnStatusText).sort()).toEqual(['cancelled', 'failed', 'paused', 'queued', 'running', 'succeeded']);
    expect(turnStatusText(turnCardHtml(view(turn({ turnId: 'u', taskStatus: 'zz_unregistered_status' })), { slotBusy: false }))).toBe('zz_unregistered_status');
  });

  it('转义守卫：用户消息 / 模型输出 / 工具字段含 <script>、"、` 时均以转义文本呈现', () => {
    const entries = reduceTimeline(reduceTimeline([], { eventId: 't1', eventType: 'tool_call_requested', timestamp: 't', callNo: 1, callKind: 'tool', toolId: HOSTILE, argsPreview: HOSTILE }), { eventId: 't2', eventType: 'tool_call_executed', timestamp: 't', callNo: 1, callKind: 'tool', toolId: HOSTILE, latencyMs: 1, riskLevel: 'L1', resultPreview: HOSTILE });
    entries.push({ key: 's', eventId: 's', timestamp: 't', kind: 'reply', text: HOSTILE });
    const html = turnCardHtml(view(turn({ turnId: 'x', userMessage: HOSTILE }), { entries }), { slotBusy: false });
    expect(html.split('<script>').length - 1).toBe(0);
    expect(html).toContain(esc(HOSTILE));
  });
});

// ---------- 工具卡片 / 审批卡片 ----------

describe('8-2 toolCardHtml（工具名 / 风险档 / 结果 / 耗时 / 预览；默认折叠）', () => {
  it('完整字段：工具名、风险徽章、结果、耗时、受限预览；<details> 默认折叠', () => {
    const html = toolCardHtml(entry({ kind: 'tool', eventId: 'e', callNo: 1, toolId: 'docs-list', riskLevel: 'L3', status: 'ok', latencyMs: 12, detail: '', argsPreview: '{"path":"a"}', resultPreview: '{"ok":true}' }));
    expect(html).toContain('docs-list');
    expect(html).toContain('badge--danger');
    expect(html).toContain('12');
    expect(html).toContain('{&quot;path&quot;:&quot;a&quot;}');
    expect(html).toContain('{&quot;ok&quot;:true}');
    expect(html).toMatch(/<details class="tool-card">/);
    expect(html).not.toMatch(/<details class="tool-card" open/);
  });

  it('无预览字段 → 「预览不可得」；requested / denied / failed 结果文案', () => {
    const html = toolCardHtml(entry({ kind: 'tool', eventId: 'e', callNo: 1, toolId: 'x', status: 'requested', riskLevel: null, latencyMs: null, argsPreview: null, resultPreview: null, detail: '' }));
    expect(html.split(CHAT_COPY.previewUnavailable).length - 1).toBe(2);
    expect(html).toContain(CHAT_COPY.toolRequested);
    expect(toolCardHtml(entry({ kind: 'tool', eventId: 'e', callNo: 1, toolId: 'x', status: 'denied', riskLevel: 'L0', latencyMs: null, argsPreview: null, resultPreview: null, detail: 'risk_level：不允许' }))).toContain(CHAT_COPY.toolDenied);
    const failed = toolCardHtml(entry({ kind: 'tool', eventId: 'e', callNo: 1, toolId: 'x', status: 'failed', riskLevel: null, latencyMs: null, argsPreview: null, resultPreview: null, detail: 'timeout：超时' }));
    expect(failed).toContain(CHAT_COPY.toolFailed);
    expect(failed).toContain('timeout：超时');
    expect(toolCardHtml(entry({ kind: 'tool', eventId: 'e', callNo: 1, toolId: 'x', status: 'ok', riskLevel: 'L2', latencyMs: null, argsPreview: null, resultPreview: null, detail: '' }))).toContain('—');
  });

  it('模型条目：模型名 / 耗时 / token 用量；失败条目带原因', () => {
    const html = toolCardHtml(entry({ kind: 'model', eventId: 'm', callNo: 1, modelId: 'glm-4.6', latencyMs: 1200, usage: { inputTokens: 10, outputTokens: 20 }, status: 'ok', detail: '' }));
    expect(html).toContain('glm-4.6');
    expect(html).toContain('1,200');
    expect(html).toContain('10 / 20');
    expect(toolCardHtml(entry({ kind: 'model', eventId: 'm', callNo: 2, modelId: null, latencyMs: null, usage: null, status: 'failed', detail: 'provider_error：5xx' }))).toContain('provider_error：5xx');
  });

  it('标记 / 回复条目：文本转义；委托等待标记带子任务链接', () => {
    expect(toolCardHtml(entry({ kind: 'marker', eventId: 'k', text: HOSTILE, childTaskId: null }))).toContain(esc(HOSTILE));
    expect(toolCardHtml(entry({ kind: 'marker', eventId: 'k', text: '子任务等待处置', childTaskId: 'task-child' }))).toContain('href="#/tasks/task-child"');
    expect(toolCardHtml(entry({ kind: 'reply', eventId: 'r', text: '<b>回复</b>' }))).toBe(''); // 回复条目不进时间线（由「回复」区渲染，见上）
  });
});

describe('8-2 approvalCardHtml（§4.5 审批卡片三态）', () => {
  const pending: ChatApproval = { requestId: 'req-1', toolId: 'l3-op', decision: 'pending', decidedAt: null, timeoutAt: '2030-01-01T00:00:00.000Z', callRef: '3' };

  it('待审批：批准 / 驳回按钮（既有审批端点）', () => {
    const html = approvalCardHtml(pending, 'paused');
    expect(html).toContain('data-action="approve"');
    expect(html).toContain('data-action="deny"');
    expect(html).toContain('data-request-id="req-1"');
    expect(html).toContain('l3-op');
    expect(html).not.toContain('data-action="resume"');
  });

  it('已批准待续跑：「续跑」按钮', () => {
    const html = approvalCardHtml({ ...pending, decision: 'approved', decidedAt: 't' }, 'paused');
    expect(html).toContain('data-action="resume"');
    expect(html).toContain(CHAT_COPY.approvalApproved);
    expect(html).not.toContain('data-action="approve"');
  });

  // 返修轮 1 R1-P2-①：说明文案由决议 + 回合状态共同派生——终态 / 续跑中不得再出现「可续跑」
  it('已批准说明文案三态：paused → 可续跑；running / queued → 续跑中 / 排队中；succeeded / failed / cancelled → 已批准（无「可续跑」）', () => {
    const approved: ChatApproval = { ...pending, decision: 'approved', decidedAt: 't' };
    for (const status of ['succeeded', 'failed', 'cancelled'] as const) {
      const html = approvalCardHtml(approved, status);
      expect(html).toContain('审批已批准');
      expect(html).not.toContain('可续跑'); // 终态不得引导不可用动作
      expect(html).not.toContain('data-action=');
      expect(html).toContain(CHAT_COPY.approvalApprovedDone);
    }
    const running = approvalCardHtml(approved, 'running');
    expect(running).not.toContain('可续跑');
    expect(running).not.toContain('data-action=');
    expect(running).toContain(CHAT_COPY.approvalApprovedResuming);
    const queued = approvalCardHtml(approved, 'queued');
    expect(queued).not.toContain('可续跑');
    expect(queued).not.toContain('data-action=');
    expect(queued).toContain(CHAT_COPY.approvalApprovedQueued);
  });

  // 返修轮 1 R1-P2-②：续跑 202 后的本地在途态（resuming）——投影仍为 paused 时按钮收口、文案为「续跑中 / 排队中」
  it('续跑 202 后本地在途态：投影仍 paused → 无「续跑」按钮，说明为续跑中（pid）/ 排队中（queued）', () => {
    const approved: ChatApproval = { ...pending, decision: 'approved', decidedAt: 't' };
    for (const [resuming, text] of [['pid', CHAT_COPY.approvalApprovedResuming], ['queued', CHAT_COPY.approvalApprovedQueued]] as const) {
      const html = approvalCardHtml(approved, 'paused', resuming);
      expect(html).not.toContain('data-action='); // 操作区收口
      expect(html).not.toContain('可续跑');
      expect(html).toContain(text);
    }
    expect(approvalCardHtml(approved, 'paused', null)).toContain('data-action="resume"'); // 无在途态：按钮照常
  });

  it('已驳回：说明，无按钮；superseded → 不渲染卡片', () => {
    const denied = approvalCardHtml({ ...pending, decision: 'denied', decidedAt: 't' }, 'cancelled');
    expect(denied).toContain(CHAT_COPY.approvalDenied);
    expect(denied).not.toContain('data-chat-action');
    expect(approvalCardHtml({ ...pending, decision: 'superseded' }, 'running')).toBe('');
  });

  it('待审批但回合已非 paused（续跑中 / 已终态）→ 不出按钮，仅说明', () => {
    expect(approvalCardHtml(pending, 'running')).not.toContain('data-chat-action');
    expect(approvalCardHtml(pending, 'succeeded')).not.toContain('data-chat-action');
  });

  it('字段转义：toolId hostile', () => {
    expect(approvalCardHtml({ ...pending, toolId: HOSTILE }, 'paused')).toContain(esc(HOSTILE));
  });
});

// 8A 收尾（TASK-448，8B-0 评估遗留项 O-1）：经旧接口排队续跑的回合，投影仍 paused 但服务面给出 queued=true——
// 与「本页刚发出续跑 202」的本地在途态 resuming='queued' 等价：说明为「排队中」、操作区收口（不出「续跑」按钮）。
describe('8A 收尾（TASK-448 O-1）：投影 queued=true ≡ 本地 resuming=queued', () => {
  const pending: ChatApproval = { requestId: 'req-1', toolId: 'l3-op', decision: 'pending', decidedAt: null, timeoutAt: '2030-01-01T00:00:00.000Z', callRef: '3' };
  const approved: ChatApproval = { ...pending, decision: 'approved', decidedAt: 't' };

  it('approvalText：paused ∧ queued → 「排队中」；与 resuming=queued 同文案', () => {
    expect(approvalText(approved, 'paused', null, true)).toBe(CHAT_COPY.approvalApprovedQueued);
    expect(approvalText(approved, 'paused', null, true)).toBe(approvalText(approved, 'paused', 'queued'));
    expect(approvalText(approved, 'paused', null, true)).not.toContain('可续跑');
  });

  it('approvalText：queued=false / 缺省 → 原行为不变（「可续跑」）；终态优先于 queued', () => {
    expect(approvalText(approved, 'paused', null, false)).toBe(CHAT_COPY.approvalApproved);
    expect(approvalText(approved, 'paused', null)).toBe(CHAT_COPY.approvalApproved);
    expect(approvalText(approved, 'running', null, true)).toBe(CHAT_COPY.approvalApprovedResuming);
    expect(approvalText(approved, 'succeeded', null, true)).toBe(CHAT_COPY.approvalApprovedDone);
    expect(approvalText(pending, 'paused', null, true)).toBe(CHAT_COPY.approvalPending); // 决议优先
  });

  it('approvalCardHtml：queued=true → 整卡与 resuming=queued 逐字相同（无「续跑」按钮）；queued=false → 按钮照常', () => {
    expect(approvalCardHtml(approved, 'paused', null, true)).toBe(approvalCardHtml(approved, 'paused', 'queued'));
    expect(approvalCardHtml(approved, 'paused', null, true)).not.toContain('data-action=');
    expect(approvalCardHtml(approved, 'paused', null, false)).toContain('data-action="resume"');
    expect(approvalCardHtml(approved, 'paused')).toContain('data-action="resume"');
  });

  it('整回合卡片（turnCardHtml）：投影 paused + queued → 说明「排队中」且无「续跑」按钮', () => {
    const queuedTurn = turn({ turnId: 'q', taskStatus: 'paused', queued: true, approval: approved });
    const html = turnCardHtml(view(queuedTurn), { slotBusy: true }); // resuming=null：模拟经旧接口续跑（本页无本地在途态）
    expect(html).toContain(CHAT_COPY.approvalApprovedQueued);
    expect(html).not.toContain(CHAT_COPY.approvalApproved);
    expect(html).not.toContain('data-action="resume"');
    expect(turnCardHtml(view({ ...queuedTurn, queued: false }), { slotBusy: true })).toContain('data-action="resume"');
  });
});

// 第八阶段批次 8E（TASK-479）：运行中回合卡片显示「已运行时长 · 最近事件时间」（文案由页面控制器按时钟计算后传入，视图只渲染）。
describe('8E turnCardHtml（运行中回合进度行）', () => {
  const running = view(turn({ turnId: 'p', taskStatus: 'running' }), { runningProgress: '已运行 1 分 25 秒 · 最近事件 2026-12-17 09:59:30' });

  it('runningProgress 非空 → 渲染进度行（带 data-progress-turn 供计时刷新定位）；null / 缺省 → 不渲染', () => {
    const html = turnCardHtml(running, { slotBusy: false });
    expect(html).toContain('data-progress-turn="p"');
    expect(html).toContain('已运行 1 分 25 秒 · 最近事件 2026-12-17 09:59:30');
    // 进度行只出现一处（单个 <p>）；该断言同时钉住「一张卡片不重复渲染进度行」
    expect(html.split('chat-turn__progress').length - 1).toBe(1);
    expect(turnCardHtml({ ...running, runningProgress: null }, { slotBusy: false })).not.toContain('chat-turn__progress');
    expect(turnCardHtml(view(turn({ turnId: 'p', taskStatus: 'running' })), { slotBusy: false })).not.toContain('chat-turn__progress');
  });

  it('进度行文本经 esc()', () => {
    expect(turnCardHtml({ ...running, runningProgress: HOSTILE }, { slotBusy: false })).toContain(esc(HOSTILE));
    expect(turnCardHtml({ ...running, runningProgress: HOSTILE }, { slotBusy: false })).not.toContain('<script>');
  });
});
