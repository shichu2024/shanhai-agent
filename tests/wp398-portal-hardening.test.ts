import { describe, expect, it, afterEach } from 'vitest';
import http from 'node:http';
import { Runtime } from '../src/runtime.js';
import { MockProvider } from '../src/providers/mock.js';
import { apiErrorStatus } from '../src/portal/errormap.js';
import { startPortalServer, stopPortalServer, type PortalHandle } from '../src/portal/server.js';
import { makeTempDir } from './helpers.js';

// 每日优化第一百零一批（TASK-398）· 安全修复批 A：门户服务端纵深响应头（F-12）+ 畸形百分号编码结构化拒绝（F-11）。
// 修前缺陷：全部带 :id 路由的 decodeURIComponent 对 %E0%A4%A 抛 URIError → 500 internal_error；
//           响应仅 X-Content-Type-Options: nosniff，缺 CSP / X-Frame-Options / Referrer-Policy。
// 本文件先红后绿；全部为真实 server 往返用例（临时端口），统一 timeout=20s（对齐 TASK-119/136 口径）。

const TOKEN = 'test-token-0000000000000000000000000000';
const MALFORMED = '%E0%A4%A';
/** 畸形路径参数的结构化拒绝码（沿 errormap.ts invalid_* 命名族） */
const REJECT_CODE = 'invalid_path_encoding';
/** 技术概念词——message 面向最终用户，不得出现 */
const TECHNICAL_TERMS = /URI|decode|percent|encode|malformed|Error|编码|百分号|解码|异常堆栈/i;

const CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'";
const DEPTH_HEADERS: Record<string, string> = {
  'content-security-policy': CSP,
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
};

function makeRuntime(): { rt: Runtime; dataDir: string } {
  let rt: Runtime;
  const dataDir = makeTempDir('srv', () => rt.close());
  rt = Runtime.withProvider(new MockProvider([]), ['mock-model'], dataDir, process.cwd());
  rt.startup('test');
  return { rt, dataDir };
}

interface HttpResult {
  status: number;
  body: string;
  headers: http.IncomingHttpHeaders;
}

function httpRequest(
  port: number,
  method: string,
  pathName: string,
  headers: Record<string, string> = {},
  body?: string,
): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: pathName, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8'), headers: res.headers }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

const servers: PortalHandle[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await stopPortalServer(s);
});

async function startTestServer(): Promise<PortalHandle> {
  const made = makeRuntime();
  const handle = await startPortalServer(made.rt, {
    dataDir: made.dataDir,
    repoRoot: process.cwd(),
    host: '127.0.0.1',
    port: 0,
    token: TOKEN,
  });
  servers.push(handle);
  return handle;
}

function auth(extra: Record<string, string> = {}): Record<string, string> {
  return { Authorization: `Bearer ${TOKEN}`, ...extra };
}

function expectDepthHeaders(result: HttpResult): void {
  for (const [name, value] of Object.entries(DEPTH_HEADERS)) {
    expect(result.headers[name], `${name}`).toBe(value);
  }
}

