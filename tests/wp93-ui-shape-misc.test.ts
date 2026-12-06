import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mountAgentDetailPage } from '../src/portal/ui/agentsPage.js';
import { mountApprovalDetailPage } from '../src/portal/ui/approvalDetailPage.js';
import { mountObserveEvolutionDetailPage } from '../src/portal/ui/observeEvolutionDetailPage.js';
import type { PageCtx } from '../src/portal/ui/pageCtx.js';
import { mountTaskDetailPage } from '../src/portal/ui/taskDetailPage.js';
import { countByStatus } from '../src/portal/ui/taskFilters.js';
import {
  clickEvent,
  jsonResponse,
  makeSessionStorageStub,
  stubDoc,
  stubViewEl,
} from './wp7-3-mount-stubs.js';

// 每日优化第九十三批（TASK-376）：C 类 branches 加固 · portal/ui shape 杂族 15 条路径 / 14 位置。
// 范围 = 读面「成功但应答形状不合规」的逐字段回退分支（归档 v5「## C」节，行号以 coverage-final.json 的 locs.start.line 为准）：
//   agentsPage:167/172 · agentsView:119（2 条）/140/207 · approvalDetailPage:49/67 · observeEvolutionView:114 ·
//   taskDetailView:153/154/54/57/62 · taskFilters:105。
// 只加测试、零 src 改动：桩写法沿用 tests/wp91-ui-api-fail.test.ts / tests/wp92-ui-shape-*.test.ts（node 环境无 DOM，全注入）。
// 每个用例断言回退求值后的可观察渲染结果（占位「—」/ 原值直出 / 空单元格 / 空提示 / 被跳过的行），负向断言均配镜像场景。
// 本族用例属特征化测试：日后产品改降级形态（如占位「—」）时相关断言会集体红，属预期。

const NOW = Date.parse('2026-10-01T12:00:00.000Z');
const TASKS_PATH = '/api/tasks?limit=100';

type FetchImpl = (path: string, init?: RequestInit) => Promise<Response>;

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function makeCtx(fetchImpl: FetchImpl): { ctx: PageCtx; view: ReturnType<typeof stubViewEl>; reads(path: string): number } {
  const view = stubViewEl();
  const doc = stubDoc();
  const timers: Array<{ fn: () => void; ms: number; id: number }> = [];
  let seq = 0;
  const host = {
    set: (fn: () => void, ms: number) => { seq += 1; timers.push({ id: seq, fn, ms }); return seq; },
    clear: () => undefined,
  };
  const counts = new Map<string, number>();
  const counted: FetchImpl = async (path, init) => {
    counts.set(path, (counts.get(path) ?? 0) + 1);
    return fetchImpl(path, init);
  };
  const ctx: PageCtx = {
    doc: doc as unknown as Document,
    view: view as unknown as HTMLElement,
    fetchImpl: counted as unknown as typeof fetch,
    timerHost: host,
    confirmBox: () => true,
    now: () => NOW,
  };
  return { ctx, view, reads: (path) => counts.get(path) ?? 0 };
}

beforeEach(() => {
  vi.stubGlobal('sessionStorage', makeSessionStorageStub({ 'shanhai-portal-token': 'tok-wp93' }));
  vi.stubGlobal('location', { hash: '#/' });
});
afterEach(() => { vi.unstubAllGlobals(); });

// ---------- fixtures：Agent 详情四读面 ----------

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

function agentInsight(partial: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    generatedAt: '2026-10-01T11:00:00.000Z',
    versionId: 'ver-1',
    declared: { mission: { responsibilities: ['负责示例职责'] }, nonGoals: ['不负责其它'] },
    assertions: { active: { counts: { capability: 0, limitation: 0 }, entries: [] }, openCandidates: { total: 0, evidencePending: 0 } },
    behavior: { since: '2026-09-01T00:00:00.000Z', status: 'ok' },
    ...partial,
  };
}

