import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mountAgentDetailPage, mountAgentsPage } from '../src/portal/ui/agentsPage.js';
import { createObserveCache } from '../src/portal/ui/observeCache.js';
import { mountObserveCapabilitiesPage } from '../src/portal/ui/observeCapabilitiesPage.js';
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

// 每日优化第九十三批（TASK-376）：C 类 branches 加固 · portal/ui visibility 族 6 条路径 / 6 位置。
// 范围 = 六个页面控制器 onVisibility 的「事件 target 无布尔 hidden → 回退 ctx.doc.hidden」分支（归档 v5「## C」节）：
//   agentsPage:93 / :210 · observeCapabilitiesPage:158 · observeOverviewPage:128 · taskDetailPage:170 · tasksPage:218。
// 只加测试、零 src 改动：桩写法沿用 tests/wp7-3-mount-stubs.js（node 环境无 DOM，view/doc/timerHost 全注入）。
// 每个用例断言回退求值后的可观察行为：doc.hidden=true → 待发计时器被清且不发请求（暂停）；
// doc.hidden=false → 立即重拉一次并重新排程（恢复）。两态在同一挂载上镜像，负向断言（计时器为 0 / 请求数不变）有真实来源。

const NOW = Date.parse('2026-10-01T12:00:00.000Z');
const TASKS_PATH = '/api/tasks?limit=100';
const CAPS_PATH = '/api/capabilities';

type FetchImpl = (path: string, init?: RequestInit) => Promise<Response>;

/** 宏任务边界：放空在途微任务链（mock 均为已决议 Promise） */
function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

interface Mounted {
  ctx: PageCtx;
  view: StubEl;
  doc: StubDoc;
  timers: FakeTimer[];
  /** 累计请求次数（全部读面合计） */
  reads(): number;
}

function mount(fetchImpl: FetchImpl, now: () => number = () => NOW): Mounted {
  const view = stubViewEl();
  const doc = stubDoc();
  const { host, timers } = fakeTimerHost();
  let reads = 0;
  const counted: FetchImpl = async (path, init) => {
    reads += 1;
    return fetchImpl(path, init);
  };
  const ctx: PageCtx = {
    doc: doc as unknown as Document,
    view: view as unknown as HTMLElement,
    fetchImpl: counted as unknown as typeof fetch,
    timerHost: host,
    confirmBox: () => true,
    now,
  };
  return { ctx, view, doc, timers, reads: () => reads };
}

/**
 * 回退分支的可观察行为断言：事件不带布尔 target.hidden 时，两态都取 ctx.doc.hidden。
 * 调用前须已等到首轮渲染（计时器在册）。
 */
async function assertDocHiddenFallback(m: Mounted, destroy: () => void): Promise<void> {
  const onVis = m.doc.listeners.get('visibilitychange')![0];
  expect(m.timers).toHaveLength(1); // 可见态：轮询计时器在册
  const readsBefore = m.reads();
  m.doc.hidden = true;
  onVis({ target: {} }); // target.hidden 非布尔 → 回退 doc.hidden=true → 不可见暂停
  await flush();
  expect(m.timers).toHaveLength(0); // 待发计时器被清
  expect(m.reads()).toBe(readsBefore); // 暂停期间不发请求
  m.doc.hidden = false;
  onVis({ target: {} }); // target.hidden 非布尔 → 回退 doc.hidden=false → 恢复可见：立即拉一次并重启周期
  await vi.waitFor(() => expect(m.reads()).toBeGreaterThan(readsBefore));
  await flush();
  expect(m.timers).toHaveLength(1); // 周期重启
  destroy();
}

beforeEach(() => {
  vi.stubGlobal('sessionStorage', makeSessionStorageStub({ 'shanhai-portal-token': 'tok-wp93' }));
  vi.stubGlobal('location', { hash: '#/' });
});
afterEach(() => { vi.unstubAllGlobals(); });

// ---------- fixtures ----------

function taskRow(taskId: string, agentId = 'ag-bravo', status = 'queued'): Record<string, unknown> {
  return { taskId, agentId, status, createdAt: '2026-10-01T10:00:00.000Z', endedAt: null };
}

const AGENT_ID = 'ag-alpha-0001';
const AGENT_BASE = `/api/agents/${AGENT_ID}`;

