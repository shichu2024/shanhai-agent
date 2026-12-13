import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { mountAgentDetailPage } from '../src/portal/ui/agentsPage.js';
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

// TASK-393（branches 收口配置批 · 范围 7）：`portal/ui/agentsView.ts:140:binary-expr` 的 `?? '—'` 右臂——
// 应答缺 `declared.mission` 键时的视图兜底。`prettyOf(undefined)` → `JSON.stringify(undefined) === undefined` → '—'。
// 走公开挂载面 `mountAgentDetailPage` + 四读面应答桩（与 tests/wp7-4-agent-detail.test.ts 同口径）；
// 零 src 改动，仅加测试。

const NOW = Date.parse('2026-10-01T12:00:00.000Z');

const CARD = {
  agentId: 'ag-1',
  versionId: 'v-0001',
  specVersion: '1',
  contentHash: 'hash-abcdef',
  mission: { responsibilities: ['执行回显工具调用'] },
  nonGoals: ['修改文件内容'],
  tools: [{ toolId: 'echo-echo', riskLevel: 'L3' }],
  inputContract: { digest: 'd-in', type: 'object' },
  outputContract: { digest: 'd-out', type: 'object' },
  budgets: { maxModelCalls: 10 },
  approvalPolicy: { mode: 'onHighRisk' },
  evolutionPolicy: null,
};

// 基准 insight 应答：declared 为对象但不带 mission 键（JSON 应答缺键，解析后为 undefined）。
const INSIGHT_WITHOUT_MISSION = {
  agentId: 'ag-1',
  versionId: 'v-0001',
  generatedAt: '2026-10-01T12:00:00.000000000Z',
  declared: {
    agentId: 'ag-1',
    versionId: 'v-0001',
    specVersion: '1',
    contentHash: 'hash-abcdef',
    nonGoals: ['修改文件内容'],
    tools: [{ toolId: 'echo-echo', riskLevel: 'L3' }],
  },
  assertions: {
    active: { counts: { capability: 1, limitation: 0 }, entries: [{ capabilityId: 'cap-1', kind: 'capability', statement: '能稳定回显', origin: 'derived', evidenceCount: 2 }] },
    openCandidates: { total: 1, evidencePending: 0 },
    emptyHint: null,
  },
  behavior: {
    since: '2026-09-01T00:00:00.000000000Z',
    bucket: 'day',
    buckets: [],
    status: 'insufficient-sample',
    insufficientNote: null,
  },
  limitations: { entries: [], evidenceSummary: {} },
};

const TREND = {
  agentId: 'ag-1',
  bucket: 'day',
  since: null,
  until: '2026-10-01T12:00:00.999999999Z',
  buckets: [],
  coverage: { memoryFrom: null, note: 'coverage-from-memory:无前史' },
};

const REPORT = {
  agentId: 'ag-1',
  since: null,
  groups: [],
  promoteCriteria: { status: 'insufficient-sample', canaryPassRate: null, stablePassRate: null, canarySample: 0, threshold: '样本不足' },
  sideColumns: {
    approvalTimeoutCount: 0,
    toolUpgradeAffectedSpecs: [],
    stale: { queued: 0, paused: 0 },
    canaryRounds: { boundaryEvents: [], warning: null },
  },
  healthPanel: { traceEventCount: 0, traceFileCount: 0, t1QueryP95Ms: null, triggered: false, note: '' },
};

function makeCtx(fetchImpl: (path: string) => Promise<Response>): { ctx: PageCtx; view: StubEl; doc: StubDoc; timers: FakeTimer[] } {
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

function fetchOf(insight: unknown): (path: string) => Promise<Response> {
  return async (path: string): Promise<Response> => {
    if (path === '/api/agents/ag-1/card') return jsonResponse(CARD);
    if (path === '/api/agents/ag-1/insight') return jsonResponse(insight);
    if (path.startsWith('/api/agents/ag-1/trend')) return jsonResponse(TREND);
    if (path === '/api/agents/ag-1/report') return jsonResponse(REPORT);
    throw new Error(`未预期的请求：${path}`);
  };
}

describe('TASK-393 agentsView.ts:140 prettyOf 的 ?? 兜底（应答缺 declared.mission 键）', () => {
  beforeEach(() => {
    vi.stubGlobal('sessionStorage', makeSessionStorageStub({ 'shanhai-portal-token': 'tok-393' }));
    vi.stubGlobal('location', { hash: '#/agents/ag-1' });
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('insight 应答的 declared 缺 mission 键：声明面 mission 行走兜底「—」，不渲染 "undefined" / 抛错', async () => {
    const { ctx, view } = makeCtx(fetchOf(INSIGHT_WITHOUT_MISSION));
    const handle = mountAgentDetailPage(ctx, 'ag-1', {});
    await vi.waitFor(() => expect(view.innerHTML).toContain('声明面'));
    const html = view.innerHTML;
    expect(html).toContain('<dt>mission</dt><dd>—</dd>');
    expect(html).not.toContain('undefined');
    // 同一声明面其余行照常渲染（nonGoals 走 JSON 串形态）
    expect(html).toContain('修改文件内容');
    handle.destroy();
  });

  it('对照：declared 带 mission 键时按 JSON 串形态渲染，不走兜底', async () => {
    const { ctx, view } = makeCtx(fetchOf({
      ...INSIGHT_WITHOUT_MISSION,
      declared: { ...INSIGHT_WITHOUT_MISSION.declared, mission: { responsibilities: ['执行回显工具调用'] } },
    }));
    const handle = mountAgentDetailPage(ctx, 'ag-1', {});
    await vi.waitFor(() => expect(view.innerHTML).toContain('执行回显工具调用'));
    const html = view.innerHTML;
    expect(html).toContain('<dt>mission</dt><dd>{&quot;responsibilities&quot;:[&quot;执行回显工具调用&quot;]}</dd>');
    expect(html).not.toContain('<dt>mission</dt><dd>—</dd>');
    handle.destroy();
  });
});
