import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { mountChatConversationPage } from '../src/portal/ui/chatConversationPage.js';
import type { PageCtx } from '../src/portal/ui/pageCtx.js';
import { chatPageHtml, toolCardHtml, type ChatPageModel } from '../src/portal/ui/chatView.js';
import { type TimelineEntry } from '../src/portal/ui/chatTimeline.js';
import { CHAT_COPY } from '../src/portal/ui/chatData.js';
import { fakeTimerHost, jsonResponse, makeSessionStorageStub, stubDoc, stubViewEl, type StubEl } from './wp7-3-mount-stubs.js';

// 第八阶段批次 8-3（设计 V0.3a §4.5 / §5.3 第 7 条 / §5.6；TASK-438）：
//   ① 首次使用指引分支：无候选 Agent 时按 provider 分 demo（两份演示 Spec）/ 生产（chat-assistant.json）提示，文案不自动注册；
//   ② 委托等待死角文案：子任务因自身 L3 挂起 → 父回合在委托边界暂停且无父级审批请求 → 标记「子任务等待处置」+ 子任务详情链接 + 审批页链接；
//   ③ 终审遗留 L-1：页内显式刷新清除回合本地 resuming 在途态（续跑 202 后持续 paused 的窗口可由操作者重试）。

const NOW = Date.parse('2026-12-17T10:00:00.000Z');
const RECENT = new Date(NOW - 60_000).toISOString();

// ---------- ① 首次使用指引分支 ----------

describe('8-3 首次使用指引分支（§4.5：无候选 Agent）', () => {
  const base: ChatPageModel = {
    loading: false,
    bootstrap: { defaultAgentId: null, agents: [], providerName: 'demo', demo: true, busy: false, hasPendingQueue: false },
    conversations: [], total: 0, selectedAgentId: '', draft: '', feedback: null, error: null, now: NOW,
  };

  it('demo → 提示注册并发布 chat-worker-demo.json 与 chat-assistant-demo.json；不含生产样例；不自动注册（无输入框 / 无发送）', () => {
    const html = chatPageHtml(base);
    expect(html).toContain('specs/chat-worker-demo.json');
    expect(html).toContain('specs/chat-assistant-demo.json');
    expect(html).not.toContain('specs/chat-assistant.json');
    expect(html).toContain(CHAT_COPY.setupGuide); // 基础说明保留
    expect(html).toContain('不会自动注册');
    expect(html).not.toContain('<textarea');
    expect(html).not.toContain('data-action="send"');
  });

  it('生产（anthropic，demo=false）→ 提示 chat-assistant.json；不含演示样例', () => {
    const html = chatPageHtml({ ...base, bootstrap: { ...base.bootstrap!, providerName: 'anthropic', demo: false } });
    expect(html).toContain('specs/chat-assistant.json');
    expect(html).not.toContain('chat-assistant-demo.json');
    expect(html).not.toContain('chat-worker-demo.json');
    expect(html).toContain('不会自动注册');
  });

  it('有候选 Agent → 不出现设置指引；bootstrap 缺席 → 仅静态占位（无文件名）', () => {
    const withAgent = chatPageHtml({ ...base, bootstrap: { ...base.bootstrap!, agents: [{ agentId: 'chat-a', versionId: 'v1', version: 1, name: 'chat-a', chatCompatible: true, delegateTargets: [] }] } });
    expect(withAgent).not.toContain('specs/chat-');
    const noBoot = chatPageHtml({ ...base, bootstrap: null });
    expect(noBoot).not.toContain('specs/chat-');
  });
});

// ---------- ② 委托等待死角文案 ----------

