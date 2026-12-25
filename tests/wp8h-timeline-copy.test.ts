import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import * as chatReplyTextModule from '../src/portal/ui/chatReplyText.js';
import { agentDetailHtml } from '../src/portal/ui/agentsView.js';
import { reportUiOf } from '../src/portal/ui/agentsData.js';
import { decisionBadgeHtml } from '../src/portal/ui/approvalsView.js';
import { CHAT_COPY, type ChatTurn } from '../src/portal/ui/chatData.js';
import { failureExplanation } from '../src/portal/ui/chatReplyText.js';
import { reduceTimeline, type TimelineEntry, type ToolEntry, type TraceEnvelopeLike } from '../src/portal/ui/chatTimeline.js';
import { chatConversationPageHtml, toolCardHtml, turnCardHtml, type TurnView } from '../src/portal/ui/chatView.js';
import { statusBadgeHtml } from '../src/portal/ui/components.js';
import { explainFailure, UI_ERROR_TEXT } from '../src/portal/ui/errors.js';
import { ownValue, textOf } from '../src/portal/ui/lookup.js';
import { beastHeaderOf } from '../src/portal/ui/nav.js';
import { observeCapabilitiesHtml } from '../src/portal/ui/observeCapabilitiesView.js';
import { evolutionStatusBadgeHtml, observeEvolutionDetailHtml, observeEvolutionHtml } from '../src/portal/ui/observeEvolutionView.js';
import type { PortalUiView } from '../src/portal/ui/routes.js';
import { sourceLabel } from '../src/portal/ui/tasksView.js';

// 第八阶段 8H（TASK-484）：对话时间线失败文案与卡片对齐，门户界面按键查表统一判断自有属性。本文件先红后绿（红证据归档）。
//   ① 时间线的失败标记与卡片使用同一份说明（failureExplanation）；只给类别的旧查表与旧文案删除；取消原因的标记不变；
//   ② 时间线里失败的调用条目（attempt_failed）以白话说明开头，其后保留服务端消息与重试提示；子类未登记时显示不变；
//   ③ 界面按字符串键查文案表时只认表自己的键：constructor / toString / __proto__ / hasOwnProperty 这类键名按未登记处理。
//   ④ 8I（TASK-487）：回合状态说明表（CHAT_COPY.turnStatusText）补登记三个终态，③ 的「已登记的键照常显示表里的文案」同样覆盖终态。

const NOW = Date.parse('2026-12-19T10:00:00.000Z');
const RECENT = new Date(NOW - 60_000).toISOString();

/** 回合夹具：ChatTurn 的全部字段齐全 */
function turn(partial: Partial<ChatTurn> & { turnId: string }): ChatTurn {
  return {
    turnNo: 1,
    taskId: `task-${partial.turnId}`,
    agentId: 'chat-a',
    agentName: '甲',
    userMessage: '你好',
    taskStatus: 'succeeded',
    createdAt: RECENT,
    startedAt: RECENT,
    terminalFailureClass: null,
    cancelReason: null,
    approval: null,
    queued: false,
    resuming: false,
    delegation: null,
    ...partial,
  };
}
function view(t: ChatTurn, entries: ReadonlyArray<TimelineEntry> = []): TurnView {
  return { turn: t, entries, approval: t.approval, streamError: null, fallbackPolling: false, feedback: null, lastTraceAt: null, logFile: null, resuming: null, disconnected: false, zombie: false };
}
function env(eventType: string, extra: Record<string, unknown> = {}): TraceEnvelopeLike {
  return { eventId: `e-${eventType}`, eventType, timestamp: RECENT, callNo: 1, callKind: 'model', ...extra };
}
function toolEntryOf(status: string): ToolEntry {
  return { key: 'tool:1', eventId: 'e', timestamp: RECENT, kind: 'tool', callNo: 1, toolId: 'docs-read', riskLevel: null, status: status as ToolEntry['status'], latencyMs: null, detail: '', argsPreview: null, resultPreview: null };
}
/** 时间线里失败标记的完整文案（标记条目的 text） */
function failedMarkerText(failureClass: string, subClass: string): string {
  const entries = reduceTimeline([], env('task_failed', { failureClass, subClass }));
  const marker = entries[0];
  return marker !== undefined && marker.kind === 'marker' ? marker.text : '';
}