const agentCard = {
  agentId: AGENT_ID,
  versionId: 'ver-1',
  specVersion: '1.0',
  contentHash: 'hash-abc',
  mission: { responsibilities: ['负责示例职责'] },
  nonGoals: ['不负责其它'],
  tools: [],
  inputContract: { digest: 'd-in', type: 'json' },
  outputContract: { digest: 'd-out', type: 'json' },
  budgets: { maxModelCalls: 3 },
  approvalPolicy: { timeoutMs: 60_000 },
  evolutionPolicy: {},
};

const agentInsight = {
  generatedAt: '2026-10-01T11:00:00.000Z',
  versionId: 'ver-1',
  declared: { mission: { responsibilities: ['负责示例职责'] }, nonGoals: ['不负责其它'] },
  assertions: { active: { counts: { capability: 0, limitation: 0 }, entries: [] }, openCandidates: { total: 0, evidencePending: 0 } },
  behavior: { since: '2026-09-01T00:00:00.000Z', status: 'ok' },
};

const agentReport = { agentId: AGENT_ID, groups: [], promoteCriteria: { status: 'no-canary' }, sideColumns: { approvalTimeoutCount: 0 }, healthPanel: { triggered: false, note: '健康面板未触发' } };

const DETAIL_TASK_ID = 'task-aaaabbbbccccdddd';
const DETAIL_TASK_PATH = `/api/tasks/${DETAIL_TASK_ID}`;

const detailTask = {
  taskId: DETAIL_TASK_ID,
  agentId: 'ag-bravo',
  agentVersionId: 'ver-9',
  input: JSON.stringify({ goal: 'x' }, null, 2),
  status: 'running',
  attemptCount: 1,
  modelCallCount: 3,
  tokensUsed: 98765,
  createdAt: '2026-10-01T10:00:00.000Z',
  endedAt: null,
  cancelReason: null,
  parentTaskId: null,
};

const detailEvents = [{ eventId: 'evt-11112222', eventType: 'task_created', timestamp: '2026-10-01T10:00:00.000Z', callNo: 0, callKind: null, attemptNo: 1 }];

const detailEvidence = { ok: true, taskId: DETAIL_TASK_ID, trace: { eventIds: [] }, failures: [], memories: [] };

// ---------- #1 Agent 目录 agentsPage.ts:93 ----------

describe('TASK-376 visibility 族 · Agent 目录（agentsPage.ts:93）', () => {
  it('#1 visibilitychange 事件无 target.hidden：回退 ctx.doc.hidden——true 暂停（清计时器、不发请求），false 恢复（立即重拉 + 重排程）', async () => {
    const m = mount(async (path) => {
      if (path === TASKS_PATH) return jsonResponse({ tasks: [taskRow('task-aaaabbbb')], total: 1 });
      if (path === CAPS_PATH) return jsonResponse([]);
      throw new Error(`未预期的请求：${path}`);
    });
    const handle = mountAgentsPage(m.ctx);
    await vi.waitFor(() => expect(m.view.innerHTML).toContain('title="ag-bravo">ag-bravo</td>'));
    await assertDocHiddenFallback(m, () => handle.destroy());
  });
});

// ---------- #2 Agent 详情 agentsPage.ts:210 ----------

describe('TASK-376 visibility 族 · Agent 详情（agentsPage.ts:210）', () => {
  it('#2 visibilitychange 事件无 target.hidden：回退 ctx.doc.hidden——true 暂停，false 恢复（四读面整组重拉）', async () => {
    const m = mount(async (path) => {
      if (path === `${AGENT_BASE}/card`) return jsonResponse(agentCard);
      if (path === `${AGENT_BASE}/insight`) return jsonResponse(agentInsight);
      if (path === `${AGENT_BASE}/trend`) return jsonResponse({ bucket: 'day', buckets: [] });
      if (path === `${AGENT_BASE}/report`) return jsonResponse(agentReport);
      throw new Error(`未预期的请求：${path}`);
    });
    const handle = mountAgentDetailPage(m.ctx, AGENT_ID, {});
    await vi.waitFor(() => expect(m.view.innerHTML).toContain(`<dd class="mono">${AGENT_ID}</dd>`));
    await vi.waitFor(() => expect(m.reads()).toBe(4)); // 首轮四读面到齐后再测可见性回退
    await assertDocHiddenFallback(m, () => handle.destroy());
    expect(m.reads()).toBe(8); // 恢复可见：四读面整组重拉一次
  });
});

