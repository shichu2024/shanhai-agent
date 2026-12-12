import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PageCtx } from '../src/portal/ui/pageCtx.js';
import { mountTaskDetailPage } from '../src/portal/ui/taskDetailPage.js';
import { mountTasksPage } from '../src/portal/ui/tasksPage.js';
import {
  clickEvent,
  fakeTimerHost,
  jsonResponse,
  makeSessionStorageStub,
  stubDoc,
  stubViewEl,
} from './wp7-3-mount-stubs.js';

// 每日优化第一百零三批后置链 · TASK-378：portal/ui src 侧收口（C 类残余，须改 src 才能收口）。
// 三项缺陷先红后绿（本文件）；第 3 项 observeData.ts 冗余 tie-breaker 为纯重构，不新增用例：
//   第 1 项 tasksPage.ts:147   续跑日志读取失败臂写死断网口径——404 not_found 须按服务端语义呈现（与详情页同口径）；
//   第 4 项 tasksPage.ts:146-149 / taskDetailPage.ts:175-178  续跑日志 200 + 对象但 content 缺失或非字符串，
//             须走「应答格式异常」降级，不渲染一份空日志冒充成功；
//   第 5 项 tasksPage.ts:171 / taskDetailPage.ts:196  续跑应答 taskId 为空串时不得建日志入口（按「续跑缺 taskId」臂处理）。
// 桩写法沿用 tests/wp93-ui-resume-cancel.test.ts；「续跑」写操作只在替身 fetch 层模拟应答，
// 不触达任何真实服务进程或真实任务数据。本文件自包含，不抽共享 helper。

const NOW = Date.parse('2026-10-01T12:00:00.000Z');
const NETWORK_ERROR_TEXT = '连接断开，操作结果未知——刷新核对后重试';
const STATS_PATH = '/api/tasks?limit=100';
const LIST_PATH = '/api/tasks?limit=20&offset=0';
const TASK_ID = 'task-aaaabbbbccccdddd';
const TASK_PATH = `/api/tasks/${TASK_ID}`;
const RESUME_LOG_PATH = `${TASK_PATH}/resume-log`;
const SHAPE_TEXT = '续跑日志读取失败：应答格式异常';
const NO_TASK_ID_TEXT = '续跑请求已受理，但应答未含任务 ID';
const VIEW_LOG_SELECTOR = 'data-action="view-resume-log"';

type FetchImpl = (path: string, init?: RequestInit) => Promise<Response>;

interface Harness {
  ctx: PageCtx;
  view: ReturnType<typeof stubViewEl>;
  /** 请求路径记录（GET + POST）——断言不得出现空 taskId 拼出的路径 */
  paths: string[];
}

function makeCtx(fetchImpl: FetchImpl): Harness {
  const view = stubViewEl();
  const doc = stubDoc();
  const { host } = fakeTimerHost();
  const paths: string[] = [];
  const ctx: PageCtx = {
    doc: doc as unknown as Document,
    view: view as unknown as HTMLElement,
    fetchImpl: (async (path: string, init?: RequestInit) => {
      paths.push(path);
      return fetchImpl(path, init);
    }) as unknown as typeof fetch,
    timerHost: host,
    confirmBox: () => true,
    now: () => NOW,
  };
  return { ctx, view, paths };
}

function click(h: Harness, dataset: Record<string, string>): void {
  h.view.listeners.get('click')![0](clickEvent(dataset));
}

beforeEach(() => {
  vi.stubGlobal('sessionStorage', makeSessionStorageStub({ 'shanhai-portal-token': 'tok-task378' }));
  vi.stubGlobal('location', { hash: '#/tasks' });
});
afterEach(() => { vi.unstubAllGlobals(); });

// ---------- fixtures ----------

const detailTask = {
  taskId: TASK_ID,
  agentId: 'ag-1',
  agentVersionId: 'ver-9',
  input: '{}',
  status: 'paused', // 非终态：轮询持续
  attemptCount: 1,
  modelCallCount: 3,
  tokensUsed: 98765,
  createdAt: '2026-10-01T10:00:00.000Z',
  endedAt: null,
  cancelReason: null,
  parentTaskId: null,
};

