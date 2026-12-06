import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mountApprovalsPage } from '../src/portal/ui/approvalsPage.js';
import { createObserveCache } from '../src/portal/ui/observeCache.js';
import { mountObserveOverviewPage } from '../src/portal/ui/observeOverviewPage.js';
import type { PageCtx } from '../src/portal/ui/pageCtx.js';
import { mountTaskDetailPage } from '../src/portal/ui/taskDetailPage.js';
import { mountTasksPage } from '../src/portal/ui/tasksPage.js';
import {
  fakeTimerHost,
  jsonResponse,
  makeSessionStorageStub,
  stubDoc,
  stubViewEl,
  type FakeTimer,
  type StubDoc,
  type StubEl,
} from './wp7-3-mount-stubs.js';

// 每日优化第九十二批（TASK-374）：C 类 branches 加固 · portal/ui shape 族 · list-shape（#17-#23）。
// 范围 = 列表读面「成功但应答形状不合规」的降级分支（归档 v4「## C」节）：
//   tasksPage:37/111 · approvalsPage:23 · observeOverviewPage:47/52 · taskDetailPage:70/77。
// 只加测试、零 src 改动：桩写法沿用 tests/wp91-ui-api-fail.test.ts（node 环境无 DOM，view/doc/timerHost 全注入）。
// 每个用例断言回退后的可观察渲染结果（空态 / 计数归零 / 标题总数 / 分页器 / 占位）。
// 「不出现」类负向断言均放在被断言对象有真实来源的镜像场景里（行确在应答内，只是挂在非契约键下）。

const NOW = Date.parse('2026-10-01T12:00:00.000Z');
const TASKS_PATH = '/api/tasks?limit=100';
const LIST_PATH = '/api/tasks?limit=20&offset=0';
const CAPS_PATH = '/api/capabilities';
const PENDING_PATH = '/api/approvals?pending=true';

type FetchImpl = (path: string, init?: RequestInit) => Promise<Response>;

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function makeCtx(fetchImpl: FetchImpl): { ctx: PageCtx; view: StubEl; doc: StubDoc; timers: FakeTimer[] } {
  const view = stubViewEl();
  const doc = stubDoc();
  const { host, timers } = fakeTimerHost();
  return {
    ctx: {
      doc: doc as unknown as Document,
      view: view as unknown as HTMLElement,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      timerHost: host,
      confirmBox: () => true,
      now: () => NOW,
    },
    view, doc, timers,
  };
}

beforeEach(() => {
  vi.stubGlobal('sessionStorage', makeSessionStorageStub({ 'shanhai-portal-token': 'tok-wp92' }));
  vi.stubGlobal('location', { hash: '#/' });
});
afterEach(() => { vi.unstubAllGlobals(); });

// ---------- fixtures ----------

function taskRow(agentId: string): Record<string, unknown> {
  return { taskId: `t-${agentId}`, agentId, status: 'queued', createdAt: '2026-10-01T10:00:00.000Z', endedAt: null, attemptCount: 0, modelCallCount: 0, tokensUsed: 0 };
}

function capRow(capabilityId: string, status = 'candidate'): Record<string, unknown> {
  return {
    capabilityId,
    agentId: 'ag-charlie',
    kind: 'capability',
    origin: 'derived',
    statement: '能稳定完成 shell 调用',
    statementDigest: 'digest-abc',
    status,
    evidenceRefs: ['task:t-1'],
    evidencePending: false,
    createdAt: '2026-10-01T09:00:00.000Z',
    decidedAt: null,
    decidedBy: null,
  };
}

function approvalRow(): Record<string, unknown> {
  return { requestId: 'req-11112222', taskId: 'task-1', toolId: 'shell', decision: 'pending', requestedAt: '2026-10-01T11:00:00.000Z', timeoutAt: '2026-10-01T12:00:00.000Z', taskStatus: 'paused', timeoutRemainingMs: 600000 };
}

// ---------- #17-#18 任务工作台 tasksPage.ts:37/111 ----------

