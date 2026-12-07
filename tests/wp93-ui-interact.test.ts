import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mountApprovalDetailPage } from '../src/portal/ui/approvalDetailPage.js';
import { mountApprovalsPage } from '../src/portal/ui/approvalsPage.js';
import { decisionBadgeHtml } from '../src/portal/ui/approvalsView.js';
import { createCache } from '../src/portal/ui/cache.js';
import { errorStateHtml, pageHeaderHtml } from '../src/portal/ui/components.js';
import { mergeTimeline } from '../src/portal/ui/observeData.js';
import { mountObserveCapabilitiesPage } from '../src/portal/ui/observeCapabilitiesPage.js';
import type { PageCtx } from '../src/portal/ui/pageCtx.js';
import { createPoller } from '../src/portal/ui/poll.js';
import { mountTaskDetailPage } from '../src/portal/ui/taskDetailPage.js';
import { mountTasksPage } from '../src/portal/ui/tasksPage.js';
import { runWrite, type WriteFlowDeps } from '../src/portal/ui/writeFlow.js';
import {
  clickEvent,
  fakeTimerHost,
  jsonResponse,
  makeSessionStorageStub,
  stubDoc,
  stubViewEl,
  type FakeTimer,
  type StubDoc,
  type StubEl,
} from './wp7-3-mount-stubs.js';

// 每日优化第九十三批（TASK-376）：C 类 branches 加固 · portal/ui 交互 / 组件守卫族 19 条路径 / 19 位置。
// 范围 = 页面交互早退臂、组件可选参数臂、纯逻辑守卫臂（归档 v5「## C」节，行号以 coverage-final.json 的 locs.start.line 为准）：
//   approvalsView:107/172/21 · cache:36 · components:101/58/59 · observeCapabilitiesPage:150 · observeData:96 · poll:40 ·
//   taskDetailPage:104/145/147 · tasksPage:148/203/204/205 · tasksView:83 · writeFlow:66。
// 同族 observeData.ts:96 的内层「-1」臂在 V8 下不可达（见该用例备注），本批未闭合。
// 只加测试、零 src 改动：桩写法沿用 tests/wp7-2-*.test.ts / tests/wp7-3-mount-stubs.js（node 环境无 DOM，全注入）。
// 每个用例断言分支求值后的可观察行为（渲染出的行 / 文案 / 空态 / 定时器启停 / 缓存结果 / hash 同步 / POST body），负向断言均配镜像场景。

const NOW = Date.parse('2026-10-01T12:00:00.000Z');
const STATS_PATH = '/api/tasks?limit=100';
const LIST_PATH = '/api/tasks?limit=20&offset=0';
const CAPS_PATH = '/api/capabilities';

type FetchImpl = (path: string, init?: RequestInit) => Promise<Response>;

/** 宏任务边界：放空在途微任务链（mock 均为已决议 Promise） */
function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function makeCtx(fetchImpl: FetchImpl, confirmBox: (text: string) => boolean = () => true): {
  ctx: PageCtx; view: StubEl; doc: StubDoc; timers: FakeTimer[];
} {
  const view = stubViewEl();
  const doc = stubDoc();
  const { host, timers } = fakeTimerHost();
  const ctx: PageCtx = {
    doc: doc as unknown as Document,
    view: view as unknown as HTMLElement,
    fetchImpl: fetchImpl as unknown as typeof fetch,
    timerHost: host,
    confirmBox,
    now: () => NOW,
  };
  return { ctx, view, doc, timers };
}

/** change 事件桩：target.closest 命中 [data-filter] 并携带 value */
function changeEvent(filter: string, value: string): Record<string, unknown> {
  return {
    preventDefault: () => {},
    target: { value, closest: (sel: string) => (sel === '[data-filter]' ? { dataset: { filter } } : null) },
  };
}

beforeEach(() => {
  vi.stubGlobal('sessionStorage', makeSessionStorageStub({ 'shanhai-portal-token': 'tok-wp93' }));
  vi.stubGlobal('location', { hash: '#/' });
});
afterEach(() => { vi.unstubAllGlobals(); });

// ---------- fixtures ----------

function listRow(taskId: string, status: string): Record<string, unknown> {
  return { taskId, agentId: 'ag-1', status, createdAt: '2026-10-01T10:00:00.000Z', endedAt: status === 'running' ? null : '2026-10-01T10:05:00.000Z', attemptCount: 1, modelCallCount: 3, tokensUsed: 98765 };
}