/** 任务工作台：两读面固定应答；POST（续跑）与 resume-log 由参数指定 */
function listHarness(resumeBody: unknown, logRespond: FetchImpl): Harness {
  return makeCtx(async (path, init) => {
    if (init?.method === 'POST') return jsonResponse(resumeBody);
    if (path === RESUME_LOG_PATH) return logRespond(path, init);
    if (path === STATS_PATH || path === LIST_PATH) {
      return jsonResponse({ tasks: [{ taskId: TASK_ID, agentId: 'ag-1', status: 'paused', createdAt: '2026-10-01T10:00:00.000Z', endedAt: null, attemptCount: 1, modelCallCount: 3, tokensUsed: 98765 }], total: 1 });
    }
    throw new Error(`未预期的请求：${path}`);
  });
}

/** 任务详情页：四读面固定应答；POST（续跑）与 resume-log 由参数指定 */
function detailHarness(resumeBody: unknown, logRespond: FetchImpl): Harness {
  return makeCtx(async (path, init) => {
    if (init?.method === 'POST') return jsonResponse(resumeBody);
    if (path === RESUME_LOG_PATH) return logRespond(path, init);
    if (path === TASK_PATH) return jsonResponse(detailTask);
    if (path === `${TASK_PATH}/events`) return jsonResponse([]);
    if (path === `${TASK_PATH}/evidence`) return jsonResponse({ ok: true, taskId: TASK_ID, trace: { eventIds: [] }, failures: [], memories: [] });
    if (path === STATS_PATH) return jsonResponse({ tasks: [], total: 0 });
    throw new Error(`未预期的请求：${path}`);
  });
}

const SPAWNED = { ok: true, taskId: TASK_ID, spawned: true, logFile: 'd/r.log' };

/** 等日志读取请求发出且应答落定（宏任务边界放行在途微任务链），渲染结果交由用例断言 */
async function readLog(h: Harness): Promise<void> {
  click(h, { action: 'view-resume-log', 'task-id': TASK_ID });
  await vi.waitFor(() => expect(h.paths.filter((p) => p === RESUME_LOG_PATH)).toHaveLength(1));
  await new Promise((resolve) => setTimeout(resolve, 0));
}

/** 工作台：等列表渲染 → 续跑 → 等「查看续跑日志」入口 → 读取 */
async function listReadLog(h: Harness): Promise<void> {
  const handle = mountTasksPage(h.ctx, {});
  await vi.waitFor(() => expect(h.view.innerHTML).toContain(`title="${TASK_ID}"`));
  click(h, { action: 'resume', 'task-id': TASK_ID });
  await vi.waitFor(() => expect(h.view.innerHTML).toContain(VIEW_LOG_SELECTOR));
  await readLog(h);
  handle.destroy();
}

/** 详情页：同上（日志请求路径取反馈条 logUrl） */
async function detailReadLog(h: Harness): Promise<void> {
  const handle = mountTaskDetailPage(h.ctx, TASK_ID);
  await vi.waitFor(() => expect(h.view.innerHTML).toContain('任务信息'));
  click(h, { action: 'resume', 'task-id': TASK_ID });
  await vi.waitFor(() => expect(h.view.innerHTML).toContain(VIEW_LOG_SELECTOR));
  await readLog(h);
  handle.destroy();
}

// ---------- 第 1 项：任务工作台续跑日志读取失败口径（tasksPage.ts refreshResumeLog 失败臂） ----------

