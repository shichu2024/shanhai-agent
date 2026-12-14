import { describe, expect, it, afterEach, vi } from 'vitest';
import http from 'node:http';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { build } from 'esbuild';
import { Runtime } from '../src/runtime.js';
import { MockProvider, type MockScript } from '../src/providers/mock.js';
import { ProviderError, type ModelProvider } from '../src/providers/types.js';
import { StateManager, LIVENESS_STALE_MS, OWNER_HEARTBEAT_MS } from '../src/modules/stateManager.js';
import { bootPortal } from '../src/portal/server.js';
import {
  makeHarness, makeTempDir, sampleSpec, registerAndRelease, validInput, validOutput, registerL3Tool, approvalSpec, waitForProcessExit,
} from './helpers.js';

// 第八阶段批次 8-0（设计 V0.3 §4.3.4a / §5.4 / 附录 C；TASK-422；终审 R1 返修）：任务级活性标记（owner / 心跳）。
// 目标 G-8：对话期间，审批页续跑与任意 CLI 命令不再误杀存活任务。
// 写侧（执行进程）：三处进入 Running 的迁移写 ownerPid / ownerHeartbeatAt（epoch 毫秒）；executeLoop 内 10s 心跳（unref，finally 清理）。
// 读侧（StateManager.recover）：心跳新鲜（< LIVENESS_STALE_MS）的 Running 遗留跳过对账与崩溃标记，记入 liveOwnerTasks；
//   NULL 存量行 / 心跳超时 → 现行标记路径不变。ownerPid 仅作辅助证据写日志，不参与判定（pid 复用会误判）。
// R1-1：显式崩溃恢复（操作者确认进程已不存在）经 recover({ force: true }) 覆写活性判据——自动路径的 60s 死区
//   （owner 已死、心跳未过期 → 不恢复）由该逃生侧兜底；门户 boot 在死区内照旧跳过（滞留处置归 8-1a 对账，本批只钉现状）。

const validJson = JSON.stringify(validOutput());

interface OwnerRow {
  ownerPid: number | null;
  ownerHeartbeatAt: number | null;
}

function dbOf(rt: Runtime): Database.Database {
  return (rt as unknown as { db: Database.Database }).db;
}

function ownerOf(db: Database.Database, taskId: string): OwnerRow {
  return db.prepare('SELECT ownerPid, ownerHeartbeatAt FROM task_record WHERE taskId = ?').get(taskId) as OwnerRow;
}

function setOwner(db: Database.Database, taskId: string, heartbeatAt: number | null, pid: number | null = process.pid): void {
  db.prepare('UPDATE task_record SET ownerPid = ?, ownerHeartbeatAt = ? WHERE taskId = ?').run(pid, heartbeatAt, taskId);
}

/** 真实已退出的进程 pid（崩溃遗留的 owner 形态：pid 不可探测，但行上留着它退出前写的心跳） */
function exitedPid(): number {
  const gone = spawnSync(process.execPath, ['-e', '']);
  expect(gone.pid).toBeGreaterThan(0);
  return gone.pid!;
}

function forceRunning(db: Database.Database, taskId: string): void {
  db.prepare(`UPDATE task_record SET status = 'running' WHERE taskId = ?`).run(taskId);
}

function crashMarked(rt: Runtime, taskId: string): boolean {
  return rt.trace.readEvents(taskId).some((e) => e.eventType === 'crash_recovery_marked');
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitUntil(probe: () => boolean, what: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!probe()) {
    if (Date.now() > deadline) throw new Error(`等待超时：${what}`);
    await sleep(10);
  }
}

/** 可放行的阻塞 Provider：chat 挂起到 release()——制造「在途 Running」的可观测窗口（不依赖固定 sleep） */
function gatedProvider(finalText: string): {
  provider: ModelProvider;
  entered: () => Promise<void>;
  release: () => void;
} {
  let open!: () => void;
  const gate = new Promise<void>((r) => { open = r; });
  let signal!: () => void;
  const entered = new Promise<void>((r) => { signal = r; });
  const provider = {
    name: 'gate',
    chat: async () => {
      signal();
      await gate;
      return { kind: 'text', text: finalText, finishReason: 'end_turn', usage: null };
    },
  } as unknown as ModelProvider;
  return { provider, entered: () => entered, release: () => open() };
}

/** 心跳周期测试注入缝（TaskManagerDeps.heartbeatMs；生产缺省 = OWNER_HEARTBEAT_MS，Runtime 不注入） */
function injectHeartbeatMs(rt: Runtime, ms: number): void {
  (rt.tasks as unknown as { deps: { heartbeatMs?: number } }).deps.heartbeatMs = ms;
}

/** 心跳定时器句柄（8-0 心跳 = 进程内唯一 unref 的 interval；须在定时器存活期间采集——清除后 Node 置 _idleTimeout=-1） */
interface TimerHandle { hasRef(): boolean; _idleTimeout?: number; _destroyed?: boolean }

function liveHeartbeatHandles(spied: { mock: { results: { value: unknown }[] } }): TimerHandle[] {
  return spied.mock.results
    .map((r) => r.value as TimerHandle)
    .filter((v) => v !== null && typeof v === 'object' && typeof v.hasRef === 'function' && !v.hasRef());
}

function expectCleared(handle: TimerHandle, clearSpy: { mock: { calls: unknown[][] } }): void {
  expect(clearSpy.mock.calls.some((c) => c[0] === handle)).toBe(true); // finally 已 clearInterval
  expect((handle as unknown as { _destroyed: boolean })._destroyed).toBe(true); // 句柄已销毁，无残留
}

afterEach(() => {
  vi.restoreAllMocks();
});

// ---------- 增列契约（沿 db.ts addColumn 先例：存量库原地升级，零回填） ----------

