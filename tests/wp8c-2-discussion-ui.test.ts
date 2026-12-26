import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { mountChatConversationPage } from '../src/portal/ui/chatConversationPage.js';
import type { PageCtx } from '../src/portal/ui/pageCtx.js';
import { CHAT_COPY, parseConversationDetail, type ChatDiscussion, type ChatParticipant } from '../src/portal/ui/chatData.js';
import { chatConversationPageHtml } from '../src/portal/ui/chatView.js';
import { discussionFollowTurnId, discussionStartError, toggleDiscussionParticipant } from '../src/portal/ui/chatDiscussion.js';
import { jsonResponse, makeSessionStorageStub, stubDoc, stubViewEl, fakeTimerHost, submitEvent, type StubEl, type FakeTimer } from './wp7-3-mount-stubs.js';

// 第八阶段批次 8C-2（设计 V0.4 §4.5 / 附录 C；TASK-475）：互谈的前端呈现——
//   会话详情投影解析（discussions[]）、互谈卡片（议题 / 发言条目 / 回答位 / 状态与轮次 / 结束原因）、
//   发起表单（明示只读准入、最多发言数）、插话 / 停止 / 暂停 / 继续（按钮状态与后端一致）、流跟随（当前发言切换时滚动）。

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
const PARTICIPANTS: ChatParticipant[] = [
  { agentId: 'chat-m', role: 'primary', name: '主持人' },
  { agentId: 'chat-a', role: 'member', name: '甲' },
  { agentId: 'chat-b', role: 'member', name: '乙' },
];

function turnJson(partial: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    turnId: 't1',
    turnNo: 1,
    taskId: 'k-t1',
    agentId: 'chat-m',
    agentName: '主持人',
    userMessage: '议题',
    taskStatus: 'succeeded',
    createdAt: RECENT,
    terminalFailureClass: null,
    cancelReason: null,
    approval: null,
    queued: false,
    resuming: false,
    discussion: null,
    ...partial,
  };
}
const OPENING_TURN = turnJson();
const REPLY_TURN = turnJson({ turnId: 't2', turnNo: 2, taskId: 'k-t2', agentId: 'chat-a', agentName: '甲', userMessage: '现在轮到你发言', taskStatus: 'running' });

function speech(partial: Record<string, unknown> = {}): Record<string, unknown> {
  return { seqNo: 0, role: 'opening', speakerAgentId: 'chat-m', roundNo: 0, turnId: 't1', taskId: 'k-t1', taskStatus: 'succeeded', interjections: [], reply: '（演示互谈·开场）议题是「x」', ...partial };
}
const OPENING = speech();
const REPLY = speech({ seqNo: 1, role: 'reply', speakerAgentId: 'chat-a', roundNo: 1, turnId: 't2', taskId: 'k-t2', taskStatus: 'running', reply: null });

function disc(partial: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    discussionId: 'd1',
    status: 'running',
    roundNo: 1,
    maxRounds: 2,
    moderatorAgentId: 'chat-m',
    participants: ['chat-a', 'chat-b'],
    endReason: null,
    summaryTurnId: null,
    pendingInterjections: 0,
    topic: '评审发布方案',
    maxTurns: 6,
    currentTurnId: 'k-t2',
    pauseRequested: false,
    createdBy: 'portal',
    createdAt: RECENT,
    endedAt: null,
    pendingInterjectionTexts: [],
    speeches: [OPENING, REPLY],
    ...partial,
  };
}

function detailOf(turns: Record<string, unknown>[], discussions: Record<string, unknown>[] = [disc()]): Record<string, unknown> {
  return { ok: true, conversation: CONVERSATION, participants: PARTICIPANTS, turns, discussions };
}

function routesFor(detail: unknown, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    '/api/chat/bootstrap': BOOTSTRAP,
    '/api/chat/conversations/conv-1': detail,
    '/api/tasks/k-t1/events': [],
    '/api/tasks/k-t2/events': [],
    ...extra,
  };
}

interface StreamHandle {
  response: Response;
}
function emptyStream(): StreamHandle {
  return { response: new Response(new ReadableStream({ start: (c) => c.close() }), { status: 200, headers: { 'content-type': 'text/event-stream' } }) };
}

