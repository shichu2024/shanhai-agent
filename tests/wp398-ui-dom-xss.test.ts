import { describe, expect, it, vi, afterEach } from 'vitest';
import { boot } from '../src/portal/ui/main.js';
import { esc } from '../src/portal/ui/components.js';
import { explainFailure } from '../src/portal/ui/errors.js';
import { legacyRedirect, parseHash } from '../src/portal/ui/routes.js';
import type { TimerHost } from '../src/portal/ui/poll.js';

// 每日优化第一百零一批（TASK-398）· 安全修复批 A：门户前端 DOM XSS（F-01，P1）对抗性回归 + 畸形编码路由（F-11 / P3-R④）。
// 修前缺陷：taskDetailPage / approvalDetailPage / agentsPage / observeEvolutionDetailPage 四处页面控制器把
// 路由参数或服务端错误码 / 文案未转义拼入 innerHTML；routes.ts 的 decodeURIComponent 无包裹 → 畸形 hash 抛未捕获 URIError，
// 页面停在「加载中」。本文件先红后绿；变异证红口径 = 任一 sink 去掉转义 / 路由解码去掉包裹即红。
//
// 触发路径两条（同一入口 main.ts renderRoute）：
//   ① 跨文档导航 = 文档加载时地址栏即携恶意 hash（boot 直启）；
//   ② hashchange = 已打开的标签页内 hash 变更（分发 window 的 hashchange 监听）。
// 节点环境无脚本执行能力，故「脚本是否执行」由归档浏览器探针实证（Edge headless + CDP）；
// 本文件断言的是脚本得以执行的前提——innerHTML 中不存在原始标签（RAW=0），以及写面 POST 未被发起。

interface StubElement {
  innerHTML: string;
  textContent: string;
  value: string;
  className: string;
  addEventListener(): void;
  removeEventListener(): void;
}

function stubElement(): StubElement {
  return { innerHTML: '', textContent: '', value: '', className: '', addEventListener: () => {}, removeEventListener: () => {} };
}

function fakeStorage(initial: Record<string, string>): Storage {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    get length() { return map.size; },
    clear: () => map.clear(),
    getItem: (k: string) => map.get(k) ?? null,
    key: (i: number) => [...map.keys()][i] ?? null,
    removeItem: (k: string) => { map.delete(k); },
    setItem: (k: string, v: string) => { map.set(k, v); },
  };
}

