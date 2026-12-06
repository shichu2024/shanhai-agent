import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { mountAgentsPage } from '../src/portal/ui/agentsPage.js';
import { mountApprovalDetailPage } from '../src/portal/ui/approvalDetailPage.js';
import { mountObserveCapabilitiesPage } from '../src/portal/ui/observeCapabilitiesPage.js';
import { mountObserveEvolutionDetailPage } from '../src/portal/ui/observeEvolutionDetailPage.js';
import { mountObserveEvolutionPage } from '../src/portal/ui/observeEvolutionPage.js';
import { createObserveCache } from '../src/portal/ui/observeCache.js';
import { mountObserveOverviewPage } from '../src/portal/ui/observeOverviewPage.js';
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

// 每日优化第九十一批（TASK-371）：C 类 branches 加固 · portal/ui 接口失败族 19 条路径 / 18 位置。
// 范围 = 读面「失败响应（ok=false，非 401）」与「单读面 401」两类降级分支（归档 v3「## C」节）：
//   agentsPage:75 · approvalDetailPage:43/47/59/65 · observeCapabilitiesPage:103/109/114/125 ·
//   observeEvolutionDetailPage:20 · observeEvolutionPage:47 · observeOverviewPage:114/120 ·
//   taskDetailPage:69/70/71/74 · tasksPage:97。
// 只加测试、零 src 改动：桩写法沿用 tests/wp7-2-* / wp7-3-* / wp7-4-*（node 环境无 DOM，view/doc/timerHost 全注入）。
// 每个用例断言可观察行为：停留 / 降级 / 保留上一轮的渲染结果、role="alert" 错误态及其文案、轮询是否继续。
// 既有读面 401 之外的「任一接口失败」口径：页面不清空上一轮数据、不误报认证失效，连接状态由全局探针呈现（§11-3 / §11-10）。

const NOW = Date.parse('2026-10-01T12:00:00.000Z');
const AUTH_EXPIRED_TEXT = '登录状态已失效——请从启动门户的终端重新打开（启动时会自动完成登录，无需手动操作）';
const NETWORK_ERROR_TEXT = '连接断开，操作结果未知——刷新核对后重试';
const TASKS_PATH = '/api/tasks?limit=100';
const CAPS_PATH = '/api/capabilities';

type FetchImpl = (path: string, init?: RequestInit) => Promise<Response>;

/** 失败响应桩（client.ts 归一为 { ok:false, kind:'http', status, code, message }） */
function httpFail(code = 'internal_error', status = 500): Response {
  return jsonResponse({ ok: false, code, message: `mock ${code}` }, status);
}

function unauthorized(): Response {
  return jsonResponse({ ok: false, code: 'unauthorized', message: 'm' }, 401);
}

/** 网络层异常桩（fetchImpl 抛出 → client.ts 归一为 { ok:false, kind:'network' }） */
const networkThrow: FetchImpl = async () => {
  throw new TypeError('fetch failed');
};

/** 宏任务边界：放空在途微任务链（mock 均为已决议 Promise），用于「失败后停留 / 保留」类负向断言前 */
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

/** 请求计数器：hit 供 fetch 桩内计数（返回本次序号），get 只读当前计数；用于「本读面只读 N 次」与「第二轮确已重拉」断言 */
function counter(): { hit(path: string): number; get(path: string): number } {
  const counts = new Map<string, number>();
  return {
    hit: (path) => { const n = (counts.get(path) ?? 0) + 1; counts.set(path, n); return n; },
    get: (path) => counts.get(path) ?? 0,
  };
}

beforeEach(() => {
  vi.stubGlobal('sessionStorage', makeSessionStorageStub({ 'shanhai-portal-token': 'tok-wp91' }));
  vi.stubGlobal('location', { hash: '#/' });
});
afterEach(() => { vi.unstubAllGlobals(); });

// ---------- fixtures（形状以各页面消费侧类型与既有桩为准） ----------

