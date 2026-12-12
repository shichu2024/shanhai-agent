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
  type FakeTimer,
  type StubDoc,
  type StubEl,
} from './wp7-3-mount-stubs.js';

// 每日优化第九十三批（TASK-376）：C 类 branches 加固 · portal/ui 续跑日志 / 取消响应族 12 条路径 / 10 位置。
// 范围 = 写操作应答字段缺席的回退分支（归档 v5「## C」节，行号以 coverage-final.json 的 locs.start.line 为准）：
//   taskDetailPage:93（binary-expr 2 条 + cond-expr 1 条）· :113 · :118 ·
//   tasksPage:131（binary-expr 2 条 + cond-expr 1 条〔亲核：为 truncated 真臂，非 v5 所写「读取成功」〕）· :132 · :133 · :155 · :160。
// 同族 taskDetailPage:94:cond-expr（真臂 ''）位于 `res.ok ?` 的 else 臂内，res.ok 必为 false，结构上不可达——本批不闭合，见交付评论。
// 只加测试、零 src 改动：桩写法沿用 tests/wp7-2-controllers-edge.test.ts / tests/wp91-ui-api-fail.test.ts；
// 「取消 / 续跑」写操作只在替身 fetch 层模拟应答，不触达任何真实服务进程或真实任务数据。
// 每个用例断言回退求值后的可观察渲染结果（反馈条文案 / 续跑日志块内容与可见性 / 是否重渲染）。

const NOW = Date.parse('2026-10-01T12:00:00.000Z');
const NETWORK_ERROR_TEXT = '连接断开，操作结果未知——刷新核对后重试';
const STATS_PATH = '/api/tasks?limit=100';
const LIST_PATH = '/api/tasks?limit=20&offset=0';
const TASK_ID = 'task-aaaabbbbccccdddd';
const TASK_PATH = `/api/tasks/${TASK_ID}`;
const RESUME_LOG_PATH = `${TASK_PATH}/resume-log`;
const CANCEL_PATH = `${TASK_PATH}/cancel`;

type FetchImpl = (path: string, init?: RequestInit) => Promise<Response>;

/** 宏任务边界：放空在途微任务链（mock 均为已决议 Promise） */
function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

interface Harness {
  ctx: PageCtx;
  view: StubEl;
  doc: StubDoc;
  timers: FakeTimer[];
  /** 按路径计数的读面请求 */
  gets(path: string): number;
  /** POST 记录（path + 解析后的 JSON body） */
  posts: Array<{ path: string; body: unknown }>;
  /** 确认框文案记录 */
  confirms: string[];
  /** render() 次数（控制器每次重渲染调用一次 ctx.now()） */
  nowCalls(): number;
}

function makeCtx(fetchImpl: FetchImpl): Harness {
  const view = stubViewEl();
  const doc = stubDoc();
  const { host, timers } = fakeTimerHost();
  const gets = new Map<string, number>();
  const posts: Array<{ path: string; body: unknown }> = [];
  const confirms: string[] = [];
  let nowCalls = 0;
  const counted: FetchImpl = async (path, init) => {
    if (init?.method === 'POST') {
      posts.push({ path, body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined });
    } else {
      gets.set(path, (gets.get(path) ?? 0) + 1);
    }
    return fetchImpl(path, init);
  };
  const ctx: PageCtx = {
    doc: doc as unknown as Document,
    view: view as unknown as HTMLElement,
    fetchImpl: counted as unknown as typeof fetch,
    timerHost: host,
    confirmBox: (text) => { confirms.push(text); return true; },
    now: () => { nowCalls += 1; return NOW; },
  };
  return { ctx, view, doc, timers, gets: (path) => gets.get(path) ?? 0, posts, confirms, nowCalls: () => nowCalls };
}