describe('8-3 委托等待死角文案（§5.3 第 7 条 / §5.6）', () => {
  const marker = (childTaskId: string | null): TimelineEntry =>
    ({ key: 'k', eventId: 'e', timestamp: RECENT, kind: 'marker', text: CHAT_COPY.markerPausedDelegation, childTaskId }) as TimelineEntry;

  it('标记「子任务等待处置」+ 子任务详情页链接 + 审批页链接；页内无编排操作按钮', () => {
    const html = toolCardHtml(marker('task-child'));
    expect(html).toContain(CHAT_COPY.markerPausedDelegation);
    expect(html).toContain('href="#/tasks/task-child"');
    expect(html).toContain('href="#/approvals"');
    expect(html).toContain('子任务详情');
    expect(html).toContain('审批页');
    expect(html).not.toContain('data-action=');
  });

  it('childTaskId 经 esc / 编码；无 childTaskId 的标记不带链接', () => {
    const html = toolCardHtml(marker('a"b'));
    expect(html).toContain(`href="#/tasks/${encodeURIComponent('a"b')}"`);
    expect(html).not.toContain('"a"b"');
    const plain = toolCardHtml(marker(null));
    expect(plain).not.toContain('href=');
  });
});

// ---------- ③ L-1：页内刷新清除本地在途态 ----------

interface TurnJson { turnId: string; turnNo: number; taskId: string; agentId: string; userMessage: string; taskStatus: string; createdAt: string; terminalFailureClass: string | null; cancelReason: string | null; approval: Record<string, unknown> | null; delegation: null; queued?: boolean; resuming?: boolean }

const APPROVED = { requestId: 'r1', toolId: 'l3-op', decision: 'approved', decidedAt: RECENT, timeoutAt: null, callRef: '1' };
const turn = (taskStatus: string): TurnJson => ({ turnId: 't1', turnNo: 1, taskId: 'k-t1', agentId: 'chat-a', userMessage: '消息', taskStatus, createdAt: RECENT, terminalFailureClass: null, cancelReason: null, approval: APPROVED, delegation: null });

function harness(resumeBody: unknown): { ctx: PageCtx; view: StubEl; posts: string[]; timers: { fn: () => void; ms: number }[]; setDetail: (taskStatus: string, extra?: Partial<TurnJson>) => void } {
  const view = stubViewEl();
  const { host, timers } = fakeTimerHost();
  const posts: string[] = [];
  let current: TurnJson = turn('paused');
  const fetchImpl = vi.fn(async (p: string, init: RequestInit) => {
    if (init.method === 'POST') {
      posts.push(p);
      // 受理后的派发窗口投影（TASK-449 ①）：queued → 排队中；带 pid → 槽位已占、续跑中
      current = { ...turn('paused'), ...((resumeBody as { queued?: boolean } | null)?.queued ? { queued: true } : { resuming: true }) };
      return jsonResponse(resumeBody);
    }
    if (p === '/api/chat/bootstrap') return jsonResponse({ ok: true, defaultAgentId: 'chat-a', agents: [], provider: { name: 'demo', demo: true }, busy: false, hasPendingQueue: false });
    if (p === '/api/chat/conversations/conv-1') return jsonResponse({ ok: true, conversation: { conversationId: 'conv-1', agentId: 'chat-a', title: null, createdAt: RECENT, lastTurnAt: null }, turns: [current] });
    if (p === '/api/tasks/k-t1/events') return jsonResponse([]);
    return jsonResponse({ ok: false, code: 'not_found', message: 'no route' }, 404);
  });
  const ctx: PageCtx = { doc: stubDoc() as unknown as Document, view: view as unknown as HTMLElement, fetchImpl: fetchImpl as unknown as typeof fetch, timerHost: host, confirmBox: () => true, now: () => NOW };
  return { ctx, view, posts, timers, setDetail: (taskStatus, extra = {}) => { current = { ...turn(taskStatus), ...extra }; } };
}

async function flush(): Promise<void> {
  for (let round = 0; round < 4; round += 1) {
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
  }
}

function click(view: StubEl, dataset: Record<string, string>): void {
  for (const fn of [...(view.listeners.get('click') ?? [])]) fn({ preventDefault: () => {}, target: { closest: (sel: string) => (sel === '[data-action]' ? { dataset } : null) } });
}

