import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { esc } from '../src/portal/ui/components.js';
import { UI_ERROR_TEXT, explainFailure } from '../src/portal/ui/errors.js';
import { agentCatalogHtml, agentDetailHtml, type AgentCatalogModel, type AgentDetailModel } from '../src/portal/ui/agentsView.js';
import { mountAgentsPage } from '../src/portal/ui/agentsPage.js';
import { mountTaskDetailPage } from '../src/portal/ui/taskDetailPage.js';
import { observeOverviewHtml, type OverviewModel } from '../src/portal/ui/observeOverviewView.js';
import { tasksPageHtml, type TasksPageModel } from '../src/portal/ui/tasksView.js';
import { taskDetailHtml, type EventRow, type TaskDetailRow } from '../src/portal/ui/taskDetailView.js';
import type { PageCtx } from '../src/portal/ui/pageCtx.js';
import type { TimerHost } from '../src/portal/ui/poll.js';

// 每日优化第一百零五批（TASK-402）· 安全修复批 A 回归网补强——前端行为面（静态守卫在 wp402-1）：
//   R1 错误码面漂移：invalid_path_encoding / payload_too_large 两码的 UI 文案（码面派生比对守卫在 tests/wp7-2-write-errors.test.ts）；
//   R2 既有 sink 闭合：taskDetailView 事件流 callNo / attemptNo 在视图本体转义；
//   R2 事件驱动路径：重试 → renderError、点击 → feedback（服务端 code / message / mode hostile）在 CI 内断言 RAW=0
//      （TASK-398 的 F-01 回归只断言首拉落定态）。
// 每日优化后续批（TASK-417）· 守卫加固第二期 N1：此前登记为 NUM 例外的数值插值（计数 / 长度 / 算术结果）
//   统一在 sink 本体经 esc()——sink 不依赖「来源是数值」的类型自律；正常数值产物逐字不变。
// 节点环境无脚本执行能力，RAW=0 断言的是「innerHTML 中不存在原始标签」——脚本得以执行的前提。

// ======================================================================
// R1 两码文案（errors.ts）
// ======================================================================

describe('TASK-402 R1：invalid_path_encoding / payload_too_large 的 UI 文案', () => {
  /** 技术概念词——文案面向最终用户，不得出现（码名 / 协议 / 编码术语 / 状态码） */
  const TECHNICAL = /invalid_path_encoding|payload_too_large|URI|encode|decode|percent|malformed|JSON|MiB|payload|\b[45]\d\d\b|编码|解码|百分号|字节|请求体/i;

  it.each(['invalid_path_encoding', 'payload_too_large'])('%s：有专属文案、非空、不含技术概念', (code) => {
    const text: unknown = UI_ERROR_TEXT[code];
    expect(typeof text === 'string' && text.length > 0).toBe(true);
    expect(text as string).not.toMatch(TECHNICAL);
  });

  it.each(['invalid_path_encoding', 'payload_too_large'])('%s：explainFailure 命中专属文案，不回退为「code：服务端 message」直显', (code) => {
    const shown = explainFailure({ ok: false, kind: 'http', status: 400, code, message: '<svg onload=window.__x=1>' });
    expect(shown).toBe(UI_ERROR_TEXT[code]);
    expect(shown).not.toContain('<svg');
  });
});

// ======================================================================
// R2 既有 sink 闭合（taskDetailView 事件流 callNo / attemptNo）
// ======================================================================

const RAW_TAG = /<(?:img|script|svg|iframe|body)\b/gi;
const rawTagCount = (html: string): number => (html.match(RAW_TAG) ?? []).length;
const HOSTILE_CODE = '<img src=x onerror="window.__x=(window.__x||0)+1">';
const HOSTILE_MESSAGE = '<svg onload=window.__x=1>';
const HOSTILE_MODE = '</p><script>window.__x=1</script>';