beforeEach(() => {
  vi.stubGlobal('sessionStorage', makeSessionStorageStub({ 'shanhai-portal-token': 'tok-wp93' }));
  vi.stubGlobal('location', { hash: '#/tasks' });
});
afterEach(() => { vi.unstubAllGlobals(); });

// ---------- fixtures ----------

const detailTask = {
  taskId: TASK_ID,
  agentId: 'ag-1',
  agentVersionId: 'ver-9',
  input: JSON.stringify({ goal: 'x' }, null, 2),
  status: 'paused', // 非终态：轮询持续
  attemptCount: 1,
  modelCallCount: 3,
  tokensUsed: 98765,
  createdAt: '2026-10-01T10:00:00.000Z',
  endedAt: null,
  cancelReason: null,
  parentTaskId: null,
};

function listRow(status: string): Record<string, unknown> {
  return { taskId: TASK_ID, agentId: 'ag-1', status, createdAt: '2026-10-01T10:00:00.000Z', endedAt: null, attemptCount: 1, modelCallCount: 3, tokensUsed: 98765 };
}

const SPAWNED_NOTE_PREFIX = '已 spawn 续跑子进程（resumedBy=manual-resume；日志 ';

/** 任务详情页：三读面固定应答 + 自定义 POST / resume-log 应答 */
function detailCtx(respond: FetchImpl): Harness {
  return makeCtx(async (path, init) => {
    if (init?.method === 'POST' || path === RESUME_LOG_PATH) return respond(path, init);
    if (path === TASK_PATH) return jsonResponse(detailTask);
    if (path === `${TASK_PATH}/events`) return jsonResponse([]);
    if (path === `${TASK_PATH}/evidence`) return jsonResponse({ ok: true, taskId: TASK_ID, trace: { eventIds: [] }, failures: [], memories: [] });
    if (path === STATS_PATH) return jsonResponse({ tasks: [], total: 0 });
    throw new Error(`未预期的请求：${path}`);
  });
}

/** 任务工作台：两读面固定应答 + 自定义 POST / resume-log 应答 */
function listCtx(status: string, respond: FetchImpl): Harness {
  return makeCtx(async (path, init) => {
    if (init?.method === 'POST' || path === RESUME_LOG_PATH) return respond(path, init);
    if (path === STATS_PATH || path === LIST_PATH) return jsonResponse({ tasks: [listRow(status)], total: 1 });
    throw new Error(`未预期的请求：${path}`);
  });
}

// ---------- #7-#8 任务详情 taskDetailPage.ts:93（续跑日志读取成功） ----------