const agentReport = { agentId: AGENT_ID, groups: [], promoteCriteria: { status: 'no-canary' }, sideColumns: { approvalTimeoutCount: 0 }, healthPanel: { triggered: false, note: '健康面板未触发' } };

/** Agent 详情挂载：仅 trend / insight / report 三读面按参数替换，其余固定；以能力卡 agentId 出现作为「四读面已渲染」信号 */
async function mountAgentDetail(over: { trend?: unknown; insight?: unknown; report?: unknown; query?: Record<string, string> } = {}) {
  const { ctx, view, reads } = makeCtx(async (path) => {
    if (path === `${AGENT_BASE}/card`) return jsonResponse(agentCard);
    if (path === `${AGENT_BASE}/insight`) return jsonResponse(over.insight ?? agentInsight());
    if (path === `${AGENT_BASE}/trend` || path === `${AGENT_BASE}/trend?bucket=week`) return jsonResponse(over.trend);
    if (path === `${AGENT_BASE}/report`) return jsonResponse('report' in over ? over.report : agentReport); // null 为合法的形状异常应答，不可用 ?? 兜底
    throw new Error(`未预期的请求：${path}`);
  });
  const handle = mountAgentDetailPage(ctx, AGENT_ID, over.query ?? {});
  await vi.waitFor(() => expect(view.innerHTML).toContain(`<dd class="mono">${AGENT_ID}</dd>`));
  await vi.waitFor(() => expect(reads(`${AGENT_BASE}/report`)).toBe(1));
  await flush();
  expect(view.innerHTML).not.toContain('加载中');
  return { view, reads, destroy: () => handle.destroy() };
}

// ---------- #18-#19 Agent 详情 agentsPage.ts:167 / :172（trend 应答形状） ----------

describe('TASK-376 shape 杂族 · Agent 详情（agentsPage.ts:167）trend 应答缺 bucket 字段', () => {
  it.each(['day', 'week'] as const)('#18 请求 bucket=%s 且应答缺 bucket：摘要回退请求桶；镜像：应答带 bucket 则如实采用', async (bucket) => {
    const query: Record<string, string> = bucket === 'week' ? { bucket: 'week' } : {};
    const fallback = await mountAgentDetail({ query, trend: { buckets: [] } });
    expect(fallback.view.innerHTML).toContain(`<p class="hint">bucket ${bucket} · 共 0 桶 · 最新桶 — 通过率 —</p>`);
    fallback.destroy();
    const echoed = await mountAgentDetail({ query, trend: { bucket: 'month', buckets: [] } });
    expect(echoed.view.innerHTML).toContain('<p class="hint">bucket month · 共 0 桶 · 最新桶 — 通过率 —</p>');
    echoed.destroy();
  });
});

describe('TASK-376 shape 杂族 · Agent 详情（agentsPage.ts:172）trend 应答缺 coverage.note', () => {
  it('#19 应答无 coverage.note：趋势卡尾注回退空提示；镜像：带 note 则原样渲染', async () => {
    const fallback = await mountAgentDetail({ trend: { bucket: 'day', buckets: [] } });
    expect(fallback.view.innerHTML).toContain('—（无分母不假装）</p><p class="hint"></p>');
    expect(fallback.view.innerHTML).not.toContain('覆盖率 80%');
    fallback.destroy();
    const echoed = await mountAgentDetail({ trend: { bucket: 'day', buckets: [], coverage: { note: '覆盖率 80%' } } });
    expect(echoed.view.innerHTML).toContain('—（无分母不假装）</p><p class="hint">覆盖率 80%</p>');
    echoed.destroy();
  });
});

// ---------- #20-#21 Agent 详情 agentsView.ts:119 / :140（insight 应答形状） ----------