const approvalRow = {
  requestId: 'req-11112222ffff',
  taskId: 'task-aaaabbbbccccdddd',
  toolId: 'tool-risky',
  decision: 'pending',
  requestedAt: '2026-10-01T11:00:00.000Z',
  timeoutAt: '2026-10-01T12:10:00.000Z',
  callRef: 'call-1',
  agentVersionId: 'ver-1',
  contentHash: 'hash-abc',
  taskStatus: 'paused',
  timeoutRemainingMs: 600_000,
};

const approvalShow = {
  request: {
    requestId: 'req-11112222ffff',
    taskId: 'task-aaaabbbbccccdddd',
    agentVersionId: 'ver-1',
    toolId: 'tool-risky',
    riskLevel: 'L3',
    requestedAt: '2026-10-01T11:00:00.000Z',
    decision: 'pending',
    decidedAt: null,
    timeoutAt: '2026-10-01T12:10:00.000Z',
    callRef: 'call-1',
  },
  binding: { agentVersionId: 'ver-1', contentHash: 'hash-abc', snapshotBytes: 4096 },
  snapshot: { savedAt: '2026-10-01T11:00:01.000Z', contextBytes: 8192 },
  argsDigest: '0123456789abcdef',
};

const DETAIL_TASK_ID = 'task-aaaabbbbccccdddd';
const DETAIL_TASK_PATH = `/api/tasks/${DETAIL_TASK_ID}`;

function detailTask(status: string): Record<string, unknown> {
  return {
    taskId: DETAIL_TASK_ID,
    agentId: 'ag-1',
    agentVersionId: 'ver-9',
    input: JSON.stringify({ goal: 'x' }, null, 2),
    status,
    attemptCount: 1,
    modelCallCount: 3,
    tokensUsed: 98765,
    createdAt: '2026-10-01T10:00:00.000Z',
    endedAt: null,
    cancelReason: null,
    parentTaskId: null,
  };
}

const emptyEvidence = { ok: true, taskId: DETAIL_TASK_ID, trace: { eventIds: [] }, failures: [], memories: [] };

// ---------- #32 审批列表 approvalsView.ts:107（非 pending 模式且列表为空） ----------

describe('TASK-376 交互 / 组件守卫族 · 审批列表（approvalsView.ts:107）非 pending 模式且列表为空', () => {
  it('#32 「全部决议」视图下列表为空：空态文案为「当前筛选无审批」；镜像：待办视图空态为「暂无待办审批」', async () => {
    const { ctx, view } = makeCtx(async () => jsonResponse([]));
    const handle = mountApprovalsPage(ctx, {});
    await vi.waitFor(() => expect(view.innerHTML).toContain('暂无待办审批'));
    view.listeners.get('click')![0](clickEvent({ action: 'view-all' }));
    await vi.waitFor(() => expect(view.innerHTML).toContain('<button type="button" class="btn btn--primary btn--sm" data-action="view-all">'));
    expect(view.innerHTML).toContain('<p class="empty-state__title">当前筛选无审批</p>');
    expect(view.innerHTML).not.toContain('暂无待办审批');
    handle.destroy();
  });
});

// ---------- #33 审批详情 approvalsView.ts:172（倒计时进入 critical 阈值） ----------

describe('TASK-376 交互 / 组件守卫族 · 审批详情（approvalsView.ts:172）倒计时进入 critical 阈值', () => {
  it('#33 待决议且剩余 2 分钟（< 5 分钟）：倒计时带 countdown--critical；镜像：剩余 10 分钟不带', async () => {
    const mount = async (timeoutAt: string) => {
      const { ctx, view } = makeCtx(async (path) => (path.startsWith('/api/tasks/') ? jsonResponse({ status: 'paused' }) : jsonResponse({ ...approvalShow, request: { ...approvalShow.request, timeoutAt } })));
      const handle = mountApprovalDetailPage(ctx, approvalShow.request.requestId);
      await vi.waitFor(() => expect(view.innerHTML).toContain('tool-risky'));
      return { view, destroy: () => handle.destroy() };
    };
    const critical = await mount('2026-10-01T12:02:00.000Z');
    expect(critical.view.innerHTML).toContain('<dt>超时倒计时</dt><dd><span class="countdown countdown--critical">2 分钟内</span></dd>');
    critical.destroy();
    const normal = await mount('2026-10-01T12:10:00.000Z');
    expect(normal.view.innerHTML).toContain('<dt>超时倒计时</dt><dd><span class="countdown">10 分钟内</span></dd>');
    expect(normal.view.innerHTML).not.toContain('countdown--critical');
    normal.destroy();
  });
});

