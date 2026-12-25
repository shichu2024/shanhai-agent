import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import { Runtime } from '../src/runtime.js';
import { MockProvider } from '../src/providers/mock.js';
import { startPortalServer, stopPortalServer, type PortalHandle } from '../src/portal/server.js';
import { makeTempDir } from './helpers.js';
import { apiPost } from '../src/portal/ui/client.js';
import type { ChatTurn } from '../src/portal/ui/chatData.js';
import { CHAT_COPY } from '../src/portal/ui/chatData.js';
import { failureExplanation, failureText } from '../src/portal/ui/chatReplyText.js';
import { admissionRejectionText } from '../src/portal/ui/chatFeedback.js';
import { NETWORK_ERROR_TEXT, UI_ERROR_TEXT } from '../src/portal/ui/errors.js';
import { turnCardHtml, type TurnView } from '../src/portal/ui/chatView.js';
import { mountChatConversationPage } from '../src/portal/ui/chatConversationPage.js';
import type { PageCtx } from '../src/portal/ui/pageCtx.js';
import { jsonResponse, makeSessionStorageStub, stubDoc, stubViewEl, fakeTimerHost, submitEvent, type StubEl, type FakeTimer } from './wp7-3-mount-stubs.js';

// 第八阶段 8G（设计 V0.3a §4.5；TASK-483）：对话界面改进——8D 走查观察项 D-1 / D-2 / D-5。
//   D-1 失败卡片：类别文案 + 该类别下已有的具体说明（terminalFailureClass 的子类，去技术化）；
//   D-2 准入被拒：反馈列出被拒的参与者与工具（数据来自服务端错误体 detail.violations，前端只做透传展示）；
//   D-5 图标：index.html 引用 /favicon.svg，静态请求 200。本文件先红后绿。

// ---------- D-1 ----------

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
    ...partial,
  };
}
function view(t: ChatTurn): TurnView {
  return { turn: t, entries: [], approval: t.approval, streamError: null, fallbackPolling: false, feedback: null, lastTraceAt: null, resuming: null, disconnected: false, zombie: false };
}

const SUBCLASS_CASES: ReadonlyArray<[string, string, string]> = [
  ['Model(provider_error)', CHAT_COPY.failureModel, '模型服务返回错误'],
  ['Model(provider_infra)', CHAT_COPY.failureModel, '模型服务暂时不可用'],
  ['Model(call_timeout)', CHAT_COPY.failureModel, '模型响应超时'],
  ['Model(unparseable_output)', CHAT_COPY.failureModel, '模型返回的内容无法解析'],
  ['Model(schema_violation)', CHAT_COPY.failureModel, '输出与约定格式不符'],
  ['Model(enum_violation)', CHAT_COPY.failureModel, '输出与约定格式不符'],
  ['Model(format_violation)', CHAT_COPY.failureModel, '输出与约定格式不符'],
  ['Model(truncation)', CHAT_COPY.failureModel, '输出被截断'],
  ['Model(provider_rejected_schema)', CHAT_COPY.failureModel, '模型服务不支持要求的输出格式'],
  ['Tool(execution_failed)', CHAT_COPY.failureTool, '工具运行出错'],
  ['Tool(timeout)', CHAT_COPY.failureTool, '工具执行超时'],
  ['Tool(invalid_params)', CHAT_COPY.failureTool, '工具参数不合法'],
  ['Policy(PolicyBlocked)', CHAT_COPY.failurePolicy, '权限或风险等级限制'],
  ['Policy(ApprovalTimeout)', CHAT_COPY.failurePolicy, '等待审批超时'],
  ['Runtime(BudgetExceeded)', CHAT_COPY.failureRuntime, '调用次数或预算用尽'],
  ['Runtime(TaskTimeout)', CHAT_COPY.failureRuntime, '任务超过时限'],
  ['Runtime(CrashRecovery)', CHAT_COPY.failureRuntime, '执行进程意外退出'],
  ['Runtime(internal_error)', CHAT_COPY.failureRuntime, '运行时内部错误'],
  ['Output(ContractViolation)', CHAT_COPY.failureOutput, '输出未通过约定校验'],
  ['Input(contract_mismatch)', CHAT_COPY.failureInput, '输入与约定不符'],
  ['Spec(defensive_revalidation_failed)', CHAT_COPY.failureSpec, '规格复核未通过'],
];