// ---------- ① 时间线的失败标记与卡片使用同一份说明 ----------

/** 三种情况的完整最终文案：期望值是字面量，不从实现侧的常量拼出 */
const MARKER_CASES: ReadonlyArray<[string, string, string]> = [
  ['Runtime', 'BudgetExceeded', '运行失败（调用次数或预算用尽）'],
  ['Runtime', 'CrashRecovery', '运行失败（执行进程意外退出）'],
  ['Model', 'schema_violation', '模型调用失败（输出与约定格式不符）'],
];

describe('8H ① 时间线的失败标记与卡片使用同一份说明', () => {
  it.each(MARKER_CASES)('task_failed（%s(%s)）→ 标记文案「%s」，与失败卡片逐字相同', (failureClass, subClass, expected) => {
    expect(failedMarkerText(failureClass, subClass)).toBe(expected);
    expect(failedMarkerText(failureClass, subClass)).toBe(failureExplanation(`${failureClass}(${subClass})`, null));
    const card = turnCardHtml(view(turn({ turnId: 'f', taskStatus: 'failed', terminalFailureClass: `${failureClass}(${subClass})` })), { slotBusy: false });
    expect(card).toContain(`<p class="chat-turn__failure">${expected}</p>`);
  });

  it('21 个子类的失败标记都等于同一失败在卡片上的说明（预算用尽、超过时限、内部错误不再写「执行进程意外退出」）', () => {
    const subclasses: ReadonlyArray<[string, string]> = [
      ['Model', 'provider_error'], ['Model', 'provider_infra'], ['Model', 'call_timeout'], ['Model', 'unparseable_output'], ['Model', 'schema_violation'], ['Model', 'enum_violation'], ['Model', 'format_violation'],
      ['Model', 'truncation'], ['Model', 'provider_rejected_schema'], ['Tool', 'execution_failed'], ['Tool', 'timeout'], ['Tool', 'invalid_params'], ['Policy', 'PolicyBlocked'], ['Policy', 'ApprovalTimeout'],
      ['Runtime', 'BudgetExceeded'], ['Runtime', 'TaskTimeout'], ['Runtime', 'CrashRecovery'], ['Runtime', 'internal_error'], ['Output', 'ContractViolation'], ['Input', 'contract_mismatch'], ['Spec', 'defensive_revalidation_failed'],
    ];
    expect(subclasses).toHaveLength(21);
    for (const [failureClass, subClass] of subclasses) {
      const expected = failureExplanation(`${failureClass}(${subClass})`, null);
      expect(expected, `${failureClass}(${subClass})`).not.toContain('已被恢复机制标记为失败');
      expect(failedMarkerText(failureClass, subClass), `${failureClass}(${subClass})`).toBe(expected);
    }
    expect(failedMarkerText('Runtime', 'TaskTimeout')).toBe('运行失败（任务超过时限）');
    expect(failedMarkerText('Runtime', 'internal_error')).toBe('运行失败（内部错误）');
  });

  it('标记不含原始标识；整张回合卡片里标记与失败说明是同一句话（HTML 完整片段）', () => {
    const entries = reduceTimeline([], env('task_failed', { failureClass: 'Runtime', subClass: 'BudgetExceeded' }));
    const html = turnCardHtml(view(turn({ turnId: 'f', taskStatus: 'failed', terminalFailureClass: 'Runtime(BudgetExceeded)' }), entries), { slotBusy: false });
    expect(html).toContain('<li class="timeline__item timeline__item--marker"><span class="timeline__dot" aria-hidden="true"></span><span class="timeline__label">运行失败（调用次数或预算用尽）</span>');
    expect(html).toContain('<p class="chat-turn__failure">运行失败（调用次数或预算用尽）</p>');
    expect(html).not.toContain('BudgetExceeded');
    expect(html).not.toContain('已被恢复机制标记为失败');
  });

  it('类别未知 / 写法畸形 / 与对象原型上的属性同名 → 「回合执行失败」；取消原因的标记保持现状', () => {
    expect(failedMarkerText('Whatever', 'timeout')).toBe('回合执行失败');
    expect(failedMarkerText('', '')).toBe('回合执行失败');
    for (const key of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) expect(failedMarkerText(key, key), key).toBe('回合执行失败');
    const cancelled = (cancelReason: string | undefined): string => {
      const marker = reduceTimeline([], env('task_cancelled', { cancelReason }))[0];
      return marker !== undefined && marker.kind === 'marker' ? marker.text : '';
    };
    expect(cancelled('user')).toBe('用户取消');
    expect(cancelled('approval_timeout')).toBe('审批超时，回合已取消');
    expect(cancelled('internal_cleanup')).toBe('回合未能启动，已被系统清理');
    expect(cancelled('mystery')).toBe('已取消（mystery）');
    for (const key of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) expect(cancelled(key), key).toBe(`已取消（${key}）`);
    expect(cancelled(undefined)).toBe('');
  });

  it('只给类别的旧查表与旧文案已删除：failureText 不再导出，CHAT_COPY 不再含七个类别文案键，其余失败文案键都有调用方', () => {
    expect(Object.keys(chatReplyTextModule)).not.toContain('failureText');
    for (const key of ['failureModel', 'failureTool', 'failurePolicy', 'failureRuntime', 'failureOutput', 'failureInput', 'failureSpec']) expect(CHAT_COPY, key).not.toHaveProperty(key);
    expect(Object.keys(CHAT_COPY)).toEqual(expect.arrayContaining(['failureUnknown', 'failureCardClass', 'failureSub', 'cancelledPrefix']));
    const uiDir = new URL('../src/portal/ui/', import.meta.url);
    const sources = readdirSync(uiDir).filter((name) => name.endsWith('.ts') && name !== 'chatData.ts').map((name) => readFileSync(new URL(name, uiDir), 'utf8')).join('\n');
    for (const key of Object.keys(CHAT_COPY).filter((k) => k.startsWith('failure') || k.startsWith('cancel'))) {
      expect(sources, `CHAT_COPY.${key}`).toContain(`CHAT_COPY.${key}`);
    }
  });
});