const TASK_ID = 'task-aaaabbbbccccdddd';
const PAUSED_TASK = {
  taskId: TASK_ID, agentId: 'ag-1', agentVersionId: 'ver-9', input: '{}', status: 'paused',
  attemptCount: 1, modelCallCount: 3, tokensUsed: 10, createdAt: '2026-10-01T10:00:00.000Z', endedAt: null,
  cancelReason: null, parentTaskId: null,
};

describe('TASK-402 R2 既有 sink 闭合：事件流 callNo / attemptNo 在视图本体转义', () => {
  it('数值列照常直出（既有展示不变）', () => {
    const html = taskDetailHtml({ task: PAUSED_TASK, events: [{ eventId: 'e-1', eventType: 'task_created', timestamp: '2026-10-01T10:00:00.000Z', callNo: 3, callKind: 'tool', attemptNo: 2 }], evidence: [], children: [], feedback: null, now: 0 });
    expect(html).toContain('<td>调用 3 · tool</td>');
    expect(html).toContain('<td>2</td>');
  });

  it('缺失列显示占位符（既有展示不变）', () => {
    const html = taskDetailHtml({ task: PAUSED_TASK, events: [{ eventId: 'e-1', eventType: 'task_created', timestamp: '2026-10-01T10:00:00.000Z' }], evidence: [], children: [], feedback: null, now: 0 });
    expect(html).toContain('<td>—</td>');
  });

  it('sink 本体不依赖来源自律：非数值经类型系统缝隙进入视图，仍以转义文本呈现（RAW=0）', () => {
    // 控制器读面（TASK-397 isEventRow）已按数值过滤——此处绕过控制器，直接验证 sink 本体
    const hostile = {
      eventId: 'e-1', eventType: 'task_created', timestamp: '2026-10-01T10:00:00.000Z',
      callNo: HOSTILE_MODE as unknown as number, callKind: 'tool', attemptNo: HOSTILE_CODE as unknown as number,
    } as EventRow;
    const html = taskDetailHtml({ task: PAUSED_TASK, events: [hostile], evidence: [], children: [], feedback: null, now: 0 });
    expect(rawTagCount(html)).toBe(0);
    expect(html).toContain(`<td>调用 ${esc(HOSTILE_MODE)} · tool</td>`);
    expect(html).toContain(`<td>${esc(HOSTILE_CODE)}</td>`);
  });
});

// ======================================================================
// TASK-417 N1 数值插值 sink 本体转义（原 NUM 例外 33 处：agentsView 16 / observeOverviewView 4 /
// taskDetailView 4 / tasksView 8；observeEvidenceView 的 `pretty.length` 与 taskDetailView 的 `children.length`
// 取自字符串 / 数组的 length，运行期不可能携带字符串；`Math.max(b.heightPct, 2)` 对字符串得 NaN、
// `approvalTimeoutCount > 0` 对字符串恒假——这 4 处经类型缝隙不可达，仅由 wp402-1 静态守卫钉死）
// ======================================================================

/** 把模型里标注为 number 的字段全部替换为 hostile 字符串（递归对象与数组；模拟服务端经类型系统缝隙送字符串） */
function hostileNumbers<T>(model: T, hostile: string): T {
  if (typeof model === 'number') return hostile as unknown as T;
  if (Array.isArray(model)) return model.map((item) => hostileNumbers(item, hostile)) as unknown as T;
  if (model === null || typeof model !== 'object') return model;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(model as Record<string, unknown>)) out[key] = hostileNumbers(value, hostile);
  return out as T;
}

const NUMERIC_HOSTILE = '<img src=x onerror="window.__n=(window.__n||0)+1">';