function capRow(partial: Partial<Record<string, unknown>> & { capabilityId: string }): Record<string, unknown> {
  return {
    capabilityId: partial.capabilityId,
    agentId: 'ag-alpha',
    kind: 'capability',
    origin: 'derived',
    statement: '能稳定完成 shell 调用',
    statementDigest: 'digest-abc',
    status: 'candidate',
    evidenceRefs: ['task:t-1'],
    evidencePending: false,
    createdAt: '2026-10-01T09:00:00.000Z',
    decidedAt: null,
    decidedBy: null,
    ...partial,
  };
}

function taskRow(agentId: string): Record<string, unknown> {
  return { taskId: `t-${agentId}`, agentId, status: 'queued', createdAt: '2026-10-01T10:00:00.000Z', endedAt: null };
}

// ---------- #1 Agent 目录 agentsPage.ts:75 ----------

describe('TASK-371 接口失败族 · Agent 目录（agentsPage）', () => {
  it('#1 tasks 接口失败（ok=false，caps 正常）：任务源降级为空，目录仅由能力源聚合，不进错误态', async () => {
    const { ctx, view } = makeCtx(async (path) => {
      if (path === TASKS_PATH) return httpFail();
      if (path === CAPS_PATH) return jsonResponse([capRow({ capabilityId: 'cap-1', agentId: 'ag-alpha', status: 'active' }), capRow({ capabilityId: 'cap-4', agentId: 'ag-charlie' })]);
      throw new Error(`未预期的请求：${path}`);
    });
    const handle = mountAgentsPage(ctx);
    await vi.waitFor(() => expect(view.innerHTML).toContain('ag-charlie'));
    expect(view.innerHTML).toContain('ag-alpha');
    // 任务源独有的 ag-bravo 不出现：失败侧按空源降级（单源失败不以错误态整屏替代）
    expect(view.innerHTML).not.toContain('ag-bravo');
    expect(view.innerHTML).not.toContain('role="alert"');
    expect(view.innerHTML).not.toContain('目录加载失败');
    handle.destroy();
  });
});

// ---------- #2-#5 审批详情 approvalDetailPage.ts:43/47/59/65 ----------

const REQ_ID = 'req-11112222ffff';
const TASK_ID = 'task-aaaabbbb';
const APPROVAL_ID_PATH = `/api/approvals/${REQ_ID}`;
const TASK_PATH = `/api/tasks/${TASK_ID}`;