describe('TASK-378 · 任务工作台（tasksPage.ts）续跑日志读取失败口径', () => {
  it('#1 404 not_found（该任务无 resume 日志）：失败文案为服务端语义，不再是断网口径', async () => {
    const h = listHarness(SPAWNED, async () => jsonResponse({ ok: false, code: 'not_found', message: '该任务无 resume 日志' }, 404));
    await listReadLog(h);
    expect(h.view.innerHTML).toContain('<div class="resume-log">续跑日志读取失败：对象不存在（可能已终局），刷新查看</div>');
    expect(h.view.innerHTML).not.toContain(NETWORK_ERROR_TEXT);
    expect(h.view.innerHTML).toContain(VIEW_LOG_SELECTOR); // 失败不清反馈条，可再次读取
  });

  it('#1b 未知错误码的 http 失败：与详情页同口径，如实展示 code 与服务端 message', async () => {
    const h = listHarness(SPAWNED, async () => jsonResponse({ ok: false, code: 'resume_log_unreadable', message: '日志文件不可读' }, 500));
    await listReadLog(h);
    expect(h.view.innerHTML).toContain('<div class="resume-log">续跑日志读取失败：resume_log_unreadable：日志文件不可读</div>');
    expect(h.view.innerHTML).not.toContain(NETWORK_ERROR_TEXT);
  });

  it('#1c 镜像 · 详情页同一 404 应答：两页失败文案逐字一致', async () => {
    const respond = async (): Promise<Response> => jsonResponse({ ok: false, code: 'not_found', message: '该任务无 resume 日志' }, 404);
    const list = listHarness(SPAWNED, respond);
    await listReadLog(list);
    const detail = detailHarness(SPAWNED, respond);
    await detailReadLog(detail);
    const blockOf = (html: string): string => html.slice(html.indexOf('<div class="resume-log">'), html.indexOf('</div>', html.indexOf('<div class="resume-log">')));
    expect(blockOf(detail.view.innerHTML)).toBe(blockOf(list.view.innerHTML));
    expect(blockOf(list.view.innerHTML)).not.toContain(NETWORK_ERROR_TEXT);
  });

  it('#1d 真网络失败（fetch 抛出）：仍为断网口径（修前后一致）', async () => {
    const h = listHarness(SPAWNED, async () => { throw new TypeError('Failed to fetch'); });
    await listReadLog(h);
    expect(h.view.innerHTML).toContain(`<div class="resume-log">续跑日志读取失败：${NETWORK_ERROR_TEXT}</div>`);
  });
});

// ---------- 第 4 项：续跑日志 200 + 对象但 content 缺失 / 非字符串 ----------

describe('TASK-378 · 任务工作台（tasksPage.ts）续跑日志应答 content 形状', () => {
  it.each([
    ['#4a', '缺 content 字段', { ok: true, taskId: TASK_ID, logFile: 'd/r.log' }],
    ['#4b', 'content 为 null', { ok: true, taskId: TASK_ID, logFile: 'd/r.log', content: null }],
    ['#4c', 'content 为数字', { ok: true, taskId: TASK_ID, logFile: 'd/r.log', content: 12345 }],
    ['#4d', 'content 为对象', { ok: true, taskId: TASK_ID, logFile: 'd/r.log', content: { lines: ['LINE-1'] } }],
    ['#4e', 'content 为数组', { ok: true, taskId: TASK_ID, logFile: 'd/r.log', content: ['LINE-1'] }],
  ])('%s 200 + 对象但%s：「应答格式异常」降级，不渲染空日志冒充成功', async (_no, _label, body) => {
    const h = listHarness(SPAWNED, async () => jsonResponse(body));
    await listReadLog(h);
    expect(h.view.innerHTML).toContain(`<div class="resume-log">${SHAPE_TEXT}</div>`);
    expect(h.view.innerHTML).not.toContain('续跑日志（'); // 不把异常应答展示成「续跑日志（d/r.log）：\n」
    expect(h.view.innerHTML).not.toContain('LINE-1');
    expect(h.view.innerHTML).not.toContain('12345');
    expect(h.view.innerHTML).not.toContain('undefined');
  });

  it('#4f 边界 · content 为空串（合法字符串，真空日志）：照常渲染，不走降级', async () => {
    const h = listHarness(SPAWNED, async () => jsonResponse({ ok: true, taskId: TASK_ID, logFile: 'd/r.log', content: '' }));
    await listReadLog(h);
    expect(h.view.innerHTML).toContain('<div class="resume-log">续跑日志（d/r.log）：\n</div>');
    expect(h.view.innerHTML).not.toContain(SHAPE_TEXT);
  });
});

