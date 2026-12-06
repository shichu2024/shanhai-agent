import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mountObserveCapabilitiesPage } from '../src/portal/ui/observeCapabilitiesPage.js';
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

// 每日优化第九十二批（TASK-374）：C 类 branches 加固 · portal/ui shape 族 · cap-row-shape（#24-#30）。
// 范围 = 能力矩阵行「字段类型不合规」的逐字段回退分支（observeCapabilitiesPage.ts:61/62/63/67）
// 与「字段为枚举外值」的词表回退分支（observeCapabilitiesView.ts:85/86/88）。
// 只加测试、零 src 改动：桩写法沿用 tests/wp91-ui-api-fail.test.ts（node 环境无 DOM，view/doc/timerHost 全注入）。
// 每个用例经页面挂载（/api/capabilities 应答 → capRowsOf 投影 → 矩阵行）断言回退后的可观察单元格。
// 枚举外值用例同时覆盖「枚举内值走词表」的镜像行，确保「原文透出」不是词表恒失效的假象。

const NOW = Date.parse('2026-10-01T12:00:00.000Z');
const TASKS_PATH = '/api/tasks?limit=100';
const CAPS_PATH = '/api/capabilities';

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

// ---------- fixtures ----------

function capRow(capabilityId: string, partial: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    capabilityId,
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

/** 无筛选挂载：选择器源即矩阵源；以目标行短码出现作为「矩阵已渲染」信号 */
async function mountMatrix(rows: Record<string, unknown>[]): Promise<{ view: StubEl; destroy: () => void }> {
  const { ctx, view } = makeCtx(async (path) => {
    if (path === TASKS_PATH) return jsonResponse({ tasks: [{ taskId: 't-ag-alpha', agentId: 'ag-alpha', status: 'queued', createdAt: '2026-10-01T10:00:00.000Z', endedAt: null }], total: 1 });
    if (path === CAPS_PATH) return jsonResponse(rows);
    throw new Error(`未预期的请求：${path}`);
  });
  const handle = mountObserveCapabilitiesPage(ctx, {});
  await vi.waitFor(() => expect(view.innerHTML).toContain('title="cap-00002222"'));
  expect(view.innerHTML).not.toContain('当前筛选无匹配');
  return { view, destroy: () => handle.destroy() };
}

/** 矩阵行 8 列：能力 ID / 类型 / 来源 / 陈述 / 状态 / 证据 / 登记时间 / 决议（单元格间为模板串换行缩进） */
const ID_CELL = '<td class="mono" title="cap-00002222">cap-0000</td>';

describe('TASK-374 shape 族 · 能力矩阵行（observeCapabilitiesPage.ts:61/62/63/67）字段类型不合规', () => {
  it('#24 能力行 kind 非字符串（数值）：类型格回退为空，其余列照常', async () => {
    const { view, destroy } = await mountMatrix([capRow('cap-00002222', { kind: 7 })]);
    expect(view.innerHTML).toMatch(new RegExp(`${ID_CELL}\\s+<td></td>\\s+<td>派生</td>\\s+<td title="能稳定完成 shell 调用">能稳定完成 shell 调用</td>\\s+<td>待确认</td>`));
    expect(view.innerHTML).not.toContain('<td>7</td>');
    destroy();
  });

  it('#25 能力行 origin 非字符串（数值）：来源格回退为空，类型 / 状态列照常', async () => {
    const { view, destroy } = await mountMatrix([capRow('cap-00002222', { origin: 7 })]);
    expect(view.innerHTML).toMatch(new RegExp(`${ID_CELL}\\s+<td>能力</td>\\s+<td></td>\\s+<td title="能稳定完成 shell 调用">`));
    expect(view.innerHTML).not.toContain('<td>7</td>');
    destroy();
  });

  it('#26 能力行 statement 非字符串（数值）：陈述格回退为空（含悬停 title），状态列照常', async () => {
    const { view, destroy } = await mountMatrix([capRow('cap-00002222', { statement: 7 })]);
    expect(view.innerHTML).toMatch(new RegExp(`<td>派生</td>\\s+<td title=""></td>\\s+<td>待确认</td>`));
    expect(view.innerHTML).not.toContain('<td title="7">');
    destroy();
  });

  it('#27 能力行 createdAt 非字符串（数值）：登记时间按全局格式化呈现占位「—」，证据计数照常', async () => {
    const { view, destroy } = await mountMatrix([capRow('cap-00002222', { createdAt: 7 })]);
    expect(view.innerHTML).toMatch(new RegExp(`<td>待确认</td>\\s+<td>1</td>\\s+<td>—</td>\\s+<td>—</td>`));
    destroy();
  });
});

describe('TASK-374 shape 族 · 能力矩阵行（observeCapabilitiesView.ts:85/86/88）字段为枚举外值', () => {
  it('#28 kind 为枚举外值：类型格原文透出（不吞成空、不冒充词表中文）；镜像行枚举内值仍走词表', async () => {
    const { view, destroy } = await mountMatrix([
      capRow('cap-00002222', { kind: 'alien' }),
      capRow('cap-11113333', { kind: 'limitation' }),
    ]);
    expect(view.innerHTML).toMatch(new RegExp(`${ID_CELL}\\s+<td>alien</td>\\s+<td>派生</td>`));
    expect(view.innerHTML).toMatch(/title="cap-11113333">cap-1111<\/td>\s+<td>局限<\/td>/); // 镜像：词表命中照常
    destroy();
  });

  it('#29 origin 为枚举外值：来源格原文透出；镜像行枚举内值仍走词表', async () => {
    const { view, destroy } = await mountMatrix([
      capRow('cap-00002222', { origin: 'alien' }),
      capRow('cap-11113333', { origin: 'manual' }),
    ]);
    expect(view.innerHTML).toMatch(new RegExp(`${ID_CELL}\\s+<td>能力</td>\\s+<td>alien</td>\\s+<td title=`));
    expect(view.innerHTML).toMatch(/title="cap-11113333">cap-1111<\/td>\s+<td>能力<\/td>\s+<td>人工<\/td>/);
    destroy();
  });

  it('#30 status 为枚举外值：状态格原文透出；镜像行枚举内值仍走词表', async () => {
    const { view, destroy } = await mountMatrix([
      capRow('cap-00002222', { status: 'alien' }),
      capRow('cap-11113333', { status: 'active' }),
    ]);
    expect(view.innerHTML).toMatch(new RegExp(`<td title="能稳定完成 shell 调用">能稳定完成 shell 调用</td>\\s+<td>alien</td>\\s+<td>1</td>`));
    expect(view.innerHTML).toMatch(/title="cap-11113333">cap-1111<\/td>\s+<td>能力<\/td>\s+<td>派生<\/td>\s+<td title="能稳定完成 shell 调用">[^<]*<\/td>\s+<td>已生效<\/td>/);
    destroy();
  });
});
