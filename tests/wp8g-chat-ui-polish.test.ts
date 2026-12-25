import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import { Runtime } from '../src/runtime.js';
import { MockProvider } from '../src/providers/mock.js';
import { startPortalServer, stopPortalServer, type PortalHandle } from '../src/portal/server.js';
import { makeTempDir } from './helpers.js';
import { apiPost } from '../src/portal/ui/client.js';
import type { ChatTurn } from '../src/portal/ui/chatData.js';
import { CHAT_COPY, parseConversationDetail } from '../src/portal/ui/chatData.js';
import { failureExplanation } from '../src/portal/ui/chatReplyText.js';
import { reduceTimeline } from '../src/portal/ui/chatTimeline.js';
import { admissionRejectionText, discussionStartFailureText } from '../src/portal/ui/chatFeedback.js';
import { NETWORK_ERROR_TEXT, UI_ERROR_TEXT, type ApiFailure } from '../src/portal/ui/errors.js';
import { turnCardHtml, type TurnView } from '../src/portal/ui/chatView.js';
import { mountChatConversationPage } from '../src/portal/ui/chatConversationPage.js';
import type { PageCtx } from '../src/portal/ui/pageCtx.js';
import { jsonResponse, makeSessionStorageStub, stubDoc, stubViewEl, fakeTimerHost, submitEvent, type StubEl, type FakeTimer } from './wp7-3-mount-stubs.js';

// 第八阶段 8G（设计 V0.3a §4.5；TASK-483）：对话界面改进——8D 走查观察项 D-1 / D-2 / D-5。
//   D-1 失败卡片：卡片专用的类别短语 + 该类别下已有的具体说明（terminalFailureClass 的子类，去技术化）；
//      同一件事只写一次、类别短语后最多一层括号（返修 R1）。时间线的失败标记自 8H（TASK-484）起与卡片共用同一份说明；
//   D-2 准入被拒：反馈 = 服务端给出的原因 + 被拒的参与者与工具清单（数据来自服务端错误体 detail.violations，前端只做透传展示）；
//   D-5 图标：index.html 引用 /favicon.svg，静态请求 200。本文件先红后绿（首轮与返修 R1 的红证据均归档）。

// ---------- D-1 ----------

/** 回合夹具：ChatTurn 的全部字段齐全（返修 R1 P3-①） */
function turn(partial: Partial<ChatTurn> & { turnId: string }): ChatTurn {
  return {
    turnNo: 1,
    taskId: `task-${partial.turnId}`,
    agentId: 'chat-a',
    agentName: '甲',
    userMessage: '你好',
    taskStatus: 'succeeded',
    createdAt: '2026-12-17T09:00:00.000Z',
    startedAt: '2026-12-17T09:00:01.000Z',
    terminalFailureClass: null,
    cancelReason: null,
    approval: null,
    queued: false,
    resuming: false,
    delegation: null,
    ...partial,
  };
}
function view(t: ChatTurn): TurnView {
  return { turn: t, entries: [], approval: t.approval, streamError: null, fallbackPolling: false, feedback: null, lastTraceAt: null, logFile: null, resuming: null, disconnected: false, zombie: false };
}

/** 21 个子类各自的完整最终文案（返修 R1）：期望值全部是字面量，不从实现侧的常量拼出 */
const SUBCLASS_CASES: ReadonlyArray<[string, string]> = [
  ['Model(provider_error)', '模型调用失败（模型服务返回错误）'],
  ['Model(provider_infra)', '模型调用失败（模型服务暂时不可用）'],
  ['Model(call_timeout)', '模型调用失败（模型响应超时）'],
  ['Model(unparseable_output)', '模型调用失败（模型返回的内容无法解析）'],
  ['Model(schema_violation)', '模型调用失败（输出与约定格式不符）'],
  ['Model(enum_violation)', '模型调用失败（输出与约定格式不符）'],
  ['Model(format_violation)', '模型调用失败（输出与约定格式不符）'],
  ['Model(truncation)', '模型调用失败（输出被截断）'],
  ['Model(provider_rejected_schema)', '模型调用失败（模型服务不支持要求的输出格式）'],
  ['Tool(execution_failed)', '工具执行失败'],
  ['Tool(timeout)', '工具执行失败（超时）'],
  ['Tool(invalid_params)', '工具执行失败（工具参数不合法）'],
  ['Policy(PolicyBlocked)', '被策略拦截（权限或风险等级限制）'],
  ['Policy(ApprovalTimeout)', '被策略拦截（等待审批超时）'],
  ['Runtime(BudgetExceeded)', '运行失败（调用次数或预算用尽）'],
  ['Runtime(TaskTimeout)', '运行失败（任务超过时限）'],
  ['Runtime(CrashRecovery)', '运行失败（执行进程意外退出）'],
  ['Runtime(internal_error)', '运行失败（内部错误）'],
  ['Output(ContractViolation)', '输出未通过约定校验'],
  ['Input(contract_mismatch)', '输入未通过约定校验'],
  ['Spec(defensive_revalidation_failed)', '规格装载失败（规格复核未通过）'],
];