describe('TASK-398 F-12：纵深响应头（CSP / X-Frame-Options / Referrer-Policy）在线断言', () => {
  it('静态资产：index.html / app.js / style.css（GET 与 HEAD）均带三头 + nosniff', { timeout: 20_000 }, async () => {
    const h = await startTestServer();
    for (const [asset, method] of [['/', 'GET'], ['/', 'HEAD'], ['/app.js', 'GET'], ['/style.css', 'GET']] as const) {
      const res = await httpRequest(h.port, method, asset);
      expect(res.status, `${method} ${asset}`).toBe(200);
      expectDepthHeaders(res);
    }
  });

  it('API 成功响应（/api/*）同样带三头——头在服务端单点设置，静态与 API 一致', { timeout: 20_000 }, async () => {
    const h = await startTestServer();
    for (const apiPath of ['/api/tasks', '/api/approvals', '/api/capabilities', '/api/evolution']) {
      const res = await httpRequest(h.port, 'GET', apiPath, auth());
      expect(res.status, apiPath).toBe(200);
      expectDepthHeaders(res);
    }
  });

  it('错误响应（401 / 400 / 404 / 405 / 415 / 静态 404 / 畸形静态路径）均带三头', { timeout: 20_000 }, async () => {
    const h = await startTestServer();
    const cases: Array<{ method: string; path: string; status: number; headers?: Record<string, string>; body?: string }> = [
      { method: 'GET', path: '/api/tasks', status: 401 }, // 未鉴权
      { method: 'GET', path: '/api/tasks?limit=-1', status: 400, headers: auth() },
      { method: 'GET', path: '/api/no-such-route', status: 404, headers: auth() },
      { method: 'DELETE', path: '/api/tasks', status: 405, headers: auth() },
      { method: 'POST', path: '/api/portal/crash-recovery', status: 415, headers: auth({ 'Content-Type': 'text/plain' }), body: 'x' },
      { method: 'GET', path: '/no-such-asset.txt', status: 404 },
      { method: 'GET', path: '/%zz', status: 404 }, // 静态路径畸形编码（既有 404 行为不变）
      { method: 'POST', path: '/', status: 405, headers: { 'Content-Type': 'application/json' }, body: '{}' },
    ];
    for (const c of cases) {
      const res = await httpRequest(h.port, c.method, c.path, c.headers, c.body);
      expect(res.status, `${c.method} ${c.path}`).toBe(c.status);
      expectDepthHeaders(res);
    }
  });

  it("script-src 不放宽：指令恰为 'self'，全策略不含 unsafe-inline（脚本）与 unsafe-eval", { timeout: 20_000 }, async () => {
    const h = await startTestServer();
    const cspHeader = (await httpRequest(h.port, 'GET', '/')).headers['content-security-policy'] ?? '';
    // 响应头的类型含数组分支（string | string[]）：数组分支先合并成一个字符串，再按分号拆分
    const csp = Array.isArray(cspHeader) ? cspHeader.join(',') : cspHeader;
    const directives = Object.fromEntries(
      csp.split(';').map((d) => d.trim().split(/\s+/)).filter((parts) => parts.length > 0 && parts[0] !== '')
        .map((parts) => [parts[0], parts.slice(1)]),
    );
    expect(directives['script-src']).toEqual(["'self'"]);
    expect(directives['default-src']).toEqual(["'self'"]);
    expect(directives['frame-ancestors']).toEqual(["'none'"]);
    expect(csp).not.toContain('unsafe-eval');
    expect(csp).not.toMatch(/script-src[^;]*unsafe-inline/);
  });
});

