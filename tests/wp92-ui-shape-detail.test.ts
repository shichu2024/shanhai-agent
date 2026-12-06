import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mountObserveEvidencePage } from '../src/portal/ui/observeEvidencePage.js';
import { mountObserveEvolutionDetailPage } from '../src/portal/ui/observeEvolutionDetailPage.js';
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

// 每日优化第九十二批（TASK-374）：C 类 branches 加固 · portal/ui shape 族 · detail-shape（#6-#15）。
// 范围 = 详情读面「成功但应答字段类型不合规」的逐字段回退分支（归档 v4「## C」节）：
//   observeEvidencePage:20/21/22/24 · observeEvolutionDetailPage:38/39/40/41/42/46。
// 只加测试、零 src 改动：桩写法沿用 tests/wp7-3-observe-evidence.test.ts / wp7-3-observe-evolution.test.ts
//（node 环境无 DOM，view/doc/timerHost 全注入）。每个用例断言回退后的可观察渲染结果（空单元格 / 占位「—」/ 空预格式块 / 空态）。
// 备注：taskDetailPage.ts:26（任务详情应答非对象）回退为 {} 后视图层 shortId(undefined) 抛 TypeError
//（Unhandled Rejection），不改 src 无法以通过的用例承接——该位置本批不闭合，见交付评论未闭合清单。

