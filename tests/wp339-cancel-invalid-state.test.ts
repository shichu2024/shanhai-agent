import { readFileSync } from 'node:fs';
import http from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { Runtime } from '../src/runtime.js';
import { startPortalServer, stopPortalServer, type PortalHandle } from '../src/portal/server.js';
import type { ResumeService } from '../src/portal/resume.js';
import { CANCELLABLE_STATUSES, SERVER_STATUSES } from '../src/portal/ui/taskFilters.js';
import { tasksPageHtml } from '../src/portal/ui/tasksView.js';
import { makeHarness, registerAndRelease, sampleSpec, validInput } from './helpers.js';

// TASK-339 每日优化第七十七批（修复批）：终态 / created 任务 cancel 前置 409 invalid_state。
//   改前：api.ts cancel 分支仅前置 running+graceful；非可取消态直进 Manager → 通用 Error「不可取消」
//   → errormap 无 code 归 500 internal_error（业务拒绝被误读为服务端故障，TASK-338 走查 P2-①）。
//   改后：api.ts 以 CANCELLABLE_STATUSES 单声明源前置 409 invalid_state，文案与 Manager 抛错逐字同源；
//   404 / 400 / running+graceful 409 既有路径零变化；Manager / cli.ts / errormap.ts 不动。
//   ① 行为：succeeded / failed / cancelled / created 四态 × graceful / force → 409 + invalid_state + 同源文案，
//      状态不变、零事件（前置不进 Manager）；TASK-341 追加等价级 oracle（API message === Manager 抛错原文，双 oracle）
//   ② 回归：running+graceful 仍 cross_process_graceful_unsupported；running+force / queued 仍 200；未知任务仍 404
//   ③ 同源守卫（P3-④）：api.ts TASK_STATUSES 由 SERVER_STATUSES 构建、无独立六态字面量；白名单六态 200 / created 400 行为不变
//   ④ created 本地过滤提示（P3-①）：选项文案 + 统计卡 tooltip 明示「仅当前页」
// 稳定性注（沿 TASK-136 口径）：真实 server 往返用例显式 timeout=20s。

const TOKEN = { Authorization: 'Bearer test-token-0000000000000000000000000000', 'Content-Type': 'application/json' };

/** 写死 oracle：非可取消四态（不以 CANCELLABLE_STATUSES 补集为 oracle） */
const NON_CANCELLABLE_LITERAL: readonly string[] = ['created', 'succeeded', 'failed', 'cancelled'];
const SIX_LITERAL: readonly string[] = ['queued', 'running', 'paused', 'succeeded', 'failed', 'cancelled'];

function dbOf(rt: Runtime): Database.Database {
  return (rt as unknown as { db: Database.Database }).db;
}

function forceStatus(rt: Runtime, taskId: string, status: string): void {
  dbOf(rt).prepare('UPDATE task_record SET status = ? WHERE taskId = ?').run(status, taskId);
}

interface TestResponse {
  status: number;
  body: string;
}

function request(port: number, method: string, pathName: string, headers: Record<string, string> = {}, body = ''): Promise<TestResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: pathName, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

function post(port: number, pathName: string, body = '{}'): Promise<TestResponse> {
  return request(port, 'POST', pathName, TOKEN, body);
}

const servers: PortalHandle[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await stopPortalServer(s);
});

async function startTestServer(rt: Runtime, extra: { operatorId?: string; resume?: ResumeService } = {}): Promise<PortalHandle> {
  const dir = mkdtempSync(path.join(tmpdir(), 'shanhai-srv-'));
  const handle = await startPortalServer(rt, {
    dataDir: dir,
    repoRoot: process.cwd(),
    host: '127.0.0.1',
    port: 0,
    token: 'test-token-0000000000000000000000000000',
    ...extra,
  });
  servers.push(handle);
  return handle;
}

/** 造一条指定状态的任务（DB 直改，沿 wp6b forceStatus / wp328 口径） */
function makeTaskInStatus(rt: Runtime, status: string, agentId: string): string {
  const taskId = rt.tasks.createTask(agentId, validInput, 't');
  forceStatus(rt, taskId, status);
  expect(rt.tasks.getTask(taskId).status).toBe(status);
  return taskId;
}

// ---------- ① 非可取消态前置 409 invalid_state ----------