describe('TASK-398 F-11：畸形百分号编码路径参数 → 400 结构化拒绝（全部带 :id 路由）', () => {
  const JSON_BODY = '{}';
  const MALFORMED_CASES: Array<{ method: string; path: string; body?: string }> = [
    { method: 'GET', path: `/api/tasks/${MALFORMED}` },
    { method: 'GET', path: `/api/tasks/${MALFORMED}/events` },
    { method: 'GET', path: `/api/tasks/${MALFORMED}/evidence` },
    { method: 'GET', path: `/api/evidence/${MALFORMED}` },
    { method: 'GET', path: `/api/agents/${MALFORMED}/card` },
    { method: 'GET', path: `/api/agents/${MALFORMED}/trend` },
    { method: 'GET', path: `/api/agents/${MALFORMED}/insight` },
    { method: 'GET', path: `/api/agents/${MALFORMED}/report` },
    { method: 'GET', path: `/api/evolution/${MALFORMED}` },
    { method: 'GET', path: `/api/tasks/${MALFORMED}/resume-log` },
    { method: 'POST', path: `/api/approvals/${MALFORMED}/approve`, body: JSON_BODY },
    { method: 'POST', path: `/api/approvals/${MALFORMED}/deny`, body: JSON_BODY },
    { method: 'POST', path: `/api/tasks/${MALFORMED}/cancel`, body: '{"mode":"graceful"}' },
    { method: 'POST', path: `/api/tasks/${MALFORMED}/resume`, body: JSON_BODY },
  ];

  it('拒绝码经 errormap 映射为 400', () => {
    expect(apiErrorStatus(REJECT_CODE)).toBe(400);
  });

  it.each(MALFORMED_CASES)('$method $path → 400 + 结构化 JSON', { timeout: 20_000 }, async (c) => {
    const h = await startTestServer();
    const res = await httpRequest(h.port, c.method, c.path, auth({ 'Content-Type': 'application/json' }), c.body);
    expect(res.status).toBe(400);
    expect(res.headers['content-type']).toContain('application/json');
    const parsed = JSON.parse(res.body) as Record<string, unknown>;
    expect(parsed.ok).toBe(false);
    expect(parsed.code).toBe(REJECT_CODE);
    expect(Object.keys(parsed).sort()).toEqual(['code', 'message', 'ok']); // 无栈 / 路径 / detail 泄露
  });

  it('message 面向最终用户：不含技术概念', { timeout: 20_000 }, async () => {
    const h = await startTestServer();
    for (const c of MALFORMED_CASES) {
      const res = await httpRequest(h.port, c.method, c.path, auth({ 'Content-Type': 'application/json' }), c.body);
      const parsed = JSON.parse(res.body) as { message: string };
      expect(parsed.message, `${c.method} ${c.path}`).not.toMatch(TECHNICAL_TERMS);
      expect(parsed.message.length, `${c.method} ${c.path}`).toBeGreaterThan(0);
    }
  });

  it('鉴权先于路由：未带 Token 的畸形路径 → 401（不泄露路由语义）', { timeout: 20_000 }, async () => {
    const h = await startTestServer();
    const res = await httpRequest(h.port, 'GET', `/api/tasks/${MALFORMED}`);
    expect(res.status).toBe(401);
    const post = await httpRequest(h.port, 'POST', `/api/tasks/${MALFORMED}/cancel`, { 'Content-Type': 'application/json' }, '{"mode":"graceful"}');
    expect(post.status).toBe(401);
  });

  it('写面未被触达：畸形 taskId 的 POST 拒绝前后任务清单不变', { timeout: 20_000 }, async () => {
    const h = await startTestServer();
    const before = await httpRequest(h.port, 'GET', '/api/tasks', auth());
    for (const c of MALFORMED_CASES.filter((x) => x.method === 'POST')) {
      await httpRequest(h.port, c.method, c.path, auth({ 'Content-Type': 'application/json' }), c.body);
    }
    const after = await httpRequest(h.port, 'GET', '/api/tasks', auth());
    expect(after.body).toBe(before.body);
  });

  it('合法百分号编码的路径参数仍正常解码（回归守卫：不被误判为畸形）', { timeout: 20_000 }, async () => {
    const h = await startTestServer();
    // 解码结果须同时满足既有 taskId 白名单（[A-Za-z0-9._-]），故用 %2D（-）/ %2E（.）/ %3A（:）做非平凡编码
    const okCases: Array<{ method: string; path: string; body?: string }> = [
      { method: 'GET', path: '/api/tasks/task%2Dx%2Ey' },
      { method: 'GET', path: '/api/tasks/task%2Dx%2Ey/events' },
      { method: 'GET', path: '/api/tasks/task%2Dx%2Ey/evidence' },
      { method: 'GET', path: '/api/evidence/task%3Aabc' },
      { method: 'GET', path: '/api/agents/ag%2Dx/card' },
      { method: 'GET', path: '/api/evolution/evo%2Dx' },
      { method: 'GET', path: '/api/tasks/task%2Dx%2Ey/resume-log' },
      { method: 'POST', path: '/api/tasks/task%2Dx%2Ey/cancel', body: '{"mode":"graceful"}' },
      { method: 'POST', path: '/api/tasks/task%2Dx%2Ey/resume', body: JSON_BODY },
      { method: 'POST', path: '/api/approvals/apr%2Dx/approve', body: JSON_BODY },
      { method: 'POST', path: '/api/approvals/apr%2Dx/deny', body: JSON_BODY },
    ];
    for (const c of okCases) {
      const res = await httpRequest(h.port, c.method, c.path, auth({ 'Content-Type': 'application/json' }), c.body);
      expect(res.status, `${c.method} ${c.path}`).not.toBe(400);
      const parsed = JSON.parse(res.body) as { code?: string };
      expect(parsed.code, `${c.method} ${c.path}`).not.toBe(REJECT_CODE);
    }
  });

  it('解码后的 id 原样进入业务层（任务不存在文案含解码结果）', { timeout: 20_000 }, async () => {
    const h = await startTestServer();
    const res = await httpRequest(h.port, 'GET', '/api/tasks/task%2Dx%20y', auth());
    expect(res.status).toBe(404);
    const parsed = JSON.parse(res.body) as { code: string; message: string };
    expect(parsed.code).toBe('not_found');
    expect(parsed.message).toContain('task-x y');
  });
});