// ---------- ② 失败的调用条目以白话说明开头 ----------

/** 失败调用条目的完整说明：期望值是字面量 */
const CALL_CASES: ReadonlyArray<{ callKind: string; failureClass?: string; subClass: string; message: string; willRetry?: unknown; detail: string }> = [
  { callKind: 'model', failureClass: 'Model', subClass: 'schema_violation', message: '输出不符合约定（1 次退避）', willRetry: true, detail: '输出与约定格式不符：输出不符合约定（1 次退避）（将重试）' },
  { callKind: 'model', failureClass: 'Model', subClass: 'schema_violation', message: '输出不符合约定', willRetry: false, detail: '输出与约定格式不符：输出不符合约定' },
  { callKind: 'model', failureClass: 'Model', subClass: 'provider_error', message: '模型服务返回 500', willRetry: true, detail: '模型服务返回错误：模型服务返回 500（将重试）' },
  { callKind: 'tool', failureClass: 'Tool', subClass: 'timeout', message: '委托执行超时', willRetry: false, detail: '超时：委托执行超时' },
  { callKind: 'tool', failureClass: 'Tool', subClass: 'invalid_params', message: '参数错', willRetry: false, detail: '工具参数不合法：参数错' },
  // 说明登记为空串（= 与类别短语是同一件事）的子类：条目以类别短语开头
  { callKind: 'tool', failureClass: 'Tool', subClass: 'execution_failed', message: '失败演示', willRetry: false, detail: '工具执行失败：失败演示' },
  { callKind: 'model', failureClass: 'Model', subClass: 'BudgetExceeded', message: '预算已用完', willRetry: false, detail: '调用次数或预算用尽：预算已用完' },
  { callKind: 'model', failureClass: 'Model', subClass: 'CrashRecovery', message: '进程退出', willRetry: false, detail: '执行进程意外退出：进程退出' },
  // 子类未登记：保持原来的显示（子类名：服务端消息）
  { callKind: 'model', failureClass: 'Model', subClass: 'brand_new_subclass', message: '新子类', willRetry: true, detail: 'brand_new_subclass：新子类（将重试）' },
  { callKind: 'tool', subClass: 'execution_failed', message: '旧帧没有类别', willRetry: false, detail: 'execution_failed：旧帧没有类别' },
  { callKind: 'model', subClass: '', message: '没有子类', willRetry: false, detail: '：没有子类' },
  { callKind: 'tool', failureClass: 'Tool', subClass: 'constructor', message: '原型属性名', willRetry: false, detail: 'constructor：原型属性名' },
];