describe('TASK-374 shape 族 · 任务工作台（tasksPage.ts:37/111）列表应答形状', () => {
  it('#17 列表应答为不含 tasks 键的对象（镜像：同一行确在统计源应答内）：列表降级为空态，统计卡照常', async () => {
    const { ctx, view, timers } = makeCtx(async (path) => {
      if (path === TASKS_PATH) return jsonResponse({ tasks: [taskRow('ag-bravo')], total: 1 });
      if (path === LIST_PATH) return jsonResponse({ total: 1 });
      throw new Error(`未预期的请求：${path}`);
    });
    const handle = mountTasksPage(ctx, {});
    await vi.waitFor(() => expect(view.innerHTML).toContain('当前筛选无任务'));
    // 统计源不受影响：排队中 1（该行有真实来源，只是不进列表）
    expect(view.innerHTML).toMatch(/data-status="queued"[^>]*><span class="stat-card__value">1<\/span>/);
    expect(view.innerHTML).not.toContain('<tbody>'); // 列表区无表格行
    expect(view.innerHTML).not.toContain('href="#/tasks/t-ag-bravo"');
    expect(view.innerHTML).not.toContain('role="alert"');
    expect(timers).toHaveLength(1); // 非 401：轮询继续
    handle.destroy();
  });

  it('#18 列表应答 total 非数值（字符串）：总数回退为本页行数，标题如实、不出分页器', async () => {
    const { ctx, view } = makeCtx(async (path) => {
      if (path === TASKS_PATH) return jsonResponse({ tasks: [taskRow('ag-bravo'), taskRow('ag-charlie')], total: 2 });
      if (path === LIST_PATH) return jsonResponse({ tasks: [taskRow('ag-bravo'), taskRow('ag-charlie')], total: '999' });
      throw new Error(`未预期的请求：${path}`);
    });
    const handle = mountTasksPage(ctx, {});
    await vi.waitFor(() => expect(view.innerHTML).toContain('任务列表（第 1 页 / 共 2 条）'));
    expect(view.innerHTML).toContain('href="#/tasks/t-ag-bravo"');
    expect(view.innerHTML).toContain('href="#/tasks/t-ag-charlie"');
    expect(view.innerHTML).not.toContain('共 999 条');
    expect(view.innerHTML).not.toContain('class="pager"'); // 2 行 → 1 页 → 无分页器（不按字符串总数冒充多页）
    handle.destroy();
  });
});

// ---------- #19 审批列表 approvalsPage.ts:23 ----------

describe('TASK-374 shape 族 · 审批列表（approvalsPage.ts:23）列表应答形状', () => {
  it('#19 审批接口应答为非数组（镜像：行确在应答内）：待办视图降级为空态「暂无待办审批」', async () => {
    const { ctx, view, timers } = makeCtx(async (path) => {
      if (path === PENDING_PATH) return jsonResponse({ requests: [approvalRow()] });
      throw new Error(`未预期的请求：${path}`);
    });
    const handle = mountApprovalsPage(ctx, {});
    await vi.waitFor(() => expect(view.innerHTML).toContain('暂无待办审批'));
    expect(view.innerHTML).not.toContain('req-11112222');
    expect(view.innerHTML).not.toContain('role="alert"');
    expect(timers).toHaveLength(1);
    handle.destroy();
  });
});

// ---------- #20-#21 观测·总控 observeOverviewPage.ts:47/52 ----------