interface Harness {
  ctx: PageCtx;
  view: StubEl;
  posted: Array<{ path: string; body: unknown }>;
  timers: FakeTimer[];
}
function makeCtx(routes: Record<string, unknown>, opts: { confirm?: boolean; view?: StubEl } = {}): Harness {
  const view = opts.view ?? stubViewEl();
  const doc = stubDoc();
  const { host, timers } = fakeTimerHost();
  const posted: Array<{ path: string; body: unknown }> = [];
  const fetchImpl = vi.fn(async (path: string, init: RequestInit) => {
    if (init.method === 'POST') posted.push({ path, body: JSON.parse(String(init.body)) });
    if (path.endsWith('/stream')) return emptyStream().response;
    const hit = routes[path];
    const value = typeof hit === 'function' ? await (hit as () => unknown)() : hit;
    if (typeof value === 'object' && value !== null && typeof (value as { json?: unknown }).json === 'function') return value as Response;
    return jsonResponse(value ?? { ok: false, code: 'not_found', message: 'no route' }, value === undefined ? 404 : 200);
  });
  const ctx: PageCtx = { doc: doc as unknown as Document, view: view as unknown as HTMLElement, fetchImpl: fetchImpl as unknown as typeof fetch, timerHost: host, confirmBox: () => opts.confirm ?? true, now: () => NOW };
  return { ctx, view, posted, timers };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    for (let j = 0; j < 8; j += 1) await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
  }
}
function click(view: StubEl, dataset: Record<string, string>): void {
  for (const fn of [...(view.listeners.get('click') ?? [])]) fn({ preventDefault: () => {}, target: { closest: (sel: string) => (sel === '[data-action]' ? { dataset } : null) } });
}
function inputEvent(field: string, value: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { target: { closest: (sel: string) => (sel === '[data-field]' ? { dataset: { field } } : null), value, ...extra } };
}
function formEvent(form: string, dataset: Record<string, string> = {}): Record<string, unknown> {
  return submitEvent({ closest: (sel: string) => (sel === '[data-chat-form]' ? { dataset: { chatForm: form, ...dataset } } : null) });
}
async function fire(evType: string, ev: Record<string, unknown>, h: Harness): Promise<void> {
  for (const fn of [...(h.view.listeners.get(evType) ?? [])]) fn(ev);
  await flush();
}
async function conversationHtml(routes: Record<string, unknown>, opts: { confirm?: boolean } = {}): Promise<string> {
  const h = makeCtx(routes, opts);
  const page = mountChatConversationPage(h.ctx, 'conv-1');
  await flush();
  const html = h.view.innerHTML;
  page.destroy();
  return html;
}
const buttonOf = (html: string, action: string): string => {
  const hit = new RegExp(`<button[^>]*data-action="discussion-${action}"[^>]*>`).exec(html);
  return hit === null ? '' : hit[0];
};