const approvalShow = {
  request: {
    requestId: REQ_ID,
    taskId: TASK_ID,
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

describe('TASK-371 接口失败族 · 审批详情（approvalDetailPage）', () => {
  it('#2 详情接口失败响应（非 401/404）：停留加载态——不误报认证失效 / 不存在，且不补拉任务状态', async () => {
    const gets: string[] = [];
    const { ctx, view } = makeCtx(async (path) => { gets.push(path); return httpFail(); });
    const handle = mountApprovalDetailPage(ctx, REQ_ID);
    await vi.waitFor(() => expect(gets).toEqual([APPROVAL_ID_PATH]));
    await flush();
    expect(view.innerHTML).toBe('<div class="loading-state" role="status">加载中……</div>');
    expect(view.innerHTML).not.toContain('role="alert"');
    expect(gets).toHaveLength(1); // 详情未到手 → 不发任务状态补拉
    handle.destroy();
  });

  it('#3 任务接口失败响应：详情照常渲染，任务状态降级为「—」并按 unknown 口径提示不可决议', async () => {
    const { ctx, view } = makeCtx(async (path) => (path === TASK_PATH ? httpFail() : jsonResponse(approvalShow)));
    const handle = mountApprovalDetailPage(ctx, REQ_ID);
    await vi.waitFor(() => expect(view.innerHTML).toContain('tool-risky'));
    expect(view.innerHTML).toContain('<dt>任务状态</dt><dd><span class="hint">—</span></dd>');
    expect(view.innerHTML).not.toContain('badge--status-');
    expect(view.innerHTML).toContain('任务状态 unknown 非挂起——审批不可决议（可能已被惰性超时终局，刷新查看）');
    expect(view.innerHTML).not.toMatch(/data-action="(approve|deny)"/);
    handle.destroy();
  });

  it('#4 裁决前复查接口失败响应：不拦截，照常 POST approve，反馈成功文案并决议后刷新', async () => {
    const gets: string[] = [];
    const posts: string[] = [];
    let decision: 'pending' | 'approved' = 'pending';
    const { ctx, view } = makeCtx(async (path, init) => {
      if (init?.method === 'POST') {
        posts.push(path);
        decision = 'approved';
        return jsonResponse({ ok: true, requestId: REQ_ID, taskId: TASK_ID, decision: 'approved', taskStatus: 'paused' });
      }
      gets.push(path);
      if (path === TASK_PATH) return jsonResponse({ taskId: TASK_ID, status: 'paused' });
      // 第 2 次详情读 = decide 内的裁决前复查（本次失败）
      if (gets.filter((g) => g === APPROVAL_ID_PATH).length === 2) return httpFail();
      return jsonResponse({ ...approvalShow, request: { ...approvalShow.request, decision } });
    });
    const handle = mountApprovalDetailPage(ctx, REQ_ID);
    await vi.waitFor(() => expect(view.innerHTML).toContain('tool-risky'));
    view.listeners.get('click')![0](clickEvent({ action: 'approve' }));
    await vi.waitFor(() => expect(view.innerHTML).toContain('已批准（approve 只写决议，任务保持挂起）'));
    expect(view.innerHTML).toMatch(/feedback--success/);
    expect(posts).toEqual([`${APPROVAL_ID_PATH}/approve`]);
    // 读面序列：挂载详情 → 复查（失败）→ 决议后刷新详情
    expect(gets.filter((g) => g === APPROVAL_ID_PATH)).toHaveLength(3);
    handle.destroy();
  });

  it('#5 已决议分支内任务接口失败响应：保留上一次已知任务状态，仍提示「该审批已被处理」且不 POST', async () => {
    const reads = counter();
    const posts: string[] = [];
    const { ctx, view } = makeCtx(async (path, init) => {
      if (init?.method === 'POST') { posts.push(path); return jsonResponse({}); }
      if (path === TASK_PATH) return reads.hit(path) === 1 ? jsonResponse({ taskId: TASK_ID, status: 'paused' }) : httpFail();
      return jsonResponse({ ...approvalShow, request: { ...approvalShow.request, decision: 'approved', decidedAt: '2026-10-01T11:20:00.000Z' } });
    });
    const handle = mountApprovalDetailPage(ctx, REQ_ID);
    await vi.waitFor(() => expect(view.innerHTML).toContain('badge--decision-approved'));
    expect(view.innerHTML).toContain('badge--status-paused'); // 首轮任务状态已知
    // 桩 view 无按钮可见性模型：直接派发 click 触达 decide 的已决议臂（与 wp7-2 FR-AD-5 用例同款）
    view.listeners.get('click')![0](clickEvent({ action: 'approve' }));
    await vi.waitFor(() => expect(view.innerHTML).toContain('该审批已被处理'));
    expect(view.innerHTML).toMatch(/feedback--error/);
    expect(view.innerHTML).toContain('<dt>任务状态</dt><dd><span class="badge badge--status-paused">'); // 任务接口失败 → 保留上一轮状态徽章
    expect(view.innerHTML).not.toContain('<dt>任务状态</dt><dd><span class="hint">—</span></dd>');
    expect(posts).toHaveLength(0);
    expect(reads.get(TASK_PATH)).toBe(2); // 首轮成功一次 + 已决议臂内失败一次
    handle.destroy();
  });
});

// ---------- #6-#9 观测·能力 observeCapabilitiesPage.ts:103/109/114/125 ----------

describe('TASK-371 接口失败族 · 观测·能力（observeCapabilitiesPage）', () => {
  it('#6 caps 接口单独 401（tasks 正常）：认证失效提示并停轮询，两读面各只读一次', async () => {
    const reads = counter();
    const { ctx, view, timers } = makeCtx(async (path) => {
      reads.hit(path);
      if (path === TASKS_PATH) return jsonResponse({ tasks: [taskRow('ag-bravo')], total: 1 });
      if (path === CAPS_PATH) return unauthorized();
      throw new Error(`未预期的请求：${path}`);
    });
    const handle = mountObserveCapabilitiesPage(ctx, {});
    await vi.waitFor(() => expect(view.innerHTML).toContain(AUTH_EXPIRED_TEXT));
    expect(view.innerHTML).toContain('role="alert"');
    expect(view.innerHTML).not.toContain('ag-bravo'); // 不以 tasks 单源进入降级渲染
    expect(timers).toHaveLength(0);
    handle.destroy();
    expect(reads.get(TASKS_PATH)).toBe(1); // 停轮询：认证失效后不再重拉
    expect(reads.get(CAPS_PATH)).toBe(1);
  });

  it.each(['tasks', 'caps'] as const)('#7 %s 接口失败响应（非 401）：选择器降级为空态「暂无 Agent 数据」，不进错误态', async (failed) => {
    const reads = counter();
    const { ctx, view, timers } = makeCtx(async (path) => {
      reads.hit(path);
      if (path === TASKS_PATH) return failed === 'tasks' ? httpFail() : jsonResponse({ tasks: [taskRow('ag-bravo')], total: 1 });
      if (path === CAPS_PATH) return failed === 'caps' ? httpFail() : jsonResponse([capRow({ capabilityId: 'cap-1', agentId: 'ag-charlie' })]);
      throw new Error(`未预期的请求：${path}`);
    });
    const handle = mountObserveCapabilitiesPage(ctx, {});
    await vi.waitFor(() => expect(view.innerHTML).toContain('暂无 Agent 数据'));
    // 双源须同时成功才聚合选择器；任一失败 → 不以单源冒充全集
    expect(view.innerHTML).not.toContain('<option value="ag-bravo"');
    expect(view.innerHTML).not.toContain('<option value="ag-charlie"');
    expect(view.innerHTML).not.toContain('role="alert"');
    expect(timers).toHaveLength(1); // 非 401：轮询继续，下一轮补齐
    handle.destroy();
  });

  it('#8 无筛选时 caps 接口失败响应：矩阵保留上一轮结果（不清空、不报错），轮询继续', async () => {
    const reads = counter();
    const { ctx, view, timers } = makeCtx(async (path) => {
      const n = reads.hit(path);
      if (path === TASKS_PATH) return jsonResponse({ tasks: [taskRow('ag-bravo')], total: 1 });
      if (path === CAPS_PATH) return n >= 2 ? httpFail() : jsonResponse([capRow({ capabilityId: 'cap-00002222', agentId: 'ag-charlie' })]);
      throw new Error(`未预期的请求：${path}`);
    });
    const handle = mountObserveCapabilitiesPage(ctx, {});
    await vi.waitFor(() => expect(view.innerHTML).toContain('cap-00002222'));
    expect(timers).toHaveLength(1);
    timers[0].fn(); // 第二轮：caps 失败
    await vi.waitFor(() => expect(reads.get(CAPS_PATH)).toBe(2));
    await flush();
    expect(view.innerHTML).toContain('cap-00002222');
    expect(view.innerHTML).not.toContain('当前筛选无匹配');
    expect(view.innerHTML).not.toContain('role="alert"');
    expect(timers).toHaveLength(1);
    handle.destroy();
  });

  it('#9 带筛选时 matrix 接口失败响应：矩阵保留上一轮筛选结果（不回退为全量、不报错）', async () => {
    const MATRIX_PATH = `${CAPS_PATH}?agent=ag-charlie`;
    const reads = counter();
    const { ctx, view, timers } = makeCtx(async (path) => {
      const n = reads.hit(path);
      if (path === TASKS_PATH) return jsonResponse({ tasks: [taskRow('ag-bravo')], total: 1 });
      if (path === CAPS_PATH) return jsonResponse([capRow({ capabilityId: 'cap-00003333', agentId: 'ag-alpha' }), capRow({ capabilityId: 'cap-00004444', agentId: 'ag-charlie' })]);
      if (path === MATRIX_PATH) return n >= 2 ? httpFail() : jsonResponse([capRow({ capabilityId: 'cap-00002222', agentId: 'ag-charlie' })]);
      throw new Error(`未预期的请求：${path}`);
    });
    const handle = mountObserveCapabilitiesPage(ctx, { agent: 'ag-charlie' });
    await vi.waitFor(() => expect(view.innerHTML).toContain('cap-00002222'));
    expect(reads.get(MATRIX_PATH)).toBe(1);
    timers[0].fn(); // 第二轮：matrix 失败
    await vi.waitFor(() => expect(reads.get(MATRIX_PATH)).toBe(2));
    await flush();
    expect(view.innerHTML).toContain('cap-00002222');
    expect(view.innerHTML).not.toContain('当前筛选无匹配');
    expect(view.innerHTML).not.toContain('cap-00003333'); // 失败不回退为选择器源的全量结果
    expect(view.innerHTML).not.toContain('role="alert"');
    handle.destroy();
  });
});

// ---------- #10 观测·演进详情 observeEvolutionDetailPage.ts:20 ----------

describe('TASK-371 接口失败族 · 观测·演进详情（observeEvolutionDetailPage）', () => {
  it('#10 详情接口网络失败（非 http kind）：错误条为断网口径、无错误码徽标、保留返回列表出口', async () => {
    const { ctx, view } = makeCtx(networkThrow);
    const handle = mountObserveEvolutionDetailPage(ctx, 'cand-0000aaaa');
    await vi.waitFor(() => expect(view.innerHTML).toContain(NETWORK_ERROR_TEXT));
    expect(view.innerHTML).toBe(
      `<div class="error-state" role="alert"><p class="error-state__message">${NETWORK_ERROR_TEXT}</p></div><p><a class="btn btn--secondary" href="#/observe/evolution">返回演进列表</a></p>`,
    );
    expect(view.innerHTML).not.toContain('error-state__code');
    handle.destroy();
  });
});

// ---------- #11 观测·演进列表 observeEvolutionPage.ts:47 ----------

describe('TASK-371 接口失败族 · 观测·演进列表（observeEvolutionPage）', () => {
  it('#11 列表接口失败响应：不渲染错误态、内容区保持空白（不冒充空列表），轮询继续', async () => {
    const reads = counter();
    const { ctx, view, timers } = makeCtx(async (path) => { reads.hit(path); return httpFail(); });
    const handle = mountObserveEvolutionPage(ctx);
    await vi.waitFor(() => expect(reads.get('/api/evolution')).toBe(1));
    await flush();
    expect(view.innerHTML).toBe('');
    expect(timers).toHaveLength(1);
    timers[0].fn(); // 第二轮仍失败
    await vi.waitFor(() => expect(reads.get('/api/evolution')).toBe(2));
    await flush();
    expect(view.innerHTML).toBe('');
    expect(view.innerHTML).not.toContain('暂无演进候选');
    handle.destroy();
  });
});

// ---------- #12-#13 观测·总控 observeOverviewPage.ts:114/120 ----------

const OV_TASKS_PATH = TASKS_PATH;
const OV_PENDING_PATH = '/api/approvals?pending=true';
const OV_CAPS_PATH = CAPS_PATH;

function ovTaskRow(taskId: string, status: string): Record<string, unknown> {
  return { taskId, agentId: 'ag-1', status, createdAt: '2026-10-01T11:50:00.000Z', endedAt: status === 'running' ? null : '2026-10-01T11:55:00.000Z' };
}

function ovApprovalRow(requestId: string): Record<string, unknown> {
  return { requestId, taskId: 'task-1', toolId: 'shell', decision: 'pending', requestedAt: '2026-10-01T11:00:00.000Z', timeoutAt: '2026-10-01T12:00:00.000Z', taskStatus: 'paused', timeoutRemainingMs: 600000 };
}

describe('TASK-371 接口失败族 · 观测·总控（observeOverviewPage）', () => {
  function harness(failSecond: (path: string) => boolean) {
    const reads = counter();
    const clock = { now: NOW };
    const made = makeCtx(async (path) => {
      const second = reads.hit(path) >= 2;
      if (path === OV_TASKS_PATH) return second && failSecond(path) ? httpFail() : jsonResponse({ tasks: [ovTaskRow('task-aaaa1111', 'running'), ovTaskRow('task-cccc2222', 'succeeded'), ovTaskRow('task-eeee3333', 'cancelled')], total: 3 });
      if (path === OV_PENDING_PATH) return jsonResponse(second ? [ovApprovalRow('req-11112222'), ovApprovalRow('req-33334444')] : [ovApprovalRow('req-11112222')]);
      if (path === OV_CAPS_PATH) return second && failSecond(path) ? httpFail() : jsonResponse([capRow({ capabilityId: 'c1', status: 'candidate' }), capRow({ capabilityId: 'c2', status: 'active' })]);
      throw new Error(`未预期的请求：${path}`);
    });
    return { ...made, reads, clock };
  }

  /** 第二轮重拉：越过 5s 缓存 TTL 后触发轮询；待办数 1→2 作为「本轮确已重渲染」的信号 */
  async function secondRound(h: ReturnType<typeof harness>): Promise<void> {
    h.timers[0].fn();
    await vi.waitFor(() => expect(h.reads.get(OV_PENDING_PATH)).toBe(2));
    await vi.waitFor(() => expect(h.view.innerHTML).toMatch(/stat-card__value">2<\/span><span class="stat-card__label">待决议/));
  }

  it('#12 tasks 接口失败响应：任务卡保留上一轮统计（不清零），其余卡照常刷新，不进错误态', async () => {
    const h = harness((path) => path === OV_TASKS_PATH);
    const handle = mountObserveOverviewPage(h.ctx, { cache: createObserveCache(() => h.clock.now) });
    await vi.waitFor(() => expect(h.view.innerHTML).toContain('task-aaaa'));
    h.clock.now = NOW + 10_000;
    await secondRound(h);
    expect(h.reads.get(OV_TASKS_PATH)).toBe(2);
    expect(h.view.innerHTML).toContain('task-aaaa'); // 时间线任务行保留
    expect(h.view.innerHTML).toMatch(/stat-card__value">3<\/span><span class="stat-card__label">合计/);
    expect(h.view.innerHTML).not.toContain('role="alert"');
    handle.destroy();
  });

  it('#13 capabilities 接口失败响应：能力卡保留上一轮计数（不清零），其余卡照常刷新，不进错误态', async () => {
    const h = harness((path) => path === OV_CAPS_PATH);
    const handle = mountObserveOverviewPage(h.ctx, { cache: createObserveCache(() => h.clock.now) });
    await vi.waitFor(() => expect(h.view.innerHTML).toContain('task-aaaa'));
    h.clock.now = NOW + 10_000;
    await secondRound(h);
    expect(h.reads.get(OV_CAPS_PATH)).toBe(2);
    expect(h.view.innerHTML).toMatch(/stat-card__value">1<\/span><span class="stat-card__label">已生效/);
    expect(h.view.innerHTML).toMatch(/stat-card__value">1<\/span><span class="stat-card__label">待确认/);
    expect(h.view.innerHTML).not.toContain('role="alert"');
    handle.destroy();
  });
});

// ---------- #14-#17 任务详情 taskDetailPage.ts:69/70/71/74 ----------

const TD_TASK_ID = 'task-aaaabbbbccccdddd';
const TD_TASK_PATH = `/api/tasks/${TD_TASK_ID}`;
const TD_EVENTS_PATH = `${TD_TASK_PATH}/events`;
const TD_EVIDENCE_PATH = `${TD_TASK_PATH}/evidence`;
const TD_CHILDREN_PATH = TASKS_PATH;

const tdTask = {
  taskId: TD_TASK_ID,
  agentId: 'ag-1',
  agentVersionId: 'ver-9',
  specContentHash: 'hash-1',
  input: JSON.stringify({ goal: 'x'.repeat(10) }, null, 2),
  status: 'running', // 非终态：轮询持续
  attemptCount: 1,
  modelCallCount: 3,
  tokensUsed: 98765,
  consecutiveDenialCount: 0,
  createdAt: '2026-10-01T10:00:00.000Z',
  startedAt: '2026-10-01T10:00:05.000Z',
  endedAt: null,
  traceFile: 'trace.jsonl',
  terminalFailureClass: null,
  abortRequested: 0,
  pausedDurationMs: 0,
  cancelReason: null,
  assignmentSource: null,
  parentTaskId: null,
  delegationDepth: 0,
};

const tdEvents = [{ eventId: 'evt-11112222', eventType: 'task_created', timestamp: '2026-10-01T10:00:00.000Z', callNo: 0, callKind: null, attemptNo: 1 }];
const tdEventsRound2 = [...tdEvents, { eventId: 'evt-33334444', eventType: 'task_running', timestamp: '2026-10-01T10:00:06.000Z', callNo: 1, callKind: 'model', attemptNo: 1 }];

function tdEvidence(recordIds: string[]): Record<string, unknown> {
  return {
    ok: true,
    taskId: TD_TASK_ID,
    trace: { eventIds: ['evt-11112222'] },
    failures: recordIds.map((recordId) => ({ recordId, subClass: 'tool.shell.timeout', occurredAt: '2026-10-01T10:00:03.000Z' })),
    memories: [],
  };
}

function tdChildren(ids: string[]): Record<string, unknown> {
  return {
    tasks: ids.map((taskId) => ({ taskId, status: 'queued', agentId: 'ag-1', createdAt: '2026-10-01T10:00:00.000Z', endedAt: null, attemptCount: 0, modelCallCount: 0, tokensUsed: 0, parentTaskId: TD_TASK_ID })),
    total: ids.length,
  };
}

describe('TASK-371 接口失败族 · 任务详情（taskDetailPage）', () => {
  /** 第二轮轮询：failPath 失败，其余三读面返回变化后的数据（作为「本轮确已重渲染」的信号） */
  function harness(failPath: string) {
    const reads = counter();
    const made = makeCtx(async (path) => {
      const second = reads.hit(path) >= 2;
      if (path === TD_TASK_PATH) return second && failPath === path ? httpFail() : jsonResponse(tdTask);
      if (path === TD_EVENTS_PATH) return second && failPath === path ? httpFail() : jsonResponse(second ? tdEventsRound2 : tdEvents);
      if (path === TD_EVIDENCE_PATH) return second && failPath === path ? httpFail() : jsonResponse(tdEvidence(second ? ['rec-1', 'rec-2'] : ['rec-1']));
      if (path === TD_CHILDREN_PATH) return second && failPath === path ? httpFail() : jsonResponse(tdChildren(second ? ['task-child0001', 'task-kiddo0002'] : ['task-child0001']));
      throw new Error(`未预期的请求：${path}`);
    });
    return { ...made, reads };
  }

  type Harness = ReturnType<typeof harness>;

  async function mountAndPoll(h: Harness, signal: RegExp): Promise<void> {
    const handle = mountTaskDetailPage(h.ctx, TD_TASK_ID);
    // 首轮信号取事件表自身的 eventType 全文（事件表只显示 8 位短码，不以证据区的 trace_event 全码作信号）
    await vi.waitFor(() => expect(h.view.innerHTML).toContain('task_created'));
    expect(h.reads.get(TD_TASK_PATH)).toBe(1);
    h.timers[0].fn(); // 第二轮：目标读面失败
    await vi.waitFor(() => expect(h.view.innerHTML).toMatch(signal));
    await flush();
    expect(h.timers).toHaveLength(1); // 非终态 + 非 401：轮询继续
    handle.destroy();
  }

  it('#14 任务接口失败响应：头部 / 时间线保留上一轮任务（不回退为加载态）', async () => {
    const h = harness(TD_TASK_PATH);
    await mountAndPoll(h, /task_running/);
    expect(h.reads.get(TD_TASK_PATH)).toBe(2);
    expect(h.view.innerHTML).toContain('<h2 class="page-header__title">任务详情（task-aaa）</h2>');
    expect(h.view.innerHTML).toContain(`data-id="${TD_TASK_ID}"`); // 头部任务 ID 保留
    expect(h.view.innerHTML).toContain('badge--status-running');
    expect(h.view.innerHTML).not.toContain('加载中');
    expect(h.view.innerHTML).not.toContain('role="alert"');
  });

  it('#15 事件接口失败响应：事件流保留上一轮事件（不清空为「暂无事件」）', async () => {
    const h = harness(TD_EVENTS_PATH);
    await mountAndPoll(h, /failure:rec-2/);
    expect(h.reads.get(TD_EVENTS_PATH)).toBe(2);
    expect(h.view.innerHTML).toContain('task_created');
    expect(h.view.innerHTML).not.toContain('暂无事件');
    expect(h.view.innerHTML).not.toContain('task_running');
  });

  it('#16 证据接口失败响应：证据区保留上一轮引用（不清空为「未登记」）', async () => {
    const h = harness(TD_EVIDENCE_PATH);
    await mountAndPoll(h, /task_running/);
    expect(h.reads.get(TD_EVIDENCE_PATH)).toBe(2);
    expect(h.view.innerHTML).toContain(`task:${TD_TASK_ID}`);
    expect(h.view.innerHTML).toContain('trace_event:evt-11112222');
    expect(h.view.innerHTML).toContain('failure:rec-1');
    expect(h.view.innerHTML).not.toContain('本任务未登记证据引用');
    expect(h.view.innerHTML).not.toContain('failure:rec-2');
  });

  it('#17 子任务接口失败响应：关联区保留上一轮子任务（不清空为「无关联任务」）', async () => {
    const h = harness(TD_CHILDREN_PATH);
    await mountAndPoll(h, /task_running/);
    expect(h.reads.get(TD_CHILDREN_PATH)).toBe(2);
    expect(h.view.innerHTML).toContain('子任务（1，基于最近 100 条前端聚合）');
    expect(h.view.innerHTML).toContain(`href="#/tasks/task-child0001"`);
    expect(h.view.innerHTML).not.toContain('无关联任务');
    expect(h.view.innerHTML).not.toContain('task-kiddo0002');
  });
});

// ---------- #18 任务工作台 tasksPage.ts:97 ----------

describe('TASK-371 接口失败族 · 任务工作台（tasksPage）', () => {
  it('#18 list 接口单独 401（stats 正常）：内容区认证失效态并停轮询，两读面各只读一次', async () => {
    const reads = counter();
    const { ctx, view, timers } = makeCtx(async (path) => {
      reads.hit(path);
      if (path === TASKS_PATH) return jsonResponse({ tasks: [taskRow('ag-bravo')], total: 1 });
      if (path === '/api/tasks?limit=20&offset=0') return unauthorized();
      throw new Error(`未预期的请求：${path}`);
    });
    const handle = mountTasksPage(ctx, {});
    await vi.waitFor(() => expect(view.innerHTML).toContain(AUTH_EXPIRED_TEXT));
    expect(view.innerHTML).toContain('role="alert"');
    expect(view.innerHTML).toContain('应龙·任务工作台');
    expect(view.innerHTML).not.toContain('ag-bravo');
    expect(view.innerHTML).not.toContain('Token');
    expect(timers).toHaveLength(0);
    handle.destroy();
    expect(reads.get(TASKS_PATH)).toBe(1);
    expect(reads.get('/api/tasks?limit=20&offset=0')).toBe(1);
  });
});
