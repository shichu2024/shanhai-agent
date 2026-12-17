// 第八阶段批次 8-2（设计 V0.3a §4.1.2 首页；TASK-436）：麒麟·对话首页控制器。
//   数据面：GET /api/chat/bootstrap（候选 Agent / 缺省 Agent / provider / 槽位）+ GET /api/chat/conversations（缺省分页）；
//   发送 = POST /api/chat/messages { text, agentId }，202 后切到会话页（#/chat/:id）由会话页控制器推流；
//   轮询 10s 刷新列表与槽位；读面 401 → 认证失效提示并停轮询；首拉双面失败 → 错误态 + 重试；
//   销毁守卫（返修 R1-P1）：各页共享同一个 view，销毁后在途请求（首拉 / 轮询 / 发送）的迟到响应一律丢弃。
//   依赖全注入（PageCtx），node 环境可测；动态文本写 innerHTML 前经视图函数 esc()。

import { apiGet, apiPost, type ApiResult } from './client.js';
import { CHAT_COPY, parseBootstrap, parseConversationList, type ChatBootstrap, type ChatConversation } from './chatData.js';
import { esc } from './components.js';
import { AUTH_EXPIRED_TEXT, explainFailure } from './errors.js';
import type { PageCtx, PageHandle } from './pageCtx.js';
import { ds } from './pageCtx.js';
import { createPoller } from './poll.js';
import { chatPageHtml, type ChatError } from './chatView.js';
import type { PageFeedback } from './tasksView.js';
import { loadToken } from './token.js';
import { createWriteGate } from './writeFlow.js';

const POLL_INTERVAL_MS = 10_000;

function isUnauthorized(...results: ReadonlyArray<ApiResult>): boolean {
  return results.some((r) => !r.ok && r.kind === 'http' && r.status === 401);
}