describe('TASK-417 N1：数值插值在 sink 本体经 esc()——非数值经类型系统缝隙进入视图，仍以转义文本呈现（RAW=0）', () => {
  const catalog: AgentCatalogModel = {
    rows: [{ agentId: 'ag-1', candidate: 1, active: 2, retired: 3 }],
    now: 0,
  };

  it('Agent 目录：三枚举计数正常数值照常直出', () => {
    expect(agentCatalogHtml(catalog)).toContain('<td>待确认 1 / 已生效 2 / 已退场 3</td>');
  });

  it('Agent 目录：三枚举计数 hostile → 转义文本（RAW=0）', () => {
    const html = agentCatalogHtml(hostileNumbers(catalog, NUMERIC_HOSTILE));
    expect(rawTagCount(html)).toBe(0);
    expect(html).toContain(`<td>待确认 ${esc(NUMERIC_HOSTILE)} / 已生效 ${esc(NUMERIC_HOSTILE)} / 已退场 ${esc(NUMERIC_HOSTILE)}</td>`);
  });

  const detail: AgentDetailModel = {
    agentId: 'ag-1',
    card: {
      error: null,
      data: {
        agentId: 'ag-1', versionId: 'ver-1', specVersion: '1', contentHash: 'hash-1', mission: [], nonGoals: [], tools: [],
        inputContract: { digest: 'd1', type: 'json' }, outputContract: { digest: 'd2', type: 'json' },
        budgetsJson: '{}', approvalJson: '{}', evolutionJson: '{}',
      },
    },
    insight: {
      error: null,
      data: {
        generatedAt: '2026-10-01T10:00:00.000Z', versionId: 'ver-1', declared: {},
        activeCounts: { capability: 4, limitation: 5 },
        activeEntries: [{ capabilityId: 'cap-1', kind: 'fact', statement: 's', origin: 'o', evidenceCount: 6 }],
        openCandidates: { total: 7, evidencePending: 8 },
        emptyHint: null, behaviorSince: '2026-09-01', behaviorStatus: 'ok', behaviorInsufficientNote: null,
      },
    },
    trend: {
      error: null,
      data: {
        bars: [{ key: 'd1', total: 9, succeeded: 10, excludedCancelled: 11, contractFailures: 12, rateLabel: '1.000', heightPct: 50 }],
        coverageNote: '注记',
        summary: { bucket: 'day', bucketCount: 1, hasData: true, latestKey: 'd1', latestRateLabel: '1.000' },
      },
    },
    report: { error: null, data: { agentId: 'ag-1', groupCount: 13, promoteLabel: '建议晋级', approvalTimeoutCount: 14, healthTriggered: false, healthNote: '注记' } },
    bucket: 'day',
    now: 0,
  };

  it('Agent 详情：四区数值正常照常直出', () => {
    const html = agentDetailHtml(detail);
    expect(html).toContain('capability 4 / limitation 5；待补证据候选 8/7');
    expect(html).toContain('证据 6</span>');
    expect(html).toContain('共 1 桶');
    expect(html).toContain('total 9 / succeeded 10 / excludedCancelled 11 / contractFailures 12 /');
    expect(html).toContain('<dt>分组数（groupCount）</dt><dd>13</dd>');
    expect(html).toContain('审批超时 14</span>');
  });

  it('Agent 详情：四区数值 hostile → 转义文本（RAW=0）', () => {
    const html = agentDetailHtml(hostileNumbers(detail, NUMERIC_HOSTILE));
    expect(rawTagCount(html)).toBe(0);
    expect(html).toContain(`capability ${esc(NUMERIC_HOSTILE)} / limitation ${esc(NUMERIC_HOSTILE)}；待补证据候选 ${esc(NUMERIC_HOSTILE)}/${esc(NUMERIC_HOSTILE)}`);
    expect(html).toContain(`证据 ${esc(NUMERIC_HOSTILE)}</span>`);
    expect(html).toContain(`共 ${esc(NUMERIC_HOSTILE)} 桶`);
    expect(html).toContain(`total ${esc(NUMERIC_HOSTILE)} / succeeded ${esc(NUMERIC_HOSTILE)} / excludedCancelled ${esc(NUMERIC_HOSTILE)} / contractFailures ${esc(NUMERIC_HOSTILE)} /`);
    expect(html).toContain(`<dt>分组数（groupCount）</dt><dd>${esc(NUMERIC_HOSTILE)}</dd>`);
    expect(html).toContain('<span class="badge">审批超时 0</span>'); // `approvalTimeoutCount > 0` 对字符串恒假：该插值经类型缝隙不可达，仅由 wp402-1 静态守卫钉死
    expect(html).toContain('height:NaN%'); // Math.max(字符串, 2) = NaN：柱高不承载任何 HTML，亦不出现原始标签
  });

  const overview: OverviewModel = {
    taskCounts: { created: 1, queued: 2, running: 3, paused: 4, succeeded: 5, failed: 6, cancelled: 7 },
    taskTotal: 28, taskTotalAll: 28, successRate: 0.5, pendingCount: 9,
    oldestPending: '', capabilityCounts: { candidate: 10, active: 11, retired: 12 },
    timeline: [], loading: false, now: 0,
  };

  it('观测·总控：统计卡数值正常照常直出', () => {
    const html = observeOverviewHtml(overview);
    expect(html).toContain('<span class="stat-card__value">28</span><span class="stat-card__label">合计</span>');
    expect(html).toContain('<span class="stat-card__value">9</span><span class="stat-card__label">待决议</span>');
    expect(html).toContain('<span class="stat-card__value">10</span>');
  });

  it('观测·总控：统计卡数值 hostile → 转义文本（RAW=0）', () => {
    const h = NUMERIC_HOSTILE;
    const html = observeOverviewHtml(hostileNumbers(overview, h));
    expect(rawTagCount(html)).toBe(0);
    expect(html).toContain(`<span class="stat-card__value">${esc(h)}</span><span class="stat-card__label">合计</span>`);
    expect(html).toContain(`<span class="stat-card__value">${esc(h)}</span><span class="stat-card__label">待决议</span>`);
    expect(html).toContain(`<span class="stat-card__value">${esc(h)}</span><span class="stat-card__label">已生效</span>`);
    // 七状态卡 + 合计 + 待决议 + 能力三枚举 = 12 处数值插值全部经转义（成功率卡经 Math.round 为 NaN%，不计）
    expect(html.split(`<span class="stat-card__value">${esc(h)}</span>`).length - 1).toBe(7 + 1 + 1 + 3);
  });

  const counted: TaskDetailRow = { ...PAUSED_TASK, attemptCount: 21, modelCallCount: 22, tokensUsed: 23000 };

  it('任务详情：三列数值正常照常直出（千分位照常）', () => {
    const html = taskDetailHtml({ task: counted, events: [], evidence: [], children: [], feedback: null, now: 0 });
    expect(html).toContain('<dt>尝试次数</dt><dd>21</dd>');
    expect(html).toContain('<dt>模型调用</dt><dd>22</dd>');
    expect(html).toContain('<dt>Token 用量</dt><dd>23,000</dd>');
  });

  it('任务详情：三列数值 hostile → 转义文本（RAW=0）', () => {
    const h = NUMERIC_HOSTILE;
    const html = taskDetailHtml({ task: { ...counted, attemptCount: h as unknown as number, modelCallCount: h as unknown as number, tokensUsed: h as unknown as number }, events: [], evidence: [], children: [], feedback: null, now: 0 });
    expect(rawTagCount(html)).toBe(0);
    expect(html).toContain(`<dt>尝试次数</dt><dd>${esc(h)}</dd>`);
    expect(html).toContain(`<dt>模型调用</dt><dd>${esc(h)}</dd>`);
    expect(html).toContain(`<dt>Token 用量</dt><dd>${esc(h)}</dd>`); // formatThousands 对非数值原样 String()，转义落在 sink 本体
  });

  const list: TasksPageModel = {
    stats: { created: 1, queued: 2, running: 3, paused: 4, succeeded: 5, failed: 6, cancelled: 7 },
    total: 28,
    rows: [{ taskId: TASK_ID, agentId: 'ag-1', status: 'paused', createdAt: '2026-10-01T10:00:00.000Z', endedAt: null, attemptCount: 31, modelCallCount: 32, tokensUsed: 33000 }],
    runningStaleIds: [],
    page: 0,
    pageCount: 3,
    filters: { status: null, agent: null, range: 'all' },
    agentOptions: [],
    search: '',
    feedback: null,
    now: 0,
  };

  it('任务工作台：统计卡 / 行内三列 / 分页正常照常直出', () => {
    const html = tasksPageHtml(list);
    expect(html).toContain('<span class="stat-card__value">28</span><span class="stat-card__label">合计</span>');
    expect(html).toContain('<td>31</td>');
    expect(html).toContain('<td>33,000</td>');
    expect(html).toContain('第 1 / 3 页');
  });

  it('任务工作台：统计卡 / 行内三列 / 分页 hostile → 转义文本（RAW=0）', () => {
    const h = NUMERIC_HOSTILE;
    const html = tasksPageHtml(hostileNumbers(list, h));
    expect(rawTagCount(html)).toBe(0);
    expect(html).toContain(`<span class="stat-card__value">${esc(h)}</span><span class="stat-card__label">合计</span>`);
    expect(html).toContain(`<td>${esc(h)}</td>`);
    expect(html).toContain(`第 ${esc(`${h}1`)} / ${esc(h)} 页`); // page + 1 对字符串是拼接——同样只能以转义文本呈现
  });
});