/** 永不触发的定时器宿主（轮询不重入；首拉由控制器同步发起） */
function neverTimerHost(): TimerHost {
  return { set: () => 1, clear: () => {} };
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

type Responder = (path: string) => Response | Promise<Response>;

interface Shell {
  view: StubElement;
  calls: Array<{ path: string; method: string }>;
  fireHashChange(hash: string): void;
  setResponder(responder: Responder): void;
}

/** 已登录标签页骨架（sessionStorage 持会话 Token——F-01 的前置条件）；文档加载即携入参 hash */
function bootShell(hash: string, responder: Responder = () => jsonResponse(200, {})): Shell {
  const view = stubElement();
  const elements = new Map<string, StubElement>([
    ['view', view],
    ['token-form', stubElement()],
    ['token-input', stubElement()],
    ['token-state', stubElement()],
    ['connection-indicator', stubElement()],
    ['app-version', stubElement()],
  ]);
  const doc = {
    hidden: false,
    getElementById: (id: string) => elements.get(id) ?? null,
    querySelectorAll: () => [] as StubElement[],
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  const hashListeners: Array<() => void> = [];
  const win = {
    addEventListener: (type: string, fn: () => void) => { if (type === 'hashchange') hashListeners.push(fn); },
    confirm: () => false,
  };
  const location = { hash, pathname: '/', search: '', replace: vi.fn() };
  let respond: Responder = responder;
  const calls: Array<{ path: string; method: string }> = [];
  const fetchImpl = ((input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    calls.push({ path, method: init?.method ?? 'GET' });
    return Promise.resolve(respond(path));
  }) as unknown as typeof fetch;

  vi.stubGlobal('sessionStorage', fakeStorage({ 'shanhai-portal-token': 'wp398-session-token' }));
  vi.stubGlobal('location', location);
  vi.stubGlobal('history', { replaceState: vi.fn() });
  boot({ document: doc as unknown as Document, window: win as unknown as Window, timerHost: neverTimerHost(), fetchImpl });

  return {
    view,
    calls,
    setResponder(next: Responder) { respond = next; },
    fireHashChange(next: string) {
      location.hash = next;
      for (const fn of hashListeners) fn();
    },
  };
}

/** 等待控制器首拉落定（微任务链 + 若干宏任务轮） */
async function settle(): Promise<void> {
  for (let i = 0; i < 6; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
}

afterEach(() => { vi.unstubAllGlobals(); });

// ---------- 载荷 ----------

/** 路由参数载荷：经 encodeURIComponent 入 hash（路由正则 [^/]+ 约束在解码前，故含 '/' 的闭合标签载荷同样可达 sink） */
const ROUTE_PAYLOADS: Record<string, string> = {
  'img onerror 标记载荷': '<img src=x onerror="window.__xss=(window.__xss||0)+1">',
  '闭合标签 + script 载荷': '</p><script>window.__xss=(window.__xss||0)+1</script>',
  'svg onload 载荷': '<svg onload=window.__xss=1>',
};
/** 服务端来源载荷（错误码 / 文案字段——现来源为服务端固定文案，sink 不得依赖来源自律） */
const SERVER_CODE = '<img src=x onerror="window.__srv=(window.__srv||0)+1">';
const SERVER_MESSAGE = '<svg onload=window.__srv=1>';

const RAW_TAG = /<(?:img|script|svg|iframe|body)\b/gi;
function rawTagCount(html: string): number {
  return (html.match(RAW_TAG) ?? []).length;
}

const enc = encodeURIComponent;

// ---------- 场景表：四条详情路由 + Agent 目录（agentsPage 同类 sink） ----------

interface Scenario {
  name: string;
  hashOf: (payload: string) => string;
  responder: Responder;
  /** 修复后应以转义文本出现在 innerHTML 的片段 */
  escapedExpectation: (payload: string) => string;
}

const notFoundEverything: Responder = () => jsonResponse(404, { ok: false, code: 'not_found', message: '对象不存在' });
const hostileFailure: Responder = () => jsonResponse(500, { ok: false, code: SERVER_CODE, message: SERVER_MESSAGE });

const SCENARIOS: Scenario[] = [
  {
    name: '任务详情 #/tasks/:id（taskDetailPage 404 态）',
    hashOf: (p) => `#/tasks/${enc(p)}`,
    responder: notFoundEverything,
    escapedExpectation: (p) => `任务不存在：${esc(p)}`,
  },
  {
    name: '审批详情 #/approvals/:id（approvalDetailPage 404 态）',
    hashOf: (p) => `#/approvals/${enc(p)}`,
    responder: notFoundEverything,
    escapedExpectation: (p) => `审批请求不存在：${esc(p)}`,
  },
  {
    name: 'Agent 详情 #/agents/:id（服务端错误码 / 文案 hostile）',
    hashOf: (p) => `#/agents/${enc(p)}`,
    responder: hostileFailure,
    escapedExpectation: () => esc(`${SERVER_CODE}：${SERVER_MESSAGE}`),
  },
  {
    name: '演进详情 #/observe/evolution/:id（服务端错误码 / 文案 hostile）',
    hashOf: (p) => `#/observe/evolution/${enc(p)}`,
    responder: hostileFailure,
    escapedExpectation: () => esc(hostileFailureText()),
  },
  {
    name: 'Agent 目录 #/agents（agentsPage 目录加载失败态，服务端文案 hostile）',
    hashOf: () => '#/agents',
    responder: hostileFailure,
    escapedExpectation: () => `目录加载失败：${esc(hostileFailureText())}`,
  },
];

/** 服务端 hostile 失败应答经前端错误分类后的展示文案（码表外的码 → 如实展示 code 与服务端 message，含 hostile 片段） */
function hostileFailureText(): string {
  return explainFailure({ ok: false, kind: 'http', status: 500, code: SERVER_CODE, message: SERVER_MESSAGE });
}

function assertNotExploitable(html: string, calls: Array<{ path: string; method: string }>): void {
  expect(rawTagCount(html)).toBe(0); // innerHTML 不含原始标签（RAW=0）
  expect(html).not.toContain('加载中'); // 不停「加载中」
  expect(calls.filter((c) => c.method === 'POST')).toEqual([]); // 写面 POST 未被调用
}

describe('TASK-398 F-01 对抗性回归：恶意 hash × 已登录标签页（四条详情路由 + Agent 目录）', () => {
  for (const scenario of SCENARIOS) {
    describe(scenario.name, () => {
      for (const [payloadName, payload] of Object.entries(ROUTE_PAYLOADS)) {
        it(`路径①跨文档导航 · ${payloadName}：RAW=0 / 以转义文本呈现 / 无 POST`, async () => {
          const shell = bootShell(scenario.hashOf(payload), scenario.responder);
          await settle();
          expect(shell.view.innerHTML).toContain(scenario.escapedExpectation(payload));
          assertNotExploitable(shell.view.innerHTML, shell.calls);
        });

        it(`路径②hashchange · ${payloadName}：RAW=0 / 以转义文本呈现 / 无 POST`, async () => {
          const shell = bootShell('#/wp398-start'); // 已打开的标签页（未知视图，无在途控制器）
          await settle();
          shell.setResponder(scenario.responder);
          shell.fireHashChange(scenario.hashOf(payload));
          await settle();
          expect(shell.view.innerHTML).toContain(scenario.escapedExpectation(payload));
          assertNotExploitable(shell.view.innerHTML, shell.calls);
        });
      }
    });
  }
});

describe('TASK-398 F-11 / P3-R④：畸形百分号编码 hash → not-found 渲染（不停「加载中」、不抛 URIError）', () => {
  const MALFORMED = '%E0%A4%A';
  const MALFORMED_ROUTES = ['#/tasks/', '#/approvals/', '#/agents/', '#/observe/evolution/'];

  it.each(MALFORMED_ROUTES)('parseHash（%s + 畸形编码）→ not-found，hash 原样保留', (prefix) => {
    const parsed = parseHash(`${prefix}${MALFORMED}`);
    expect(parsed.route).toEqual({ view: 'not-found', hash: `${prefix}${MALFORMED}` });
  });

  it('畸形 hash 带查询串：查询串照常解析，hash 原样保留', () => {
    const parsed = parseHash(`#/tasks/${MALFORMED}?bucket=week`);
    expect(parsed.route).toEqual({ view: 'not-found', hash: `#/tasks/${MALFORMED}?bucket=week` });
    expect(parsed.query).toEqual({ bucket: 'week' });
  });

  it('旧路由改写携畸形编码：改写后的 hash 同样落 not-found', () => {
    const redirect = legacyRedirect(`#/evolution/${MALFORMED}`);
    expect(redirect).toBe(`#/observe/evolution/${MALFORMED}`);
    expect(parseHash(redirect ?? '').route.view).toBe('not-found');
  });

  it('合法编码的路由参数仍正常解码（回归守卫）', () => {
    expect(parseHash('#/tasks/a%20b%2Fc').route).toEqual({ view: 'task-detail', id: 'a b/c' });
    expect(parseHash('#/tasks/plain-id').route).toEqual({ view: 'task-detail', id: 'plain-id' });
  });

  it.each(MALFORMED_ROUTES)('路径①跨文档导航 · %s + 畸形编码 + 标签：boot 不抛错，渲染 not-found 且 RAW=0', async (prefix) => {
    const hostileTail = `${MALFORMED}${ROUTE_PAYLOADS['img onerror 标记载荷']}`; // 解码失败 + 标签同在
    const shell = bootShell(`${prefix}${hostileTail}`);
    await settle();
    expect(shell.view.innerHTML).toContain('未找到视图：');
    expect(shell.view.innerHTML).toContain(esc(`${prefix}${hostileTail}`));
    assertNotExploitable(shell.view.innerHTML, shell.calls);
  });

  it.each(MALFORMED_ROUTES)('路径②hashchange · %s + 畸形编码 + 标签：监听器不抛错，渲染 not-found 且 RAW=0', async (prefix) => {
    const hostileTail = `${MALFORMED}${ROUTE_PAYLOADS['img onerror 标记载荷']}`;
    const shell = bootShell('#/wp398-start');
    await settle();
    expect(() => shell.fireHashChange(`${prefix}${hostileTail}`)).not.toThrow();
    await settle();
    expect(shell.view.innerHTML).toContain('未找到视图：');
    expect(shell.view.innerHTML).toContain(esc(`${prefix}${hostileTail}`));
    assertNotExploitable(shell.view.innerHTML, shell.calls);
  });
});
