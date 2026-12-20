import { describe, expect, it, afterEach } from 'vitest';
import http from 'node:http';
import type Database from 'better-sqlite3';
import { Runtime } from '../src/runtime.js';
import { buildAgentReport, buildOtelHealthPanel } from '../src/modules/report.js';
import { queryT1 } from '../src/evidence.js';
import { startPortalServer, stopPortalServer, type PortalHandle } from '../src/portal/server.js';
import { UI_ERROR_TEXT, explainFailure } from '../src/portal/ui/errors.js';
import { makeHarness, makeTempDir, registerAndRelease, sampleSpec, validInput, validOutput } from './helpers.js';

// TASK-343 每日优化第八十一批（修复批）：report 健康面板 T1 采样跳过零 trace 任务 + internal_error 去技术化。
//   改前：buildOtelHealthPanel 取「task_record 最近 10 任务」逐个 queryT1；任一任务零 trace（created 后未运行 /
//   未运行即取消 / 直写种子）→ evidence.ts「无 Trace 文件」抛错 → errormap 无 code 归 500 internal_error →
//   Agent 详情页「报告摘要」分区错误条原文露出 internal_error + taskId（TASK-342 走查 REG-3e 范围外发现 P2）。
//   改后：采样集 = 最近 10 个「有 trace_index 事件」的任务（task_record ⋈ trace_index 单查询）；不以 try/catch 吞异常
//   （真实 trace 损坏仍抛 → 500，服务端原文仅 API / 日志）；UI_ERROR_TEXT 增 internal_error 去技术化文案（TASK-128 口径）。
//   errormap.ts / evidence.ts 不动。
// 稳定性注（沿 TASK-136 口径）：真实 server 往返用例显式 timeout=20s。

const validJson = JSON.stringify(validOutput());
const TOKEN = { Authorization: 'Bearer test-token-0000000000000000000000000000' };

function dbOf(rt: Runtime): Database.Database {
  return (rt as unknown as { db: Database.Database }).db;
}

/** 直写零 trace 任务（沿走查脚本 insT 口径：仅 task_record 行，无 JSONL / 无 trace_index） */
function insertZeroTraceTasks(db: Database.Database, agentId: string, agentVersionId: string, hash: string, count: number, offsetSec: number): string[] {
  const ins = db.prepare(
    `INSERT INTO task_record (taskId, agentId, agentVersionId, specContentHash, input, status, createdAt, traceFile)
     VALUES (?,?,?,?,?,'cancelled',?,?)`,
  );
  const ids: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const taskId = `zero-trace-${offsetSec}-${i}-${Math.random().toString(16).slice(2)}`;
    ins.run(taskId, agentId, agentVersionId, hash, '{"seed":"wp343"}', new Date(Date.now() + offsetSec * 1000 + i).toISOString(), `traces/${taskId}.jsonl`);
    ids.push(taskId);
  }
  return ids;
}

/** 有 trace 任务：真实 createTask + runTask（JSONL + trace_index 双写） */
async function runTracedTasks(h: ReturnType<typeof makeHarness>, agentId: string, n: number): Promise<string[]> {
  h.provider.script.push(...Array.from({ length: n }, () => ({ kind: 'text' as const, text: validJson })));
  const ids: string[] = [];
  for (let i = 0; i < n; i += 1) {
    const t = h.rt.tasks.createTask(agentId, validInput, 't');
    await h.rt.tasks.runTask(t);
    ids.push(t);
  }
  return ids;
}

const servers: PortalHandle[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await stopPortalServer(s);
});

interface TestResponse {
  status: number;
  body: string;
}

function get(port: number, pathName: string): Promise<TestResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'GET', path: pathName, headers: TOKEN }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

// ---------- ① 服务端：采样集跳过零 trace 任务 ----------