describe('8H ② 失败的调用条目以白话说明开头，其后保留服务端消息与重试提示', () => {
  it.each(CALL_CASES)('attempt_failed（$callKind / $subClass / willRetry=$willRetry）→ 「$detail」', (c) => {
    const { detail: _expected, ...fields } = c;
    const entry = reduceTimeline([], env('attempt_failed', fields))[0];
    expect(entry).toMatchObject({ kind: c.callKind, status: 'failed', detail: c.detail });
  });

  it('子类未登记（新子类、空子类名、与对象原型上的属性同名）的条目：说明与原来的「子类名：服务端消息」拼法逐字相同', () => {
    for (const subClass of ['brand_new_subclass', '', 'constructor', '__proto__']) {
      const before = `${subClass}：消息（将重试）`;
      expect(reduceTimeline([], env('attempt_failed', { callKind: 'model', failureClass: 'Model', subClass, message: '消息', willRetry: true }))[0], subClass).toMatchObject({ detail: before });
    }
    // 说明登记为空串的子类，帧里没有类别时也保持原样
    expect(reduceTimeline([], env('attempt_failed', { callKind: 'tool', subClass: 'execution_failed', message: '失败演示' }))[0]).toMatchObject({ detail: 'execution_failed：失败演示' });
  });

  it('模型条目与工具卡片的 HTML 完整片段：说明跟在「失败」之后，服务端消息里的尖括号已转义', () => {
    const entries = reduceTimeline(reduceTimeline([], env('tool_call_requested', { callNo: 3, callKind: 'tool', toolId: 'docs-read' })), env('attempt_failed', { callNo: 3, callKind: 'tool', failureClass: 'Tool', subClass: 'timeout', message: '委托<b>执行</b>超时', willRetry: false }));
    expect(entries[0]).toMatchObject({ kind: 'tool', status: 'failed', detail: '超时：委托<b>执行</b>超时' });
    const toolHtml = toolCardHtml(entries[0]);
    expect(toolHtml).toContain('工具 <span class="mono">docs-read</span> 失败 · — ms · 超时：委托&lt;b&gt;执行&lt;/b&gt;超时');
    expect(toolHtml).not.toContain('<b>');
    const model = reduceTimeline([], env('attempt_failed', { callNo: 4, callKind: 'model', failureClass: 'Model', subClass: 'schema_violation', message: '输出不符合约定', willRetry: true }))[0];
    expect(toolCardHtml(model)).toContain('<span class="text-danger">失败：输出与约定格式不符：输出不符合约定（将重试）</span>');
    expect(toolCardHtml(model)).not.toContain('schema_violation');
  });

  it('同一次调用的多次尝试归并为一条条目：流式期间先显示带「（将重试）」的说明，最终显示最后一次尝试的说明（真实 Trace：callNo 相同、attemptNo 递增）', () => {
    const attempt = (attemptNo: number, willRetry: boolean): TraceEnvelopeLike => env('attempt_failed', { callNo: 1, attemptNo, failureClass: 'Model', subClass: 'schema_violation', message: `第 ${attemptNo} 次尝试`, willRetry });
    let entries = reduceTimeline([], attempt(1, true));
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ kind: 'model', callNo: 1, status: 'failed', detail: '输出与约定格式不符：第 1 次尝试（将重试）' });
    entries = reduceTimeline(entries, attempt(2, true));
    entries = reduceTimeline(entries, attempt(3, false));
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ status: 'failed', detail: '输出与约定格式不符：第 3 次尝试' });
  });

  it('同一次调用先建条目、后失败：条目就地改为失败并带说明；policy_denied 条目的显示不变', () => {
    let entries = reduceTimeline([], env('tool_call_requested', { callNo: 2, callKind: 'tool', toolId: 'docs-read' }));
    expect(entries[0]).toMatchObject({ kind: 'tool', status: 'requested', detail: '' });
    entries = reduceTimeline(entries, env('attempt_failed', { callNo: 2, callKind: 'tool', failureClass: 'Tool', subClass: 'invalid_params', message: '参数错', willRetry: true }));
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ kind: 'tool', status: 'failed', detail: '工具参数不合法：参数错（将重试）' });
    const denied = reduceTimeline([], env('policy_denied', { callKind: 'tool', toolId: 'rm', reasonCode: 'risk_level', message: '不允许' }))[0];
    expect(denied).toMatchObject({ kind: 'tool', status: 'denied', detail: 'risk_level：不允许' });
  });
});