describe('TASK-374 shape 族 · 观测·总控（observeOverviewPage.ts:47/52）审批 / 能力应答形状', () => {
  function harness(approvalsBody: unknown, capsBody: unknown) {
    const made = makeCtx(async (path) => {
      if (path === TASKS_PATH) return jsonResponse({ tasks: [{ taskId: 'task-aaaa1111', agentId: 'ag-1', status: 'running', createdAt: '2026-10-01T11:50:00.000Z', endedAt: null }], total: 1 });
      if (path === PENDING_PATH) return jsonResponse(approvalsBody);
      if (path === CAPS_PATH) return jsonResponse(capsBody);
      throw new Error(`未预期的请求：${path}`);
    });
    return { ...made, clock: { now: NOW } };
  }

  it('#20 审批接口应答为非数组（镜像：行确在应答内）：待决议归零、提示「当前无待办审批」，任务卡不受影响', async () => {
    const h = harness({ requests: [approvalRow()] }, [capRow('cap-00003333')]);
    const handle = mountObserveOverviewPage(h.ctx, { cache: createObserveCache(() => h.clock.now) });
    await vi.waitFor(() => expect(h.view.innerHTML).toContain('task-aaaa'));
    expect(h.view.innerHTML).toMatch(/stat-card__value">0<\/span><span class="stat-card__label">待决议/);
    expect(h.view.innerHTML).toContain('当前无待办审批');
    expect(h.view.innerHTML).not.toContain('req-11112222'); // 时间线亦无审批条目
    expect(h.view.innerHTML).not.toContain('最老待办');
    expect(h.view.innerHTML).not.toContain('role="alert"');
    handle.destroy();
  });

  it('#21 能力接口应答为非数组（镜像：两行确在应答内）：能力三卡归零置灰，任务 / 待办卡不受影响', async () => {
    const h = harness([approvalRow()], { items: [capRow('cap-00003333'), capRow('cap-00004444', 'active')] });
    const handle = mountObserveOverviewPage(h.ctx, { cache: createObserveCache(() => h.clock.now) });
    await vi.waitFor(() => expect(h.view.innerHTML).toContain('task-aaaa'));
    for (const label of ['待确认', '已生效', '已退场']) {
      expect(h.view.innerHTML).toContain(`<div class="stat-card stat-card--muted"><span class="stat-card__value">0</span><span class="stat-card__label">${label}</span></div>`);
    }
    expect(h.view.innerHTML).toMatch(/stat-card__value">1<\/span><span class="stat-card__label">待决议/);
    expect(h.view.innerHTML).not.toContain('role="alert"');
    handle.destroy();
  });
});

// ---------- #22-#23 任务详情 taskDetailPage.ts:70/77 ----------

const TD_TASK_ID = 'task-aaaabbbbccccdddd';
const TD_TASK_PATH = `/api/tasks/${TD_TASK_ID}`;
const TD_EVENTS_PATH = `${TD_TASK_PATH}/events`;
const TD_EVIDENCE_PATH = `${TD_TASK_PATH}/evidence`;

const tdTask = {
  taskId: TD_TASK_ID,
  agentId: 'ag-1',
  agentVersionId: 'ver-9',
  specContentHash: 'hash-1',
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

const tdEvidence = { ok: true, taskId: TD_TASK_ID, trace: { eventIds: ['evt-11112222'] }, failures: [], memories: [] };

function tdChildRow(taskId: string): Record<string, unknown> {
  return { taskId, status: 'queued', agentId: 'ag-1', createdAt: '2026-10-01T10:00:00.000Z', endedAt: null, parentTaskId: TD_TASK_ID };
}

describe('TASK-374 shape 族 · 任务详情（taskDetailPage.ts:70/77）事件 / 子任务应答形状', () => {
  /** 挂载并等首轮四读面落定；信号取头部任务 ID（任务读面成功即渲染） */
  async function mountDetail(eventsBody: unknown, childrenBody: unknown): Promise<{ view: StubEl; reads: string[]; timers: FakeTimer[]; destroy: () => void }> {
    const reads: string[] = [];
    const { ctx, view, timers } = makeCtx(async (path) => {
      reads.push(path);
      if (path === TD_TASK_PATH) return jsonResponse(tdTask);
      if (path === TD_EVENTS_PATH) return jsonResponse(eventsBody);
      if (path === TD_EVIDENCE_PATH) return jsonResponse(tdEvidence);
      if (path === TASKS_PATH) return jsonResponse(childrenBody);
      throw new Error(`未预期的请求：${path}`);
    });
    const handle = mountTaskDetailPage(ctx, TD_TASK_ID);
    await vi.waitFor(() => expect(view.innerHTML).toContain(`data-id="${TD_TASK_ID}"`));
    await vi.waitFor(() => expect(reads).toHaveLength(4));
    await flush();
    return { view, reads, timers, destroy: () => handle.destroy() };
  }

  it('#22 事件接口成功但应答非数组（镜像：事件确在应答内）：事件流降级为空态「暂无事件」，其余读面照常', async () => {
    const { view, reads, timers, destroy } = await mountDetail({ events: [{ eventId: 'evt-11112222', eventType: 'task_created', timestamp: '2026-10-01T10:00:00.000Z', callNo: 0, callKind: null, attemptNo: 1 }] }, { tasks: [tdChildRow('task-child0001')], total: 1 });
    expect([...reads].sort()).toEqual([TD_TASK_PATH, TD_EVENTS_PATH, TD_EVIDENCE_PATH, TASKS_PATH].sort()); // 四读面各一次：事件接口成功（非失败停留）
    expect(view.innerHTML).toContain('暂无事件');
    expect(view.innerHTML).not.toContain('task_created');
    expect(view.innerHTML).not.toContain('data-event-type'); // 事件类型过滤器亦不出现
    expect(view.innerHTML).toContain(`task:${TD_TASK_ID}`); // 证据区照常
    expect(view.innerHTML).toContain('子任务（1，基于最近 100 条前端聚合）'); // 子任务区照常
    expect(view.innerHTML).not.toContain('role="alert"');
    expect(timers).toHaveLength(1);
    destroy();
  });

  it('#23 子任务应答 tasks 非数组（镜像：子行确在应答内）：关联区降级为空态「无关联任务」，其余读面照常', async () => {
    const { view, timers, destroy } = await mountDetail([{ eventId: 'evt-11112222', eventType: 'task_created', timestamp: '2026-10-01T10:00:00.000Z', callNo: 0, callKind: null, attemptNo: 1 }], { items: [tdChildRow('task-child0001')], total: 1 });
    expect(view.innerHTML).toContain('无关联任务');
    expect(view.innerHTML).not.toContain('task-child0001');
    expect(view.innerHTML).toContain('task_created'); // 事件流照常
    expect(view.innerHTML).toContain(`task:${TD_TASK_ID}`); // 证据区照常
    expect(view.innerHTML).not.toContain('role="alert"');
    expect(timers).toHaveLength(1);
    destroy();
  });
});