describe('8G D-1：失败卡片文案 = 卡片类别短语（+ 至多一层具体说明）', () => {
  it.each(SUBCLASS_CASES)('%s → %s', (cls, expected) => {
    expect(failureExplanation(cls, null)).toBe(expected);
    const html = turnCardHtml(view(turn({ turnId: 'f', taskStatus: 'failed', terminalFailureClass: cls })), { slotBusy: false });
    expect(html).toContain(`<p class="chat-turn__failure">${expected}</p>`);
  });

  it('21 条文案的共同约束：最多一对括号；同一句话不出现两次；不出现原始标识（类别名、子类名及其他 ASCII 字符）', () => {
    expect(SUBCLASS_CASES).toHaveLength(21);
    for (const [cls, text] of SUBCLASS_CASES) {
      // 最多一对括号（全角 / 半角合计不超过一个左括号，且左右配对）
      expect((text.match(/[（(]/g) ?? []).length, cls).toBeLessThanOrEqual(1);
      expect(text.includes('（'), cls).toBe(text.includes('）'));
      // 同一句话不出现两次：按括号与标点切分后没有重复的句子，也没有一句包含另一句
      const segments = text.split(/[（）：；，。、]/).filter((s) => s.length > 0);
      expect(new Set(segments).size, cls).toBe(segments.length);
      for (const a of segments) {
        for (const b of segments) {
          if (a !== b) expect(a.includes(b), cls).toBe(false);
        }
      }
      // 不出现原始标识：文案里没有任何可打印 ASCII 字符
      expect(text, cls).not.toMatch(/[\x21-\x7E]/);
    }
  });

  it('子类清单与 src/types.ts 的 FailureSubClass 逐项一致（新增子类而漏补文案时在此变红）', () => {
    const src = readFileSync(new URL('../src/types.ts', import.meta.url), 'utf8');
    const start = src.indexOf('export type FailureSubClass');
    const body = src.slice(start, src.indexOf(';', start));
    const declared: string[] = [];
    let cls = '';
    for (const line of body.split('\n')) {
      const group = line.match(/^\s*\/\/\s*(\S+)\s*$/);
      if (group !== null) cls = group[1];
      const member = line.match(/'([^']+)'/);
      if (member !== null) declared.push(`${cls}(${member[1]})`);
    }
    expect(declared).toHaveLength(21);
    expect([...declared].sort()).toEqual(SUBCLASS_CASES.map(([c]) => c).sort());
  });

  it('时间线的失败标记与卡片说明是同一份文案（8H，TASK-484；此前「只给类别」的时间线旧文案已删除）', () => {
    const markerOf = (cls: string): string => {
      const hit = reduceTimeline([], { eventId: 'm', eventType: 'task_failed', timestamp: '2026-12-19T10:00:00.000Z', callNo: 0, callKind: null, failureClass: cls.split('(')[0], subClass: cls.slice(cls.indexOf('(') + 1, -1) })[0];
      return hit !== undefined && hit.kind === 'marker' ? hit.text : '';
    };
    expect(markerOf('Runtime(BudgetExceeded)')).toBe('运行失败（调用次数或预算用尽）');
    expect(markerOf('Policy(ApprovalTimeout)')).toBe('被策略拦截（等待审批超时）');
    for (const [cls, text] of SUBCLASS_CASES) expect(markerOf(cls), cls).toBe(text);
  });

  it('子类未登记 / 无子类 / 类别写法畸形 → 只给卡片类别短语（不虚构说明、不露出原始标识）', () => {
    expect(failureExplanation('Model(brand_new_subclass)', null)).toBe('模型调用失败');
    expect(failureExplanation('Model', null)).toBe('模型调用失败');
    expect(failureExplanation('Model()', null)).toBe('模型调用失败');
    expect(failureExplanation('Model(', null)).toBe('模型调用失败');
    expect(failureExplanation('Runtime(<b>)', null)).toBe('运行失败');
    const html = turnCardHtml(view(turn({ turnId: 'u', taskStatus: 'failed', terminalFailureClass: 'Model(brand_new_subclass)' })), { slotBusy: false });
    expect(html).toContain('<p class="chat-turn__failure">模型调用失败</p>');
    expect(html).not.toContain('brand_new_subclass');
  });

  it('未知类别 → 「回合执行失败」（即使子类名与已登记的子类同名，也不附说明）', () => {
    expect(failureExplanation('Whatev(er)', null)).toBe('回合执行失败');
    expect(failureExplanation('Whatev(timeout)', null)).toBe('回合执行失败');
    expect(failureExplanation('', null)).toBe('回合执行失败');
    expect(failureExplanation('(', null)).toBe('回合执行失败');
  });

  it('类别名 / 子类名与对象原型上的属性同名（constructor、toString、__proto__ 等）→ 按未登记处理，不露出任何内容', () => {
    for (const key of ['constructor', 'toString', 'hasOwnProperty', '__proto__', 'valueOf']) {
      expect(failureExplanation(key, null), key).toBe('回合执行失败');
      expect(failureExplanation(`Model(${key})`, null), key).toBe('模型调用失败');
      expect(failureExplanation(`Tool(${key})`, null), key).toBe('工具执行失败');
    }
    const html = turnCardHtml(view(turn({ turnId: 'p', taskStatus: 'failed', terminalFailureClass: 'constructor' })), { slotBusy: false });
    expect(html).toContain('<p class="chat-turn__failure">回合执行失败</p>');
    expect(html).not.toContain('native code');
  });

  it('类别没有子类 → 只给卡片类别短语', () => {
    expect(failureExplanation('Runtime', null)).toBe('运行失败');
    expect(failureExplanation('Policy', null)).toBe('被策略拦截');
  });

  it('无失败 → 空串；取消原因优先于失败类别；空值安全', () => {
    expect(failureExplanation(null, null)).toBe('');
    expect(failureExplanation('Model(provider_error)', 'user')).toBe(CHAT_COPY.cancelUser);
    expect(failureExplanation(null, 'some_new_reason')).toBe(`${CHAT_COPY.cancelledPrefix}（some_new_reason）`);
  });

  it('转义：卡片文案只由固定文案组成，卡片内不得出现未转义尖括号', () => {
    const html = turnCardHtml(view(turn({ turnId: 'x', taskStatus: 'failed', terminalFailureClass: 'Runtime(<b>)' })), { slotBusy: false });
    expect(html).not.toContain('<b>');
    expect(html).toContain('<p class="chat-turn__failure">运行失败</p>');
  });

  it('夹具 turn() 的字段与真实回合投影（parseConversationDetail → asTurn）逐一相同', () => {
    const projected = parseConversationDetail({ turns: [TURN] }).turns[0];
    expect(Object.keys(turn({ turnId: 'k' })).sort()).toEqual(Object.keys(projected).sort());
  });
});