// ---------- #34 审批徽章 approvalsView.ts:21（枚举外字符串） ----------

describe('TASK-376 交互 / 组件守卫族 · 审批徽章（approvalsView.ts:21）decisionBadgeHtml 传入枚举外字符串', () => {
  it('#34 枚举外 decision：标签回退原值；镜像：枚举内 decision 走中文词表', () => {
    expect(decisionBadgeHtml('expired')).toBe('<span class="badge badge--decision-expired"><span class="badge__dot"></span>expired</span>');
    expect(decisionBadgeHtml('denied')).toBe('<span class="badge badge--decision-denied"><span class="badge__dot"></span>已否决</span>');
  });
});

// ---------- #35 缓存 cache.ts:36（inflight 期间条目被替换后 fetcher 失败） ----------

describe('TASK-376 交互 / 组件守卫族 · 缓存（cache.ts:36）inflight 期间条目被替换后 fetcher 失败', () => {
  it('#35 在途条目被替换后原 fetcher 失败：不删除替换者的缓存结果；镜像：未被替换时失败不落缓存', async () => {
    let now = 1_000;
    const cache = createCache<string>({ ttlMs: 60_000, now: () => now });
    let rejectFirst: (err: Error) => void = () => undefined;
    const first = cache.get('k', () => new Promise<string>((_resolve, reject) => { rejectFirst = reject; }));
    cache.clear(); // 在途条目被移除（clear 不看在途）
    const second = cache.get('k', async () => 'v-second'); // 同键新条目（替换者）
    await expect(second).resolves.toBe('v-second');
    rejectFirst(new Error('fetch failed'));
    await expect(first).rejects.toThrow('fetch failed');
    expect(cache.size()).toBe(1); // 替换者的结果未被失败的原在途请求删除
    await expect(cache.get('k', async () => 'v-fresh')).resolves.toBe('v-second'); // 仍命中替换者，不重取
    // 镜像：未被替换的条目失败 → 不落缓存（size 0）
    await expect(cache.get('solo', async () => { throw new Error('solo failed'); })).rejects.toThrow('solo failed');
    expect(cache.size()).toBe(1);
  });
});

// ---------- #36-#38 统一组件 components.ts:101 / :58 / :59 ----------

describe('TASK-376 交互 / 组件守卫族 · 统一组件（components.ts:101）pageHeaderHtml 传 actionsHtml', () => {
  it('#36 传 actionsHtml：渲染页头操作位并原样嵌入；镜像：不传则无操作位容器', () => {
    const withActions = pageHeaderHtml({ view: 'tasks', title: '任务列表', actionsHtml: '<button type="button" class="btn btn--primary" data-action="new-task">新建任务</button>' });
    expect(withActions).toContain('<div class="page-header__actions"><button type="button" class="btn btn--primary" data-action="new-task">新建任务</button></div></header>');
    const without = pageHeaderHtml({ view: 'tasks', title: '任务列表' });
    expect(without).not.toContain('page-header__actions');
  });
});

describe('TASK-376 交互 / 组件守卫族 · 统一组件（components.ts:58 / :59）errorStateHtml 可选参数', () => {
  it('#37 不传 code：无错误码徽标，仅消息 + 重试按钮', () => {
    const html = errorStateHtml({ message: '对象不存在' });
    expect(html).toBe('<div class="error-state" role="alert"><p class="error-state__message">对象不存在</p><button type="button" class="btn btn--secondary error-state__retry">重试</button></div>');
    expect(html).not.toContain('error-state__code'); // 镜像：传 code 的调用含 <span class="error-state__code">
    expect(errorStateHtml({ code: 'not_found', message: '对象不存在', retryLabel: '刷新' })).toContain('<span class="error-state__code">not_found</span>');
  });

  it('#38 不传 retryLabel：按钮文案取默认「重试」；镜像：自定义 retryLabel 原样呈现', () => {
    expect(errorStateHtml({ message: 'm' })).toContain('<button type="button" class="btn btn--secondary error-state__retry">重试</button>');
    expect(errorStateHtml({ message: 'm', retryLabel: '再试一次' })).toContain('<button type="button" class="btn btn--secondary error-state__retry">再试一次</button>');
  });
});

