import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { mountChatConversationPage } from '../src/portal/ui/chatConversationPage.js';
import type { PageCtx } from '../src/portal/ui/pageCtx.js';
import { CHAT_COPY, chatCandidates, parseBootstrap, parseConversationDetail } from '../src/portal/ui/chatData.js';
import { agentSignatureHtml, chatConversationPageHtml, chatPageHtml, turnCardHtml } from '../src/portal/ui/chatView.js';
import { NETWORK_ERROR_TEXT } from '../src/portal/ui/errors.js';
import { jsonResponse, makeSessionStorageStub, stubDoc, stubViewEl, submitEvent, type StubEl } from './wp7-3-mount-stubs.js';

// 第八阶段批次 8B-1a（设计 V0.3a §12.1 / §12.2 / §12.6；TASK-452）：UI 面——
//   bootstrap agents[] 增 name / chatCompatible（候选只取对话形态）、会话详情 participants[]、回合署名（头像首字 + 名称，全经 esc()）、
//   会话页参与者条 + 添加参与者表单（POST …/participants）、发送应答 agentId 决定回合署名。纯函数 + 控制器，node 环境可测。

const NOW = Date.parse('2026-12-19T10:00:00.000Z');
const RECENT = new Date(NOW - 60_000).toISOString();

// 8B-2：bootstrap agents[] 增 delegateTargets（路由 Agent 的静态委托白名单；非路由 Agent 为 []）
const AGENTS = [
  { agentId: 'chat-a', versionId: 'v1', version: 1, name: '文档助手', chatCompatible: true, delegateTargets: [] as string[] },
  { agentId: 'chat-b', versionId: 'v2', version: 2, name: '资料员', chatCompatible: true, delegateTargets: ['chat-c'] },
  { agentId: 'tool-x', versionId: 'v1', version: 1, name: '报表工具', chatCompatible: false, delegateTargets: [] as string[] },
];
const BOOTSTRAP = { ok: true, defaultAgentId: 'chat-a', agents: AGENTS, provider: { name: 'demo', demo: true }, busy: false, hasPendingQueue: false };

function turnJson(partial: Record<string, unknown>): Record<string, unknown> {
  return { turnId: 't1', turnNo: 1, taskId: 'k1', agentId: 'chat-a', agentName: '文档助手', userMessage: '消息', taskStatus: 'succeeded', createdAt: RECENT, terminalFailureClass: null, cancelReason: null, approval: null, queued: false, ...partial };
}

const CONVERSATION = { conversationId: 'conv-1', agentId: 'chat-a', title: null, createdAt: RECENT, lastTurnAt: null };
const PARTICIPANTS = [{ agentId: 'chat-a', role: 'primary', name: '文档助手' }, { agentId: 'chat-b', role: 'member', name: '资料员' }];
const DETAIL = { ok: true, conversation: CONVERSATION, participants: PARTICIPANTS, turns: [turnJson({})] };