// ---------- ③ 按键查表只认表自己的键 ----------

const HOSTILE_KEYS: ReadonlyArray<string> = ['constructor', 'toString', '__proto__', 'hasOwnProperty'];
const PLAIN_UNKNOWN = 'zz_unregistered_key';
/** 输出里出现的键本身抹成占位符（未知值的兜底多是「显示原值」，比较的是走了哪条分支） */
const mask = (out: string, key: string): string => out.split(key).join('⟨key⟩');

const CONVERSATION = { conversationId: 'conv-1', agentId: 'chat-m', title: null, createdAt: RECENT, lastTurnAt: null };
const PAGE_BASE = { conversation: CONVERSATION, turns: [], addableAgents: [], bootstrap: null, draft: '', feedback: null, error: null, showSchedule: false, now: NOW };
const speech = (partial: Record<string, unknown> = {}): Record<string, unknown> => ({ seqNo: 0, role: 'opening', speakerAgentId: 'chat-m', roundNo: 0, turnId: 't1', taskId: 'k-t1', taskStatus: 'succeeded', interjections: [], reply: '开场', ...partial });
const discussion = (partial: Record<string, unknown> = {}): Record<string, unknown> => ({ discussionId: 'd1', status: 'running', roundNo: 1, maxRounds: 2, moderatorAgentId: 'chat-m', participants: ['chat-a'], endReason: null, summaryTurnId: null, pendingInterjections: 0, topic: '议题', maxTurns: 6, currentTurnId: 'k-t1', pauseRequested: false, pendingInterjectionTexts: [], speeches: [speech()], ...partial });
const pageHtml = (extra: Record<string, unknown>): string => chatConversationPageHtml({ ...PAGE_BASE, ...extra } as never);
const fragment = (html: string, className: string): string => new RegExp(`class="${className}">([^<]*)<`).exec(html)?.[1] ?? '';
const capabilityRow = (partial: Record<string, unknown> = {}): Record<string, unknown> => ({ capabilityId: 'cap-1', agentId: 'chat-a', kind: 'capability', origin: 'derived', status: 'active', statement: '陈述', evidenceRefCount: 0, evidencePending: false, createdAt: RECENT, decidedAt: null, decidedBy: null, ...partial });
const capabilitiesHtml = (row: Record<string, unknown>): string => observeCapabilitiesHtml({ agents: [], filters: { agent: null, kind: null, status: null }, rows: [row], now: NOW } as never);
const evolutionRow = (partial: Record<string, unknown> = {}): Record<string, unknown> => ({ candidateId: 'cand-1', agentId: 'chat-a', trigger: 'repeated_failure', status: 'open', proposedChange: '变更摘要', createdAt: RECENT, decidedAt: null, decidedBy: null, ...partial });
const agentDetailHtmlOf = (kind: string, origin: string): string => agentDetailHtml({
  agentId: 'chat-a',
  card: { error: '未加载', data: null },
  insight: { error: null, data: { generatedAt: RECENT, versionId: 'v1', declared: {}, activeCounts: { capability: 1, limitation: 0 }, activeEntries: [{ capabilityId: 'cap-1', kind, statement: '陈述', origin, evidenceCount: 1 }], openCandidates: { total: 1, evidencePending: 0 }, emptyHint: null, behaviorSince: RECENT, behaviorStatus: 'ok', behaviorInsufficientNote: null } },
  trend: { error: '未加载', data: null },
  report: { error: '未加载', data: null },
  bucket: 'day',
  now: NOW,
});

