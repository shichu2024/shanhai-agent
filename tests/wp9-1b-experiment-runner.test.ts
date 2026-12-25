import { describe, it, expect, vi } from 'vitest';
import Database from 'better-sqlite3';
import path from 'node:path';
import { openDatabase } from '../src/db.js';
import { contentHash } from '../src/hash.js';
import { ProviderError } from '../src/providers/types.js';
import type { MockScript } from '../src/providers/mock.js';
import type { Runtime } from '../src/runtime.js';
import { ExperimentRunnerError, runExperiment, type ExperimentInput } from '../src/modules/experimentRunner.js';
import type { ExperimentRunError } from '../src/modules/experimentRun.js';
import { RUN_STALE_MS, failExperimentRun, finalizeInterruptedRuns, startExperimentRun, startRunHeartbeat } from '../src/modules/experimentRun.js';
import { makeHarness, makeTempDir, sampleSpec, validOutput } from './helpers.js';

// 第九阶段批次 9-1b（设计 V0.3 §13.4；TASK-460）：通用对照实验运行器。
//   - 任务在隔离 Runtime（每轮独立 dataDir）内执行；experiment_run 只经 start / judge / fail 三入口写入控制库；
//   - 两臂各用隔离 agentId（<agentId>--baseline / <agentId>--candidate-<hash8>），逐任务断言 task_record.agentVersionId；
//     不符即 failed、不出裁决；
//   - 开跑前冻结制品哈希（两臂 Spec、留出集、模型名）；
//   - 空对照：两臂同一 Spec、不做准入脚本、不占 K（kind = 'null_control'）；
//   - 开跑时把同代遗留的 running 行按 failed（interrupted）收尾；库锁属基础设施错误，不记 k_exhausted。

interface Host {
  rt: Runtime;
  controlDb: Database.Database;
  evidenceDataDir: string;
}

interface Rig {
  host: Host;
  dataDir: string;
  controlDir: string;
  locks: Database.Database[];
}

function makeRig(script: MockScript = []): Rig {
  const h = makeHarness(script);
  const state: { control?: ReturnType<typeof openDatabase>; locks: Database.Database[] } = { locks: [] };
  const controlDir = makeTempDir('ctl', () => {
    for (const lock of state.locks) lock.close();
    state.control?.db.close();
  });
  state.control = openDatabase(controlDir);
  return {
    host: { rt: h.rt, controlDb: state.control.db, evidenceDataDir: controlDir },
    dataDir: h.dataDir,
    controlDir,
    locks: state.locks,
  };
}

const SUBJECT = 'rsi-subject';
const GEN = 'gen-9-1b';
const TOPIC = 'holdout-topic';

function specOf(maxAttempts = 1, tweak = false): Record<string, unknown> {
  const spec = sampleSpec({ agentId: SUBJECT, modelPolicy: { maxAttempts } });
  return tweak
    ? { ...spec, inputContract: { ...(spec.inputContract as object), properties: { topic: { type: 'string', minLength: 1, maxLength: 100 } } } }
    : spec;
}

function taskSet(n: number): { taskId: string; input: unknown }[] {
  return Array.from({ length: n }, (_, i) => ({ taskId: `holdout-${i}`, input: { topic: `${TOPIC}-${i}` } }));
}

/** 一轮完整脚本的用例基座：基线臂 n 个任务全部失败，提案臂 n 个任务全部通过 */
function scriptOf(n: number): MockScript {
  const fail = { kind: 'error' as const, error: new ProviderError('boom', 'api_error', false) };
  const pass = { kind: 'text' as const, text: JSON.stringify(validOutput()) };
  return [...Array.from({ length: n }, () => fail), ...Array.from({ length: n }, () => pass)];
}

function inputOf(over: Partial<ExperimentInput> = {}, n = 3): ExperimentInput {
  return {
    agentId: SUBJECT,
    baseline: { spec: specOf() },
    proposed: { spec: specOf(1, true) },
    proposer: { agentId: 'rsi-proposer', spec: sampleSpec({ agentId: 'rsi-proposer' }) },
    reviewer: { agentId: 'rsi-reviewer', spec: sampleSpec({ agentId: 'rsi-reviewer', modelPolicy: { allowedModels: ['other-model'] } }) },
    taskSet: taskSet(n),
    holdoutGenerationId: GEN,
    nPerArm: n,
    model: 'mock-model',
    concurrency: 2,
    ...over,
  };
}

async function codeOf(f: () => Promise<unknown>): Promise<string> {
  try {
    await f();
  } catch (e) {
    if (e instanceof ExperimentRunnerError) return e.code;
    throw e;
  }
  return 'no-throw';
}

interface RunRow extends Record<string, unknown> {
  runId: string;
  status: string;
  verdict: string | null;
  kind: string;
  kMax: number | null;
  kUsed: number | null;
  failureReason: string | null;
  independenceOk: number;
  modelCalls: number | null;
}

const rowsOf = (db: Database.Database, gen = GEN): RunRow[] =>
  db.prepare('SELECT * FROM experiment_run WHERE holdoutGenerationId = ? ORDER BY createdAt, kUsed').all(gen) as RunRow[];

