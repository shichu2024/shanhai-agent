import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PageCtx } from '../src/portal/ui/pageCtx.js';
import { mountTaskDetailPage } from '../src/portal/ui/taskDetailPage.js';
import { mountTasksPage } from '../src/portal/ui/tasksPage.js';

// TASK-375 产品缺陷修复：portal/ui 任务接口「HTTP 200 + 空体 / 形状异常应答」的空值解引用崩溃。
// 修前行为（红因）：列表 / 统计 / 子任务应答为 null 时 `(data as {...}).tasks` 抛 TypeError → Unhandled Rejection；
// 任务详情应答为 null / [] / 缺 taskId 的对象时回退 `{}` 进视图，`shortId(undefined)` 抛 TypeError，
// 页面永久停留「加载中」。
// 修复口径（决策官裁决）：列表 / 统计 / 子任务 → 回退空态；任务详情 → 走页面既有错误态（error-state + role="alert"）。
// 本文件自包含（node 环境无 DOM：view / doc / timerHost 全注入桩），不抽共享 helper。
// 所有用例断言可观察渲染结果；全量运行不得出现 Unhandled Rejection / Error。

const NOW = Date.parse('2026-10-01T12:00:00.000Z');
const TASKS_PATH = '/api/tasks?limit=100'; // 统计源（limit=100）与子任务扫描源同路径
const LIST_PATH = '/api/tasks?limit=20&offset=0';

type FetchImpl = (path: string, init?: RequestInit) => Promise<Response>;

interface FakeTimer {
  id: number;
  fn: () => void;
}

interface Harness {
  ctx: PageCtx;
  view: { innerHTML: string };
  timers: FakeTimer[];
  reads: string[];
}

function makeCtx(routes: Record<string, () => unknown>): Harness {
  const view = { innerHTML: '', addEventListener(): void {}, removeEventListener(): void {} };
  const doc = { hidden: false, addEventListener(): void {}, removeEventListener(): void {} };
  const timers: FakeTimer[] = [];
  const reads: string[] = [];
  let seq = 0;
  const drop = (id: number): void => {
    const i = timers.findIndex((t) => t.id === id);
    if (i >= 0) timers.splice(i, 1);
  };
  const ctx: PageCtx = {
    doc: doc as unknown as Document,
    view: view as unknown as HTMLElement,
    fetchImpl: (async (path: string) => {
      reads.push(path);
      const route = routes[path];
      if (!route) throw new Error(`未预期的请求：${path}`);
      return { ok: true, status: 200, json: async () => route() } as unknown as Response;
    }) as unknown as typeof fetch,
    timerHost: {
      set: (fn: () => void) => {
        seq += 1;
        const id = seq;
        timers.push({ id, fn: () => { drop(id); fn(); } }); // 触发即出队（真实定时器语义）
        return id;
      },
      clear: drop,
    },
    confirmBox: () => true,
    now: () => NOW,
  };
  return { ctx, view, timers, reads };
}

function taskRow(agentId: string): Record<string, unknown> {
  return { taskId: `t-${agentId}`, agentId, status: 'queued', createdAt: '2026-10-01T10:00:00.000Z', endedAt: null, attemptCount: 0, modelCallCount: 0, tokensUsed: 0 };
}

beforeEach(() => {
  vi.stubGlobal('sessionStorage', { getItem: () => 'tok-t375' });
});
afterEach(() => { vi.unstubAllGlobals(); });

// ---------- 范围 1：任务工作台 列表 + 统计 200 + 空体（tasksPage.ts asRows） ----------

const ZERO_STATUSES = ['created', 'queued', 'running', 'paused', 'succeeded', 'failed', 'cancelled'];

function expectTasksEmptyState(html: string): void {
  expect(html).toContain('当前筛选无任务'); // 空态卡片替代列表表格（无「任务列表（…）」标题）
  for (const status of ZERO_STATUSES) {
    expect(html).toMatch(new RegExp(`data-status="${status}"[^>]*><span class="stat-card__value">0</span>`));
  }
  expect(html).toContain('<div class="stat-card stat-card--total"><span class="stat-card__value">0</span>');
  expect(html).not.toContain('stat-card--active');
  expect(html).not.toContain('<tbody>');
  expect(html).not.toContain('role="alert"');
}

