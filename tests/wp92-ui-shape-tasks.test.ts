import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mountAgentsPage } from '../src/portal/ui/agentsPage.js';
import { createObserveCache } from '../src/portal/ui/observeCache.js';
import { mountObserveCapabilitiesPage } from '../src/portal/ui/observeCapabilitiesPage.js';
import { mountObserveOverviewPage } from '../src/portal/ui/observeOverviewPage.js';
import type { PageCtx } from '../src/portal/ui/pageCtx.js';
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

// 每日优化第九十二批（TASK-374）：C 类 branches 加固 · portal/ui shape 族 · tasks-shape（#1-#5）。
// 范围 = tasks 读面「成功但应答形状不合规」的降级分支（归档 v4「## C」节）：
//   agentsPage:74 · observeCapabilitiesPage:44 · observeOverviewPage:42/116/117。
// 只加测试、零 src 改动：桩写法沿用 tests/wp91-ui-api-fail.test.ts（node 环境无 DOM，view/doc/timerHost 全注入）。
// 每个用例断言回退后的可观察渲染结果（目录行 / 选择器选项 / 统计卡 / 时间线 / 注记）。
// 「不出现」类负向断言均放在被断言对象有真实来源的镜像场景里（应答内确有该行，只是挂在非契约键下）。

const NOW = Date.parse('2026-10-01T12:00:00.000Z');
const TASKS_PATH = '/api/tasks?limit=100';
const CAPS_PATH = '/api/capabilities';
const PENDING_PATH = '/api/approvals?pending=true';

type FetchImpl = (path: string, init?: RequestInit) => Promise<Response>;

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

interface Ctx {
  ctx: PageCtx;
  view: StubEl;
  doc: StubDoc;
  timers: FakeTimer[];
}