describe('8B-1a 数据面：chatCompatible / name / participants / agentName', () => {
  it('parseBootstrap 保留 name 与 chatCompatible；name 缺失回落 agentId，chatCompatible 仅在布尔 true 时成立', () => {
    const b = parseBootstrap(BOOTSTRAP);
    expect(b.agents).toEqual(AGENTS);
    const bad = parseBootstrap({ agents: [{ agentId: 'ok' }, { agentId: 'truthy', name: 3, chatCompatible: 'yes' }, null, { agentId: 1 }] });
    expect(bad.agents).toEqual([
      { agentId: 'ok', versionId: '', version: 0, name: 'ok', chatCompatible: false, delegateTargets: [] },
      { agentId: 'truthy', versionId: '', version: 0, name: 'truthy', chatCompatible: false, delegateTargets: [] },
    ]);
  });

  it('chatCandidates 只保留对话形态 Agent（非对话 Agent 不进候选）', () => {
    const ids = chatCandidates(parseBootstrap(BOOTSTRAP).agents).map((a) => a.agentId);
    expect(ids).toEqual(['chat-a', 'chat-b']);
    expect(chatCandidates([])).toEqual([]);
  });

  it('parseConversationDetail 解析 participants（坏形状丢弃、role 非primary 归 member、name 缺失回落 agentId）；缺失 → []', () => {
    const d = parseConversationDetail(DETAIL);
    expect(d.participants).toEqual(PARTICIPANTS);
    const bad = parseConversationDetail({ conversation: CONVERSATION, turns: [], participants: [{ agentId: 'p' }, { agentId: 'q', role: 'primary', name: 7 }, { role: 'member' }, 'x', null] });
    expect(bad.participants).toEqual([{ agentId: 'p', role: 'member', name: 'p' }, { agentId: 'q', role: 'primary', name: 'q' }]);
    expect(parseConversationDetail(null).participants).toEqual([]);
    expect(parseConversationDetail({ participants: 'x' }).participants).toEqual([]);
  });

  it('回合 agentName：服务端给名则用之，缺失回落 agentId', () => {
    const turns = parseConversationDetail({ conversation: CONVERSATION, turns: [turnJson({ agentId: 'chat-b', agentName: '资料员' }), turnJson({ turnId: 't2', taskId: 'k2', agentName: 5 })] }).turns;
    expect(turns.map((t) => t.agentName)).toEqual(['资料员', 'chat-a']);
  });
});

describe('8B-1a 视图：署名 / 参与者条 / 添加参与者 / 首页候选', () => {
  const bootstrap = parseBootstrap(BOOTSTRAP);
  const detail = parseConversationDetail(DETAIL);

  it('回合卡片头显示头像（agentId 首字）+ 名称，动态文本经 esc() 转义', () => {
    const html = turnCardHtml({ turn: { ...detail.turns[0], agentId: 'chat-b', agentName: '资料<b>员' }, entries: [], approval: null, streamError: null, fallbackPolling: false, feedback: null, lastTraceAt: null, logFile: null, resuming: null, disconnected: false, zombie: false }, { slotBusy: false });
    expect(html).toContain('<span class="chat-avatar" aria-hidden="true">c</span>');
    expect(html).toContain('<span class="chat-agent-name">资料&lt;b&gt;员</span>');
    expect(html).not.toContain('资料<b>员');
  });

  it('会话页渲染参与者条（主 Agent / 参与者）与添加参与者表单；候选仅含尚未加入的对话 Agent', () => {
    const html = chatConversationPageHtml({ conversation: detail.conversation, turns: [], participants: detail.participants, addableAgents: [], bootstrap, draft: '', feedback: null, error: null, showSchedule: false, now: NOW });
    expect(html).toContain(CHAT_COPY.participantsTitle);
    expect(html).toContain('文档助手');
    expect(html).toContain(CHAT_COPY.participantRole.primary);
    expect(html).toContain('资料员');
    expect(html).toContain(CHAT_COPY.participantRole.member);
    expect(html).toContain(CHAT_COPY.participantsNoCandidates); // 无可添加候选 → 提示而非空表单
    expect(html).not.toContain('data-chat-form="add-participant"');
    expect(html).not.toContain('报表工具'); // 非对话 Agent 不出现在会话页
    expect(html).not.toContain('value="chat-a"'); // 已是参与者 / 主 Agent 不再是候选
    expect(html).not.toContain('value="chat-b"');
  });

  it('有可添加的对话 Agent → 渲染添加参与者表单（候选仅含尚未加入者）', () => {
    const agents = parseBootstrap(BOOTSTRAP).agents;
    const html = chatConversationPageHtml({ conversation: detail.conversation, turns: [], participants: detail.participants.slice(0, 1), addableAgents: agents.filter((a) => a.agentId === 'chat-b'), bootstrap, draft: '', feedback: null, error: null, showSchedule: false, now: NOW });
    expect(html).toContain('data-chat-form="add-participant"');
    expect(html).toContain('data-action="add-participant"');
    expect(html).toContain('data-field="participant"');
    expect(html).toContain('value="chat-b"');
    expect(html).not.toContain('value="chat-a"');
    expect(html).toContain(CHAT_COPY.mentionHint);
  });

  it('无 bootstrap（未加载）时不渲染添加参与者表单', () => {
    const html = chatConversationPageHtml({ conversation: detail.conversation, turns: [], participants: detail.participants, addableAgents: [], bootstrap: null, draft: '', feedback: null, error: null, showSchedule: false, now: NOW });
    expect(html).toContain(CHAT_COPY.participantsTitle);
    expect(html).not.toContain('data-chat-form="add-participant"');
    expect(html).not.toContain(CHAT_COPY.participantsNoCandidates); // bootstrap 未知时直接不出，不走「无可添加候选」那一支
  });

  it('首页 Agent 选择器只列对话形态 Agent，选项标签带名称', () => {
    const html = chatPageHtml({ loading: false, bootstrap, conversations: [], total: 0, selectedAgentId: 'chat-b', draft: '', feedback: null, error: null, now: NOW });
    expect(html).toContain('value="chat-a"');
    expect(html).toContain('value="chat-b" selected');
    expect(html).not.toContain('value="tool-x"');
    expect(html).toContain('资料员（chat-b · v2）');
  });

  it('首页无对话形态 Agent（仅非对话 Agent）→ 设置指引而非选择器', () => {
    const only = parseBootstrap({ agents: [{ agentId: 'tool-x', versionId: 'v1', version: 1, name: '报表工具', chatCompatible: false }] });
    const html = chatPageHtml({ loading: false, bootstrap: only, conversations: [], total: 0, selectedAgentId: '', draft: '', feedback: null, error: null, now: NOW });
    expect(html).toContain(CHAT_COPY.setupGuide);
    expect(html).not.toContain('data-field="agent"');
  });
});