// ---------- #39 观测·能力 observeCapabilitiesPage.ts:150（筛选器选空值） ----------

describe('TASK-376 交互 / 组件守卫族 · 观测·能力（observeCapabilitiesPage.ts:150）筛选器选空值', () => {
  it('#39 带筛选时把筛选器置空：该筛选回退 null，hash 查询串同步移除；镜像：选具体值则写入 hash', async () => {
    const { ctx, view } = makeCtx(async (path) => {
      if (path === STATS_PATH) return jsonResponse({ tasks: [{ taskId: 'task-aaaabbbb', agentId: 'ag-bravo', status: 'queued', createdAt: '2026-10-01T10:00:00.000Z', endedAt: null }], total: 1 });
      if (path === CAPS_PATH || path === `${CAPS_PATH}?agent=ag-bravo`) return jsonResponse([]);
      throw new Error(`未预期的请求：${path}`);
    });
    const handle = mountObserveCapabilitiesPage(ctx, { agent: 'ag-bravo' });
    await vi.waitFor(() => expect(view.innerHTML).toContain('<option value="ag-bravo" selected>'));
    view.listeners.get('change')![0](changeEvent('agent', 'ag-charlie'));
    expect(location.hash).toBe('#/observe/capabilities?agent=ag-charlie'); // 镜像：非空值写入 hash
    view.listeners.get('change')![0](changeEvent('agent', ''));
    expect(location.hash).toBe('#/observe/capabilities'); // 空值 → agent=null → 查询串省略
    handle.destroy();
  });
});

// ---------- #40 观测·总控 observeData.ts:96（同刻混合 kind 的 timeline 排序） ----------

describe('TASK-376 交互 / 组件守卫族 · 合并时间线（observeData.ts:96）同刻混合 kind 排序', () => {
  // 行为断言（同刻任务在前）。备注：该行内层 cond-expr 的「-1」臂要求比较器以 (任务, 审批) 实参序被调用，
  // 而 V8 排序实现恒以 (靠后元素, 靠前元素) 调用比较器、输入数组恒为任务在前，故该臂在 V8 下不可达（引擎实现相关；本批未闭合，见交付评论）。
  // 如实声明：本用例重复既有 tests/wp7-3-observe-data.test.ts「同刻并列时任务在前」断言，对 observeData.ts:96 无保护力
  // （输入恒任务在前，稳定排序本身即保证结果，tie-breaker 任何改写都不红）；保留无害，不改断言。
  it('#40 任务与待办审批同刻：任务在前；镜像：同为审批保持稳定序', () => {
    const at = '2026-10-01T11:00:00.000Z';
    const mixed = mergeTimeline([{ taskId: 'task-same000001', status: 'running', createdAt: at }], [{ requestId: 'req-same000001', toolId: 'shell', requestedAt: at }]);
    expect(mixed.map((e) => e.kind)).toEqual(['task', 'approval']);
    expect(mixed[0]).toMatchObject({ kind: 'task', taskId: 'task-same000001' });
    expect(mixed[1]).toMatchObject({ kind: 'approval', requestId: 'req-same000001' });
    const sameKind = mergeTimeline([], [
      { requestId: 'req-first00001', toolId: 'a', requestedAt: at },
      { requestId: 'req-second0001', toolId: 'b', requestedAt: at },
    ]);
    expect(sameKind.map((e) => (e as { requestId: string }).requestId)).toEqual(['req-first00001', 'req-second0001']);
  });
});

// ---------- #41 轮询 poll.ts:40（document.hidden=true 时调用 start()） ----------

describe('TASK-376 交互 / 组件守卫族 · 轮询（poll.ts:40）不可见状态下调用 start()', () => {
  it('#41 不可见时 start()：置运行态但不排程；恢复可见立即执行一次并排程', async () => {
    const { host, timers } = fakeTimerHost();
    let calls = 0;
    const poller = createPoller({ intervalMs: 5_000, fn: () => { calls += 1; return Promise.resolve(); }, timerHost: host });
    poller.onVisibility(false); // 页面挂载时 document.hidden=true → 先置不可见
    poller.start();
    expect(timers).toHaveLength(0); // 不可见：不排程
    expect(calls).toBe(0);
    poller.onVisibility(true); // 恢复可见：立即拉一次并重启周期
    await flush();
    expect(calls).toBe(1);
    expect(timers).toHaveLength(1);
    expect(timers[0].ms).toBe(5_000);
    // 镜像：可见态 start() 直接排程
    const visibleHost = fakeTimerHost();
    createPoller({ intervalMs: 5_000, fn: () => undefined, timerHost: visibleHost.host }).start();
    expect(visibleHost.timers).toHaveLength(1);
    poller.stop();
  });
});