describe('WP8-0 增列契约：task_record.ownerPid / ownerHeartbeatAt', () => {
  it('新库：两列为可空 INTEGER、无缺省值', () => {
    const h = makeHarness();
    const cols = dbOf(h.rt).prepare('PRAGMA table_info(task_record)').all() as { name: string; type: string; notnull: number; dflt_value: unknown }[];
    for (const name of ['ownerPid', 'ownerHeartbeatAt']) {
      const col = cols.find((c) => c.name === name);
      expect(col, `缺列 ${name}`).toBeDefined();
      expect(col!.type).toBe('INTEGER');
      expect(col!.notnull).toBe(0);
      expect(col!.dflt_value).toBeNull();
    }
  });

  it('R1-2 ownerHeartbeatAt 单位 = epoch 毫秒（JS number 精确；任务 API 出去的值不失真）', async () => {
    const gate = gatedProvider(validJson);
    let rt: Runtime | undefined;
    const dataDir = makeTempDir('unit', () => rt?.close());
    rt = Runtime.withProvider(gate.provider, ['mock-model'], dataDir, process.cwd());
    rt.startup('test');
    registerAndRelease(rt, sampleSpec({ agentId: 'unit-a' }));
    const taskId = rt.tasks.createTask('unit-a', validInput, 't');
    const before = Date.now();
    const run = rt.tasks.runTask(taskId);
    const after = Date.now();
    await gate.entered();
    gate.release();
    await run;
    const written = ownerOf(dbOf(rt), taskId).ownerHeartbeatAt!;
    expect(Number.isInteger(written)).toBe(true);
    expect(written).toBeGreaterThanOrEqual(before);
    expect(written).toBeLessThanOrEqual(after + 60_000); // 纳秒值（~1e18）在此断言下必红
    expect(rt.tasks.getTask(taskId).ownerHeartbeatAt).toBe(written); // 经 SELECT * 读出即精确值
  });

  it('存量库（无 owner 列）原地升级：ADD COLUMN，既有行 ownerHeartbeatAt = NULL', () => {
    let rt: Runtime | undefined;
    const dataDir = makeTempDir('legacy', () => rt?.close());
    // 构造 8-0 之前的库形态：现行迁移建库后摘掉 owner 两列（其余结构 = 存量库原貌）
    const seed = Runtime.withProvider(new MockProvider([]), ['mock-model'], dataDir, process.cwd());
    seed.startup('test');
    registerAndRelease(seed, sampleSpec({ agentId: 'legacy-a' }));
    const legacyId = seed.tasks.createTask('legacy-a', validInput, 't');
    seed.close();
    const raw = new Database(path.join(dataDir, 'shanhai.db'));
    raw.exec('ALTER TABLE task_record DROP COLUMN ownerHeartbeatAt; ALTER TABLE task_record DROP COLUMN ownerPid;');
    raw.close();

    rt = Runtime.withProvider(new MockProvider([]), ['mock-model'], dataDir, process.cwd());
    const cols = (dbOf(rt).prepare('PRAGMA table_info(task_record)').all() as { name: string }[]).map((c) => c.name);
    expect(cols).toEqual(expect.arrayContaining(['ownerPid', 'ownerHeartbeatAt']));
    expect(ownerOf(dbOf(rt), legacyId)).toEqual({ ownerPid: null, ownerHeartbeatAt: null }); // 零回填
    expect(rt.tasks.getTask(legacyId).status).toBe('queued');
  });
});

// ---------- 读侧：活性判据（StateManager.recover） ----------