beforeEach(() => {
  vi.stubGlobal('sessionStorage', makeSessionStorageStub({ 'shanhai-portal-token': 'tok' }));
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('8C-2 投影解析：discussions[]', () => {
  it('会话详情带 discussions → 逐字段解析；缺失或非数组 → []；parseConversationDetail(null) 四项皆空', () => {
    const parsed = parseConversationDetail(detailOf([OPENING_TURN]));
    expect(parsed.discussions).toHaveLength(1);
    expect(parsed.discussions[0]).toMatchObject({ discussionId: 'd1', status: 'running', pauseRequested: false, topic: '评审发布方案', maxTurns: 6, currentTurnId: 'k-t2', participants: ['chat-a', 'chat-b'], pendingInterjectionTexts: [] });
    expect(parsed.discussions[0]!.speeches).toHaveLength(2);
    expect(parseConversationDetail({ ...detailOf([], []), discussions: 'x' }).discussions).toEqual([]);
    expect(parseConversationDetail(detailOf([], [])).discussions).toEqual([]);
    expect(parseConversationDetail(null)).toEqual({ conversation: null, turns: [], participants: [], discussions: [] });
  });

  it('坏行丢弃与形态归一：discussionId 非字符串的互谈、taskId 非字符串的发言丢弃；角色与状态归一；pauseRequested 只认真值', () => {
    const parsed = parseConversationDetail(
      detailOf([], [
        { discussionId: 7 },
        disc({ status: 'weird', pauseRequested: 'yes', endReason: 5, pendingInterjectionTexts: 'a', speeches: [speech({ taskId: 1 }), speech({ role: 'weird' }), speech({ role: 'summary', roundNo: 7 })] }),
      ]),
    );
    expect(parsed.discussions).toHaveLength(1);
    const d = parsed.discussions[0]!;
    expect(d.status).toBe('ended');
    expect(d.pauseRequested).toBe(false);
    expect(d.endReason).toBeNull();
    expect(d.pendingInterjectionTexts).toEqual([]);
    expect(d.speeches.map((s) => s.role)).toEqual(['reply', 'summary']);
    expect(d.speeches[1]!.roundNo).toBe(7);
  });

  it('数值字段缺失或非数值 → 0；speeches 非数组 → []（只读投影的边界降级）', () => {
    const parsed = parseConversationDetail(detailOf([], [{ discussionId: 'd9', speeches: { not: 'array' } }, disc({ roundNo: 'a', maxRounds: null, maxTurns: 'x', pendingInterjections: null, speeches: 'x' }), disc({ speeches: [speech({ seqNo: null, roundNo: 'x' })] })]));
    expect(parsed.discussions[0]).toMatchObject({ roundNo: 0, maxRounds: 0, maxTurns: 0, pendingInterjections: 0, speeches: [] });
    expect(parsed.discussions[2]!.speeches[0]).toMatchObject({ seqNo: 0, roundNo: 0 });
  });

  it('界面文案守卫：新增互谈文案不含被禁措辞', () => {
    expect(/正在输入|正在生成|自动路由|自动分派/.test(Object.values(CHAT_COPY).join('\n'))).toBe(false);
  });
});

describe('8C-2 互谈卡片', () => {
  it('进行中：状态「进行中」、议题转义、第 k / M 轮 · 下一位、发言条目（署名 / 角色 / 状态徽标 / 回复）与任务链接', async () => {
    const html = await conversationHtml(routesFor(detailOf([OPENING_TURN, REPLY_TURN])));
    const card = html.slice(html.indexOf('<section class="chat-discussion"'));
    expect(card).toContain('<span class="chat-discussion__status">进行中</span>');
    expect(card).toContain('互谈：评审发布方案');
    expect(card).toContain('第 1 / 2 轮 · 下一位：甲');
    expect(card).toContain('data-speech-task-id="k-t1"');
    expect(card).toContain('data-speech-task-id="k-t2"');
    expect(card).toContain('主持人开场');
    expect(card).toContain('data-action="discussion-pause" data-discussion-id="d1"');
    expect(card.indexOf('data-speech-task-id="k-t1"')).toBeLessThan(card.indexOf('data-speech-task-id="k-t2"'));
    expect(card).toContain('href="#/tasks/k-t1"');
    expect(card).toContain('（演示互谈·开场）议题是「x」');
    expect(card).toContain('badge--status-running">');
  });

  it('议题与插话正文一律转义；发言带入的插话显示为「用户插话」', async () => {
    const html = await conversationHtml(routesFor(detailOf([OPENING_TURN], [disc({ topic: '<script>alert(1)</script>', speeches: [speech({ interjections: ['<b>补充</b>'] })], currentTurnId: 'k-t1' })])));
    expect(html).toContain('互谈：&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).not.toContain('<script>alert(1)');
    expect(html).toContain('<li>用户插话：&lt;b&gt;补充&lt;/b&gt;</li>');
    expect(html).not.toContain('<b>补充</b>');
  });

  it('回答位固定在发言条目之前：未总结时为占位，总结后带主持人回复', async () => {
    const pending = await conversationHtml(routesFor(detailOf([OPENING_TURN])));
    expect(pending.indexOf('chat-discussion__summary')).toBeLessThan(pending.indexOf('data-speech-task-id="k-t1"'));
    expect(pending).toContain(CHAT_COPY.discussionSummaryPending);
    const SUMMARY = speech({ seqNo: 4, role: 'summary', turnId: 't5', taskId: 'k-t5', taskStatus: 'succeeded', reply: '（演示互谈·总结）共识：略' });
    const done = await conversationHtml(routesFor(detailOf([OPENING_TURN, turnJson({ turnId: 't5', taskId: 'k-t5', userMessage: '轮次已结束' })], [disc({ status: 'ended', endReason: 'rounds_exhausted', summaryTurnId: 'k-t5', currentTurnId: 'k-t5', speeches: [OPENING, SUMMARY] })])));
    expect(done.indexOf('（演示互谈·总结）共识：略')).toBeLessThan(done.indexOf('data-speech-task-id="k-t1"'));
    expect(done).not.toContain(CHAT_COPY.discussionSummaryPending);
    expect(done).toContain(CHAT_COPY.discussionEndRoundsExhausted);
    expect(done).toContain('<span class="chat-discussion__status">已结束</span>');
    expect(done).not.toContain('data-action="discussion-stop"');
    expect(done).not.toContain('data-chat-form="discussion-interject"');
    expect(done).toContain('data-chat-form="start-discussion"');
  });

  it('已暂停：显示暂停说明，暂停按钮不可用、继续可用；暂停请求中：提示将在当前发言结束后暂停', async () => {
    const paused = await conversationHtml(routesFor(detailOf([OPENING_TURN], [disc({ status: 'paused', currentTurnId: 'k-t1', speeches: [OPENING] })])));
    expect(paused).toContain('<span class="chat-discussion__status">已暂停</span>');
    expect(paused).toContain(CHAT_COPY.discussionPauseNote);
    expect(buttonOf(paused, 'pause')).toMatch(/ disabled/);
    expect(buttonOf(paused, 'resume')).not.toMatch(/ disabled/);
    const pending = await conversationHtml(routesFor(detailOf([OPENING_TURN, REPLY_TURN], [disc({ pauseRequested: true })])));
    expect(pending).toContain(CHAT_COPY.discussionPausePending);
    expect(buttonOf(pending, 'pause')).toMatch(/ disabled/);
    expect(buttonOf(pending, 'resume')).not.toMatch(/ disabled/);
  });

  it('进行中且未请求暂停：暂停可用、继续不可用', async () => {
    const running = await conversationHtml(routesFor(detailOf([OPENING_TURN, REPLY_TURN])));
    expect(buttonOf(running, 'pause')).not.toMatch(/ disabled/);
    expect(buttonOf(running, 'resume')).toMatch(/ disabled/);
  });

  it('当前发言已到终态（尚未推进）→ 显示等待下一位发言；待带入的插话可读', async () => {
    // 互谈进行中、当前发言任务已到终态但编排尚未推进（投影里该发言 taskStatus 已为 succeeded）
    const html = await conversationHtml(routesFor(detailOf([OPENING_TURN, { ...REPLY_TURN, taskStatus: 'succeeded' }], [disc({ pendingInterjections: 2, pendingInterjectionTexts: ['注意风险', '补充一句'], speeches: [OPENING, { ...REPLY, taskStatus: 'succeeded' }] })])));
    expect(html).toContain('等待下一位发言');
    expect(html).toContain('注意风险');
    expect(html).toContain('补充一句');
  });

  it('已结束：结束原因为空 → 头部轮次行为空；未知结束原因原样显示', async () => {
    const blank = await conversationHtml(routesFor(detailOf([], [disc({ status: 'ended', endReason: null, currentTurnId: 'k-none', speeches: [OPENING] })])));
    expect(blank).toContain(CHAT_COPY.discussionStatusEnded);
    // 轮次行是头部的 span：结束原因为空时为空元素（不显示「未知结束原因」之类的占位）
    expect(blank).toContain('<span class="chat-discussion__round"></span>');
    expect(await conversationHtml(routesFor(detailOf([], [disc({ status: 'ended', endReason: 'mystery_reason', speeches: [OPENING] })])))).toContain('mystery_reason');
  });

  it('进行中但当前发言不在发言条目里 → 不显示等待提示；发言任务无过程条目 → 不渲染过程折叠，有则可展开', async () => {
    const none = await conversationHtml(routesFor(detailOf([OPENING_TURN], [disc({ currentTurnId: 'k-none', speeches: [OPENING] })])));
    expect(none).not.toContain('等待下一位发言');
    expect(none).not.toContain('chat-discussion__process');
    // 发言任务自己的 Trace 里有一张工具卡片 → 可展开的过程时间线
    const events = [{ eventId: 'e1', eventType: 'tool_call_requested', timestamp: RECENT, callNo: 1, callKind: 'tool', toolId: 'docs-read', argsPreview: '{}' }];
    const withProcess = await conversationHtml(routesFor(detailOf([OPENING_TURN], [disc({ speeches: [OPENING] })]), { '/api/tasks/k-t1/events': events }));
    expect(withProcess).toContain('chat-discussion__process');
  });
});

describe('8C-2 发起表单', () => {
  const empty = (): Record<string, unknown> => routesFor(detailOf([], []));

  it('列出会话里的非主 Agent 参与者、轮数 1–5、只读准入说明与最多发言数', async () => {
    const html = await conversationHtml(empty());
    expect(html).toContain('data-chat-form="start-discussion"');
    expect(html).toContain('data-field="discussion-participant" value="chat-a"');
    expect(html).toContain('data-field="discussion-participant" value="chat-b"');
    expect(html).not.toContain('data-field="discussion-participant" value="chat-m"');
    expect(html).toContain('data-field="discussion-topic"');
    expect(html).toContain('data-field="discussion-rounds"');
    for (const k of [1, 2, 3, 4, 5]) expect(html).toContain(`<option value="${k}"`);
    expect(html).toContain(CHAT_COPY.discussionAdmission);
    expect(html).toContain(`${CHAT_COPY.discussionMaxTurnsLabel}：6`);
    expect(html).not.toContain('<section class="chat-discussion"');
  });

  it('有进行中 / 已暂停的互谈时不显示发起表单', async () => {
    expect(await conversationHtml(routesFor(detailOf([OPENING_TURN, REPLY_TURN])))).not.toContain('data-chat-form="start-discussion"');
    expect(await conversationHtml(routesFor(detailOf([OPENING_TURN], [disc({ status: 'paused', speeches: [OPENING], currentTurnId: 'k-t1' })])))).not.toContain('data-chat-form="start-discussion"');
  });

  it('勾选与轮数变化即时反映最多发言数；不足 2 人时给出提示', async () => {
    const h = makeCtx(empty());
    const page = mountChatConversationPage(h.ctx, 'conv-1');
    await flush();
    await fire('input', inputEvent('discussion-participant', 'chat-b', { checked: false }), h);
    expect(h.view.innerHTML).toContain(CHAT_COPY.discussionNeedParticipants);
    expect(h.view.innerHTML).not.toContain(CHAT_COPY.discussionMaxTurnsLabel);
    await fire('input', inputEvent('discussion-participant', 'chat-b', { checked: true }), h);
    await fire('input', inputEvent('discussion-rounds', '3'), h);
    expect(h.view.innerHTML).toContain(`${CHAT_COPY.discussionMaxTurnsLabel}：8`);
    page.destroy();
  });
});

describe('8C-2 互谈操作', () => {
  const active = (extra: Record<string, unknown> = {}): Record<string, unknown> => routesFor(detailOf([OPENING_TURN, REPLY_TURN]), extra);

  it('暂停 / 继续 / 停止：POST 到对应端点（空对象），停止先确认', async () => {
    const h = makeCtx(active({ '/api/chat/discussions/d1/pause': { ok: true, discussionId: 'd1', status: 'running', pauseRequested: true } }));
    const page = mountChatConversationPage(h.ctx, 'conv-1');
    await flush();
    click(h.view, { action: 'discussion-pause', discussionId: 'd1' });
    await flush();
    click(h.view, { action: 'discussion-resume', discussionId: 'd1' });
    await flush();
    click(h.view, { action: 'discussion-stop', discussionId: 'd1' });
    await flush();
    expect(h.posted).toEqual([
      { path: '/api/chat/discussions/d1/pause', body: {} },
      { path: '/api/chat/discussions/d1/resume', body: {} },
      { path: '/api/chat/discussions/d1/stop', body: {} },
    ]);
    page.destroy();
    const declined = makeCtx(active(), { confirm: false });
    const second = mountChatConversationPage(declined.ctx, 'conv-1');
    await flush();
    click(declined.view, { action: 'discussion-stop', discussionId: 'd1' });
    await flush();
    expect(declined.posted).toEqual([]);
    second.destroy();
  });

  it('后端拒绝（409 / 400）→ 页面给出错误反馈', async () => {
    const h = makeCtx(active({ '/api/chat/discussions/d1/pause': jsonResponse({ ok: false, code: 'discussion_not_running', message: '互谈已结束' }, 409) }));
    const page = mountChatConversationPage(h.ctx, 'conv-1');
    await flush();
    click(h.view, { action: 'discussion-pause', discussionId: 'd1' });
    await flush();
    expect(h.view.innerHTML).toContain('feedback feedback--error');
    page.destroy();
  });

  it('插话：空白不发请求；提交后提示将在下一位发言时带入并清空输入框', async () => {
    const h = makeCtx(active({ '/api/chat/discussions/d1/interjections': { ok: true, discussionId: 'd1', pending: 1 } }));
    const page = mountChatConversationPage(h.ctx, 'conv-1');
    await flush();
    await fire('submit', formEvent('discussion-interject', { discussionId: 'd1' }), h);
    expect(h.posted).toEqual([]);
    expect(h.view.innerHTML).toContain('feedback feedback--error');
    await fire('input', inputEvent('discussion-text', '注意风险'), h);
    await fire('submit', formEvent('discussion-interject', { discussionId: 'd1' }), h);
    expect(h.posted).toEqual([{ path: '/api/chat/discussions/d1/interjections', body: { text: '注意风险' } }]);
    expect(h.view.innerHTML).toContain(CHAT_COPY.discussionInterjectQueued);
    expect(h.view.innerHTML).not.toContain('data-field="discussion-text">注意风险<');
    page.destroy();
  });

  it('发起互谈：议题空白或参与者不足 2 人 → 提示且不发请求；合法 → POST {topic, participants, maxRounds}', async () => {
    const h = makeCtx(active({ '/api/chat/conversations/conv-1/discussions': jsonResponse({ ok: true, discussionId: 'd9', turnId: 't9', taskId: 'k-t9' }, 202) }));
    const page = mountChatConversationPage(h.ctx, 'conv-1');
    await flush();
    await fire('submit', formEvent('start-discussion'), h);
    expect(h.posted).toEqual([]);
    expect(h.view.innerHTML).toContain(CHAT_COPY.discussionInvalidForm);
    await fire('input', inputEvent('discussion-topic', '  '), h);
    await fire('submit', formEvent('start-discussion'), h);
    expect(h.posted).toEqual([]);
    await fire('input', inputEvent('discussion-topic', '评审发布方案'), h);
    await fire('input', inputEvent('discussion-rounds', '1'), h);
    await fire('submit', formEvent('start-discussion'), h);
    expect(h.posted).toEqual([{ path: '/api/chat/conversations/conv-1/discussions', body: { topic: '评审发布方案', participants: ['chat-a', 'chat-b'], maxRounds: 1 } }]);
    page.destroy();
  });

  it('发起互谈：服务端拒绝（409 discussion_running）→ 错误反馈；用户勾选过的成员在刷新后保留', async () => {
    const detail = { ...detailOf([], []), participants: [...PARTICIPANTS, { agentId: 'chat-c', role: 'member', name: '丙' }] };
    const h = makeCtx(routesFor(detail, { '/api/chat/conversations/conv-1/discussions': jsonResponse({ ok: false, code: 'discussion_running', message: '已有进行中的互谈' }, 409) }));
    const page = mountChatConversationPage(h.ctx, 'conv-1');
    await flush();
    await fire('input', inputEvent('discussion-topic', '评审发布方案'), h);
    await fire('input', inputEvent('discussion-participant', 'chat-a', { checked: false }), h);
    await fire('submit', formEvent('start-discussion'), h);
    expect(h.posted).toEqual([{ path: '/api/chat/conversations/conv-1/discussions', body: { topic: '评审发布方案', participants: ['chat-b', 'chat-c'], maxRounds: 2 } }]);
    // 码面文案附带服务端原因，便于用户理解
    expect(h.view.innerHTML).toContain('feedback feedback--error');
    expect(h.view.innerHTML).toContain('（已有进行中的互谈）');
    // 请求后的刷新不重置用户勾选：甲仍未选、乙 / 丙仍选中
    expect(h.view.innerHTML).toMatch(/<input[^>]*value="chat-a"[^>]*>/);
    expect(new RegExp('<input[^>]*value="chat-a"[^>]*>').exec(h.view.innerHTML)![0]).not.toContain('checked');
    expect(new RegExp('<input[^>]*value="chat-b"[^>]*>').exec(h.view.innerHTML)![0]).toContain('checked');
    page.destroy();
  });

  it('写入门繁忙（上一个请求未返回）时：暂停 / 插话 / 发起直接返回，不再发请求；互谈标识缺失时不发请求', async () => {
    const hang = (): Promise<unknown> => new Promise(() => {});
    const h = makeCtx(active({ '/api/chat/discussions/d1/pause': hang }));
    const page = mountChatConversationPage(h.ctx, 'conv-1');
    await flush();
    click(h.view, { action: 'discussion-pause' });
    await flush();
    expect(h.posted).toEqual([]);
    click(h.view, { action: 'discussion-pause', discussionId: 'd1' });
    await flush();
    expect(h.posted).toHaveLength(1);
    await fire('input', inputEvent('discussion-topic', '评审发布方案'), h);
    await fire('input', inputEvent('discussion-text', '注意风险'), h);
    await fire('submit', formEvent('discussion-interject', { discussionId: 'd1' }), h);
    await fire('submit', formEvent('start-discussion'), h);
    expect(h.posted).toHaveLength(1);
    // 插话框的占位文案本身含「将在下一位发言时带入」，故以成功反馈区为判据
    expect(h.view.innerHTML).not.toContain('feedback feedback--success');
    page.destroy();
  });

  it('输入事件缺 value 时按空值处理（议题 / 插话 / 参与者勾选）', async () => {
    const h = makeCtx(routesFor(detailOf([], [])));
    const page = mountChatConversationPage(h.ctx, 'conv-1');
    await flush();
    await fire('input', inputEvent('discussion-topic', 'x'), h);
    await fire('input', { target: { closest: (sel: string) => (sel === '[data-field]' ? { dataset: { field: 'discussion-topic' } } : null) } }, h);
    await fire('input', { target: { closest: (sel: string) => (sel === '[data-field]' ? { dataset: { field: 'discussion-text' } } : null) } }, h);
    await fire('input', { target: { closest: (sel: string) => (sel === '[data-field]' ? { dataset: { field: 'discussion-participant' } } : null), checked: true } }, h);
    expect(h.view.innerHTML).toContain(`${CHAT_COPY.discussionMaxTurnsLabel}：8`);
    page.destroy();
  });
});

describe('8C-2 流跟随', () => {
  const active = (extra: Record<string, unknown> = {}): Record<string, unknown> => routesFor(detailOf([OPENING_TURN, REPLY_TURN]), extra);
  function followedView(nodes: unknown): StubEl {
    return { ...stubViewEl(), querySelectorAll: vi.fn((sel: string) => (sel === '[data-turn-id]' ? nodes : [])) } as unknown as StubEl;
  }
  async function mountWith(view: StubEl, routes: Record<string, unknown>): Promise<{ h: Harness; page: { destroy: () => void } }> {
    const h = makeCtx(routes, { view });
    const page = mountChatConversationPage(h.ctx, 'conv-1');
    await flush();
    return { h, page };
  }
  it('当前发言任务切换时滚动到对应回合（按 data-turn-id 匹配，首个命中即停）；同一发言重复刷新不再滚动', async () => {
    const scrollIntoView = vi.fn();
    const later = vi.fn();
    const view = followedView([{ dataset: { turnId: 't1' }, scrollIntoView: vi.fn() }, { dataset: { turnId: 't2' }, scrollIntoView }, { dataset: { turnId: 't2' }, scrollIntoView: later }]);
    const { h, page } = await mountWith(view, active());
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect(later).not.toHaveBeenCalled();
    await fire('input', inputEvent('discussion-text', '注意风险'), h);
    await fire('submit', formEvent('discussion-interject', { discussionId: 'd1' }), h);
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    page.destroy();
  });
  it('当前发言切换到另一回合时再次滚动', async () => {
    const first = vi.fn();
    const second = vi.fn();
    const view = followedView([{ dataset: { turnId: 't1' }, scrollIntoView: first }, { dataset: { turnId: 't2' }, scrollIntoView: second }]);
    const routes = active();
    let current: Record<string, unknown> = detailOf([OPENING_TURN, REPLY_TURN]);
    routes['/api/chat/conversations/conv-1'] = () => current;
    const { h, page } = await mountWith(view, routes);
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
    current = detailOf([OPENING_TURN], [disc({ currentTurnId: 'k-t1', speeches: [OPENING] })]);
    click(h.view, { action: 'discussion-pause', discussionId: 'd1' });
    await flush();
    expect(first).toHaveBeenCalledTimes(1);
    page.destroy();
  });
  it('视图不支持 querySelectorAll、节点无 dataset / 无 scrollIntoView 时跳过且不抛错', async () => {
    const plain = await mountWith(stubViewEl(), active());
    expect(plain.h.view.innerHTML).toContain('<section class="chat-discussion"');
    plain.page.destroy();
    const odd = followedView([{}, { dataset: {} }, { dataset: { turnId: 't2' } }]);
    const { page } = await mountWith(odd, active());
    page.destroy();
    const none = await mountWith(followedView([]), active());
    none.page.destroy();
  });
  it('无进行中互谈、或当前发言不在发言条目里 → 不滚动', async () => {
    const scrollIntoView = vi.fn();
    const ended = followedView([{ dataset: { turnId: 't2' }, scrollIntoView }]);
    const a = await mountWith(ended, routesFor(detailOf([OPENING_TURN, REPLY_TURN], [disc({ status: 'ended', endReason: 'user_stopped' })])));
    a.page.destroy();
    const orphan = followedView([{ dataset: { turnId: 't2' }, scrollIntoView }]);
    const b = await mountWith(orphan, routesFor(detailOf([OPENING_TURN, REPLY_TURN], [disc({ currentTurnId: 'k-none' })])));
    b.page.destroy();
    const noDiscussion = followedView([{ dataset: { turnId: 't2' }, scrollIntoView }]);
    const c = await mountWith(noDiscussion, routesFor(detailOf([OPENING_TURN, REPLY_TURN], [])));
    c.page.destroy();
    expect(scrollIntoView).not.toHaveBeenCalled();
  });
});

describe('8C-2 互谈纯函数面（chatDiscussion.ts）', () => {
  const turnIdOf = (taskId: string): string | null => (taskId === 'k-t2' ? 't2' : taskId === 'k-t1' ? 't1' : null);
  it('discussionFollowTurnId：取第一条进行中互谈的当前发言；已暂停 / 已结束不算；发言任务不在回合里 → null', () => {
    expect(discussionFollowTurnId([disc({ status: 'ended' }) as unknown as ChatDiscussion], turnIdOf)).toBeNull();
    expect(discussionFollowTurnId([disc({ status: 'paused' }) as unknown as ChatDiscussion], turnIdOf)).toBeNull();
    expect(discussionFollowTurnId([disc({ currentTurnId: 'k-t1' }) as unknown as ChatDiscussion], turnIdOf)).toBe('t1');
    expect(discussionFollowTurnId([disc({ currentTurnId: 'k-none' }) as unknown as ChatDiscussion], turnIdOf)).toBeNull();
    expect(discussionFollowTurnId([disc({ status: 'paused' }), disc({ discussionId: 'd2' })].map((d) => d as unknown as ChatDiscussion), turnIdOf)).toBe('t2');
  });
  it('discussionStartError：议题空白 / 参与者去重后不足 2 或超过 4 / 轮数非整数或越界 → 提示文案；合法 → null', () => {
    const ok = discussionStartError('议题', ['a', 'b'], 2);
    expect(ok).toBeNull();
    expect(discussionStartError('  ', ['a', 'b'], 2)).toBe(CHAT_COPY.discussionInvalidForm);
    expect(discussionStartError('议题', ['a', 'a'], 2)).toBe(CHAT_COPY.discussionInvalidForm);
    expect(discussionStartError('议题', [], 2)).toBe(CHAT_COPY.discussionInvalidForm);
    expect(discussionStartError('议题', ['a', 'b', 'c', 'd', 'e'], 2)).toBe(CHAT_COPY.discussionInvalidForm);
    for (const rounds of [0, 6, 1.5, Number.NaN]) expect(discussionStartError('议题', ['a', 'b'], rounds)).toBe(CHAT_COPY.discussionInvalidForm);
  });
  it('toggleDiscussionParticipant：取消即移除；已选或已满 4 人时勾选不生效；结果为新数组', () => {
    const base = ['a', 'b'];
    expect(toggleDiscussionParticipant(base, 'a', false)).toEqual(['b']);
    expect(toggleDiscussionParticipant(base, 'a', true)).toBe(base);
    expect(toggleDiscussionParticipant(['a', 'b', 'c', 'd'], 'e', true)).toEqual(['a', 'b', 'c', 'd']);
    const next = toggleDiscussionParticipant(base, 'c', true);
    expect(next).toEqual(['a', 'b', 'c']);
    expect(next).not.toBe(base);
    expect(base).toEqual(['a', 'b']);
  });
});

describe('8C-2 互谈区（视图直渲染）', () => {
  const base = { conversation: CONVERSATION, turns: [], addableAgents: [], bootstrap: null, draft: '', feedback: null, error: null, showSchedule: false, now: NOW };
  it('未提供互谈列表时按空处理，只渲染发起表单；参与者名称取会话参与者', () => {
    const html = chatConversationPageHtml({ ...base, participants: PARTICIPANTS, discussionForm: { topic: '', participants: [], maxRounds: 2 } });
    expect(html).toContain('data-chat-form="start-discussion"');
    expect(html).not.toContain('chat-discussion__title');
    expect(html).toContain('甲');
    expect(html).not.toContain('data-field="discussion-participant" value="chat-m"');
  });
  it('不渲染表单（null）时只保留互谈卡片', () => {
    const html = chatConversationPageHtml({ ...base, participants: PARTICIPANTS, discussions: [{ discussion: disc() as unknown as ChatDiscussion, nameOf: () => '主持人', turnOf: () => null }], discussionForm: null });
    expect(html).toContain('chat-discussion__title');
    expect(html).not.toContain('data-chat-form="start-discussion"');
  });
});