describe('TASK-376 shape 杂族 · Agent 详情（agentsView.ts:119）断言 kind / origin 为枚举外值', () => {
  it('#20 kind / origin 枚举外字符串：徽章与来源注记原值直出；镜像：枚举内值走中文词表', async () => {
    const { view, destroy } = await mountAgentDetail({
      insight: agentInsight({
        assertions: {
          active: {
            counts: { capability: 1, limitation: 1 },
            entries: [
              { capabilityId: 'cap-11112222', kind: 'trait', statement: '枚举外断言', origin: 'auto', evidenceCount: 2 },
              { capabilityId: 'cap-33334444', kind: 'capability', statement: '枚举内断言', origin: 'derived', evidenceCount: 1 },
            ],
          },
          openCandidates: { total: 0, evidencePending: 0 },
        },
      }),
    });
    expect(view.innerHTML).toContain('<span class="badge">trait</span>枚举外断言<span class="hint">auto · 证据 2</span>');
    expect(view.innerHTML).toContain('<span class="badge">能力</span>枚举内断言<span class="hint">派生 · 证据 1</span>');
    destroy();
  });
});

describe('TASK-376 shape 杂族 · Agent 详情（agentsView.ts:140）prettyOf 传入字符串', () => {
  it('#21 declared.mission 为字符串：原样呈现（不 JSON 加引号）；镜像：nonGoals 数组仍按 JSON 序列化呈现', async () => {
    const { view, destroy } = await mountAgentDetail({
      insight: agentInsight({ declared: { mission: '字符串使命', nonGoals: ['不负责其它'] } }),
    });
    expect(view.innerHTML).toContain('<dt>mission</dt><dd>字符串使命</dd>');
    expect(view.innerHTML).toContain('<dt>nonGoals</dt><dd>[&quot;不负责其它&quot;]</dd>');
    destroy();
  });
});

// ---------- #22 Agent 详情 agentsView.ts:207（report 应答缺 reportSummary） ----------

describe('TASK-376 shape 杂族 · Agent 详情（agentsView.ts:207）report 接口响应缺 reportSummary', () => {
  it('#22 report 应答为 null（非对象）：报告摘要区进「响应形状异常」错误条并可重试，其余三区照常；镜像：对象应答正常渲染', async () => {
    const broken = await mountAgentDetail({ report: null });
    expect(broken.view.innerHTML).toContain('报告摘要加载失败：响应形状异常（reportSummary 键缺失）');
    expect(broken.view.innerHTML).toContain('data-action="retry"');
    expect(broken.view.innerHTML).not.toContain('分组数（groupCount）');
    expect(broken.view.innerHTML).toContain('认知洞察（insight · 生成于'); // 其余分区不受影响
    broken.destroy();
    const ok = await mountAgentDetail();
    expect(ok.view.innerHTML).toContain('<dt>分组数（groupCount）</dt><dd>0</dd>');
    ok.destroy();
  });
});

// ---------- #23-#24 审批详情 approvalDetailPage.ts:49 / :67（任务接口 status 非字符串） ----------

const REQ_ID = 'req-11112222ffff';
const APPROVAL_PATH = `/api/approvals/${REQ_ID}`;
const TASK_ID = 'task-aaaabbbbccccdddd';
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

describe('TASK-376 shape 杂族 · 审批详情（approvalDetailPage.ts:49）任务接口 status 非字符串', () => {
  it('#23 任务接口返回 status 为数值：任务状态降级为「—」并按 unknown 口径提示不可决议；镜像：字符串 status 正常出徽章与决议按钮', async () => {
    let numericStatus = true;
    const mount = async () => {
      const { ctx, view } = makeCtx(async (path) => (path === TASK_PATH ? jsonResponse(numericStatus ? { status: 42 } : { status: 'paused' }) : jsonResponse(approvalShow)));
      const handle = mountApprovalDetailPage(ctx, REQ_ID);
      await vi.waitFor(() => expect(view.innerHTML).toContain('tool-risky'));
      return { view, destroy: () => handle.destroy() };
    };
    const degraded = await mount();
    expect(degraded.view.innerHTML).toContain('<dt>任务状态</dt><dd><span class="hint">—</span></dd>');
    expect(degraded.view.innerHTML).toContain('任务状态 unknown 非挂起——审批不可决议（可能已被惰性超时终局，刷新查看）');
    expect(degraded.view.innerHTML).not.toContain('badge--status-');
    expect(degraded.view.innerHTML).not.toContain('<dd>42</dd>');
    expect(degraded.view.innerHTML).not.toMatch(/data-action="(approve|deny)"/);
    degraded.destroy();
    numericStatus = false;
    const normal = await mount();
    expect(normal.view.innerHTML).toContain('<dt>任务状态</dt><dd><span class="badge badge--status-paused">');
    expect(normal.view.innerHTML).toMatch(/data-action="approve"/);
    normal.destroy();
  });
});