interface TableCase {
  /** 文案表与使用它的位置 */
  table: string;
  /** 已登记的键 → 页面上应出现的文案（表不能变成「一律显示原值」） */
  known: readonly [string, string];
  /** 同一张表里另外登记、同样要覆盖的键（8I，TASK-487：回合状态说明的三个终态） */
  alsoKnown?: ReadonlyArray<readonly [string, string]>;
  render(key: string): string;
}

/** 键取自服务端字符串（或由它归一而来）的每一张文案表。连接状态（main.ts）、页面标题（pages.ts）与演进分组的键只能是程序内的枚举，外部传不进来，不在此表 */
const TABLES: ReadonlyArray<TableCase> = [
  { table: 'CANCEL_TEXT（取消说明）', known: ['approval_timeout', '审批超时，回合已取消'], render: (key) => String(failureExplanation(null, key)) },
  { table: 'UI_ERROR_TEXT（接口错误说明）', known: ['not_found', UI_ERROR_TEXT.not_found], render: (key) => String(explainFailure({ ok: false, kind: 'http', status: 400, code: key, message: '服务端消息' })) },
  { table: 'APPROVAL_DECISION_LABELS（审批决议徽章）', known: ['denied', '已否决'], render: (key) => decisionBadgeHtml(key) },
  { table: 'STATUS_LABELS（任务状态徽章）', known: ['running', '运行中'], render: (key) => statusBadgeHtml(key) },
  { table: 'SOURCE_LABELS（任务来源列）', known: ['delegate', '委托'], render: (key) => sourceLabel(key) },
  { table: 'TOOL_STATUS_TEXT（时间线工具卡片的结果）', known: ['denied', '被策略拒绝'], render: (key) => toolCardHtml(toolEntryOf(key)) },
  { table: 'CHAT_COPY.turnStatusText（回合状态说明）', known: ['running', '回合执行中'], alsoKnown: [['succeeded', '回合已完成'], ['failed', '回合失败'], ['cancelled', '回合已取消']], render: (key) => fragment(turnCardHtml(view(turn({ turnId: 's', taskStatus: key })), { slotBusy: false }), 'chat-turn__status') },
  { table: 'DISCUSSION_STATUS_TEXT（互谈状态）', known: ['paused', '已暂停'], render: (key) => fragment(pageHtml({ participants: [], discussions: [{ discussion: discussion({ status: key }), nameOf: () => '主持人', turnOf: () => null }], discussionForm: null }), 'chat-discussion__status') },
  { table: 'DISCUSSION_ROLE_TEXT（互谈发言的角色）', known: ['summary', '主持人总结'], render: (key) => fragment(pageHtml({ participants: [], discussions: [{ discussion: discussion({ speeches: [speech({ role: key })] }), nameOf: () => '主持人', turnOf: () => null }], discussionForm: null }), 'chat-discussion__role') },
  { table: 'CHAT_COPY.participantRole（会话参与者角色）', known: ['member', '参与者'], render: (key) => fragment(pageHtml({ participants: [{ agentId: 'chat-a', role: key, name: '甲' }] }), 'chat-participants__role') },
  { table: 'CAPABILITY_KIND_LABELS（观测·能力页「类型」列）', known: ['limitation', '<td>局限</td>'], render: (key) => capabilitiesHtml(capabilityRow({ kind: key })) },
  { table: 'CAPABILITY_ORIGIN_LABELS（观测·能力页「来源」列）', known: ['manual', '<td>人工</td>'], render: (key) => capabilitiesHtml(capabilityRow({ origin: key })) },
  { table: 'CAPABILITY_STATUS_LABELS（观测·能力页「状态」列）', known: ['retired', '<td>已退场</td>'], render: (key) => capabilitiesHtml(capabilityRow({ status: key })) },
  { table: 'EVOLUTION_STATUS_LABELS（观测·演进状态徽章）', known: ['dismissed', '已驳回'], render: (key) => evolutionStatusBadgeHtml(key) },
  { table: 'EVOLUTION_TRIGGER_LABELS（观测·演进列表「触发」列）', known: ['capability_degradation', '<td>能力退化</td>'], render: (key) => observeEvolutionHtml([evolutionRow({ trigger: key })] as never) },
  { table: 'EVOLUTION_TRIGGER_LABELS（观测·演进详情页）', known: ['capability_degradation', '<dt>触发</dt><dd>能力退化</dd>'], render: (key) => observeEvolutionDetailHtml({ row: evolutionRow({ trigger: key }) as never, evidenceRefs: [] }) },
  { table: 'CAPABILITY_KIND_LABELS（Agent 详情·断言面）', known: ['limitation', '<span class="badge">局限</span>'], render: (key) => agentDetailHtmlOf(key, 'derived') },
  { table: 'CAPABILITY_ORIGIN_LABELS（Agent 详情·断言面）', known: ['manual', '人工 · 证据 1'], render: (key) => agentDetailHtmlOf('capability', key) },
  { table: '报告摘要的晋级状态文案（agentsData.reportUiOf）', known: ['insufficient-sample', '样本不足'], render: (key) => String(reportUiOf({ promoteCriteria: { status: key } })?.promoteLabel) },
  { table: 'BEAST_HEADERS（页头神兽行）', known: ['tasks', '应龙'], render: (key) => { const hit = beastHeaderOf(key as PortalUiView); return hit === null ? '' : hit.beast; } },
];