describe('WP8-0 读侧：recover 活性判据', () => {
  it('① CLI 启动 × 心跳新鲜的在途 Running：不误杀（仍 running、无 crash_recovery_marked、计入 liveOwnerTasks）', async () => {
    const gate = gatedProvider(validJson);
    let rt: Runtime | undefined;
    const dataDir = makeTempDir('live', () => rt?.close());
    rt = Runtime.withProvider(gate.provider, ['mock-model'], dataDir, process.cwd());
    rt.startup('test');
    registerAndRelease(rt, sampleSpec({ agentId: 'live-a' }));
    const taskId = rt.tasks.createTask('live-a', validInput, 't');
    const run = rt.tasks.runTask(taskId);
    await gate.entered();
    try {
      expect(rt.tasks.getTask(taskId).status).toBe('running');
      expect(ownerOf(dbOf(rt), taskId)).toEqual({ ownerPid: process.pid, ownerHeartbeatAt: expect.any(Number) });

      const report = rt.startup('cli'); // 另一进程形态的任意 CLI 启动（同库 recover）
      expect(report.liveOwnerTasks).toEqual([taskId]);
      expect(report.crashMarkedTasks).toEqual([]);
      const row = rt.tasks.getTask(taskId);
      expect(row.status).toBe('running');
      expect(row.terminalFailureClass).toBeNull();
      expect(crashMarked(rt, taskId)).toBe(false);
      expect(rt.failures.forTask(taskId)).toEqual([]);
    } finally {
      gate.release();
    }
    expect((await run).status).toBe('succeeded'); // 在途任务不受恢复扫描影响，正常跑完
  });

  it('② 心跳超时 → CrashRecovery 终局化（事件 / FailureRecord / 终态类同现行路径）', () => {
    const h = makeHarness();
    registerAndRelease(h.rt, sampleSpec({ agentId: 'dead-a' }));
    const taskId = h.rt.tasks.createTask('dead-a', validInput, 't');
    forceRunning(dbOf(h.rt), taskId);
    setOwner(dbOf(h.rt), taskId, Date.now() - LIVENESS_STALE_MS - 1);

    const report = h.rt.startup('cli');
    expect(report.liveOwnerTasks).toEqual([]);
    expect(report.crashMarkedTasks).toEqual([taskId]);
    const row = h.rt.tasks.getTask(taskId);
    expect(row.status).toBe('failed');
    expect(row.terminalFailureClass).toBe('Runtime(CrashRecovery)');
    const types = h.rt.trace.readEvents(taskId).map((e) => e.eventType);
    expect(types).toContain('crash_recovery_marked');
    expect(types.at(-1)).toBe('task_failed');
    expect((h.rt.failures.forTask(taskId) as { subClass: string }[]).at(-1)!.subClass).toBe('CrashRecovery');
  });

  it('③ NULL 存量行 → 现行标记（语义不变）；仅 pid 无心跳同样标记（心跳是唯一判据）', () => {
    const h = makeHarness();
    registerAndRelease(h.rt, sampleSpec({ agentId: 'null-a' }));
    const legacy = h.rt.tasks.createTask('null-a', validInput, 't');
    const pidOnly = h.rt.tasks.createTask('null-a', validInput, 't');
    forceRunning(dbOf(h.rt), legacy); // 8-0 之前的存量行：两列皆 NULL
    forceRunning(dbOf(h.rt), pidOnly);
    setOwner(dbOf(h.rt), pidOnly, null, process.pid);

    const report = h.rt.startup('cli');
    expect(report.liveOwnerTasks).toEqual([]);
    expect(report.crashMarkedTasks.sort()).toEqual([legacy, pidOnly].sort());
    expect(crashMarked(h.rt, legacy)).toBe(true);
    expect(crashMarked(h.rt, pidOnly)).toBe(true);
  });

  it('④ 阈值边界（可注入时钟）：60s 内存活 / 达 60s 判死；同一轮扫描存活与超时分流', () => {
    const h = makeHarness();
    registerAndRelease(h.rt, sampleSpec({ agentId: 'edge-a' }));
    const live = h.rt.tasks.createTask('edge-a', validInput, 't');
    const stale = h.rt.tasks.createTask('edge-a', validInput, 't');
    forceRunning(dbOf(h.rt), live);
    forceRunning(dbOf(h.rt), stale);
    const base = Date.now();
    setOwner(dbOf(h.rt), live, base);
    setOwner(dbOf(h.rt), stale, base - 1); // 比 live 早 1ms：同一 now 下跨过阈值

    const recoverAt = (offsetMs: number) =>
      new StateManager(dbOf(h.rt), h.rt.trace, h.rt.failures, () => base + offsetMs).recover();

    const inside = recoverAt(LIVENESS_STALE_MS - 1);
    expect(inside.liveOwnerTasks).toEqual([live]); // 阈值内（差 1ms）存活
    expect(inside.crashMarkedTasks).toEqual([stale]); // 早 1ms 的那条已达阈值 → 判死
    expect(h.rt.tasks.getTask(live).status).toBe('running');

    const onEdge = recoverAt(LIVENESS_STALE_MS); // live 恰达 60s → 判死（严格小于才存活）
    expect(onEdge.liveOwnerTasks).toEqual([]);
    expect(onEdge.crashMarkedTasks).toEqual([live]);
    expect(h.rt.tasks.getTask(live).terminalFailureClass).toBe('Runtime(CrashRecovery)');
  });

  it('⓪→② 窗口收口：分类后恢复心跳的 owner 不被终局化（逐行标记前复核心跳）', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const h = makeHarness();
    registerAndRelease(h.rt, sampleSpec({ agentId: 'wake-a' }));
    const taskId = h.rt.tasks.createTask('wake-a', validInput, 't');
    forceRunning(dbOf(h.rt), taskId);
    const hb = Date.now();
    setOwner(dbOf(h.rt), taskId, hb);
    let calls = 0;
    // ⓪ 分类时心跳已超时（判死）；到 ② 逐行复核时 owner 已恢复心跳（机器唤醒 / 长阻塞调用返回）
    const clock = (): number => {
      calls += 1;
      return calls === 1 ? hb + LIVENESS_STALE_MS : hb;
    };
    const report = new StateManager(dbOf(h.rt), h.rt.trace, h.rt.failures, clock).recover();
    expect(report.liveOwnerTasks).toEqual([taskId]);
    expect(report.crashMarkedTasks).toEqual([]);
    expect(h.rt.tasks.getTask(taskId).status).toBe('running');
    expect(crashMarked(h.rt, taskId)).toBe(false);
  });

  it('ownerPid 仅作辅助证据写日志（NULL / 存活 / 不存在三态），不参与判定', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const h = makeHarness();
    registerAndRelease(h.rt, sampleSpec({ agentId: 'pid-a' }));
    const noPid = h.rt.tasks.createTask('pid-a', validInput, 't');
    const livePid = h.rt.tasks.createTask('pid-a', validInput, 't');
    const deadPidTask = h.rt.tasks.createTask('pid-a', validInput, 't');
    const gone = spawnSync(process.execPath, ['-e', '']); // 已退出的真实 pid
    const deadPid = gone.pid!;
    for (const t of [noPid, livePid, deadPidTask]) forceRunning(dbOf(h.rt), t);
    const now = Date.now();
    setOwner(dbOf(h.rt), noPid, now, null);
    setOwner(dbOf(h.rt), livePid, now, process.pid);
    setOwner(dbOf(h.rt), deadPidTask, now, deadPid);

    const report = h.rt.state.recover();
    expect(report.liveOwnerTasks.sort()).toEqual([noPid, livePid, deadPidTask].sort()); // pid 不存在也照样存活
    expect(report.crashMarkedTasks).toEqual([]);
    const lines = warn.mock.calls.map((c) => String(c[0]));
    const lineOf = (id: string) => lines.find((l) => l.includes(id)) ?? '';
    expect(lineOf(noPid)).toContain('ownerPid=NULL');
    expect(lineOf(livePid)).toContain(String(process.pid));
    expect(lineOf(livePid)).toContain('存活进程执行中'); // pid 可探测：措辞肯定
    expect(lineOf(deadPidTask)).toContain(String(deadPid));
    expect(lineOf(deadPidTask)).not.toContain('存活进程执行中'); // pid 不可探测：中性措辞（P3-5），不误导排障
    expect(lineOf(deadPidTask)).toContain('显式崩溃恢复'); // 指出死区内的即时出口
  });

  // ---------- R1-1：显式崩溃恢复覆写活性判据（操作者确认进程已不存在） ----------

  describe('WP8-0 R1-1 显式崩溃恢复绕过活性判据（死区逃生侧）', () => {
    const quiet = () => vi.spyOn(console, 'warn').mockImplementation(() => {});

    /** 崩溃遗留的 owner 形态：进程已真实退出，行上留着它退出前写的新鲜心跳 */
    function crashedOwnerRow(h: ReturnType<typeof makeHarness>, agentId: string): { taskId: string; pid: number } {
      registerAndRelease(h.rt, sampleSpec({ agentId }));
      const taskId = h.rt.tasks.createTask(agentId, validInput, 't');
      const pid = exitedPid();
      forceRunning(dbOf(h.rt), taskId);
      setOwner(dbOf(h.rt), taskId, Date.now(), pid);
      return { taskId, pid };
    }

    it('1. owner 真实退出 <60s（死区）：CLI startup 仍跳过并计入 liveOwnerTasks——自动路径最多延迟 60s', () => {
      quiet();
      const h = makeHarness();
      const { taskId, pid } = crashedOwnerRow(h, 'dz-a');
      const report = h.rt.startup('cli');
      expect(report.liveOwnerTasks).toEqual([taskId]);
      expect(report.crashMarkedTasks).toEqual([]);
      expect(h.rt.tasks.getTask(taskId).status).toBe('running'); // 死区：自动路径不恢复
      expect(ownerOf(dbOf(h.rt), taskId).ownerPid).toBe(pid);
      // 60s 后的下一次启动恢复（沿回拨用例口径）
      setOwner(dbOf(h.rt), taskId, Date.now() - LIVENESS_STALE_MS - 1, pid);
      expect(h.rt.startup('cli').crashMarkedTasks).toEqual([taskId]);
    });

    it('2. 同态 → 显式恢复终局化：crashMarkedTasks 含该任务，crash_recovery_marked / task_failed 齐全', () => {
      quiet();
      const h = makeHarness();
      const { taskId } = crashedOwnerRow(h, 'dz-b');
      const report = h.rt.startup('portal', { force: true }); // POST /api/portal/crash-recovery 的等价调用
      expect(report.liveOwnerTasks).toEqual([]);
      expect(report.crashMarkedTasks).toEqual([taskId]);
      const row = h.rt.tasks.getTask(taskId);
      expect(row.status).toBe('failed');
      expect(row.terminalFailureClass).toBe('Runtime(CrashRecovery)');
      const types = h.rt.trace.readEvents(taskId).map((e) => e.eventType);
      expect(types).toContain('crash_recovery_marked');
      expect(types.at(-1)).toBe('task_failed');
      expect((h.rt.failures.forTask(taskId) as { subClass: string }[]).at(-1)!.subClass).toBe('CrashRecovery');
    });

    it('3. 心跳新鲜的活 owner → 显式恢复同样终局化（操作者确认语义）；孤儿快照清理与 pending superseded 照做；索引对账对全部任务照做', async () => {
      quiet();
      const h = makeHarness([{ kind: 'tool_use', calls: [{ id: 'p1', toolId: 'l3-op', args: { target: 'x' } }] }]);
      registerL3Tool(h);
      registerAndRelease(h.rt, approvalSpec('dz-c'));
      const taskId = h.rt.tasks.createTask('dz-c', validInput, 't');
      expect((await h.rt.tasks.runTask(taskId)).status).toBe('paused'); // 留下 PauseSnapshot 与 pending 审批
      const requestId = h.rt.approvals.pendingForTask(taskId)!.requestId;
      forceRunning(dbOf(h.rt), taskId);
      setOwner(dbOf(h.rt), taskId, Date.now(), process.pid); // 活 owner（本进程、心跳新鲜）
      dbOf(h.rt).prepare('DELETE FROM trace_index WHERE taskId = ?').run(taskId); // 索引漂移：显式恢复下对账不豁免

      expect(h.rt.startup('cli').liveOwnerTasks).toEqual([taskId]); // 对照：自动路径跳过
      const report = h.rt.startup('portal', { force: true });
      expect(report.liveOwnerTasks).toEqual([]);
      expect(report.crashMarkedTasks).toEqual([taskId]);
      expect(report.reconciledTasks).toContain(taskId); // ① 段对全部任务照做
      expect(h.rt.tasks.getTask(taskId).terminalFailureClass).toBe('Runtime(CrashRecovery)');
      expect(dbOf(h.rt).prepare('SELECT * FROM pause_snapshot WHERE taskId = ?').get(taskId)).toBeUndefined();
      expect(h.rt.approvals.getRequest(requestId)!.decision).toBe('superseded');
    });

    it('4. 同态（死区）→ 门户 boot 跳过且 liveOwnerCount 正确（滞留处置归 8-1a 对账，本批只钉现状）', () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      let rt: Runtime | undefined;
      const dataDir = makeTempDir('dz-boot', () => rt?.close());
      rt = Runtime.withProvider(new MockProvider([]), ['mock-model'], dataDir, process.cwd());
      rt.registry.registerTool(
        { toolId: 'wp8-probe', name: 'wp8-probe', kind: 'builtin', riskLevel: 'L0', implVersion: '0.1.0', paramSchema: '{}', controlledFieldsSchema: null, status: 'active' },
        'test',
      );
      registerAndRelease(rt, sampleSpec({ agentId: 'dz-d', tools: [{ toolId: 'wp8-probe', riskLevel: 'L0' }] }));
      const taskId = rt.tasks.createTask('dz-d', validInput, 't');
      const pid = exitedPid();
      forceRunning(dbOf(rt), taskId);
      setOwner(dbOf(rt), taskId, Date.now(), pid);

      const boot = bootPortal(rt);
      expect(boot.runningCount).toBe(1);
      expect(boot.liveOwnerCount).toBe(1); // 门户 boot 走自动路径：死区内跳过
      expect(boot.report.crashMarkedTasks).toEqual([]);
      expect(rt.tasks.getTask(taskId).status).toBe('running');
      // 门户内的即时出口 = 显式崩溃恢复
      expect(rt.startup('portal', { force: true }).crashMarkedTasks).toEqual([taskId]);
      expect(bootPortal(rt).liveOwnerCount).toBe(0); // 此后 boot 无可跳过对象
    });

    it('缺省不强制：recover() 无参与 force: false 行为一致（CLI startup / bootPortal 不变）', () => {
      quiet();
      const h = makeHarness();
      const { taskId } = crashedOwnerRow(h, 'dz-e');
      expect(h.rt.state.recover().liveOwnerTasks).toEqual([taskId]);
      expect(h.rt.state.recover({ force: false }).liveOwnerTasks).toEqual([taskId]);
      expect(h.rt.tasks.getTask(taskId).status).toBe('running');
    });
  });

  it('⑧ 活 owner 任务不被索引重放（裁决 N-P3-①）：文件先于索引的瞬时不一致不触发删索引重建', async () => {
    const gate = gatedProvider(validJson);
    let rt: Runtime | undefined;
    const dataDir = makeTempDir('idx', () => rt?.close());
    rt = Runtime.withProvider(gate.provider, ['mock-model'], dataDir, process.cwd());
    rt.startup('test');
    registerAndRelease(rt, sampleSpec({ agentId: 'idx-a' }));
    const taskId = rt.tasks.createTask('idx-a', validInput, 't');
    const run = rt.tasks.runTask(taskId);
    await gate.entered();
    try {
      // 模拟活进程追加 Trace 的瞬时窗口：JSONL 已有事件、索引行尚不可见
      dbOf(rt).prepare('DELETE FROM trace_index WHERE taskId = ?').run(taskId);
      expect(rt.trace.readEvents(taskId).length).toBeGreaterThan(0);

      const report = rt.startup('cli');
      expect(report.liveOwnerTasks).toEqual([taskId]);
      expect(report.reconciledTasks).toEqual([]); // 未对账
      expect((dbOf(rt).prepare('SELECT COUNT(*) AS c FROM trace_index WHERE taskId = ?').get(taskId) as { c: number }).c).toBe(0); // 未重放
    } finally {
      gate.release();
    }
    await run;
    // 任务离开 Running 后的恢复扫描：对账恢复执行（活性豁免随 Running 结束而结束）
    expect(rt.startup('cli').reconciledTasks).toEqual([taskId]);
  });

  it('活 owner 判定仅限 Running：非 Running 行即使心跳新鲜也不计入、不迁移', () => {
    const h = makeHarness();
    registerAndRelease(h.rt, sampleSpec({ agentId: 'nr-a' }));
    const queued = h.rt.tasks.createTask('nr-a', validInput, 't');
    setOwner(dbOf(h.rt), queued, Date.now());
    const report = h.rt.startup('cli');
    expect(report.liveOwnerTasks).toEqual([]);
    expect(h.rt.tasks.getTask(queued).status).toBe('queued');
  });
});