describe('TASK-376 shape 杂族 · 审批详情（approvalDetailPage.ts:67）已决议臂内任务接口 status 非字符串', () => {
  it('#24 裁决前复查已决议 + 任务接口 status 为数值：保留「该审批已被处理」拦截、任务状态由徽章降级为「—」、不 POST', async () => {
    let numericStatus = false;
    const { ctx, view } = makeCtx(async (path, init) => {
      if (init?.method === 'POST') return jsonResponse({});
      if (path === TASK_PATH) return jsonResponse(numericStatus ? { status: 42 } : { status: 'paused' });
      return jsonResponse({ ...approvalShow, request: { ...approvalShow.request, decision: 'approved', decidedAt: '2026-10-01T11:20:00.000Z' } });
    });
    const handle = mountApprovalDetailPage(ctx, REQ_ID);
    await vi.waitFor(() => expect(view.innerHTML).toContain('badge--decision-approved'));
    expect(view.innerHTML).toContain('<dt>任务状态</dt><dd><span class="badge badge--status-paused">'); // 镜像：首轮任务状态为字符串
    numericStatus = true; // 复查臂内的任务接口本次返回数值 status
    view.listeners.get('click')![0](clickEvent({ action: 'approve' }));
    await vi.waitFor(() => expect(view.innerHTML).toContain('该审批已被处理'));
    expect(view.innerHTML).toContain('<dt>任务状态</dt><dd><span class="hint">—</span></dd>');
    expect(view.innerHTML).not.toContain('badge--status-');
    expect(view.innerHTML).toContain('该请求已终局（只读）'); // 提示条仍按已决议口径呈现，不回退为 unknown 可决议文案
    expect(view.innerHTML).toMatch(/feedback--error/);
    handle.destroy();
  });
});

// ---------- #25 观测·演进详情 observeEvolutionView.ts:114（decidedBy 为空） ----------

const CANDIDATE_ID = 'cand-0000aaaa';

function candidateRow(partial: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    candidateId: CANDIDATE_ID,
    agentId: 'ag-1',
    trigger: 'repeated_failure',
    evidenceRefs: '[]',
    status: 'confirmed',
    proposedChange: '建议人工评审 shell 超时失败模式',
    createdAt: '2026-10-01T09:00:00.000Z',
    decidedAt: '2026-10-01T09:30:00.000Z',
    decidedBy: null,
    ...partial,
  };
}

describe('TASK-376 shape 杂族 · 观测·演进详情（observeEvolutionView.ts:114）decidedBy 为空的已裁决候选', () => {
  it('#25 已裁决但 decidedBy 为空：决议人回退占位「—」，决议时间照常；镜像：decidedBy 有值则原样呈现', async () => {
    const mount = async (row: Record<string, unknown>) => {
      const { ctx, view } = makeCtx(async () => jsonResponse(row));
      const handle = mountObserveEvolutionDetailPage(ctx, CANDIDATE_ID);
      await vi.waitFor(() => expect(view.innerHTML).toContain(`<code class="mono">${CANDIDATE_ID}</code>`));
      await flush();
      return { view, destroy: () => handle.destroy() };
    };
    const fallback = await mount(candidateRow());
    expect(fallback.view.innerHTML).toMatch(/<div class="kv"><dt>决议时间<\/dt><dd>\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}<\/dd><\/div><div class="kv"><dt>决议人<\/dt><dd>—<\/dd><\/div>/);
    expect(fallback.view.innerHTML).not.toContain('尚未决策');
    fallback.destroy();
    const named = await mount(candidateRow({ decidedBy: 'ops-alice' }));
    expect(named.view.innerHTML).toContain('<div class="kv"><dt>决议人</dt><dd>ops-alice</dd></div>');
    named.destroy();
  });
});

