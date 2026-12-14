import { afterEach, describe, expect, it, vi } from 'vitest';
import http from 'node:http';
import type Database from 'better-sqlite3';
import { startPortalServer, stopPortalServer, type PortalHandle } from '../src/portal/server.js';
import { approvalSpec, makeHarness, registerAndRelease, registerL3Tool, sampleSpec, validInput, validOutput, type Harness } from './helpers.js';

// 每日优化第一百零五批（TASK-402）· 安全修复批 A 回归网补强——服务端部分：
//   R3 纵深响应头在线断言补全：403 host_forbidden 与 413 payload_too_large 两类响应绕过 errormap，
//      实测带三头（CSP / X-Frame-Options / Referrer-Policy）+ nosniff，此前未钉死；
//   R4「写面未被触达」改用带状态夹具：TASK-398 的同名用例跑在空库上，任务清单前后相等不能证明写面未触达
//      （对应变异的红全部来自状态码断言）。本文件以「paused 任务 + 其 pending 审批单 + 已完成任务」为夹具，
//      取全库快照前后比对，并以「合法 taskId 的同一 POST 使快照变化」作对照，证明比对非恒真。
// 每日优化后续批（TASK-417）N4：快照不变证明的是「无持久化效果」而非「写面代码未执行」（被拒后回滚的写同样让快照不变）。
//      本批在写面入口（TaskManager.cancel / ApprovalManager.approve / ApprovalManager.deny）挂计数桩，
//      断言路由前拒绝的 POST 使三处入口调用数均为 0；全库快照比对保留。计数桩的非恒真由三处对照证明：
//      合法取消使 cancel 计数 0 → 1；对不存在审批单的 approve 被拒且快照不变，但入口计数照常 +1——后者正是快照看不见的那一类触达；
//      合法驳回使 deny 计数 0 → 1 且持久化生效（返修 P2-③：deny 此前只有 = 0 断言、无非恒真对照）。
// 全部为真实 server 往返用例（临时端口），统一 timeout=20s（对齐 TASK-119/136/398 口径）。

const TOKEN = 'test-token-0000000000000000000000000000';
const MALFORMED = '%E0%A4%A';
/** 畸形路径参数的结构化拒绝码 */
const REJECT_CODE = 'invalid_path_encoding';
/** 请求体上限（server.ts readBody：超过 1 MiB → 413） */
const BODY_LIMIT_BYTES = 1024 * 1024;

/** 与 server.ts 纵深头逐字一致（不放宽 CSP——TASK-398 红线沿用） */
const CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'";
const DEPTH_HEADERS: Record<string, string> = {
  'content-security-policy': CSP,
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
};

interface HttpResult {
  status: number;
  body: string;
  headers: http.IncomingHttpHeaders;
}

function request(
  port: number,
  method: string,
  pathName: string,
  headers: Record<string, string> = {},
  body?: string,
): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: pathName,
        headers: body === undefined ? headers : { ...headers, 'Content-Length': Buffer.byteLength(body) },
      },
      (res) => {
        responded = true;
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8'), headers: res.headers }));
      },
    );
    // 已收到响应后的写失败（对端在应答后早关连接）不影响已得结果；未收到响应的失败照常拒绝
    let responded = false;
    req.on('error', (err: Error) => { if (!responded) reject(err); });
    req.end(body);
  });
}

function jsonHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json', ...extra };
}

const servers: PortalHandle[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await stopPortalServer(s);
});

async function startTestServer(h: Harness): Promise<PortalHandle> {
  const handle = await startPortalServer(h.rt, { dataDir: h.dataDir, repoRoot: h.repoRoot, host: '127.0.0.1', port: 0, token: TOKEN });
  servers.push(handle);
  return handle;
}

function expectDepthHeaders(result: HttpResult): void {
  for (const [name, value] of Object.entries(DEPTH_HEADERS)) {
    expect(result.headers[name], name).toBe(value);
  }
}

function expectJsonError(result: HttpResult, status: number, code: string): void {
  expect(result.status).toBe(status);
  expect(result.headers['content-type']).toContain('application/json');
  const parsed = JSON.parse(result.body) as Record<string, unknown>;
  expect(parsed.ok).toBe(false);
  expect(parsed.code).toBe(code);
}

/** 全库快照：全部业务表全行 JSON（按表名、rowid 序），用于「写面未触达」的前后比对 */
function dbDump(h: Harness): string {
  const db = (h.rt as unknown as { db: Database.Database }).db;
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[])
    .map((t) => t.name);
  expect(tables.length).toBeGreaterThan(5);
  return tables.map((t) => `${t}:${JSON.stringify(db.prepare(`SELECT * FROM "${t}"`).all())}`).join('\n');
}