interface Harness { ctx: PageCtx; view: StubEl; posted: Array<{ path: string; body: unknown }> }

function makeCtx(routes: Record<string, unknown>): Harness {
  const view = stubViewEl();
  const doc = stubDoc();
  const timers: unknown[] = [];
  const posted: Array<{ path: string; body: unknown }> = [];
  const fetchImpl = vi.fn(async (path: string, init: RequestInit) => {
    if (init.method === 'POST') {
      posted.push({ path, body: JSON.parse(String(init.body)) });
      const hit = routes[path];
      if (typeof hit === 'function') return (hit as (b: unknown) => Response)(JSON.parse(String(init.body)));
    }
    const hit = routes[path];
    if (hit === undefined) return jsonResponse({ ok: false, code: 'not_found', message: 'no route' }, 404);
    if (hit instanceof Response) return hit;
    const value = typeof hit === 'function' ? (hit as () => unknown)() : hit;
    return jsonResponse(value);
  });
  const ctx: PageCtx = { doc: doc as unknown as Document, view: view as unknown as HTMLElement, fetchImpl: fetchImpl as unknown as typeof fetch, timerHost: { set: (fn) => { timers.push(fn); return timers.length; }, clear: () => {} }, confirmBox: () => true, now: () => NOW };
  return { ctx, view, posted };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    for (let j = 0; j < 8; j += 1) await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
  }
}

function fire(view: StubEl, type: string, ev: unknown): void {
  for (const fn of [...(view.listeners.get(type) ?? [])]) fn(ev);
}

const submitForm = (view: StubEl, form: string): void => fire(view, 'submit', submitEvent({ closest: (sel: string) => (sel === '[data-chat-form]' ? { dataset: { chatForm: form } } : null) }));
const pick = (view: StubEl, field: string, value: string): void => fire(view, 'input', { target: { closest: (sel: string) => (sel === '[data-field]' ? { dataset: { field } } : null), value } });

beforeEach(() => { vi.stubGlobal('sessionStorage', makeSessionStorageStub({ 'shanhai-portal-token': 'tok' })); });
afterEach(() => { vi.unstubAllGlobals(); });