// ---------- D-2 ----------

const VIOLATIONS = [
  { agentId: 'chat-a', toolId: 'note-append', reason: 'risk_level' },
  { agentId: 'chat-b', toolId: 'shell-run', reason: 'external' },
  { agentId: 'chat-a', toolId: 'fs-write', reason: 'risk_level' },
];
const REASON = '互谈参与者存在未准入的工具（首版仅只读）';
const NAMES: Record<string, string> = { 'chat-a': '甲' };
const nameOf = (id: string): string => NAMES[id] ?? '';

describe('8G D-2：client.ts 透传 detail.violations', () => {
  function postWith(body: unknown, status: number) {
    const fetchImpl = vi.fn(async () => jsonResponse(body, status)) as unknown as typeof fetch;
    return apiPost('/api/chat/conversations/conv-1/discussions', { topic: 'x' }, { fetchImpl, token: () => 'tok' });
  }

  it('错误体带 detail.violations → 结果附 violations（逐字段字符串化）', async () => {
    const res = await postWith({ ok: false, code: 'invalid_discussion', message: REASON, detail: { violations: VIOLATIONS } }, 400);
    expect(res).toMatchObject({ ok: false, kind: 'http', status: 400, code: 'invalid_discussion', violations: VIOLATIONS });
  });

  it('无 detail / violations 非数组 / 条目畸形 / 成功响应 → 不带 violations', async () => {
    const none = await postWith({ ok: false, code: 'discussion_running', message: '已有进行中的互谈', detail: { issues: ['x'] } }, 409);
    expect(none).not.toHaveProperty('violations');
    const notArray = await postWith({ ok: false, code: 'invalid_discussion', message: 'm', detail: { violations: 'nope' } }, 400);
    expect(notArray).not.toHaveProperty('violations');
    const malformed = await postWith({ ok: false, code: 'invalid_discussion', message: 'm', detail: { violations: [{ agentId: 'chat-a' }, null, 'x', { agentId: 1, toolId: 't' }] } }, 400);
    expect(malformed).not.toHaveProperty('violations');
    const nullEntry = await postWith({ ok: false, code: 'invalid_discussion', message: 'm', detail: { violations: [null] } }, 400);
    expect(nullEntry).not.toHaveProperty('violations');
    const primitiveEntry = await postWith({ ok: false, code: 'invalid_discussion', message: 'm', detail: { violations: ['x', ['nested']] } }, 400);
    expect(primitiveEntry).not.toHaveProperty('violations');
    const empty = await postWith({ ok: false, code: 'invalid_discussion', message: 'm', detail: { violations: [] } }, 400);
    expect(empty).not.toHaveProperty('violations');
    const ok = await postWith({ ok: true, detail: { violations: VIOLATIONS } }, 200);
    expect(ok).toEqual({ ok: true, data: { ok: true, detail: { violations: VIOLATIONS } } });
  });
});