describe('TASK-375 空体守卫 · 任务工作台（tasksPage.ts）列表 / 统计应答形状', () => {
  it('#1 统计 + 列表应答均为 null：列表空态、统计全 0、无 alert、轮询照常', async () => {
    const h = makeCtx({ [TASKS_PATH]: () => null, [LIST_PATH]: () => null });
    const handle = mountTasksPage(h.ctx, {});
    await vi.waitFor(() => expect(h.view.innerHTML).toContain('当前筛选无任务'));
    expectTasksEmptyState(h.view.innerHTML);
    expect(h.timers).toHaveLength(1); // 非 401：轮询未停
    h.timers[0].fn(); // 第二轮轮询同口径降级
    await vi.waitFor(() => expect(h.reads).toHaveLength(4));
    await vi.waitFor(() => expect(h.timers).toHaveLength(1)); // 本轮落定后下一周期已排（轮询未停）
    expectTasksEmptyState(h.view.innerHTML);
    handle.destroy();
  });

  it('#1b 统计 + 列表应答为非对象（JSON 字符串）：与 null 同口径降级', async () => {
    const h = makeCtx({ [TASKS_PATH]: () => 'oops', [LIST_PATH]: () => 'oops' });
    const handle = mountTasksPage(h.ctx, {});
    await vi.waitFor(() => expect(h.view.innerHTML).toContain('当前筛选无任务'));
    expectTasksEmptyState(h.view.innerHTML);
    expect(h.timers).toHaveLength(1);
    handle.destroy();
  });

  it('#1c 统计应答 null、列表应答合规：列表照常渲染，统计归零', async () => {
    const h = makeCtx({ [TASKS_PATH]: () => null, [LIST_PATH]: () => ({ tasks: [taskRow('ag-bravo')], total: 1 }) });
    const handle = mountTasksPage(h.ctx, {});
    await vi.waitFor(() => expect(h.view.innerHTML).toContain('href="#/tasks/t-ag-bravo"'));
    expect(h.view.innerHTML).toContain('任务列表（第 1 页 / 共 1 条）');
    for (const status of ZERO_STATUSES) {
      expect(h.view.innerHTML).toMatch(new RegExp(`data-status="${status}"[^>]*><span class="stat-card__value">0</span>`));
    }
    expect(h.view.innerHTML).not.toContain('role="alert"');
    handle.destroy();
  });
});

// ---------- 范围 2-5：任务详情 200 + 形状异常应答（taskDetailPage.ts） ----------

const TD_TASK_ID = 'task-aaaabbbbccccdddd';
const TD_TASK_PATH = `/api/tasks/${TD_TASK_ID}`;
const TD_EVENTS_PATH = `${TD_TASK_PATH}/events`;
const TD_EVIDENCE_PATH = `${TD_TASK_PATH}/evidence`;

const tdTask = {
  taskId: TD_TASK_ID,
  agentId: 'ag-1',
  agentVersionId: 'ver-9',
  input: '{"goal":"x"}',
  status: 'running', // 非终态：轮询持续
  attemptCount: 1,
  modelCallCount: 3,
  tokensUsed: 98765,
  createdAt: '2026-10-01T10:00:00.000Z',
  startedAt: '2026-10-01T10:00:05.000Z',
  endedAt: null,
  traceFile: 'trace.jsonl',
  parentTaskId: null,
};

const tdEvent = { eventId: 'evt-11112222', eventType: 'task_created', timestamp: '2026-10-01T10:00:00.000Z', callNo: 0, callKind: null, attemptNo: 1 };
const tdEvidence = { ok: true, taskId: TD_TASK_ID, trace: { eventIds: ['evt-11112222'] }, failures: [], memories: [] };
const tdChild = { taskId: 'task-child0001', status: 'queued', agentId: 'ag-1', createdAt: '2026-10-01T10:00:00.000Z', endedAt: null, parentTaskId: TD_TASK_ID };

/** 详情读面按序换应答（首轮形状异常、后续合规）；其余三读面恒合规 */
function detailRoutes(taskBodies: unknown[]): Record<string, () => unknown> {
  let round = 0;
  return {
    [TD_TASK_PATH]: () => {
      const body = taskBodies[Math.min(round, taskBodies.length - 1)];
      round += 1;
      return body;
    },
    [TD_EVENTS_PATH]: () => [tdEvent],
    [TD_EVIDENCE_PATH]: () => tdEvidence,
    [TASKS_PATH]: () => ({ tasks: [tdChild], total: 1 }),
  };
}

function expectDetailErrorState(html: string): void {
  expect(html).toContain('role="alert"');
  expect(html).toContain('error-state__message');
  expect(html).toContain(TD_TASK_ID);
  expect(html).toContain('href="#/tasks"'); // 与 404 错误态同形态：返回任务列表入口
  expect(html).not.toContain('加载中');
  expect(html).not.toContain(`data-id="${TD_TASK_ID}"`); // 不渲染空详情页
}