describe('① 终态 / created 任务 cancel → 409 invalid_state（前置不进 Manager）', () => {
  for (const status of NON_CANCELLABLE_LITERAL) {
    it(`${status} × graceful / force → 409 invalid_state，文案与 Manager 同源，状态不变、零事件`, { timeout: 20_000 }, async () => {
      expect(CANCELLABLE_STATUSES).not.toContain(status); // 前置自检：该态确不在可取消集
      const h = makeHarness();
      registerAndRelease(h.rt, sampleSpec({ agentId: `wp339-${status}` }));
      const gracefulId = makeTaskInStatus(h.rt, status, `wp339-${status}`);
      const forceId = makeTaskInStatus(h.rt, status, `wp339-${status}`);
      const eventsBefore = [h.rt.trace.readEvents(gracefulId).length, h.rt.trace.readEvents(forceId).length];
      const handle = await startTestServer(h.rt);

      for (const [taskId, mode] of [[gracefulId, 'graceful'], [forceId, 'force']] as const) {
        const res = await post(handle.port, `/api/tasks/${taskId}/cancel`, JSON.stringify({ mode }));
        expect(res.status).toBe(409);
        expect(JSON.parse(res.body)).toEqual({
          ok: false,
          code: 'invalid_state',
          message: `任务 ${taskId} 状态为 ${status}，不可取消`, // 与 taskManager.ts cancel() 抛错逐字同源
        });
        expect(h.rt.tasks.getTask(taskId).status).toBe(status); // 未触碰
      }
      expect(h.rt.trace.readEvents(gracefulId).length).toBe(eventsBefore[0]); // 零事件
      expect(h.rt.trace.readEvents(forceId).length).toBe(eventsBefore[1]);
    });
  }

  // TASK-341（第七十九批 P2-①）：等价级 oracle——API 409 body.message 必须逐字等于 Manager cancel() 抛错原文。
  // 与上方写死文案（行为级）双 oracle 并存：Manager 改措辞时仅本用例必红，把 api.ts:297 ↔ taskManager.ts:766
  // 「同源」从当前 commit 的事实升级为受机器约束的契约。oracle 不写死文案，只写死「相等」。
  it('等价断言：409 invalid_state 的 message === rt.tasks.cancel() 抛错 err.message（逐字相等，非写死文案）', { timeout: 20_000 }, async () => {
    const h = makeHarness();
    registerAndRelease(h.rt, sampleSpec({ agentId: 'wp339-equiv' }));
    const succeededId = makeTaskInStatus(h.rt, 'succeeded', 'wp339-equiv');
    const createdId = makeTaskInStatus(h.rt, 'created', 'wp339-equiv');
    const handle = await startTestServer(h.rt);

    for (const [taskId, status] of [[succeededId, 'succeeded'], [createdId, 'created']] as const) {
      let managerMessage = '';
      try {
        h.rt.tasks.cancel(taskId, 'wp339-equiv', { force: true });
      } catch (err) {
        managerMessage = (err as Error).message;
      }
      expect(managerMessage).toContain('不可取消'); // 前置自检：Manager 确抛「不可取消」（而非静默成功 / 跨进程分支）
      expect(managerMessage).not.toMatch(/其他进程执行/);

      const res = await post(handle.port, `/api/tasks/${taskId}/cancel`, JSON.stringify({ mode: 'force' }));
      expect(res.status).toBe(409);
      expect(JSON.parse(res.body)).toMatchObject({ ok: false, code: 'invalid_state' });
      expect(JSON.parse(res.body).message).toBe(managerMessage); // 逐字等价
      expect(h.rt.tasks.getTask(taskId).status).toBe(status); // 两路均未触碰状态
    }
  });
});

// ---------- ② 既有路径回归 ----------