/** 夹具：一条已终态任务 + 一条 L3 挂起任务及其 pending 审批单（写面对应的真实状态） */
async function seedFixture(h: Harness): Promise<{ doneTaskId: string; pausedTaskId: string; requestId: string }> {
  const doneTaskId = h.rt.tasks.createTask('ag-r4-done', validInput, 't'); // 消耗脚本第 1 步（text）
  expect((await h.rt.tasks.runTask(doneTaskId)).status).toBe('succeeded');
  const pausedTaskId = h.rt.tasks.createTask('ag-r4', validInput, 't'); // 消耗脚本第 2 步（tool_use → L3 挂起）
  expect((await h.rt.tasks.runTask(pausedTaskId)).status).toBe('paused');
  const pending = h.rt.approvals.pendingForTask(pausedTaskId);
  expect(pending?.decision).toBe('pending');
  return { doneTaskId, pausedTaskId, requestId: pending?.requestId ?? '' };
}

function fixtureHarness(): Harness {
  const h = makeHarness([
    { kind: 'text', text: JSON.stringify(validOutput()) },
    { kind: 'tool_use', calls: [{ id: 'a1', toolId: 'l3-op', args: { target: 'x' } }] },
  ]);
  registerL3Tool(h);
  registerAndRelease(h.rt, sampleSpec({ agentId: 'ag-r4-done' }));
  registerAndRelease(h.rt, approvalSpec('ag-r4'));
  return h;
}

/** 四个带 :id 的写端点 × 畸形路径参数 */
const MALFORMED_POSTS: Array<{ path: string; body: string }> = [
  { path: `/api/tasks/${MALFORMED}/cancel`, body: '{"mode":"graceful"}' },
  { path: `/api/tasks/${MALFORMED}/resume`, body: '{}' },
  { path: `/api/approvals/${MALFORMED}/approve`, body: '{}' },
  { path: `/api/approvals/${MALFORMED}/deny`, body: '{}' },
];

/** 写面入口计数桩（TASK-417 N4）：spy 保留原实现，只计调用次数——入口被触达即 +1，无论其后的写是否落盘 */
function writeFaceCounters(h: Harness): { cancel: () => number; approve: () => number; deny: () => number } {
  const cancel = vi.spyOn(h.rt.tasks, 'cancel');
  const approve = vi.spyOn(h.rt.approvals, 'approve');
  const deny = vi.spyOn(h.rt.approvals, 'deny');
  return { cancel: () => cancel.mock.calls.length, approve: () => approve.mock.calls.length, deny: () => deny.mock.calls.length };
}

function expectNoWriteFaceEntry(counters: ReturnType<typeof writeFaceCounters>): void {
  expect({ cancel: counters.cancel(), approve: counters.approve(), deny: counters.deny() }).toEqual({ cancel: 0, approve: 0, deny: 0 });
}

describe('TASK-402 R3：绕过 errormap 的 403 / 413 响应同样带纵深头', () => {
  it('403 host_forbidden（Host 头不被允许）：静态路径与 /api 路径均带三头 + nosniff', { timeout: 20_000 }, async () => {
    const h = await startTestServer(makeHarness());
    for (const pathName of ['/', '/app.js', '/api/tasks']) {
      const res = await request(h.port, 'GET', pathName, { Host: 'evil.example:8080' });
      expectJsonError(res, 403, 'host_forbidden');
      expectDepthHeaders(res);
    }
  });

  it('413 payload_too_large（请求体超过 1 MiB）：带三头 + nosniff', { timeout: 20_000 }, async () => {
    const h = await startTestServer(makeHarness());
    const tooLarge = `{"mode":"force","pad":"${'x'.repeat(BODY_LIMIT_BYTES)}"}`;
    expect(Buffer.byteLength(tooLarge)).toBeGreaterThan(BODY_LIMIT_BYTES);
    const atLimit = `{"mode":"force","pad":"${'x'.repeat(BODY_LIMIT_BYTES - 64)}"}`;
    expect(Buffer.byteLength(atLimit)).toBeLessThanOrEqual(BODY_LIMIT_BYTES);

    const res = await request(h.port, 'POST', '/api/portal/crash-recovery', jsonHeaders(), tooLarge);
    expectJsonError(res, 413, 'payload_too_large');
    expectDepthHeaders(res);

    // 边界对照：上限内的同一 POST 不被 413 拦截（进入路由——crash-recovery 在空库上返回 200）
    const ok = await request(h.port, 'POST', '/api/portal/crash-recovery', jsonHeaders(), atLimit);
    expect(ok.status).toBe(200);
    expectDepthHeaders(ok);
  });
});