describe('TASK-376 续跑日志族 · 任务详情（taskDetailPage.ts:93）续跑日志读取成功', () => {
  it('#7a/#8 读取成功且带 content：日志原文落入续跑日志块并取消隐藏（请求路径 = 反馈条 logUrl）', async () => {
    const h = detailCtx(async (path) => (path === RESUME_LOG_PATH
      ? jsonResponse({ ok: true, taskId: TASK_ID, logFile: 'd/r.log', content: 'LINE-1\nLINE-2', truncated: false })
      : jsonResponse({ ok: true, taskId: TASK_ID, spawned: true, logFile: 'd/r.log' })));
    const handle = mountTaskDetailPage(h.ctx, TASK_ID);
    await vi.waitFor(() => expect(h.view.innerHTML).toContain('任务信息'));
    h.view.listeners.get('click')![0](clickEvent({ action: 'resume', 'task-id': TASK_ID }));
    await vi.waitFor(() => expect(h.view.innerHTML).toContain('查看续跑日志'));
    expect(h.view.innerHTML).toContain('<div class="resume-log" hidden></div>'); // 未读取前：隐藏空块
    const rendersBefore = h.nowCalls();
    h.view.listeners.get('click')![0](clickEvent({ action: 'view-resume-log' }));
    await vi.waitFor(() => expect(h.view.innerHTML).toContain('<div class="resume-log">LINE-1\nLINE-2</div>'));
    expect(h.gets(RESUME_LOG_PATH)).toBe(1); // 请求路径取 feedback.resume.logUrl
    expect(h.nowCalls()).toBe(rendersBefore + 1); // 读取成功后重渲染一次
    handle.destroy();
  });

  it('#7b 读取成功但应答缺 content 字段：走「应答格式异常」降级（TASK-378：不再把异常应答渲染成一份空日志）；镜像：同页再次读取带 content 则显示', async () => {
    let withContent = false;
    const h = detailCtx(async (path) => (path === RESUME_LOG_PATH
      ? jsonResponse(withContent ? { content: 'LINE-9' } : { ok: true, taskId: TASK_ID, logFile: 'd/r.log' })
      : jsonResponse({ ok: true, taskId: TASK_ID, spawned: true, logFile: 'd/r.log' })));
    const handle = mountTaskDetailPage(h.ctx, TASK_ID);
    await vi.waitFor(() => expect(h.view.innerHTML).toContain('任务信息'));
    h.view.listeners.get('click')![0](clickEvent({ action: 'resume', 'task-id': TASK_ID }));
    await vi.waitFor(() => expect(h.view.innerHTML).toContain('查看续跑日志'));
    let rendersBefore = h.nowCalls();
    h.view.listeners.get('click')![0](clickEvent({ action: 'view-resume-log' }));
    await vi.waitFor(() => expect(h.gets(RESUME_LOG_PATH)).toBe(1));
    await vi.waitFor(() => expect(h.nowCalls()).toBe(rendersBefore + 1)); // 应答确已触发重渲染
    expect(h.view.innerHTML).toContain('<div class="resume-log">续跑日志读取失败：应答格式异常</div>');
    expect(h.view.innerHTML).not.toContain('undefined');
    expect(h.view.innerHTML).not.toContain('LINE-9');
    withContent = true; // 镜像：同一挂载上带 content 的应答令日志块可见
    rendersBefore = h.nowCalls();
    h.view.listeners.get('click')![0](clickEvent({ action: 'view-resume-log' }));
    await vi.waitFor(() => expect(h.view.innerHTML).toContain('<div class="resume-log">LINE-9</div>'));
    expect(h.gets(RESUME_LOG_PATH)).toBe(2);
    handle.destroy();
  });
});

// ---------- #10 任务详情 taskDetailPage.ts:113（续跑响应缺 logFile） ----------

describe('TASK-376 续跑日志族 · 任务详情（taskDetailPage.ts:113）续跑响应缺 logFile', () => {
  it('#10 续跑应答无 logFile：反馈条 note 的日志名回退为空（「日志 ）」），日志链接与 CLI 指引照常', async () => {
    const h = detailCtx(async () => jsonResponse({ ok: true, taskId: TASK_ID, spawned: true }));
    const handle = mountTaskDetailPage(h.ctx, TASK_ID);
    await vi.waitFor(() => expect(h.view.innerHTML).toContain('任务信息'));
    h.view.listeners.get('click')![0](clickEvent({ action: 'resume', 'task-id': TASK_ID }));
    await vi.waitFor(() => expect(h.view.innerHTML).toContain('续跑请求已受理'));
    expect(h.view.innerHTML).toContain(`<p class="feedback__note">${SPAWNED_NOTE_PREFIX}）——状态以任务页为准，子进程 CAS 失败时日志留因</p>`);
    expect(h.view.innerHTML).not.toContain('undefined');
    expect(h.view.innerHTML).toContain(`shanhai task run ${TASK_ID} --resume --resumed-by manual-resume`);
    expect(h.view.innerHTML).toContain(`data-log-url="${RESUME_LOG_PATH}"`);
    handle.destroy();
  });
});

// ---------- #11 任务详情 taskDetailPage.ts:118（取消响应缺 mode） ----------