describe('8G D-2：被拒参与者与工具清单', () => {
  it('按参与者归并（保持首次出现顺序）、同一参与者的工具按出现顺序；名称经 nameOf 解析，解析不到回落 agentId', () => {
    const text = admissionRejectionText(VIOLATIONS, nameOf);
    expect(text).toBe('被拒绝的参与者与工具：甲——note-append、fs-write；chat-b——shell-run');
  });

  it('空清单 → 空串（调用方不附加）', () => {
    expect(admissionRejectionText([], () => 'x')).toBe('');
  });
});

describe('8G D-2：发起互谈被拒的反馈文案', () => {
  const rejected = (extra: Record<string, unknown> = {}): ApiFailure => ({ ok: false, kind: 'http', status: 400, code: 'invalid_discussion', message: REASON, ...extra });

  it('带有效 violations → 服务端给出的原因 + 句号 + 被拒清单（不附码面通用文案，原因不套括号）', () => {
    const text = discussionStartFailureText(rejected({ violations: VIOLATIONS }), nameOf);
    expect(text).toBe(`${REASON}。被拒绝的参与者与工具：甲——note-append、fs-write；chat-b——shell-run`);
    expect(text).not.toContain(UI_ERROR_TEXT.invalid_discussion);
  });

  it('带 violations 但服务端未给出原因（空串 / 全空白）→ 只给被拒清单（不附码面通用文案）', () => {
    const one = [{ agentId: 'chat-a', toolId: 'note-append', reason: 'risk_level' }];
    expect(discussionStartFailureText(rejected({ message: '', violations: one }), nameOf)).toBe('被拒绝的参与者与工具：甲——note-append');
    expect(discussionStartFailureText(rejected({ message: '  ', violations: one }), nameOf)).toBe('被拒绝的参与者与工具：甲——note-append');
  });

  it('没有有效 violations（未带 / 空数组）或网络失败 → 与本批修改之前逐字相同', () => {
    expect(discussionStartFailureText(rejected(), nameOf)).toBe(`${UI_ERROR_TEXT.invalid_discussion}（${REASON}）`);
    expect(discussionStartFailureText(rejected({ violations: [] }), nameOf)).toBe(`${UI_ERROR_TEXT.invalid_discussion}（${REASON}）`);
    expect(discussionStartFailureText({ ok: false, kind: 'network' }, nameOf)).toBe(NETWORK_ERROR_TEXT);
  });
});

// ---------- D-2 页面级 ----------