describe('TASK-402 R4：带审批单 / 任务的夹具上，路由前拒绝的 POST 不触达写面', () => {
  it('畸形 taskId / requestId → 400 invalid_path_encoding，全库快照前后逐字节相等且写面入口计数为 0；合法 taskId 的同一 POST 使快照变化、cancel 计数 +1（对照）', { timeout: 20_000 }, async () => {
    const h = fixtureHarness();
    const fx = await seedFixture(h);
    const handle = await startTestServer(h);
    const counters = writeFaceCounters(h);
    const before = dbDump(h);
    // 夹具非空转：快照里确有那条任务与审批单
    expect(before).toContain(fx.pausedTaskId);
    expect(before).toContain(fx.requestId);
    expect(before).toContain(fx.doneTaskId);

    for (const c of MALFORMED_POSTS) {
      const res = await request(handle.port, 'POST', c.path, jsonHeaders(), c.body);
      expectJsonError(res, 400, REJECT_CODE);
    }
    expect(dbDump(h)).toBe(before);
    expectNoWriteFaceEntry(counters);
    expect(h.rt.approvals.pendingForTask(fx.pausedTaskId)?.requestId).toBe(fx.requestId); // 审批单仍 pending

    // 对照：合法 taskId 的取消真正落到写面——快照变化且入口计数 0 → 1，证明上面的「相等」与「0」都不是恒真
    const control = await request(handle.port, 'POST', `/api/tasks/${fx.pausedTaskId}/cancel`, jsonHeaders(), '{"mode":"force"}');
    expect(control.status).toBe(200);
    const after = dbDump(h);
    expect(after).not.toBe(before);
    expect(h.rt.tasks.getTask(fx.pausedTaskId).status).toBe('cancelled');
    expect(h.rt.tasks.getTask(fx.doneTaskId).status).toBe('succeeded'); // 未受牵连
    expect({ cancel: counters.cancel(), approve: counters.approve(), deny: counters.deny() }).toEqual({ cancel: 1, approve: 0, deny: 0 });
  });

  it('413 payload_too_large 与 403 host_forbidden 同样在路由前拒绝：全库快照不变，写面入口计数为 0', { timeout: 20_000 }, async () => {
    const h = fixtureHarness();
    const fx = await seedFixture(h);
    const handle = await startTestServer(h);
    const counters = writeFaceCounters(h);
    const before = dbDump(h);

    const tooLarge = `{"mode":"force","pad":"${'x'.repeat(BODY_LIMIT_BYTES)}"}`;
    const oversized = await request(handle.port, 'POST', `/api/tasks/${fx.pausedTaskId}/cancel`, jsonHeaders(), tooLarge);
    expectJsonError(oversized, 413, 'payload_too_large');
    const forbidden = await request(handle.port, 'POST', `/api/approvals/${fx.requestId}/approve`, { ...jsonHeaders(), Host: 'evil.example:8080' }, '{}');
    expectJsonError(forbidden, 403, 'host_forbidden');

    expect(dbDump(h)).toBe(before);
    expectNoWriteFaceEntry(counters);
    expect(h.rt.tasks.getTask(fx.pausedTaskId).status).toBe('paused');
    expect(h.rt.approvals.pendingForTask(fx.pausedTaskId)?.decision).toBe('pending');
  });

  it('计数桩非恒真：入口被触达但其后拒绝的写——快照不变，入口计数照常 +1（快照看不见、计数桩看得见的那一类触达）', { timeout: 20_000 }, async () => {
    const h = fixtureHarness();
    const fx = await seedFixture(h);
    const handle = await startTestServer(h);
    const counters = writeFaceCounters(h);
    const before = dbDump(h);

    // 不存在的审批单：路由命中、decodePathId 通过 → 进入 ApprovalManager.approve 后抛「不存在」→ 404；无持久化效果
    const rejected = await request(handle.port, 'POST', '/api/approvals/req-does-not-exist/approve', jsonHeaders(), '{}');
    expect(rejected.status).toBe(404);
    expect(JSON.parse(rejected.body) as Record<string, unknown>).toMatchObject({ ok: false });
    expect(dbDump(h)).toBe(before);
    expect({ cancel: counters.cancel(), approve: counters.approve(), deny: counters.deny() }).toEqual({ cancel: 0, approve: 1, deny: 0 });

    // 对照同一夹具上的合法批准：持久化生效，入口计数同样 +1——两种情形对快照不同、对计数桩相同
    const ok = await request(handle.port, 'POST', `/api/approvals/${fx.requestId}/approve`, jsonHeaders(), '{}');
    expect(ok.status).toBe(200);
    expect(dbDump(h)).not.toBe(before);
    expect(counters.approve()).toBe(2);
  });

  it('deny 计数桩对照（返修 P2-③）：合法驳回使 deny 入口计数 0 → 1 且持久化生效——上面三条用例里的 deny = 0 由此证明非恒真', { timeout: 20_000 }, async () => {
    const h = fixtureHarness();
    const fx = await seedFixture(h);
    const handle = await startTestServer(h);
    const counters = writeFaceCounters(h);
    const before = dbDump(h);
    expectNoWriteFaceEntry(counters);

    const res = await request(handle.port, 'POST', `/api/approvals/${fx.requestId}/deny`, jsonHeaders(), '{"reason":"r4-deny-control"}');
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body) as Record<string, unknown>).toMatchObject({ ok: true, decision: 'denied', cancelReason: 'approval_denied' });
    expect(dbDump(h)).not.toBe(before);
    expect({ cancel: counters.cancel(), approve: counters.approve(), deny: counters.deny() }).toEqual({ cancel: 0, approve: 0, deny: 1 });
    expect(h.rt.tasks.getTask(fx.pausedTaskId).status).toBe('cancelled');
    expect(h.rt.approvals.pendingForTask(fx.pausedTaskId)).toBeNull(); // 审批单不再 pending
    expect(h.rt.tasks.getTask(fx.doneTaskId).status).toBe('succeeded'); // 未受牵连
  });
});
