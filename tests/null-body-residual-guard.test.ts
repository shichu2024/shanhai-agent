import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PageCtx } from '../src/portal/ui/pageCtx.js';
import { mountTaskDetailPage } from '../src/portal/ui/taskDetailPage.js';
import { mountTasksPage } from '../src/portal/ui/tasksPage.js';

// TASK-397 产品缺陷修复：portal/ui 任务页空值 / 形状守卫残留收口（TASK-375 范围外残留）。
// 修前行为（红因）——接口 200 + 异常应答时的空值解引用：
//   ① 续跑日志应答 null：`refreshResumeLog` 读 `logFile` / `content` 抛 TypeError（调用点 void → Unhandled Rejection）；
//   ② 取消 / 续跑应答 null：`handleWrite` 读 `data.taskId` / `data.mode` 抛 TypeError（只有 finally 无 catch：
//      点击后无任何反馈、不触发局部刷新）；续跑应答缺 taskId 落到「取消成功」臂；
//   ③ 子任务应答 `{tasks:[null]}` / 事件应答 `[null]`：读面读 `status` / `eventType` 抛 TypeError，页面永久「加载中」；
//   ④ 任务应答仅 `{taskId}`：过 TASK-375 浅校验后崩在视图（`collapseInput` 读 `split`）。
// 修复口径（决策官裁决）：续跑日志 → 「读取失败」降级；写应答 → 仍报成功、缺省展示；续跑缺 taskId → 不建日志入口并如实告知；
// 子任务 / 事件数组元素级过滤；任务读面按视图必填字段补形状校验（缺则按形状异常处理）。
// 本文件自包含（node 环境无 DOM：view / doc / timerHost 全注入桩），不抽共享 helper；既有测试文件一字不改。
// 所有用例断言可观察渲染结果；每个用例结束后断言本进程无 Unhandled Rejection。

const NOW = Date.parse('2026-10-01T12:00:00.000Z');
const TASKS_PATH = '/api/tasks?limit=100'; // 统计源（limit=100）与子任务扫描源同路径
const LIST_PATH = '/api/tasks?limit=20&offset=0';
const TASK_ID = 'task-aaaabbbbccccdddd';
const TASK_PATH = `/api/tasks/${TASK_ID}`;
const EVENTS_PATH = `${TASK_PATH}/events`;
const EVIDENCE_PATH = `${TASK_PATH}/evidence`;
const CANCEL_PATH = `${TASK_PATH}/cancel`;
const RESUME_PATH = `${TASK_PATH}/resume`;
const RESUME_LOG_PATH = `${TASK_PATH}/resume-log`;
const CRASH_RECOVERY_PATH = '/api/portal/crash-recovery';

const RESUME_LOG_SHAPE_TEXT = '续跑日志读取失败：应答格式异常';
const RESUME_NO_TASK_ID_TEXT = '续跑请求已受理，但应答未含任务 ID';

const SPAWNED = { ok: true, taskId: TASK_ID, spawned: true, resumedBy: 'manual-resume', pid: 7, logFile: 'd/r.log' };
const SPAWNED_NOTE = '已 spawn 续跑子进程（resumedBy=manual-resume；日志 r.log）';

type Responder = (path: string, init?: RequestInit) => unknown;

interface FakeTimer {
  id: number;
  fn: () => void;
}

interface Harness {
  ctx: PageCtx;
  view: { innerHTML: string };
  timers: FakeTimer[];
  reads: string[];
  posts: string[];
  confirms: string[];
  get(path: string): number;
  click(dataset: Record<string, string>): void;
}

const unhandled: unknown[] = [];
function recordUnhandled(reason: unknown): void {
  unhandled.push(reason);
}