const NOW = Date.parse('2026-12-19T10:00:00.000Z');
const RECENT = new Date(NOW - 60_000).toISOString();
const BOOTSTRAP = {
  ok: true,
  defaultAgentId: 'chat-m',
  agents: [
    { agentId: 'chat-m', versionId: 'v1', version: 1, name: '主持人', chatCompatible: true, delegateTargets: [] },
    { agentId: 'chat-a', versionId: 'v1', version: 1, name: '甲', chatCompatible: true, delegateTargets: [] },
    { agentId: 'chat-b', versionId: 'v1', version: 1, name: '乙', chatCompatible: true, delegateTargets: [] },
  ],
  provider: { name: 'demo', demo: true },
  busy: false,
  hasPendingQueue: false,
};
const CONVERSATION = { conversationId: 'conv-1', agentId: 'chat-m', title: null, createdAt: RECENT, lastTurnAt: null };
const PARTICIPANTS = [
  { agentId: 'chat-m', role: 'primary', name: '主持人' },
  { agentId: 'chat-a', role: 'member', name: '甲' },
  { agentId: 'chat-b', role: 'member', name: '乙' },
];
/** 会话详情里的回合投影原始形状（字段与 asTurn 读取的一致；返修 R1：委托字段名订正为 delegation） */
const TURN = {
  turnId: 't1', turnNo: 1, taskId: 'k-t1', agentId: 'chat-m', agentName: '主持人', userMessage: '议题', taskStatus: 'succeeded', createdAt: RECENT, startedAt: RECENT,
  terminalFailureClass: null, cancelReason: null, approval: null, queued: false, resuming: false, delegation: null,
};

interface Harness {
  view: StubEl;
  posted: Array<{ path: string; body: unknown }>;
}
async function flush(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    for (let j = 0; j < 8; j += 1) await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
  }
}
function mount(startResponse: unknown): Harness {
  const view = stubViewEl();
  const { host } = fakeTimerHost();
  const posted: Array<{ path: string; body: unknown }> = [];
  const fetchImpl = vi.fn(async (path: string, init: RequestInit) => {
    if (init.method === 'POST') {
      posted.push({ path, body: JSON.parse(String(init.body)) });
      // 网络层异常（fetch 抛错）→ client.ts 归 network
      if ((startResponse as { kind?: string }).kind === 'network') throw new TypeError('Failed to fetch');
      return jsonResponse(startResponse, 400);
    }
    if (path.endsWith('/stream')) return new Response(new ReadableStream({ start: (c) => c.close() }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    const routes: Record<string, unknown> = {
      '/api/chat/bootstrap': BOOTSTRAP,
      '/api/chat/conversations/conv-1': { ok: true, conversation: CONVERSATION, participants: PARTICIPANTS, turns: [TURN], discussions: [] },
      '/api/tasks/k-t1/events': [],
    };
    return jsonResponse(routes[path] ?? { ok: false, code: 'not_found', message: 'no route' });
  });
  const ctx: PageCtx = { doc: stubDoc() as unknown as Document, view: view as unknown as HTMLElement, fetchImpl: fetchImpl as unknown as typeof fetch, timerHost: host, confirmBox: () => true, now: () => NOW };
  mountChatConversationPage(ctx, 'conv-1');
  return { view, posted };
}
async function fire(view: StubEl, evType: string, ev: Record<string, unknown>): Promise<void> {
  for (const fn of [...(view.listeners.get(evType) ?? [])]) fn(ev);
  await flush();
}
async function startDiscussion(startResponse: unknown): Promise<string> {
  const h = mount(startResponse);
  await flush();
  await fire(h.view, 'input', { target: { closest: (sel: string) => (sel === '[data-field]' ? { dataset: { field: 'discussion-topic' } } : null), value: '评审发布方案' } });
  await fire(h.view, 'submit', submitEvent({ closest: (sel: string) => (sel === '[data-chat-form]' ? { dataset: { chatForm: 'start-discussion' } } : null) }));
  expect(h.posted).toHaveLength(1);
  return h.view.innerHTML;
}
/** 页面上错误反馈条的完整文案（还原转义，等于浏览器里看到的文字）；页面没有错误反馈条时返回 null */
function feedbackTextOf(html: string): string | null {
  const m = html.match(/<div class="feedback feedback--error" role="alert"><p class="feedback__text">([^<]*)<\/p>/);
  if (m === null) return null;
  return m[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
}

describe('8G D-2：发起互谈被准入拒绝时的反馈条', () => {
  beforeEach(() => {
    vi.stubGlobal('sessionStorage', makeSessionStorageStub({ 'shanhai-portal-token': 'tok' }));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('invalid_discussion 带 violations → 反馈条完整文案 = 服务端给出的原因 + 句号 + 被拒清单（不再附码面通用文案）', async () => {
    const html = await startDiscussion({ ok: false, code: 'invalid_discussion', message: REASON, detail: { violations: VIOLATIONS } });
    expect(feedbackTextOf(html)).toBe(`${REASON}。被拒绝的参与者与工具：甲——note-append、fs-write；乙——shell-run`);
    expect(html).not.toContain('无法发起这次讨论');
  });

  it('清单里的工具名含尖括号 → 反馈条文字保留原样、HTML 内已转义', async () => {
    const html = await startDiscussion({
      ok: false, code: 'invalid_discussion', message: REASON,
      detail: { violations: [{ agentId: 'chat-a', toolId: '<note-append>', reason: 'risk_level' }, { agentId: 'chat-b', toolId: 'shell-run', reason: 'external' }] },
    });
    expect(feedbackTextOf(html)).toBe(`${REASON}。被拒绝的参与者与工具：甲——<note-append>；乙——shell-run`);
    expect(html).toContain('甲——&lt;note-append&gt;；乙——shell-run');
    expect(html).not.toContain('<note-append>');
  });

  it('invalid_discussion 不带明细 → 反馈条完整文案与本批修改之前逐字相同（码面文案 + 括号内的服务端原因）', async () => {
    const html = await startDiscussion({ ok: false, code: 'invalid_discussion', message: '议题过长' });
    expect(feedbackTextOf(html)).toBe('无法发起这次讨论：议题、参与者或轮数设置不合法，请调整后重试（议题过长）');
  });

  it('invalid_discussion 的 violations 形状不对（视为没有明细）→ 反馈条完整文案与不带明细时相同', async () => {
    const html = await startDiscussion({ ok: false, code: 'invalid_discussion', message: REASON, detail: { violations: [{ agentId: 'chat-a' }] } });
    expect(feedbackTextOf(html)).toBe('无法发起这次讨论：议题、参与者或轮数设置不合法，请调整后重试（互谈参与者存在未准入的工具（首版仅只读））');
  });

  it('无 violations 的其他错误（如 409 discussion_running）→ 反馈条完整文案与此前逐字相同', async () => {
    const html = await startDiscussion({ ok: false, code: 'discussion_running', message: '已有进行中的互谈', detail: { issues: [] } });
    // 与 wp8c-2-discussion-ui 的 409 用例同口径：码面文案附带服务端原因
    expect(feedbackTextOf(html)).toBe('本会话已有一场讨论正在进行，请等它结束或先停止（已有进行中的互谈）');
  });

  it('网络失败（非 http）→ 反馈条完整文案为断网口径，不附加被拒清单', async () => {
    const html = await startDiscussion({ ok: false, kind: 'network' });
    expect(feedbackTextOf(html)).toBe(NETWORK_ERROR_TEXT);
  });
});

// ---------- D-5 ----------

const TOKEN = 'test-token-0000000000000000000000000000';
const DEPTH_HEADERS: Record<string, string> = {
  'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'",
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
};

function httpRequest(port: number, pathName: string): Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'GET', path: pathName }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8'), headers: res.headers }));
    });
    req.on('error', reject);
    req.end();
  });
}