describe('② cancel 既有路径零变化', () => {
  it('running + graceful 仍 409 cross_process_graceful_unsupported（先于 invalid_state 判定）', { timeout: 20_000 }, async () => {
    const h = makeHarness();
    registerAndRelease(h.rt, sampleSpec({ agentId: 'wp339-run' }));
    const t = makeTaskInStatus(h.rt, 'running', 'wp339-run');
    const handle = await startTestServer(h.rt);

    const res = await post(handle.port, `/api/tasks/${t}/cancel`, JSON.stringify({ mode: 'graceful' }));
    expect(res.status).toBe(409);
    expect(JSON.parse(res.body)).toMatchObject({ ok: false, code: 'cross_process_graceful_unsupported' });
    expect(h.rt.tasks.getTask(t).status).toBe('running');
  });

  it('running + force 仍 200（abortRequested 登记）；queued + graceful 仍 200（立即取消）', { timeout: 20_000 }, async () => {
    const h = makeHarness();
    registerAndRelease(h.rt, sampleSpec({ agentId: 'wp339-ok' }));
    const running = makeTaskInStatus(h.rt, 'running', 'wp339-ok');
    const queued = makeTaskInStatus(h.rt, 'queued', 'wp339-ok');
    const handle = await startTestServer(h.rt);

    const forced = await post(handle.port, `/api/tasks/${running}/cancel`, JSON.stringify({ mode: 'force' }));
    expect(forced.status).toBe(200);
    expect(JSON.parse(forced.body)).toMatchObject({ ok: true, taskId: running, mode: 'abort' });

    const graceful = await post(handle.port, `/api/tasks/${queued}/cancel`, JSON.stringify({ mode: 'graceful' }));
    expect(graceful.status).toBe(200);
    expect(JSON.parse(graceful.body)).toMatchObject({ ok: true, taskId: queued, mode: 'graceful' });
    expect(h.rt.tasks.getTask(queued).status).toBe('cancelled');
  });

  it('未知任务 → 404 not_found（404 路径保持现状，不被 invalid_state 吞掉）', { timeout: 20_000 }, async () => {
    const h = makeHarness();
    const handle = await startTestServer(h.rt);
    const res = await post(handle.port, '/api/tasks/no-such-task/cancel', JSON.stringify({ mode: 'force' }));
    expect(res.status).toBe(404);
    expect(JSON.parse(res.body)).toMatchObject({ ok: false, code: 'not_found' });
  });
});

// ---------- ③ api.ts 状态白名单同源守卫（P3-④） ----------

describe('③ api.ts TASK_STATUSES 与可取消集均复用 taskFilters 单声明源', () => {
  const apiSrc = readFileSync(path.resolve(process.cwd(), 'src/portal/api.ts'), 'utf8');

  it('TASK_STATUSES 由 SERVER_STATUSES 构建，不再持有独立六态字面量副本', () => {
    expect(apiSrc).toMatch(/import \{[^}]*\bSERVER_STATUSES\b[^}]*\} from '\.\/ui\/taskFilters\.js';/);
    expect(apiSrc).toMatch(/const TASK_STATUSES = new Set<string>\(SERVER_STATUSES\);/);
    expect(apiSrc).not.toMatch(/'queued'\s*,\s*'running'\s*,\s*'paused'\s*,\s*'succeeded'\s*,\s*'failed'\s*,\s*'cancelled'/);
  });

  it('cancel 前置以 CANCELLABLE_STATUSES 判定，不内联三态字面量', () => {
    expect(apiSrc).toMatch(/import \{[^}]*\bCANCELLABLE_STATUSES\b[^}]*\} from '\.\/ui\/taskFilters\.js';/);
    expect(apiSrc).toMatch(/if \(!\(CANCELLABLE_STATUSES as readonly string\[\]\)\.includes\(row\.status\)\)/);
    expect(apiSrc).not.toMatch(/\['queued'\s*,\s*'running'\s*,\s*'paused'\]/);
  });

  it('行为：白名单六态过滤 200；created / 未知值仍 400 bad_request（沿 wp328 口径）', { timeout: 20_000 }, async () => {
    const h = makeHarness();
    const handle = await startTestServer(h.rt);
    for (const status of SIX_LITERAL) {
      const res = await request(handle.port, 'GET', `/api/tasks?status=${status}`, { Authorization: TOKEN.Authorization });
      expect(res.status, status).toBe(200);
    }
    for (const status of ['created', 'bogus']) {
      const res = await request(handle.port, 'GET', `/api/tasks?status=${status}`, { Authorization: TOKEN.Authorization });
      expect(res.status, status).toBe(400);
      expect(JSON.parse(res.body)).toMatchObject({ ok: false, code: 'bad_request' });
    }
  });
});

// ---------- ④ created 本地过滤提示（P3-①） ----------

describe('④ created 本地过滤提示明示「仅当前页」', () => {
  const html = tasksPageHtml({
    stats: {},
    total: 0,
    rows: [],
    runningStaleIds: [],
    page: 0,
    pageCount: 1,
    filters: { status: 'created', agent: null, range: 'all' },
    agentOptions: [],
    search: '',
    feedback: null,
    now: 0,
  });

  it('筛选选项文案：已创建（本地过滤·仅当前页 20 行）', () => {
    expect(html).toMatch(/<option value="created" selected>已创建（本地过滤·仅当前页 20 行）<\/option>/);
    expect(html).not.toMatch(/已创建（本地过滤）<\/option>/);
  });

  it('统计卡 tooltip 同步补「仅当前页」', () => {
    const tip = html.match(/data-action="stat" data-status="created" title="([^"]*)"/);
    expect(tip).not.toBeNull();
    expect(tip![1]).toContain('仅当前页');
    expect(tip![1]).toContain('前端本地过滤');
  });
});