beforeEach(() => { vi.stubGlobal('sessionStorage', makeSessionStorageStub({ 'shanhai-portal-token': 'tok' })); });
afterEach(() => { vi.unstubAllGlobals(); });

describe('8-3 终审遗留 L-1：页内刷新清除续跑本地在途态（在途收口以派发窗口投影为准，TASK-449 ① / TASK-455）', () => {
  it('续跑 202（pid）：窗口内显式「刷新」不凭本地态放行；子进程退出、投影不再在途 → 刷新或轮询后「续跑」按钮恢复、说明回到「可续跑」；再次点击发出第二个 POST', async () => {
    const h = harness({ ok: true, taskId: 'k-t1', pid: 4242, logFile: 'C:/data/logs/k-t1.resume.log' });
    const page = mountChatConversationPage(h.ctx, 'conv-1');
    await flush();
    expect(h.view.innerHTML).toContain('data-action="resume"');
    click(h.view, { action: 'resume', requestId: 'r1', turnId: 't1', taskId: 'k-t1' });
    await flush();
    expect(h.posts).toHaveLength(1);
    expect(h.view.innerHTML).not.toContain('data-action="resume"'); // 在途态收口（8-2 既有）
    expect(h.view.innerHTML).toContain(CHAT_COPY.approvalApprovedResuming);
    click(h.view, { action: 'refresh' });
    await flush();
    expect(h.view.innerHTML).not.toContain('data-action="resume"'); // 投影仍在派发窗口：保持收口
    // 子进程已退出、回合再次挂起：投影 paused ∧ 不在途
    h.setDetail('paused');
    click(h.view, { action: 'refresh' });
    await flush();
    expect(h.view.innerHTML).toContain('data-action="resume"'); // L-1：显式刷新后按钮恢复
    expect(h.view.innerHTML).toContain(CHAT_COPY.approvalApproved);
    expect(h.view.innerHTML).not.toContain(CHAT_COPY.approvalApprovedResuming);
    click(h.view, { action: 'resume', requestId: 'r1', turnId: 't1', taskId: 'k-t1' });
    await flush();
    expect(h.posts.filter((p) => p.endsWith('/resume'))).toHaveLength(2);
    page.destroy();
  });

  it('续跑 202（queued）同样适用；不经显式刷新、仅靠 15s 轮询也能解除在途态', async () => {
    const h = harness({ ok: true, taskId: 'k-t1', queued: true });
    const { host } = fakeTimerHost();
    void host;
    const page = mountChatConversationPage(h.ctx, 'conv-1');
    await flush();
    click(h.view, { action: 'resume', requestId: 'r1', turnId: 't1', taskId: 'k-t1' });
    await flush();
    expect(h.view.innerHTML).toContain(CHAT_COPY.approvalApprovedQueued);
    expect(h.view.innerHTML).not.toContain('data-action="resume"');
    // 出队后未取走即结束（投影回到可续跑）：页面只靠轮询得知
    h.setDetail('paused');
    h.timers.find((t) => t.ms === 15_000)!.fn();
    await flush();
    expect(h.view.innerHTML).toContain('data-action="resume"');
    expect(h.view.innerHTML).not.toContain(CHAT_COPY.approvalApprovedQueued);
    page.destroy();
  });

  it('cli 接线：chat.* 配置进入 ChatService / 门户 bootstrap（historyTurns、chatDefaultAgentId、chatProvider）', () => {
    const src = readFileSync(path.resolve('src/cli.ts'), 'utf8');
    expect(src).toMatch(/historyTurns:\s*config\.chat\?\.historyTurns/);
    expect(src).toMatch(/chatDefaultAgentId:\s*config\.chat\?\.agentId/);
    expect(src).toMatch(/chatProvider:\s*chatProviderOf\(config\)/);
  });
});
