import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { esc } from '../src/portal/ui/components.js';
import { UI_ERROR_TEXT, explainFailure } from '../src/portal/ui/errors.js';
import { mountAgentsPage } from '../src/portal/ui/agentsPage.js';
import { mountTaskDetailPage } from '../src/portal/ui/taskDetailPage.js';
import { taskDetailHtml, type EventRow, type TaskDetailRow } from '../src/portal/ui/taskDetailView.js';
import type { PageCtx } from '../src/portal/ui/pageCtx.js';
import type { TimerHost } from '../src/portal/ui/poll.js';

// 每日优化第一百零五批（TASK-402）· 安全修复批 A 回归网补强——前端行为面（静态守卫在 wp402-1）：
//   R1 错误码面漂移：invalid_path_encoding / payload_too_large 两码的 UI 文案（码面派生比对守卫在 tests/wp7-2-write-errors.test.ts）；
//   R2 既有 sink 闭合：taskDetailView 事件流 callNo / attemptNo 在视图本体转义；
//   R2 事件驱动路径：重试 → renderError、点击 → feedback（服务端 code / message / mode hostile）在 CI 内断言 RAW=0
//      （TASK-398 的 F-01 回归只断言首拉落定态）。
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