describe('WP9-1B 通用对照实验运行器', () => {
  it('两臂各跑一轮：逐任务版本绑定成立 → judged；行内冻结哈希、K 计数、独立性结果与调用数', async () => {
    const rig = makeRig(scriptOf(3));
    const r = await runExperiment(rig.host, inputOf());
    const [row] = rowsOf(rig.host.controlDb);
    expect(r.status).toBe('judged');
    expect(r.verdict).toBe('upheld');
    expect(r).toMatchObject({ kUsed: 1, sB: 0, nB: 3, sP: 3, nP: 3, modelCalls: 6 });
    expect(r.durationMs).toBeGreaterThanOrEqual(0);
    expect(r.arms.baseline.agentId).toBe('rsi-subject--baseline');
    expect(r.arms.proposed.agentId).toMatch(/^rsi-subject--candidate-[0-9a-f]{8}$/);
    expect(r.arms.baseline.taskIds).toHaveLength(3);
    expect(r.arms.proposed.taskIds).toHaveLength(3);
    expect(row).toMatchObject({ runId: r.runId, status: 'judged', verdict: 'upheld', kind: 'admission', kMax: 3, kUsed: 1, independenceOk: 1, modelName: 'mock-model' });
    expect(row.baselineSpecSha256).toBe(r.arms.baseline.specSha256);
    expect(row.proposedSpecSha256).toBe(r.arms.proposed.specSha256);
    expect(row.proposedSpecSha256).not.toBe(row.baselineSpecSha256);
    expect(row.holdoutSha256).toMatch(/^[0-9a-f]{64}$/);
    // 每个任务的 agentId / agentVersionId 都等于所属臂登记并发布的版本
    const db = (rig.host.rt as unknown as { db: Database.Database }).db;
    const taskRows = db.prepare('SELECT taskId, agentId, agentVersionId, status FROM task_record').all() as { taskId: string; agentId: string; agentVersionId: string; status: string }[];
    expect(taskRows).toHaveLength(6);
    for (const arm of ['baseline', 'proposed'] as const) {
      const tasks = taskRows.filter((t) => r.arms[arm].taskIds.includes(t.taskId));
      expect(tasks).toHaveLength(3);
      for (const t of tasks) {
        expect(t.agentId).toBe(r.arms[arm].agentId);
        expect(t.agentVersionId).toBe(r.arms[arm].agentVersionId);
        expect(t.status).toBe(arm === 'baseline' ? 'failed' : 'succeeded');
      }
    }
    expect(r.arms.baseline.agentVersionId).not.toBe(r.arms.proposed.agentVersionId);
  });

  it('留出集任务只在隔离目录内执行：控制库无任务行，experiment_run 行不含任务输入', async () => {
    const rig = makeRig(scriptOf(1));
    await runExperiment(rig.host, inputOf({}, 1));
    const ctl = rig.host.controlDb;
    expect((ctl.prepare('SELECT COUNT(*) AS c FROM task_record').get() as { c: number }).c).toBe(0);
    expect((ctl.prepare('SELECT COUNT(*) AS c FROM trace_index').get() as { c: number }).c).toBe(0);
    expect(JSON.stringify(rowsOf(ctl))).not.toContain(TOPIC);
  });

  it('任务行 agentVersionId 被改动 → 运行器报 version_binding，实验 failed、不出裁决', async () => {
    const rig = makeRig(scriptOf(3));
    const db = (rig.host.rt as unknown as { db: Database.Database }).db;
    const real = rig.host.rt.tasks.runTask.bind(rig.host.rt.tasks);
    let tampered = false;
    vi.spyOn(rig.host.rt.tasks, 'runTask').mockImplementation(async (taskId, strategy, opts) => {
      const row = await real(taskId, strategy, opts);
      if (!tampered) {
        tampered = true;
        db.prepare("UPDATE task_record SET agentVersionId = 'ver-foreign' WHERE taskId = ?").run(taskId);
      }
      return row;
    });
    expect(await codeOf(() => runExperiment(rig.host, inputOf()))).toBe('version_binding');
    expect(tampered).toBe(true);
    const [row] = rowsOf(rig.host.controlDb);
    expect(row.status).toBe('failed');
    expect(row.verdict).toBeNull();
    expect(row.failureReason).toMatch(/agentVersionId/);
  });

  it('同代第 kMax + 1 次准入开跑被拒（k_exhausted），失败也占名额', async () => {
    const rig = makeRig([...scriptOf(2), ...scriptOf(2)]);
    const input = inputOf({ kMax: 2, concurrency: 1 }, 2);
    await runExperiment(rig.host, input);
    await runExperiment(rig.host, input);
    expect(await codeOf(() => runExperiment(rig.host, input))).toBe('k_exhausted');
    expect(rowsOf(rig.host.controlDb).map((r) => r.kUsed)).toEqual([1, 2]);
  });

  it('空对照不占 K：不占名额、不做准入脚本，K 用尽后仍可运行', async () => {
    const pass = { kind: 'text' as const, text: JSON.stringify(validOutput()) };
    const rig = makeRig(Array.from({ length: 10 }, () => pass));
    const ctl = rig.host.controlDb;
    const nullInput = inputOf({ proposer: undefined, reviewer: undefined, proposed: { spec: specOf() } }, 1);
    for (let i = 0; i < 3; i++) await runExperiment(rig.host, nullInput);
    await runExperiment(rig.host, inputOf({ kMax: 1 }, 1));
    expect(await codeOf(() => runExperiment(rig.host, inputOf({ kMax: 1 }, 1)))).toBe('k_exhausted');
    await runExperiment(rig.host, nullInput);
    const rows = rowsOf(ctl);
    expect(rows.filter((r) => r.kind === 'null_control')).toHaveLength(4);
    for (const r of rows.filter((x) => x.kind === 'null_control')) {
      expect(r).toMatchObject({ status: 'judged', kMax: null, kUsed: null, independenceOk: 1 });
    }
    expect(rows.filter((r) => r.kind === 'admission').map((r) => r.kUsed)).toEqual([1]);
  });

  it('空对照两臂 Spec 不同 → invalid_input，不落行', async () => {
    const rig = makeRig();
    expect(await codeOf(() => runExperiment(rig.host, inputOf({ kind: 'null_control', proposer: undefined, reviewer: undefined }, 1)))).toBe('invalid_input');
    expect(rowsOf(rig.host.controlDb)).toEqual([]);
  });

  it('准入脚本不通过（提案者与评审者同 id）→ independence，不落行', async () => {
    const rig = makeRig();
    const input = inputOf({ reviewer: { agentId: 'rsi-proposer', spec: sampleSpec({ agentId: 'rsi-proposer' }) } }, 1);
    expect(await codeOf(() => runExperiment(rig.host, input))).toBe('independence');
    expect(rowsOf(rig.host.controlDb)).toEqual([]);
  });

  it('臂 Spec 通不过注册校验 → spec_rejected，不落行', async () => {
    const rig = makeRig();
    const bad = sampleSpec({ agentId: SUBJECT, tools: [{ toolId: 'no-such-tool', riskLevel: 'L0' }] });
    expect(await codeOf(() => runExperiment(rig.host, inputOf({ proposed: { spec: bad } }, 1)))).toBe('spec_rejected');
    expect(rowsOf(rig.host.controlDb)).toEqual([]);
  });

  it('入参非法 → invalid_input，不落行', async () => {
    const rig = makeRig();
    const cases: Partial<ExperimentInput>[] = [
      { nPerArm: 0 },
      { nPerArm: 2.5 },
      { nPerArm: 4 },
      { model: 'not-in-whitelist' },
      { concurrency: 0 },
      { taskSet: [{ taskId: 'a', input: {} }, { taskId: 'a', input: {} }] },
      { taskSet: [] },
      { taskSet: ['not-an-object'] as unknown as ExperimentInput['taskSet'] },
      { taskSet: [{ taskId: '', input: {} }] },
      { holdoutGenerationId: '' },
      { kind: 'weird' as unknown as 'admission' },
      { proposer: undefined },
      { reviewer: undefined },
      { baseline: { spec: 'not-an-object' } },
      { baseline: 'not-an-object' as unknown as ExperimentInput['baseline'] },
      { proposed: null as unknown as ExperimentInput['proposed'] },
      { proposer: { agentId: '', spec: {} } },
      { budget: { maxModelCalls: -1 } },
      { budget: { maxModelCalls: 1.5 } },
      { budget: 'not-an-object' as unknown as ExperimentInput['budget'] },
      { agentId: 'Bad_Id' },
    ];
    for (const over of cases) {
      expect(await codeOf(() => runExperiment(rig.host, inputOf(over, 1))), JSON.stringify(over)).toBe('invalid_input');
    }
    expect(rowsOf(rig.host.controlDb)).toEqual([]);
  });

  it('隔离 Runtime 的数据目录落在证据目录内 → invalid_input（留出集任务不得进入证据面）', async () => {
    const rig = makeRig();
    const outside = makeRig();
    expect(await codeOf(() => runExperiment({ ...rig.host, evidenceDataDir: rig.dataDir }, inputOf({}, 1)))).toBe('invalid_input');
    expect(await codeOf(() => runExperiment({ ...rig.host, evidenceDataDir: path.dirname(rig.dataDir) }, inputOf({}, 1)))).toBe('invalid_input');
    expect(await runExperiment(outside.host, inputOf({}, 1))).toMatchObject({ status: 'judged' });
    expect(rowsOf(rig.host.controlDb)).toEqual([]);
  });

  it('开跑时同代遗留的 running 行（心跳陈旧）按 failed（interrupted）收尾，名额不退回', async () => {
    const rig = makeRig(scriptOf(1));
    const ctl = rig.host.controlDb;
    const stale = startExperimentRun(ctl, {
      baselineAgentVersionId: 'ver-old-b', proposedAgentVersionId: 'ver-old-p', holdoutGenerationId: GEN,
      modelName: 'mock-model', baselineSpecSha256: 'a'.repeat(64), proposedSpecSha256: 'b'.repeat(64), holdoutSha256: 'c'.repeat(64),
    });
    // 遗留 = 上个运行器进程留下：心跳停在陈旧阈值之前
    const staleAt = Date.now() - RUN_STALE_MS - 1;
    ctl.prepare('UPDATE experiment_run SET ownerHeartbeatAt = ? WHERE runId = ?').run(staleAt, stale.runId);
    const r = await runExperiment(rig.host, inputOf({}, 1));
    expect(r.kUsed).toBe(2);
    const rows = rowsOf(ctl);
    expect(rows.find((x) => x.runId === stale.runId)).toMatchObject({ status: 'failed', failureReason: 'interrupted', verdict: null, modelCalls: 0 });
    expect(rows.find((x) => x.runId === r.runId)?.status).toBe('judged');
  });

  it('心跳新鲜的 running 行（另一进程仍在跑）不被收尾，也不占本进程的名额', async () => {
    const rig = makeRig(scriptOf(1));
    const ctl = rig.host.controlDb;
    const live = startExperimentRun(ctl, {
      baselineAgentVersionId: 'ver-live-b', proposedAgentVersionId: 'ver-live-p', holdoutGenerationId: GEN,
      modelName: 'mock-model', baselineSpecSha256: 'a'.repeat(64), proposedSpecSha256: 'b'.repeat(64), holdoutSha256: 'c'.repeat(64),
    });
    const r = await runExperiment(rig.host, inputOf({}, 1));
    expect(r.kUsed).toBe(2);
    const rows = rowsOf(ctl);
    expect(rows.find((x) => x.runId === live.runId)).toMatchObject({ status: 'running', failureReason: null, kUsed: 1, ownerPid: process.pid });
    expect(rows.find((x) => x.runId === r.runId)?.status).toBe('judged');
  });

  it('运行期间心跳按周期刷新，收尾后不再刷新；行内 ownerPid 为本进程', async () => {
    const rig = makeRig(scriptOf(1));
    const ctl = rig.host.controlDb;
    const beatOf = (): number | null => (ctl.prepare('SELECT ownerHeartbeatAt FROM experiment_run').get() as { ownerHeartbeatAt: number | null }).ownerHeartbeatAt;
    const real = rig.host.rt.tasks.runTask.bind(rig.host.rt.tasks);
    const seen: { first: number | null; during: number | null } = { first: null, during: null };
    let calls = 0;
    vi.spyOn(rig.host.rt.tasks, 'runTask').mockImplementation(async (taskId, strategy, opts) => {
      if (calls++ === 0) seen.first = beatOf();
      const row = await real(taskId, strategy, opts);
      await new Promise((resolve) => setTimeout(resolve, 60));
      seen.during = beatOf();
      return row;
    });
    const r = await runExperiment({ ...rig.host, heartbeatMs: 5 }, inputOf({}, 1));
    const settled = beatOf();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(seen.during).toBeGreaterThan(seen.first as number);
    expect(beatOf()).toBe(settled);
    const row = rowsOf(ctl).find((x) => x.runId === r.runId);
    expect(row).toMatchObject({ status: 'judged', ownerPid: process.pid });
    expect(row?.ownerHeartbeatAt).toBe(settled);
  });

  it('心跳写入失败（控制库被另一连接瞬时占写）只告警、不中断实验；解锁后心跳恢复刷新', async () => {
    const rig = makeRig(scriptOf(1));
    const ctl = rig.host.controlDb;
    ctl.pragma('busy_timeout = 5');
    const lock = new Database(path.join(rig.controlDir, 'shanhai.db'));
    rig.locks.push(lock);
    const real = rig.host.rt.tasks.runTask.bind(rig.host.rt.tasks);
    const seen: { locked: number | null; after: number | null } = { locked: null, after: null };
    vi.spyOn(rig.host.rt.tasks, 'runTask').mockImplementation(async (taskId, strategy, opts) => {
      lock.exec('BEGIN EXCLUSIVE');
      await new Promise((resolve) => setTimeout(resolve, 40));
      seen.locked = (ctl.prepare('SELECT ownerHeartbeatAt FROM experiment_run').get() as { ownerHeartbeatAt: number | null }).ownerHeartbeatAt;
      lock.exec('ROLLBACK');
      const row = await real(taskId, strategy, opts);
      await new Promise((resolve) => setTimeout(resolve, 40));
      seen.after = (ctl.prepare('SELECT ownerHeartbeatAt FROM experiment_run').get() as { ownerHeartbeatAt: number | null }).ownerHeartbeatAt;
      return row;
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const r = await runExperiment({ ...rig.host, heartbeatMs: 5 }, inputOf({}, 1));
      expect(rowsOf(ctl).find((x) => x.runId === r.runId)?.status).toBe('judged');
      expect(warn).toHaveBeenCalled();
      expect(warn.mock.calls.every((c) => /心跳写入失败/.test(String(c[0])))).toBe(true);
      expect(seen.after).toBeGreaterThan(seen.locked as number);
    } finally {
      warn.mockRestore();
    }
  });

  it('心跳遇到已关闭的控制库连接：告警一次并停止定时器，不反复报错', async () => {
    const opened = openDatabase(makeTempDir('wp9-1b-hb-closed'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      startRunHeartbeat(opened.db, 'run-none', 5);
      opened.db.close();
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0][0])).toMatch(/心跳写入失败/);
    } finally {
      warn.mockRestore();
    }
  });

  it('并发开跑（kMax = 1）恰一方成功，另一方 k_exhausted', async () => {
    const rig = makeRig(scriptOf(1));
    const settled = await Promise.allSettled([runExperiment(rig.host, inputOf({ kMax: 1 }, 1)), runExperiment(rig.host, inputOf({ kMax: 1 }, 1))]);
    const fulfilled = settled.filter((s) => s.status === 'fulfilled');
    const rejected = settled.filter((s) => s.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(ExperimentRunnerError);
    expect((rejected[0] as PromiseRejectedResult).reason.code).toBe('k_exhausted');
    expect(rowsOf(rig.host.controlDb).map((x) => [x.status, x.kUsed])).toEqual([['judged', 1]]);
  });

  it('同代再次开跑时给出的 kMax 与首次不同 → k_max_mismatch 归 invalid_input，不落行', async () => {
    const rig = makeRig([...scriptOf(1), ...scriptOf(1)]);
    await runExperiment(rig.host, inputOf({ kMax: 3 }, 1));
    expect(await codeOf(() => runExperiment(rig.host, inputOf({ kMax: 2 }, 1)))).toBe('invalid_input');
    expect(rowsOf(rig.host.controlDb)).toHaveLength(1);
  });

  it('开跑前的非预期错误（如版本登记时库故障）原样抛出，不落行', async () => {
    const rig = makeRig(scriptOf(1));
    vi.spyOn(rig.host.rt.registry, 'registerSpec').mockImplementation(() => {
      throw new Error('disk full');
    });
    await expect(runExperiment(rig.host, inputOf({}, 1))).rejects.toThrow('disk full');
    expect(rowsOf(rig.host.controlDb)).toEqual([]);
  });

  it('收尾写入自身失败（非库锁）→ 收尾错误原样抛出，行仍为 running', async () => {
    const rig = makeRig(scriptOf(1));
    const ctl = rig.host.controlDb;
    const realPrepare = ctl.prepare.bind(ctl);
    vi.spyOn(ctl, 'prepare').mockImplementation(((sql: string) => {
      if (/^UPDATE experiment_run/.test(sql)) throw new Error('disk I/O error');
      return realPrepare(sql);
    }) as typeof ctl.prepare);
    vi.spyOn(rig.host.rt.tasks, 'runTask').mockRejectedValue(new Error('任务状态竞争'));
    await expect(runExperiment(rig.host, inputOf({}, 1))).rejects.toThrow('disk I/O error');
    expect(rowsOf(ctl).map((r) => r.status)).toEqual(['running']);
  });

  it('执行期间控制库被瞬时锁住（收尾前已解锁）→ infrastructure，行按 failed 收尾', async () => {
    const rig = makeRig(scriptOf(1));
    const ctl = rig.host.controlDb;
    ctl.pragma('busy_timeout = 50');
    const lock = new Database(path.join(rig.controlDir, 'shanhai.db'));
    rig.locks.push(lock);
    vi.spyOn(rig.host.rt.tasks, 'runTask').mockImplementation(async () => {
      lock.exec('BEGIN EXCLUSIVE');
      let caught: unknown;
      try {
        ctl.exec('BEGIN IMMEDIATE');
      } catch (e) {
        caught = e;
      }
      lock.exec('ROLLBACK');
      throw caught;
    });
    await expect(runExperiment(rig.host, inputOf({}, 1))).rejects.toMatchObject({ code: 'infrastructure' });
    expect(rowsOf(ctl)).toMatchObject([{ status: 'failed', verdict: null }]);
  });

  it('收尾写入时控制库仍被锁 → infrastructure（不是 k_exhausted），行保持 running 待中断收尾', async () => {
    const rig = makeRig(scriptOf(1));
    const ctl = rig.host.controlDb;
    ctl.pragma('busy_timeout = 50');
    const lock = new Database(path.join(rig.controlDir, 'shanhai.db'));
    rig.locks.push(lock);
    vi.spyOn(rig.host.rt.tasks, 'runTask').mockImplementation(async () => {
      lock.exec('BEGIN EXCLUSIVE');
      throw new Error('任务执行中断');
    });
    try {
      await expect(runExperiment(rig.host, inputOf({}, 1))).rejects.toMatchObject({ code: 'infrastructure', message: expect.stringContaining('实验收尾未写入') });
      expect(rowsOf(ctl).map((r) => r.status)).toEqual(['running']);
    } finally {
      lock.exec('ROLLBACK');
    }
  });

  it('库锁错误的另一种代码（SQLITE_LOCKED）同样归 infrastructure', async () => {
    const rig = makeRig(scriptOf(1));
    vi.spyOn(rig.host.rt.tasks, 'runTask').mockRejectedValue(Object.assign(new Error('database is locked'), { code: 'SQLITE_LOCKED' }));
    await expect(runExperiment(rig.host, inputOf({}, 1))).rejects.toMatchObject({ code: 'infrastructure' });
    expect(rowsOf(rig.host.controlDb)).toMatchObject([{ status: 'failed' }]);
  });

  it('开跑后抛出的不是 Error 对象（字符串）→ 行按 failed 收尾，原因取其字符串形式', async () => {
    const rig = makeRig(scriptOf(1));
    vi.spyOn(rig.host.rt.tasks, 'runTask').mockRejectedValue('plain failure');
    await expect(runExperiment(rig.host, inputOf({}, 1))).rejects.toMatchObject({ code: 'failed', message: 'plain failure' });
    expect(rowsOf(rig.host.controlDb)).toMatchObject([{ status: 'failed', failureReason: 'plain failure' }]);
  });

  it('startExperimentRun：未知 kind → invalid_input；independence.ok = false 落行为 independenceOk = 0', () => {
    const rig = makeRig();
    const ctl = rig.host.controlDb;
    const base = {
      baselineAgentVersionId: 'vb', proposedAgentVersionId: 'vp', holdoutGenerationId: GEN,
      modelName: 'mock-model', baselineSpecSha256: 'a'.repeat(64), proposedSpecSha256: 'b'.repeat(64), holdoutSha256: 'c'.repeat(64),
    };
    try {
      startExperimentRun(ctl, { ...base, kind: 'weird' as never });
      expect.unreachable();
    } catch (e) {
      expect((e as ExperimentRunError).code).toBe('invalid_input');
    }
    const denied = startExperimentRun(ctl, {
      ...base, kind: 'admission', independence: { ok: false, issues: [{ code: 'agent_not_distinct', message: 'x' }], warnings: [] },
    });
    const row = ctl.prepare('SELECT independenceOk, independenceDetail FROM experiment_run WHERE runId = ?').get(denied.runId) as { independenceOk: number; independenceDetail: string };
    expect(row.independenceOk).toBe(0);
    expect(JSON.parse(row.independenceDetail)).toMatchObject({ ok: false });
    expect(rowsOf(ctl)).toHaveLength(1);
  });

  it('控制库被锁（SQLITE_BUSY）→ infrastructure，不落行、不记 k_exhausted；解锁后正常开跑且仍占第 1 个名额', async () => {
    const rig = makeRig(scriptOf(1));
    const ctl = rig.host.controlDb;
    ctl.pragma('busy_timeout = 50');
    const lock = new Database(path.join(rig.controlDir, 'shanhai.db'));
    rig.locks.push(lock);
    lock.exec('BEGIN EXCLUSIVE');
    expect(await codeOf(() => runExperiment(rig.host, inputOf({}, 1)))).toBe('infrastructure');
    expect(rowsOf(ctl)).toEqual([]);
    lock.exec('ROLLBACK');
    const r = await runExperiment(rig.host, inputOf({}, 1));
    expect(r.kUsed).toBe(1);
  });

  it('模型调用预算在提案臂中途耗尽 → 提前停止，裁决 budget_exhausted', async () => {
    const rig = makeRig(scriptOf(3));
    const r = await runExperiment(rig.host, inputOf({ budget: { maxModelCalls: 4 }, concurrency: 1 }));
    expect(r.verdict).toBe('inconclusive:budget_exhausted');
    expect(r).toMatchObject({ nB: 3, nP: 1, modelCalls: 4 });
    expect(r.arms.proposed.taskIds).toHaveLength(1);
    const [row] = rowsOf(rig.host.controlDb);
    expect(row).toMatchObject({ status: 'judged', verdict: 'inconclusive:budget_exhausted', nB: 3, nP: 1, exhausted: 1, modelCalls: 4 });
  });

  // R2 P2-①：零发射是预算耗尽最彻底的情形——同样落 judged + inconclusive:budget_exhausted，不落 failed
  it('预算闸门致提案臂零发射（每臂 3 任务、每任务 1 次调用、串行、预算 3）→ judged + budget_exhausted，名额照占，算不出的量记 NULL', async () => {
    const rig = makeRig(scriptOf(3));
    const r = await runExperiment(rig.host, inputOf({ budget: { maxModelCalls: 3 }, concurrency: 1 }));
    expect(r).toMatchObject({ status: 'judged', verdict: 'inconclusive:budget_exhausted', exhausted: true, kUsed: 1, sB: 0, nB: 3, sP: 0, nP: 0, modelCalls: 3 });
    expect(r.arms.baseline.taskIds).toHaveLength(3);
    expect(r.arms.proposed.taskIds).toEqual([]);
    // 不伪造样本：零发射臂的契约率与平均调用数、整行区间均为 NULL；z 只依赖 kMax，照记
    expect(r).toMatchObject({ contractB: 1, contractP: null, meanCallsB: 1, meanCallsP: null, lo: null, hi: null });
    expect(r.z).toBeGreaterThan(0);
    const [row] = rowsOf(rig.host.controlDb);
    expect(row).toMatchObject({ status: 'judged', verdict: 'inconclusive:budget_exhausted', exhausted: 1, kUsed: 1, nB: 3, nP: 0, modelCalls: 3 });
    expect(row).toMatchObject({ contractP: null, meanCallsP: null, lo: null, hi: null, failureReason: null });
  });

  it('预算为 0（budget.maxModelCalls = 0）→ 两臂都零发射，judged + budget_exhausted，实际调用数为 0，名额照占', async () => {
    const rig = makeRig(scriptOf(1));
    const r = await runExperiment(rig.host, inputOf({ budget: { maxModelCalls: 0 }, concurrency: 1 }, 1));
    expect(r).toMatchObject({ status: 'judged', verdict: 'inconclusive:budget_exhausted', exhausted: true, kUsed: 1, sB: 0, nB: 0, sP: 0, nP: 0, modelCalls: 0 });
    expect(r.arms.baseline.taskIds).toEqual([]);
    expect(r.arms.proposed.taskIds).toEqual([]);
    expect(r).toMatchObject({ contractB: null, contractP: null, meanCallsB: null, meanCallsP: null, lo: null, hi: null });
    expect(r.z).toBeGreaterThan(0);
    expect(rowsOf(rig.host.controlDb)[0]).toMatchObject({ status: 'judged', verdict: 'inconclusive:budget_exhausted', exhausted: 1, modelCalls: 0 });
    const db = (rig.host.rt as unknown as { db: Database.Database }).db;
    expect((db.prepare('SELECT COUNT(*) AS c FROM task_record').get() as { c: number }).c).toBe(0);
  });

  it('归因：任务创建失败导致的零发射不属于预算耗尽 → 仍按 failed 收尾，不出裁决', async () => {
    const rig = makeRig(scriptOf(1));
    vi.spyOn(rig.host.rt.tasks, 'createTask').mockImplementation(() => {
      throw new Error('任务写入失败');
    });
    expect(await codeOf(() => runExperiment(rig.host, inputOf({}, 1)))).toBe('failed');
    const [row] = rowsOf(rig.host.controlDb);
    expect(row).toMatchObject({ status: 'failed', verdict: null, modelCalls: 0 });
    expect(row.failureReason).toMatch(/任务写入失败/);
  });

  // R1 P1-②：预算是两臂共享的硬上限——每次模型调用发起前先预约，余额不足则不发起该调用
  it('两臂共享预算（每臂 3 任务、concurrency 3、每任务 1 次调用）预算 4 → 实际调用数恰为 4，裁决 budget_exhausted', async () => {
    const rig = makeRig(scriptOf(3));
    const r = await runExperiment(rig.host, inputOf({ budget: { maxModelCalls: 4 }, concurrency: 3 }));
    expect(r.verdict).toBe('inconclusive:budget_exhausted');
    expect(r.exhausted).toBe(true);
    expect(r.modelCalls).toBeLessThanOrEqual(4);
    expect(r.modelCalls).toBe(4);
    // 发射闸门与调用闸门同源：基线臂预约 3 次、提案臂首个任务预约第 4 次后，提案臂余下 2 个任务不再发射
    expect(r).toMatchObject({ nB: 3, nP: 1 });
    expect(r.arms.baseline.taskIds).toHaveLength(3);
    expect(r.arms.proposed.taskIds).toHaveLength(1);
    const db = (rig.host.rt as unknown as { db: Database.Database }).db;
    const issued = db.prepare('SELECT COALESCE(SUM(modelCallCount), 0) AS c FROM task_record').get() as { c: number };
    expect(issued.c).toBe(4);
    expect(r.contractP).toBe(1);
  });

  it('单个任务需要多次调用、剩余额度不足 → 该任务只发起余额内的调用数，实际调用数不超过预算，裁决 budget_exhausted', async () => {
    const twoCalls: MockScript = [
      { kind: 'tool_use', calls: [{ id: 'c1', toolId: 'docs-list', args: { subdir: '' } }] },
      { kind: 'text', text: JSON.stringify(validOutput()) },
    ];
    const rig = makeRig([...twoCalls, ...twoCalls]);
    const r = await runExperiment(rig.host, inputOf({ budget: { maxModelCalls: 3 }, concurrency: 1 }, 1));
    expect(r.verdict).toBe('inconclusive:budget_exhausted');
    expect(r.exhausted).toBe(true);
    expect(r).toMatchObject({ nB: 1, nP: 1, modelCalls: 3 });
    const db = (rig.host.rt as unknown as { db: Database.Database }).db;
    const calls = db.prepare('SELECT modelCallCount FROM task_record WHERE taskId = ?').get(r.arms.proposed.taskIds[0]) as { modelCallCount: number };
    expect(calls.modelCallCount).toBe(1);
    // 被截断的任务以 Runtime(BudgetExceeded) 失败收尾：留 failure_record 与 Trace，不计入契约率
    const cut = db
      .prepare(
        `SELECT t.status AS status, f.failureClass AS failureClass, f.subClass AS subClass, f.countedInContractRate AS counted, f.taskId AS taskId
           FROM task_record t JOIN failure_record f ON f.taskId = t.taskId WHERE t.taskId = ?`,
      )
      .get(r.arms.proposed.taskIds[0]) as { status: string; failureClass: string; subClass: string; counted: number; taskId: string };
    expect(cut).toMatchObject({ status: 'failed', failureClass: 'Runtime', subClass: 'BudgetExceeded', counted: 0 });
    expect(r.contractP).toBe(1);
  });

  it('缺省预算（nPerArm × 两臂 maxModelCalls 之和）下调用级闸门不触发：全额执行、exhausted = false', async () => {
    const rig = makeRig(scriptOf(2));
    const r = await runExperiment(rig.host, inputOf({}, 2));
    expect(r).toMatchObject({ nB: 2, nP: 2, modelCalls: 4, exhausted: false });
    expect(r.verdict).not.toMatch(/budget_exhausted/);
  });

  it('失败收尾的 modelCalls 含抛错臂已发射任务的调用数（首个任务完成 1 次调用后 runTask 抛错 → modelCalls = 1）', async () => {
    const rig = makeRig(scriptOf(2));
    const real = rig.host.rt.tasks.runTask.bind(rig.host.rt.tasks);
    let calls = 0;
    vi.spyOn(rig.host.rt.tasks, 'runTask').mockImplementation(async (taskId, strategy, opts) => {
      if (calls++ > 0) throw new Error('任务状态竞争');
      return real(taskId, strategy, opts);
    });
    expect(await codeOf(() => runExperiment(rig.host, inputOf({ concurrency: 1 }, 2)))).toBe('failed');
    const [row] = rowsOf(rig.host.controlDb);
    expect(row).toMatchObject({ status: 'failed', modelCalls: 1 });
  });

  it('任务执行被拒（runTask 抛错）→ 实验 failed，不出裁决', async () => {
    const rig = makeRig(scriptOf(1));
    vi.spyOn(rig.host.rt.tasks, 'runTask').mockRejectedValue(new Error('任务状态竞争'));
    expect(await codeOf(() => runExperiment(rig.host, inputOf({}, 1)))).toBe('failed');
    const [row] = rowsOf(rig.host.controlDb);
    expect(row.status).toBe('failed');
    expect(row.failureReason).toMatch(/状态竞争/);
  });

  it('制品哈希对同一输入稳定、对 Spec 改动敏感', async () => {
    const a = makeRig(scriptOf(1));
    const b = makeRig(scriptOf(1));
    const r1 = await runExperiment(a.host, inputOf({}, 1));
    const r2 = await runExperiment(b.host, inputOf({}, 1));
    expect(r1.arms.baseline.specSha256).toBe(r2.arms.baseline.specSha256);
    expect(r1.holdoutSha256).toBe(r2.holdoutSha256);
    const pinned = specOf();
    (pinned.modelPolicy as { allowedModels: string[] }).allowedModels = ['mock-model'];
    expect(r1.arms.baseline.specSha256).toBe(contentHash(pinned));
  });
});