describe('TASK-376 续跑日志族 · 任务详情（taskDetailPage.ts:118）取消响应缺 mode', () => {
  it('#11 取消应答无 mode：成功条回退占位「取消成功（mode=—）」；镜像：带 mode 的应答如实显示', async () => {
    let withMode = false;
    const h = detailCtx(async () => jsonResponse(withMode ? { ok: true, taskId: TASK_ID, mode: 'force' } : { ok: true, taskId: TASK_ID }));
    const handle = mountTaskDetailPage(h.ctx, TASK_ID);
    await vi.waitFor(() => expect(h.view.innerHTML).toContain('任务信息'));
    const click = () => h.view.listeners.get('click')![0](clickEvent({ action: 'cancel', 'task-id': TASK_ID, 'task-status': 'paused' }));
    click();
    await vi.waitFor(() => expect(h.view.innerHTML).toContain('取消成功（mode=—）'));
    expect(h.posts).toEqual([{ path: CANCEL_PATH, body: { mode: 'graceful' } }]);
    expect(h.view.innerHTML).not.toContain('undefined');
    withMode = true;
    click();
    await vi.waitFor(() => expect(h.view.innerHTML).toContain('取消成功（mode=force）'));
    expect(h.view.innerHTML).not.toContain('mode=—');
    handle.destroy();
  });
});

// ---------- #12-#13 任务工作台 tasksPage.ts:131（续跑日志应答缺字段 / truncated） ----------

describe('TASK-376 续跑日志族 · 任务工作台（tasksPage.ts:131）续跑日志应答形状', () => {
  it('#12a 应答缺 logFile 字段：标题括号内回退空串「续跑日志（）」，正文照常', async () => {
    const h = listCtx('paused', async (path) => (path === RESUME_LOG_PATH
      ? jsonResponse({ ok: true, taskId: TASK_ID, content: 'LINE-1' })
      : jsonResponse({ ok: true, taskId: TASK_ID, spawned: true, logFile: 'd/r.log' })));
    const handle = mountTasksPage(h.ctx, {});
    await vi.waitFor(() => expect(h.view.innerHTML).toContain('title="task-aaaabbbbccccdddd"'));
    h.view.listeners.get('click')![0](clickEvent({ action: 'resume', 'task-id': TASK_ID }));
    await vi.waitFor(() => expect(h.view.innerHTML).toContain('查看续跑日志'));
    h.view.listeners.get('click')![0](clickEvent({ action: 'view-resume-log', 'task-id': TASK_ID }));
    await vi.waitFor(() => expect(h.view.innerHTML).toContain('<div class="resume-log">续跑日志（）：\nLINE-1</div>'));
    expect(h.gets(RESUME_LOG_PATH)).toBe(1);
    handle.destroy();
  });

  it('#12b 应答缺 content 字段：走「应答格式异常」降级（TASK-378：不再渲染「续跑日志（d/r.log）：\\n」空日志），不出现 undefined', async () => {
    const h = listCtx('paused', async (path) => (path === RESUME_LOG_PATH
      ? jsonResponse({ ok: true, taskId: TASK_ID, logFile: 'd/r.log' })
      : jsonResponse({ ok: true, taskId: TASK_ID, spawned: true, logFile: 'd/r.log' })));
    const handle = mountTasksPage(h.ctx, {});
    await vi.waitFor(() => expect(h.view.innerHTML).toContain('title="task-aaaabbbbccccdddd"'));
    h.view.listeners.get('click')![0](clickEvent({ action: 'resume', 'task-id': TASK_ID }));
    await vi.waitFor(() => expect(h.view.innerHTML).toContain('查看续跑日志'));
    h.view.listeners.get('click')![0](clickEvent({ action: 'view-resume-log', 'task-id': TASK_ID }));
    await vi.waitFor(() => expect(h.view.innerHTML).toContain('<div class="resume-log">续跑日志读取失败：应答格式异常</div>'));
    expect(h.view.innerHTML).not.toContain('续跑日志（');
    expect(h.view.innerHTML).not.toContain('undefined');
    handle.destroy();
  });

  it('#13 应答 truncated=true：正文追加截断提示行（亲核：该 cond-expr 为 truncated 真臂）', async () => {
    const h = listCtx('paused', async (path) => (path === RESUME_LOG_PATH
      ? jsonResponse({ ok: true, taskId: TASK_ID, logFile: 'd/r.log', content: 'LINE-1', truncated: true })
      : jsonResponse({ ok: true, taskId: TASK_ID, spawned: true, logFile: 'd/r.log' })));
    const handle = mountTasksPage(h.ctx, {});
    await vi.waitFor(() => expect(h.view.innerHTML).toContain('title="task-aaaabbbbccccdddd"'));
    h.view.listeners.get('click')![0](clickEvent({ action: 'resume', 'task-id': TASK_ID }));
    await vi.waitFor(() => expect(h.view.innerHTML).toContain('查看续跑日志'));
    h.view.listeners.get('click')![0](clickEvent({ action: 'view-resume-log', 'task-id': TASK_ID }));
    await vi.waitFor(() => expect(h.view.innerHTML).toContain('<div class="resume-log">续跑日志（d/r.log）：\nLINE-1\n……（已截断）</div>'));
    handle.destroy();
  });
});