// ---------- #3 观测·能力 observeCapabilitiesPage.ts:158 ----------

describe('TASK-376 visibility 族 · 观测·能力（observeCapabilitiesPage.ts:158）', () => {
  it('#3 visibilitychange 事件无 target.hidden：回退 ctx.doc.hidden——true 暂停，false 恢复', async () => {
    const m = mount(async (path) => {
      if (path === TASKS_PATH) return jsonResponse({ tasks: [taskRow('task-aaaabbbb')], total: 1 });
      if (path === CAPS_PATH) return jsonResponse([]);
      throw new Error(`未预期的请求：${path}`);
    });
    const handle = mountObserveCapabilitiesPage(m.ctx, {});
    await vi.waitFor(() => expect(m.view.innerHTML).toContain('<option value="ag-bravo"'));
    await assertDocHiddenFallback(m, () => handle.destroy());
  });
});

// ---------- #4 观测·总控 observeOverviewPage.ts:128 ----------

describe('TASK-376 visibility 族 · 观测·总控（observeOverviewPage.ts:128）', () => {
  it('#4 visibilitychange 事件无 target.hidden：回退 ctx.doc.hidden——true 暂停，false 恢复（越过缓存 TTL 后重拉）', async () => {
    const clock = { now: NOW };
    const m = mount(async (path) => {
      if (path === TASKS_PATH) return jsonResponse({ tasks: [taskRow('task-aaaa1111', 'ag-1', 'running')], total: 1 });
      if (path === '/api/approvals?pending=true') return jsonResponse([]);
      if (path === CAPS_PATH) return jsonResponse([]);
      throw new Error(`未预期的请求：${path}`);
    }, () => clock.now);
    const handle = mountObserveOverviewPage(m.ctx, { cache: createObserveCache(() => clock.now) });
    await vi.waitFor(() => expect(m.view.innerHTML).toContain('title="task-aaaa1111"'));
    clock.now = NOW + 10_000; // 越过 5s 缓存 TTL：恢复可见后的重拉须真正发请求
    await assertDocHiddenFallback(m, () => handle.destroy());
  });
});

// ---------- #5 任务详情 taskDetailPage.ts:170 ----------

describe('TASK-376 visibility 族 · 任务详情（taskDetailPage.ts:170）', () => {
  it('#5 visibilitychange 事件无 target.hidden：回退 ctx.doc.hidden——true 暂停，false 恢复（四读面整组重拉）', async () => {
    const m = mount(async (path) => {
      if (path === DETAIL_TASK_PATH) return jsonResponse(detailTask);
      if (path === `${DETAIL_TASK_PATH}/events`) return jsonResponse(detailEvents);
      if (path === `${DETAIL_TASK_PATH}/evidence`) return jsonResponse(detailEvidence);
      if (path === TASKS_PATH) return jsonResponse({ tasks: [], total: 0 });
      throw new Error(`未预期的请求：${path}`);
    });
    const handle = mountTaskDetailPage(m.ctx, DETAIL_TASK_ID);
    await vi.waitFor(() => expect(m.view.innerHTML).toContain('task_created'));
    await vi.waitFor(() => expect(m.reads()).toBe(4));
    await assertDocHiddenFallback(m, () => handle.destroy());
    expect(m.reads()).toBe(8);
  });
});

// ---------- #6 任务工作台 tasksPage.ts:218 ----------

describe('TASK-376 visibility 族 · 任务工作台（tasksPage.ts:218）', () => {
  it('#6 visibilitychange 事件无 target.hidden：回退 ctx.doc.hidden——true 暂停，false 恢复（两读面整组重拉）', async () => {
    const m = mount(async (path) => {
      if (path === TASKS_PATH) return jsonResponse({ tasks: [taskRow('task-aaaabbbb')], total: 1 });
      if (path === '/api/tasks?limit=20&offset=0') return jsonResponse({ tasks: [taskRow('task-aaaabbbb')], total: 1 });
      throw new Error(`未预期的请求：${path}`);
    });
    const handle = mountTasksPage(m.ctx, {});
    await vi.waitFor(() => expect(m.view.innerHTML).toContain('title="task-aaaabbbb"'));
    await vi.waitFor(() => expect(m.reads()).toBe(2));
    await assertDocHiddenFallback(m, () => handle.destroy());
    expect(m.reads()).toBe(4);
  });
});