describe('8B-1a 会话页控制器：添加参与者 / 署名来源', () => {
  it('提交添加参与者表单 → POST …/participants {agentId}；成功后参与者条出现新成员；不触发发送', async () => {
    let detail: unknown = DETAIL;
    const h = makeCtx({
      '/api/chat/bootstrap': BOOTSTRAP,
      '/api/chat/conversations/conv-1': () => detail,
      '/api/chat/conversations/conv-1/participants': () => {
        detail = { ...DETAIL, participants: [...PARTICIPANTS, { agentId: 'chat-b', role: 'member', name: '资料员' }, { agentId: 'chat-c', role: 'member', name: '审计员' }] };
        return jsonResponse({ ok: true, participants: (detail as { participants: unknown[] }).participants });
      },
    });
    const page = mountChatConversationPage(h.ctx, 'conv-1');
    await flush();
    pick(h.view, 'participant', 'chat-c');
    submitForm(h.view, 'add-participant');
    await flush();
    expect(h.posted).toEqual([{ path: '/api/chat/conversations/conv-1/participants', body: { agentId: 'chat-c' } }]);
    expect(h.view.innerHTML).toContain(CHAT_COPY.participantAdded);
    expect(h.view.innerHTML).toContain('审计员');
    page.destroy();
  });

  it('未选择 Agent 时提交添加表单不发请求；服务端拒绝（400）→ 码面错误反馈，不抛错', async () => {
    const h = makeCtx({
      '/api/chat/bootstrap': BOOTSTRAP,
      '/api/chat/conversations/conv-1': DETAIL,
      '/api/chat/conversations/conv-1/participants': () => jsonResponse({ ok: false, code: 'bad_request', message: 'Agent「chat-c」不支持对话，无法加入会话' }, 400),
    });
    const page = mountChatConversationPage(h.ctx, 'conv-1');
    await flush();
    submitForm(h.view, 'add-participant');
    await flush();
    expect(h.posted).toHaveLength(0);
    pick(h.view, 'participant', 'chat-c');
    submitForm(h.view, 'add-participant');
    await flush();
    expect(h.posted).toHaveLength(1);
    expect(h.view.innerHTML).toContain('feedback--error');
    expect(h.view.innerHTML).toContain('不支持对话');
    page.destroy();
  });

  it('发送应答 202 的 agentId 决定新回合署名：@ 成员 → 头像与成员名称（不是主 Agent）', async () => {
    const h = makeCtx({
      '/api/chat/bootstrap': BOOTSTRAP,
      '/api/chat/conversations/conv-1': DETAIL,
      '/api/chat/messages': () => jsonResponse({ ok: true, conversationId: 'conv-1', turnId: 't9', taskId: 'k9', turnNo: 2, agentId: 'chat-b', taskStatus: 'queued' }, 202),
      '/api/chat/conversations/conv-1/turns/t9/stream': () => jsonResponse({ ok: false, code: 'not_found', message: 'x' }, 404),
    });
    const page = mountChatConversationPage(h.ctx, 'conv-1');
    await flush();
    pick(h.view, 'draft', '@chat-b 帮我查一下');
    fire(h.view, 'submit', submitEvent());
    await flush();
    expect(h.posted[0]).toEqual({ path: '/api/chat/messages', body: { text: '@chat-b 帮我查一下', conversationId: 'conv-1' } });
    expect(h.view.innerHTML).toContain('data-turn-id="t9"');
    const card = h.view.innerHTML.slice(h.view.innerHTML.indexOf('data-turn-id="t9"'));
    expect(card.slice(0, card.indexOf('</article>'))).toContain('<span class="chat-avatar" aria-hidden="true">c</span><span class="chat-agent-name">资料员</span>');
    page.destroy();
  });

  it('input 事件落在其它字段（既非 draft 也非 participant）→ 忽略，不改草稿、不发请求', async () => {
    const h = makeCtx({
      '/api/chat/bootstrap': BOOTSTRAP,
      '/api/chat/conversations/conv-1': DETAIL,
      '/api/chat/messages': () => jsonResponse({ ok: true, conversationId: 'conv-1', turnId: 't9', taskId: 'k9', turnNo: 2, agentId: 'chat-a', taskStatus: 'queued' }, 202),
      '/api/chat/conversations/conv-1/turns/t9/stream': () => jsonResponse({ ok: false, code: 'not_found', message: 'x' }, 404),
    });
    const page = mountChatConversationPage(h.ctx, 'conv-1');
    await flush();
    pick(h.view, 'draft', '真实草稿');
    pick(h.view, 'agent', 'chat-b'); // 未知字段：忽略
    fire(h.view, 'submit', submitEvent());
    await flush();
    expect(h.posted[0]).toEqual({ path: '/api/chat/messages', body: { text: '真实草稿', conversationId: 'conv-1' } });
    page.destroy();
  });

  it('添加参与者遇网络层失败（fetch 抛出）→ 断网口径错误反馈，不带原因后缀、不抛错', async () => {
    const h = makeCtx({
      '/api/chat/bootstrap': BOOTSTRAP,
      '/api/chat/conversations/conv-1': DETAIL,
      '/api/chat/conversations/conv-1/participants': () => {
        throw new TypeError('Failed to fetch');
      },
    });
    const page = mountChatConversationPage(h.ctx, 'conv-1');
    await flush();
    pick(h.view, 'participant', 'chat-c');
    submitForm(h.view, 'add-participant');
    await flush();
    expect(h.posted).toHaveLength(1);
    expect(h.view.innerHTML).toContain('feedback--error');
    expect(h.view.innerHTML).toContain(NETWORK_ERROR_TEXT);
    expect(h.view.innerHTML).not.toContain(`${NETWORK_ERROR_TEXT}（`); // 非码面失败没有服务端原因
    expect(h.view.innerHTML).toContain('资料员'); // 参与者条保持
    page.destroy();
  });

  it('添加参与者应答缺少 participants 数组 → 参与者条保持原样，仍按成功提示', async () => {
    const h = makeCtx({
      '/api/chat/bootstrap': BOOTSTRAP,
      '/api/chat/conversations/conv-1': DETAIL,
      '/api/chat/conversations/conv-1/participants': () => jsonResponse({ ok: true }),
    });
    const page = mountChatConversationPage(h.ctx, 'conv-1');
    await flush();
    pick(h.view, 'participant', 'chat-c');
    submitForm(h.view, 'add-participant');
    await flush();
    expect(h.posted).toHaveLength(1);
    expect(h.view.innerHTML).toContain(CHAT_COPY.participantAdded);
    expect(h.view.innerHTML).toContain('资料员');
    expect(h.view.innerHTML).not.toContain('审计员'); // 不存在的成员不会被凭空渲染
    page.destroy();
  });

  it('participant 字段的 input 事件不带 value（非表单控件派发）→ 草稿记为空，提交不发请求', async () => {
    const h = makeCtx({ '/api/chat/bootstrap': BOOTSTRAP, '/api/chat/conversations/conv-1': DETAIL });
    const page = mountChatConversationPage(h.ctx, 'conv-1');
    await flush();
    pick(h.view, 'participant', 'chat-c');
    fire(h.view, 'input', { target: { closest: (sel: string) => (sel === '[data-field]' ? { dataset: { field: 'participant' } } : null) } });
    submitForm(h.view, 'add-participant');
    await flush();
    expect(h.posted).toHaveLength(0);
    page.destroy();
  });
});

describe('8B-1a 视图：署名名称回落', () => {
  it('agentSignatureHtml：名称为空 → 显示 agentId；两段文本均经 esc()', () => {
    const html = agentSignatureHtml('chat-a', '');
    expect(html).toContain('<span class="chat-avatar" aria-hidden="true">c</span><span class="chat-agent-name">chat-a</span>');
    expect(agentSignatureHtml('x-1', '<b>名')).toContain('<span class="chat-agent-name">&lt;b&gt;名</span>');
  });
});