describe('8G D-1：失败说明 = 类别 + 具体说明', () => {
  it.each(SUBCLASS_CASES)('%s → 类别文案 + 子类文案（去技术化）', (cls, classText, subText) => {
    expect(failureExplanation(cls, null)).toBe(`${classText}（${subText}）`);
    const html = turnCardHtml(view(turn({ turnId: 'f', taskStatus: 'failed', terminalFailureClass: cls })), { slotBusy: false });
    expect(html).toContain(`${classText}（${subText}）`);
    const sub = cls.slice(cls.indexOf('(') + 1, -1);
    expect(html).not.toContain(sub);
  });

  it('既有 failureText（时间线标记用）口径不变：只给类别文案', () => {
    expect(failureText('Model(provider_error)', null)).toBe(CHAT_COPY.failureModel);
    expect(failureText('Policy(ApprovalTimeout)', null)).toBe(CHAT_COPY.failurePolicy);
  });

  it('子类未知 / 无子类 / 畸形类别 → 只给类别文案（不虚构说明、不露出原始标识）', () => {
    expect(failureExplanation('Model(brand_new_subclass)', null)).toBe(CHAT_COPY.failureModel);
    expect(failureExplanation('Model', null)).toBe(CHAT_COPY.failureModel);
    expect(failureExplanation('Model()', null)).toBe(CHAT_COPY.failureModel);
    expect(failureExplanation('Whatev(er)', null)).toBe(CHAT_COPY.failureUnknown);
    const html = turnCardHtml(view(turn({ turnId: 'u', taskStatus: 'failed', terminalFailureClass: 'Model(brand_new_subclass)' })), { slotBusy: false });
    expect(html).toContain(CHAT_COPY.failureModel);
    expect(html).not.toContain('brand_new_subclass');
  });

  it('无失败 → 空串；取消原因优先于失败类别；空值安全', () => {
    expect(failureExplanation(null, null)).toBe('');
    expect(failureExplanation('Model(provider_error)', 'user')).toBe(CHAT_COPY.cancelUser);
    expect(failureExplanation(null, 'some_new_reason')).toBe(`${CHAT_COPY.cancelledPrefix}（some_new_reason）`);
  });

  it('转义：子类文案为固定文案，卡片内不得出现未转义尖括号', () => {
    const html = turnCardHtml(view(turn({ turnId: 'x', taskStatus: 'failed', terminalFailureClass: 'Runtime(<b>)' })), { slotBusy: false });
    expect(html).not.toContain('<b>');
    expect(html).toContain(CHAT_COPY.failureRuntime);
  });
});

// ---------- D-2 ----------

const VIOLATIONS = [
  { agentId: 'chat-a', toolId: 'note-append', reason: 'risk_level' },
  { agentId: 'chat-b', toolId: 'shell-run', reason: 'external' },
  { agentId: 'chat-a', toolId: 'fs-write', reason: 'risk_level' },
];

describe('8G D-2：client.ts 透传 detail.violations', () => {
  function postWith(body: unknown, status: number) {
    const fetchImpl = vi.fn(async () => jsonResponse(body, status)) as unknown as typeof fetch;
    return apiPost('/api/chat/conversations/conv-1/discussions', { topic: 'x' }, { fetchImpl, token: () => 'tok' });
  }

  it('错误体带 detail.violations → 结果附 violations（逐字段字符串化）', async () => {
    const res = await postWith({ ok: false, code: 'invalid_discussion', message: '互谈参与者存在未准入的工具（首版仅只读）', detail: { violations: VIOLATIONS } }, 400);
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
    const ok = await postWith({ ok: true, detail: { violations: VIOLATIONS } }, 200);
    expect(ok).toEqual({ ok: true, data: { ok: true, detail: { violations: VIOLATIONS } } });
  });
});

describe('8G D-2：被拒参与者与工具清单', () => {
  it('按参与者归并（保持首次出现顺序）、同一参与者的工具按出现顺序；名称经 nameOf 解析，解析不到回落 agentId', () => {
    const names: Record<string, string> = { 'chat-a': '甲' };
    const text = admissionRejectionText(VIOLATIONS, (id) => names[id] ?? '');
    expect(text).toBe('被拒绝的参与者与工具：甲——note-append、fs-write；chat-b——shell-run');
  });

  it('空清单 → 空串（调用方不附加）', () => {
    expect(admissionRejectionText([], () => 'x')).toBe('');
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
const TURN = {
  turnId: 't1', turnNo: 1, taskId: 'k-t1', agentId: 'chat-m', agentName: '主持人', userMessage: '议题', taskStatus: 'succeeded', createdAt: RECENT,
  terminalFailureClass: null, cancelReason: null, approval: null, queued: false, resuming: false, discussion: null,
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

describe('8G D-2：发起互谈被准入拒绝时的反馈条', () => {
  beforeEach(() => {
    vi.stubGlobal('sessionStorage', makeSessionStorageStub({ 'shanhai-portal-token': 'tok' }));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('invalid_discussion 带 violations → 反馈条列出被拒参与者与工具（名称去技术化、经转义）', async () => {
    const html = await startDiscussion({
      ok: false, code: 'invalid_discussion', message: '互谈参与者存在未准入的工具（首版仅只读）',
      detail: { violations: [{ agentId: 'chat-a', toolId: '<note-append>', reason: 'risk_level' }, { agentId: 'chat-b', toolId: 'shell-run', reason: 'external' }] },
    });
    expect(html).toContain('feedback feedback--error');
    expect(html).toContain('被拒绝的参与者与工具：甲——&lt;note-append&gt;；乙——shell-run');
    expect(html).not.toContain('<note-append>');
  });

  it('无 violations（如 409 discussion_running）→ 反馈文案与此前逐字相同', async () => {
    const html = await startDiscussion({ ok: false, code: 'discussion_running', message: '已有进行中的互谈', detail: { issues: [] } });
    // 与 wp8c-2-discussion-ui 的 409 用例同口径：码面文案附带服务端原因
    expect(html).toContain(UI_ERROR_TEXT.discussion_running + '（已有进行中的互谈）');
    expect(html).not.toContain('被拒绝的参与者与工具');
  });

  it('网络失败（非 http）→ 反馈条为断网口径，不附加被拒清单', async () => {
    const html = await startDiscussion({ ok: false, kind: 'network' });
    expect(html).toContain('feedback feedback--error');
    expect(html).toContain(NETWORK_ERROR_TEXT);
    expect(html).not.toContain('被拒绝的参与者与工具');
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