describe('① buildOtelHealthPanel 采样集 = 最近 10 个有 trace 事件的任务', () => {
  it('最近 10 条混有零 trace 任务（且零 trace 更新）→ t1 仅对有 trace 子集调用，P95 基于该子集；事件/文件计数口径不变', async () => {
    const h = makeHarness([]);
    registerAndRelease(h.rt, sampleSpec({ agentId: 'wp343-mixed' }));
    const versionId = h.rt.registry.getPointer('wp343-mixed')!;
    const traced = await runTracedTasks(h, 'wp343-mixed', 6);
    // 4 条零 trace 任务 createdAt 更新（+60s）→ 旧采样集「最近 10」= 4 零 trace + 6 有 trace，旧实现必抛
    const zero = insertZeroTraceTasks(dbOf(h.rt), 'wp343-mixed', versionId, 'hash-wp343', 4, 60);

    const called: string[] = [];
    const panel = buildOtelHealthPanel(dbOf(h.rt), (taskId) => {
      called.push(taskId);
      return h.rt.trace.readEvents(taskId);
    });
    expect(called).toHaveLength(6);
    expect([...called].sort()).toEqual([...traced].sort()); // 采样集恰为有 trace 子集
    for (const z of zero) expect(called).not.toContain(z);
    expect(panel.t1QueryP95Ms).not.toBeNull(); // 6 样本 ≥5 → 非 null
    expect(panel.t1QueryP95Ms!).toBeLessThan(500);
    expect(panel.triggered).toBe(false);
    expect(panel.note).toContain('未达');
    // traceEventCount / traceFileCount 口径不变：仍直接取自 trace_index 全表
    const idx = dbOf(h.rt).prepare('SELECT COUNT(*) AS c, COUNT(DISTINCT taskId) AS f FROM trace_index').get() as { c: number; f: number };
    expect(panel.traceEventCount).toBe(idx.c);
    expect(panel.traceFileCount).toBe(idx.f);
    expect(panel.traceFileCount).toBe(6);
  });

  it('t1 未注入 → 采样不触发（零 trace 库 P95 null）', () => {
    const h = makeHarness();
    const panel = buildOtelHealthPanel(dbOf(h.rt));
    expect(panel.t1QueryP95Ms).toBeNull();
  });

  it('全部零 trace（直写任务，无 trace_index 行）→ 不调用 t1、P95 null、triggered=false、不抛', () => {
    const h = makeHarness([]);
    registerAndRelease(h.rt, sampleSpec({ agentId: 'wp343-allzero' }));
    const versionId = h.rt.registry.getPointer('wp343-allzero')!;
    insertZeroTraceTasks(dbOf(h.rt), 'wp343-allzero', versionId, 'hash-wp343', 12, 0);
    const t1 = () => {
      throw new Error('t1 不应被调用');
    };
    const panel = buildOtelHealthPanel(dbOf(h.rt), t1);
    expect(panel.t1QueryP95Ms).toBeNull();
    expect(panel.traceFileCount).toBe(0);
    expect(panel.traceEventCount).toBe(0);
    expect(panel.triggered).toBe(false);
  });

  it('有 trace 但 t1 抛错（真实损坏）→ 异常原样上抛，不以 try/catch 伪装成「无样本」', () => {
    const h = makeHarness([]);
    registerAndRelease(h.rt, sampleSpec({ agentId: 'wp343-corrupt' }));
    return runTracedTasks(h, 'wp343-corrupt', 2).then(() => {
      const boom = new Error('版本不存在：v-x（库或快照被篡改）');
      expect(() => buildOtelHealthPanel(dbOf(h.rt), () => { throw boom; })).toThrow(boom);
    });
  });

  it('采样上限仍为 10：12 个有 trace 任务 → t1 调用 10 次', async () => {
    const h = makeHarness([]);
    registerAndRelease(h.rt, sampleSpec({ agentId: 'wp343-cap' }));
    await runTracedTasks(h, 'wp343-cap', 12);
    const called: string[] = [];
    buildOtelHealthPanel(dbOf(h.rt), (taskId) => {
      called.push(taskId);
      return h.rt.trace.readEvents(taskId);
    });
    expect(called).toHaveLength(10);
  });
});