// ---------- 写侧：owner 写入与心跳 ----------

describe('WP8-0 写侧：进入 Running 写 owner + executeLoop 心跳', () => {
  it('⑤ 执行期间 ownerHeartbeatAt 前进（定时器独立于模型调用时长）；结束后无残留定时器句柄', async () => {
    const setSpy = vi.spyOn(globalThis, 'setInterval');
    const clearSpy = vi.spyOn(globalThis, 'clearInterval');
    const h = makeHarness([{ kind: 'delay', ms: 160 }, { kind: 'text', text: validJson }]);
    injectHeartbeatMs(h.rt, 20);
    registerAndRelease(h.rt, sampleSpec({ agentId: 'beat-a' }));
    const taskId = h.rt.tasks.createTask('beat-a', validInput, 't');

    const run = h.rt.tasks.runTask(taskId);
    const atStart = ownerOf(dbOf(h.rt), taskId).ownerHeartbeatAt!;
    expect(atStart).not.toBeNull();
    const handles = liveHeartbeatHandles(setSpy); // 定时器存活期间采集（进程内唯一 unref 的 interval）
    expect(handles).toHaveLength(1);
    expect(handles[0]._idleTimeout).toBe(20); // 注入周期生效
    expect(handles[0].hasRef()).toBe(false); // unref：不阻塞进程退出
    let midway = atStart;
    await waitUntil(() => {
      midway = ownerOf(dbOf(h.rt), taskId).ownerHeartbeatAt!;
      return midway > atStart;
    }, '长调用进行中心跳前进', 3000); // 轮询至心跳实际前进——不依赖固定 sleep 与心跳周期的时序重叠
    expect(h.rt.tasks.getTask(taskId).status).toBe('running');

    expect((await run).status).toBe('succeeded');
    expectCleared(handles[0], clearSpy);
    const atEnd = ownerOf(dbOf(h.rt), taskId).ownerHeartbeatAt!;
    await sleep(40); // 终态后跨一个心跳周期：UPDATE 带 status='running' 守卫，时点不再改写
    expect(ownerOf(dbOf(h.rt), taskId).ownerHeartbeatAt).toBe(atEnd);
    expect(atEnd).toBeGreaterThanOrEqual(midway);
    expect(ownerOf(dbOf(h.rt), taskId).ownerPid).toBe(process.pid); // 离开 Running 不清 owner 列（判据以 status='running' 为前提）
  });

  it('⑤b 失败终局路径同样清理心跳句柄（finally）', async () => {
    const setSpy = vi.spyOn(globalThis, 'setInterval');
    const clearSpy = vi.spyOn(globalThis, 'clearInterval');
    const h = makeHarness([{ kind: 'error', error: new ProviderError('boom', 'http_500', false) }]);
    injectHeartbeatMs(h.rt, 20);
    registerAndRelease(h.rt, sampleSpec({ agentId: 'beat-b' }));
    const taskId = h.rt.tasks.createTask('beat-b', validInput, 't');
    const run = h.rt.tasks.runTask(taskId);
    const handles = liveHeartbeatHandles(setSpy);
    const row = await run;
    expect(row.status).toBe('failed');
    expect(handles).toHaveLength(1);
    expectCleared(handles[0], clearSpy);
  });

  it('⑤c 宿主关闭数据库后的心跳不拖垮进程：写入失败即停跳并留痕', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const setSpy = vi.spyOn(globalThis, 'setInterval');
    const gate = gatedProvider(validJson);
    let rt: Runtime | undefined;
    const dataDir = makeTempDir('closed', () => rt?.close());
    rt = Runtime.withProvider(gate.provider, ['mock-model'], dataDir, process.cwd());
    rt.startup('test');
    registerAndRelease(rt, sampleSpec({ agentId: 'beat-c' }));
    const taskId = rt.tasks.createTask('beat-c', validInput, 't');
    injectHeartbeatMs(rt, 10);
    const run = rt.tasks.runTask(taskId);
    run.catch(() => {}); // 库关闭后的收尾失败属预期（下方断言面之外；先行挂接防 unhandledRejection）
    await gate.entered();
    const handles = liveHeartbeatHandles(setSpy);
    expect(handles).toHaveLength(1);
    expect(handles[0]._idleTimeout).toBe(10);
    rt.close(); // 停机窗口：在途任务的心跳定时器仍在
    await waitUntil(() => warn.mock.calls.some((c) => String(c[0]).includes(taskId) && String(c[0]).includes('心跳写入失败')), '停机窗口写入失败留痕', 3000);
    expect((handles[0] as unknown as { _destroyed: boolean })._destroyed).toBe(true); // 连接已关闭 → 写入失败后停跳
    gate.release();
    await run.catch(() => {});
  });

  it('⑤d 瞬时写入失败（连接仍打开）：留痕后下一拍重试，心跳恢复前进——不因一次失败永久停跳', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const gate = gatedProvider(validJson);
    let rt: Runtime | undefined;
    const dataDir = makeTempDir('transient', () => rt?.close());
    rt = Runtime.withProvider(gate.provider, ['mock-model'], dataDir, process.cwd());
    rt.startup('test');
    registerAndRelease(rt, sampleSpec({ agentId: 'beat-d' }));
    const taskId = rt.tasks.createTask('beat-d', validInput, 't');
    injectHeartbeatMs(rt, 20);
    const run = rt.tasks.runTask(taskId);
    await gate.entered();
    try {
      // 模拟瞬时失败：库内触发器拒绝本次心跳写入（连接未关闭——与 SQLITE_BUSY / 瞬时 I/O 错误同类）
      dbOf(rt).exec(`CREATE TRIGGER wp8_block_beat BEFORE UPDATE OF ownerHeartbeatAt ON task_record
        BEGIN SELECT RAISE(ABORT, 'wp8 transient'); END`);
      await waitUntil(() => warn.mock.calls.some((c) => String(c[0]).includes(taskId) && String(c[0]).includes('心跳写入失败')), '瞬时失败留痕', 3000);
      const blockedAt = ownerOf(dbOf(rt), taskId).ownerHeartbeatAt!;
      dbOf(rt).exec('DROP TRIGGER wp8_block_beat');
      await waitUntil(() => ownerOf(dbOf(rt), taskId).ownerHeartbeatAt! > blockedAt, '心跳恢复前进', 3000);
    } finally {
      gate.release();
    }
    expect((await run).status).toBe('succeeded');
  });

  it('心跳缺省周期 = 10s（Runtime 不注入；判死阈值 = 6 个周期）', () => {
    expect(OWNER_HEARTBEAT_MS).toBe(10_000);
    expect(LIVENESS_STALE_MS).toBe(6 * OWNER_HEARTBEAT_MS);
    const h = makeHarness();
    expect((h.rt.tasks as unknown as { deps: { heartbeatMs?: number } }).deps.heartbeatMs).toBeUndefined();
  });

  it('⑥ resume 后 owner 刷新：Paused→Running 写入新 ownerPid / ownerHeartbeatAt', async () => {
    const h = makeHarness([{ kind: 'tool_use', calls: [{ id: 'p1', toolId: 'l3-op', args: { target: 'x' } }] }, { kind: 'delay', ms: 200 }, { kind: 'text', text: validJson }]);
    registerL3Tool(h);
    registerAndRelease(h.rt, approvalSpec('resume-a'));
    const taskId = h.rt.tasks.createTask('resume-a', validInput, 't');
    expect((await h.rt.tasks.runTask(taskId)).status).toBe('paused');
    const stale = Date.now() - LIVENESS_STALE_MS - 1;
    setOwner(dbOf(h.rt), taskId, stale, 999_999); // 上一执行进程的陈旧 owner
    h.rt.approvals.approve(h.rt.approvals.pendingForTask(taskId)!.requestId, 'human');

    const resumed = h.rt.tasks.runTask(taskId, null, { resume: true, resumedBy: 'manual-resume' });
    await waitUntil(() => ownerOf(dbOf(h.rt), taskId).ownerHeartbeatAt !== stale, 'resume 段 owner 刷新');
    const owner = ownerOf(dbOf(h.rt), taskId);
    expect(owner.ownerPid).toBe(process.pid);
    expect(owner.ownerHeartbeatAt! - stale).toBeGreaterThan(LIVENESS_STALE_MS);
    expect((await resumed).status).toBe('succeeded');
  });

  it('⑦ 委托子任务 Running 期间心跳同样新鲜：嵌套子循环持有自己的 owner 与心跳', async () => {
    const script: MockScript = [
      { kind: 'tool_use', calls: [{ id: 'd1', toolId: 'task-delegate', args: { agentId: 'child-a', input: validInput, note: '委托' } }] },
      { kind: 'delay', ms: 200 },
      { kind: 'text', text: validJson },
      { kind: 'text', text: validJson },
    ];
    const h = makeHarness(script);
    injectHeartbeatMs(h.rt, 20);
    registerL3Tool(h);
    registerAndRelease(h.rt, sampleSpec({
      agentId: 'parent-a',
      tools: [{ toolId: 'task-delegate', riskLevel: 'L3', controlledFields: { targetWhitelist: ['child-a'] } }],
      extraTop: { approvalPolicy: { mode: 'onHighRisk', timeoutMs: 86400000 } },
    }));
    registerAndRelease(h.rt, sampleSpec({ agentId: 'child-a' }));
    const parentId = h.rt.tasks.createTask('parent-a', validInput, 't');
    expect((await h.rt.tasks.runTask(parentId)).status).toBe('paused');
    h.rt.approvals.approve(h.rt.approvals.pendingForTask(parentId)!.requestId, 'human');

    const resumed = h.rt.tasks.runTask(parentId, null, { resume: true, resumedBy: 'manual-resume' });
    let childId = '';
    try {
      await waitUntil(() => {
        const child = (dbOf(h.rt).prepare(`SELECT taskId FROM task_record WHERE parentTaskId = ? AND status = 'running'`).get(parentId) as { taskId: string } | undefined);
        childId = child?.taskId ?? '';
        return childId !== '';
      }, '委托子任务进入 Running');
      const atStart = ownerOf(dbOf(h.rt), childId).ownerHeartbeatAt!;
      expect(ownerOf(dbOf(h.rt), childId).ownerPid).toBe(process.pid);
      await sleep(90);
      expect(ownerOf(dbOf(h.rt), childId).ownerHeartbeatAt!).toBeGreaterThan(atStart); // 子任务心跳在跑
      expect(ownerOf(dbOf(h.rt), parentId).ownerPid).toBe(process.pid); // 父同进程持有 owner
    } catch (err) {
      resumed.catch(() => {}); // 断言失败路径：不让未决的续跑 promise 变成 unhandledRejection
      throw err;
    }
    const parent = await resumed;
    expect(parent.status).toBe('succeeded');
    expect(h.rt.tasks.getTask(childId).status).toBe('succeeded');
  });
});