describe('WP9-1B experiment_run 表迁移（存量库原地升级）', () => {
  // 9-1a 发布时的表形态（无 kind / independenceOk / independenceDetail，kMax / kUsed 为 NOT NULL）
  const OLD_DDL = `
  CREATE TABLE experiment_run (
    runId TEXT PRIMARY KEY,
    status TEXT NOT NULL CHECK (status IN ('running', 'judged', 'failed')),
    baselineAgentVersionId TEXT NOT NULL,
    proposedAgentVersionId TEXT NOT NULL,
    holdoutGenerationId TEXT NOT NULL,
    kMax INTEGER NOT NULL CHECK (kMax >= 1),
    kUsed INTEGER NOT NULL CHECK (kUsed >= 1 AND kUsed <= kMax),
    sB INTEGER, nB INTEGER, sP INTEGER, nP INTEGER, lo REAL, hi REAL, z REAL,
    verdict TEXT CHECK (verdict IS NULL OR verdict IN ('upheld', 'refuted', 'inconclusive:guard', 'inconclusive:equivalent', 'inconclusive:underpowered', 'inconclusive:budget_exhausted')),
    contractB REAL, contractP REAL, meanCallsB REAL, meanCallsP REAL, maxMeanCalls REAL,
    exhausted INTEGER NOT NULL DEFAULT 0 CHECK (exhausted IN (0, 1)),
    baselineSpecSha256 TEXT NOT NULL, proposedSpecSha256 TEXT NOT NULL, holdoutSha256 TEXT NOT NULL,
    modelName TEXT NOT NULL, durationMs INTEGER, modelCalls INTEGER, failureReason TEXT,
    createdAt TEXT NOT NULL, endedAt TEXT,
    UNIQUE (holdoutGenerationId, kUsed),
    CHECK ((status = 'judged') = (verdict IS NOT NULL))
  );
  CREATE INDEX idx_experiment_run_generation ON experiment_run(holdoutGenerationId, status);`;

  it('9-1b 首次交付形态（有 kind、无活性标记列）的库再次打开 → 原地补 ownerPid / ownerHeartbeatAt 两列，行保留且两列为 NULL', () => {
    const state: { handle?: ReturnType<typeof openDatabase>; cleanup: () => void } = { cleanup: () => {} };
    const dir = makeTempDir('migrate-9-1b-r1', () => state.cleanup());
    const first = openDatabase(dir);
    const ddl = (first.db.prepare("SELECT sql FROM sqlite_master WHERE name = 'experiment_run'").get() as { sql: string }).sql;
    first.db.exec('DROP TABLE experiment_run');
    // 去掉两列活性标记，还原 9-1b 首次交付形态的建表语句
    first.db.exec(ddl.replace(/,\s*ownerPid INTEGER,\s*ownerHeartbeatAt INTEGER(?=,)/, ''));
    first.db.prepare(
      `INSERT INTO experiment_run (runId, status, kind, baselineAgentVersionId, proposedAgentVersionId, holdoutGenerationId, kMax, kUsed,
         baselineSpecSha256, proposedSpecSha256, holdoutSha256, modelName, createdAt)
       VALUES ('run-mid', 'running', 'admission', 'vb', 'vp', 'gen-mid', 3, 1, 'a', 'b', 'c', 'm', '2026-01-01T00:00:00.000Z')`,
    ).run();
    first.db.close();
    state.handle = openDatabase(dir);
    state.cleanup = () => state.handle?.db.close();
    const cols = (state.handle.db.prepare('PRAGMA table_info(experiment_run)').all() as { cid: number; name: string; type: string; notnull: number }[]).filter((c) => ['ownerPid', 'ownerHeartbeatAt'].includes(c.name));
    expect(cols.map(({ cid, ...rest }) => rest)).toEqual([
      { name: 'ownerPid', type: 'INTEGER', notnull: 0, dflt_value: null, pk: 0 },
      { name: 'ownerHeartbeatAt', type: 'INTEGER', notnull: 0, dflt_value: null, pk: 0 },
    ]);
    expect(state.handle.db.prepare('SELECT runId, kind, kUsed, ownerPid, ownerHeartbeatAt FROM experiment_run').get()).toEqual({
      runId: 'run-mid', kind: 'admission', kUsed: 1, ownerPid: null, ownerHeartbeatAt: null,
    });
    // 无心跳的 running 行按遗留收尾（NULL 仍算遗留）
    expect(finalizeInterruptedRuns(state.handle.db, 'gen-mid', new Set())).toBe(1);
  });

  it('R1 返修形态（有 kind 与活性标记列、judged 一律要求区间与守卫字段非空）的库再次打开 → 原地重建放宽 CHECK，行与活性标记值保留', () => {
    const state: { handle?: ReturnType<typeof openDatabase> } = {};
    const dir = makeTempDir('migrate-9-1b-r2', () => state.handle?.db.close());
    const first = openDatabase(dir);
    const ddl = (first.db.prepare("SELECT sql FROM sqlite_master WHERE name = 'experiment_run'").get() as { sql: string }).sql;
    first.db.exec('DROP TABLE experiment_run');
    // 把放宽后的 CHECK 还原为 R1 形态（judged 一律要求区间与守卫字段非空）
    expect(ddl).toContain("verdict = 'inconclusive:budget_exhausted' OR (");
    first.db.exec(ddl.replace("verdict = 'inconclusive:budget_exhausted' OR (", '('));
    first.db.prepare(
      `INSERT INTO experiment_run (runId, status, kind, baselineAgentVersionId, proposedAgentVersionId, holdoutGenerationId, kMax, kUsed,
         baselineSpecSha256, proposedSpecSha256, holdoutSha256, modelName, createdAt, ownerPid, ownerHeartbeatAt)
       VALUES ('run-r1', 'running', 'admission', 'vb', 'vp', 'gen-r2', 3, 1, 'a', 'b', 'c', 'm', '2026-01-01T00:00:00.000Z', 4242, 1700000000000)`,
    ).run();
    first.db.close();
    state.handle = openDatabase(dir);
    const db = state.handle.db;
    expect(db.prepare('SELECT runId, ownerPid, ownerHeartbeatAt FROM experiment_run').get()).toEqual({ runId: 'run-r1', ownerPid: 4242, ownerHeartbeatAt: 1700000000000 });
    // 放宽后的库接受「预算耗尽 + 区间与守卫字段为空」的 judged 行
    db.prepare(
      `UPDATE experiment_run SET status = 'judged', verdict = 'inconclusive:budget_exhausted', exhausted = 1,
         sB = 0, nB = 0, sP = 0, nP = 0, z = 2.39 WHERE runId = 'run-r1'`,
    ).run();
    expect(db.prepare('SELECT status, lo, contractB FROM experiment_run').get()).toEqual({ status: 'judged', lo: null, contractB: null });
    // 再次打开不再重建
    const settled = (db.prepare("SELECT sql FROM sqlite_master WHERE name = 'experiment_run'").get() as { sql: string }).sql;
    state.handle = openDatabase(dir);
    expect((state.handle.db.prepare("SELECT sql FROM sqlite_master WHERE name = 'experiment_run'").get() as { sql: string }).sql).toBe(settled);
  });

  it('旧形态库再次打开：表重建为新形态，旧行按准入实验保留，表名与索引不变', () => {
    const state: { handle?: ReturnType<typeof openDatabase> } = {};
    const dir = makeTempDir('migrate', () => state.handle?.db.close());
    const first = openDatabase(dir);
    first.db.exec('DROP INDEX idx_experiment_run_generation; DROP TABLE experiment_run;');
    first.db.exec(OLD_DDL);
    first.db.prepare(
      `INSERT INTO experiment_run (runId, status, baselineAgentVersionId, proposedAgentVersionId, holdoutGenerationId, kMax, kUsed,
         verdict, baselineSpecSha256, proposedSpecSha256, holdoutSha256, modelName, createdAt,
         sB, nB, sP, nP, lo, hi, z, contractB, contractP, meanCallsB, meanCallsP)
       VALUES ('run-old', 'judged', 'vb', 'vp', 'gen-old', 3, 1, 'upheld', 'a', 'b', 'c', 'm', '2026-01-01T00:00:00.000Z',
         3, 3, 3, 3, -0.1, 0.1, 0.5, 1, 1, 1, 1)`,
    ).run();
    first.db.close();
    state.handle = openDatabase(dir);
    const cols = (state.handle.db.prepare('PRAGMA table_info(experiment_run)').all() as { name: string }[]).map((c) => c.name);
    expect(cols).toEqual(expect.arrayContaining(['kind', 'independenceOk', 'independenceDetail']));
    const row = state.handle.db.prepare('SELECT * FROM experiment_run WHERE runId = ?').get('run-old') as RunRow;
    expect(row).toMatchObject({ status: 'judged', verdict: 'upheld', kind: 'admission', kMax: 3, kUsed: 1, independenceOk: 1 });
    const ddl = (state.handle.db.prepare("SELECT sql FROM sqlite_master WHERE name = 'experiment_run'").get() as { sql: string }).sql;
    expect(ddl).toMatch(/^CREATE TABLE experiment_run \(/);
    expect(ddl).toMatch(/UNIQUE \(holdoutGenerationId, kUsed\)/);
    const idx = state.handle.db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_experiment_run_generation'").get();
    expect(idx).toBeTruthy();
    // 升级后的库仍可按新口径收尾旧 running 行
    state.handle.db.exec('DROP INDEX idx_experiment_run_generation; DROP TABLE experiment_run;');
    state.handle.db.exec(OLD_DDL);
    state.handle.db.prepare(
      `INSERT INTO experiment_run (runId, status, baselineAgentVersionId, proposedAgentVersionId, holdoutGenerationId, kMax, kUsed,
         baselineSpecSha256, proposedSpecSha256, holdoutSha256, modelName, createdAt)
       VALUES ('run-stale', 'running', 'vb', 'vp', 'gen-old', 3, 2, 'a', 'b', 'c', 'm', '2026-01-01T00:00:00.000Z')`,
    ).run();
    state.handle.db.close();
    state.handle = openDatabase(dir);
    failExperimentRun(state.handle.db, 'run-stale', { failureReason: 'interrupted', durationMs: 0, modelCalls: 0 });
    const stale = state.handle.db.prepare('SELECT status, failureReason FROM experiment_run WHERE runId = ?').get('run-stale');
    expect(stale).toEqual({ status: 'failed', failureReason: 'interrupted' });
  });
});