describe('8G D-5：门户图标', () => {
  it('index.html 引用仓库内图标文件（不引用第三方资源）', () => {
    const html = readFileSync(new URL('../src/portal/public/index.html', import.meta.url), 'utf8');
    expect(html).toContain('<link rel="icon" href="/favicon.svg" type="image/svg+xml" />');
    expect(html).not.toContain('favicon.ico');
    const svg = readFileSync(new URL('../src/portal/public/favicon.svg', import.meta.url), 'utf8');
    expect(svg.startsWith('<svg')).toBe(true);
    expect(svg).not.toContain('<script');
    expect(svg).not.toMatch(/href\s*=\s*"(https?:)?\/\//);
  });

  it('GET /favicon.svg → 200 + image/svg+xml + 纵深响应头；/favicon.ico 不再被页面引用', { timeout: 20_000 }, async () => {
    let rt: Runtime;
    const dataDir = makeTempDir('fav', () => rt.close());
    rt = Runtime.withProvider(new MockProvider([]), ['mock-model'], dataDir, process.cwd());
    rt.startup('test');
    const handle: PortalHandle = await startPortalServer(rt, { dataDir, repoRoot: process.cwd(), host: '127.0.0.1', port: 0, token: TOKEN });
    try {
      const res = await httpRequest(handle.port, '/favicon.svg');
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toBe('image/svg+xml');
      for (const [name, value] of Object.entries(DEPTH_HEADERS)) expect(res.headers[name], name).toBe(value);
      expect(res.body).toContain('<svg');
    } finally {
      await stopPortalServer(handle);
    }
  });
});