describe('② GET /api/agents/:id/report 含零 trace 任务 → 200（不再 500 internal_error）', () => {
  it('最近 10 条混有零 trace → 200 + 顶层七键齐 + healthPanel 五键齐 + P95 基于有 trace 子集；与 buildAgentReport(queryT1) 同构', { timeout: 20_000 }, async () => {
    const h = makeHarness([]);
    registerAndRelease(h.rt, sampleSpec({ agentId: 'wp343-ep' }));
    const versionId = h.rt.registry.getPointer('wp343-ep')!;
    await runTracedTasks(h, 'wp343-ep', 6);
    insertZeroTraceTasks(dbOf(h.rt), 'wp343-ep', versionId, 'hash-wp343', 4, 60);
    const handle = await startPortalServer(h.rt, {
      dataDir: makeTempDir('srv'), // 文件级 afterEach 停服先于 onTestFinished 删目录
      repoRoot: process.cwd(),
      host: '127.0.0.1',
      port: 0,
      token: 'test-token-0000000000000000000000000000',
    });
    servers.push(handle);

    const res = await get(handle.port, '/api/agents/wp343-ep/report');
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body) as Record<string, unknown>;
    // 9-3（TASK-463）：顶层增只读 canaryMark（无灰度进行中 → promoteMet / rollbackRecommended 均 false、advice 为 null）
    expect(Object.keys(body).sort()).toEqual(['agentId', 'canaryMark', 'groups', 'healthPanel', 'promoteCriteria', 'sideColumns', 'since']);
    expect(body.canaryMark).toEqual({ promoteMet: false, rollbackRecommended: false, advice: null });
    const hp = body.healthPanel as Record<string, unknown>;
    expect(Object.keys(hp).sort()).toEqual(['note', 't1QueryP95Ms', 'traceEventCount', 'traceFileCount', 'triggered']);
    expect(typeof hp.t1QueryP95Ms).toBe('number'); // 有 trace 子集 6 ≥5
    expect(hp.traceFileCount).toBe(6);
    // 同构 oracle：与 api.ts report 分支同款注入（buildAgentReport + queryT1）深度相等（P95 时点漂移按类型归一）
    const expected = buildAgentReport(dbOf(h.rt), 'wp343-ep', { t1: (taskId) => queryT1(h.rt, taskId) });
    const normalize = (x: { healthPanel: { t1QueryP95Ms: unknown } }) => ({ ...x, healthPanel: { ...x.healthPanel, t1QueryP95Ms: typeof x.healthPanel.t1QueryP95Ms } });
    expect(normalize(body as never)).toEqual(normalize(expected as never));
  });

  it('全部零 trace（种子态）→ 200 + P95 null + traceFileCount 0', { timeout: 20_000 }, async () => {
    const h = makeHarness([]);
    registerAndRelease(h.rt, sampleSpec({ agentId: 'wp343-ep0' }));
    const versionId = h.rt.registry.getPointer('wp343-ep0')!;
    insertZeroTraceTasks(dbOf(h.rt), 'wp343-ep0', versionId, 'hash-wp343', 3, 0);
    const handle = await startPortalServer(h.rt, {
      dataDir: makeTempDir('srv'), // 文件级 afterEach 停服先于 onTestFinished 删目录
      repoRoot: process.cwd(),
      host: '127.0.0.1',
      port: 0,
      token: 'test-token-0000000000000000000000000000',
    });
    servers.push(handle);
    const res = await get(handle.port, '/api/agents/wp343-ep0/report');
    expect(res.status).toBe(200);
    const hp = (JSON.parse(res.body) as { healthPanel: { t1QueryP95Ms: unknown; traceFileCount: unknown; triggered: unknown } }).healthPanel;
    expect(hp.t1QueryP95Ms).toBeNull();
    expect(hp.traceFileCount).toBe(0);
    expect(hp.triggered).toBe(false);
  });
});

// ---------- ③ UI：internal_error 去技术化（TASK-128 口径） ----------

describe('③ UI_ERROR_TEXT.internal_error 去技术化', () => {
  it('explainFailure(internal_error) → 专属文案；不出现 code / 服务端 message / taskId / Trace 字样', () => {
    const text = explainFailure({ ok: false, kind: 'http', status: 500, code: 'internal_error', message: '无 Trace 文件：task-3f9a-零trace' });
    expect(text).toBe(UI_ERROR_TEXT.internal_error);
    expect(text).not.toMatch(/internal_error|无 Trace 文件|task-3f9a|Trace/);
    expect(text).toContain('服务内部错误');
    expect(text).toContain('稍后重试');
  });

  it('未知码仍如实展示 code + message（FR-WR-5 回退分支不变）', () => {
    expect(explainFailure({ ok: false, kind: 'http', status: 500, code: 'weird_new_code', message: 'boom' })).toBe('weird_new_code：boom');
  });
});