// ---------- 退役门户条件化启动（OQ-15，裁决 = 是） ----------

describe('WP8-0 门户 boot 三态（D-42 修订：无条件 startup，活性判定下沉 recover）', () => {
  function bareRuntime(dataDir: string): Runtime {
    return Runtime.withProvider(new MockProvider([{ kind: 'text', text: validJson }]), ['mock-model'], dataDir, process.cwd());
  }

  /** 不经 startup 登记的测试工具 + 只引用它的 Spec（证明 boot 后 builtin 工具由 startup 登记进来） */
  function seedTask(rt: Runtime, agentId: string): string {
    rt.registry.registerTool(
      { toolId: 'wp8-probe', name: 'wp8-probe', kind: 'builtin', riskLevel: 'L0', implVersion: '0.1.0', paramSchema: '{}', controlledFieldsSchema: null, status: 'active' },
      'test',
    );
    registerAndRelease(rt, sampleSpec({ agentId, tools: [{ toolId: 'wp8-probe', riskLevel: 'L0' }] }));
    return rt.tasks.createTask(agentId, validInput, 't');
  }

  it('⑨ 心跳新鲜的 Running → startup 执行（工具已登记）、任务不被标 CrashRecovery、liveOwnerCount 正确', () => {
    let rt: Runtime | undefined;
    const dataDir = makeTempDir('boot-live', () => rt?.close());
    rt = bareRuntime(dataDir);
    const taskId = seedTask(rt, 'boot-live-a');
    forceRunning(dbOf(rt), taskId); // 模拟另一进程在途执行（本库尚未 startup：builtin 工具未登记）
    setOwner(dbOf(rt), taskId, Date.now(), process.pid);
    expect(rt.registry.getTool('docs-list')).toBeNull();

    const boot = bootPortal(rt);
    expect(boot.liveOwnerCount).toBe(1);
    expect(boot.runningCount).toBe(1);
    expect(boot.report.liveOwnerTasks).toEqual([taskId]);
    expect(boot.report.crashMarkedTasks).toEqual([]);
    expect(rt.registry.getTool('docs-list')).not.toBeNull(); // startup 副作用保留：死的 Running 不再因跳过 startup 而永不恢复
    expect(rt.tasks.getTask(taskId).status).toBe('running');
    expect(crashMarked(rt, taskId)).toBe(false);
  });

  it('⑨ 心跳超时 → 终局化；liveOwnerCount = 0', () => {
    let rt: Runtime | undefined;
    const dataDir = makeTempDir('boot-stale', () => rt?.close());
    rt = bareRuntime(dataDir);
    const taskId = seedTask(rt, 'boot-stale-a');
    forceRunning(dbOf(rt), taskId);
    setOwner(dbOf(rt), taskId, Date.now() - LIVENESS_STALE_MS - 1, process.pid);

    const boot = bootPortal(rt);
    expect(boot.liveOwnerCount).toBe(0);
    expect(boot.runningCount).toBe(1);
    expect(rt.tasks.getTask(taskId).terminalFailureClass).toBe('Runtime(CrashRecovery)');
  });

  it('⑨ ownerHeartbeatAt 为 NULL 的存量行 → 终局化（语义不变）', () => {
    let rt: Runtime | undefined;
    const dataDir = makeTempDir('boot-null', () => rt?.close());
    rt = bareRuntime(dataDir);
    const taskId = seedTask(rt, 'boot-null-a');
    forceRunning(dbOf(rt), taskId);

    const boot = bootPortal(rt);
    expect(boot.liveOwnerCount).toBe(0);
    expect(boot.runningCount).toBe(1);
    expect(rt.tasks.getTask(taskId).terminalFailureClass).toBe('Runtime(CrashRecovery)');
    expect(crashMarked(rt, taskId)).toBe(true);
    expect(rt.registry.getTool('docs-list')).not.toBeNull(); // 存量行终局化后工具登记照常完成
  });

  it('Running=0：startup 正常执行（builtin 工具登记 + recover 完整保留）', () => {
    let rt: Runtime | undefined;
    const dataDir = makeTempDir('boot-zero', () => rt?.close());
    rt = bareRuntime(dataDir);
    const boot = bootPortal(rt);
    expect(boot.liveOwnerCount).toBe(0);
    expect(boot.runningCount).toBe(0);
    expect(boot.report.reconciledTasks).toEqual([]);
    expect(rt.registry.getTool('docs-list')).not.toBeNull();
  });
});