function makeCtx(respond: Responder): Harness {
  const listeners = new Map<string, Array<(ev?: unknown) => void>>();
  const view = {
    innerHTML: '',
    addEventListener(type: string, fn: (ev?: unknown) => void): void { listeners.set(type, [...(listeners.get(type) ?? []), fn]); },
    removeEventListener(): void {},
  };
  const doc = { hidden: false, addEventListener(): void {}, removeEventListener(): void {} };
  const timers: FakeTimer[] = [];
  const reads: string[] = [];
  const posts: string[] = [];
  const confirms: string[] = [];
  let seq = 0;
  const drop = (id: number): void => {
    const i = timers.findIndex((t) => t.id === id);
    if (i >= 0) timers.splice(i, 1);
  };
  const ctx: PageCtx = {
    doc: doc as unknown as Document,
    view: view as unknown as HTMLElement,
    fetchImpl: (async (path: string, init?: RequestInit) => {
      if (init?.method === 'POST') posts.push(path);
      else reads.push(path);
      const out = respond(path, init);
      return { ok: true, status: 200, json: async () => out } as unknown as Response; // 200 + 任意形状应答桩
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
    confirmBox: (text: string) => {
      confirms.push(text);
      return true;
    },
    now: () => NOW,
  };
  return {
    ctx,
    view,
    timers,
    reads,
    posts,
    confirms,
    get: (path: string) => reads.filter((r) => r === path).length,
    click(dataset: Record<string, string>): void {
      listeners.get('click')![0]({ target: { closest: (sel: string) => (sel === '[data-action]' ? { dataset } : null) } });
    },
  };
}

beforeEach(() => {
  vi.stubGlobal('sessionStorage', { getItem: () => 'tok-t397' });
  unhandled.length = 0;
  process.on('unhandledRejection', recordUnhandled);
});
afterEach(() => {
  process.off('unhandledRejection', recordUnhandled);
  vi.unstubAllGlobals();
  expect(unhandled, '用例期间出现 Unhandled Rejection').toEqual([]);
});

// ---------- fixtures（服务端实测形状：api.ts / db.ts task_record） ----------

function listRow(status: string): Record<string, unknown> {
  return { taskId: TASK_ID, agentId: 'ag-1', status, createdAt: '2026-10-01T10:00:00.000Z', endedAt: null, attemptCount: 1, modelCallCount: 3, tokensUsed: 98765 };
}

function detailTask(): Record<string, unknown> {
  return {
    taskId: TASK_ID,
    agentId: 'ag-1',
    agentVersionId: 'ver-9',
    input: '{"goal":"x"}',
    status: 'paused', // 非终态：轮询持续
    attemptCount: 1,
    modelCallCount: 3,
    tokensUsed: 98765,
    createdAt: '2026-10-01T10:00:00.000Z',
    endedAt: null,
    cancelReason: null,
    parentTaskId: null,
  };
}

const TD_EVENT = { eventId: 'evt-11112222', eventType: 'task_created', timestamp: '2026-10-01T10:00:00.000Z', callNo: 0, callKind: null, attemptNo: 1 };

function tdChild(taskId: string, status = 'queued'): Record<string, unknown> {
  return { taskId, status, agentId: 'ag-1', createdAt: '2026-10-01T10:00:00.000Z', endedAt: null, parentTaskId: TASK_ID };
}

/** 任务工作台：两读面固定应答（一行 paused 任务）+ 自定义写应答 / 续跑日志应答 */
function listRoutes(write: unknown, log: unknown): Responder {
  return (path, init) => {
    if (init?.method === 'POST') return write;
    if (path === RESUME_LOG_PATH) return log;
    if (path === TASKS_PATH || path === LIST_PATH) return { tasks: [listRow('paused')], total: 1 };
    throw new Error(`未预期的请求：${path}`);
  };
}

interface DetailRound {
  task?: unknown;
  events?: unknown;
  children?: unknown;
}

/**
 * 任务详情：写应答 / 续跑日志应答固定；读面按轮次覆盖（缺省合规）。
 * 任务读面在每轮四读面中最先被请求，故以它计轮次；末轮之后保持末项。
 */
function detailRoutes(write: unknown, log: unknown, perRound: DetailRound[] = []): Responder {
  let round = 0;
  const current = (): DetailRound => perRound[Math.min(round - 1, perRound.length - 1)] ?? {};
  return (path, init) => {
    if (init?.method === 'POST') return write;
    if (path === RESUME_LOG_PATH) return log;
    if (path === TASK_PATH) {
      const bodies = perRound.map((r) => r.task);
      const body = bodies[Math.min(round, bodies.length - 1)] ?? detailTask();
      round += 1;
      return body;
    }
    if (path === EVENTS_PATH) return current().events ?? [];
    if (path === EVIDENCE_PATH) return { ok: true, taskId: TASK_ID, trace: { eventIds: [] }, failures: [], memories: [] };
    if (path === TASKS_PATH) return current().children ?? { tasks: [], total: 0 };
    throw new Error(`未预期的请求：${path}`);
  };
}

const SUCCESS_FEEDBACK = /class="feedback feedback--success" role="status"/;

/** 等第 n 轮四读面落定并完成渲染，且下一周期已排（轮询未停） */
async function waitForRound(h: Harness, round: number): Promise<void> {
  await vi.waitFor(() => expect(h.reads).toHaveLength(4 * round));
  await new Promise((resolve) => setTimeout(resolve, 0)); // 各读面 json() 落定后本轮渲染完成
  await vi.waitFor(() => expect(h.timers).toHaveLength(1));
}

/**
 * 续跑 → 等「查看续跑日志」入口出现 → 点击读取。
 * 工作台按被点元素的 data-task-id 定位日志接口，详情页按反馈条 logUrl，故两处都带上 task-id。
 */
async function readResumeLog(h: Harness): Promise<void> {
  h.click({ action: 'resume', 'task-id': TASK_ID });
  await vi.waitFor(() => expect(h.view.innerHTML).toContain('查看续跑日志'));
  h.click({ action: 'view-resume-log', 'task-id': TASK_ID });
}

// ---------- 范围 1 / 3 / 4 / 9：任务工作台（tasksPage.ts） ----------

describe('TASK-397 残留收口 · 任务工作台（tasksPage.ts）', () => {
  it.each([
    ['#1', 'null', null],
    ['#1b', '非对象（JSON 字符串）', 'oops'],
    ['#1c', '数组', []],
  ])('%s 续跑日志 200 + %s：「读取失败」降级文案，不渲染空日志冒充成功', async (_no, _label, body) => {
    const h = makeCtx(listRoutes(SPAWNED, body));
    const handle = mountTasksPage(h.ctx, {});
    await vi.waitFor(() => expect(h.view.innerHTML).toContain(`title="${TASK_ID}"`));
    await readResumeLog(h);
    await vi.waitFor(() => expect(h.view.innerHTML).toContain(`<div class="resume-log">${RESUME_LOG_SHAPE_TEXT}</div>`));
    expect(h.get(RESUME_LOG_PATH)).toBe(1);
    expect(h.view.innerHTML).not.toContain('续跑日志（'); // 不把异常应答展示成一份空日志
    expect(h.view.innerHTML).not.toContain('undefined');
    handle.destroy();
  });

  it('#3 取消 200 + null：成功反馈（mode 缺省）、局部刷新照常、写门释放', async () => {
    const h = makeCtx(listRoutes(null, SPAWNED));
    const handle = mountTasksPage(h.ctx, {});
    await vi.waitFor(() => expect(h.view.innerHTML).toContain(`title="${TASK_ID}"`));
    await vi.waitFor(() => expect(h.reads).toHaveLength(2));
    const click = (): void => h.click({ action: 'cancel', 'task-id': TASK_ID, 'task-status': 'paused' });
    click();
    await vi.waitFor(() => expect(h.view.innerHTML).toContain('取消成功（mode=—）'));
    expect(h.view.innerHTML).toMatch(SUCCESS_FEEDBACK);
    expect(h.view.innerHTML).not.toContain('role="alert"');
    expect(h.posts).toEqual([CANCEL_PATH]);
    await vi.waitFor(() => expect(h.reads).toHaveLength(4)); // 受影响区域局部刷新（统计 + 列表）
    click(); // 写门已由 finally 释放：第二次点击照常发起
    await vi.waitFor(() => expect(h.posts).toHaveLength(2));
    handle.destroy();
  });

  it('#3b 取消 200 + 非对象（JSON 字符串）：与 null 同口径', async () => {
    const h = makeCtx(listRoutes('oops', SPAWNED));
    const handle = mountTasksPage(h.ctx, {});
    await vi.waitFor(() => expect(h.view.innerHTML).toContain(`title="${TASK_ID}"`));
    h.click({ action: 'cancel', 'task-id': TASK_ID, 'task-status': 'paused' });
    await vi.waitFor(() => expect(h.view.innerHTML).toContain('取消成功（mode=—）'));
    expect(h.posts).toEqual([CANCEL_PATH]);
    handle.destroy();
  });

  it('#4 续跑 200 + null：成功反馈、如实告知应答未含任务 ID、不建续跑日志入口', async () => {
    const h = makeCtx(listRoutes(null, SPAWNED));
    const handle = mountTasksPage(h.ctx, {});
    await vi.waitFor(() => expect(h.view.innerHTML).toContain(`title="${TASK_ID}"`));
    await vi.waitFor(() => expect(h.reads).toHaveLength(2));
    h.click({ action: 'resume', 'task-id': TASK_ID });
    await vi.waitFor(() => expect(h.view.innerHTML).toContain(RESUME_NO_TASK_ID_TEXT));
    expect(h.view.innerHTML).toMatch(SUCCESS_FEEDBACK);
    expect(h.view.innerHTML).not.toContain('data-action="view-resume-log"');
    expect(h.view.innerHTML).not.toContain('取消成功'); // 不得落到「取消成功」臂
    expect(h.posts).toEqual([RESUME_PATH]);
    await vi.waitFor(() => expect(h.reads).toHaveLength(4)); // 局部刷新照常
    handle.destroy();
  });

  it('#9 回归 · 崩溃恢复 200 + null：不抛，成功反馈照常', async () => {
    const h = makeCtx(listRoutes(null, SPAWNED));
    const handle = mountTasksPage(h.ctx, {});
    await vi.waitFor(() => expect(h.view.innerHTML).toContain(`title="${TASK_ID}"`));
    h.click({ action: 'crash-recovery', 'running-count': '1' });
    await vi.waitFor(() => expect(h.view.innerHTML).toContain('崩溃恢复已执行'));
    expect(h.view.innerHTML).toMatch(SUCCESS_FEEDBACK);
    expect(h.posts).toEqual([CRASH_RECOVERY_PATH]);
    handle.destroy();
  });
});

// ---------- 范围 2 / 3 / 4 / 9：任务详情（taskDetailPage.ts）写应答与续跑日志 ----------

describe('TASK-397 残留收口 · 任务详情（taskDetailPage.ts）续跑日志 / 写应答', () => {
  it.each([
    ['#2', 'null', null],
    ['#2b', '非对象（JSON 字符串）', 'oops'],
    ['#2c', '数组', []],
  ])('%s 续跑日志 200 + %s：「读取失败」降级文案，不渲染空日志冒充成功', async (_no, _label, body) => {
    const h = makeCtx(detailRoutes(SPAWNED, body));
    const handle = mountTaskDetailPage(h.ctx, TASK_ID);
    await vi.waitFor(() => expect(h.view.innerHTML).toContain('任务信息'));
    await readResumeLog(h);
    await vi.waitFor(() => expect(h.view.innerHTML).toContain(`<div class="resume-log">${RESUME_LOG_SHAPE_TEXT}</div>`));
    expect(h.view.innerHTML).toContain(SPAWNED_NOTE); // 反馈条其余部分照常
    expect(h.view.innerHTML).not.toContain('role="alert"'); // 反馈条仍为成功态（role=status）
    expect(h.view.innerHTML).not.toContain('undefined');
    handle.destroy();
  });

  it('#3 取消 200 + null：成功反馈（mode 缺省）、局部刷新照常、写门释放', async () => {
    const h = makeCtx(detailRoutes(null, SPAWNED));
    const handle = mountTaskDetailPage(h.ctx, TASK_ID);
    await waitForRound(h, 1);
    const click = (): void => h.click({ action: 'cancel', 'task-id': TASK_ID, 'task-status': 'paused' });
    click();
    await vi.waitFor(() => expect(h.view.innerHTML).toContain('取消成功（mode=—）'));
    expect(h.view.innerHTML).toMatch(SUCCESS_FEEDBACK);
    expect(h.posts).toEqual([CANCEL_PATH]);
    await waitForRound(h, 2); // 局部刷新：四读面再拉一轮
    click();
    await vi.waitFor(() => expect(h.posts).toHaveLength(2));
    handle.destroy();
  });

  it('#4 续跑 200 + null：成功反馈、如实告知应答未含任务 ID、不建续跑日志入口', async () => {
    const h = makeCtx(detailRoutes(null, SPAWNED));
    const handle = mountTaskDetailPage(h.ctx, TASK_ID);
    await waitForRound(h, 1);
    h.click({ action: 'resume', 'task-id': TASK_ID });
    await vi.waitFor(() => expect(h.view.innerHTML).toContain(RESUME_NO_TASK_ID_TEXT));
    expect(h.view.innerHTML).toMatch(SUCCESS_FEEDBACK);
    expect(h.view.innerHTML).not.toContain('data-action="view-resume-log"');
    expect(h.view.innerHTML).not.toContain('取消成功');
    expect(h.view.innerHTML).toContain('data-id="' + TASK_ID + '"'); // 详情照常
    expect(h.posts).toEqual([RESUME_PATH]);
    await waitForRound(h, 2);
    handle.destroy();
  });

  it('#9 回归 · 崩溃恢复 200 + null：不抛，成功反馈照常', async () => {
    const h = makeCtx(detailRoutes(null, SPAWNED));
    const handle = mountTaskDetailPage(h.ctx, TASK_ID);
    await waitForRound(h, 1);
    h.click({ action: 'crash-recovery' });
    await vi.waitFor(() => expect(h.view.innerHTML).toContain('崩溃恢复已执行'));
    expect(h.view.innerHTML).toMatch(SUCCESS_FEEDBACK);
    expect(h.posts).toEqual([CRASH_RECOVERY_PATH]);
    await waitForRound(h, 2);
    handle.destroy();
  });
});

// ---------- 范围 5 / 6：数组元素级（子任务 / 事件） ----------

describe('TASK-397 残留收口 · 任务详情（taskDetailPage.ts）子任务 / 事件数组元素级', () => {
  it('#5 子任务应答含 null / 非对象 / 缺 taskId / 缺 status 元素：坏元素过滤，合法行照常渲染，Running 数按合法行计', async () => {
    const children = {
      // 缺 status 的元素带上 parentTaskId：确保它是被元素级判据（而非父任务匹配）丢弃
      tasks: [null, 'oops', { status: 'running' }, { taskId: 'noStat00-task', parentTaskId: TASK_ID }, tdChild('task-child0001'), tdChild('task-child0002', 'running')],
      total: 6,
    };
    const h = makeCtx(detailRoutes(SPAWNED, SPAWNED, [{ children }]));
    const handle = mountTaskDetailPage(h.ctx, TASK_ID);
    await waitForRound(h, 1);
    expect(h.view.innerHTML).toContain(`data-id="${TASK_ID}"`); // 详情照常，非「加载中」
    expect(h.view.innerHTML).toContain('子任务（2，基于最近 100 条前端聚合）');
    expect(h.view.innerHTML).toContain('href="#/tasks/task-child0001"');
    expect(h.view.innerHTML).toContain('href="#/tasks/task-child0002"');
    expect(h.view.innerHTML).not.toContain('noStat00'); // 缺 status 的元素不进行表（子任务列显示 shortId 前 8 位）
    expect(h.view.innerHTML).not.toContain('role="alert"');
    expect(h.view.innerHTML).not.toContain('加载中');
    expect(h.view.innerHTML).not.toContain('undefined'); // 不出现「undefined」徽章
    h.click({ action: 'crash-recovery' }); // 崩溃恢复确认文案的 Running 数取自过滤后的合法行
    expect(h.confirms[0]).toContain('当前 1 个');
    handle.destroy();
  });

  it('#6 事件应答含 null / 非对象 / 缺字段 / 计数列非数值元素：坏元素过滤，合法行与类型筛选照常渲染', async () => {
    // 事件列显示 shortId（前 8 位）：各元素 id 的前 8 位互不相同，断言短码是否出现在行表
    const stamp = '2026-10-01T10:00:00.000Z';
    const payload = '<img src=x onerror="window.__xss=1">';
    const events = [
      null,
      'oops',
      { eventType: 'orphan-type' }, // 缺 eventId
      { eventId: 'noType00-event' }, // 缺 eventType
      { eventId: 'badCall0-event', eventType: 'tool_call', timestamp: stamp, callNo: payload }, // callNo 非数值（视图无转义直出列）
      { eventId: 'badAtt00-event', eventType: 'tool_call', timestamp: stamp, attemptNo: payload }, // attemptNo 非数值
      { eventId: 'nocall00-event', eventType: 'tool_call', timestamp: stamp }, // 可选列缺失：合法
      { eventId: 'nullcal0-event', eventType: 'model_call', timestamp: stamp, callNo: null, callKind: null, attemptNo: null }, // 可选列为 null：合法
      TD_EVENT,
    ];
    const h = makeCtx(detailRoutes(SPAWNED, SPAWNED, [{ events }]));
    const handle = mountTaskDetailPage(h.ctx, TASK_ID);
    await waitForRound(h, 1);
    expect(h.view.innerHTML).toContain(`data-id="${TASK_ID}"`);
    expect(h.view.innerHTML).toContain('data-event-type="task_created" checked');
    expect(h.view.innerHTML).toContain('<td>task_created</td>');
    expect(h.view.innerHTML).toContain('<td class="mono">nocall00</td>'); // 缺可选列的合法事件照常
    expect(h.view.innerHTML).toContain('<td class="mono">nullcal0</td>'); // 可选列为 null 的合法事件照常
    expect(h.view.innerHTML).not.toContain('orphan-type'); // 缺 eventId 的元素既不进行表也不进类型筛选集合
    expect(h.view.innerHTML).not.toContain('noType00'); // 缺 eventType 的元素不进行表
    expect(h.view.innerHTML).not.toContain('badCall0'); // callNo 非数值的元素不进行表
    expect(h.view.innerHTML).not.toContain('badAtt00'); // attemptNo 非数值的元素不进行表
    expect(h.view.innerHTML).not.toContain('<img'); // 无转义直出列不得被异常应答注入原始标签
    expect(h.view.innerHTML.match(/data-event-type="/g)).toHaveLength(3); // 类型筛选只含合法事件的类型
    expect(h.view.innerHTML).not.toContain('role="alert"');
    expect(h.view.innerHTML).not.toContain('加载中');
    expect(h.view.innerHTML).not.toContain('undefined');
    handle.destroy();
  });
});

// ---------- 范围 7：任务读面校验深度（口径 5） ----------

/** 视图必填字段（控制器形状校验面；逐字段依据见交付评论） */
const REQUIRED_STRING_FIELDS = ['taskId', 'agentId', 'agentVersionId', 'input', 'status', 'createdAt'] as const;
const REQUIRED_NUMBER_FIELDS = ['attemptCount', 'modelCallCount', 'tokensUsed'] as const;
const REQUIRED_NULLABLE_STRING_FIELDS = ['endedAt', 'parentTaskId'] as const;

function withoutField(field: string): Record<string, unknown> {
  const row = detailTask();
  delete row[field];
  return row;
}

function expectDetailErrorState(html: string): void {
  expect(html).toContain('role="alert"');
  expect(html).toContain(`任务详情应答异常：${TASK_ID}`);
  expect(html).toContain('href="#/tasks"'); // 与 404 错误态同形态：返回任务列表入口
  expect(html).not.toContain('加载中');
  expect(html).not.toContain(`data-id="${TASK_ID}"`); // 不渲染残缺详情
}

describe('TASK-397 残留收口 · 任务详情（taskDetailPage.ts）任务读面校验深度', () => {
  it('#7a 任务应答仅 {taskId}（缺视图所需字段）：首轮为错误态，非「加载中」', async () => {
    const h = makeCtx(detailRoutes(SPAWNED, SPAWNED, [{ task: { taskId: TASK_ID } }]));
    const handle = mountTaskDetailPage(h.ctx, TASK_ID);
    await waitForRound(h, 1);
    expectDetailErrorState(h.view.innerHTML);
    handle.destroy();
  });

  const missingKeyCases: Array<[string, string]> = [
    ...REQUIRED_STRING_FIELDS.map((f): [string, string] => [f, f]),
    ...REQUIRED_NUMBER_FIELDS.map((f): [string, string] => [f, f]),
    ...REQUIRED_NULLABLE_STRING_FIELDS.map((f): [string, string] => [f, f]),
  ];

  it.each(missingKeyCases)('#7b 任务应答缺必填字段 %s：首轮为错误态', async (_no, field) => {
    const h = makeCtx(detailRoutes(SPAWNED, SPAWNED, [{ task: withoutField(field) }]));
    const handle = mountTaskDetailPage(h.ctx, TASK_ID);
    await waitForRound(h, 1);
    expectDetailErrorState(h.view.innerHTML);
    handle.destroy();
  });

  it.each([
    ['#7c', 'agentId 为 null', { agentId: null }],
    ['#7c', 'agentVersionId 非字符串', { agentVersionId: 9 }],
    ['#7c', 'input 非字符串', { input: 42 }],
    ['#7c', 'status 非字符串', { status: 42 }],
    ['#7c', 'createdAt 非字符串', { createdAt: 1760000000000 }],
    ['#7c', 'attemptCount 非数字', { attemptCount: '1' }],
    ['#7c', 'modelCallCount 非数字', { modelCallCount: null }],
    ['#7c', 'tokensUsed 非数字', { tokensUsed: '98765' }],
    ['#7c', 'endedAt 非字符串非 null', { endedAt: 1760000000000 }],
    ['#7c', 'parentTaskId 非字符串非 null', { parentTaskId: 42 }],
  ])('%s 任务应答字段类型不符（%s）：首轮为错误态', async (_no, label, patch) => {
    const h = makeCtx(detailRoutes(SPAWNED, SPAWNED, [{ task: { ...detailTask(), ...patch } }]));
    const handle = mountTaskDetailPage(h.ctx, TASK_ID);
    await waitForRound(h, 1);
    expectDetailErrorState(h.view.innerHTML);
    handle.destroy();
  });

  it('#7d 错误态后轮询拿到合规应答：恢复详情渲染，错误态消除', async () => {
    const h = makeCtx(detailRoutes(SPAWNED, SPAWNED, [{ task: { taskId: TASK_ID } }, { task: detailTask() }]));
    const handle = mountTaskDetailPage(h.ctx, TASK_ID);
    await waitForRound(h, 1);
    expectDetailErrorState(h.view.innerHTML);
    h.timers[0].fn();
    await waitForRound(h, 2);
    expect(h.view.innerHTML).toContain(`data-id="${TASK_ID}"`);
    expect(h.view.innerHTML).not.toContain('role="alert"');
    handle.destroy();
  });

  it('#7e 已渲染后任务应答缺必填字段：保留旧详情，同轮其余读面照常更新，轮询不停', async () => {
    const perRound: DetailRound[] = [
      { children: { tasks: [], total: 0 } },
      { task: withoutField('input'), children: { tasks: [tdChild('task-child0001')], total: 1 } },
    ];
    const h = makeCtx(detailRoutes(SPAWNED, SPAWNED, perRound));
    const handle = mountTaskDetailPage(h.ctx, TASK_ID);
    await waitForRound(h, 1);
    expect(h.view.innerHTML).toContain('无关联任务');

    h.timers[0].fn(); // 第 2 轮：任务读面 200 + 缺字段应答
    await waitForRound(h, 2);
    expect(h.view.innerHTML).toContain(`data-id="${TASK_ID}"`); // 旧详情仍在
    expect(h.view.innerHTML).toContain('data-action="cancel"');
    expect(h.view.innerHTML).not.toContain('role="alert"');
    expect(h.view.innerHTML).toContain('子任务（1，基于最近 100 条前端聚合）'); // 同轮子任务读面照常更新（本轮渲染未崩）
    handle.destroy();
  });

  it('#7f 可选展示字段（cancelReason）缺键：不触发形状异常，详情照常渲染', async () => {
    const h = makeCtx(detailRoutes(SPAWNED, SPAWNED, [{ task: withoutField('cancelReason') }]));
    const handle = mountTaskDetailPage(h.ctx, TASK_ID);
    await waitForRound(h, 1);
    expect(h.view.innerHTML).toContain(`data-id="${TASK_ID}"`);
    expect(h.view.innerHTML).not.toContain('role="alert"');
    handle.destroy();
  });
});
