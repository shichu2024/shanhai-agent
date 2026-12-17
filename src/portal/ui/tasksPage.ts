// 第七阶段批次二（7-2/4）：任务工作台控制器（设计 V0.3 §5 FR-T-1..5 + §8 写操作接线）。
// 数据面：统计卡 GET /api/tasks?limit=100 前端聚合（无 /api/stats 端点，如实口径）；
// 列表面 GET /api/tasks?status=…&agentId=…&limit=20&offset= 服务端分页；
// 时间范围/搜索/created 为前端本地过滤。轮询 5s（FR-T-5），不可见暂停（FR-G-4）；
// 读面 401 → 认证失效提示并停轮询（§11-2）。

import { apiGet, apiPost } from './client.js';
import { AUTH_EXPIRED_TEXT, explainFailure } from './errors.js';
import type { PageCtx, PageHandle } from './pageCtx.js';
import { ds } from './pageCtx.js';
import { createPoller } from './poll.js';
import {
  DEFAULT_RANGE,
  SERVER_STATUSES,
  countByStatus,
  isRunningStale,
  localTaskPass,
  parseTaskFilters,
  taskFiltersQuery,
  type TaskFilters,
} from './taskFilters.js';
import { tasksPageHtml, type PageFeedback, type TaskListRow } from './tasksView.js';
import { loadToken } from './token.js';
import { cancelOp, crashRecoveryOp, createWriteGate, resumeFeedback, resumeOp, runWrite } from './writeFlow.js';

const PAGE_SIZE = 20;
const POLL_INTERVAL_MS = 5_000;
const STATS_LIMIT = 100;

function isListRow(row: unknown): row is TaskListRow {
  return typeof row === 'object' && row !== null && typeof (row as TaskListRow).taskId === 'string';
}

function asRows(data: unknown): TaskListRow[] {
  if (Array.isArray(data)) return data.filter(isListRow);
  if (typeof data !== 'object' || data === null) return []; // TASK-375：200 + null / 非对象应答 → 空态降级（与「非数组」同口径），不空值解引用
  const tasks = (data as { tasks?: unknown }).tasks;
  return Array.isArray(tasks) ? tasks.filter(isListRow) : [];
}

/** TASK-397：应答为非数组对象时返回该对象，否则返回 null——200 + null / 非对象 / 数组应答不得空值解引用（与 taskDetailPage.ts asRecord 同口径） */
function asRecord(data: unknown): Record<string, unknown> | null {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return null;
  return data as Record<string, unknown>;
}

/** TASK-397：续跑日志 200 + null / 非对象应答的降级文案——不虚构错误码（client.ts 同款口径） */
const RESUME_LOG_SHAPE_TEXT = '续跑日志读取失败：应答格式异常';

/** TASK-397：续跑应答缺 taskId——写已生效（仍报成功），但无法建立续跑日志入口 */
const RESUME_NO_TASK_ID_TEXT = '续跑请求已受理，但应答未含任务 ID';