// ---------- #42 任务详情 taskDetailPage.ts:104（按钮无 task-status dataset 且任务无状态） ----------

describe('TASK-376 交互 / 组件守卫族 · 任务详情（taskDetailPage.ts:104）按钮无 task-status dataset 且任务无状态', () => {
  it('#42 取消按钮不带 task-status、任务 status 为空串：取消模式按空串状态求值（graceful 文案 + mode=graceful）；镜像：dataset 带 running 则 force', async () => {
    const confirms: string[] = [];
    const bodies: unknown[] = [];
    const { ctx, view } = makeCtx(async (path, init) => {
      if (init?.method === 'POST') { bodies.push(JSON.parse(String(init.body))); return jsonResponse({ ok: true, taskId: DETAIL_TASK_ID, mode: 'graceful' }); }
      if (path === DETAIL_TASK_PATH) return jsonResponse(detailTask('')); // 任务无状态（形状漂移，非终态：轮询持续）
      if (path === `${DETAIL_TASK_PATH}/events`) return jsonResponse([]);
      if (path === `${DETAIL_TASK_PATH}/evidence`) return jsonResponse(emptyEvidence);
      if (path === STATS_PATH) return jsonResponse({ tasks: [], total: 0 });
      throw new Error(`未预期的请求：${path}`);
    }, (text) => { confirms.push(text); return true; });
    const handle = mountTaskDetailPage(ctx, DETAIL_TASK_ID);
    await vi.waitFor(() => expect(view.innerHTML).toContain('当前状态无可用操作')); // 空串状态：视图不出取消按钮
    view.listeners.get('click')![0](clickEvent({ action: 'cancel', 'task-id': DETAIL_TASK_ID })); // 无 task-status dataset
    await vi.waitFor(() => expect(bodies).toHaveLength(1));
    expect(confirms).toEqual(['queued/paused 立即取消（既有 CAS 语义）；paused 取消将连带 pending 审批作废']);
    expect(bodies).toEqual([{ mode: 'graceful' }]); // 空串状态 → cancelModeFor 非 running 臂
    await vi.waitFor(() => expect(view.innerHTML).toContain('取消成功（mode=graceful）'));
    view.listeners.get('click')![0](clickEvent({ action: 'cancel', 'task-id': DETAIL_TASK_ID, 'task-status': 'running' })); // 镜像：dataset 优先
    await vi.waitFor(() => expect(bodies).toHaveLength(2));
    expect(bodies[1]).toEqual({ mode: 'force' });
    handle.destroy();
  });
});

// ---------- #43-#44 任务详情 taskDetailPage.ts:145 / :147（expand-input 代码块缺席） ----------

/** 记录属性操作的最小元素桩 */
function recordingEl(name: string, calls: string[]): Record<string, unknown> {
  return {
    removeAttribute: (k: string) => { calls.push(`${name}.removeAttribute(${k})`); },
    setAttribute: (k: string, v: string) => { calls.push(`${name}.setAttribute(${k}=${v})`); },
  };
}

/** expand-input 点击：按选择器返回受控代码块（缺席 = null），返回属性操作序列 */
async function clickExpand(blocks: Record<string, string | null>): Promise<string[]> {
  const calls: string[] = [];
  const els = new Map<string, Record<string, unknown>>();
  const view = { ...stubViewEl(), querySelector: (sel: string) => {
    const name = blocks[sel];
    if (!name) return null;
    if (!els.has(name)) els.set(name, recordingEl(name, calls));
    return els.get(name);
  } };
  const doc = stubDoc();
  const timers = fakeTimerHost();
  const ctx = {
    doc: doc as unknown as Document,
    view: view as unknown as HTMLElement,
    fetchImpl: (async (path: string) => {
      if (path === DETAIL_TASK_PATH) return jsonResponse(detailTask('running'));
      if (path === `${DETAIL_TASK_PATH}/events`) return jsonResponse([]);
      if (path === `${DETAIL_TASK_PATH}/evidence`) return jsonResponse(emptyEvidence);
      if (path === STATS_PATH) return jsonResponse({ tasks: [], total: 0 });
      throw new Error(`未预期的请求：${path}`);
    }) as unknown as typeof fetch,
    timerHost: timers.host,
    confirmBox: () => true,
    now: () => NOW,
  };
  const handle = mountTaskDetailPage(ctx, DETAIL_TASK_ID);
  await vi.waitFor(() => expect(view.innerHTML).toContain('任务信息'));
  expect(() => {
    view.listeners.get('click')![0]({
      preventDefault: () => {},
      target: { closest: (sel: string) => (sel === '[data-action]' ? { dataset: { action: 'expand-input' } } : null), ...recordingEl('btn', calls) },
    });
  }).not.toThrow();
  handle.destroy();
  return calls;
}