// ---------- #14 任务工作台 tasksPage.ts:132（续跑日志读取失败） ----------

describe('TASK-376 续跑日志族 · 任务工作台（tasksPage.ts:132）续跑日志读取失败', () => {
  it('#14 读取失败（404 无日志）：日志块显示「续跑日志读取失败：…」失败文案（TASK-378 起 http 失败按应答分类：404 呈服务端语义，不再误呈断网口径）', async () => {
    const h = listCtx('paused', async (path) => (path === RESUME_LOG_PATH
      ? jsonResponse({ ok: false, code: 'not_found', message: '该任务无 resume 日志' }, 404)
      : jsonResponse({ ok: true, taskId: TASK_ID, spawned: true, logFile: 'd/r.log' })));
    const handle = mountTasksPage(h.ctx, {});
    await vi.waitFor(() => expect(h.view.innerHTML).toContain('title="task-aaaabbbbccccdddd"'));
    h.view.listeners.get('click')![0](clickEvent({ action: 'resume', 'task-id': TASK_ID }));
    await vi.waitFor(() => expect(h.view.innerHTML).toContain('查看续跑日志'));
    expect(h.view.innerHTML).toContain('<div class="resume-log" hidden></div>'); // 镜像：读取前为隐藏空块
    h.view.listeners.get('click')![0](clickEvent({ action: 'view-resume-log', 'task-id': TASK_ID }));
    await vi.waitFor(() => expect(h.view.innerHTML).toContain('<div class="resume-log">续跑日志读取失败：对象不存在（可能已终局），刷新查看</div>'));
    expect(h.view.innerHTML).not.toContain(NETWORK_ERROR_TEXT);
    expect(h.view.innerHTML).not.toContain('resume-log" hidden');
    expect(h.view.innerHTML).toContain('查看续跑日志'); // 失败不清反馈条，可再次读取
    handle.destroy();
  });
});

// ---------- #15 任务工作台 tasksPage.ts:133（反馈不含 resume） ----------