export function mountChatPage(ctx: PageCtx): PageHandle {
  let bootstrap: ChatBootstrap | null = null;
  let conversations: ChatConversation[] = [];
  let total = 0;
  let selectedAgentId = '';
  let draft = '';
  let feedback: PageFeedback | null = null;
  let error: ChatError | null = null;
  let authFailed = false;
  let loading = true;
  /** 页面已销毁（路由切换）：各页共享同一个 view，在途请求的迟到响应不得再改状态 / 导航 / 回写 */
  let destroyed = false;
  const gate = createWriteGate();
  const deps = { fetchImpl: ctx.fetchImpl, token: loadToken };

  function render(): void {
    if (authFailed) {
      ctx.view.innerHTML = `<header class="page-header"><div class="beast-row"><span class="beast-row__icon" aria-hidden="true">麒</span><span class="beast-row__name">麒麟·对话</span><span class="beast-row__tagline">门户交互层：选 Agent、发消息、审批与续跑</span></div><h2 class="page-header__title">麒麟·对话</h2></header>
      <div class="error-state" role="alert"><p class="error-state__message">${esc(AUTH_EXPIRED_TEXT)}</p></div>`;
      return;
    }
    ctx.view.innerHTML = chatPageHtml({ loading, bootstrap, conversations, total, selectedAgentId, draft, feedback, error, now: ctx.now() });
  }

  async function refresh(): Promise<void> {
    if (authFailed) return;
    const [bootRes, listRes] = await Promise.all([
      apiGet('/api/chat/bootstrap', deps),
      apiGet('/api/chat/conversations', deps),
    ]);
    if (destroyed) return; // 销毁后的迟到响应（含 401）：丢弃，不覆盖已挂载的新页面
    if (isUnauthorized(bootRes, listRes)) {
      authFailed = true;
      poller.stop();
      render();
      return;
    }
    loading = false;
    if (bootRes.ok) {
      bootstrap = parseBootstrap(bootRes.data);
      const defaultId = bootstrap.defaultAgentId;
      if (selectedAgentId === '' && defaultId !== null && bootstrap.agents.some((a) => a.agentId === defaultId)) {
        selectedAgentId = defaultId; // defaultAgentId 非空且在候选内 → 预选
      }
    }
    if (listRes.ok) {
      const list = parseConversationList(listRes.data);
      conversations = list.conversations;
      total = list.total;
    }
    if (!bootRes.ok && !listRes.ok) {
      error = { message: `对话入口加载失败：${explainFailure(bootRes)}`, retry: true };
    } else {
      error = null;
    }
    render();
  }

  const poller = createPoller({ intervalMs: POLL_INTERVAL_MS, fn: refresh, timerHost: ctx.timerHost });

  async function send(): Promise<void> {
    const text = draft.trim();
    if (text.length === 0 || bootstrap === null) return; // 空消息前端不发（§5.1 步 1）
    if (!gate.acquire()) return;
    try {
      const agentId = selectedAgentId.length > 0 ? selectedAgentId : (bootstrap.defaultAgentId ?? '');
      const res = await apiPost('/api/chat/messages', { text, ...(agentId.length > 0 ? { agentId } : {}) }, deps);
      if (destroyed) return; // 销毁后的迟到 202：不切页（新页面已在展示）、不回写反馈
      if (res.ok) {
        const conversationId = (res.data as { conversationId?: unknown } | null)?.conversationId;
        if (typeof conversationId !== 'string' || conversationId.length === 0) {
          feedback = { kind: 'error', text: CHAT_COPY.sendNoConversationId };
        } else {
          draft = '';
          feedback = null;
          location.hash = `#/chat/${encodeURIComponent(conversationId)}`; // 切到会话页（hashchange → 重挂载）
          return;
        }
      } else {
        feedback = { kind: 'error', text: `${CHAT_COPY.sendFailed}：${explainFailure(res)}` };
      }
      render();
      await refresh();
    } finally {
      gate.release();
    }
  }

  function onClick(ev: Event): void {
    const target = ev.target as { closest?: (sel: string) => { dataset: Record<string, string> } | null } | null;
    const hit = target?.closest?.('[data-action]');
    if (!hit) return;
    const action = hit.dataset.action;
    if (action === 'retry') void refresh();
  }

  function onChange(ev: Event): void {
    const target = ev.target as { closest?: (sel: string) => { dataset: Record<string, string> } | null; value?: string } | null;
    const hit = target?.closest?.('[data-field]');
    if (!hit || ds(hit.dataset, 'field') !== 'agent') return;
    selectedAgentId = target?.value ?? '';
    render();
  }

  function onInput(ev: Event): void {
    const target = ev.target as { closest?: (sel: string) => { dataset: Record<string, string> } | null; value?: string } | null;
    const hit = target?.closest?.('[data-field]');
    if (!hit || ds(hit.dataset, 'field') !== 'draft') return;
    draft = target?.value ?? '';
  }

  function onSubmit(ev: Event): void {
    ev.preventDefault();
    void send();
  }

  function onVisibility(ev?: Event): void {
    const t = (ev as { target?: { hidden?: boolean } } | undefined)?.target;
    const hidden = typeof t?.hidden === 'boolean' ? t.hidden : ctx.doc.hidden;
    poller.onVisibility(!hidden);
  }

  ctx.view.addEventListener('click', onClick);
  ctx.view.addEventListener('change', onChange);
  ctx.view.addEventListener('input', onInput);
  ctx.view.addEventListener('submit', onSubmit);
  ctx.doc.addEventListener('visibilitychange', onVisibility);
  render();
  void refresh();
  poller.start();

  return {
    destroy(): void {
      destroyed = true;
      ctx.view.removeEventListener('click', onClick);
      ctx.view.removeEventListener('change', onChange);
      ctx.view.removeEventListener('input', onInput);
      ctx.view.removeEventListener('submit', onSubmit);
      ctx.doc.removeEventListener('visibilitychange', onVisibility);
      poller.stop();
    },
  };
}