function makeCtx(fetchImpl: FetchImpl): Ctx {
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

/** 请求计数器：hit 供桩内计数（返回本次序号），get 只读当前计数 */
function counter(): { hit(path: string): number; get(path: string): number } {
  const counts = new Map<string, number>();
  return {
    hit: (path) => { const n = (counts.get(path) ?? 0) + 1; counts.set(path, n); return n; },
    get: (path) => counts.get(path) ?? 0,
  };
}

beforeEach(() => {
  vi.stubGlobal('sessionStorage', makeSessionStorageStub({ 'shanhai-portal-token': 'tok-wp92' }));
  vi.stubGlobal('location', { hash: '#/' });
});
afterEach(() => { vi.unstubAllGlobals(); });

// ---------- fixtures（形状以各页面消费侧类型与既有桩为准） ----------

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

function taskRow(agentId: string): Record<string, unknown> {
  return { taskId: `t-${agentId}`, agentId, status: 'queued', createdAt: '2026-10-01T10:00:00.000Z', endedAt: null };
}

// ---------- #1 Agent 目录 agentsPage.ts:74 ----------

describe('TASK-374 shape 族 · Agent 目录（agentsPage.ts:74）tasks 应答形状', () => {
  it('#1a tasks 应答为裸数组：直接作为任务行参与双源聚合，目录含任务源独有的 Agent', async () => {
    const { ctx, view } = makeCtx(async (path) => {
      if (path === TASKS_PATH) return jsonResponse([taskRow('ag-bravo')]);
      if (path === CAPS_PATH) return jsonResponse([capRow('cap-00001111', 'active')]);
      throw new Error(`未预期的请求：${path}`);
    });
    const handle = mountAgentsPage(ctx);
    await vi.waitFor(() => expect(view.innerHTML).toContain('ag-charlie'));
    expect(view.innerHTML).toContain('<td class="mono" title="ag-bravo">ag-bravo</td>');
    expect(view.innerHTML).toContain('<td class="mono" title="ag-charlie">ag-charlie</td>');
    expect(view.innerHTML).toContain('<td>待确认 0 / 已生效 1 / 已退场 0</td>');
    expect(view.innerHTML).not.toContain('暂无 Agent 数据');
    expect(view.innerHTML).not.toContain('role="alert"');
    handle.destroy();
  });

  it('#1b tasks 应答为不含 tasks 键的对象：任务源按空处理，目录仅由能力源聚合（镜像：ag-bravo 确在应答内）', async () => {
    const { ctx, view } = makeCtx(async (path) => {
      if (path === TASKS_PATH) return jsonResponse({ items: [taskRow('ag-bravo')], total: 1 });
      if (path === CAPS_PATH) return jsonResponse([capRow('cap-00001111', 'active')]);
      throw new Error(`未预期的请求：${path}`);
    });
    const handle = mountAgentsPage(ctx);
    await vi.waitFor(() => expect(view.innerHTML).toContain('ag-charlie'));
    expect(view.innerHTML).toContain('<td class="mono" title="ag-charlie">ag-charlie</td>');
    expect(view.innerHTML).not.toContain('ag-bravo'); // 非契约键 items 下的行不进入目录
    expect(view.innerHTML).not.toContain('暂无 Agent 数据');
    expect(view.innerHTML).not.toContain('role="alert"');
    handle.destroy();
  });
});

// ---------- #2 观测·能力 observeCapabilitiesPage.ts:44 ----------

describe('TASK-374 shape 族 · 观测·能力（observeCapabilitiesPage.ts:44）tasks 应答形状', () => {
  it('#2a tasks 应答为裸数组：选择器含任务源独有的 Agent，矩阵照常渲染', async () => {
    const { ctx, view } = makeCtx(async (path) => {
      if (path === TASKS_PATH) return jsonResponse([taskRow('ag-bravo')]);
      if (path === CAPS_PATH) return jsonResponse([capRow('cap-00002222')]);
      throw new Error(`未预期的请求：${path}`);
    });
    const handle = mountObserveCapabilitiesPage(ctx, {});
    await vi.waitFor(() => expect(view.innerHTML).toContain('title="cap-00002222"'));
    expect(view.innerHTML).toContain('<option value="ag-bravo">ag-bravo</option>');
    expect(view.innerHTML).toContain('<option value="ag-charlie">ag-charlie</option>');
    handle.destroy();
  });

  it('#2b tasks 应答为不含 tasks 键的对象：选择器仅由能力源聚合（镜像：ag-bravo 确在应答内）', async () => {
    const { ctx, view } = makeCtx(async (path) => {
      if (path === TASKS_PATH) return jsonResponse({ items: [taskRow('ag-bravo')], total: 1 });
      if (path === CAPS_PATH) return jsonResponse([capRow('cap-00002222')]);
      throw new Error(`未预期的请求：${path}`);
    });
    const handle = mountObserveCapabilitiesPage(ctx, {});
    await vi.waitFor(() => expect(view.innerHTML).toContain('title="cap-00002222"'));
    expect(view.innerHTML).toContain('<option value="ag-charlie">ag-charlie</option>');
    expect(view.innerHTML).not.toContain('<option value="ag-bravo"'); // 非契约键 items 下的行不进入选择器
    expect(view.innerHTML).not.toContain('暂无 Agent 数据');
    handle.destroy();
  });
});

// ---------- #3-#5 观测·总控 observeOverviewPage.ts:42/116/117 ----------

function ovTaskRow(taskId: string, status: string): Record<string, unknown> {
  return { taskId, agentId: 'ag-1', status, createdAt: '2026-10-01T11:50:00.000Z', endedAt: status === 'running' ? null : '2026-10-01T11:55:00.000Z' };
}

function ovApprovalRow(): Record<string, unknown> {
  return { requestId: 'req-11112222', taskId: 'task-1', toolId: 'shell', decision: 'pending', requestedAt: '2026-10-01T11:00:00.000Z', timeoutAt: '2026-10-01T12:00:00.000Z', taskStatus: 'paused', timeoutRemainingMs: 600000 };
}

const OV_TASKS = [ovTaskRow('task-aaaa1111', 'running'), ovTaskRow('task-cccc2222', 'succeeded')];

describe('TASK-374 shape 族 · 观测·总控（observeOverviewPage.ts:42/116/117）tasks 应答形状', () => {
  function harness(tasksBody: () => unknown): Ctx & { reads: ReturnType<typeof counter>; clock: { now: number } } {
    const reads = counter();
    const made = makeCtx(async (path) => {
      reads.hit(path);
      if (path === TASKS_PATH) return jsonResponse(tasksBody());
      if (path === PENDING_PATH) return jsonResponse([ovApprovalRow()]);
      if (path === CAPS_PATH) return jsonResponse([capRow('cap-00003333'), capRow('cap-00004444', 'active')]);
      throw new Error(`未预期的请求：${path}`);
    });
    return { ...made, reads, clock: { now: NOW } };
  }

  it('#3a tasks 应答为裸数组：直接作为时间线任务行，合计卡 = 行数', async () => {
    const h = harness(() => OV_TASKS);
    const handle = mountObserveOverviewPage(h.ctx, { cache: createObserveCache(() => h.clock.now) });
    await vi.waitFor(() => expect(h.view.innerHTML).toContain('task-aaaa'));
    expect(h.view.innerHTML).toMatch(/stat-card__value">2<\/span><span class="stat-card__label">合计/);
    expect(h.view.innerHTML).not.toContain('role="alert"');
    handle.destroy();
  });

  it('#3b tasks 应答为不含 tasks 键的对象：任务行按空处理，合计 0，待办卡不受影响（镜像：两行确在应答内）', async () => {
    const h = harness(() => ({ items: OV_TASKS, total: 2 }));
    const handle = mountObserveOverviewPage(h.ctx, { cache: createObserveCache(() => h.clock.now) });
    await vi.waitFor(() => expect(h.view.innerHTML).toContain('req-11112222'));
    expect(h.view.innerHTML).toMatch(/stat-card__value">0<\/span><span class="stat-card__label">合计/);
    expect(h.view.innerHTML).not.toContain('task-aaaa'); // 非契约键 items 下的行不进入时间线
    expect(h.view.innerHTML).toMatch(/stat-card__value">1<\/span><span class="stat-card__label">待决议/);
    handle.destroy();
  });

  /** 第二轮重拉：越过 5s 缓存 TTL 后触发轮询；待办数 1→2 作为「本轮确已重渲染」的信号 */
  function secondRound(h: ReturnType<typeof harness>): void {
    h.clock.now = NOW + 10_000;
    h.timers[0].fn();
  }

  it('#4 tasks 应答为非对象（null）：total 取不到 → 合计回退为本轮行数 0，上一轮「基于最近 100 条」注记消失', async () => {
    let round = 1;
    const h = harness(() => (round === 1 ? { tasks: OV_TASKS, total: 250 } : null));
    const handle = mountObserveOverviewPage(h.ctx, { cache: createObserveCache(() => h.clock.now) });
    // 第一轮：服务端 total 250 > 100 → 注记出现（确立注记在本场景内有真实来源）
    await vi.waitFor(() => expect(h.view.innerHTML).toContain('基于最近 100 条'));
    expect(h.reads.get(PENDING_PATH)).toBe(1);
    round = 2;
    secondRound(h);
    await vi.waitFor(() => expect(h.reads.get(TASKS_PATH)).toBe(2));
    await vi.waitFor(() => expect(h.view.innerHTML).not.toContain('基于最近 100 条'));
    await flush();
    expect(h.view.innerHTML).toMatch(/stat-card__value">0<\/span><span class="stat-card__label">合计/);
    expect(h.view.innerHTML).not.toContain('task-aaaa');
    expect(h.view.innerHTML).not.toContain('role="alert"');
    handle.destroy();
  });

  it('#5 tasks 应答 total 非数值（字符串）：合计回退为本轮行数，任务行照常渲染、注记消失', async () => {
    let round = 1;
    const h = harness(() => (round === 1 ? { tasks: OV_TASKS, total: 250 } : { tasks: OV_TASKS, total: '250' }));
    const handle = mountObserveOverviewPage(h.ctx, { cache: createObserveCache(() => h.clock.now) });
    await vi.waitFor(() => expect(h.view.innerHTML).toContain('基于最近 100 条'));
    round = 2;
    secondRound(h);
    await vi.waitFor(() => expect(h.reads.get(TASKS_PATH)).toBe(2));
    await vi.waitFor(() => expect(h.view.innerHTML).not.toContain('基于最近 100 条'));
    await flush();
    expect(h.reads.get(TASKS_PATH)).toBe(2);
    expect(h.view.innerHTML).toMatch(/stat-card__value">2<\/span><span class="stat-card__label">合计/);
    expect(h.view.innerHTML).toContain('task-aaaa');
    expect(h.view.innerHTML).not.toContain('role="alert"');
    handle.destroy();
  });
});