// ---------- G-8 真实独立子进程形态：子进程 `task run` 在途，另一进程 startup 不误杀 ----------

/** 把真实 CLI 入口（src/cli.ts）打包为临时目录内的单文件 CJS（原生模块与依赖经 NODE_PATH 解析） */
async function bundleCli(outFile: string): Promise<void> {
  await build({
    entryPoints: [path.resolve('src/cli.ts')],
    outfile: outFile,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    packages: 'external',
    logLevel: 'silent',
  });
}

describe('WP8-0 G-8 真实子进程：`task run` 子进程在途期间，另一进程 startup 不误杀', () => {
  it('子进程经真实 CLI（esbuild 打包）执行 task run 并挂起在模型调用；父进程 startup 后任务仍 running，放行后子进程正常收尾', async () => {
    let rt: Runtime | undefined;
    let child: ChildProcess | undefined;
    const pending: http.ServerResponse[] = [];
    const fakeEndpoint = http.createServer((_req, res) => {
      pending.push(res); // 保持 Running：模型调用挂起直到测试放行
    });
    const dataDir = makeTempDir('sub', async () => {
      child?.kill();
      if (child?.pid) await waitForProcessExit(child.pid);
      fakeEndpoint.closeAllConnections();
      await new Promise<void>((r) => fakeEndpoint.close(() => r()));
      rt?.close();
    });

    // 父进程：建 Agent 与 Queued 任务（子进程的 startup 不触碰 Queued）
    rt = Runtime.withProvider(new MockProvider([]), ['mock-model'], dataDir, process.cwd());
    rt.startup('test');
    registerAndRelease(rt, sampleSpec({ agentId: 'sub-a' }));
    const taskId = rt.tasks.createTask('sub-a', validInput, 't');

    // 子进程运行时配置：Anthropic 兼容端点指向本进程的假端点（回环 http，F-08 放行）
    await new Promise<void>((r) => fakeEndpoint.listen(0, '127.0.0.1', () => r()));
    const port = (fakeEndpoint.address() as { port: number }).port;
    const configPath = path.join(dataDir, 'config.json');
    writeFileSync(configPath, JSON.stringify({
      providers: { anthropic: { baseUrl: `http://127.0.0.1:${port}`, authTokenEnv: 'WP80_TOKEN', models: ['mock-model'] } },
    }));
    const cliBundle = path.join(dataDir, 'cli-bundle', 'cli.cjs');
    mkdirSync(path.dirname(cliBundle), { recursive: true });
    await bundleCli(cliBundle);

    child = spawn(process.execPath, [cliBundle, 'task', 'run', taskId, '--by', 'wp8-test'], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        NODE_PATH: path.resolve('node_modules'),
        SHANHAI_DATA_DIR: dataDir,
        SHANHAI_CONFIG: configPath,
        WP80_TOKEN: 'wp8-dummy-token',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let childOutput = '';
    child.stdout!.on('data', (d: Buffer) => { childOutput += d.toString(); });
    child.stderr!.on('data', (d: Buffer) => { childOutput += d.toString(); });
    const childExited = new Promise<number | null>((r) => child!.on('exit', (code) => r(code)));

    try {
      await waitUntil(() => rt!.tasks.getTask(taskId).status === 'running' && pending.length > 0, '子进程进入 Running 且模型调用已挂起', 20_000);
      const owner = ownerOf(dbOf(rt), taskId);
      expect(owner.ownerPid).toBe(child.pid); // owner = 子进程
      expect(Date.now() - owner.ownerHeartbeatAt!).toBeLessThan(LIVENESS_STALE_MS);

      // 另一进程（本测试进程）对同一库做 startup——等价于用户在对话期间执行任意 shanhai 命令
      const report = rt.startup('cli');
      expect(report.liveOwnerTasks).toEqual([taskId]);
      expect(report.crashMarkedTasks).toEqual([]);
      expect(report.reconciledTasks).toEqual([]);
      expect(rt.tasks.getTask(taskId).status).toBe('running');
      expect(crashMarked(rt, taskId)).toBe(false);

      // 放行假端点：子进程完成回合（原生策略缺省 = 文本输出契约）
      for (const res of pending.splice(0)) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ content: [{ type: 'text', text: validJson }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }));
      }
      expect(await childExited).toBe(0); // 心跳定时器 unref + finally 清理：子进程不残留句柄，自然退出
      expect(rt.tasks.getTask(taskId).status).toBe('succeeded');
      expect(childOutput).toContain('"status": "succeeded"');
    } finally {
      for (const res of pending.splice(0)) res.destroy();
    }
  }, 60_000);
});