export function mountTasksPage(ctx: PageCtx, query: Record<string, string>): PageHandle {
  let filters: TaskFilters = parseTaskFilters(query);
  let search = '';
  let page = 0;
  let stats = countByStatus([]);
  let statsTotal = 0;
  let rows: TaskListRow[] = [];
  let total = 0;
  let feedback: PageFeedback | null = null;
  let sources: Record<string, string> = {}; // 8-2：GET /api/tasks 附加键 sources（来源列）
  let authFailed = false;
  const gate = createWriteGate();
  const deps = { fetchImpl: ctx.fetchImpl, token: loadToken };

  function listUrl(): string {
    const params: string[] = [];
    if (filters.status !== null && (SERVER_STATUSES as readonly string[]).includes(filters.status)) params.push(`status=${filters.status}`);
    if (filters.agent !== null) params.push(`agentId=${encodeURIComponent(filters.agent)}`);
    params.push(`limit=${PAGE_SIZE}`, `offset=${page * PAGE_SIZE}`);
    return `/api/tasks?${params.join('&')}`;
  }

  function visibleRows(now: number): TaskListRow[] {
    return rows.filter((row) => localTaskPass(row, filters, search, now));
  }

  function render(): void {
    const now = ctx.now();
    const shown = visibleRows(now);
    const runningStaleIds = rows.filter((row) => isRunningStale(row, now)).map((row) => row.taskId);
    const agentOptions = [...new Set(rows.map((r) => r.agentId))].sort();
    ctx.view.innerHTML = tasksPageHtml({
      stats,
      total: total > 0 ? total : statsTotal,
      rows: shown,
      runningStaleIds,
      page,
      pageCount: Math.max(1, Math.ceil(total / PAGE_SIZE)),
      filters,
      agentOptions,
      search,
      feedback,
      sources,
      now,
    });
  }

  function renderAuthFailed(): void {
    ctx.view.innerHTML = `<header class="page-header"><div class="beast-row"><span class="beast-row__icon" aria-hidden="true">应</span><span class="beast-row__name">应龙·任务工作台</span><span class="beast-row__tagline">任务执行域：调度、运行与状态机</span></div><h2 class="page-header__title">任务列表</h2></header>
      <div class="error-state" role="alert"><p class="error-state__message">${AUTH_EXPIRED_TEXT}</p></div>`;
  }

  async function refresh(): Promise<void> {
    if (authFailed) return;
    const [statsRes, listRes] = await Promise.all([
      apiGet(`/api/tasks?limit=${STATS_LIMIT}`, deps),
      apiGet(listUrl(), deps),
    ]);
    if ((statsRes.ok === false && statsRes.kind === 'http' && statsRes.status === 401)
      || (listRes.ok === false && listRes.kind === 'http' && listRes.status === 401)) {
      authFailed = true;
      poller.stop();
      renderAuthFailed();
      return;
    }
    if (statsRes.ok) {
      const statsRows = asRows(statsRes.data);
      stats = countByStatus(statsRows);
      statsTotal = statsRows.length;
    }
    if (listRes.ok) {
      const body = listRes.data as { tasks?: unknown; total?: unknown } | null;
      rows = asRows(body);
      const bodyTotal = body?.total; // TASK-375：应答为 null 时不得解引用（总数回退本页行数）
      total = typeof bodyTotal === 'number' ? bodyTotal : rows.length;
      sources = (asRecord(asRecord(body)?.sources) ?? {}) as Record<string, string>; // 8-2：附加键 sources（旧服务端 / 异常形状 → 空映射，列值 —）
    }
    if (!statsRes.ok && !listRes.ok) {
      // 双面失败（非 401）：保留旧数据渲染，连接状态由全局探针呈现（§11-3）
    }
    render();
  }

  const poller = createPoller({ intervalMs: POLL_INTERVAL_MS, fn: refresh, timerHost: ctx.timerHost });

  function navigate(next: TaskFilters): void {
    filters = { ...next };
    page = 0;
    const q = taskFiltersQuery(next);
    location.hash = `#/tasks${q ? `?${q}` : ''}`; // hashchange → 重挂载（URL 同步，FR-T-2）；本地先同步以撑住双击间隙
  }

  async function refreshResumeLog(taskId: string): Promise<void> {
    const res = await apiGet(`/api/tasks/${encodeURIComponent(taskId)}/resume-log`, deps);
    // TASK-397：200 + null / 非对象应答走「读取失败」降级，不把异常应答渲染成一份空日志冒充成功
    // TASK-378：200 + 对象但 content 缺失 / 非字符串同走该降级；http 失败按应答分类（explainFailure(res)），与详情页同口径
    const log = asRecord(res.ok ? res.data : null);
    const text = log === null || typeof log.content !== 'string'
      ? (res.ok ? RESUME_LOG_SHAPE_TEXT : `续跑日志读取失败：${explainFailure(res)}`)
      : `续跑日志（${String(log.logFile ?? '')}）：\n${String(log.content).slice(0, 4000)}${log.truncated ? '\n……（已截断）' : ''}`;
    if (feedback?.resume) {
      feedback = { ...feedback, resume: { ...feedback.resume, logText: text } };
      render();
    }
  }

  async function handleWrite(kind: string, dataset: Record<string, string>): Promise<void> {
    if (!gate.acquire()) return; // FR-WR-2 乐观禁用：在途期间忽略重复点击
    try {
      let op;
      // TASK-316: 调用方守卫先行 · 唯一调用点 onClick 已以 action ∈ {cancel, resume, crash-recovery} 守卫后再调 handleWrite，else 臂必不走
      if (kind === 'cancel') op = cancelOp(ds(dataset, 'task-id'), ds(dataset, 'task-status'));
      else if (kind === 'resume') op = resumeOp(ds(dataset, 'task-id'));
      else if (kind === 'crash-recovery') {
        const rc = Number(ds(dataset, 'running-count'));
        op = crashRecoveryOp(Number.isFinite(rc) && ds(dataset, 'running-count') !== '' ? rc : stats.running);
      } else /* v8 ignore next */ return;
      const outcome = await runWrite(op, { confirmBox: ctx.confirmBox, post: (path, body) => apiPost(path, body, deps) });
      if (outcome.kind === 'cancelled-by-user') return;
      if (outcome.ok) {
        // TASK-397：写已生效——应答 null / 非对象 / 缺字段按缺省展示（仍报成功，不诱导重复提交已生效的写），不得解引用
        // TASK-378：taskId 为空串同按「缺 taskId」处理——否则建出 data-task-id="" 与 /api/tasks//resume-log 入口
        const data = asRecord(outcome.data) ?? {};
        if (kind === 'resume' && typeof data.taskId === 'string' && data.taskId.length > 0) {
          const rf = resumeFeedback({ taskId: data.taskId, spawned: data.spawned === true, logFile: String(data.logFile ?? '') }, data.taskId);
          feedback = { kind: 'success', text: '续跑请求已受理', resume: { ...rf, taskId: data.taskId } };
        } else if (kind === 'crash-recovery') {
          feedback = { kind: 'success', text: '崩溃恢复已执行（Running→Failed(CrashRecovery)、孤儿快照清理、pending 审批作废、trace 对账）' };
        } else if (kind === 'resume') {
          feedback = { kind: 'success', text: RESUME_NO_TASK_ID_TEXT }; // 无 taskId 建不了日志入口；不得落到「取消成功」臂
        } else {
          feedback = { kind: 'success', text: `取消成功（mode=${data.mode ?? '—'}）` };
        }
      } else if (outcome.kind === 'network') {
        feedback = { kind: 'error', text: explainFailure({ ok: false, kind: 'network' }) };
      } else {
        // FR-WR-5 分类文案 + 服务端错误码/原文（红条如实可溯）
        feedback = { kind: 'error', text: `${explainFailure({ ok: false, kind: 'http', status: outcome.status, code: outcome.code, message: outcome.message })}（${outcome.code}：${outcome.message}）` };
      }
      render();
      await refresh(); // FR-WR-3 受影响区域局部刷新
    } finally {
      gate.release();
    }
  }

  function onClick(ev: Event): void {
    const target = ev.target as { closest?: (sel: string) => { dataset: Record<string, string> } | null } | null;
    const hit = target?.closest?.('[data-action]');
    if (!hit) return;
    const action = hit.dataset.action;
    if (action === 'stat') {
      const status = hit.dataset.status ?? '';
      navigate({ ...filters, status: filters.status === status ? null : status });
      return;
    }
    if (action === 'clear-filters') {
      navigate({ status: null, agent: null, range: DEFAULT_RANGE }); // 回默认筛选（近 7 天），hash 归零查询串
      return;
    }
    if (action === 'page-prev' && page > 0) { page -= 1; void refresh(); return; }
    if (action === 'page-next' && page < Math.ceil(total / PAGE_SIZE) - 1) { page += 1; void refresh(); return; }
    if (action === 'view-resume-log') { void refreshResumeLog(ds(hit.dataset, 'task-id')); return; }
    if (action === 'cancel' || action === 'resume' || action === 'crash-recovery') {
      void handleWrite(action, hit.dataset);
    }
  }

  function onChange(ev: Event): void {
    const target = ev.target as { closest?: (sel: string) => { dataset: Record<string, string> } | null; value?: string } | null;
    const hit = target?.closest?.('[data-filter]');
    if (!hit) return;
    const key = hit.dataset.filter;
    const value = target?.value ?? '';
    if (key === 'status') navigate({ ...filters, status: value.length > 0 ? value : null });
    else if (key === 'agent') navigate({ ...filters, agent: value.length > 0 ? value : null });
    else if (key === 'range') navigate({ ...filters, range: (value || '7d') as TaskFilters['range'] });
  }

  function onInput(ev: Event): void {
    const target = ev.target as { closest?: (sel: string) => { dataset: Record<string, string> } | null; value?: string } | null;
    const hit = target?.closest?.('[data-filter]');
    if (!hit || hit.dataset.filter !== 'search') return;
    search = target?.value ?? '';
    render(); // 搜索为前端本地过滤，不清 hash、不重拉
  }

  function onVisibility(ev?: Event): void {
    const t = (ev as { target?: { hidden?: boolean } } | undefined)?.target;
    const hidden = typeof t?.hidden === 'boolean' ? t.hidden : ctx.doc.hidden;
    poller.onVisibility(!hidden);
  }

  ctx.view.addEventListener('click', onClick);
  ctx.view.addEventListener('change', onChange);
  ctx.view.addEventListener('input', onInput);
  ctx.doc.addEventListener('visibilitychange', onVisibility);
  void refresh();
  poller.start();

  return {
    destroy(): void {
      ctx.view.removeEventListener('click', onClick);
      ctx.view.removeEventListener('change', onChange);
      ctx.view.removeEventListener('input', onInput);
      ctx.doc.removeEventListener('visibilitychange', onVisibility);
      poller.stop();
    },
  };
}