describe('TASK-378 · 任务详情（taskDetailPage.ts）续跑日志应答 content 形状', () => {
  it.each([
    ['#4g', '缺 content 字段', { ok: true, taskId: TASK_ID, logFile: 'd/r.log' }],
    ['#4h', 'content 为 null', { ok: true, taskId: TASK_ID, logFile: 'd/r.log', content: null }],
    ['#4i', 'content 为数字', { ok: true, taskId: TASK_ID, logFile: 'd/r.log', content: 12345 }],
    ['#4j', 'content 为对象', { ok: true, taskId: TASK_ID, logFile: 'd/r.log', content: { lines: ['LINE-1'] } }],
    ['#4k', 'content 为数组', { ok: true, taskId: TASK_ID, logFile: 'd/r.log', content: ['LINE-1'] }],
  ])('%s 200 + 对象但%s：「应答格式异常」降级，不渲染空日志冒充成功', async (_no, _label, body) => {
    const h = detailHarness(SPAWNED, async () => jsonResponse(body));
    await detailReadLog(h);
    expect(h.view.innerHTML).toContain(`<div class="resume-log">${SHAPE_TEXT}</div>`);
    expect(h.view.innerHTML).not.toContain('LINE-1');
    expect(h.view.innerHTML).not.toContain('12345');
    expect(h.view.innerHTML).not.toContain('undefined');
    expect(h.view.innerHTML).not.toContain('role="alert"'); // 反馈条仍为成功态（写已生效）
  });

  it('#4l 边界 · content 为空串（合法字符串，真空日志）：照常渲染，不走降级', async () => {
    const h = detailHarness(SPAWNED, async () => jsonResponse({ ok: true, taskId: TASK_ID, logFile: 'd/r.log', content: '' }));
    await detailReadLog(h);
    expect(h.view.innerHTML).toContain('<div class="resume-log" hidden></div>'); // 空日志不撑开空块（视图口径：logText 为空即隐藏）
    expect(h.view.innerHTML).not.toContain(SHAPE_TEXT);
  });
});

// ---------- 第 5 项：续跑应答 taskId 为空串 ----------

describe('TASK-378 · 任务工作台（tasksPage.ts）续跑应答 taskId 为空串', () => {
  it('#5a 不建日志入口：无空 data-task-id、无 //resume-log 路径；反馈为「续跑缺 taskId」臂的成功态', async () => {
    const h = listHarness({ ok: true, taskId: '', spawned: true, logFile: 'd/r.log' }, async () => jsonResponse({ ok: true, taskId: TASK_ID, logFile: 'd/r.log', content: 'LINE-1' }));
    const handle = mountTasksPage(h.ctx, {});
    await vi.waitFor(() => expect(h.view.innerHTML).toContain(`title="${TASK_ID}"`));
    click(h, { action: 'resume', 'task-id': TASK_ID });
    await vi.waitFor(() => expect(h.view.innerHTML).toContain(NO_TASK_ID_TEXT));
    expect(h.view.innerHTML).not.toContain(VIEW_LOG_SELECTOR);
    expect(h.view.innerHTML).not.toContain('data-task-id=""');
    expect(h.view.innerHTML).not.toContain('/api/tasks//resume-log');
    expect(h.view.innerHTML).toContain('class="feedback feedback--success" role="status"'); // 写已生效，仍报成功
    expect(h.view.innerHTML).not.toContain('取消成功'); // 不得落到「取消成功」臂
    expect(h.paths).not.toContain('/api/tasks//resume-log'); // 不得向空 taskId 路径发请求
    handle.destroy();
  });
});

describe('TASK-378 · 任务详情（taskDetailPage.ts）续跑应答 taskId 为空串', () => {
  it('#5b 不建日志入口：无空 data-task-id、无 //resume-log 路径；反馈为「续跑缺 taskId」臂的成功态', async () => {
    const h = detailHarness({ ok: true, taskId: '', spawned: true, logFile: 'd/r.log' }, async () => jsonResponse({ ok: true, taskId: TASK_ID, logFile: 'd/r.log', content: 'LINE-1' }));
    const handle = mountTaskDetailPage(h.ctx, TASK_ID);
    await vi.waitFor(() => expect(h.view.innerHTML).toContain('任务信息'));
    click(h, { action: 'resume', 'task-id': TASK_ID });
    await vi.waitFor(() => expect(h.view.innerHTML).toContain(NO_TASK_ID_TEXT));
    expect(h.view.innerHTML).not.toContain(VIEW_LOG_SELECTOR);
    expect(h.view.innerHTML).not.toContain('data-task-id=""');
    expect(h.view.innerHTML).not.toContain('/api/tasks//resume-log');
    expect(h.view.innerHTML).toContain('class="feedback feedback--success" role="status"');
    expect(h.view.innerHTML).not.toContain('取消成功');
    expect(h.paths).not.toContain('/api/tasks//resume-log');
    handle.destroy();
  });
});