const NOW = Date.parse('2026-10-01T12:00:00.000Z');
const EVIDENCE_REF = 'task:task-11112222';
const EVIDENCE_PATH = `/api/evidence/${encodeURIComponent(EVIDENCE_REF)}`;
const CANDIDATE_ID = 'cand-0000aaaa';
const CANDIDATE_PATH = `/api/evolution/${CANDIDATE_ID}`;

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function makeCtx(fetchImpl: (path: string, init?: RequestInit) => Promise<Response>): { ctx: PageCtx; view: StubEl; doc: StubDoc; timers: FakeTimer[] } {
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

// ---------- #6-#9 观测·证据 observeEvidencePage.ts:20/21/22/24 ----------

function evidenceRow(partial: Record<string, unknown>): Record<string, unknown> {
  return {
    ref: EVIDENCE_REF,
    kind: 'task',
    status: 'verified',
    occurredAt: '2026-10-01T10:00:00.000Z',
    digest: 'abcdef0123456789abcdef',
    payload: '{"result":"ok"}',
    ...partial,
  };
}

/** ?ref= 直落查询；以 digest 短码出现作为「结果区已渲染」信号，并核对只发一次详情读 */
async function lookupEvidence(partial: Record<string, unknown>): Promise<{ view: StubEl; reads: string[]; destroy: () => void }> {
  const reads: string[] = [];
  const { ctx, view } = makeCtx(async (path) => { reads.push(path); return jsonResponse(evidenceRow(partial)); });
  const handle = mountObserveEvidencePage(ctx, { ref: EVIDENCE_REF });
  await vi.waitFor(() => expect(view.innerHTML).toContain('abcdef012345'));
  expect(reads).toEqual([EVIDENCE_PATH]);
  // 守卫键 ref/digest 齐全 → 走正常结果区，不进「响应形状异常」错误条
  expect(view.innerHTML).not.toContain('响应形状异常');
  expect(view.innerHTML).not.toContain('role="alert"');
  return { view, reads, destroy: () => handle.destroy() };
}

describe('TASK-374 shape 族 · 观测·证据（observeEvidencePage.ts:20/21/22/24）详情字段类型不合规', () => {
  it('#6 kind 非字符串（数值）：类型格回退为空，其余五键照常', async () => {
    const { view, destroy } = await lookupEvidence({ kind: 7 });
    expect(view.innerHTML).toContain('<div class="kv"><dt>类型</dt><dd></dd></div>');
    expect(view.innerHTML).toContain('<div class="kv"><dt>状态</dt><dd>verified</dd></div>');
    expect(view.innerHTML).not.toContain('<dd>7</dd>');
    destroy();
  });

  it('#7 status 非字符串（数值）：状态格回退为空，类型格照常', async () => {
    const { view, destroy } = await lookupEvidence({ status: 9 });
    expect(view.innerHTML).toContain('<div class="kv"><dt>状态</dt><dd></dd></div>');
    expect(view.innerHTML).toContain('<div class="kv"><dt>类型</dt><dd>task</dd></div>');
    destroy();
  });

  it('#8 occurredAt 非字符串（数值）：发生时间回退为空串并按全局格式化呈现占位「—」', async () => {
    const { view, destroy } = await lookupEvidence({ occurredAt: 1790848800000 });
    expect(view.innerHTML).toContain('<div class="kv"><dt>发生时间</dt><dd>—</dd></div>');
    destroy();
  });

  it('#9 payload 非字符串（对象）：payload 区回退为空预格式块，不抛错、不泄对象原文', async () => {
    const { view, destroy } = await lookupEvidence({ payload: { result: 'ok' } });
    expect(view.innerHTML).toContain('<pre class="code-block"><code></code></pre>');
    expect(view.innerHTML).not.toContain('result');
    expect(view.innerHTML).not.toContain('[object Object]');
    destroy();
  });
});

// ---------- #10-#15 观测·演进详情 observeEvolutionDetailPage.ts:38-46 ----------

function candidateRow(partial: Record<string, unknown>): Record<string, unknown> {
  return {
    candidateId: CANDIDATE_ID,
    agentId: 'ag-1',
    trigger: 'repeated_failure',
    evidenceRefs: JSON.stringify([
      { taskId: 'task-1111', agentVersionId: 'ver-1', subClass: 'tool.shell.timeout', occurredAt: '2026-10-01T10:00:00.000Z' },
    ]),
    status: 'open',
    proposedChange: '建议人工评审 shell 超时失败模式',
    createdAt: '2026-10-01T09:00:00.000Z',
    decidedAt: null,
    decidedBy: null,
    ...partial,
  };
}

/** 详情读；以 ① 区候选全码出现作为「详情已渲染」信号，并核对不进错误态 */
async function loadCandidate(partial: Record<string, unknown>): Promise<{ view: StubEl; reads: string[]; destroy: () => void }> {
  const reads: string[] = [];
  const { ctx, view } = makeCtx(async (path) => { reads.push(path); return jsonResponse(candidateRow(partial)); });
  const handle = mountObserveEvolutionDetailPage(ctx, CANDIDATE_ID);
  await vi.waitFor(() => expect(view.innerHTML).toContain(`<code class="mono">${CANDIDATE_ID}</code>`));
  await flush();
  expect(reads).toEqual([CANDIDATE_PATH]);
  expect(view.innerHTML).not.toContain('error-state');
  expect(view.innerHTML).toContain('返回演进列表');
  return { view, reads, destroy: () => handle.destroy() };
}

describe('TASK-374 shape 族 · 观测·演进详情（observeEvolutionDetailPage.ts:38-46）字段类型不合规', () => {
  it('#10 agentId 非字符串（数值）：详情五区照常渲染，不进错误态（agentId 在详情视图无渲染出口）', async () => {
    const { view, destroy } = await loadCandidate({ agentId: 42 });
    expect(view.innerHTML).toContain('<span class="badge badge--evolution-open"><span class="badge__dot"></span>待决策</span>');
    expect(view.innerHTML).toContain('<div class="kv"><dt>触发</dt><dd>重复失败</dd></div>');
    expect(view.innerHTML).toContain('尚未决策');
    expect(view.innerHTML).toContain('建议人工评审 shell 超时失败模式'); // ③ 区提议变更照常
    expect(view.innerHTML).toContain('证据引用（点击跳夔牛·证据）'); // ④ 区证据引用照常
    destroy();
  });

  it('#11 trigger 非字符串（数值）：触发表格回退为空（不冒充枚举中文、不透出数值）', async () => {
    const { view, destroy } = await loadCandidate({ trigger: 7 });
    expect(view.innerHTML).toContain('<div class="kv"><dt>触发</dt><dd></dd></div>');
    expect(view.innerHTML).not.toContain('重复失败');
    destroy();
  });

  it('#12 status 非字符串（数值）：状态徽章降级为空标签徽章', async () => {
    const { view, destroy } = await loadCandidate({ status: 7 });
    expect(view.innerHTML).toContain('<span class="badge badge--evolution-"><span class="badge__dot"></span></span>');
    expect(view.innerHTML).not.toContain('待决策');
    destroy();
  });

  it('#13 proposedChange 非字符串（数值）：提议变更区回退为空预格式块', async () => {
    const { view, destroy } = await loadCandidate({ proposedChange: 7 });
    expect(view.innerHTML).toContain('<pre class="code-block"><code></code></pre>');
    expect(view.innerHTML).not.toContain('建议人工评审');
    destroy();
  });

  it('#14 createdAt 非字符串（数值）：创建时间回退为空串并按全局格式化呈现占位「—」', async () => {
    const { view, destroy } = await loadCandidate({ createdAt: 7 });
    expect(view.innerHTML).toContain('<div class="kv"><dt>创建时间</dt><dd>—</dd></div>');
    destroy();
  });

  it('#15 evidenceRefs 非字符串（数组而非 JSON 串，镜像：条目确在应答内）：按无引用处理，渲染空态、不出证据链接', async () => {
    const { view, destroy } = await loadCandidate({
      evidenceRefs: [{ taskId: 'task-1111', agentVersionId: 'ver-1', subClass: 'tool.shell.timeout', occurredAt: '2026-10-01T10:00:00.000Z' }],
    });
    expect(view.innerHTML).toContain('无证据引用');
    expect(view.innerHTML).not.toContain('feed-item');
    expect(view.innerHTML).not.toContain('#/observe/evidence?ref=task%3Atask-1111');
    destroy();
  });
});