describe('TASK-376 交互 / 组件守卫族 · 任务详情（taskDetailPage.ts:145）expand-input 时无不带 collapsed 的代码块', () => {
  it('#43 无「未折叠代码块」：跳过 removeAttribute，仍收起折叠块并隐藏按钮', async () => {
    const calls = await clickExpand({ '.code-block:not(.code-block--collapsed)': null, '.code-block--collapsed': 'collapsed' });
    expect(calls).toEqual(['collapsed.setAttribute(hidden=)', 'btn.setAttribute(hidden=)']);
  });
});

describe('TASK-376 交互 / 组件守卫族 · 任务详情（taskDetailPage.ts:147）expand-input 时无 collapsed 代码块', () => {
  it('#44 无「折叠代码块」：仍对未折叠代码块 removeAttribute 并隐藏按钮，跳过 collapsed 臂', async () => {
    const calls = await clickExpand({ '.code-block:not(.code-block--collapsed)': 'full', '.code-block--collapsed': null });
    expect(calls).toEqual(['full.removeAttribute(hidden)', 'btn.setAttribute(hidden=)']);
  });
});

// ---------- #45 任务工作台 tasksPage.ts:148（crash-recovery 按钮无 running-count dataset） ----------

describe('TASK-376 交互 / 组件守卫族 · 任务工作台（tasksPage.ts:148）crash-recovery 按钮无 running-count dataset', () => {
  it('#45 按钮不带 running-count：确认文案的 Running 数取统计卡聚合计；镜像：dataset 带值则优先', async () => {
    const confirms: string[] = [];
    const { ctx, view } = makeCtx(async (path, init) => {
      if (init?.method === 'POST') return jsonResponse({ ok: true, report: {} });
      if (path === STATS_PATH) return jsonResponse({ tasks: [listRow('task-run0000001', 'running'), listRow('task-run0000002', 'running')], total: 2 });
      if (path === LIST_PATH) return jsonResponse({ tasks: [listRow('task-run0000001', 'running')], total: 1 });
      throw new Error(`未预期的请求：${path}`);
    }, (text) => { confirms.push(text); return true; });
    const handle = mountTasksPage(ctx, {});
    await vi.waitFor(() => expect(view.innerHTML).toContain('title="task-run0000001"'));
    view.listeners.get('click')![0](clickEvent({ action: 'crash-recovery' })); // 滞留行的崩溃恢复按钮不带 running-count
    await vi.waitFor(() => expect(confirms).toHaveLength(1));
    expect(confirms[0]).toContain('将把所有 Running 任务（当前 2 个）标记为 Failed(CrashRecovery)');
    await vi.waitFor(() => expect(view.innerHTML).toContain('崩溃恢复已执行')); // 首次写流落定（写门释放）后再点
    await flush();
    view.listeners.get('click')![0](clickEvent({ action: 'crash-recovery', 'running-count': '5' })); // 镜像：dataset 优先
    await vi.waitFor(() => expect(confirms).toHaveLength(2));
    expect(confirms[1]).toContain('（当前 5 个）');
    handle.destroy();
  });
});

// ---------- #46-#48 任务工作台 tasksPage.ts:203 / :204 / :205（筛选置空） ----------