describe('TASK-376 续跑日志族 · 任务工作台（tasksPage.ts:133）反馈条不含 resume', () => {
  it('#15 取消成功后的反馈条无 resume：读取续跑日志应答返回后不重渲染、页面不出日志块', async () => {
    const h = listCtx('queued', async (path) => (path === RESUME_LOG_PATH
      ? jsonResponse({ ok: true, taskId: TASK_ID, logFile: 'd/r.log', content: 'LINE-1' })
      : jsonResponse({ ok: true, taskId: TASK_ID, mode: 'graceful' })));
    const handle = mountTasksPage(h.ctx, {});
    await vi.waitFor(() => expect(h.view.innerHTML).toContain('title="task-aaaabbbbccccdddd"'));
    h.view.listeners.get('click')![0](clickEvent({ action: 'cancel', 'task-id': TASK_ID, 'task-status': 'queued' }));
    await vi.waitFor(() => expect(h.view.innerHTML).toContain('取消成功（mode=graceful）'));
    await vi.waitFor(() => expect(h.posts).toHaveLength(1));
    await flush(); // 写后局部刷新（render）落定
    const rendersBefore = h.nowCalls();
    const htmlBefore = h.view.innerHTML;
    h.view.listeners.get('click')![0](clickEvent({ action: 'view-resume-log', 'task-id': TASK_ID }));
    await vi.waitFor(() => expect(h.gets(RESUME_LOG_PATH)).toBe(1));
    await flush();
    expect(h.nowCalls()).toBe(rendersBefore); // 反馈条无 resume → 不重渲染
    expect(h.view.innerHTML).toBe(htmlBefore);
    expect(h.view.innerHTML).not.toContain('resume-log');
    handle.destroy();
  });
});

// ---------- #16 任务工作台 tasksPage.ts:155（续跑响应缺 logFile） ----------

describe('TASK-376 续跑日志族 · 任务工作台（tasksPage.ts:155）续跑响应缺 logFile', () => {
  it('#16 续跑应答无 logFile：反馈条 note 的日志名回退为空（「日志 ）」），日志链接照常', async () => {
    const h = listCtx('paused', async () => jsonResponse({ ok: true, taskId: TASK_ID, spawned: true }));
    const handle = mountTasksPage(h.ctx, {});
    await vi.waitFor(() => expect(h.view.innerHTML).toContain('title="task-aaaabbbbccccdddd"'));
    h.view.listeners.get('click')![0](clickEvent({ action: 'resume', 'task-id': TASK_ID }));
    await vi.waitFor(() => expect(h.view.innerHTML).toContain('续跑请求已受理'));
    expect(h.view.innerHTML).toContain(`<p class="feedback__note">${SPAWNED_NOTE_PREFIX}）——状态以任务页为准，子进程 CAS 失败时日志留因</p>`);
    expect(h.view.innerHTML).not.toContain('undefined');
    expect(h.view.innerHTML).toContain(`data-log-url="${RESUME_LOG_PATH}"`);
    handle.destroy();
  });
});

// ---------- #17 任务工作台 tasksPage.ts:160（取消响应缺 mode） ----------

describe('TASK-376 续跑日志族 · 任务工作台（tasksPage.ts:160）取消响应缺 mode', () => {
  it('#17 取消应答无 mode：成功条回退占位「取消成功（mode=—）」；镜像：带 mode 的应答如实显示', async () => {
    let withMode = false;
    const h = listCtx('queued', async () => jsonResponse(withMode ? { ok: true, taskId: TASK_ID, mode: 'graceful' } : { ok: true, taskId: TASK_ID }));
    const handle = mountTasksPage(h.ctx, {});
    await vi.waitFor(() => expect(h.view.innerHTML).toContain('title="task-aaaabbbbccccdddd"'));
    const click = () => h.view.listeners.get('click')![0](clickEvent({ action: 'cancel', 'task-id': TASK_ID, 'task-status': 'queued' }));
    click();
    await vi.waitFor(() => expect(h.view.innerHTML).toContain('取消成功（mode=—）'));
    expect(h.posts).toEqual([{ path: CANCEL_PATH, body: { mode: 'graceful' } }]);
    expect(h.view.innerHTML).not.toContain('undefined');
    withMode = true;
    click();
    await vi.waitFor(() => expect(h.view.innerHTML).toContain('取消成功（mode=graceful）'));
    expect(h.view.innerHTML).not.toContain('mode=—');
    handle.destroy();
  });
});