describe('8H ③ 按键查表只认表自己的键', () => {
  it.each(TABLES)('$table：constructor / toString / __proto__ / hasOwnProperty 作键 → 与未登记的普通键结果相同，不露出对象原型上的内容', (tc) => {
    const plain = mask(String(tc.render(PLAIN_UNKNOWN)), PLAIN_UNKNOWN);
    for (const key of HOSTILE_KEYS) {
      const out = String(tc.render(key));
      expect(mask(out, key), `键 ${key}`).toBe(plain);
      expect(out, `键 ${key}`).not.toMatch(/native code|\[object Object\]/);
    }
  });

  it.each(TABLES)('$table：已登记的键照常显示表里的文案', (tc) => {
    for (const [key, text] of [tc.known, ...(tc.alsoKnown ?? [])]) {
      expect(String(tc.render(key)), `键 ${key}`).toContain(text);
    }
  });

  it('表驱动清单共 20 张表（删改条目时同步本数字，防止悄悄少测）', () => {
    expect(TABLES).toHaveLength(20);
  });
});

// ---------- 统一查表函数 ----------

describe('8H ③ 统一查表函数（lookup.ts）', () => {
  const table: Record<string, string> = { known: '文案' };

  it('ownValue：登记过的键 → 表里的值；未登记的键与对象原型上的属性名 → undefined；值不限于字符串', () => {
    expect(ownValue(table, 'known')).toBe('文案');
    expect(ownValue(table, PLAIN_UNKNOWN)).toBeUndefined();
    for (const key of HOSTILE_KEYS) expect(ownValue(table, key), key).toBeUndefined();
    const objects: Record<string, { id: number }> = { a: { id: 1 } };
    expect(ownValue(objects, 'a')).toEqual({ id: 1 });
    expect(ownValue(objects, 'constructor')).toBeUndefined();
  });

  it('textOf：登记过的键 → 表里的文案；未登记 → 键本身原样显示', () => {
    expect(textOf(table, 'known')).toBe('文案');
    expect(textOf(table, PLAIN_UNKNOWN)).toBe(PLAIN_UNKNOWN);
    for (const key of HOSTILE_KEYS) expect(textOf(table, key), key).toBe(key);
  });
});