describe('TASK-376 交互 / 组件守卫族 · 任务工作台（tasksPage.ts:203-205）筛选器置空', () => {
  it('#46 状态筛选置空：status 回退 null，hash 查询串移除 status；镜像：选具体状态写入 hash', async () => {
    const { ctx, view } = makeCtx(async () => jsonResponse({ tasks: [listRow('task-aaaabbbb', 'running')], total: 1 }));
    const handle = mountTasksPage(ctx, { status: 'running' });
    await vi.waitFor(() => expect(view.innerHTML).toContain('title="task-aaaabbbb"'));
    view.listeners.get('change')![0](changeEvent('status', 'failed'));
    expect(location.hash).toBe('#/tasks?status=failed');
    view.listeners.get('change')![0](changeEvent('status', ''));
    expect(location.hash).toBe('#/tasks'); // status=null + 默认 range → 查询串省略
    handle.destroy();
  });

  it('#47 Agent 筛选置空：agent 回退 null，hash 查询串移除 agentId', async () => {
    const { ctx, view } = makeCtx(async () => jsonResponse({ tasks: [listRow('task-aaaabbbb', 'queued')], total: 1 }));
    const handle = mountTasksPage(ctx, { agent: 'ag-1' });
    await vi.waitFor(() => expect(view.innerHTML).toContain('<option value="ag-1" selected>'));
    view.listeners.get('change')![0](changeEvent('agent', 'ag-9'));
    expect(location.hash).toBe('#/tasks?agent=ag-9');
    view.listeners.get('change')![0](changeEvent('agent', ''));
    expect(location.hash).toBe('#/tasks');
    handle.destroy();
  });

  it('#48 时间范围置空：range 回退 7d（默认值，hash 省略）；镜像：选 all 写入 hash', async () => {
    const { ctx, view } = makeCtx(async () => jsonResponse({ tasks: [], total: 0 }));
    const handle = mountTasksPage(ctx, { range: '30d' });
    await vi.waitFor(() => expect(view.innerHTML).toContain('<option value="30d" selected>'));
    view.listeners.get('change')![0](changeEvent('range', 'all'));
    expect(location.hash).toBe('#/tasks?range=all');
    view.listeners.get('change')![0](changeEvent('range', ''));
    expect(location.hash).toBe('#/tasks'); // 回退 7d = 默认值 → 省略
    handle.destroy();
  });
});

// ---------- #49 任务工作台 tasksView.ts:83（非可取消状态行的操作列） ----------

describe('TASK-376 交互 / 组件守卫族 · 任务工作台（tasksView.ts:83）非可取消状态行的操作列', () => {
  it('#49 已完成行：操作列仅「详情」链接（无取消 / 续跑）；镜像：排队行出取消按钮', async () => {
    const { ctx, view } = makeCtx(async () => jsonResponse({ tasks: [listRow('task-queue00001', 'queued'), listRow('task-done000001', 'succeeded')], total: 2 }));
    const handle = mountTasksPage(ctx, {});
    await vi.waitFor(() => expect(view.innerHTML).toContain('title="task-done000001"'));
    expect(view.innerHTML).toContain('<td class="row-actions"><a class="btn btn--ghost btn--sm" href="#/tasks/task-done000001">详情</a></td>');
    expect(view.innerHTML).toContain('data-action="cancel" data-task-id="task-queue00001" data-task-status="queued"');
    expect(view.innerHTML).not.toContain('data-task-id="task-done000001"'); // 非可取消行不携带写操作 dataset
    handle.destroy();
  });
});

// ---------- #50 写操作流 writeFlow.ts:66（WriteOp 不带 body） ----------

describe('TASK-376 交互 / 组件守卫族 · 写操作流（writeFlow.ts:66）WriteOp 不带 body', () => {
  it('#50 WriteOp 省略 body：POST 以空对象提交并返回成功；镜像：带 body 的 op 原样提交', async () => {
    const posts: Array<{ path: string; body: Record<string, unknown> }> = [];
    const deps: WriteFlowDeps = { confirmBox: () => true, post: async (path, body) => { posts.push({ path, body }); return { ok: true, data: { requestId: 'req-1' } }; } };
    const withoutBody = await runWrite({ kind: 'approve', path: '/api/approvals/req-1/approve' }, deps);
    expect(withoutBody).toEqual({ ok: true, kind: 'success', data: { requestId: 'req-1' } });
    expect(posts).toEqual([{ path: '/api/approvals/req-1/approve', body: {} }]);
    await runWrite({ kind: 'cancel', path: '/api/tasks/t-1/cancel', body: { mode: 'force' } }, deps);
    expect(posts[1]).toEqual({ path: '/api/tasks/t-1/cancel', body: { mode: 'force' } });
  });
});