describe('TASK-375 空体守卫 · 任务详情（taskDetailPage.ts）任务读面应答形状', () => {
  it.each([
    ['#2', 'null', null],
    ['#3', '数组 []', []],
    ['#4', '对象缺 taskId（{}）', {}],
    ['#4b', '非对象（JSON 字符串）', 'oops'],
  ])('%s 任务详情应答 200 + %s：错误态，非「加载中」', async (_no, _label, body) => {
    const h = makeCtx(detailRoutes([body]));
    const handle = mountTaskDetailPage(h.ctx, TD_TASK_ID);
    await vi.waitFor(() => expect(h.view.innerHTML).toContain('role="alert"'));
    expectDetailErrorState(h.view.innerHTML);
    handle.destroy();
  });

  it('#2b 错误态后轮询拿到合规应答：恢复详情渲染，错误态消除', async () => {
    const h = makeCtx(detailRoutes([null, tdTask]));
    const handle = mountTaskDetailPage(h.ctx, TD_TASK_ID);
    await vi.waitFor(() => expect(h.view.innerHTML).toContain('role="alert"'));
    expect(h.timers).toHaveLength(1); // 错误态不停轮询
    h.timers[0].fn();
    await vi.waitFor(() => expect(h.view.innerHTML).toContain(`data-id="${TD_TASK_ID}"`));
    expect(h.view.innerHTML).not.toContain('role="alert"');
    expect(h.view.innerHTML).not.toContain('加载中');
    handle.destroy();
  });

  it.each([
    ['#5', 'null', null],
    ['#5b', '非对象（JSON 字符串）', 'oops'],
  ])('%s 子任务应答 200 + %s（详情 / 事件 / 证据合规）：详情照常渲染，「无关联任务」，无崩溃', async (_no, _label, body) => {
    const routes = detailRoutes([tdTask]);
    routes[TASKS_PATH] = () => body;
    const h = makeCtx(routes);
    const handle = mountTaskDetailPage(h.ctx, TD_TASK_ID);
    await vi.waitFor(() => expect(h.view.innerHTML).toContain(`data-id="${TD_TASK_ID}"`));
    expect(h.reads).toHaveLength(4); // 四读面各一次：子任务接口成功（非失败停留）
    expect(h.view.innerHTML).toContain('无关联任务');
    expect(h.view.innerHTML).not.toContain('task-child0001');
    expect(h.view.innerHTML).toContain('task_created'); // 事件流照常
    expect(h.view.innerHTML).toContain(`task:${TD_TASK_ID}`); // 证据区照常
    expect(h.view.innerHTML).not.toContain('role="alert"');
    expect(h.timers).toHaveLength(1);
    handle.destroy();
  });
});

// ---------- 范围 6：回归——各接口正常应答下页面渲染与修前一致 ----------

describe('TASK-375 空体守卫 · 回归：正常应答下的渲染', () => {
  it('#6a 任务工作台正常应答：行 / 统计 / 标题总数照常', async () => {
    const h = makeCtx({
      [TASKS_PATH]: () => ({ tasks: [taskRow('ag-bravo'), taskRow('ag-charlie')], total: 2 }),
      [LIST_PATH]: () => ({ tasks: [taskRow('ag-bravo'), taskRow('ag-charlie')], total: 2 }),
    });
    const handle = mountTasksPage(h.ctx, {});
    await vi.waitFor(() => expect(h.view.innerHTML).toContain('任务列表（第 1 页 / 共 2 条）'));
    expect(h.view.innerHTML).toContain('href="#/tasks/t-ag-bravo"');
    expect(h.view.innerHTML).toContain('href="#/tasks/t-ag-charlie"');
    expect(h.view.innerHTML).toMatch(/data-status="queued"[^>]*><span class="stat-card__value">2<\/span>/);
    expect(h.view.innerHTML).toContain('<div class="stat-card stat-card--total"><span class="stat-card__value">2</span>');
    expect(h.view.innerHTML).not.toContain('当前筛选无任务');
    expect(h.view.innerHTML).not.toContain('role="alert"');
    handle.destroy();
  });

  it('#6b 任务详情正常应答：头部 / 事件 / 证据 / 子任务照常', async () => {
    const h = makeCtx(detailRoutes([tdTask]));
    const handle = mountTaskDetailPage(h.ctx, TD_TASK_ID);
    await vi.waitFor(() => expect(h.view.innerHTML).toContain(`data-id="${TD_TASK_ID}"`));
    expect(h.reads).toHaveLength(4);
    expect(h.view.innerHTML).toContain('任务信息');
    expect(h.view.innerHTML).toContain('task_created');
    expect(h.view.innerHTML).toContain(`task:${TD_TASK_ID}`);
    expect(h.view.innerHTML).toContain('子任务（1，基于最近 100 条前端聚合）');
    expect(h.view.innerHTML).toContain('task-child0001');
    expect(h.view.innerHTML).not.toContain('无关联任务');
    expect(h.view.innerHTML).not.toContain('role="alert"');
    handle.destroy();
  });
});