// ---------- #26-#30 任务详情 taskDetailView.ts:153 / :154 / :54 / :57 / :62 ----------

const DETAIL_TASK_ID = 'task-aaaabbbbccccdddd';
const DETAIL_TASK_PATH = `/api/tasks/${DETAIL_TASK_ID}`;

const detailTask = {
  taskId: DETAIL_TASK_ID,
  agentId: 'ag-1',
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

/** 任务详情挂载：events / evidence 两读面按参数替换，其余固定；以事件表渲染（task_created 类型行）作为信号 */
async function mountDetail(events: ReadonlyArray<Record<string, unknown>>, evidence: unknown = { ok: true, trace: { eventIds: [] }, failures: [], memories: [] }) {
  const { ctx, view } = makeCtx(async (path) => {
    if (path === DETAIL_TASK_PATH) return jsonResponse(detailTask);
    if (path === `${DETAIL_TASK_PATH}/events`) return jsonResponse(events);
    if (path === `${DETAIL_TASK_PATH}/evidence`) return jsonResponse(evidence);
    if (path === TASKS_PATH) return jsonResponse({ tasks: [], total: 0 });
    throw new Error(`未预期的请求：${path}`);
  });
  const handle = mountTaskDetailPage(ctx, DETAIL_TASK_ID);
  await vi.waitFor(() => expect(view.innerHTML).toContain('>task_created</td>'));
  await vi.waitFor(() => expect(view.innerHTML).toContain('<h3 class="card__title">证据</h3>')); // 三读面均已落渲染
  return { view, destroy: () => handle.destroy() };
}

const EVT_TS = '2026-10-01T10:00:06.000Z';

describe('TASK-376 shape 杂族 · 任务详情（taskDetailView.ts:153）事件行有 callKind 但缺 callNo', () => {
  it('#26 callKind 有值、callNo 缺席：调用面回退「调用 — · <callKind>」；镜像：callNo 有值则显示序号', async () => {
    const { view, destroy } = await mountDetail([
      { eventId: 'evt-11112222', eventType: 'task_created', timestamp: EVT_TS, callNo: 0, callKind: null, attemptNo: 1 },
      { eventId: 'evt-33334444', eventType: 'model_call', timestamp: EVT_TS, callKind: 'model', attemptNo: 1 },
      { eventId: 'evt-55556666', eventType: 'model_call', timestamp: EVT_TS, callNo: 2, callKind: 'model', attemptNo: 1 },
    ]);
    expect(view.innerHTML).toContain('<td>调用 — · model</td>');
    expect(view.innerHTML).toContain('<td>调用 2 · model</td>');
    expect(view.innerHTML).not.toContain('undefined');
    destroy();
  });
});

describe('TASK-376 shape 杂族 · 任务详情（taskDetailView.ts:154）无 attemptNo 的事件行', () => {
  it('#27 attemptNo 缺席：尝试列回退「—」；镜像：attemptNo 有值则显示数值', async () => {
    const { view, destroy } = await mountDetail([
      { eventId: 'evt-11112222', eventType: 'task_created', timestamp: EVT_TS, callNo: 0, callKind: null },
      { eventId: 'evt-33334444', eventType: 'model_call', timestamp: EVT_TS, callNo: 1, callKind: 'model', attemptNo: 3 },
    ]);
    expect(view.innerHTML).toMatch(/<td>—<\/td>\s*<td>—<\/td>\s*<\/tr>/);
    expect(view.innerHTML).toMatch(/<td>调用 1 · model<\/td>\s*<td>3<\/td>\s*<\/tr>/);
    expect(view.innerHTML).not.toContain('<td>undefined</td>');
    destroy();
  });
});

const evidenceBase = { ok: true, taskId: DETAIL_TASK_ID };

describe('TASK-376 shape 杂族 · 任务详情（taskDetailView.ts:54）evidence trace.eventIds 含非字符串元素', () => {
  it('#28 eventIds 混入非字符串元素：仅字符串元素派生 trace_event 引用行；镜像：同应答内合法元素照常出链', async () => {
    const { view, destroy } = await mountDetail([{ eventId: 'evt-11112222', eventType: 'task_created', timestamp: EVT_TS, attemptNo: 1 }], {
      ...evidenceBase,
      trace: { eventIds: ['evt-ok000001', 42, ''] },
    });
    expect(view.innerHTML).toMatch(new RegExp(`href="#/observe/evidence\\?ref=${encodeURIComponent('trace_event:evt-ok000001')}">trace_event:evt-ok000001</a></td>\\s*<td>trace_event</td>`));
    expect(view.innerHTML).not.toContain('trace_event:42');
    expect(view.innerHTML).not.toContain('trace_event:</a>');
    destroy();
  });
});

describe('TASK-376 shape 杂族 · 任务详情（taskDetailView.ts:57）evidence failures 含缺 recordId 的对象元素', () => {
  it('#29 failures 混入缺 recordId 的对象 / null：仅带字符串 recordId 的元素派生 failure 引用行', async () => {
    const { view, destroy } = await mountDetail([{ eventId: 'evt-11112222', eventType: 'task_created', timestamp: EVT_TS, attemptNo: 1 }], {
      ...evidenceBase,
      trace: { eventIds: [] },
      failures: [{ recordId: 'rec-ok000001', subClass: 'tool.shell.timeout' }, { subClass: 'tool.shell.timeout' }, null, 'rec-str'],
    });
    expect(view.innerHTML).toMatch(/>failure:rec-ok000001<\/a><\/td>\s*<td>failure<\/td>/);
    expect(view.innerHTML).not.toContain('failure:undefined');
    expect(view.innerHTML).not.toContain('failure:rec-str');
    destroy();
  });
});

describe('TASK-376 shape 杂族 · 任务详情（taskDetailView.ts:62）evidence memories 含缺 memoryId 的对象元素', () => {
  it('#30 memories 混入缺 memoryId 的对象 / 非对象元素：仅带字符串 memoryId 的元素派生 memory 引用行', async () => {
    const { view, destroy } = await mountDetail([{ eventId: 'evt-11112222', eventType: 'task_created', timestamp: EVT_TS, attemptNo: 1 }], {
      ...evidenceBase,
      trace: { eventIds: [] },
      failures: [],
      memories: [{ memoryId: 'mem-ok000001', kind: 'lesson' }, { kind: 'lesson' }, 'mem-str'],
    });
    expect(view.innerHTML).toMatch(/>memory:mem-ok000001<\/a><\/td>\s*<td>memory<\/td>/);
    expect(view.innerHTML).not.toContain('memory:undefined');
    expect(view.innerHTML).not.toContain('memory:mem-str');
    destroy();
  });
});

// ---------- #31 任务筛选 taskFilters.ts:105（七状态之外的 status 行） ----------

describe('TASK-376 shape 杂族 · 任务筛选（taskFilters.ts:105）七状态之外的 status 行', () => {
  it('#31 status 为七状态之外的字符串：不计数（八格保持 0 / 合法行照常计数）；返回值不含额外键', () => {
    const counts = countByStatus([{ status: 'archived' }, { status: 'running' }, { status: '' }]);
    expect(counts).toEqual({ created: 0, queued: 0, running: 1, paused: 0, succeeded: 0, failed: 0, cancelled: 0 });
    expect(Object.keys(counts)).toHaveLength(7);
    expect((counts as Record<string, number>).archived).toBeUndefined();
  });
});