// ======================================================================
// R2 事件驱动路径
// ======================================================================

type Listener = (ev: unknown) => void;

interface StubView {
  innerHTML: string;
  listeners: Map<string, Listener[]>;
}

type Responder = (path: string, init?: RequestInit) => Response;

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

async function settle(): Promise<void> {
  for (let i = 0; i < 6; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
}

/** 页面控制器桩：内容区元素记录 innerHTML 与监听器；fetch 桩按路径应答并记录 POST */
function stubCtx(): { ctx: PageCtx; view: StubView; posts: string[]; setRespond(next: Responder): void } {
  const view: StubView = { innerHTML: '', listeners: new Map() };
  const docListeners = new Map<string, Listener[]>();
  const listen = (bag: Map<string, Listener[]>) => (type: string, fn: Listener): void => {
    bag.set(type, [...(bag.get(type) ?? []), fn]);
  };
  const unlisten = (bag: Map<string, Listener[]>) => (type: string, fn: Listener): void => {
    bag.set(type, (bag.get(type) ?? []).filter((f) => f !== fn));
  };
  const posts: string[] = [];
  let respond: Responder = () => jsonResponse(200, {});
  const fetchImpl = ((input: unknown, init?: RequestInit) => {
    const pathName = String(input);
    if (init?.method === 'POST') posts.push(pathName);
    return Promise.resolve(respond(pathName, init));
  }) as unknown as typeof fetch;
  const viewEl = {
    get innerHTML() { return view.innerHTML; },
    set innerHTML(html: string) { view.innerHTML = html; },
    addEventListener: listen(view.listeners),
    removeEventListener: unlisten(view.listeners),
  };
  const ctx: PageCtx = {
    doc: { hidden: false, addEventListener: listen(docListeners), removeEventListener: unlisten(docListeners) } as unknown as Document,
    view: viewEl as unknown as HTMLElement,
    fetchImpl,
    timerHost: { set: () => 1, clear: () => {} } satisfies TimerHost,
    confirmBox: () => true,
    now: () => 0,
  };
  return { ctx, view, posts, setRespond(next: Responder): void { respond = next; } };
}

function click(view: StubView, dataset: Record<string, string>): void {
  const handlers = view.listeners.get('click') ?? [];
  expect(handlers.length).toBeGreaterThan(0);
  for (const fn of handlers) fn({ target: { closest: (sel: string) => (sel === '[data-action]' ? { dataset } : null) } });
}

/** 任务详情四读面桩：任务行恒为 paused，事件 / 证据 / 子任务为空；POST 交由 writeResponder */
function detailResponder(writeResponder: Responder): Responder {
  return (pathName, init) => {
    if (init?.method === 'POST') return writeResponder(pathName, init);
    if (pathName.startsWith('/api/tasks?')) return jsonResponse(200, { tasks: [], total: 0 });
    if (pathName.endsWith('/events')) return jsonResponse(200, []);
    if (pathName.endsWith('/evidence')) return jsonResponse(200, {});
    return jsonResponse(200, PAUSED_TASK);
  };
}

afterEach(() => { vi.unstubAllGlobals(); });

describe('TASK-402 R2 事件驱动路径：重试 → renderError、点击 → feedback（RAW=0）', () => {
  beforeEach(() => {
    vi.stubGlobal('sessionStorage', { getItem: () => 'wp402-session-token', setItem: () => {}, removeItem: () => {} } as unknown as Storage);
  });

  it('Agent 目录：点击「重试」后的 renderError——服务端 code / message hostile，以转义文本呈现', async () => {
    const shell = stubCtx();
    shell.setRespond(() => jsonResponse(503, { ok: false, code: 'boom_first', message: '首拉失败（良性）' }));
    const handle = mountAgentsPage(shell.ctx);
    await settle();
    expect(shell.view.innerHTML).toContain('boom_first：首拉失败（良性）');

    shell.setRespond(() => jsonResponse(500, { ok: false, code: HOSTILE_CODE, message: HOSTILE_MESSAGE }));
    click(shell.view, { action: 'retry' });
    await settle();
    const html = shell.view.innerHTML;
    expect(html).not.toContain('boom_first'); // 断言对象是重试后的渲染，不是首拉落定态
    expect(html).toContain(`目录加载失败：${esc(`${HOSTILE_CODE}：${HOSTILE_MESSAGE}`)}`);
    expect(rawTagCount(html)).toBe(0);
    expect(shell.posts).toEqual([]);
    handle.destroy();
  });

  it('任务详情：点击「续跑」→ 写失败 feedback——服务端 code / message hostile', async () => {
    const shell = stubCtx();
    shell.setRespond(detailResponder(() => jsonResponse(409, { ok: false, code: HOSTILE_CODE, message: HOSTILE_MESSAGE })));
    const handle = mountTaskDetailPage(shell.ctx, TASK_ID);
    await settle();
    expect(shell.view.innerHTML).toContain('时间线');
    expect(shell.view.innerHTML).not.toContain('feedback--error');

    click(shell.view, { action: 'resume' });
    await settle();
    const html = shell.view.innerHTML;
    expect(shell.posts).toEqual([`/api/tasks/${TASK_ID}/resume`]);
    expect(html).toContain('feedback feedback--error');
    expect(html).toContain(esc(`${HOSTILE_CODE}：${HOSTILE_MESSAGE}`));
    expect(rawTagCount(html)).toBe(0);
    handle.destroy();
  });

  it('任务详情：点击「取消」→ 写成功 feedback——服务端应答字段 mode hostile', async () => {
    const shell = stubCtx();
    shell.setRespond(detailResponder(() => jsonResponse(200, { ok: true, mode: HOSTILE_MODE })));
    const handle = mountTaskDetailPage(shell.ctx, TASK_ID);
    await settle();

    click(shell.view, { action: 'cancel', 'task-id': TASK_ID, 'task-status': 'paused' });
    await settle();
    const html = shell.view.innerHTML;
    expect(shell.posts).toEqual([`/api/tasks/${TASK_ID}/cancel`]);
    expect(html).toContain(`取消成功（mode=${esc(HOSTILE_MODE)}）`);
    expect(rawTagCount(html)).toBe(0);
    handle.destroy();
  });
});
